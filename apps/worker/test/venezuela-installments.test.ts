import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenantTransaction } from '@fluvia/db';
import { createTestContext, type TestContext } from '@fluvia/db/testing';
import { InboxIngestService, InboxProcessor, signWebhookPayload } from '@fluvia/inbox';
import { LedgerService, PostingService } from '@fluvia/ledger';
import { ExchangeRate, Money } from '@fluvia/money';
import {
  DisputeService,
  InstallmentChargeService,
  InstallmentOverchargeError,
  InstallmentPlanService,
  InstallmentRateMismatchError,
  MOCK_PROVIDER_NAME,
  MockPaymentProvider,
  PaymentConfirmationService,
  PaymentIntentService,
  PayoutService,
  RefundService,
  ZERO_FEE_SCHEDULE,
  createMockInboxRegistration,
  type InstallmentPlanDto,
} from '@fluvia/payments-core';
import { ReconciliationService } from '@fluvia/reconciliation';

/**
 * Recorrido Venezuela con datos SIMULADOS, de punta a punta contra PG real:
 * plan en USD pagadero en VES → cobros con tasa fijada → webhooks repetidos y
 * fuera de orden → devolución → interrupción y reanudación → conciliación.
 * Mismo cableado que apps/worker/src/main.ts. No sale dinero ni red.
 */

let ctx: TestContext;
let intents: PaymentIntentService;
let ledger: LedgerService;
let posting: PostingService;
let confirmation: PaymentConfirmationService;
let refunds: RefundService;
let plans: InstallmentPlanService;
let charges: InstallmentChargeService;
let recon: ReconciliationService;
let ingest: InboxIngestService;
let processor: InboxProcessor;
let org: string;
let merchantId: string;
let customerId: string;

const SECRET = 'whsec_simulado_recorrido_ve';
const usd = (minor: number) => Money.of(minor, 'USD');
const bcv = (rate: string) =>
  ExchangeRate.of({
    base: 'USD',
    quote: 'VES',
    rate,
    source: 'bcv',
    asOf: new Date('2026-12-28T13:00:00.000Z'),
  });

/** USD 100,00 en 2 cuotas de 50,00, pagaderas en bolívares. */
async function newPlan(paymentCurrency = 'VES'): Promise<InstallmentPlanDto> {
  return plans.create(org, {
    merchantId,
    customerId,
    contractAmount: usd(10_000),
    paymentCurrency,
    installmentCount: 2,
    firstDueDate: '2027-01-15',
    intervalDays: 14,
  });
}

async function begin(intentId: string): Promise<string> {
  const { attemptId } = await withTenantTransaction(ctx.app, org, (c) =>
    confirmation.beginIn(c, org, intentId)
  );
  return attemptId;
}

async function pay(intentId: string, token = 'tok_approve'): Promise<string> {
  const attemptId = await begin(intentId);
  await confirmation.execute(org, attemptId, token);
  return attemptId;
}

async function refOf(attemptId: string): Promise<string> {
  const res = await ctx.admin.query<{ provider_ref: string }>(
    `SELECT provider_ref FROM payment_attempts WHERE id = $1`,
    [attemptId]
  );
  return res.rows[0]!.provider_ref;
}

/** Webhook firmado → buzón durable. Devuelve si el buzón ya lo conocía. */
async function webhook(
  type: 'payment.succeeded' | 'payment.failed',
  attemptId: string,
  providerRef: string,
  eventId = `evt-${randomUUID()}`
): Promise<boolean> {
  const rawBody = JSON.stringify({
    event_id: eventId,
    type,
    tenant_id: org,
    attempt_id: attemptId,
    provider_ref: providerRef,
    ...(type === 'payment.failed' ? { failure_code: 'card_declined' } : {}),
  });
  const timestampMs = Date.now();
  const res = await ingest.ingest({
    provider: MOCK_PROVIDER_NAME,
    providerEventId: eventId,
    eventType: type,
    rawBody,
    signature: {
      secret: SECRET,
      timestampMs,
      signature: signWebhookPayload(SECRET, timestampMs, rawBody),
    },
  });
  return res.duplicate;
}

