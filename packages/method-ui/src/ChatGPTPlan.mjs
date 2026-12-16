import React, { useEffect, useState } from 'react';

const h = React.createElement;
async function request(rpc, method, args = {}) {
  const result = await rpc.call('/api', 'arcfoldDesktop/' + method, { args: { request: args } });
  if (result?.ok !== true) throw new Error('ChatGPT 订阅操作未完成，请检查登录和授权。');
  return result.value;
}

const action = (label, click, disabled = false) => h('button', { type: 'button', onClick: click, disabled }, label);
const errorMessages = {
  chatgpt_login_cancelled: '登录已取消。',
  chatgpt_identity_invalid: '无法确认登录账号，请重新登录。',
  chatgpt_login_pending: '浏览器里已有一个登录请求。',
  chatgpt_browser_unavailable: '无法打开系统浏览器。',
  chatgpt_vault_unavailable: '系统钥匙串不可用，订阅已暂停。',
};

export function ChatGPTPlanSettings({ rpc }) {
  const [status, setStatus] = useState(null), [models, setModels] = useState([]), [model, setModel] = useState('');
  const [backgroundModel, setBackgroundModel] = useState('');
  const [apis, setApis] = useState([]), [apiIndex, setApiIndex] = useState('');
  const [main, setMain] = useState(false), [background, setBackground] = useState('keep');
  const [busy, setBusy] = useState(false), [poll, setPoll] = useState(false), [message, setMessage] = useState('');
  const account = status?.accounts.find(row => row.id === status.selected);
  async function refresh() { const next = await request(rpc, 'planStatus'); setStatus(next); return next; }
  useEffect(() => { void refresh().catch(error => setMessage(error.message)); }, [rpc]);
  useEffect(() => {
    if (!poll) return;
    let live = true;
    const timer = setInterval(() => {
      void request(rpc, 'planStatus').then(next => {
        if (!live) return;
        setStatus(next);
        if (!next.signingIn) {
          setPoll(false);
          if (next.error) setMessage(errorMessages[next.error] ?? '登录未完成，请重新登录。');
        }
      }).catch(error => { if (live) { setMessage(error.message); setPoll(false); } });
    }, 1000);
    return () => { live = false; clearInterval(timer); };
  }, [rpc, poll]);
  useEffect(() => {
    let live = true;
    setModels([]); setModel(''); setBackgroundModel('');
    if (status?.activeAccount) void request(rpc, 'planModels').then(rows => {
      if (live) { setModels(rows); setModel((status.usingPlan && rows.find(row => row.id === status.main?.model)?.id) || rows[0]?.id || ''); setBackgroundModel(rows[0]?.id ?? ''); }
    }).catch(error => { if (live) setMessage(error.message); });
    return () => { live = false; };
  }, [rpc, status?.activeAccount, status?.signingIn]);
  useEffect(() => {
    if (background !== 'api') return;
    let live = true;
    void request(rpc, 'planApiModels').then(rows => {
      if (live) { setApis(rows); setApiIndex(rows.length ? '0' : ''); }
    }).catch(error => { if (live) setMessage(error.message); });
    return () => { live = false; };
  }, [rpc, background]);
  async function act(work) {
    setBusy(true); setMessage('');
    try { await work(); } catch (error) { setMessage(error.message); }
    finally { setBusy(false); }
  }
  function signIn(accountId) {
    return act(async () => { await request(rpc, 'planSignIn', accountId ? { accountId } : {}); setPoll(true); });
  }
  function submit() {
    return act(async () => {
      const api = background === 'api' ? apis[Number(apiIndex)] : null;
      await request(rpc, 'planChoices', { model, main, background, ...(background === 'plan' ? { backgroundModel } : {}), ...(api ? { apiProvider: api.provider, apiModel: api.model } : {}) });
      await refresh(); setMessage('模型选择已保存。');
    });
  }
  const selectedModel = models.find(row => row.id === model);
  function changeSpeed(fast) {
    return act(async () => {
      await request(rpc, 'planSpeed', { accountId: status.activeAccount, model, speed: selectedModel.speed, fast });
      setModels(rows => rows.map(row => row === selectedModel ? { ...row, fast } : row));
      setMessage('主对话速度已保存。');
    });
  }
  const disabled = busy || poll;
  const changeAccount = account?.email ? '当前账号 ' + account.email : account ? '已登录 ChatGPT' : '尚未登录 ChatGPT';
  return h('section', { className: 'arcfold-desktop-setup' },
    h('h2', null, '使用 ChatGPT 订阅'),
    h('p', null, changeAccount),
    account?.blocked === 'CHATGPT_PLAN_LIMIT' && h('p', null, '套餐请求已暂停。请先查看额度，再恢复订阅请求。'),
    account?.blocked === 'CHATGPT_PLAN_LIMIT' && action('恢复订阅请求', () => void act(async () => {
      await request(rpc, 'planResume'); await refresh();
    }), disabled),
    account && (!account.planAuthorized || account.blocked === 'CHATGPT_PLAN_PERMISSION_REQUIRED') && h('p', null, '已确认登录身份。请在 ChatGPT 授权使用套餐额度。'),
    action(account ? '添加账号' : 'Continue with ChatGPT', () => void signIn(), disabled),
    status?.accounts.map((row, index) => h(React.Fragment, { key: row.id },
      action(row.id === status.selected ? '重新授权' : '登录 ' + (row.email ?? '账号 ' + (index + 1)), () => void signIn(row.id), disabled))),
    (poll || status?.signingIn) && action('取消登录', () => void act(() => request(rpc, 'planCancel')), busy),
    account && action('退出当前账号', () => void act(async () => {
      const result = await request(rpc, 'planDisconnect'); await refresh();
      setMessage(result.remoteRevoked === false ? '本机已退出。请在 ChatGPT 设置中检查是否已撤销连接。' : '已退出当前账号。');
    }), disabled),
    action('管理套餐额度', () => void act(() => request(rpc, 'planManage')), busy),
    status?.usingPlan && h('p', null, '新对话默认使用 ChatGPT 订阅。当前对话可在输入区切换模型。'),
    status?.backgroundPaused && h('p', { role: 'status' }, '后台学习已暂停。请选择可用的后台模型。'),
    status?.learning?.mode === 'plan' && !status.backgroundPaused &&
      h('p', null, '后台模型使用 ChatGPT 订阅（' + status.learning.model + '）。'),
    status?.activeAccount && h('label', null, 'ChatGPT 模型',
      h('select', { value: model, disabled: disabled || !models.length, onChange: event => setModel(event.target.value) },
        models.length ? models.map(row => h('option', { key: row.id, value: row.id }, row.label))
          : h('option', { value: '' }, '没有可用的已适配模型'))),
    status?.activeAccount && selectedModel?.speed && h(React.Fragment, null,
      h('label', null, '主对话速度',
        h('select', { value: selectedModel.fast ? 'fast' : 'standard', disabled,
          onChange: event => void changeSpeed(event.target.value === 'fast') },
          h('option', { value: 'standard' }, '标准'),
          h('option', { value: 'fast' }, selectedModel.speed === 'fast' ? '快速' : '快速（' + selectedModel.speed + ' 倍速）'))),
      h('p', null, '切换后自动保存，仅影响当前账号使用此模型的主对话。快速模式会消耗更多 Codex 额度。')),
    h('label', null, h('input', { type: 'checkbox', checked: main, disabled: disabled || !model,
      onChange: event => setMain(event.target.checked) }), '用于新对话的默认模型'),
    h('label', null, '后台学习',
      h('select', { value: background, disabled, onChange: event => setBackground(event.target.value) },
        h('option', { value: 'keep' }, '保留当前设置'),
        h('option', { value: 'plan', disabled: !model }, '使用 ChatGPT 订阅'),
        h('option', { value: 'api' }, '使用已配置的 API 模型'),
        h('option', { value: 'conversation' }, '跟随对话的 API 模型'),
        h('option', { value: 'paused' }, '暂停后台学习'))),
    background === 'api' && h('label', null, '后台 API 模型',
      h('select', { value: apiIndex, disabled: disabled || !apis.length, onChange: event => setApiIndex(event.target.value) },
        apis.length ? apis.map((row, index) => h('option', { key: row.provider + '/' + row.model, value: index }, row.label))
          : h('option', { value: '' }, '没有可用的 API 模型'))),
    background === 'plan' && h('label', null, '后台学习的 ChatGPT 模型',
      h('select', { value: backgroundModel, disabled: disabled || !models.length, onChange: event => setBackgroundModel(event.target.value) },
        models.map(row => h('option', { key: row.id, value: row.id }, row.label)))),
    background === 'plan' && h('p', null, '后台学习会把相关对话内容发送给 OpenAI，并额外消耗与 Codex 共享的套餐额度。'),
    action('保存模型选择', () => void submit(), disabled || !main && background === 'keep' || main && !model || background === 'plan' && !backgroundModel || background === 'api' && apiIndex === ''),
    message && h('p', { role: 'status' }, message));
}
