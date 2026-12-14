import { createHash, timingSafeEqual } from 'node:crypto';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const label = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,49}$/i.test(value) ? value : null;
const iso = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return null;
  return Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
};
const tag = value => value === undefined || value === null || value === '' ? null :
  hash(typeof value === 'string' ? value : canonical(value)).slice(0, 16);
const integer = value => Number.isSafeInteger(value) && value > 0 ? value : null;

function canonical(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  throw new Error('Evidence must contain only JSON data');
}

export function makeEvidence(action, effects) {
  const payload = {
    actionTag: tag(action.id),
    operationTag: tag(action.key),
    kind: label(action.kind),
    provider: label(action.provider),
    state: label(action.state),
    version: integer(action.version),
    createdAt: iso(action.createdAt),
    updatedAt: iso(action.updatedAt),
    receiptTag: tag(action.receipt),
    approval: action.approval ? {
      decision: label(action.approval.decision),
      at: iso(action.approval.time ?? action.approval.at),
    } : null,
    attempts: (action.attempts ?? []).map((attempt, index) => ({
      number: integer(attempt.number ?? attempt.attempt ?? attempt.attemptNo) ?? index + 1,
      outcome: label(attempt.outcome ?? attempt.status),
      startedAt: iso(attempt.startedAt ?? attempt.createdAt ?? attempt.at ?? attempt.time),
      finishedAt: iso(attempt.finishedAt ?? attempt.completedAt ?? attempt.endedAt),
      receiptTag: tag(attempt.receipt),
    })),
    timeline: (action.events ?? []).map(event => ({
      type: label(event.type ?? event.event ?? event.action),
      at: iso(event.at ?? event.time ?? event.createdAt),
      state: label(event.state ?? event.details?.state ?? event.toState ?? event.to),
    })),
    effects: effects.map(effect => ({
      receiptTag: tag(effect.receipt),
      at: iso(effect.createdAt ?? effect.at ?? effect.time),
      attempt: integer(effect.attempt ?? effect.attemptNumber),
    })),
  };
  return {
    schema: 'action-recovery-evidence/v1',
    payload,
    digest: 'sha256:' + hash(canonical(payload)),
  };
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hexTag = value => typeof value === 'string' && /^[a-f0-9]{16}$/.test(value);
const nullable = (value, validate) => value === null || validate(value);
const validLabel = value => label(value) !== null;
const timestamp = value => typeof value === 'string' && iso(value) === value;
const validNumber = value => integer(value) !== null;
const entries = (value, validate) => Array.isArray(value) && value.every(row => object(row) && validate(row));

function validPayload(data) {
  return object(data) && hexTag(data.actionTag) && hexTag(data.operationTag) &&
    [data.kind, data.provider, data.state].every(validLabel) && validNumber(data.version) &&
    timestamp(data.createdAt) && timestamp(data.updatedAt) && nullable(data.receiptTag, hexTag) &&
    nullable(data.approval, row => object(row) && validLabel(row.decision) && nullable(row.at, timestamp)) &&
    entries(data.attempts, row => validNumber(row.number) && nullable(row.outcome, validLabel) &&
      nullable(row.startedAt, timestamp) && nullable(row.finishedAt, timestamp) && nullable(row.receiptTag, hexTag)) &&
    entries(data.timeline, row => nullable(row.type, validLabel) && nullable(row.at, timestamp) &&
      nullable(row.state, validLabel)) &&
    entries(data.effects, row => nullable(row.receiptTag, hexTag) && nullable(row.at, timestamp) &&
      nullable(row.attempt, validNumber));
}

export function verifyEvidence(bundle) {
  if (bundle?.schema !== 'action-recovery-evidence/v1' || typeof bundle.digest !== 'string' ||
      !/^sha256:[a-f0-9]{64}$/.test(bundle.digest) || !validPayload(bundle.payload)) return false;
  const expected = hash(canonical(bundle.payload));
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(bundle.digest.slice(7), 'hex'));
}

export function evidenceMarkdown(bundle) {
  const data = bundle.payload;
  const attempts = data.attempts.map(row =>
    '| ' + row.number + ' | ' + (row.outcome ?? 'in flight') + ' | ' + (row.startedAt ?? '—') + ' | ' + (row.receiptTag ?? '—') + ' |');
  const history = data.timeline.map(row => '- ' + (row.at ?? '—') + ' · ' + (row.type ?? 'event') +
    (row.state ? ' · ' + row.state : ''));
  return [
    '# Action recovery evidence',
    '',
    '- Action tag: ' + data.actionTag,
    '- Action: ' + data.kind,
    '- Provider capability profile: ' + data.provider,
    '- Ledger state: ' + data.state,
    '- Observed sandbox effects: ' + data.effects.length,
    '- Approval: ' + (data.approval?.decision ?? 'None recorded'),
    '',
    '## Dispatch attempts',
    '',
    '| Attempt | Provider outcome | Started (UTC) | Receipt tag |',
    '| --- | --- | --- | --- |',
    ...attempts, '',
    '## State history',
    '',
    ...history, '',
    'Payload checksum: `' + bundle.digest + '`',
    '',
    'This bundle uses truncated tags for linkage. It excludes request fields, operator names, and free-text notes.',
    'The checksum detects changes against a previously shared digest. It does not authenticate the author.',
    '',
  ].join('\n');
}