async function eventOutcome(eventId: string): Promise<string> {
  const res = await ctx.admin.query<{ status: string }>(
    `SELECT status FROM provider_events WHERE provider_event_id = $1`,
    [eventId]
  );
  return res.rows[0]!.status;
}

async function captureEntries(attemptId: string): Promise<number> {
  const res = await ctx.admin.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ledger_transactions WHERE idempotency_key = $1`,
    [`attempt:${attemptId}:capture`]
  );
  return res.rows[0]!.n;
}

async function cuota(plan: InstallmentPlanDto, sequence: number) {
  return (await charges.statement(org, plan.id)).find((s) => s.sequence === sequence)!;
}
const cuotaId = (plan: InstallmentPlanDto, sequence: number) =>
  plan.installments.find((i) => i.sequence === sequence)!.id;

beforeAll(async () => {
  ctx = await createTestContext();
  intents = new PaymentIntentService(ctx.app);
  ledger = new LedgerService(ctx.app);
  posting = new PostingService(ledger, ctx.app);
  const provider = new MockPaymentProvider();
  confirmation = new PaymentConfirmationService(
    ctx.app,
    intents,
    posting,
    provider,
    ZERO_FEE_SCHEDULE
  );
  refunds = new RefundService(ctx.app, intents, posting, provider);
  plans = new InstallmentPlanService(ctx.app);
  charges = new InstallmentChargeService(ctx.app, intents);
  recon = new ReconciliationService(ctx.app);
  ingest = new InboxIngestService(ctx.app);
  processor = new InboxProcessor(ctx.inbox, { baseBackoffMs: 1, maxBackoffMs: 1, jitterRatio: 0 });
  processor.register(
    MOCK_PROVIDER_NAME,
    createMockInboxRegistration(
      confirmation,
      new PayoutService(ctx.app, posting, provider),
      new DisputeService(ctx.app, posting)
    )
  );
  org = await ctx.createTenant(`VE ${randomUUID().slice(0, 8)}`);
  merchantId = (
    await ctx.admin.query<{ id: string }>(
      `INSERT INTO merchants (tenant_id, name) VALUES ($1, 'Comercio simulado') RETURNING id`,
      [org]
    )
  ).rows[0]!.id;
  customerId = (
    await ctx.admin.query<{ id: string }>(
      `INSERT INTO customers (tenant_id, name) VALUES ($1, 'Cliente simulado') RETURNING id`,
      [org]
    )
  ).rows[0]!.id;
}, 60_000);

afterAll(async () => {
  await ctx.close();
});

describe('cuota en USD pagada en VES', () => {
  it('dos pagos parciales a tasas distintas: cada uno conserva la suya y no se mezclan monedas', async () => {
    const plan = await newPlan();
    const id = cuotaId(plan, 1);
    const a = await charges.charge(org, {
      installmentId: id,
      contractAmount: usd(2_000),
      rate: bcv('250.5'),
    });
    await pay(a.id);
    const b = await charges.charge(org, { installmentId: id, rate: bcv('260.25') }); // lo que falta
    expect(b.amount).toBe('3000');
    await pay(b.id);

    const s = await cuota(plan, 1);
    expect(s).toMatchObject({ paid: '5000', inFlight: '0', chargeable: '0', settled: true });
    expect(s.contractCurrency).toBe('USD');
    expect(s.paymentCurrency).toBe('VES');
    expect(
      s.charges.map((c) => [c.contractNet, c.paymentNet, c.rate?.value, c.rate?.source])
    ).toEqual([
      ['2000', '501000', '250.5', 'bcv'], // 20,00 USD × 250,5  = 5.010,00 Bs
      ['3000', '780750', '260.25', 'bcv'], // 30,00 USD × 260,25 = 7.807,50 Bs
    ]);
    // La otra cuota no se toca.
    expect(await cuota(plan, 2)).toMatchObject({ paid: '0', chargeable: '5000', settled: false });
  });

  it('exige la tasa del par correcto y la rechaza si contrato y pago coinciden', async () => {
    const ves = cuotaId(await newPlan(), 1);
    await expect(charges.charge(org, { installmentId: ves })).rejects.toThrow(
      InstallmentRateMismatchError
    );
    const same = cuotaId(await newPlan('USD'), 1);
    await expect(charges.charge(org, { installmentId: same, rate: bcv('250') })).rejects.toThrow(
      InstallmentRateMismatchError
    );
    expect((await charges.charge(org, { installmentId: same })).settlement).toBeNull();
  });

  it('20 intentos simultáneos de cobrar la misma cuota: entra exactamente uno', async () => {
    const plan = await newPlan();
    const id = cuotaId(plan, 1);
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        charges.charge(org, { installmentId: id, contractAmount: usd(5_000), rate: bcv('250') })
      )
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(InstallmentOverchargeError);
    }
    expect(await cuota(plan, 1)).toMatchObject({ inFlight: '5000', chargeable: '0' });
    // Los rechazados no dejan intents huérfanos.
    const n = await ctx.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM payment_intents WHERE metadata->>'installment_id' = $1`,
      [id]
    );
    expect(n.rows[0]!.n).toBe(1);
  });

  it('dos transacciones abiertas a la vez: la segunda espera a la primera y no cobra de más', async () => {
    // Orden forzado: B pide la cuota cuando A ya reservó pero NO ha confirmado.
    // Sin el lock de 0083, B no vería la reserva de A y las dos entrarían.
    const plan = await newPlan();
    const input = { installmentId: cuotaId(plan, 1), contractAmount: usd(3_000), rate: bcv('250') };
    let releaseA!: () => void;
    const gate = new Promise<void>((resolve) => (releaseA = resolve));
    let reservedA!: () => void;
    const reserved = new Promise<void>((resolve) => (reservedA = resolve));

    const a = withTenantTransaction(ctx.app, org, async (c) => {
      await charges.chargeIn(c, org, input);
      reservedA();
      await gate;
    });
    await reserved;
    let settledB = false;
    const b = charges.charge(org, input).then(
      () => 'cobró',
      (err: unknown) => err
    );
    void b.then(() => (settledB = true));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const waited = !settledB;
    releaseA();
    await a;
    expect(await b).toBeInstanceOf(InstallmentOverchargeError);
    expect(waited).toBe(true);
    expect(await cuota(plan, 1)).toMatchObject({ inFlight: '3000', chargeable: '2000' });
  });

  it('un pago rechazado libera el cupo y la cuota se puede volver a cobrar', async () => {
    const plan = await newPlan();
    const id = cuotaId(plan, 1);
    await pay(
      (await charges.charge(org, { installmentId: id, rate: bcv('250') })).id,
      'tok_decline'
    );
    expect(await cuota(plan, 1)).toMatchObject({ paid: '0', inFlight: '0', chargeable: '5000' });
    await pay((await charges.charge(org, { installmentId: id, rate: bcv('255') })).id);
    expect(await cuota(plan, 1)).toMatchObject({ paid: '5000', settled: true });
  });

  it('el motor impide por SQL directo adoptar un cobro en otra moneda o ya movido', async () => {
    const plan = await newPlan();
    const link = (intentId: string) =>
      withTenantTransaction(ctx.app, org, (c) =>
        c.query(
          `INSERT INTO installment_charges (tenant_id, installment_id, payment_intent_id) VALUES ($1, $2, $3)`,
          [org, cuotaId(plan, 1), intentId]
        )
      );
    const sinTasa = await intents.create({ tenantId: org, merchantId, amount: usd(1_000) });
    await expect(link(sinTasa.id)).rejects.toThrow(/USD\/USD but the installment is USD\/VES/);
    const enBs = await intents.create({
      tenantId: org,
      merchantId,
      amount: Money.of(1_000, 'VES'),
    });
    await expect(link(enBs.id)).rejects.toThrow(/VES\/VES/);
    const movido = await intents.create({
      tenantId: org,
      merchantId,
      amount: usd(1_000),
      settlementRate: bcv('250'),
    });
    await pay(movido.id);
    await expect(link(movido.id)).rejects.toThrow(/already succeeded/);
  });
});

