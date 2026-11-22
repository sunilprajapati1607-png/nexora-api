/**
 * Console 2.1 — changes saved on the console first, applied to each software behind (2026-11-22)
 * ----------------------------------------------------------------------
 * A console sends a change (add days, a plan, disable, delete, a new customer …) to POST /admin/api/changes.
 * It is written to console.changes and the answer comes at once ("saved on the console"); this file then
 * applies it — one change after another, each step through this service's own routes, so every rule that
 * holds for a direct call holds here too. A software asleep: the change waits and is tried again by itself.
 * A software that refuses: the change keeps its words (Send again / Drop). A step that may have reached the
 * software already (the line dropped, or it took too long) is NEVER sent again by itself ("unsure").
 * The console sends its own client id with each change, so sending the same change twice makes one change.
 * When a change is done, the parts it touched are read again into the console's copy (mirror.js) BEFORE it
 * is marked done — the next reading the console makes already shows it.
 */
import { q, logEvent } from './db.js';
import { refresh, partsOf } from './mirror.js';

const PATHS = /^\/admin\/api\/(company|licence|gst|fabric|erp|consult)$/;
const WAIT_MS = () => Math.max(500, parseInt(process.env.CONSOLE_CHANGE_WAIT_MS, 10) || 20000);
let app = null, busy = false, timer = null;
export function useApp(a) { app = a; }

const pub = (r) => {
  const steps = typeof r.steps === 'string' ? JSON.parse(r.steps) : r.steps || [];
  return {
    id: Number(r.id), clientId: r.client_id, label: r.label, cust: r.cust, sw: r.software, kind: r.kind, state: r.state, message: r.message || '',
    notes: typeof r.notes === 'string' ? JSON.parse(r.notes) : r.notes || [], tries: r.tries, step: r.step, steps: steps.length,
    at: r.created_at, doneAt: r.done_at, tookMs: r.took_ms,
    results: r.state === 'done' ? (typeof r.results === 'string' ? JSON.parse(r.results) : r.results) : undefined
  };
};
/* a value from an earlier step's answer: { $from: 'w', $path: 'company.id' } */
function fill(v, res) {
  if (Array.isArray(v)) return v.map((x) => fill(x, res));
  if (v && typeof v === 'object') {
    if (v.$from) { let o = res[v.$from]; String(v.$path || '').split('.').filter(Boolean).forEach((k) => { o = o == null ? undefined : o[k]; }); return o; }
    const out = {};
    Object.keys(v).forEach((k) => { const x = fill(v[k], res); if (x !== undefined) out[k] = x; });
    return out;
  }
  return v;
}
/** POST /admin/api/changes — { clientId, label, cust, sw, kind, steps: [{ path, body, as, soft, who, if }] } */
export async function addChange(b, who) {
  b = b || {};
  const steps = Array.isArray(b.steps) ? b.steps : [];
  if (!steps.length || steps.length > 12) return { httpStatus: 400, body: { error: 'A change has 1 to 12 steps.' } };
  if (JSON.stringify(b).length > 200000) return { httpStatus: 413, body: { error: 'Too large.' } };
  for (const s of steps) {
    if (!s || !PATHS.test(String(s.path || ''))) return { httpStatus: 400, body: { error: 'Not a change the console makes: ' + String(s && s.path).slice(0, 60) } };
    if (!s.body || typeof s.body !== 'object' || Array.isArray(s.body)) return { httpStatus: 400, body: { error: 'Each step carries an object.' } };
  }
  const clean = steps.map((s) => ({ path: s.path, body: s.body, as: s.as ? String(s.as).slice(0, 20) : null, soft: !!s.soft, who: s.who ? String(s.who).slice(0, 40) : '', if: s.if || null }));
  const cid = String(b.clientId || '').slice(0, 80) || null;
  const rows = await q(`INSERT INTO console.changes (client_id, label, cust, software, kind, steps, via)
                        VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (client_id) DO NOTHING RETURNING *`,
    [cid, String(b.label || 'Change').slice(0, 200), b.cust ? String(b.cust).slice(0, 80) : null, b.sw ? String(b.sw).slice(0, 20) : null,
      String(b.kind || 'change').slice(0, 20), JSON.stringify(clean), who || null]);
  const row = rows[0] || (await q(`SELECT * FROM console.changes WHERE client_id = $1`, [cid]))[0];
  kick();
  return { httpStatus: 200, body: { ok: true, change: pub(row) } };
}
/** GET /admin/api/changes?ids=1,2 | ?clients=a,b | (none) = the last 50 */
export async function listChanges(params) {
  const ids = String(params.ids || '').split(',').map((x) => parseInt(x, 10)).filter((x) => x > 0).slice(0, 200);
  const cl = String(params.clients || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 200);
  const rows = ids.length ? await q(`SELECT * FROM console.changes WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb)::bigint) ORDER BY id`, [JSON.stringify(ids)])
    : cl.length ? await q(`SELECT * FROM console.changes WHERE client_id IN (SELECT jsonb_array_elements_text($1::jsonb)) ORDER BY id`, [JSON.stringify(cl)])
      : await q(`SELECT * FROM console.changes ORDER BY id DESC LIMIT 50`);
  return { changes: rows.map(pub) };
}
/** POST /admin/api/changes { action: 'retry' | 'drop', id } */
export async function changeAction(b) {
  const id = parseInt(b && b.id, 10) || 0;
  const r = (await q(`SELECT * FROM console.changes WHERE id = $1`, [id]))[0];
  if (!r) return { httpStatus: 404, body: { error: 'No such change.' } };
  if (b.action === 'retry') {
    if (r.state === 'done' || r.state === 'sending') return { httpStatus: 409, body: { error: 'Nothing to send again.' } };
    const x = (await q(`UPDATE console.changes SET state = 'waiting', message = NULL WHERE id = $1 RETURNING *`, [id]))[0];
    kick();
    return { httpStatus: 200, body: { ok: true, change: pub(x) } };
  }
  if (b.action === 'drop') {
    if (r.state === 'sending') return { httpStatus: 409, body: { error: 'It is being applied now — wait a moment.' } };
    if (r.state === 'done') return { httpStatus: 409, body: { error: 'It is applied already.' } };
    await q(`UPDATE console.changes SET state = 'dropped', done_at = now() WHERE id = $1`, [id]);
    await logEvent('CONSOLE_CHANGE_DROPPED', { id, label: r.label });
    return { httpStatus: 200, body: { ok: true } };
  }
  return { httpStatus: 400, body: { error: 'Unknown action: ' + b.action } };
}

