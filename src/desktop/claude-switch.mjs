import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { claudeProvider } from './claude-plan.mjs';

export function trialHome(home, root = homedir()) {
  return home === join(root, '.arcfold-test/home') || home === join(root, '.arcfold-test2/home') ||
    (dirname(dirname(home)) === join(root, '.arcfold-replay/test-instances') &&
      /^test1-[\w-]+$/.test(basename(dirname(home))) && basename(home) === 'home');
}

export function confirmOnMac(message) {
  // The native selection commit is synchronous. Never pass conversation data to the dialog.
  try {
    const script = ['on run argv','set r to display dialog (item 1 of argv) with title "Arcfold" buttons {"取消", "确认"} default button "取消" cancel button "取消" giving up after 45',
      'return button returned of r','end run'];
    return execFileSync('/usr/bin/osascript', [...script.flatMap(line => ['-e', line]), '--', message],
      { encoding: 'utf8', timeout: 48000, stdio: ['ignore','pipe','ignore'] }).trim() === '确认';
  } catch { return false; }
}

export function switchPolicy({ confirm = confirmOnMac, defaults }) {
  const lastDefault = new Map();
  const approved = new WeakMap();
  const remember = () => {
    const current = defaults();
    if (current?.provider?.startsWith('chatgpt-plan-') && current.model)
      lastDefault.set(current.provider, current.model);
  };
  function check(agent, selected) {
    const prior = agent.model.current()?.provider;
    const to = selected?.provider;
    if (!to || !prior || prior === to || ![prior,to].includes(claudeProvider)) return;
    const destination = to === claudeProvider ? 'Anthropic' : to.startsWith('chatgpt-plan-') ? 'OpenAI' : '新模型服务商';
    const hasHistory = agent.session.snapshotEvents().some(e => e.type === 'turn/start');
    if (hasHistory && !confirm('切换后，继续对话所需的历史消息、记忆和工具结果将发送给' + destination +
        '。已启用的 Codex 后台学习会将相关内容发送给 OpenAI。是否继续？'))
      throw new Error('已保留原模型，未发送对话。');
    remember();
    approved.set(agent, to);
  }
  function beforeTurn(agent, selected) {
    const previous = agent.session.requestHeader?.()?.config?.provider;
    const to = selected?.provider;
    if (previous && to && previous !== to && [previous,to].includes(claudeProvider) && approved.get(agent) !== to) {
      if (!confirm('继续此对话将向' + (to === claudeProvider ? 'Anthropic' : '新模型服务商') +
          '发送必要的历史、记忆和工具结果。启用 Codex 学习时相关内容还会发送给 OpenAI。是否继续？'))
        throw new Error('未授权跨服务商发送历史，本轮未发送。');
      approved.set(agent, to);
    }
  }
  return { check, beforeTurn, confirm, defaultFor(provider) { remember(); return lastDefault.get(provider); } };
}
