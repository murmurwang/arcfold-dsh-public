// A decision is indivisible. Different decisions can be checked independently.
// The access list belongs to one actual disclosure, never the union of cohorts.
const same = (a,b) => a?.id === b?.id && a?.version === b?.version;
const identity = ({id,version}) => ({id,version});
const array = x => Array.isArray(x) ? x : [];

export function screen(groups, rows, sources, required = []) {
  const ids = new Set(sources);
  const access = { candidates:rows.map(identity), sources:[...ids] };
  const counts = new Map();
  for (const group of groups) for (const p of array(group?.previous))
    counts.set(p?.id,(counts.get(p?.id) ?? 0)+1);
  const problems = groups.map(group => {
    if (!Array.isArray(group?.previous) || !Array.isArray(group.current) ||
        !group.previous.length && !group.current.length) return 'invalid-group';
    for (const p of group.previous) {
      const row = rows.find(x=>same(x,p));
      if (!row || row.nodeId !== p.nodeId) return 'invalid-previous';
      if (counts.get(p.id)>1) return 'conflicting-dispositions';
      if (!Array.isArray(p.questionActions) || p.questionActions.length!==row.questions.length ||
          !row.questions.every(q=>p.questionActions.some(a=>a?.id===q.id &&
            ['keep','revise','close'].includes(a.action) && typeof a.reason==='string' && a.reason.trim())))
        return 'question-disposition';
    }
    for (const entry of [...group.current,...group.previous]) {
      if (!Array.isArray(entry?.sourceRefs) || !entry.sourceRefs.length) return 'SOURCE_REQUIRED';
      if (!entry.sourceRefs.every(id=>ids.has(id))) return 'unseen-evidence';
      for (const list of [entry.basis,entry.dependsOn]) if (list!==undefined &&
          (!Array.isArray(list) || list.some(b=>!rows.some(row=>same(row,b))))) return 'invalid-basis';
    }
    return null;
  });
  const missing = required.filter(r=>!counts.has(r.id)).map(identity);
  return {groups, problems, missing, access};
}
