'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const num = n => Number(n || 0).toLocaleString('en-US');

  const S = { view: 'ledger', verdict: '', text: '', live: true, entries: [], overview: null, policy: null, loaded: false, timer: null };

  async function get(path) {
    const r = await fetch(path, { headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error(`${path} returned ${r.status}`);
    return r.json();
  }

  function ago(iso) {
    const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
    if (s < 5) return 'just now';
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    return new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' });
  }

  function verdictPill(e) {
    if (e.action === 'scrub') return '<span class="pill accent">Scrubbed</span>';
    if (e.action === 'deny') return '<span class="pill negative">Blocked</span>';
    if (e.outcome === 'allow') return '<span class="pill warning">Asked, allowed</span>';
    return `<span class="pill negative">${e.decidedBy === 'user' ? 'Asked, declined' : 'Asked, auto-denied'}</span>`;
  }

  function rowHtml(e) {
    const subject = e.action === 'scrub' ? `${num(e.count)} secret${e.count === 1 ? '' : 's'}` : `<span class="mono">${esc(e.tool)}</span>`;
    const what = e.action === 'scrub'
      ? Object.entries(e.types || {}).map(([t, c]) => `<span class="mono">${esc(t)}${c > 1 ? ` ×${c}` : ''}</span>`).join(', ')
      : (e.rules || []).map(r => `<span class="mono">${esc(r)}</span>`).join(', ');
    const conv = String(e.convId || '');
    return `<tr>
      <td class="when num" title="${esc(e.ts)}">${esc(ago(e.ts))}</td>
      <td>${verdictPill(e)}</td>
      <td>${subject}</td>
      <td>${what || '-'}</td>
      <td class="excerpt mono">${esc(e.excerpt || '')}</td>
      <td class="mono when" title="${esc(conv)}">${esc(conv.slice(0, 12))}</td>
    </tr>`;
  }

  function matches(e) {
    if (S.verdict && e.action !== S.verdict) return false;
    if (!S.text) return true;
    const hay = [e.tool, (e.rules || []).join(' '), Object.keys(e.types || {}).join(' '), e.excerpt, e.convId, e.reason].join(' ').toLowerCase();
    return hay.includes(S.text.toLowerCase());
  }

  function renderLedger() {
    const body = $('ledgerBody');
    const state = $('ledgerState');
    if (!S.loaded) { body.innerHTML = ''; state.innerHTML = '<strong>Loading verdicts</strong>Reading the audit trail.'; return; }
    const rows = S.entries.filter(matches);
    body.innerHTML = rows.map(rowHtml).join('');
    $('ledgerMeta').textContent = `${num(rows.length)} of ${num(S.entries.length)} shown, newest first`;
    if (!S.entries.length) {
      state.innerHTML = '<strong>No interventions yet</strong>Send a request through :20130. Blocked tool calls, questions to you and replaced secrets appear here.';
    } else if (!rows.length) {
      state.innerHTML = '<strong>Nothing matches this filter</strong><button type="button" class="btn btn-sm" id="btnClearFilter">Clear filter</button>';
    } else state.innerHTML = '';
  }

  function barList(el, obj, emptyText) {
    const items = Object.entries(obj || {}).sort((a, b) => b[1] - a[1]).slice(0, 6);
    if (!items.length) { el.innerHTML = `<li><span class="empty">${esc(emptyText)}</span></li>`; return; }
    const max = items[0][1];
    el.innerHTML = items.map(([k, v]) => `<li><span class="mono">${esc(k)}</span><span class="num">${num(v)}</span><span class="bar"><span style="width:${Math.max(4, Math.round((v / max) * 100))}%"></span></span></li>`).join('');
  }

  function renderOverview() {
    const o = S.overview;
    if (!o) return;
    const s = o.stats, c = o.config;
    $('figDenied').textContent = num(s.denied);
    $('figDeniedSub').textContent = s.denied ? `${num(s.denied - s.promptDenied)} by rule, ${num(s.promptDenied)} after asking` : 'none since start';
    $('figAsked').textContent = num(s.prompted);
    $('figAskedSub').textContent = s.prompted ? `${num(s.promptAllowed)} allowed, ${num(s.promptDenied)} declined or auto-denied` : 'no risky calls needed approval';
    $('figSecrets').textContent = num(s.secretsScrubbed);
    $('figSecretsSub').textContent = s.spillScrubbed ? `${num(s.spillScrubbed)} more removed before disk spill` : 'unique, replaced before upstream';
    $('figChecked').textContent = num(s.toolCallsChecked);
    $('figCheckedSub').textContent = `${num(s.allowed)} allowed, ${num(s.requests)} requests seen`;
    $('vaultCount').textContent = num(s.vaultEntries);
    barList($('typeList'), s.scrubByType, 'No secrets replaced yet');
    barList($('ruleList'), s.byRule, 'No rule has fired yet');
    const started = new Date(s.startedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    $('sub').textContent = S.view === 'ledger'
      ? `Port ${c.port}, forwarding to ${c.target}. Counters since ${started}.`
      : 'Rules the firewall applies to every tool call the model makes.';
    const sw = (label, on) => `<li><span class="pill ${on ? 'positive' : 'neutral'}">${esc(label)}: ${on ? 'on' : 'off'}</span></li>`;
    $('switches').innerHTML = sw('Secret scrub', c.scrub) + sw('Tool firewall', c.firewall) + sw('Approval dialog', c.dialog);
  }

  const SCOPE = { command: 'Shell commands', write_path: 'File writes', any_text: 'Any argument' };
  function renderPolicy() {
    const p = S.policy;
    const state = $('policyState');
    const errs = $('policyErrors');
    if (!p) { $('policyBody').innerHTML = ''; state.innerHTML = '<strong>Loading rules</strong>'; return; }
    errs.classList.toggle('hidden', !p.errors.length);
    errs.innerHTML = p.errors.map(e => `<span>${esc(e)}</span>`).join('');
    $('policyMeta').textContent = `${num(p.rules.length)} rules, strongest verdict wins`;
    $('policyBody').innerHTML = p.rules.map(r => {
      const pill = r.action === 'deny' ? '<span class="pill negative">Deny</span>' : r.action === 'prompt' ? '<span class="pill warning">Ask</span>' : '<span class="pill positive">Allow</span>';
      return `<tr><td class="mono">${esc(r.id)}</td><td>${pill}</td><td>${esc(SCOPE[r.scope] || r.scope)}</td><td class="why">${esc(r.reason)}<details class="pat"><summary>Pattern</summary><div class="mono excerpt">${esc(r.pattern)}</div></details></td><td class="n num">${num((p.hits || {})[r.id])}</td></tr>`;
    }).join('');
    state.innerHTML = p.rules.length ? '' : '<strong>No rules loaded</strong>Add rules to guardrail_layer/policy.json. Until then every tool call is allowed.';
  }

  function setStatus(ok, msg) {
    $('dot').className = 'dot' + (ok ? '' : ' err');
    $('stamp').textContent = msg;
    $('errBox').classList.toggle('hidden', ok);
  }

  async function load() {
    try {
      const [overview, audit] = await Promise.all([get('/api/overview'), get('/api/audit?limit=300')]);
      S.overview = overview; S.entries = audit.entries; S.loaded = true;
      if (S.view === 'policy') S.policy = await get('/api/policy');
      setStatus(true, `Updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`);
    } catch (err) {
      setStatus(false, 'Offline');
      $('errText').textContent = `Could not load guardrail data: ${err.message}`;
    }
    renderOverview(); renderLedger(); renderPolicy();
  }

  function show(view) {
    S.view = view;
    $('viewLedger').classList.toggle('hidden', view !== 'ledger');
    $('viewPolicy').classList.toggle('hidden', view !== 'policy');
    $('title').textContent = view === 'ledger' ? 'Verdict ledger' : 'Policy rules';
    for (const [id, v] of [['navLedger', 'ledger'], ['navPolicy', 'policy']]) {
      $(id).classList.toggle('active', view === v);
      if (view === v) $(id).setAttribute('aria-current', 'page'); else $(id).removeAttribute('aria-current');
    }
    $('filter').disabled = view !== 'ledger';
    document.querySelector('.search').classList.toggle('hidden', view !== 'ledger');
    if (view === 'policy' && !S.policy) get('/api/policy').then(p => { S.policy = p; renderPolicy(); }).catch(e => { setStatus(false, 'Offline'); $('errText').textContent = e.message; });
    renderOverview(); renderPolicy();
  }

  function schedule() {
    clearInterval(S.timer);
    if (S.live) S.timer = setInterval(() => { if (!document.hidden) load(); }, 5000);
  }

  /* --- wiring --- */
  $('navLedger').addEventListener('click', () => show('ledger'));
  $('navPolicy').addEventListener('click', () => show('policy'));
  document.querySelector('.rail-brand').addEventListener('click', () => show('ledger'));
  $('btnReload').addEventListener('click', load);
  $('btnRetry').addEventListener('click', load);
  $('btnLive').addEventListener('click', () => {
    S.live = !S.live;
    $('btnLive').setAttribute('aria-pressed', String(S.live));
    $('btnLive').textContent = `Live: ${S.live ? 'on' : 'off'}`;
    schedule();
  });

  $('filter').addEventListener('input', e => { S.text = e.target.value.trim(); renderLedger(); });
  $('filter').addEventListener('keydown', e => { if (e.key === 'Escape') { e.target.value = ''; S.text = ''; renderLedger(); e.target.blur(); } });
  document.addEventListener('keydown', e => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (e.key === '/' && tag !== 'input' && tag !== 'textarea' && !$('filter').disabled) { e.preventDefault(); $('filter').focus(); }
  });
  $('verdictTabs').addEventListener('click', e => {
    const b = e.target.closest('button[data-v]');
    if (!b) return;
    S.verdict = b.dataset.v;
    for (const x of $('verdictTabs').querySelectorAll('button')) x.setAttribute('aria-pressed', String(x === b));
    renderLedger();
  });
  $('ledgerState').addEventListener('click', e => {
    if (e.target.id !== 'btnClearFilter') return;
    S.text = ''; S.verdict = ''; $('filter').value = '';
    for (const x of $('verdictTabs').querySelectorAll('button')) x.setAttribute('aria-pressed', String(x.dataset.v === ''));
    renderLedger();
  });

  const isWrite = t => /(write|edit|replace|create|patch|delete|remove|rename|move|apply)/i.test(t);
  function syncTesterLabel() {
    const w = isWrite($('testTool').value);
    $('testInputLabel').textContent = w ? 'File path (write tools are checked by path)' : 'Command';
    $('testInput').placeholder = w ? '/repo/.env' : 'git push --force origin main';
  }
  $('testTool').addEventListener('input', syncTesterLabel);
  $('btnClearTest').addEventListener('click', () => { $('testInput').value = ''; $('testResult').innerHTML = ''; $('testInput').focus(); });
  $('testForm').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = $('btnCheck');
    btn.disabled = true; btn.textContent = 'Checking';
    try {
      const r = await fetch('/api/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: $('testTool').value, input: $('testInput').value }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || `status ${r.status}`);
      const pill = j.action === 'deny' ? '<span class="pill negative">Deny</span>' : j.action === 'prompt' ? '<span class="pill warning">Ask</span>' : '<span class="pill positive">Allow</span>';
      const said = j.action === 'allow' ? 'No rule matched, so the call would be released.' : j.action === 'prompt' ? 'You would be asked before this reaches the IDE. Without a dialog it is denied.' : 'The call would be replaced with an explanation to the model.';
      $('testResult').innerHTML = `<div class="verdict">${pill}${(j.rules || []).map(r => `<span class="mono">${esc(r)}</span>`).join(' ')}</div><p>${esc(j.reason || said)}${j.reason ? ' ' + esc(said) : ''} Checked as a ${j.checkedAs === 'path' ? 'file path' : 'shell command'}.</p>`;
    } catch (err) {
      $('testResult').innerHTML = `<div class="error-box" role="alert">Check failed: ${esc(err.message)}</div>`;
    } finally { btn.disabled = false; btn.textContent = 'Check call'; }
  });

  syncTesterLabel();
  renderLedger();
  load();
  schedule();
  setInterval(() => { if (!document.hidden && S.loaded && S.view === 'ledger') renderLedger(); }, 15000);
})();
