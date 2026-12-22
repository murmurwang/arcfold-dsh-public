import { digest, fail, jsonClone } from './contracts.mjs';

const reportedTiers = new Set(['default', 'standard', 'priority', 'fast', 'flex', 'scale', 'ultrafast']);
function planTier(chunk) {
  const value = chunk[Symbol.for('arcfold.chatgptPlanTier')];
  if (!value || !['standard', 'priority', 'ultrafast'].includes(value.requested)) return null;
  return { requested: value.requested, reported: reportedTiers.has(value.reported) ? value.reported : null };
}

const usageFields = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];
function reportedUsage(value) {
  if (!value || !['inputTokens', 'outputTokens'].every(key => Number.isSafeInteger(value[key]) && value[key] >= 0)) return null;
  const entries = usageFields.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]);
  return entries.every(([, count]) => Number.isSafeInteger(count) && count >= 0) ? Object.fromEntries(entries) : null;
}
export const nativeResponseComplete = receipt => receipt?.kind === 'dsh-native-response-v1' && receipt.status === 'response_received';

/** Record what the native stream actually reports, separately from billing.
 * No credentials, wire headers, guessed prices or network-dispatch claims. */
export class NativeModelRecords {
  constructor(repository, owner) { this.repo = repository; this.owner = owner; }
  invocation(requestId) { return this.repo.list('tree_invocations', row => row.ledgerRequestId === requestId)[0]; }
  get(requestId) { return this.invocation(requestId)?.nativeRequest ?? null; }
  write(requestId, changes) {
    const row = this.invocation(requestId);
    if (!row) fail('INVOCATION_MISSING', 'Native model request has no owning task');
    const receipt = { ...row.nativeRequest, ...changes };
    this.repo.command('recordNativeModelRequest', { requestId: digest(['native-model-request', requestId, row.revision, receipt]),
      expected: { [`tree_invocations:${row.id}`]: row.revision }, input: { invocationId: row.id, receipt } },
    { kind: 'program', id: 'native-model-records' }, () => {
      this.repo.save('tree_invocations', { ...row, nativeRequest: receipt }, row.revision); return { invocationId: row.id };
    });
    return receipt;
  }
  async *stream(options, next) {
    const { requestId, metadata } = this.owner.assertRequest(options);
    const previous = this.get(requestId), retryCount = metadata?.nativeRetry ?? 0;
    if (previous && !(previous.status === 'failed' && previous.finish === 'error' &&
      retryCount === (previous.retryCount ?? 0) + 1)) fail('INVOCATION_REPLAY', 'This native request has no authorized next retry');
    if (!previous && retryCount !== 0) fail('INVOCATION_REPLAY', 'Native retry is missing its previous attempt record');
    const { attemptHistory = [], ...priorAttempt } = previous ?? {};

    options.signal?.throwIfAborted();
    const subscription = options.provider?.startsWith('chatgpt-plan-');
    let serviceTier = null;
    this.write(requestId, { ...(subscription ? { serviceTier: null } : {}), kind: 'dsh-native-response-v1', requestId, status: 'started', retryCount,
      ...(previous ? { attemptHistory: [...attemptHistory, priorAttempt] } : {}),
      provider: options.provider, model: options.model, reasoningEffort: options.reasoningEffort ?? null,
      maxTokens: options.maxTokens ?? null, endedAt: null, startedAt: this.repo.now(), usage: null, usageStatus: 'missing',
      usageSource: 'dsh-native-adapter', adapterUsage: null, cost: null, priceStatus: 'unknown', finish: null });
    let overload;
    let finish = null, usage = null, adapterUsage = null, usageStatus = 'missing', exhausted = false;
    try {
      for await (const chunk of next()) {
        if (finish) fail('NATIVE_STREAM_PROTOCOL', 'Native provider returned data after its terminal result');
        if (chunk.type === 'usage') {
          adapterUsage = reportedUsage(chunk.usage);
          // Some native adapters initialize omitted provider counters to zero.
          // Keep their values for inspection, but do not turn ambiguous zero
          // input/output into a confirmed usage record or a free request.
          const complete = adapterUsage && adapterUsage.inputTokens + (adapterUsage.cacheReadTokens ?? 0) + (adapterUsage.cacheWriteTokens ?? 0) > 0 && adapterUsage.outputTokens > 0;
          usage = complete ? adapterUsage : null;
          usageStatus = complete ? 'reported' : adapterUsage ? 'unconfirmed' : 'invalid';
        }
        if (chunk.type === 'finish') {
          finish = chunk.reason?.kind ?? 'unknown';
          if (subscription) {
            serviceTier = planTier(chunk);
            const failure = chunk.reason?.failure;
            if (finish === 'error' && failure?.code === 'CHATGPT_LEARNING_OVERLOADED') {
              const responseId = / (resp_[a-zA-Z0-9_-]{1,128})$/.exec(failure.message)?.[1];
              if (responseId && Number.isSafeInteger(failure.providerRetryAfterMs))
                overload = { responseId, delay:failure.providerRetryAfterMs, requestId:failure.requestId ?? null };
            }
            // The host requires plain protocol data. Consume the private tier here.
            const { [Symbol.for('arcfold.chatgptPlanTier')]: _tier, ...terminal } = chunk;
            yield terminal;
            continue;
          }
        }
        yield chunk;
      }
      exhausted = true;
    } finally {
      const status = exhausted && ['stop', 'tool-calls', 'max-tokens'].includes(finish) ? 'response_received'
        : finish === 'error' ? 'failed' : finish === 'aborted' || options.signal?.aborted ? 'cancelled' : 'unknown';
      this.write(requestId, { status, finish, ...(overload && exhausted ? { overload } : {}), usage, usageStatus, adapterUsage, endedAt: this.repo.now(),
        ...(subscription && status === 'response_received' ? { serviceTier } : {}) });
    }
  }
  recover() {
    for (const row of this.repo.list('tree_invocations', item => item.nativeRequest?.status === 'started'))
      this.write(row.ledgerRequestId, { status: 'unknown', recoveredAt: this.repo.now() });
  }
  summary() {
    const records = this.repo.list('tree_invocations', row => row.nativeRequest).map(row => row.nativeRequest);
    return { scope: 'dsh-native', requests: records.length, attempts: records.reduce((sum, row) => sum + 1 + (row.attemptHistory?.length ?? 0), 0),
      complete: records.filter(row => nativeResponseComplete(row)).length,
      unknown: records.filter(row => row.status === 'unknown' || row.status === 'started').length,
      usageMissing: records.filter(row => row.usageStatus !== 'reported').length,
      cost: null, priceStatus: 'unknown', records: records.map(row => jsonClone(row)) };
  }
}
