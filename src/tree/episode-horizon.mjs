import { digest } from './contracts.mjs';

// Capture identifiers at the boundary, never infer an old goal name from the
// present tree. Content and private references stay in the version store.
export function capture(repo,cutoff) {
  const goals=repo.list('tree_nodes',n=>!n.deleted).map(n=>({
    id:n.id,parentId:n.parentId,name:n.name,description:n.description ?? '',revision:n.revision,
    status:n.status,summary:n.currentSummaryId ?? null
  }));
  const versions={};
  for (const row of repo.list('tree_items',i=>i.lifecycle==='active')) {
    if (row.cognitionCause?.cutoff>cutoff) continue;
    versions[row.id]={version:row.activeVersion,nodeId:row.nodeId,protected:!!row.userProtected};
  }
  return {cutoff,goals,versions};
}
export function boundaryView(s,t) {
  const view=t.horizon;
  if (!view || view.cutoff!==t.cutoff) throw Object.assign(new Error('historical snapshot unavailable'),{code:'MISSING_HORIZON'});
  return view.goals.filter(g=>{
    const n=s.repo.get('tree_nodes',g.id);
    return n && !n.deleted && n.parentId===g.parentId;
  });
}
export function eligible(repo,scope,row) {
  const view=scope.horizon;
  if (!view) return true;
  const seen=new Set();
  function check(id,version) {
    const saved=view.versions[id], current=repo.get('tree_items',id);
    if (!saved || saved.version!==version || !current || saved.nodeId!==current.nodeId ||
        saved.protected!==!!current.userProtected || current.activeVersion!==version ||
        current.lifecycle!=='active' || current.cognitionCause?.cutoff>scope.cutoff) return false;
    if (seen.has(id)) return true;
    seen.add(id);
    const v=repo.get('tree_item_versions',digest(['item_version',id,version]));
    if (!v || v.sourceRefs.some(r=>{
      if (scope.excludedRefs?.includes(digest(r))) return true;
      const src=scope.resolveSource?.(r);
      return scope.resolveSource && (!src || src.revoked || src.deleted || src.sha256!==r.sha256 ||
        scope.allow && scope.allow({purpose:scope.purpose,rootId:scope.rootId,op:'use',kind:'candidate',
          id,version,sourceRef:r})!==true);
    })) return false;
    return [...(v.model?.basis ?? []),...(v.cognitionBasis?.basis ?? [])].every(b=>
      (!scope.allow || scope.allow({op:'read',kind:'candidate',id:b.itemId,version:b.version,
        purpose:scope.purpose,rootId:scope.rootId})===true) && check(b.itemId,b.version));
  }
  return check(row.id,row.activeVersion);
}
