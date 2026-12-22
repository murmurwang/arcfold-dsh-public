import { canonicalJson,digest } from './contracts.mjs';
import { modelView } from './model-view.mjs';
import { directoryContext } from '../learning-runner.mjs';
import { wireRequest, isChatGPTPlanProvider, planBodyLimit } from '../desktop/chatgpt-plan-adapter.mjs';
import { ROLE_LIMITS } from './jobs.mjs';

const bytes = v => Buffer.byteLength(JSON.stringify(v));
const message = (role,text) => ({role,content:[{type:'text',text}]});
export function projected(config,packet,jobId='0'.repeat(64)) {
  const input = modelView({role:'learning',outputProtocol:'episode-v1',jobId,payload:packet.input});
  return {provider:config.provider,model:config.model,reasoningEffort:config.reasoningEffort ?? undefined,
    maxTokens:config.maxTokens,messages:[message('system',packet.prompt),directoryContext(config.cwd ?? ''),
      message('user',canonicalJson(input))],tools:[]};
}

// Only the adapter's serialized length is a transport measurement. The native
// meter is a planning estimate, never a provider usage receipt.
export function measureEpisode(config,options,{count,meter}={}) {
  const plan = isChatGPTPlanProvider(config.provider);
  const body = plan ? wireRequest(options,false).payload :
    { messages:options.messages,system:options.system,tools:options.tools,toolHistory:options.toolHistory };
  const bodyBytes = bytes(body);
  const output = config.maxTokens ?? ROLE_LIMITS.learning;
  const context = config.contextWindow || null;
  const inputLimit = Math.min(config.inputLimit ?? Infinity,
    config.budgetScope === 'arcfold-tree-v3-150cny' ? 128000 : Infinity,
    context ? context-output : config.budgetScope==='arcfold-tree-v3-150cny' ? 128000 : ROLE_LIMITS.learning * 2);
  const transport = Math.min(plan ? planBodyLimit : Infinity,config.transportBytes ?? Infinity);
  const measured = count?.(options);
  const exact = Number.isSafeInteger(measured) && measured >= 0;
  const tools = bytes({tools:options.tools ?? [],history:options.toolHistory ?? null,system:options.system});
  const estimated = meter?.estimateMessage && options.messages.reduce((n,m)=>n+meter.estimateMessage(m),0);
  // DSH's fixed character ratio can undercount CJK-heavy text. Charge
  // non-ASCII separately as a planning margin, without reporting it as usage.
  let nonAscii=0;
  if (Number.isFinite(estimated)) {
    for (const ch of JSON.stringify(body)) if (ch.codePointAt(0)>127) nonAscii++;
  }
  const input = exact ? measured : Number.isFinite(estimated) ?
    Math.ceil((estimated + nonAscii + tools + 32 * options.messages.length) * 1.15) : bodyBytes + 32 * options.messages.length;
  const excessTokens = Math.max(0,input-inputLimit), excessBytes = Math.max(0,bodyBytes-transport);
  return {model:config.model ?? null,provider:config.provider ?? null,context,output,inputLimit,input,bodyBytes,
    transport:Number.isFinite(transport)?transport:null,excessTokens,excessBytes,
    basis:exact?'counter':Number.isFinite(estimated)?'DSH-estimate+nonASCII+15%':'utf8-upper-bound',
    unknownWindow:!context,ok:!excessTokens && !excessBytes};
}
export function measure(o,packet) {
  if (o.rejected?.size && o.rejected.has(digest(packet)))
    return {ok:false,basis:'confirmed-provider-context-rejection',excessTokens:null};
  if (o.fits) return {ok:o.fits(packet)===true,basis:'custom'};
  if (o.maxBytes!=null) return {ok:bytes(packet)<=o.maxBytes,bodyBytes:bytes(packet),transport:o.maxBytes,
    excessBytes:Math.max(0,bytes(packet)-o.maxBytes),basis:'explicit-bytes'};
  if (o.capacity) return o.capacity(packet,o.scope);
  return measureEpisode({},projected({},packet));
}
