import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '@fluvia/db/testing';
import {
  ReconciliationService,
  SettlementLineConflictError,
  ReportAlreadyReconciledError,
  SettlementReportNotFoundError,
} from '../src/index.js';

/**
 * F4-01a — motor de conciliación contra PG real. Se siembran intentos
 * `succeeded` (lado ledger) con el pool admin y líneas de liquidación (lado
 * proveedor) por el servicio; el motor clasifica cada referencia.
 */

let ctx: TestContext;
let service: ReconciliationService;
let org: string;
let merchant: string;

const PERIOD_START = new Date('2026-06-01T00:00:00Z');
const PERIOD_END = new Date('2026-07-01T00:00:00Z');
const IN_PERIOD = new Date('2026-06-15T12:00:00Z');
const OUT_OF_PERIOD = new Date('2026-05-15T12:00:00Z');

async function seedSucceededAttempt(
  providerRef: string,
  amount: number,
  resolvedAt: Date,
  currency = 'COP'
): Promise<void> {
  const intent = (
    await ctx.admin.query<{ id: string }>(
      `INSERT INTO payment_intents
         (tenant_id, merchant_id, amount, currency, status, capture_method, amount_captured, succeeded_at)
       VALUES ($1, $2, $3, $4, 'succeeded', 'automatic', $3, $5) RETURNING id`,
      [org, merchant, amount, currency, resolvedAt]
    )
  ).rows[0]!.id;
  await ctx.admin.query(
    `INSERT INTO payment_attempts
       (tenant_id, intent_id, attempt_number, provider, provider_ref, status, amount, currency, resolved_at)
     VALUES ($1, $2, 1, 'mock', $3, 'succeeded', $4, $5, $6)`,
    [org, intent, providerRef, amount, currency, resolvedAt]
  );
}

beforeAll(async () => {
  ctx = await createTestContext();
  service = new ReconciliationService(ctx.app);
  org = await ctx.createTenant(`RECON ${randomUUID().slice(0, 8)}`);
  merchant = (
    await ctx.admin.query<{ id: string }>(
      'INSERT INTO merchants (tenant_id, name) VALUES ($1, $2) RETURNING id',
      [org, `recon-shop-${randomUUID().slice(0, 8)}`]
    )
  ).rows[0]!.id;
}, 30_000);

afterAll(async () => {
  await ctx.close();
});