describe('eventos repetidos, fuera de orden y reversos', () => {
  it('el mismo webhook dos veces y un "failed" tardío dejan UN asiento y la cuota pagada', async () => {
    const plan = await newPlan();
    const intent = await charges.charge(org, { installmentId: cuotaId(plan, 1), rate: bcv('250') });
    const attemptId = await pay(intent.id, 'tok_pse');
    const ref = await refOf(attemptId);
    expect(await cuota(plan, 1)).toMatchObject({ paid: '0', inFlight: '5000' });

    const first = `evt-${randomUUID()}`;
    expect(await webhook('payment.succeeded', attemptId, ref, first)).toBe(false);
    expect(await webhook('payment.succeeded', attemptId, ref, first)).toBe(true); // reentrega
    const again = `evt-${randomUUID()}`;
    await webhook('payment.succeeded', attemptId, ref, again); // mismo hecho, otro id
    const late = `evt-${randomUUID()}`;
    await webhook('payment.failed', attemptId, ref, late); // contradictorio y tardío
    await processor.runOnce();
    await processor.runOnce();

    expect(await captureEntries(attemptId)).toBe(1);
    expect(await cuota(plan, 1)).toMatchObject({ paid: '5000', inFlight: '0', settled: true });
    expect((await intents.get(org, intent.id)).status).toBe('succeeded');
    expect(await eventOutcome(first)).not.toBe('dead');
    expect(await eventOutcome(late)).not.toBe('dead');
  });

  it('devolución parcial y luego total: reabre la cuota y deja cero exacto en las dos monedas', async () => {
    const plan = await newPlan();
    const id = cuotaId(plan, 1);
    const intent = await charges.charge(org, { installmentId: id, rate: bcv('250.333333') });
    await pay(intent.id);
    const devolver = async (amount?: bigint) => {
      const r = await withTenantTransaction(ctx.app, org, (c) =>
        refunds.beginIn(c, org, { paymentIntentId: intent.id, amount })
      );
      await refunds.execute(org, r.id);
      return refunds.get(org, r.id);
    };
    await releaseToAvailable(5_000);

    expect((await devolver(1_667n)).status).toBe('succeeded');
    expect(await cuota(plan, 1)).toMatchObject({
      paid: '3333',
      chargeable: '1667',
      settled: false,
    });
    expect((await devolver()).status).toBe('succeeded');
    const s = await cuota(plan, 1);
    expect(s).toMatchObject({ paid: '0', chargeable: '5000' });
    expect(s.charges[0]).toMatchObject({ status: 'refunded', contractNet: '0', paymentNet: '0' });
  });
});

