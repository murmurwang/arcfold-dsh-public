const limit = 1500;
const heading = '当时的情况：\n较早原话前一轮的助手回答';

export function buildLearningExample(candidates, sourceIds, choice, resolveSource) {
  const candidate = candidates.find(row => sourceIds.includes(row.userId));
  if (!candidate) return { unavailable: 'missing-author-source' };
  const user = resolveSource(candidate.userRef);
  const assistant = candidate.assistantRef && resolveSource(candidate.assistantRef);
  if (!user || candidate.assistantRef && !assistant) return { unavailable: 'source-unavailable' };

  const text = assistant?.text ?? '';
  const truncated = [...text].length > limit;
  let body = text;
  if (truncated) {
    const excerpts = choice?.sourceId === candidate.userId ? choice.excerpts : null;
    if (!excerpts?.length) return { unavailable: 'missing-excerpt' };
    let from = 0;
    for (const excerpt of excerpts) {
      const start = text.indexOf(excerpt, from);
      if (!excerpt.trim() || start === -1) return { unavailable: 'invalid-excerpt' };
      from = start + excerpt.length;
    }
    body = excerpts.join('\n\n〔中间略〕\n\n');
    if ([...body].length > limit) return { unavailable: 'excerpt-too-long' };
  }
  const first = body ? heading + (truncated ? '（原文节选）' : '（原文）') + '：\n' + body
    : heading + '：' + (candidate.firstTurn ? '这是对话第一轮，前面没有助手回答。' : '冻结对话中此前一轮没有可用的助手正文。');
  return { text: first + '\n\n作者较早原话（原文）：\n' + user.text, truncated,
    userRef: candidate.userRef, assistantRef: candidate.assistantRef };
}
