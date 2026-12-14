const $ = id => document.getElementById(id);
const states = {
  pending_approval: 'Needs approval', ready: 'Ready', in_flight: 'In flight',
  unknown: 'Unknown', retryable: 'Retryable', applied: 'Applied',
  rejected: 'Rejected', failed: 'Failed', conflict: 'Conflict',
};
const kinds = { refund: 'Refund', notification: 'Notification', crm_update: 'CRM update' };
const escape = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const label = value => String(value ?? '').replaceAll('_', ' ').replace(/^./, c => c.toUpperCase());
const stamp = time => time ? new Date(time).toLocaleString(undefined, {
  day:'numeric', month:'short', hour:'2-digit', minute:'2-digit', second:'2-digit'
}) : '';
const badge = state => `<span class="badge ${escape(state)}"><i></i>${escape(states[state] || label(state))}</span>`;
const endpoint = id => '/api/actions/' + encodeURIComponent(id);
const shortReference = ref => ref.replace(/-([0-9a-f]{8})-[0-9a-f-]{27}$/i, ' · $1');
const metric = (title, value) => `<div class="metric"><i></i>${title}<b>${escape(value)}</b></div>`;
const pair = (name, value, wide = false) => `<div class="${wide ? 'wide' : ''}"><dt>${name}</dt><dd>${escape(value)}</dd></div>`;
let items = [], active = null, evidence = 'events', request = 0, busy = false, timer, leaseTimer;

async function api(path, body) {
  const response = await fetch('/api/' + path, body === undefined ? {cache:'no-store'} : {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || 'Request failed'), {status:response.status});
  return data;
}

function notice(text) {
  clearTimeout(timer);
  $('status').textContent = text;
  timer = setTimeout(() => $('status').textContent = '', 3500);
}
function warn(error) {
  $('error').textContent = error?.message || '';
  $('error').hidden = !error;
  if (error) $('error').scrollIntoView({block:'nearest'});
}