/* one step, through this service's own route (with the console key, so every rule of a direct call holds) */
async function step(path, body, via) {
  const res = await app.fetch(new Request('http://console.internal' + path, { method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-admin-key': String(process.env.CONSOLE_ADMIN_KEY || ''), 'x-console': via || 'desktop', 'x-forwarded-for': 'console-queue' } }));
  let out = null; try { out = await res.json(); } catch (e) { out = null; }
  /* Render's own front door while a software wakes (no JSON — it never reached the software) */
  if (!out && [429, 502, 503, 504].includes(res.status)) return { status: res.status, body: { error: 'WAKING', message: 'The software is waking up' } };
  return { status: res.status, body: out && typeof out === 'object' ? out : { error: 'NO_ANSWER', message: 'The software gave no answer it could read.' } };
}
export function kick() { if (!busy) setImmediate(() => run().catch((e) => console.error('[console] changes', e && e.message))); }
async function run() {
  if (busy || !app) return;
  busy = true; clearTimeout(timer);
  let paused = false;
  try {
    for (;;) {
      const it = (await q(`UPDATE console.changes SET state = 'sending', tries = tries + 1, started_at = now(), message = NULL
                           WHERE id = (SELECT id FROM console.changes WHERE state = 'waiting' AND (next_try_at IS NULL OR next_try_at <= now()) ORDER BY id LIMIT 1) RETURNING *`))[0];
      if (!it) break;
      const steps = typeof it.steps === 'string' ? JSON.parse(it.steps) : it.steps;
      const results = typeof it.results === 'string' ? JSON.parse(it.results) : (it.results || {});
      const notes = typeof it.notes === 'string' ? JSON.parse(it.notes) : (it.notes || []);
      let i = it.step, state = 'sending', message = null;
      const parts = new Set();
      while (i < steps.length) {
        const s = steps[i];
        if (s.if && !fill(s.if, results)) { i++; continue; }
        const r = await step(s.path, fill(s.body, results), it.via);
        const err = r.status >= 200 && r.status < 300 && !r.body.error ? null : r.body;
        if (err && /_DOWN$|^WAKING$/.test(String(err.error || '')) && !err.unsure) { state = 'waiting'; message = (err.message || 'The software is waking up') + ' — applied by itself when it answers.'; paused = true; break; }
        if (err && err.unsure) { state = 'unsure'; message = 'The line dropped while it was being applied, so it may have been saved already. Check, then Send again — or Drop.'; break; }
        if (err) {
          const words = (s.who ? s.who + ': ' : '') + (err.message || err.error || 'Refused.');
          if (s.soft) { notes.push(words); i++; continue; }
          state = 'failed'; message = words; break;
        }
        results[s.as || String(i)] = r.body;
        partsOf(s.path).forEach((p) => parts.add(p));
        i++;
      }
      if (state === 'sending') {
        if (parts.size) await refresh([...parts]).catch(() => {});      /* the copy shows it before "done" */
        await q(`UPDATE console.changes SET state = 'done', step = $2, results = $3, notes = $4, done_at = now(),
                   took_ms = (EXTRACT(EPOCH FROM (now() - created_at)) * 1000)::int,
                   steps = (SELECT jsonb_agg(jsonb_build_object('path', x->>'path')) FROM jsonb_array_elements(steps) x) WHERE id = $1`,
        [it.id, i, JSON.stringify(results), JSON.stringify(notes)]);
      } else {
        /* a sleeping software: this change waits its turn again later; the others go on now */
        await q(`UPDATE console.changes SET state = $2, step = $3, results = $4, notes = $5, message = $6,
                   next_try_at = CASE WHEN $2 = 'waiting' THEN now() + make_interval(secs => $7::int / 1000.0) ELSE NULL END WHERE id = $1`,
          [it.id, state, i, JSON.stringify(results), JSON.stringify(notes), message, WAIT_MS()]);
      }
    }
  } finally {
    busy = false;
    /* the earliest change still waiting for a sleeping software */
    const next = (await q(`SELECT EXTRACT(EPOCH FROM (MIN(next_try_at) - now())) * 1000 AS ms FROM console.changes WHERE state = 'waiting'`).catch(() => [{}]))[0];
    if (next && next.ms != null) timer = setTimeout(() => run().catch(() => {}), Math.max(200, Math.min(WAIT_MS(), Number(next.ms))));
  }
}
/** at start: a change that was being applied when the service stopped may have gone — never sent again by itself */
export async function resumeChanges() {
  await q(`UPDATE console.changes SET state = 'unsure', message = 'The console service restarted while this was being applied — check, then Send again or Drop.' WHERE state = 'sending'`);
  kick();
}
