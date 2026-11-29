'use strict';
// ponytail: idempotent patcher for instructions.active; keeps SDD protocol versioned in repo so #9r-sync can't erase it.
const fs = require('fs');
const http = require('http');
const pathMod = require('path');

const START_MARK = '<!-- 9R_SPEC_SDD_START -->';
const END_MARK = '<!-- 9R_SPEC_SDD_END -->';
const DEFAULT_SPEC_FILE = pathMod.join(__dirname, 'spec_instructions.md');
const BACKUP_DIR = pathMod.join(__dirname, '.backups');
const CTX_URL = process.env.CTX_URL || 'http://127.0.0.1:20130';

function escapeRx(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function patchActiveInstructions(currentText, specSectionText) {
  const cur = String(currentText || '').replace(/\r\n/g, '\n');
  const rawSpec = String(specSectionText || '').replace(/\r\n/g, '\n').trim();
  if (!cur.trim()) throw new Error('current active instructions are empty');
  if (!rawSpec.includes(START_MARK) || !rawSpec.includes(END_MARK)) {
    throw new Error(`spec section must include ${START_MARK} and ${END_MARK}`);
  }

  let next = cur;

  // 1. Replace existing delimited SDD block or insert right before `# Domain Specific Instructions`
  const blockRx = new RegExp(`${escapeRx(START_MARK)}[\\s\\S]*?${escapeRx(END_MARK)}`, 'm');
  if (blockRx.test(next)) {
    next = next.replace(blockRx, () => rawSpec);
  } else {
    const anchor = '\n# Domain Specific Instructions';
    const idx = next.indexOf(anchor);
    if (idx >= 0) {
      next = next.slice(0, idx) + '\n\n' + rawSpec + '\n' + next.slice(idx);
    } else {
      const endSys = next.indexOf('\n</system_prompt>');
      if (endSys >= 0) {
        next = next.slice(0, endSys) + '\n\n' + rawSpec + '\n' + next.slice(endSys);
      } else {
        next = next.trimEnd() + '\n\n' + rawSpec + '\n';
      }
    }
  }

  // 2. Idempotently mention /spec-plan and /spec-orch in the Planning workflow entry sentence
  const oldPlanLine = '(by typing `/plan ...` or `/orch-plan ...` (see "Orchestration Mode"), or';
  const newPlanLine = '(by typing `/plan ...`, `/orch-plan ...` (see "Orchestration Mode"), `/spec-plan ...`, or `/spec-orch ...` (see "Spec-Driven Development Mode"), or';
  if (next.includes(oldPlanLine)) {
    next = next.replace(oldPlanLine, newPlanLine);
  }

  return next;
}

function httpJson(method, urlStr, bodyObj) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const payload = bodyObj !== undefined ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const headers = { accept: 'application/json' };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = payload.length;
    }
    const req = http.request(u, { method, headers, timeout: 5000 }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve(json);
        reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 200)}`));
      });
    });
    req.on('timeout', () => req.destroy(new Error('HTTP timeout')));
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

async function fetchActive() {
  try {
    const d = await httpJson('GET', `${CTX_URL}/api/instructions`);
    if (d && typeof d.content === 'string' && d.content.trim()) {
      return { content: d.content, source: 'http' };
    }
  } catch (_) {}
  const instr = require('./instructions');
  const content = await instr.refreshFromDb();
  if (!content || !String(content).trim()) throw new Error('instructions.active is empty or unreachable');
  return { content: String(content), source: 'pg' };
}

async function saveActive(content) {
  try {
    const d = await httpJson('POST', `${CTX_URL}/api/instructions`, { content });
    if (d && d.ok) return { via: 'http', updatedAt: d.updatedAt || null };
  } catch (_) {}
  const instr = require('./instructions');
  const meta = await instr.saveActive(content);
  return { via: 'pg', updatedAt: meta.updatedAt || null };
}

function writeBackup(content) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const outPath = pathMod.join(BACKUP_DIR, `instructions-active-${stamp}.md`);
  fs.writeFileSync(outPath, content, 'utf8');
  return outPath;
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const apply = args.includes('--apply');
  const rbIdx = args.indexOf('--rollback');
  const rollbackPath = rbIdx >= 0 ? args[rbIdx + 1] : null;

  if (!dryRun && !apply && !rollbackPath) {
    console.error('Usage: node storage_layer/sync_spec_instructions.js [--dry-run | --apply | --rollback <backupPath>]');
    process.exit(1);
  }

  if (rollbackPath) {
    const abs = pathMod.resolve(rollbackPath);
    const content = fs.readFileSync(abs, 'utf8');
    if (!content.trim()) throw new Error(`backup file is empty: ${abs}`);
    const saved = await saveActive(content);
    console.log(`[sync-spec] rolled back instructions.active from ${abs} (len=${content.length}, via=${saved.via}, updatedAt=${saved.updatedAt})`);
    return;
  }

  const specSection = fs.readFileSync(DEFAULT_SPEC_FILE, 'utf8');
  const cur = await fetchActive();
  const patched = patchActiveInstructions(cur.content, specSection);
  const secondPass = patchActiveInstructions(patched, specSection);
  const idempotent = patched === secondPass;

  if (!idempotent) {
    throw new Error('patchActiveInstructions failed idempotency check');
  }

  const changed = patched !== cur.content;
  console.log(`[sync-spec] source=${cur.source} currentLen=${cur.content.length} patchedLen=${patched.length} delta=${patched.length - cur.content.length} changed=${changed} idempotent=${idempotent}`);

  if (dryRun) {
    const hasPlan = patched.includes('## Planning workflow');
    const hasOrch = patched.includes('## Orchestration Mode');
    const hasSpec = patched.includes('## Spec-Driven Development Mode');
    const hasDomain = patched.includes('# Domain Specific Instructions');
    console.log(`[sync-spec][dry-run] sections: planning=${hasPlan} orchestration=${hasOrch} spec=${hasSpec} domain=${hasDomain}`);
    if (!hasPlan || !hasOrch || !hasSpec || !hasDomain) {
      throw new Error('expected sections missing from patched output');
    }
    return;
  }

  const backupPath = writeBackup(cur.content);
  console.log(`[sync-spec] backup saved: ${backupPath}`);
  const saved = await saveActive(patched);
  const verify = await fetchActive();
  if (verify.content !== patched) {
    throw new Error(`round-trip verification mismatch (expected ${patched.length} chars, got ${verify.content.length})`);
  }
  console.log(`[sync-spec] applied instructions.active (len=${verify.content.length}, via=${saved.via}, updatedAt=${saved.updatedAt})`);
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch(err => {
      console.error(`[sync-spec] ERROR: ${err.message}`);
      process.exit(1);
    });
}

module.exports = { START_MARK, END_MARK, patchActiveInstructions, DEFAULT_SPEC_FILE };
