import type { Delivery } from '../../../types/github-delivery.ts';

type Check = Delivery['ci']['details'][number];
/** Link to a known check on the checked repository, never an arbitrary
 * details URL supplied by a CI integration. */
export function checkLink(repo:string, check:Check) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split('/').some(x=>x==='.'||x==='..') ||
      !Number.isSafeInteger(check.runId) || !check.runId || check.runId < 1) return;
  return 'https://github.com/' + repo + '/runs/' + check.runId;
}

/** Share a bounded amount of evidence across categories. A verbose CI job
 * must not displace a review request or leave a truncated JSON fragment. */
export function deliveryEvidence(d:Delivery) {
  const notes = {
    failed:d.ci.details.filter(isIssue),
    annotations:d.annotations ?? [],
    requests:d.reviews?.decisions.filter(r=>r.state==='changes_requested') ?? [],
    comments:d.comments.filter(c=>c.current),
  };
  const groups = Object.entries(notes);
  const samples: Record<string,unknown[]> = {};
  const omitted: Record<string,number> = {};
  const budget = Math.floor(6500 / Math.max(1,groups.filter(([,rows])=>rows.length).length));
  for (const [key,rows] of groups) {
    if (!rows.length) continue;
    const sample:unknown[] = [];
    let remaining = budget;
    for (const row of rows.slice(0,8)) {
      const item = Object.fromEntries(Object.entries(row).map(([k,v])=>
        [k, typeof v === 'string' && v.length>280 ? v.slice(0,279)+'…' : v]));
      const cost = JSON.stringify(item).length + 1;
      if (cost > remaining) break;
      remaining -= cost;
      sample.push(item);
    }
    samples[key] = sample;
    if (rows.length>sample.length) omitted[key]=rows.length-sample.length;
  }
  return JSON.stringify({repo:d.repo,branch:d.branch,pushed:d.pushed,...samples,omitted,
    partial:!!(d.annotationsPartial || d.commentsPartial || d.reviews?.partial || !d.ci.complete)});
}
export const isIssue = (row: Check) => !['success','skipped','neutral','pending'].includes(row.state);
const key = (row: Check) => JSON.stringify([row.source,row.name]);
const scope = (session:string,d:Delivery) => JSON.stringify([session,d.repo,d.branch,d.base,d.pr?.number]);

/** Remember only failed check identities in this window. Never replay a write
 * or promote a local test result to remote success. */
const pending = new Map<string,{head:string; names:Map<string,string>}>();

export function trackFailures(session:string, d:Delivery) {
  const failed = d.ci.details.filter(isIssue);
  if (!failed.length || d.dirty || !d.matchesHead) return;
  const id = scope(session,d);
  const names = pending.get(id)?.names ?? new Map<string,string>();
  for (const check of failed) names.set(key(check),check.name);
  pending.delete(id);
  pending.set(id,{head:d.pushed,names});
  if (pending.size > 24) pending.delete(pending.keys().next().value!);
}

export function forgetFailures(session:string,d:Delivery) {
  pending.delete(scope(session,d));
}

export function followup(session:string,d:Delivery) {
  const baseline = pending.get(scope(session,d));
  if (!baseline) return;
  const seen = new Map<string,Check[]>();
  for (const check of d.ci.details) {
    const id = key(check);
    const rows = seen.get(id) ?? [];
    rows.push(check);
    seen.set(id,rows);
  }
  const unresolved: string[] = [];
  for (const [id,name] of baseline.names) {
    const hits = seen.get(id);
    if (!name || hits?.length !== 1 || hits[0].state !== 'success') unresolved.push(name);
  }
  const current = !d.dirty && d.matchesHead && d.head === d.pushed && d.ci.complete;
  return {head:baseline.head, total:baseline.names.size, unresolved,
    passed:current && !unresolved.length && d.ci.state === 'success' && d.verified};
}