for (const [id, name] of Object.entries(states)) $('filter').add(new Option(name, id));
function filtered() {
  const query = $('search').value.trim().toLowerCase();
  return items.filter(a => (!$('filter').value || a.state === $('filter').value) &&
    [a.tenant, a.reference, a.target, a.id, a.key, kinds[a.kind]].join(' ').toLowerCase().includes(query));
}
function renderList() {
  const rows = filtered();
  $('count').textContent = rows.length;
  $('list').innerHTML = rows.map(a => `
    <a class="row" href="#action/${encodeURIComponent(a.id)}" ${active?.id === a.id ? 'aria-current="true"' : ''}>
      <div class="rowtop">${escape(kinds[a.kind])} ${badge(a.state)}</div>
      <div class="meta"><code title="${escape(a.reference)}">${escape(shortReference(a.reference))}</code></div>
      <div class="meta">${escape(a.tenant)} · ${escape(label(a.provider))}<time>${escape(stamp(a.updatedAt))}</time></div>
    </a>`).join('') || '<div class="empty">No matching actions.</div>';
}
function controls(a) {
  const tips = {
    pending_approval:'A refund needs an operator decision before dispatch.',
    ready:'Dispatch this action to the local provider.',
    in_flight: a.canRecover ? 'The lease expired. Recover the attempt to investigate its outcome.' :
      'A worker holds this action. Lease expires ' + stamp(a.leaseUntil) + '.',
    unknown: a.canDispatch ? 'Check the provider or retry using the same idempotency key.' :
      'The outcome is uncertain. Check the provider before making another write.',
    retryable: a.canDispatch ? 'The provider did not apply this attempt. A retry is available.' : 'No retries remain.',
    applied:'The provider confirmed this write. No further dispatch is needed.',
    rejected:'The operator declined this action. Dispatch is blocked.',
    failed:'Dispatch stopped. Review the attempt history before taking further action.',
    conflict:'Provider evidence conflicts with this action. Investigate the records manually.'
  };
  return `<section class="section next"><h3>${a.state === 'pending_approval' ? 'Review refund' : 'Recovery decision'}</h3>
    <p>${escape(tips[a.state])}</p>${a.reason ? `<p><strong>Reason</strong> · ${escape(a.reason)}</p>` : ''}
    ${a.state === 'pending_approval' ? `<form id="approval">
      <div class="fields"><label>Operator alias<input required name="actor" maxlength="100" placeholder="operator-1"></label>
      <label>Decision reason<input required name="reason" maxlength="500" placeholder="Describe your review"></label></div>
      <div class="buttons"><button class="primary" value="approve">Approve refund</button><button value="reject">Reject</button></div>
    </form>` : ''}
    ${a.canReconcile || a.canDispatch || a.canRecover ? `<div class="buttons">
      ${a.canReconcile ? '<button class="primary" data-op="reconcile">Reconcile with provider</button>' : ''}
      ${a.canDispatch ? `<button class="${a.canReconcile ? '' : 'primary'}" data-op="dispatch">${a.attemptCount ? 'Retry dispatch' : 'Dispatch action'}</button>` : ''}
      ${a.canRecover ? '<button class="primary" data-op="recover">Recover expired attempt</button>' : ''}
    </div>` : ''}</section>`;
}
const tabs = {events:'Audit log', attempts:'Attempts', effects:'Provider effects'};
function renderEvidence(a) {
  const rows = [...(a[evidence] || [])].reverse();
  $('history').innerHTML = `<div class="tabs" role="group" aria-label="Evidence type">
    ${Object.entries(tabs).map(([key, title]) => `<button aria-pressed="${evidence === key}" data-tab="${key}">${title} (${a[key]?.length || 0})</button>`).join('')}
    </div>
    ${evidence === 'effects' ? '<p class="fine">Simulator records reveal actual writes, even when a worker never received the response.</p>' : ''}
    ${rows.length ? `<div class="log">${rows.map(row => {
      const details = row.details || row;
      const title = row.type ? label(row.type) : row.number ? 'Attempt ' + row.number + ' · ' + label(row.outcome) :
        'Provider write · attempt ' + row.attempt;
      const summary = [details.actor, details.reason, details.receipt, details.state && label(details.state)].filter(Boolean).join(' · ');
      return `<article class="entry"><div class="split"><strong>${escape(title)}</strong><time>${escape(stamp(row.time || row.createdAt))}</time></div>
        ${summary ? `<p>${escape(summary)}</p>` : ''}
        <details><summary>Record details</summary><pre>${escape(JSON.stringify(row, null, 2))}</pre></details></article>`;
    }).join('')}</div>` : '<div class="empty">No records yet.</div>'}`;
}
function renderDetail(a) {
  clearTimeout(leaseTimer);
  if (!a) {
    $('detail').innerHTML = '<div class="empty">Select an action to review its evidence.</div>';
    return;
  }
  $('detail').innerHTML = `<section class="section">
    <div class="split"><h2 class="title">${escape(kinds[a.kind])} · ${escape(a.target)}</h2>${badge(a.state)}</div>
    <p class="mono">${escape(a.reference)}</p>
    <dl>${pair('Tenant', a.tenant)}${pair('Provider', a.provider === 'keyed' ? 'Keyed · deduplicates retries' : 'Legacy · no deduplication')}
      ${pair('Attempts', a.attemptCount + ' of ' + a.maxAttempts)}${pair('Scenario', label(a.scenario))}
      ${a.amountMinor != null ? pair('Amount in minor units', a.amountMinor) : ''}
      ${a.receipt ? pair('Receipt', a.receipt) : ''}
      ${a.approval ? pair('Decision', label(a.approval.decision) + ' by ' + a.approval.actor + ' · ' + a.approval.reason, true) : ''}
    </dl>
    <details><summary>Action identifiers</summary><p class="mono">ID ${escape(a.id)} · v${escape(a.version)}<br>Key ${escape(a.key)}</p></details>
  </section>
  ${controls(a)}
  <section class="section"><div class="split"><h2>Evidence</h2><div class="buttons fine">
    <a download href="${endpoint(a.id)}/export">Download Markdown</a>
    <a download href="${endpoint(a.id)}/export?format=json">JSON</a>
    <a download href="${endpoint(a.id)}/export?format=otlp">OTLP trace</a></div></div>
    <div id="history"></div></section>`;
  renderEvidence(a);
  if (a.state === 'in_flight' && !a.canRecover && a.leaseUntil) {
    leaseTimer = setTimeout(() => { if (!busy) load(); }, Math.max(1000, Date.parse(a.leaseUntil) - Date.now() + 100));
  }
}

function outcome(row) {
  return `${badge(row.state)}<span class="fine">${row.effects} effect${row.effects === 1 ? '' : 's'} · ${row.attempts} attempt${row.attempts === 1 ? '' : 's'}</span>`;
}
function renderDrills({summary:s, scenarios}) {
  $('results').innerHTML = `<div class="metrics">
    ${metric('Scenarios', s.total)}${metric('Blind retry duplicates', s.naiveDuplicates)}
    ${metric('Guarded duplicates', s.guardedDuplicates)}${metric('Checks passed', s.passed + ' / ' + s.total)}</div>
    <div class="panel report">
      <div class="section"><h2>Scenario results</h2>
        <p>Each effect is one recorded provider write. Checks compare guarded results with expected outcomes. Open a drill to create a fresh queue entry at its first decision.</p>
      </div>
      <table aria-label="Benchmark outcomes"><thead><tr><th>Fault scenario</th><th>Blind retry</th><th>Guarded recovery</th><th>Check</th><th>Interactive run</th></tr></thead>
        <tbody>${scenarios.map(row => `<tr>
          <td><strong>${escape(row.title)}</strong><p>${escape(row.description)}</p></td>
          <td data-label="Blind retry">${outcome(row.naive)}</td>
          <td data-label="Guarded recovery">${outcome(row.guarded)}</td>
          <td data-label="Check">${badge(row.pass ? 'pass' : 'failed')}</td>
          <td><button data-run="${escape(row.id)}">Open drill →</button></td></tr>`).join('')}
        </tbody></table></div>`;
}

