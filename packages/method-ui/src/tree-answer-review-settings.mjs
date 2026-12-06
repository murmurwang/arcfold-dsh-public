import React, { useEffect, useState } from 'react';

const h = React.createElement;
const call = (rpc, method, request = {}, signal) =>
  rpc.call('/api', 'arcfoldTreeV3/answerReview.' + method, { args: { request } }, signal);
const copy = (locale, key) => locale.bind('arcfold-answer-review')(key);
const modelKey = model => model ? JSON.stringify([model.provider, model.model, model.reasoningEffort]) : '';

export function AnswerReviewSettings({ rpc, locale }) {
  const [settings, setSettings] = useState(null);
  const [enabled, setEnabled] = useState(false);
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const update = value => { setSettings(value); setEnabled(value.enabled); setSelected(modelKey(value.model)); };
  const t = key => copy(locale, key);

  async function refresh(signal) {
    const response = await call(rpc, 'read', {}, signal);
    if (!response?.ok) throw new Error('Settings unavailable');
    if (!signal?.aborted) update(response.value);
  }
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal).catch(() => { if (!controller.signal.aborted) setFeedback('failed'); });
    return () => controller.abort();
  }, [rpc]);

  async function save(event) {
    event.preventDefault();
    setBusy(true); setFeedback('');
    try {
      const [provider, model, reasoningEffort] = selected ? JSON.parse(selected) : [];
      const response = await call(rpc, 'save', { enabled, model: selected ? { provider, model, reasoningEffort } : null,
        expectedRevision: settings.revision, requestId: crypto.randomUUID() });
      if (!response?.ok) throw new Error('Settings unavailable');
      await refresh();
      setFeedback('saved');
    } catch { setFeedback('failed'); }
    finally { setBusy(false); }
  }
  if (settings?.available === false || !settings && !feedback) return null;

  const choices = (settings?.models ?? []).flatMap(row => row.efforts.map(reasoningEffort => ({ ...row, reasoningEffort })));
  const missingSelection = selected && !choices.some(choice => modelKey(choice) === selected);
  const field = settings && h('div', null,
    h('label', null, h('input', { type: 'checkbox', checked: enabled, disabled: busy, onChange: event => setEnabled(event.target.checked) }), t('enabled')),
    h('label', null, t('model'), h('select', { value: selected, disabled: busy, onChange: event => setSelected(event.target.value) },
      h('option', { value: '' }, t('follow')),
      missingSelection && h('option', { value: selected, disabled: true }, settings.model.model),
      choices.map(choice => h('option', { key: modelKey(choice), value: modelKey(choice) },
        [choice.label, choice.provider, choice.reasoningEffort].filter(Boolean).join(' · '))))));
  return h('form', { onSubmit: save },
    h('h3', null, t('heading')), field,
    settings && h('button', { type: 'submit', disabled: busy || Boolean(missingSelection && enabled) }, t('save')),
    h('button', { type: 'button', disabled: busy, onClick: () => {
      setFeedback('');
      void refresh().catch(() => setFeedback('failed'));
    } }, t('refresh')),
    feedback && h('p', { role: 'status' }, t(feedback)));
}

export function AnswerReviewStatus({ rpc, sessionId, locale }) {
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    setWaiting(false);
    if (!sessionId) return;
    const controller = new AbortController();
    let timer;
    async function read() {
      try {
        const state = await call(rpc, 'status', { sessionId }, controller.signal);
        if (controller.signal.aborted || !state?.ok || !state.value.available) return;
        setWaiting(state.value.waiting);
        timer = setTimeout(read, 750);
      } catch { if (!controller.signal.aborted) setWaiting(false); }
    }
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [rpc, sessionId]);
  return waiting ? h('span', { role: 'status' }, copy(locale, 'waiting')) : null;
}
