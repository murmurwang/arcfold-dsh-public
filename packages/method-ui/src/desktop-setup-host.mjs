import { TypertRemoteService, RemoteError } from '@deepseek-ai/dsh-typert-protocol';
const service = 'arcfoldDesktopWeb', namespace = 'arcfoldDesktop';

export async function desktopRequest({ setup, plan, connection }, method, request, signal, peer) {
  if (!peer || peer !== connection.browserPeer || peer.principal?.kind !== 'owner' ||
      peer.interactions !== 'answer' || peer.signal?.aborted !== false || signal?.aborted !== false)
    throw new RemoteError('trusted_browser_required', '当前连接尚未认证。', {});
  if (method === 'status') {
    const status = setup?.status() ?? { state: 'not_desktop' };
    return plan ? { ...status, chatGPTPlan: true } : status;
  }
  if (method !== 'start' || !request || typeof request !== 'object' || Array.isArray(request) ||
      Object.keys(request).join() !== 'confirmed' || request.confirmed !== true)
    throw new RemoteError('invalid_desktop_setup', '请确认模型使用与费用后再继续。', {});
  if (!setup?.start) throw new RemoteError('desktop_setup_unavailable', '当前环境无法进行 Desktop 设置。', {});
  signal.throwIfAborted();
  try { return await setup.start({ confirmed: true }); }
  catch { throw new RemoteError('desktop_setup_failed', '设置未完成。请刷新并查看当前状态，避免重复创建数据。', {}); }
}
const planMethods = {
  planStatus: ['status', ['sessionId']],
  planSignIn: ['signIn', ['accountId']],
  planCancel: ['cancel', []],
  planDisconnect: ['disconnect', []],
  planResume: ['resumeAfterLimit', []],
  planModels: ['models', []],
  planSpeed: ['setSpeed', ['accountId', 'model', 'speed', 'fast']],
  planApiModels: ['apiModels', []],
  planChoices: ['setChoices', ['model', 'main', 'background', 'backgroundModel', 'apiProvider', 'apiModel']],
  planManage: ['manage', []],
};
export async function chatGPTPlanRequest({ plan, connection }, method, request, signal, peer) {
  if (!peer || peer !== connection.browserPeer || peer.principal?.kind !== 'owner'
    || peer.interactions !== 'answer' || peer.signal?.aborted !== false || signal?.aborted !== false)
    throw new RemoteError('trusted_browser_required', '当前连接尚未认证。', {});
  if (!plan && method === 'planStatus') return { supported: false };
  const [action, keys] = planMethods[method] ?? [];
  if (!plan || !action || !request || typeof request !== 'object' || Array.isArray(request)
      || Object.keys(request).some(key => !keys.includes(key)) || request.sessionId !== undefined && typeof request.sessionId !== 'string')
    throw new RemoteError('chatgpt_plan_unavailable', '当前环境无法进行 ChatGPT 订阅设置。', {});
  signal.throwIfAborted();
  try { return await plan[action](request, signal); }
  catch { throw new RemoteError('chatgpt_plan_operation_failed', '操作未完成。请检查账号授权、所选模型及系统钥匙串。', {}); }
}
class DesktopWeb extends TypertRemoteService {
  constructor(ctx) { super(ctx, service, { namespace }); }
  dispatch(method, request) {
    const { signal, peer } = this.ctx.invocation ?? {};
    if (Object.hasOwn(planMethods, method)) return chatGPTPlanRequest({
      plan: this.ctx.get('arcfoldChatGPTPlan'), connection: this.ctx.connection,
    }, method, request, signal, peer);
    return desktopRequest({ setup: this.ctx.get('arcfoldDesktopSetup'), plan: this.ctx.get('arcfoldChatGPTPlan'), connection: this.ctx.connection }, method, request, signal, peer);
  }
  status(request) { return this.dispatch('status', request); }
  start(request) { return this.dispatch('start', request); }
  planStatus(request) { return this.dispatch('planStatus', request); }
  planSignIn(request) { return this.dispatch('planSignIn', request); }
  planCancel(request) { return this.dispatch('planCancel', request); }
  planDisconnect(request) { return this.dispatch('planDisconnect', request); }
  planResume(request) { return this.dispatch('planResume', request); }
  planModels(request) { return this.dispatch('planModels', request); }
  planSpeed(request) { return this.dispatch('planSpeed', request); }
  planApiModels(request) { return this.dispatch('planApiModels', request); }
  planChoices(request) { return this.dispatch('planChoices', request); }
  planManage(request) { return this.dispatch('planManage', request); }
}
export const desktopInvocations = ['status', 'start', ...Object.keys(planMethods)].map(method => ({
  id: `@arcfold/dsh-method-ui#${namespace}/${method}`, service, namespace, method, invocation: { kind: 'direct' },
  parameters: [{ name: 'request', wire: 'request', source: 'json', codec: { mode: 'src-json' } }], result: { mode: 'src-json' },
}));
export function installDesktopWeb(ctx) { return new DesktopWeb(ctx); }