async function load(focus = false) {
  const token = ++request;
  const drills = location.hash === '#drills';
  clearTimeout(leaseTimer);
  warn(null);
  $('queue').hidden = drills;
  $('drills').hidden = !drills;
  $(drills ? 'drillLink' : 'queueLink').setAttribute('aria-current', 'page');
  $(drills ? 'queueLink' : 'drillLink').removeAttribute('aria-current');
  try {
    if (drills) {
      const result = await api('benchmark');
      if (token === request) renderDrills(result);
      return;
    }
    const data = await api('actions');
    if (token !== request) return;
    items = data.items;
    const n = state => data.counts[state] || 0;
    $('metrics').innerHTML = metric('Total actions', items.length) + metric('Unknown outcomes', n('unknown')) +
      metric('Awaiting approval', n('pending_approval')) + metric('Applied', n('applied'));
    const requested = location.hash.startsWith('#action/') ? location.hash.slice(8) : active?.id;
    const rows = filtered();
    const selected = items.find(a => a.id === requested) ||
      rows.find(a => a.scenario === 'legacy_timeout' && a.state === 'unknown') ||
      rows.find(a => a.state === 'unknown') || rows[0];
    if (active?.id !== selected?.id) evidence = 'events';
    active = selected;
    renderList();
    $('detail').innerHTML = '<div class="empty">Loading evidence…</div>';
    const detail = selected && await api('actions/' + encodeURIComponent(selected.id));
    if (token !== request) return;
    active = detail;
    renderDetail(active);
    if (focus && active) {
      $('detail').focus({preventScroll:true});
      if (matchMedia('(max-width:760px)').matches) $('detail').scrollIntoView({block:'start'});
      else if ($('detail').getBoundingClientRect().top < 0) window.scrollTo(0,0);
    }
  } catch (error) {
    if (token !== request) return;
    const panel = drills ? $('results') : $('detail');
    panel.innerHTML = '<div class="empty">Could not load this view. <button>Try again</button></div>';
    panel.querySelector('button').onclick = () => load();
    warn(error);
  }
}

async function change(path, body, operation) {
  if (busy) return;
  busy = true;
  warn(null);
  $('formError').textContent = '';
  const clicked = [...document.querySelectorAll('button:not(:disabled)')];
  clicked.forEach(b => b.disabled = true);
  const start = location.hash;
  try {
    const result = await api(path, body);
    if (operation === 'create') {
      $('new').close();
      $('newForm').reset();
      updateKind();
    }
    const action = result.action || result;
    if (start === location.hash) {
      if (operation === 'create' || operation === 'drill') {
        $('search').value = $('filter').value = '';
        $('list').scrollTop = 0;
      }
      history.replaceState(null, '', '#action/' + encodeURIComponent(action.id));
      evidence = 'events';
      await load(true);
    }
    notice('Action state · ' + (states[action.state] || label(action.state)));
  } catch (error) {
    if ($('new').open) $('formError').textContent = error.message;
    else {
      if (error.status === 409) await load();
      warn(error);
    }
  } finally {
    busy = false;
    clicked.forEach(b => b.disabled = false);
  }
}

function decide(op, fields = {}) {
  if (active) change('actions/' + encodeURIComponent(active.id) + '/' + op, {version:active.version, ...fields}, op);
}
$('detail').addEventListener('submit', event => {
  event.preventDefault();
  if (event.submitter) decide(event.submitter.value, Object.fromEntries(new FormData(event.target)));
});
$('detail').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (button?.dataset.op) decide(button.dataset.op);
  if (button?.dataset.tab) {
    evidence = button.dataset.tab;
    renderEvidence(active);
    $('history').querySelector('[aria-pressed=true]').focus({preventScroll:true});
  }
});
$('results').addEventListener('click', event => {
  const id = event.target.closest('button')?.dataset.run;
  if (id) change('scenarios/' + encodeURIComponent(id) + '/run', {}, 'drill');
});
$('refresh').onclick = () => load();
$('search').oninput = $('filter').onchange = renderList;
$('list').addEventListener('click', event => {
  const row = event.target.closest('.row');
  if (row && row.hash === location.hash) load(true);
});
$('create').onclick = () => {
  $('formError').textContent = '';
  $('new').showModal();
};
$('close').onclick = $('cancel').onclick = () => $('new').close();
function updateKind() {
  const fields = $('newForm').elements;
  fields.amountMinor.disabled = $('amount').hidden = fields.kind.value !== 'refund';
}
$('newForm').elements.kind.onchange = updateKind;
$('newForm').onsubmit = event => {
  event.preventDefault();
  const body = Object.fromEntries(new FormData(event.target));
  if (body.amountMinor) body.amountMinor = Number(body.amountMinor);
  change('actions', body, 'create');
};
window.addEventListener('hashchange', () => load(location.hash.startsWith('#action/')));
updateKind();
load(location.hash.startsWith('#action/'));
