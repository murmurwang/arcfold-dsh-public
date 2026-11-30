import { digest, fail, array, shape } from './contracts.mjs';
import { ReportService } from './items.mjs';

export class LocalReports {
  constructor({ repository, resolveSource }) { this.repo = repository; this.resolveSource = resolveSource; }
  preview(id, { includeEvidence = false, actor }) {
    if (actor?.kind !== 'user') fail('FORBIDDEN', 'Only the authenticated owner can preview reports', 403);
    return new ReportService({ repository: this.repo, resolveSource: this.resolveSource, context: () => ({ actor }) }).preview(id, { includeEvidence });
  }
  export(command, actor) {
    if (actor?.kind !== 'user') fail('FORBIDDEN', 'Only an explicit owner action can export', 403);
    return this.repo.command('exportLocalReports', command, actor, () => {
      shape(command.input, ['reportIds', 'includeEvidence']); const ids = array(command.input.reportIds, 'reportIds', 100);
      if (!ids.length || new Set(ids).size !== ids.length || typeof command.input.includeEvidence !== 'boolean') fail('INVALID_FIELD', 'Choose distinct reports and whether evidence is included');
      const content = ids.map(id => { this.repo.requireExpected(command, 'tree_reports', id); return this.preview(id, { includeEvidence: command.input.includeEvidence, actor }); });
      const body = JSON.stringify({ format: 'arcfold.local-reports/v1', reports: content }, null, 2), artifactId = digest(['report-export', command.requestId]);
      for (const id of ids) { const r = this.repo.get('tree_reports', id); this.repo.save('tree_reports', { ...r, exportAudit: [...r.exportAudit, { requestId: command.requestId, artifactId, at: this.repo.now(), includeEvidence: command.input.includeEvidence, contentHash: digest(body) }] }, r.revision); }
      return { artifactId, filename: 'arcfold-reports-' + artifactId.slice(0, 12) + '.json', mimeType: 'application/json', content: body, contentHash: digest(body), includesEvidence: command.input.includeEvidence, sent: false };
    });
  }
}
