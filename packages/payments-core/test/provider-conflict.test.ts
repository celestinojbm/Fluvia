import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenantTransaction } from '@fluvia/db';
import { createTestContext, type TestContext } from '@fluvia/db/testing';
import { LedgerService, PostingService } from '@fluvia/ledger';
import { Money } from '@fluvia/money';
import {
  DisputeService,
  MockPaymentProvider,
  PaymentConfirmationService,
  PaymentIntentService,
  PayoutService,
  RefundAmountExceedsRemainingError,
  RefundService,
  ZERO_FEE_SCHEDULE,
} from '../src/index.js';

/**
 * El proveedor contradice un resultado ya registrado (cobró lo que dimos por
 * fallido, devolvió un pago al banco, cambió una disputa resuelta) o devuelve
 * dos veces el mismo cobro. El dinero no se mueve solo, pero queda un caso.
 */
let ctx: TestContext;
let posting: PostingService;
let intents: PaymentIntentService;
let confirmation: PaymentConfirmationService;
let refunds: RefundService;
let payouts: PayoutService;
let disputes: DisputeService;

const cop = (n: bigint) => Money.of(n, 'COP');

beforeAll(async () => {
  ctx = await createTestContext();
  posting = new PostingService(new LedgerService(ctx.app), ctx.app);
  intents = new PaymentIntentService(ctx.app);
  const provider = new MockPaymentProvider();
  confirmation = new PaymentConfirmationService(
    ctx.app,
    intents,
    posting,
    provider,
    ZERO_FEE_SCHEDULE
  );
  refunds = new RefundService(ctx.app, intents, posting, provider);
  payouts = new PayoutService(ctx.app, posting, provider);
  disputes = new DisputeService(ctx.app, posting);
}, 30_000);
afterAll(() => ctx.close());

async function shop() {
  const org = await ctx.createTenant(`Conflicto ${randomUUID().slice(0, 8)}`);
  const res = await ctx.admin.query<{ id: string }>(
    `INSERT INTO merchants (tenant_id, name) VALUES ($1, 'Tienda') RETURNING id`,
    [org]
  );
  return { org, merchantId: res.rows[0]!.id };
}

async function charge(org: string, merchantId: string, amount: bigint, token = 'tok_approve') {
  const intent = await intents.create({ tenantId: org, merchantId, amount: cop(amount) });
  const { attemptId } = await withTenantTransaction(ctx.app, org, (c) =>
    confirmation.beginIn(c, org, intent.id)
  );
  await confirmation.execute(org, attemptId, token);
  const row = await ctx.admin.query<{ provider_ref: string | null }>(
    `SELECT provider_ref FROM payment_attempts WHERE id = $1`,
    [attemptId]
  );
  return { intentId: intent.id, attemptId, ref: row.rows[0]!.provider_ref! };
}

/** Espera a que alguien quede en cola por un bloqueo de fila. */
async function waitingForLock() {
  for (let i = 0; i < 200; i++) {
    const r = await ctx.admin.query(
      `SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE '%payment_attempts%'`
    );
    if (r.rowCount) return;
    await new Promise((ok) => setTimeout(ok, 25));
  }
  throw new Error('nadie espera el bloqueo');
}

const release = (org: string, merchantId: string, intentId: string, amount: bigint) =>
  posting.releaseSettlement({
    tenantId: org,
    merchantId,
    idempotencyKey: `settle:${intentId}`,
    sourceType: 'settlement',
    sourceId: intentId,
    amount: cop(amount),
  });

async function cases(org: string) {
  const res = await ctx.admin.query<Record<string, unknown>>(
    `SELECT case_type, severity, status, subject_type, subject_id, discrepancy_status,
            provider_amount::text, provider_currency
       FROM operational_cases WHERE tenant_id = $1 ORDER BY created_at`,
    [org]
  );
  return res.rows;
}

const beginRefund = (org: string, paymentIntentId: string, amount: bigint) =>
  withTenantTransaction(ctx.app, org, (c) => refunds.beginIn(c, org, { paymentIntentId, amount }));

describe('cobros', () => {
  it('cobrado por el proveedor después de darlo por fallido: un solo caso, sin mover dinero', async () => {
    const { org, merchantId } = await shop();
    const p = await charge(org, merchantId, 5_000n, 'tok_decline');
    const late = () =>
      confirmation.resolveFromProvider(org, {
        attemptId: p.attemptId,
        providerRef: p.ref,
        result: 'succeeded',
      });
    expect(await late()).toBe('ignored_out_of_order');
    expect(await late()).toBe('ignored_out_of_order');
    expect(await cases(org)).toEqual([
      {
        case_type: 'provider_conflict',
        severity: 'high',
        status: 'open',
        subject_type: 'payment_attempt',
        subject_id: p.attemptId,
        discrepancy_status: 'failed_then_succeeded',
        provider_amount: '5000',
        provider_currency: 'COP',
      },
    ]);
    expect((await intents.get(org, p.intentId)).status).toBe('failed');
  });

  it('el mismo resultado repetido no abre nada', async () => {
    const { org, merchantId } = await shop();
    const p = await charge(org, merchantId, 5_000n);
    await confirmation.resolveFromProvider(org, {
      attemptId: p.attemptId,
      providerRef: p.ref,
      result: 'succeeded',
    });
    expect(await cases(org)).toEqual([]);
  });

  it('un segundo cobro del proveedor para el mismo intento queda señalado', async () => {
    const { org, merchantId } = await shop();
    const p = await charge(org, merchantId, 5_000n);
    expect(
      await confirmation.resolveFromProvider(org, {
        attemptId: p.attemptId,
        providerRef: 'mock_otro_cargo',
        result: 'succeeded',
      })
    ).toBe('ignored');
    expect(await cases(org)).toMatchObject([
      { subject_id: p.attemptId, discrepancy_status: 'second_charge_reference' },
    ]);
  });
});

