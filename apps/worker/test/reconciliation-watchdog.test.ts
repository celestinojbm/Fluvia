import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@fluvia/config';
import { createPool, type Pool } from '@fluvia/db';
import { ReconciliationService } from '@fluvia/reconciliation';
import {
  ReconciliationWatchdog,
  discrepancyCount,
  type ReconciliationSweepResult,
} from '../src/reconciliation-watchdog.js';

/**
 * F4-02 — el barrido continuo de conciliación: concilia cross-tenant los
 * reportes con periodo cerrado (`open` + `period_end <= now()`) invocando
 * sweep_settlement_reports() con el rol fluvia_worker (sin privilegios de
 * tabla). Se asserta por reporte (getSummary/getReport bajo RLS), no por
 * conteos globales del barrido, que dependen del resto de la suite.
 */

let workerPool: Pool;
let appPool: Pool;
let adminPool: Pool;
let service: ReconciliationService;

// Periodo YA CERRADO: period_end en el pasado -> lo barre el watchdog.
const CLOSED_START = new Date('2020-01-01T00:00:00Z');
const CLOSED_END = new Date('2020-02-01T00:00:00Z');
const CLOSED_IN = new Date('2020-01-15T12:00:00Z');

async function newTenant(label: string): Promise<string> {
  return adminPool
    .query<{ id: string }>(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id`, [
      `${label} ${randomUUID().slice(0, 8)}`,
      `${label.toLowerCase()}-${randomUUID()}`,
    ])
    .then((r) => r.rows[0]!.id);
}

async function newMerchant(org: string): Promise<string> {
  return adminPool
    .query<{ id: string }>(`INSERT INTO merchants (tenant_id, name) VALUES ($1, $2) RETURNING id`, [
      org,
      `rw-shop-${randomUUID().slice(0, 8)}`,
    ])
    .then((r) => r.rows[0]!.id);
}

async function seedSucceededAttempt(
  org: string,
  merchant: string,
  providerRef: string,
  amount: number,
  resolvedAt: Date,
  currency = 'COP',
  { provider = 'mock', status = 'succeeded' } = {}
): Promise<void> {
  const intent = (
    await adminPool.query<{ id: string }>(
      `INSERT INTO payment_intents
         (tenant_id, merchant_id, amount, currency, status, capture_method, amount_captured, succeeded_at)
       VALUES ($1, $2, $3, $4, 'succeeded', 'automatic', $3, $5) RETURNING id`,
      [org, merchant, amount, currency, resolvedAt]
    )
  ).rows[0]!.id;
  await adminPool.query(
    `INSERT INTO payment_attempts
       (tenant_id, intent_id, attempt_number, provider, provider_ref, status, amount, currency, resolved_at)
     VALUES ($1, $2, 1, $7, $3, $8, $4, $5, $6)`,
    [org, intent, providerRef, amount, currency, resolvedAt, provider, status]
  );
}

beforeAll(async () => {
  const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'error' });
  workerPool = createPool({ connectionString: config.db.worker, max: 2 });
  appPool = createPool({ connectionString: config.db.app, max: 4 });
  adminPool = createPool({ connectionString: config.db.admin, max: 2 });
  service = new ReconciliationService(appPool);
}, 30_000);

afterAll(async () => {
  await Promise.all([workerPool.end(), appPool.end(), adminPool.end()]);
});

/** Deja pasar el tiempo sobre un reporte y sus líneas. */
async function age(reportId: string, by: string): Promise<void> {
  const c = await adminPool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL session_replication_role = replica`);
    for (const [table, key] of [
      ['settlement_reports', 'id'],
      ['settlement_lines', 'report_id'],
    ]) {
      await c.query(
        `UPDATE ${table} SET created_at = created_at - $2::interval WHERE ${key} = $1`,
        [reportId, by]
      );
    }
    await c.query('COMMIT');
  } finally {
    c.release();
  }
}

