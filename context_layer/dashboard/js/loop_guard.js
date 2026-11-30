'use strict';

const LG_ACTION_PILL = { nudge: 'warn', pause: 'neg', 'dialog-stop': 'neg', 'dialog-continue': 'pos', 'dialog-disable': 'accent' };

async function reloadLoopGuard() {
  const body = document.getElementById('lgBody');
  const meta = document.getElementById('lgMeta');
  if (!body) return;
  try {
    const d = await api('/api/loop-guard');
    const s = d.stats || {};
    if (meta) {
      meta.textContent = d.enabled === false
        ? 'disabled (LOOP_GUARD_ENABLED=false)'
        : `${s.nudges || 0} nudges · ${s.pauses || 0} pauses · ${s.dialogs || 0} dialogs (${s.dialogContinue || 0} continued) · ${s.disabled || 0} disabled · ${s.stopped || 0} stopped`;
    }
    const rows = d.recent || [];
    body.innerHTML = rows.length
      ? rows.map(r => `<tr>
          <td class="num">${esc(new Date(r.ts).toLocaleTimeString())}</td>
          <td title="${esc(r.convId)}">${esc(String(r.convId || '').slice(0, 22))}${r.subagent ? ' <span class="pill">sub-agent</span>' : ''}</td>
          <td>${esc(r.type)}</td>
          <td>${esc(r.tool)}</td>
          <td class="n num">${esc(r.count)}</td>
          <td class="n"><span class="pill ${LG_ACTION_PILL[r.action] || ''}">${esc(r.action)}</span></td>
        </tr>`).join('')
      : '<tr><td colspan="6" style="color:var(--muted)">No loops detected yet.</td></tr>';
  } catch (e) {
    body.innerHTML = `<tr><td colspan="6" style="color:var(--muted)">Couldn't load loop guard (${esc(e.message)}).</td></tr>`;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  reloadLoopGuard();
  setInterval(() => { if (!document.hidden) reloadLoopGuard(); }, 15000);
});