describe('devoluciones, liquidaciones y disputas', () => {
  it('una devolución ejecutada que después se anuncia fallida abre un caso', async () => {
    const { org, merchantId } = await shop();
    const p = await charge(org, merchantId, 5_000n);
    await release(org, merchantId, p.intentId, 5_000n);
    const r = await beginRefund(org, p.intentId, 5_000n);
    await refunds.execute(org, r.id);
    await refunds.resolveFromProvider(org, { refundId: r.id, result: 'succeeded' });
    expect(await cases(org)).toEqual([]);
    await refunds.resolveFromProvider(org, { refundId: r.id, result: 'failed' });
    expect(await cases(org)).toMatchObject([
      { subject_type: 'refund', subject_id: r.id, discrepancy_status: 'succeeded_then_failed' },
    ]);
  });

  it('un pago al banco que rebota después de confirmado abre un caso', async () => {
    const { org, merchantId } = await shop();
    const p = await charge(org, merchantId, 5_000n);
    await posting.receiveProviderSettlement({
      tenantId: org,
      merchantId,
      idempotencyKey: `prov:${p.intentId}`,
      sourceType: 'settlement',
      sourceId: p.intentId,
      amount: cop(5_000n),
    });
    await release(org, merchantId, p.intentId, 5_000n);
    const po = await payouts.create(org, { merchantId, amount: 5_000n, currency: 'COP' });
    await payouts.execute(org, po.id);
    expect(await payouts.resolveFromProvider(org, { payoutId: po.id, result: 'failed' })).toBe(
      'ignored_out_of_order'
    );
    expect(await cases(org)).toMatchObject([
      { subject_type: 'payout', subject_id: po.id, discrepancy_status: 'paid_then_failed' },
    ]);
  });

  it('una disputa ganada que después se pierde abre un caso', async () => {
    const { org, merchantId } = await shop();
    const p = await charge(org, merchantId, 5_000n);
    await release(org, merchantId, p.intentId, 5_000n);
    const d = await disputes.open(org, { merchantId, amount: 5_000n, currency: 'COP' });
    await disputes.resolve(org, { disputeId: d.id, outcome: 'won' });
    await disputes.resolve(org, { disputeId: d.id, outcome: 'won' });
    expect(await cases(org)).toEqual([]);
    await disputes.resolve(org, { disputeId: d.id, outcome: 'lost' });
    expect(await cases(org)).toMatchObject([
      { subject_type: 'dispute', subject_id: d.id, discrepancy_status: 'won_then_lost' },
    ]);
  });

  it('la referencia del banco no cambia al resolver: reenviar la apertura no la duplica', async () => {
    const { org, merchantId } = await shop();
    const p = await charge(org, merchantId, 5_000n);
    await release(org, merchantId, p.intentId, 5_000n);
    const open = () =>
      disputes.openFromProvider(org, {
        merchantId,
        amount: 2_000n,
        currency: 'COP',
        providerRef: 'dp_1',
      });
    const { dispute } = await open();
    await disputes.resolve(org, {
      disputeId: dispute.id,
      outcome: 'lost',
      providerRef: 'evt_resolucion',
    });
    const again = await open();
    expect(again.created).toBe(false);
    expect(again.dispute.id).toBe(dispute.id);
  });
});

