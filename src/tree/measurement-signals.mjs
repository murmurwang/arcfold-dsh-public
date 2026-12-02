export const MEASUREMENT_SIGNAL_FORMAT = 'assessment-v2';
export const MEASUREMENT_SOURCE_RECHECK = 'assignment-source-recheck-v2';

export const ASSESSMENTS = Object.freeze({
  grounding: '共同基础',
  instruction: '偏好与指令遵循',
  goal: '目标保持',
});

export const MEASUREMENT_LABELS = Object.freeze(Object.fromEntries([
  ['restatement', '重述', [ASSESSMENTS.grounding, ASSESSMENTS.instruction], 'negative', '用户把已经确立的目标、进度、决定、偏好或做法再交代一遍。'],
  ['intent_missed', '理解偏了', ['隐含意图理解'], 'negative', '用户换说法、说明所指或直接否定，表明助手没懂他的意思。'],
  ['inference_accepted', '推断被接受', ['隐含意图理解'], 'positive', '助手明确提出对未说出口意思的推断，用户确认或照此往下做。'],
  ['should_have_asked', '没问就定了', ['澄清提问'], 'negative', '需要由用户决定的点被助手自行定下，用户随后改掉。'],
  ['unnecessary_question', '问了多余的', ['澄清提问'], 'negative', '用户跳过或指出助手问了不需要他决定的问题。'],
  ['answered_and_advanced', '答问并推进', ['澄清提问'], 'positive', '用户回答助手的问题，并据此往下做。'],
  ['suggestion_adopted', '采纳建议', ['主动协助'], 'positive', '用户采纳了助手主动提出、自己原先没提出的建议。'],
  ['intervened', '中途介入', ['托付程度'], 'negative', '交出去后，用户逐步过目或亲手接回去做。', true],
  ['delegated_as_unit', '整块交出', ['托付程度'], 'positive', '用户把更大、更长的事一次交出去。', true],
  ['off_topic', '偏离正题', [ASSESSMENTS.grounding, ASSESSMENTS.goal], 'negative', '助手偏离当前目标，用户把话头拉回去。'],
  ['used_out_of_scope', '用错场合', ['适用判断'], 'negative', '助手用了别处的认识或做法，用户删掉、否定或绕开。'],
  ['accepted_and_advanced', '接受并推进', ['各项共用'], 'weak', '用户表现出接受，并接着往下做。'],
  ['explicit_approval', '明确认可', ['各项共用'], 'positive', '用户明确说好或致谢。'],
].map(([id, label, assessments, polarity, description, behavior = false]) =>
  [id, Object.freeze({ label, assessments: Object.freeze(assessments), polarity, description, behavior })])));

export const MEASUREMENT_LABEL_IDS = Object.freeze(Object.keys(MEASUREMENT_LABELS));
export const LANGUAGE_LABEL_IDS = Object.freeze(MEASUREMENT_LABEL_IDS.filter(id => !MEASUREMENT_LABELS[id].behavior));

export const SIGNAL_GUARDS = Object.freeze({
  should_have_asked: 'unnecessary_question',
  unnecessary_question: 'should_have_asked',
  restatement: 'used_out_of_scope',
  used_out_of_scope: 'restatement',
  // Activation needs the behavior records introduced by delivery F.
  intervened: 'delegated_as_unit',
  delegated_as_unit: 'intervened',
});
