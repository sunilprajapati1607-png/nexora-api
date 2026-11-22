/**
 * Nexora Console — its own tables, in the schema "console" (the Supabase project "nexora").
 *
 * Only what is the console's own lives here: which company of one software belongs to which Sales &
 * Costing company (product_links), the owner's payments ledger (customer_payments) and what was done
 * from the consoles (events). Licences, plans and demo rules stay on each software's own service.
 */
import { createClient } from './pgmini.js';

export const pool = createClient(process.env.DATABASE_URL, process.env.PG_POOL || 3);
export const q = (text, params) => pool.query(text, params);

let ready = null;
export function ensureSchema() {
  if (!ready) {
    ready = (async () => {
      await q(`CREATE SCHEMA IF NOT EXISTS console`);
      await q(`CREATE TABLE IF NOT EXISTS console.product_links (
        product    TEXT NOT NULL,
        remote_id  TEXT NOT NULL,
        company_id BIGINT,
        linked_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (product, remote_id)
      )`);
      await q(`CREATE TABLE IF NOT EXISTS console.customer_payments (
        id            BIGSERIAL PRIMARY KEY,
        software      TEXT NOT NULL,
        company_id    BIGINT,
        fabric_id     TEXT,
        customer_name TEXT NOT NULL,
        plan          TEXT,
        plan_name     TEXT,
        kind          TEXT NOT NULL DEFAULT 'RENEWAL',
        amount        NUMERIC(14,2) NOT NULL,
        paid_on       DATE NOT NULL,
        mode          TEXT,
        reference     TEXT,
        valid_from    DATE,
        valid_to      DATE,
        note          TEXT,
        via           TEXT,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
        deleted_at    TIMESTAMPTZ
      )`);
      await q(`CREATE INDEX IF NOT EXISTS console_payments_company ON console.customer_payments (company_id)`);
      await q(`CREATE TABLE IF NOT EXISTS console.events (
        id      BIGSERIAL PRIMARY KEY,
        at      TIMESTAMPTZ NOT NULL DEFAULT now(),
        event   TEXT NOT NULL,
        detail  JSONB
      )`);
      await q(`CREATE INDEX IF NOT EXISTS console_events_at ON console.events (at DESC)`);
      /* 2026-11-08 — invoices: the seller's settings, the numbers per series and year, the invoices themselves */
      await q(`CREATE TABLE IF NOT EXISTS console.settings (key TEXT PRIMARY KEY, value JSONB NOT NULL, changed_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      await q(`CREATE TABLE IF NOT EXISTS console.invoice_counters (series TEXT NOT NULL, fy TEXT NOT NULL, last INTEGER NOT NULL, PRIMARY KEY (series, fy))`);
      await q(`CREATE TABLE IF NOT EXISTS console.invoices (
        id BIGSERIAL PRIMARY KEY, number TEXT NOT NULL UNIQUE, series TEXT NOT NULL, kind TEXT NOT NULL, gst BOOLEAN NOT NULL, fy TEXT NOT NULL, seq INTEGER NOT NULL,
        day DATE NOT NULL, payment_id BIGINT, software TEXT NOT NULL, company_id BIGINT, remote_id TEXT,
        seller JSONB NOT NULL, customer JSONB NOT NULL, lines JSONB NOT NULL, inclusive BOOLEAN NOT NULL,
        taxable NUMERIC(14,2) NOT NULL, cgst_rate NUMERIC(5,2), cgst NUMERIC(14,2), sgst_rate NUMERIC(5,2), sgst NUMERIC(14,2), igst_rate NUMERIC(5,2), igst NUMERIC(14,2),
        round_off NUMERIC(6,2) NOT NULL DEFAULT 0, total NUMERIC(14,2) NOT NULL, total_words TEXT, intra BOOLEAN, place TEXT, notes TEXT,
        via TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), cancelled_at TIMESTAMPTZ, cancel_reason TEXT)`);
      await q(`CREATE INDEX IF NOT EXISTS console_invoices_payment ON console.invoices (payment_id)`);
      /* 2026-11-22 (2.1) — the console's own copy of each software's list, and changes applied behind */
      await q(`CREATE TABLE IF NOT EXISTS console.mirror (key TEXT PRIMARY KEY, body JSONB NOT NULL, read_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      await q(`CREATE TABLE IF NOT EXISTS console.changes (
        id BIGSERIAL PRIMARY KEY, client_id TEXT UNIQUE, label TEXT NOT NULL, cust TEXT, software TEXT, kind TEXT NOT NULL DEFAULT 'change',
        steps JSONB NOT NULL, step INTEGER NOT NULL DEFAULT 0, results JSONB NOT NULL DEFAULT '{}', notes JSONB NOT NULL DEFAULT '[]',
        state TEXT NOT NULL DEFAULT 'waiting', message TEXT, tries INTEGER NOT NULL DEFAULT 0, via TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), started_at TIMESTAMPTZ, done_at TIMESTAMPTZ, took_ms INTEGER, next_try_at TIMESTAMPTZ)`);
      await q(`CREATE INDEX IF NOT EXISTS console_changes_waiting ON console.changes (state, id)`);
      /* Supabase: nobody but this service reaches these through the public API */
      for (const t of ['product_links', 'customer_payments', 'events', 'settings', 'invoice_counters', 'invoices', 'mirror', 'changes']) {
        try { await q(`ALTER TABLE console.${t} ENABLE ROW LEVEL SECURITY`); } catch (e) { /* not Supabase */ }
      }
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

/** Never breaks a request. `via` = which console (web / android / desktop) and from where. */
export async function logEvent(event, detail) {
  try { await q(`INSERT INTO console.events (event, detail) VALUES ($1, $2)`, [event, detail ? JSON.stringify(detail) : null]); } catch (e) { /* fine */ }
}