describe('conciliación', () => {
  it('classifies matched / amount_mismatch / missing_in_ledger / missing_at_provider', async () => {
    // Lado ledger (intentos succeeded del proveedor 'mock', en periodo).
    await seedSucceededAttempt('ref_match', 50_000, IN_PERIOD);
    await seedSucceededAttempt('ref_mismatch', 30_000, IN_PERIOD);
    await seedSucceededAttempt('ref_only_ledger', 20_000, IN_PERIOD);
    // Fuera de periodo: NO debe entrar en la conciliación.
    await seedSucceededAttempt('ref_out_of_period', 99_000, OUT_OF_PERIOD);

    const report = await service.createReport(org, {
      provider: 'mock',
      currency: 'COP',
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    });
    // Lado proveedor.
    await service.addLines(org, report.id, [
      { providerRef: 'ref_match', amount: 50_000n, settledAt: IN_PERIOD },
      { providerRef: 'ref_mismatch', amount: 29_000n, settledAt: IN_PERIOD }, // difiere
      { providerRef: 'ref_only_provider', amount: 15_000n, settledAt: IN_PERIOD },
    ]);

    const summary = await service.reconcile(org, report.id);
    expect(summary).toEqual({
      matched: 1,
      amount_mismatch: 1,
      currency_mismatch: 0,
      missing_at_provider: 1, // ref_only_ledger
      missing_in_ledger: 1, // ref_only_provider
    });

    // El reporte quedó 'reconciled'.
    expect((await service.getReport(org, report.id)).status).toBe('reconciled');

    // Detalle del amount_mismatch: ambos montos presentes.
    const mismatches = await service.listEntries(org, report.id, { status: 'amount_mismatch' });
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0]!.providerRef).toBe('ref_mismatch');
    expect(mismatches[0]!.ledgerAmount).toBe('30000');
    expect(mismatches[0]!.providerAmount).toBe('29000');

    // El de fuera de periodo no aparece.
    const all = await service.listEntries(org, report.id, { limit: 500 });
    expect(all.map((e) => e.providerRef)).not.toContain('ref_out_of_period');
  });

  it('flags a charge settled in ANOTHER currency as currency_mismatch, not missing_in_ledger (#84)', async () => {
    // Mismo número en las dos monedas: 100,00 USD no es 100,00 VES.
    const ref = `fx_${randomUUID().slice(0, 8)}`;
    await seedSucceededAttempt(ref, 10_000, IN_PERIOD, 'USD');
    const report = await service.createReport(org, {
      provider: 'mock',
      currency: 'VES',
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    });
    await service.addLines(org, report.id, [
      { providerRef: ref, amount: 10_000n, settledAt: IN_PERIOD },
    ]);

    expect(await service.reconcile(org, report.id)).toEqual({
      matched: 0,
      amount_mismatch: 0,
      currency_mismatch: 1,
      missing_in_ledger: 0,
      missing_at_provider: 0,
    });
    const [entry] = await service.listEntries(org, report.id, { status: 'currency_mismatch' });
    expect(entry).toMatchObject({
      providerRef: ref,
      ledgerAmount: '10000',
      ledgerCurrency: 'USD',
      providerAmount: '10000',
    });
    const intent = await ctx.admin.query(
      'SELECT intent_id FROM payment_attempts WHERE tenant_id = $1 AND provider_ref = $2',
      [org, ref]
    );
    expect(entry!.paymentIntentId).toBe(intent.rows[0].intent_id);
  });

  it('never reveals a charge of another tenant, provider or status as currency_mismatch', async () => {
    const ref = `fxiso_${randomUUID().slice(0, 8)}`;
    const other = await ctx.createTenant(`RECON-FX ${randomUUID().slice(0, 8)}`);
    await seedSucceededAttempt(ref, 10_000, IN_PERIOD, 'USD'); // del tenant `org`
    const reconcileFor = async (tenant: string, provider: string, line: string) => {
      const report = await service.createReport(tenant, {
        provider,
        currency: 'VES',
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
      });
      await service.addLines(tenant, report.id, [
        { providerRef: line, amount: 10_000n, settledAt: IN_PERIOD },
      ]);
      await service.reconcile(tenant, report.id);
      return service.listEntries(tenant, report.id);
    };
    const missing = [
      expect.objectContaining({
        status: 'missing_in_ledger',
        ledgerAmount: null,
        ledgerCurrency: null,
        paymentIntentId: null,
      }),
    ];
    expect(await reconcileFor(other, 'mock', ref)).toEqual(missing);
    expect(await reconcileFor(org, 'otro-proveedor', ref)).toEqual(missing);

    // Un intento que NO capturó dinero no es contraparte de una liquidación.
    const failedRef = `fxfail_${randomUUID().slice(0, 8)}`;
    const intent = await ctx.admin.query(
      `INSERT INTO payment_intents (tenant_id, merchant_id, amount, currency, capture_method)
       VALUES ($1, $2, 10000, 'USD', 'automatic') RETURNING id`,
      [org, merchant]
    );
    await ctx.admin.query(
      `INSERT INTO payment_attempts
         (tenant_id, intent_id, attempt_number, provider, provider_ref, status, amount, currency, resolved_at)
       VALUES ($1, $2, 1, 'mock', $3, 'failed', 10000, 'USD', $4)`,
      [org, intent.rows[0].id, failedRef, IN_PERIOD]
    );
    expect(await reconcileFor(org, 'mock', failedRef)).toEqual(missing);
  });

  it('the engine rejects a currency_mismatch without evidence, and a stray ledger_currency', async () => {
    const report = await service.createReport(org, {
      provider: 'mock',
      currency: 'VES',
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    });
    const insert = (status: string, ledger: number | null, currency: string | null) =>
      ctx.admin.query(
        `INSERT INTO reconciliation_entries
           (report_id, tenant_id, provider, provider_ref, status, ledger_amount,
            provider_amount, payment_intent_id, ledger_currency)
         VALUES ($1, $2, 'mock', $3, $4, $5, 100, $6, $7)`,
        [report.id, org, randomUUID(), status, ledger, randomUUID(), currency]
      );
    const violation = { code: '23514', constraint: 'reconciliation_entries_currency_ck' };
    await expect(insert('currency_mismatch', 100, null)).rejects.toMatchObject(violation);
    await expect(insert('currency_mismatch', null, 'USD')).rejects.toMatchObject(violation);
    await expect(insert('matched', 100, 'USD')).rejects.toMatchObject(violation);
  });

  it('rechaza una línea repetida con otro importe, comisión o fecha, sin guardar nada', async () => {
    const report = await service.createReport(org, {
      provider: 'mock',
      currency: 'COP',
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    });
    const line = { providerRef: 'dup_1', amount: 1_000n, fee: 20n, settledAt: IN_PERIOD };
    expect(await service.addLines(org, report.id, [line])).toBe(1);
    expect(await service.addLines(org, report.id, [line])).toBe(0);
    for (const other of [
      { ...line, amount: 900n },
      { ...line, fee: 30n },
      { ...line, settledAt: new Date(+IN_PERIOD + 1) },
    ]) {
      await expect(
        service.addLines(org, report.id, [
          { providerRef: 'dup_2', amount: 5n, settledAt: IN_PERIOD },
          other,
        ])
      ).rejects.toBeInstanceOf(SettlementLineConflictError);
    }
    expect(await service.addLines(org, report.id, [{ ...line, providerRef: 'dup_2' }])).toBe(1);
  });

  it('addLines is idempotent per (report, provider_ref)', async () => {
    const report = await service.createReport(org, {
      provider: 'mock',
      currency: 'COP',
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    });
    const first = await service.addLines(org, report.id, [
      { providerRef: 'dup', amount: 1000n, settledAt: IN_PERIOD },
    ]);
    const second = await service.addLines(org, report.id, [
      { providerRef: 'dup', amount: 1000n, settledAt: IN_PERIOD },
    ]);
    expect(first).toBe(1);
    expect(second).toBe(0);
  });

  it('refuses to reconcile a report twice (append-only run)', async () => {
    const report = await service.createReport(org, {
      provider: 'mock',
      currency: 'COP',
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    });
    await service.reconcile(org, report.id);
    await expect(service.reconcile(org, report.id)).rejects.toBeInstanceOf(
      ReportAlreadyReconciledError
    );
  });

  it('isolates by tenant', async () => {
    const other = await ctx.createTenant(`RECON-B ${randomUUID().slice(0, 8)}`);
    const report = await service.createReport(org, {
      provider: 'mock',
      currency: 'COP',
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
    });
    await expect(service.getReport(other, report.id)).rejects.toBeInstanceOf(
      SettlementReportNotFoundError
    );
  });
});
