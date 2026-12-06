import React from 'react';
import { createTreeSource } from './tree-source.mjs';
import { TreeView, TreeDock, TreeTurnTail } from './tree-view.mjs';
import { AnswerReviewSettings, AnswerReviewStatus } from './tree-answer-review-settings.mjs';
import { answerReviewZh, answerReviewEn } from './model-settings-locales.mjs';
import { installNativeModelReadback } from './native-model-readback.mjs';
// B7 calls this only in the explicit v3 profile, instead of old goal cards.
export function installTreeClient(ctx) {
  const sources = new Map();
  const props = sessionId => {
    watchModel(sessionId);
    if (!sources.has(sessionId)) sources.set(sessionId, createTreeSource({ rpc: ctx.connection.rpc, sessionId, subscribeReset: listener => ctx.on('connection/reset', listener) }));
    return { source: sources.get(sessionId) };
  };
  ctx.effect(() => () => { sources.forEach(source => source.dispose()); sources.clear(); }, 'Arcfold tree reads');
  ctx.effect(() => { const style = document.createElement('style'); style.dataset.plugin = 'arcfold-tree-v3'; style.textContent = typeof __ARCFOLD_TREE_CSS__ === 'string' ? __ARCFOLD_TREE_CSS__ : ''; document.head.append(style); return () => style.remove(); }, 'Arcfold tree appearance');
  const watchModel = installNativeModelReadback(ctx);
  // The goal panel sits right under the native task panel (order 0), above the queue (order 20).
  for (const [name, component, order] of [['conversation.input.dock', TreeDock, 5], ['conversation.view', TreeView, 20], ['conversation.chat.turnTail', ({ source, turn }) => React.createElement(TreeTurnTail, { source, nativeTurn: turn.turn }), 20]])
    ctx.slots.inject(name, () => ctx.slots.register({ name, id: 'arcfold-tree-v3', order, label: 'Arcfold', inject: props }, component));
  return installAnswerReviewControls(ctx);
}

async function installAnswerReviewControls(ctx) {
  let state;
  try { state = await ctx.connection.rpc.call('/api', 'arcfoldTreeV3/answerReview.status', { args: { request: {} } }); }
  catch { return; }
  if (state?.ok !== true || state.value?.available !== true) return;
  const reviewProps = { rpc: ctx.connection.rpc, locale: ctx.locale };
  ctx.effect(() => ctx.locale.register('arcfold-answer-review', { zh: answerReviewZh, en: answerReviewEn }), 'Answer review copy');
  ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
    name: 'settings.models.footer', id: 'arcfold-answer-review', order: 12, inject: () => reviewProps,
  }, AnswerReviewSettings));
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'arcfold-answer-review-status', order: 6,
    inject: sessionId => ({ ...reviewProps, sessionId }),
  }, AnswerReviewStatus));
}
