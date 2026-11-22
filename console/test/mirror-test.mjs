/**
 * Console 2.1 — the console's own copy (snapshot) and changes applied behind (2026-11-22).
 * Each software is a small local stand-in with its own key; a throw-away Postgres holds the console's tables.
 * Run: node test/mirror-test.mjs  (via scratchpad pgtest/run.mjs)
 */
import http from 'node:http';
process.env.DATABASE_URL = process.env.NEXORA_TEST_DB;
process.env.CONSOLE_ADMIN_KEY = 'console-key-0123456789-abcdef';
process.env.CONSOLE_CHANGE_WAIT_MS = '600';
const KEYS = { weight: 'weight-own-key', fabric: 'fabric-own-key-xyz', erp: 'erp-own-key-123', consult: 'consult-own-key-0123456789' };
['WEIGHT', 'FABRIC', 'ERP', 'CONSULT'].forEach((s) => { process.env[s + '_WAIT_MS'] = '1500'; });
const day = 86400000, iso = (n) => new Date(Date.now() + n * day).toISOString();
const seen = { weight: [], fabric: [], erp: [], consult: [] };
const st = { erpAsleep: false, dropFabric: 0 };
const W = { companies: [{ id: 1, name: 'Alpha Sacks', gstin: '24AAAAA0001A1Z1', plan: 'PRO', state: 'LICENSED', is_demo: false, expires_at: iso(100), seats: 5 }], next: 50 };
const R = {
  fabric: { companies: [{ id: 11, name: 'Alpha Sacks', gstin: '24AAAAA0001A1Z1', state: 'LICENSED', plan: 'STANDARD', expiresAt: iso(200) }], del: true, next: 70 },
  erp: { companies: [{ id: 21, name: 'Echo Mills', gstin: '24EEEEE0005E1Z5', state: 'DEMO', plan: 'STANDARD', expiresAt: iso(6) }], del: false, next: 80 },
  consult: { companies: [{ id: 31, name: 'Echo Mills', gstin: '24EEEEE0005E1Z5', state: 'LICENSED', plan: 'FIRM', expiresAt: iso(300) }], del: true, next: 90 }
};
function standIn(id) {
  return http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const send = (o, s) => { res.writeHead(s || 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      seen[id].push({ method: req.method, url: req.url, body: raw });
      if (id === 'erp' && st.erpAsleep) { res.writeHead(429, { 'content-type': 'text/plain' }); return res.end('Too Many Requests'); }
      if (id === 'fabric' && req.method === 'POST' && st.dropFabric > 0) { st.dropFabric--; return req.socket.destroy(); }
      if (req.headers['x-admin-key'] !== KEYS[id]) return send({ error: 'Not allowed.' }, 403);
      const b = raw ? JSON.parse(raw) : {};
      if (id === 'weight') {
        if (req.url === '/admin/api/licences') return send({ companies: W.companies, licences: [], archived: [] });
        if (req.url.startsWith('/admin/api/software-settings')) return send({ software: [{ id: 'weight', ok: true, settings: { trialDays: 15 } }] });
        if (req.url === '/admin/api/company' && req.method === 'POST') {
          if (b.action === 'create') { const c = { id: ++W.next, name: b.name, gstin: b.gstin || '', plan: b.plan || 'PRO', state: 'LICENSED', is_demo: false, expires_at: iso(b.days || 365), seats: b.seats || 1, licence_key: 'NXS-NEW-' + W.next }; W.companies.push(c); return send({ ok: true, company: c }); }
          const c = W.companies.find((x) => x.id === b.id); if (!c) return send({ error: 'No such company.' }, 404);
          if (b.action === 'seats') { if (!(b.seats >= 1 && b.seats <= 500)) return send({ error: 'Seats must be 1 to 500.' }, 400); c.seats = b.seats; }
          if (b.action === 'extend') c.expires_at = new Date(new Date(c.expires_at).getTime() + b.days * day).toISOString();
          if (b.action === 'suspend') c.state = 'SUSPENDED';
          if (b.action === 'restore') c.state = 'LICENSED';
          return send({ ok: true, company: c });
        }
        return send({ error: 'No such console call.' }, 404);
      }
      const S = R[id];
      if (req.url === '/admin/api/companies') return send({ companies: S.companies });
      if (req.url === '/admin/api/settings') return send({ ok: true, settings: { trialDays: 7, demoSeats: 3 } });
      if (req.url === '/admin/api/company' && req.method === 'POST') {
        if (b.action === 'create') { const c = { id: ++S.next, name: b.name, gstin: b.gstin, state: b.state || 'DEMO', expiresAt: iso(b.days || 7), licenceKey: id.toUpperCase() + '-' + S.next }; S.companies.push(c); return send({ ok: true, company: c }); }
        const c = S.companies.find((x) => x.id === Number(b.id)); if (!c) return send({ error: 'No such company.' }, 404);
        if ((b.action === 'delete' || b.action === 'undelete') && !S.del) return send({ error: 'Unknown action: ' + b.action }, 400);
        if (b.action === 'delete') c.deletedAt = new Date().toISOString();
        if (b.action === 'undelete') delete c.deletedAt;
        if (b.action === 'suspend') c.state = 'SUSPENDED';
        if (b.action === 'resume') c.state = 'LICENSED';
        if (b.days) c.expiresAt = iso(b.days);
        return send({ ok: true, company: c });
      }
      if (req.url === '/admin/api/plans') return send({ plans: [], features: [] });
      return send({ error: 'No such console call.' }, 404);
    });
  });
}
for (const id of Object.keys(KEYS)) {
  const s = standIn(id); await new Promise((r) => s.listen(0, '127.0.0.1', r));
  process.env[id.toUpperCase() + '_URL'] = 'http://127.0.0.1:' + s.address().port;
  process.env[id.toUpperCase() + '_KEY'] = KEYS[id];
}
const mod = await import('../src/index.js');
const app = mod.default;
const { q, ensureSchema } = await import('../src/db.js');
await ensureSchema();
await q(`TRUNCATE console.mirror, console.changes, console.product_links, console.customer_payments, console.events RESTART IDENTITY`);