describe('el mismo cobro no se devuelve dos veces', () => {
  it('lo que el banco retiene por una disputa ya no se puede devolver; si se gana, sí', async () => {
    const { org, merchantId } = await shop();
    const p = await charge(org, merchantId, 10_000n);
    await release(org, merchantId, p.intentId, 10_000n);
    const d = await disputes.open(org, {
      merchantId,
      amount: 6_000n,
      currency: 'COP',
      paymentAttemptId: p.attemptId,
    });
    expect(d.paymentIntentId).toBe(p.intentId);
    await expect(beginRefund(org, p.intentId, 5_000n)).rejects.toBeInstanceOf(
      RefundAmountExceedsRemainingError
    );
    // El motor también lo impide, no solo el servicio.
    await expect(
      ctx.admin.query(
        `INSERT INTO refunds (tenant_id, payment_intent_id, amount, currency, provider)
         VALUES ($1, $2, 5000, 'COP', 'mock')`,
        [org, p.intentId]
      )
    ).rejects.toThrow('FLUVIA_REFUND_EXCEEDS_REMAINING');
    const partial = await beginRefund(org, p.intentId, 4_000n);
    await refunds.execute(org, partial.id);
    await disputes.resolve(org, { disputeId: d.id, outcome: 'won' });
    expect((await beginRefund(org, p.intentId, 6_000n)).status).toBe('created');
  });

  it('una disputa sobre un cobro ya devuelto se registra y queda señalada', async () => {
    const { org, merchantId } = await shop();
    const p = await charge(org, merchantId, 5_000n);
    await release(org, merchantId, p.intentId, 5_000n);
    const other = await charge(org, merchantId, 5_000n);
    await release(org, merchantId, other.intentId, 5_000n);
    const r = await beginRefund(org, p.intentId, 5_000n);
    await refunds.execute(org, r.id);
    const d = await disputes.open(org, {
      merchantId,
      amount: 5_000n,
      currency: 'COP',
      paymentAttemptId: p.attemptId,
    });
    expect(d.status).toBe('open');
    expect(await cases(org)).toMatchObject([
      { subject_type: 'dispute', subject_id: d.id, discrepancy_status: 'dispute_exceeds_charge' },
    ]);
  });

  it('una devolución pedida mientras el banco abre la disputa también queda señalada', async () => {
    const { org, merchantId } = await shop();
    const p = await charge(org, merchantId, 5_000n);
    await release(org, merchantId, p.intentId, 5_000n);
    const c = await ctx.app.connect();
    let opening: Promise<unknown>;
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [org]);
      await c.query(`SELECT 1 FROM payment_intents WHERE id = $1 FOR UPDATE`, [p.intentId]);
      opening = disputes.open(org, {
        merchantId,
        amount: 5_000n,
        currency: 'COP',
        paymentAttemptId: p.attemptId,
      });
      await waitingForLock();
      await c.query(
        `INSERT INTO refunds (tenant_id, payment_intent_id, amount, currency, provider)
         VALUES ($1, $2, 5000, 'COP', 'mock')`,
        [org, p.intentId]
      );
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    await opening;
    expect(await cases(org)).toMatchObject([{ discrepancy_status: 'dispute_exceeds_charge' }]);
  });

  it('una devolución todavía sin enviar no sale si el banco ya disputó el cobro', async () => {
    const { org, merchantId } = await shop();
    const p = await charge(org, merchantId, 5_000n);
    await release(org, merchantId, p.intentId, 5_000n);
    const other = await charge(org, merchantId, 5_000n);
    await release(org, merchantId, other.intentId, 5_000n);
    const r = await beginRefund(org, p.intentId, 5_000n);
    await disputes.open(org, {
      merchantId,
      amount: 5_000n,
      currency: 'COP',
      paymentAttemptId: p.attemptId,
    });
    await refunds.execute(org, r.id);
    const row = await ctx.admin.query(`SELECT status, failure_code FROM refunds WHERE id = $1`, [
      r.id,
    ]);
    expect(row.rows).toEqual([{ status: 'canceled', failure_code: 'charge_disputed' }]);
    // La reserva no se hizo: el comercio conserva el dinero del otro cobro.
    const q = await beginRefund(org, other.intentId, 5_000n);
    await refunds.execute(org, q.id);
    expect((await refunds.get(org, q.id)).status).toBe('succeeded');
  });

  it('el banco disputa un cobro que Fluvia tenía por fallido: se retiene y se señala', async () => {
    const { org, merchantId } = await shop();
    const paid = await charge(org, merchantId, 5_000n);
    await release(org, merchantId, paid.intentId, 5_000n);
    const lost = await charge(org, merchantId, 2_000n, 'tok_decline');
    const { dispute, created } = await disputes.openFromProvider(org, {
      merchantId,
      amount: 2_000n,
      currency: 'COP',
      providerRef: `dp_${randomUUID()}`,
      paymentAttemptId: lost.attemptId,
    });
    expect(created).toBe(true);
    expect(dispute).toMatchObject({ status: 'open', paymentIntentId: null });
    expect(await cases(org)).toMatchObject([
      {
        subject_type: 'dispute',
        subject_id: dispute.id,
        discrepancy_status: 'dispute_charge_mismatch',
      },
    ]);
  });

  it('una disputa que nombra un cobro de otro comercio se rechaza', async () => {
    const { org, merchantId } = await shop();
    const p = await charge(org, merchantId, 5_000n);
    const m2 = await ctx.admin.query<{ id: string }>(
      `INSERT INTO merchants (tenant_id, name) VALUES ($1, 'Otra') RETURNING id`,
      [org]
    );
    const q = await charge(org, m2.rows[0]!.id, 5_000n);
    await release(org, m2.rows[0]!.id, q.intentId, 5_000n);
    await expect(
      disputes.open(org, {
        merchantId: m2.rows[0]!.id,
        amount: 1_000n,
        currency: 'COP',
        paymentAttemptId: p.attemptId,
      })
    ).rejects.toThrow('does not match');
  });
});