describe('ReconciliationWatchdog (F4-02)', () => {
  it('runOnce returns non-negative integer counts', async () => {
    const wd = new ReconciliationWatchdog(workerPool);
    const r = await wd.runOnce();
    for (const v of Object.values(r)) {
      expect(Number.isInteger(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(0);
    }
  });

  it('reconciles a sealed report cross-tenant and classifies every reference', async () => {
    const org = await newTenant('RW');
    const merchant = await newMerchant(org);
    // Lado ledger (intentos succeeded 'mock', dentro del periodo cerrado).
    await seedSucceededAttempt(org, merchant, 'rw_match', 50_000, CLOSED_IN);
    await seedSucceededAttempt(org, merchant, 'rw_mismatch', 30_000, CLOSED_IN);
    await seedSucceededAttempt(org, merchant, 'rw_only_ledger', 20_000, CLOSED_IN);

    const report = await service.createReport(org, {
      provider: 'mock',
      currency: 'COP',
      periodStart: CLOSED_START,
      periodEnd: CLOSED_END,
    });
    await service.addLines(org, report.id, [
      { providerRef: 'rw_match', amount: 50_000n, settledAt: CLOSED_IN },
      { providerRef: 'rw_mismatch', amount: 29_000n, settledAt: CLOSED_IN }, // difiere
      { providerRef: 'rw_only_provider', amount: 15_000n, settledAt: CLOSED_IN },
    ]);

    await age(report.id, '20 minutes');
    await new ReconciliationWatchdog(workerPool).runOnce();

    // El reporte quedó conciliado por el barrido (no lo tocamos a mano).
    expect((await service.getReport(org, report.id)).status).toBe('reconciled');
    expect(await service.getSummary(org, report.id)).toEqual({
      matched: 1,
      amount_mismatch: 1,
      currency_mismatch: 0,
      missing_at_provider: 1, // rw_only_ledger
      missing_in_ledger: 1, // rw_only_provider
    });
  });

  it('classifies a settlement in another currency exactly like the per-tenant engine (#84)', async () => {
    // El MISMO escenario, una vez por el barrido y otra por el motor: si las dos
    // copias de la clasificación divergen, este test falla.
    const run = async (how: 'sweep' | 'engine') => {
      const org = await newTenant(`RW-FX-${how}`);
      const merchant = await newMerchant(org);
      await seedSucceededAttempt(org, merchant, 'fx_other', 10_000, CLOSED_IN, 'USD');
      await seedSucceededAttempt(org, merchant, 'fx_twice', 700, CLOSED_IN, 'USD');
      await seedSucceededAttempt(org, merchant, 'fx_twice', 900, new Date(+CLOSED_IN + 1), 'EUR');
      await seedSucceededAttempt(org, merchant, 'fx_both', 500, CLOSED_IN, 'USD');
      await seedSucceededAttempt(org, merchant, 'fx_both', 500, CLOSED_IN, 'COP');
      await seedSucceededAttempt(org, merchant, 'fx_late', 300, CLOSED_END, 'USD');
      await seedSucceededAttempt(org, merchant, 'fx_unreported', 300, CLOSED_IN, 'USD');
      const report = await service.createReport(org, {
        provider: 'mock',
        currency: 'COP',
        periodStart: CLOSED_START,
        periodEnd: CLOSED_END,
      });
      await service.addLines(
        org,
        report.id,
        [
          ['fx_other', 10_000n],
          ['fx_twice', 700n],
          ['fx_both', 500n],
          ['fx_late', 300n],
          ['fx_none', 42n],
        ].map(([ref, amount]) => ({
          providerRef: ref as string,
          amount: amount as bigint,
          settledAt: CLOSED_IN,
        }))
      );
      await age(report.id, '20 minutes');
      const metrics =
        how === 'sweep'
          ? await new ReconciliationWatchdog(workerPool).runOnce()
          : (await service.reconcile(org, report.id), null);
      const entries = await service.listEntries(org, report.id, { limit: 500 });
      return {
        metrics,
        entries: entries.map((e) => ({ ...e, paymentIntentId: !!e.paymentIntentId })),
      };
    };

    const engine = await run('engine');
    const sweep = await run('sweep');
    expect(sweep.entries).toEqual(engine.entries);
    expect(sweep.entries.map((e) => [e.providerRef, e.status, e.ledgerCurrency])).toEqual([
      ['fx_other', 'currency_mismatch', 'USD'],
      ['fx_twice', 'currency_mismatch', 'USD'], // una sola fila: el cobro más antiguo
      ['fx_both', 'matched', null], // la moneda del reporte siempre gana
      ['fx_late', 'missing_in_ledger', null], // fuera del periodo, como hasta ahora
      ['fx_none', 'missing_in_ledger', null],
    ]);
    expect(sweep.metrics!.currencyMismatch).toBeGreaterThanOrEqual(2);
  });

  it('never borrows the other-currency charge of another tenant, provider or failed attempt (#84)', async () => {
    // El barrido es SECURITY DEFINER y cross-tenant: aquí NO hay RLS que tape un
    // filtro perdido; el aislamiento depende solo de los predicados del CTE.
    const org = await newTenant('RW-FX-ISO');
    const merchant = await newMerchant(org);
    const other = await newTenant('RW-FX-ISO-OTHER');
    const refs = ['tenant', 'provider', 'failed'].map((r) => `iso_${r}_${randomUUID()}`);
    const [byTenant, byProvider, byStatus] = refs as [string, string, string];
    await seedSucceededAttempt(other, await newMerchant(other), byTenant, 100, CLOSED_IN, 'USD');
    await seedSucceededAttempt(org, merchant, byProvider, 100, CLOSED_IN, 'USD', {
      provider: 'other_psp',
    });
    await seedSucceededAttempt(org, merchant, byStatus, 100, CLOSED_IN, 'USD', {
      status: 'failed',
    });
    const report = await service.createReport(org, {
      provider: 'mock',
      currency: 'COP',
      periodStart: CLOSED_START,
      periodEnd: CLOSED_END,
    });
    await service.addLines(
      org,
      report.id,
      refs.map((providerRef) => ({ providerRef, amount: 100n, settledAt: CLOSED_IN }))
    );

    await age(report.id, '20 minutes');
    await new ReconciliationWatchdog(workerPool).runOnce();

    const entries = await service.listEntries(org, report.id, { limit: 500 });
    expect(entries).toHaveLength(3);
    for (const ref of refs) {
      expect(entries.find((e) => e.providerRef === ref)).toMatchObject({
        status: 'missing_in_ledger',
        ledgerAmount: null,
        ledgerCurrency: null,
        paymentIntentId: null,
      });
    }
  });

  it('leaves an OPEN period untouched (period_end still in the future)', async () => {
    const org = await newTenant('RW-OPEN');
    const merchant = await newMerchant(org);
    const future = new Date(Date.now() + 365 * 24 * 3600 * 1000);
    const report = await service.createReport(org, {
      provider: 'mock',
      currency: 'COP',
      periodStart: CLOSED_START,
      periodEnd: future,
    });
    await seedSucceededAttempt(org, merchant, 'rw_future', 10_000, CLOSED_IN);
    await service.addLines(org, report.id, [
      { providerRef: 'rw_future', amount: 10_000n, settledAt: CLOSED_IN },
    ]);

    await new ReconciliationWatchdog(workerPool).runOnce();

    // Periodo aún abierto: el barrido no lo sella ni produce entries.
    expect((await service.getReport(org, report.id)).status).toBe('open');
    expect(await service.getSummary(org, report.id)).toEqual({
      matched: 0,
      amount_mismatch: 0,
      currency_mismatch: 0,
      missing_in_ledger: 0,
      missing_at_provider: 0,
    });
  });

  it('is idempotent: a reconciled report is not re-swept nor duplicated', async () => {
    const org = await newTenant('RW-IDEM');
    const merchant = await newMerchant(org);
    await seedSucceededAttempt(org, merchant, 'rw_idem', 7_000, CLOSED_IN);
    const report = await service.createReport(org, {
      provider: 'mock',
      currency: 'COP',
      periodStart: CLOSED_START,
      periodEnd: CLOSED_END,
    });
    await service.addLines(org, report.id, [
      { providerRef: 'rw_idem', amount: 7_000n, settledAt: CLOSED_IN },
    ]);

    await age(report.id, '20 minutes');
    await new ReconciliationWatchdog(workerPool).runOnce();
    const first = await service.listEntries(org, report.id, { limit: 500 });
    // Segundo barrido: el reporte ya no está `open`, no re-concilia (guard status).
    await new ReconciliationWatchdog(workerPool).runOnce();
    const second = await service.listEntries(org, report.id, { limit: 500 });

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect((await service.getReport(org, report.id)).status).toBe('reconciled');
  });

  it('no cierra un reporte recién creado antes de que lleguen sus líneas', async () => {
    const org = await newTenant('RW-LATE');
    const merchant = await newMerchant(org);
    await seedSucceededAttempt(org, merchant, 'rw_late_1', 7_000, CLOSED_IN);
    await seedSucceededAttempt(org, merchant, 'rw_late_2', 8_000, CLOSED_IN);
    const report = await service.createReport(org, {
      provider: 'mock',
      currency: 'COP',
      periodStart: CLOSED_START,
      periodEnd: CLOSED_END,
    });
    const wd = new ReconciliationWatchdog(workerPool);
    // Creado hace una hora y sin líneas: el archivo puede estar en camino.
    await age(report.id, '1 hour');
    await wd.runOnce();
    await service.addLines(org, report.id, [
      { providerRef: 'rw_late_1', amount: 7_000n, settledAt: CLOSED_IN },
    ]);
    // Entre dos lotes del mismo archivo tampoco se cierra.
    await wd.runOnce();
    await service.addLines(org, report.id, [
      { providerRef: 'rw_late_2', amount: 8_000n, settledAt: CLOSED_IN },
    ]);
    await age(report.id, '20 minutes');
    await wd.runOnce();
    expect(await service.getSummary(org, report.id)).toEqual({
      matched: 2,
      amount_mismatch: 0,
      currency_mismatch: 0,
      missing_in_ledger: 0,
      missing_at_provider: 0,
    });
  });

  it('la espera cuenta desde el cierre del periodo, no desde que se creó el reporte', async () => {
    const org = await newTenant('RW-EARLY');
    const merchant = await newMerchant(org);
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
    await seedSucceededAttempt(org, merchant, 'rw_early_1', 7_000, hoursAgo(10));
    await seedSucceededAttempt(org, merchant, 'rw_early_2', 8_000, hoursAgo(9));
    const period = (start: number) =>
      service.createReport(org, {
        provider: 'mock',
        currency: 'COP',
        periodStart: hoursAgo(start),
        periodEnd: hoursAgo(0.05),
      });
    // Creados días antes: uno sin líneas y otro con un adelanto a mitad de periodo.
    const empty = await period(48);
    const partial = await period(49);
    await service.addLines(org, partial.id, [
      { providerRef: 'rw_early_1', amount: 7_000n, settledAt: hoursAgo(10) },
    ]);
    await age(empty.id, '3 days');
    await age(partial.id, '3 days');
    await new ReconciliationWatchdog(workerPool).runOnce();
    const st = await adminPool.query(
      `SELECT status FROM settlement_reports WHERE id = ANY($1::uuid[])`,
      [[empty.id, partial.id]]
    );
    expect(st.rows).toEqual([{ status: 'open' }, { status: 'open' }]);
  });

  it('un día sin líneas cierra el reporte y señala lo que falta en el proveedor', async () => {
    const org = await newTenant('RW-NONE');
    const merchant = await newMerchant(org);
    await seedSucceededAttempt(org, merchant, 'rw_none', 7_000, CLOSED_IN);
    const report = await service.createReport(org, {
      provider: 'mock',
      currency: 'COP',
      periodStart: CLOSED_START,
      periodEnd: CLOSED_END,
    });
    await age(report.id, '25 hours');
    await new ReconciliationWatchdog(workerPool).runOnce();
    expect((await service.getSummary(org, report.id)).missing_at_provider).toBe(1);
  });

  it('discrepancyCount sums the non-matched classes', () => {
    const r: ReconciliationSweepResult = {
      reportsReconciled: 1,
      matched: 3,
      amountMismatch: 2,
      currencyMismatch: 5,
      missingInLedger: 1,
      missingAtProvider: 4,
    };
    expect(discrepancyCount(r)).toBe(12);
  });

  it('onResult observer fires and its failure never breaks the job', async () => {
    const wd = new ReconciliationWatchdog(
      workerPool,
      { info: () => undefined, error: () => undefined },
      {
        onResult: () => {
          throw new Error('observer exploded');
        },
      }
    );
    await expect(wd.runOnce()).resolves.toBeDefined();
  });
});