let pass = 0, fail = 0;
const ok = (l, c, got) => { console.log((c ? '  PASS  ' : '  FAIL  ') + l + (c ? '' : '   got: ' + JSON.stringify(got).slice(0, 400))); c ? pass++ : fail++; };
const call = async (path, body) => {
  const r = await app.fetch(new Request('https://c.test' + path, { method: body ? 'POST' : 'GET', headers: Object.assign({ 'x-admin-key': process.env.CONSOLE_ADMIN_KEY, 'x-console': 'desktop' }, body ? { 'content-type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined }));
  return { status: r.status, body: await r.json() };
};
const clear = () => Object.keys(seen).forEach((k) => { seen[k].length = 0; });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = async (id, want, ms) => { for (let i = 0; i < (ms || 15000) / 100; i++) { const c = (await call('/admin/api/changes?ids=' + id)).body.changes[0]; if (c && (want ? want.includes(c.state) : !['waiting', 'sending'].includes(c.state))) return c; await wait(100); } return (await call('/admin/api/changes?ids=' + id)).body.changes[0]; };
const posts = (sw, action) => seen[sw].filter((s) => s.method === 'POST' && (!action || JSON.parse(s.body || '{}').action === action));

console.log('\nTHE CONSOLE’S OWN COPY');
let r = await call('/admin/api/snapshot');
const P = (b, id) => b.products.products.find((p) => p.id === id);
ok('first opening: everything in one answer — licences, the 3 other software, payments, demo rules', r.status === 200 && r.body.licences.companies.length === 1 && P(r.body, 'fabric').companies.length === 1 && P(r.body, 'erp').ok && P(r.body, 'consult').ok && Array.isArray(r.body.payments.payments) && Array.isArray(r.body.settings.software), r.body);
ok('…Alpha’s Fabric Stock company is joined by GSTIN', P(r.body, 'fabric').companies[0].companyId === '1', P(r.body, 'fabric').companies[0]);
clear();
const t0 = Date.now(); r = await call('/admin/api/snapshot'); const took = Date.now() - t0;
ok('second opening within a minute: from the copy — not one software is asked (' + took + ' ms)', r.status === 200 && !Object.values(seen).some((s) => s.length), Object.keys(seen).map((k) => k + ':' + seen[k].length));
mod.forgetMirror(); clear();
r = await call('/admin/api/snapshot');
ok('after a restart the copy comes from the console’s own table — still no software asked', r.status === 200 && r.body.licences.companies.length === 1 && !Object.values(seen).some((s) => s.length), allSeenCount());
function allSeenCount() { return Object.keys(seen).map((k) => k + ':' + seen[k].length); }
st.erpAsleep = true;
r = await call('/admin/api/snapshot?fresh=1');
ok('ERP asleep on Refresh: its companies still shown from the copy, marked as an older reading', P(r.body, 'erp').ok && P(r.body, 'erp').companies.length === 1 && P(r.body, 'erp').stale === true && r.body.problems.some((p) => p.part === 'erp'), P(r.body, 'erp'));
st.erpAsleep = false;

console.log('\nCHANGES — SAVED ON THE CONSOLE, APPLIED BEHIND');
clear();
const t1 = Date.now();
r = await call('/admin/api/changes', { clientId: 'pc1-1', label: '30 days for Alpha', cust: 'w1', sw: 'weight', steps: [{ path: '/admin/api/company', body: { id: 1, action: 'extend', days: 30 }, who: 'Sales & Costing' }] });
ok('the answer comes at once, before the software is asked (' + (Date.now() - t1) + ' ms)', r.status === 200 && r.body.change.id > 0 && ['waiting', 'sending'].includes(r.body.change.state), r.body);
const c1 = await settle(r.body.change.id);
ok('…then it is applied: extend 30 sent once to Sales & Costing, done', c1.state === 'done' && posts('weight', 'extend').length === 1, [c1, posts('weight').length]);
r = await call('/admin/api/snapshot');
ok('…and the copy already shows it (read again before “done”)', new Date(r.body.licences.companies[0].expires_at).getTime() > Date.now() + 125 * day, r.body.licences.companies[0].expires_at);
clear();
r = await call('/admin/api/changes', { clientId: 'pc1-1', label: 'again', steps: [{ path: '/admin/api/company', body: { id: 1, action: 'extend', days: 30 } }] });
await wait(500);
ok('the same change sent twice (same client id) is ONE change — nothing sent again', r.body.change.id === c1.id && posts('weight').length === 0, [r.body.change.id, posts('weight').length]);
r = await call('/admin/api/changes', { clientId: 'pc1-2', label: 'seats 900', cust: 'w1', steps: [{ path: '/admin/api/company', body: { id: 1, action: 'seats', seats: 900 }, who: 'Sales & Costing' }] });
let c = await settle(r.body.change.id);
ok('a refusal keeps the software’s own words', c.state === 'failed' && /Seats must be 1 to 500/.test(c.message), c);
r = await call('/admin/api/changes', { action: 'drop', id: c.id });
ok('…Drop takes it away', r.status === 200 && (await call('/admin/api/changes?ids=' + c.id)).body.changes[0].state === 'dropped', r.body);

console.log('\nA SLEEPING SOFTWARE NEVER HOLDS UP THE OTHERS');
st.erpAsleep = true; clear();
const e1 = (await call('/admin/api/changes', { clientId: 'pc1-3', label: 'ERP 40 days', sw: 'erp', steps: [{ path: '/admin/api/erp', body: { action: 'update', id: 21, days: 40 }, who: 'MSME ERP' }] })).body.change;
const f1 = (await call('/admin/api/changes', { clientId: 'pc1-4', label: 'Fabric suspend', sw: 'fabric', steps: [{ path: '/admin/api/fabric', body: { action: 'suspend', id: 11 }, who: 'Fabric Stock' }] })).body.change;
c = await settle(f1.id, ['done', 'failed']);
const e1w = (await call('/admin/api/changes?ids=' + e1.id)).body.changes[0];
ok('ERP asleep: its change waits (said why) while the Fabric Stock change after it is done', c.state === 'done' && e1w.state === 'waiting' && /waking/i.test(e1w.message), [c.state, e1w]);
await wait(300); clear(); st.erpAsleep = false;   /* what Render answered while asleep never reached the service */
c = await settle(e1.id, ['done', 'failed'], 20000);
ok('…ERP wakes: the change goes by itself, once', c.state === 'done' && posts('erp', 'update').length === 1, [c, posts('erp').length]);

console.log('\nA LINE THAT DROPS AFTER THE CHANGE WENT');
clear(); st.dropFabric = 1;
r = await call('/admin/api/changes', { clientId: 'pc1-5', label: 'Fabric resume', sw: 'fabric', steps: [{ path: '/admin/api/fabric', body: { action: 'resume', id: 11 } }] });
c = await settle(r.body.change.id, ['unsure', 'done', 'failed']);
await wait(1500);
ok('kept as “check it” and never sent again by itself', c.state === 'unsure' && posts('fabric', 'resume').length === 1, [c.state, posts('fabric', 'resume').length]);
await call('/admin/api/changes', { action: 'retry', id: c.id });
c = await settle(c.id);
ok('…Send again sends it, once more', c.state === 'done' && posts('fabric', 'resume').length === 2, [c.state, posts('fabric', 'resume').length]);

console.log('\nA NEW CUSTOMER IN SEVERAL SOFTWARE, AND DELETE / RESTORE');
clear();
r = await call('/admin/api/changes', { clientId: 'pc1-6', label: 'New customer Zeta', kind: 'newcust', steps: [
  { path: '/admin/api/company', as: 'w', who: 'Sales & Costing', body: { action: 'create', name: 'Zeta Plant', gstin: '24ZZZZZ0009Z1Z9', days: 365 } },
  { path: '/admin/api/consult', as: 'consult', soft: true, who: 'Nexora Consult', body: { action: 'create', name: 'Zeta Plant', state: 'DEMO', days: 7, linkTo: { $from: 'w', $path: 'company.id' } } }] });
c = await settle(r.body.change.id);
const link = await q(`SELECT company_id FROM console.product_links WHERE product = 'consult' AND remote_id = $1`, [String(c.results.consult.company.id)]);
ok('made in Sales & Costing, then in Consult linked to it — the keys come back with “done”', c.state === 'done' && c.results.w.company.licence_key === 'NXS-NEW-51' && link.length === 1 && String(link[0].company_id) === '51', [c, link]);
r = await call('/admin/api/changes', { clientId: 'pc1-7', label: 'Delete Alpha Fabric', sw: 'fabric', steps: [{ path: '/admin/api/fabric', body: { action: 'delete', id: 11, confirmName: 'Alpha Sacks' } }] });
c = await settle(r.body.change.id);
r = await call('/admin/api/snapshot');
ok('delete on a software that has it: gone from the list, listed under deleted (Restore)', c.state === 'done' && !P(r.body, 'fabric').companies.length && P(r.body, 'fabric').deleted.length === 1, [c.state, P(r.body, 'fabric')]);
r = await call('/admin/api/changes', { clientId: 'pc1-8', label: 'Restore', sw: 'fabric', steps: [{ path: '/admin/api/fabric', body: { action: 'undelete', id: 11 } }] });
c = await settle(r.body.change.id);
r = await call('/admin/api/snapshot');
ok('…undelete puts it back', c.state === 'done' && P(r.body, 'fabric').companies.length === 1 && !P(r.body, 'fabric').deleted.length, P(r.body, 'fabric'));
r = await call('/admin/api/changes', { clientId: 'pc1-9', label: 'Delete Echo ERP', sw: 'erp', steps: [{ path: '/admin/api/erp', body: { action: 'delete', id: 21 }, who: 'MSME ERP' }] });
c = await settle(r.body.change.id);
ok('a software that has no delete yet says so in its own words', c.state === 'failed' && /Unknown action: delete/.test(c.message), c);

console.log('\nWHAT IS REFUSED');
for (const [l, b] of [['a path that is not a change', { steps: [{ path: '/admin/api/payments', body: {} }] }], ['no steps', { steps: [] }], ['a step without an object', { steps: [{ path: '/admin/api/company', body: 'x' }] }]]) {
  r = await call('/admin/api/changes', b); ok('refused: ' + l, r.status === 400, r);
}
r = await app.fetch(new Request('https://c.test/admin/api/changes', { method: 'POST', headers: { 'x-admin-key': 'wrong-wrong-wrong-key' }, body: '{}' }));
ok('refused: the wrong console key', r.status === 401, r.status);

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