describe('interrupción y reanudación', () => {
  it('caída entre reservar y cobrar: el cupo se conserva y al reanudar hay un solo asiento', async () => {
    const plan = await newPlan();
    const id = cuotaId(plan, 1);
    const intent = await charges.charge(org, { installmentId: id, rate: bcv('250') });
    const attemptId = await begin(intent.id); // aquí "muere" el proceso

    expect(await cuota(plan, 1)).toMatchObject({ paid: '0', inFlight: '5000', chargeable: '0' });
    await expect(
      charges.charge(org, { installmentId: id, contractAmount: usd(1), rate: bcv('250') })
    ).rejects.toThrow(InstallmentOverchargeError);

    // Dos procesos nuevos intentan reanudar a la vez.
    const revived = () =>
      new PaymentConfirmationService(
        ctx.app,
        intents,
        posting,
        new MockPaymentProvider(),
        ZERO_FEE_SCHEDULE
      );
    await Promise.allSettled([
      revived().execute(org, attemptId, 'tok_approve'),
      revived().execute(org, attemptId, 'tok_approve'),
    ]);
    expect(await captureEntries(attemptId)).toBe(1);
    expect(await cuota(plan, 1)).toMatchObject({ paid: '5000', inFlight: '0', settled: true });
  });

  it('timeout del proveedor: queda indeterminado, no se vuelve a cobrar y lo cierra el webhook', async () => {
    const plan = await newPlan();
    const id = cuotaId(plan, 1);
    const intent = await charges.charge(org, { installmentId: id, rate: bcv('250') });
    const attemptId = await pay(intent.id, 'tok_timeout');
    expect(await cuota(plan, 1)).toMatchObject({ paid: '0', inFlight: '5000', chargeable: '0' });

    await webhook('payment.succeeded', attemptId, `mock_tardio_${randomUUID().slice(0, 8)}`);
    await processor.runOnce();
    expect(await cuota(plan, 1)).toMatchObject({ paid: '5000', settled: true });
    expect(await captureEntries(attemptId)).toBe(1);
  });
});

