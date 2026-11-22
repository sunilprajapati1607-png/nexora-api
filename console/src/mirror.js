/**
 * Console 2.1 — the console's own copy of every software's customers (2026-11-22)
 * ----------------------------------------------------------------------
 * The user: "console is not acting fast with service … want same ui as erp which can backend sync with
 * service, and in speedy". Reading every software on every opening meant waiting for each sleeping free
 * service. Now the console keeps the last answer of each one — Sales & Costing's licences, each other
 * software's companies, the demo rules — in its own table (console.mirror), and one call
 * (GET /admin/api/snapshot) gives the consoles everything at once from that copy.
 *
 * The copy is read again only when somebody asks and it is older than a minute (in the background — the
 * answer never waits for it), after a change has been applied (changes.js), and on Refresh (?fresh=1).
 * Nothing reads the services on a timer: a free service left alone may still go to sleep.
 */
import { q } from './db.js';
import { softwareCall, REMOTE_IDS, PRODUCTS, asleep } from './software.js';
import { weightFromLicences } from './weight.js';
import { remoteFromBody, listRules } from './products.js';
import { listPayments } from './payments.js';

const STALE_MS = 60000;
export const KEYS = ['licences'].concat(REMOTE_IDS, ['rules']);
let mem = null;                  /* key → { body, at } */
const errs = {};                 /* key → { error, message, at } — the last reading that failed (not kept on disk) */
let running = null;

async function loadMirror() {
  if (mem) return mem;
  const rows = await q(`SELECT key, body, read_at FROM console.mirror`);
  mem = {};
  rows.forEach((r) => { mem[r.key] = { body: typeof r.body === 'string' ? JSON.parse(r.body) : r.body, at: new Date(r.read_at).getTime() }; });
  return mem;
}
async function keep(key, body) {
  mem[key] = { body, at: Date.now() };
  delete errs[key];
  await q(`INSERT INTO console.mirror (key, body, read_at) VALUES ($1, $2, now())
           ON CONFLICT (key) DO UPDATE SET body = EXCLUDED.body, read_at = now()`, [key, JSON.stringify(body)]);
}
async function readOne(k) {
  if (k === 'licences') {
    const r = await softwareCall('weight', 'GET', '/admin/api/licences');
    if (r.status === 200 && Array.isArray(r.body.companies)) return keep('licences', r.body);
    errs.licences = { error: r.body.error || 'WEIGHT_DOWN', message: r.body.message || asleep('weight').message, at: Date.now() };
    return;
  }
  if (k === 'rules') return keep('rules', await listRules());
  const r = await softwareCall(k, 'GET', '/admin/api/companies');
  if (r.status === 200 && Array.isArray(r.body.companies)) return keep(k, r.body);
  errs[k] = { error: r.body.error || k.toUpperCase() + '_DOWN', message: r.body.message || asleep(k).message, at: Date.now() };
}
/** Read these parts again from their services (all when none named). One reading at a time; a second ask joins it. */
export async function refresh(keys) {
  await loadMirror();
  const want = (keys && keys.length ? keys : KEYS).filter((k) => KEYS.includes(k));
  if (running) { await running.catch(() => {}); }
  running = Promise.all(want.map((k) => readOne(k).catch((e) => { errs[k] = { error: 'READ_FAILED', message: String(e.message || e).slice(0, 200), at: Date.now() }; })));
  try { await running; } finally { running = null; }
}
/** GET /admin/api/snapshot — everything a console shows, from the copy. fresh = read every service first. */
export async function snapshot(fresh) {
  await loadMirror();
  const missing = KEYS.filter((k) => !mem[k]);
  if (fresh || missing.length === KEYS.length) await refresh();
  else if (missing.length) await refresh(missing);
  const stale = KEYS.filter((k) => !mem[k] || Date.now() - mem[k].at > STALE_MS);
  if (stale.length && !running) refresh(stale).catch(() => {});      /* behind the answer */

  const lic = mem.licences ? mem.licences.body : Object.assign({ companies: [] }, errs.licences || { error: 'WEIGHT_DOWN', message: asleep('weight').message });
  const w = mem.licences ? weightFromLicences(mem.licences.body) : { ok: false, companies: [] };
  const known = new Set(w.companies.map((c) => c.id));
  const remotes = await Promise.all(REMOTE_IDS.map(async (id) => {
    const p = await remoteFromBody(id, mem[id] ? mem[id].body : null, w.companies, known, errs[id] || null);
    if (mem[id]) { p.readAt = new Date(mem[id].at).toISOString(); if (errs[id]) { p.stale = true; p.staleMessage = errs[id].message; } }
    return p;
  }));
  const weight = Object.assign({}, PRODUCTS[0], mem.licences ? { ok: true } : { ok: false, error: lic.error, message: lic.message });
  const payments = await listPayments({}).catch((e) => ({ error: 'PAYMENTS', message: e.message }));
  const ages = {};
  KEYS.forEach((k) => { ages[k] = mem[k] ? Math.round((Date.now() - mem[k].at) / 1000) : null; });
  const oldest = Math.min.apply(null, KEYS.map((k) => (mem[k] ? mem[k].at : Date.now())));
  return {
    licences: lic, products: { products: [weight].concat(remotes) }, payments,
    settings: mem.rules ? mem.rules.body : { error: 'RULES', message: 'Not read yet.' },
    at: new Date(oldest).toISOString(), ages, reading: !!running,
    problems: Object.keys(errs).map((k) => ({ part: k, error: errs[k].error, message: errs[k].message }))
  };
}
/** which parts a change touched */
export function partsOf(path) {
  const p = String(path || '').split('?')[0];
  if (/^\/admin\/api\/(company|licence|gst)$/.test(p)) return ['licences'];
  const m = /^\/admin\/api\/(fabric|erp|consult)$/.exec(p);
  return m ? [m[1]] : [];
}
export function forgetMirror() { mem = null; Object.keys(errs).forEach((k) => delete errs[k]); }
