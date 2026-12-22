import { digest, text, shape, fail } from './contracts.mjs';
import { authorize } from './cognition.mjs';

// Summaries belong to a goal, not an inferred item. Only the extraction
// request receives a prior summary, never a directory-only match.
function previous(repo,node,scope) {
  const row = node.currentSummaryId && repo.get('tree_summaries',node.currentSummaryId);
  if (!row || row.sourceRefs.some(ref => {
    const source=scope.resolveSource(ref);
    return !source || source.revoked || source.deleted || source.sha256!==ref.sha256 ||
      scope.excludedRefs?.includes(digest(ref)) || scope.allow && !scope.allow({
        purpose:scope.purpose,rootId:scope.rootId,op:'read',kind:'source',
        id:source.id ?? digest(['native-source',ref]),version:1
      });
  })) return null;
  for (const id of row.throughTurnIds) {
    const turn = repo.get('tree_turns',id);
    if (!turn?.nodeIds.includes(node.id) || turn.assignmentRevision !== row.assignmentVersions[id]) return null;
  }
  return row;
}
export function progressFor(repo,scope,nodeIds) {
  return nodeIds.filter(id=>scope.writableNodeIds.includes(id)).map(id=>{
    const node=repo.get('tree_nodes',id);
    const old=previous(repo,node,scope);
    return { nodeId:id,base:node.currentSummaryId ?? null,
      previous:old ? {oneLine:old.oneLine,status:old.body.status,next:old.body.next,pending:old.body.pending} : null };
  });
}

export function updateProgress(repo,scope,input,rows) {
  if (rows === undefined) return;
  if (!Array.isArray(rows)) fail('INVALID_SUMMARY','Expected summaries array');
  repo.transaction(()=>{
    for (const summary of rows) {
      shape(summary,['nodeId','oneLine','status','next','pending']);
      const {nodeId,oneLine,status,next,pending}=summary;
      const offered=input.progress?.find(x=>x.nodeId===nodeId);
      const node=repo.get('tree_nodes',nodeId);
      if (!offered || !authorize(repo,scope,{op:'write',kind:'goal',id:nodeId}).ok)
        fail('SUMMARY_SCOPE','Summary outside this work');
      const jobId=digest(['episode-summary',scope.batchId,nodeId,input.part]);
      const prior=node.currentSummaryId && repo.get('tree_summaries',node.currentSummaryId);
      if (prior?.jobId===jobId) continue;
      if ((node.currentSummaryId ?? null)!==offered.base) fail('STALE_SUMMARY','Progress changed');
      text(oneLine,'oneLine',60); text(status,'status',2000,true); text(next,'next',2000,true);
      if (!Array.isArray(pending)) fail('INVALID_SUMMARY','Expected unresolved work');
      pending.forEach(p=>text(p,'pending'));
      const old=previous(repo,node,scope);
      if (offered.previous && !old) fail('STALE_SUMMARY','Prior summary lost its sources');
      const ids=[...new Set([...(old?.throughTurnIds ?? []),...input.turns.map(t=>t.turnId)])];
      const assignmentVersions=Object.fromEntries(ids.map(id=>{
        const turn=repo.get('tree_turns',id);
        if (!turn?.nodeIds.includes(nodeId)) fail('SUMMARY_SCOPE','Turn was reassigned');
        return [id,turn.assignmentRevision];
      }));
      const sources=input.turns.flatMap(t=>t.sources).map(s=>{
        if (!authorize(repo,scope,{op:'combine',kind:'source',id:s.id,version:s.version}).ok)
          fail('SOURCE_CHANGED','Summary source is unavailable');
        return scope.sources.find(r=>r.id===s.id).ref;
      });
      const version=(prior?.version ?? 0)+1,id=digest(['summary',nodeId,version]);
      const sourceRefs=[...new Map([...(old?.sourceRefs ?? []),...sources].map(ref=>[digest(ref),ref])).values()];
      repo.save('tree_summaries',{id,nodeId,version,oneLine,body:{status,next,pending,outputs:old?.body.outputs ?? []},
        throughTurnIds:ids,assignmentVersions,sourceRefs,previousVersion:prior?.version ?? null,
        sourceWatermark:digest(assignmentVersions),reason:'episode',jobId});
      repo.save('tree_nodes',{...node,currentSummaryId:id,summaryNameStale:false},node.revision);
    }
  });
}