const attribute = (key, value) => ({ key, value: { stringValue: String(value) } });
const nanos = value => String(BigInt(Date.parse(value)) * 1000000n);

export function evidenceOtlp(bundle) {
  const data = bundle.payload;
  const start = data.createdAt ?? data.updatedAt ?? '1970-01-01T00:00:00.000Z';
  const end = data.updatedAt && data.updatedAt > start ? data.updatedAt : start;
  const traceId = hash('trace:' + data.actionTag).slice(0, 32);
  const spanId = hash('root:' + data.actionTag).slice(0, 16);
  const attempts = data.attempts.map((attempt, index) => {
    const from = attempt.startedAt ?? start;
    const to = attempt.finishedAt && attempt.finishedAt > from ? attempt.finishedAt : from;
    return {
      traceId, spanId: hash('attempt:' + data.actionTag + ':' + index).slice(0, 16), parentSpanId: spanId,
      name: 'execute_tool ' + data.kind, kind: 1,
      startTimeUnixNano: nanos(from), endTimeUnixNano: nanos(to),
      attributes: [
        attribute('gen_ai.operation.name', 'execute_tool'),
        attribute('gen_ai.tool.name', data.kind),
        attribute('workbench.attempt.outcome', attempt.outcome ?? 'in_flight'),
        attribute('workbench.attempt.number', attempt.number),
      ],
    };
  });
  return {
    resourceSpans: [{
      resource: { attributes: [attribute('service.name', 'action-recovery-workbench')] },
      scopeSpans: [{
        scope: { name: 'action-recovery-evidence', version: '1' },
        spans: [{
          traceId, spanId, name: 'recover_business_action', kind: 1,
          startTimeUnixNano: nanos(start), endTimeUnixNano: nanos(end),
          attributes: [
            attribute('workbench.action.tag', data.actionTag),
            attribute('workbench.action.state', data.state),
            attribute('workbench.evidence.digest', bundle.digest),
            attribute('workbench.effects.count', data.effects.length),
          ],
          events: data.timeline.flatMap(row => row.type && row.at ? [{
            name: row.type, timeUnixNano: nanos(row.at),
            attributes: row.state ? [attribute('workbench.action.state', row.state)] : [],
          }] : []),
        }, ...attempts],
      }],
    }],
  };
}

const escape = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

export function benchmarkHtml(result) {
  const { summary, scenarios } = result;
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
<title>Action recovery fault drills</title>
<style>
:root{color-scheme:light;color:#24251d;background:#f5f2e8;font:16px/1.5 system-ui,sans-serif}
*{box-sizing:border-box}main{width:min(1100px,calc(100% - 36px));margin:auto;padding:34px 0 50px}.head{color:#284538;border-bottom:2px solid #345846;padding-bottom:22px}
h1{font:normal clamp(2.5rem,6vw,4.8rem)/.99 Georgia,serif;letter-spacing:-.055em;margin:8px 0 14px}p{margin:.4rem 0}.caption{color:#5d6254}
.stats{display:grid;grid-template-columns:repeat(3,1fr);background:#d2d9cb;border:1px solid #c6cdbc;gap:1px;margin:19px 0 24px}
.stats div{padding:13px;background:#e6eadf}.stats b{display:block;font:2.1rem Georgia,serif;color:#284538}
.grid{display:grid;gap:9px}article{background:#fffdf7;border:1px solid #ded7c8;padding:15px}
h2{font-size:1.03rem;margin:0}.result{display:grid;grid-template-columns:1fr 1fr;gap:9px;margin-top:12px}
.result div{background:#eceee4;padding:8px 11px}.result div+div{background:#f2e9dc}.eyebrow{font:700 .78rem ui-monospace,monospace;color:#395346}
a{color:#2a543d}.pass{color:#295c39}.fail{color:#953c29}@media(max-width:580px){.stats{grid-template-columns:1fr}.result{grid-template-columns:1fr}}
</style>
<main>
<header class="head"><span class="eyebrow">ACTION RECOVERY WORKBENCH</span><h1>Fault drill results</h1>
<p>Compare the same simulated provider failures under a recovery policy and a blind-retry control.</p></header>
<section class="stats" aria-label="Summary"><div><b>${escape(summary.passed)}/${escape(summary.total)}</b> Guarded checks passed</div>
<div><b>${escape(summary.guardedDuplicates)}</b> Duplicate effects · guarded</div>
<div><b>${escape(summary.naiveDuplicates)}</b> Duplicate effects · blind retry</div></section>
<div class="grid">${scenarios.map(row => `<article><h2>${escape(row.title)} · <span class="${row.pass ? 'pass' : 'fail'}">${row.pass ? 'Pass' : 'Fail'}</span></h2>
${row.description ? `<p class="caption">${escape(row.description)}</p>` : ''}
<div class="result"><div><span class="eyebrow">GUARDED</span><p>${escape(row.guarded.state)} · ${escape(row.guarded.effects)} effects · ${escape(row.guarded.attempts)} dispatch attempts</p></div>
<div><span class="eyebrow">BLIND RETRY</span><p>${escape(row.naive.state)} · ${escape(row.naive.effects)} effects · ${escape(row.naive.attempts)} dispatch attempts</p></div></div>
</article>`).join('')}</div>
<p class="caption">Controlled fault drills with synthetic actions. The observed counts describe this suite.</p>
</main></html>\n`;
}