describe('conciliación por moneda de cobros con liquidación pactada', () => {
  it.each(['motor por tenant', 'barrido del worker'])('%s', async (via) => {
    const tag = randomUUID().slice(0, 8);
    const start = new Date(Date.now() - 3_600_000);
    const attempts: Record<string, string> = {};
    for (const [k, minor] of [
      ['ok', 2_000],
      ['corto', 2_000],
      ['otra', 1_000],
    ] as const) {
      const i = await charges.charge(org, {
        installmentId: cuotaId(await newPlan(), 1),
        contractAmount: usd(minor),
        rate: bcv('250.5'),
      });
      // Referencia propia por vía: los reportes de otros casos no la ven.
      const at = await pay(i.id, 'tok_timeout');
      await confirmation.resolveFromProvider(org, {
        attemptId: at,
        providerRef: `${k}_${tag}`,
        result: 'succeeded',
      });
      attempts[k] = `${k}_${tag}`;
    }
    const period = { provider: 'mock', periodStart: start, periodEnd: new Date() };
    const ves = await recon.createReport(org, { ...period, currency: 'VES' });
    await recon.addLines(org, ves.id, [
      { providerRef: attempts.ok!, amount: 501_000n, settledAt: new Date() }, // 5.010,00 Bs pactados
      { providerRef: attempts.corto!, amount: 500_000n, settledAt: new Date() }, // faltan 10,00 Bs
    ]);
    const dolares = await recon.createReport(org, { ...period, currency: 'USD' });
    await recon.addLines(org, dolares.id, [
      { providerRef: attempts.otra!, amount: 1_000n, settledAt: new Date() }, // pactado en VES
    ]);

    if (via === 'motor por tenant') {
      await recon.reconcile(org, ves.id);
      await recon.reconcile(org, dolares.id);
    } else {
      // El barrido espera a que el periodo termine y el archivo deje de crecer:
      // todo lo de este comercio ocurrió 20 minutos antes.
      const c = await ctx.admin.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SET LOCAL session_replication_role = replica`);
        for (const [table, col] of [
          ['settlement_lines', 'created_at'],
          ['settlement_reports', 'period_end'],
          ['payment_attempts', 'resolved_at'],
        ]) {
          await c.query(
            `UPDATE ${table} SET ${col} = ${col} - interval '20 minutes' WHERE tenant_id = $1`,
            [org]
          );
        }
        await c.query('COMMIT');
      } finally {
        c.release();
      }
      await ctx.admin.query(`SELECT * FROM sweep_settlement_reports()`);
    }

    const find = async (reportId: string, ref: string) =>
      (await recon.listEntries(org, reportId, { limit: 500 })).find((e) => e.providerRef === ref);
    expect(await find(ves.id, attempts.ok!)).toMatchObject({
      status: 'matched',
      ledgerAmount: '501000',
      providerAmount: '501000',
    });
    expect(await find(ves.id, attempts.corto!)).toMatchObject({
      status: 'amount_mismatch',
      ledgerAmount: '501000',
      providerAmount: '500000',
    });
    expect(await find(dolares.id, attempts.otra!)).toMatchObject({
      status: 'currency_mismatch',
      ledgerCurrency: 'VES',
    });
    // Un cobro pactado en VES no "falta" en el reporte de USD.
    expect(await find(dolares.id, attempts.ok!)).toBeUndefined();
  });
});

/** Mueve saldo de pending a available, como haría la liquidación del proveedor. */
async function releaseToAvailable(minor: number): Promise<void> {
  await posting.releaseSettlement({
    tenantId: org,
    merchantId,
    idempotencyKey: `release-${randomUUID()}`,
    sourceType: 'test',
    sourceId: randomUUID(),
    amount: usd(minor),
  });
}
