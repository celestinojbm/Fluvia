import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AmountExceedsError,
  FluviaCardNetwork,
  type FundingProviderAdapter,
  IdempotencyMismatchError,
  type ProgramActor,
} from '../src/index.js';
import { bal, creditReady, fund, harness, key, newConsumer, type Harness } from './helpers.js';

/**
 * Integridad del dinero ante aprobaciones tardías, resultados contradictorios
 * del proveedor y procesos interrumpidos.
 */
let h: Harness;
beforeAll(async () => {
  h = await harness();
}, 60_000);
afterAll(async () => {
  await h.close();
});

const operator = () => ({ kind: 'operator' as const, userId: randomUUID() });

describe('límite de crédito respaldado por la garantía vigente', () => {
  it('aplicar garantía a deuda vencida reduce el límite a lo que queda respaldado', async () => {
    const c = await creditReady(h, {
      funds: 1_000_000n,
      collateral: 1_000_000n,
      requested: 3_000_000n,
    });
    await h.s.cards.setLimits(
      h.program,
      c.card.id,
      { limitPerTx: null, limitDaily: null, fundingMode: 'credit_only' },
      c.actor
    );
    const a = await h.s.authorizations.authorize(h.program, {
      cardId: c.card.id,
      amount: 200_000n,
      currency: 'VES',
      merchantName: 'X',
      networkRef: key('net'),
      source: 'network',
    });
    await h.s.authorizations.capture(h.program, a.authorizationId!, {
      amount: 200_000n,
      idempotencyKey: key('cap'),
    });
    await h.s.credit.markOverdue(h.program, new Date(Date.now() + 90 * 86_400_000));
    const approver = operator();
    const prop = await h.ctx.admin.query<{ id: string }>(
      `INSERT INTO program_approvals (tenant_id, action, subject_id, payload, reason, proposed_by_user_id)
       VALUES ($1, 'collateral.apply', $2, $3, 'Deuda vencida', $4) RETURNING id`,
      [h.program, c.id, JSON.stringify({ currency: 'VES', amount: '200000' }), randomUUID()]
    );
    await h.s.programs.decideApproval(h.program, prop.rows[0]!.id, 'approve', approver, (cl, ap) =>
      h.s.collateral.applyWithin(
        cl,
        h.program,
        {
          consumerId: c.id,
          currency: 'VES',
          amount: 200_000n,
          reason: ap.reason,
          approvalId: ap.id,
        },
        approver,
        h.s.credit
      )
    );
    const b = await bal(h, c.id);
    expect(b.collateral).toBe(800_000n);
    // 800k de garantía × 3: el límite de 3M ya no está respaldado.
    expect(b.limit).toBe(2_400_000n);
  });

  it('aprobar una revisión no concede un límite sobre garantía que ya se liberó', async () => {
    const c = await newConsumer(h, 'A');
    await fund(h, c.id, 5_000_000n);
    await h.s.collateral.lock(
      h.program,
      c.id,
      { amount: 3_000_000n, currency: 'VES', clientKey: key() },
      c.actor
    );
    const r = await h.s.credit.apply(
      h.program,
      c.id,
      { currency: 'VES', requestedLimit: 10_000_000n, clientKey: key() },
      c.actor
    );
    expect(r.application.status).toBe('manual_review');
    await h.s.collateral.release(
      h.program,
      c.id,
      { amount: 2_900_000n, currency: 'VES', clientKey: key() },
      c.actor
    );
    await expect(
      h.s.credit.decideReview(
        h.program,
        r.application.id,
        { decision: 'approve', limit: 9_000_000n, reason: 'Revisado' },
        operator()
      )
    ).rejects.toBeInstanceOf(AmountExceedsError);
    expect((await bal(h, c.id)).limit).toBe(0n);
  });
});

describe('resultados contradictorios del proveedor', () => {
  const casesFor = async (subjectId: string) =>
    (await h.s.cases.list(h.program, { caseType: 'reconciliation_mismatch' })).filter(
      (x) => x.subjectId === subjectId
    );

  it('un ingreso confirmado que después se anuncia fallido abre un caso y no mueve dinero', async () => {
    const c = await newConsumer(h);
    const providerRef = await fund(h, c.id, 70_000n);
    const late = {
      source: 'funding' as const,
      eventType: 'funding.failed',
      payload: { provider_ref: providerRef, failure_code: 'returned' },
    };
    await h.s.events.ingest(h.program, { ...late, eventId: key('evt') });
    await h.s.events.ingest(h.program, { ...late, eventId: key('evt') });
    const f = (await h.s.wallet.listFundings(h.program, c.id))[0]!;
    const cases = await casesFor(f.id);
    expect(cases).toHaveLength(1);
    expect(cases[0]).toMatchObject({ severity: 'high', status: 'open', consumerId: c.id });
    expect((await bal(h, c.id)).available).toBe(70_000n);
  });

  it('un retiro pagado que el banco devuelve después abre un caso; el mismo resultado repetido no', async () => {
    const c = await newConsumer(h);
    await fund(h, c.id, 80_000n);
    const t = await h.s.wallet.withdraw(
      h.program,
      c.id,
      { amount: 30_000n, currency: 'VES', destination: 'sim:approve', clientKey: key() },
      c.actor
    );
    expect(t.status).toBe('completed');
    const send = (eventType: string) =>
      h.s.events.ingest(h.program, {
        source: 'withdrawal',
        eventId: key('evt'),
        eventType,
        payload: { transfer_id: t.id, provider_ref: 'simwd_late', failure_code: 'account_closed' },
      });
    await send('withdrawal.paid');
    expect(await casesFor(t.id)).toHaveLength(0);
    await send('withdrawal.failed');
    expect(await casesFor(t.id)).toHaveLength(1);
    expect((await bal(h, c.id)).available).toBe(50_000n);
  });
});

describe('procesos interrumpidos', () => {
  it('un retiro que quedó a medias pasa a incierto con caso; uno recién enviado no', async () => {
    const c = await newConsumer(h);
    await fund(h, c.id, 80_000n);
    const start = async () => {
      const t = await h.s.wallet.withdraw(
        h.program,
        c.id,
        { amount: 10_000n, currency: 'VES', destination: 'sim:pending', clientKey: key() },
        c.actor
      );
      // El proceso murió antes de llegar al banco: no hay rastro en el proveedor.
      await h.ctx.admin.query(`ALTER TABLE sandbox_provider_operations DISABLE TRIGGER USER`);
      await h.ctx.admin.query(`DELETE FROM sandbox_provider_operations WHERE operation_ref = $1`, [
        t.id,
      ]);
      await h.ctx.admin.query(`ALTER TABLE sandbox_provider_operations ENABLE TRIGGER USER`);
      return t.id;
    };
    const old = await start();
    const recent = await start();
    await h.ctx.admin.query(
      `UPDATE wallet_transfers SET created_at = now() - interval '1 hour' WHERE id = $1`,
      [old]
    );
    await h.s.wallet.resolveUncertainWithdrawals(h.program);
    expect((await h.s.wallet.getTransfer(h.program, old)).status).toBe('indeterminate');
    expect((await h.s.wallet.getTransfer(h.program, recent)).status).toBe('processing');
    const open = await h.s.cases.list(h.program, { caseType: 'uncertain_withdrawal' });
    expect(open.map((x) => x.subjectId)).toContain(old);
    expect(open.map((x) => x.subjectId)).not.toContain(recent);
  });

  it('si el proveedor no contesta, un retiro sano sigue en proceso y sin caso', async () => {
    const c = await newConsumer(h);
    await fund(h, c.id, 80_000n);
    const t = await h.s.wallet.withdraw(
      h.program,
      c.id,
      { amount: 10_000n, currency: 'VES', destination: 'sim:pending', clientKey: key() },
      c.actor
    );
    await h.ctx.admin.query(
      `UPDATE wallet_transfers SET created_at = now() - interval '1 hour' WHERE id = $1`,
      [t.id]
    );
    const provider = (h.s.wallet as unknown as { funding: FundingProviderAdapter }).funding;
    const down = vi.spyOn(provider, 'queryWithdrawal').mockRejectedValue(new Error('timeout'));
    try {
      await h.s.wallet.resolveUncertainWithdrawals(h.program);
    } finally {
      down.mockRestore();
    }
    expect((await h.s.wallet.getTransfer(h.program, t.id)).status).toBe('processing');
    const open = await h.s.cases.list(h.program, { caseType: 'uncertain_withdrawal' });
    expect(open.map((x) => x.subjectId)).not.toContain(t.id);
  });

  it('si el proveedor lleva un día sin contestar, el dinero retenido sí llega a Operaciones', async () => {
    const c = await newConsumer(h);
    await fund(h, c.id, 80_000n);
    const t = await h.s.wallet.withdraw(
      h.program,
      c.id,
      { amount: 10_000n, currency: 'VES', destination: 'sim:pending', clientKey: key() },
      c.actor
    );
    await h.ctx.admin.query(
      `UPDATE wallet_transfers SET created_at = now() - interval '25 hours' WHERE id = $1`,
      [t.id]
    );
    const provider = (h.s.wallet as unknown as { funding: FundingProviderAdapter }).funding;
    const down = vi.spyOn(provider, 'queryWithdrawal').mockRejectedValue(new Error('timeout'));
    try {
      await h.s.wallet.resolveUncertainWithdrawals(h.program);
    } finally {
      down.mockRestore();
    }
    const open = await h.s.cases.list(h.program, { caseType: 'uncertain_withdrawal' });
    expect(open.map((x) => x.subjectId)).toContain(t.id);
  });

  it('una compra autorizada que caducó sin capturarse se informa como rechazada', async () => {
    const c = await newConsumer(h);
    await fund(h, c.id, 50_000n);
    const card = await h.s.cards.issue(
      h.program,
      c.id,
      { currency: 'VES', form: 'virtual' },
      c.actor
    );
    const attemptId = randomUUID();
    await h.s.authorizations.authorize(h.program, {
      cardId: card.id,
      amount: 20_000n,
      currency: 'VES',
      merchantName: 'Tienda',
      networkRef: `acq:${attemptId}`,
      source: 'network',
    });
    await h.s.authorizations.expireStale(h.program, new Date(Date.now() + 400 * 86_400_000));
    const network = new FluviaCardNetwork(h.program, h.s.authorizations);
    expect(await network.queryPurchase(attemptId)).toMatchObject({
      outcome: 'declined',
      failureCode: 'authorization_expired',
    });
    expect((await bal(h, c.id)).available).toBe(50_000n);
  });
});

describe('eventos sin objeto', () => {
  it('el reintento rota: los que nunca encuentran objeto no bloquean a los nuevos', async () => {
    const f = await harness();
    try {
      const capture = (n: number, ref: string) =>
        f.s.events.ingest(f.program, {
          source: 'network',
          eventId: key('cap'),
          eventType: 'capture',
          occurredAt: new Date(Date.UTC(2026, 0, n)).toISOString(),
          payload: { network_ref: ref, amount: '100', capture_id: key('c') },
        });
      for (let i = 1; i <= 3; i++) await capture(i, key('nunca'));
      const c = await newConsumer(f);
      await fund(f, c.id, 50_000n);
      const card = await f.s.cards.issue(
        f.program,
        c.id,
        { currency: 'VES', form: 'virtual' },
        c.actor
      );
      const ref = key('net');
      await capture(20, ref);
      await f.s.authorizations.authorize(f.program, {
        cardId: card.id,
        amount: 100n,
        currency: 'VES',
        merchantName: 'Tienda',
        networkRef: ref,
        source: 'network',
      });
      await f.s.events.retryUnmatched(f.program, 3);
      await f.s.events.retryUnmatched(f.program, 3);
      expect((await f.s.authorizations.findByNetworkRef(f.program, ref))!.status).toBe('captured');
    } finally {
      await f.close();
    }
  });

  it('un caso que Operaciones ya cerró no se reabre en cada reintento', async () => {
    const f = await harness();
    try {
      await f.s.events.ingest(f.program, {
        source: 'network',
        eventId: key('cap'),
        eventType: 'capture',
        payload: { network_ref: key('nunca'), amount: '100', capture_id: key('c') },
      });
      const list = () => f.s.cases.list(f.program, { caseType: 'unmatched_provider_event' });
      const [first] = await list();
      await f.s.cases.resolve(f.program, first!.id, 'Evento de otra red', operator());
      await f.s.events.retryUnmatched(f.program);
      expect(await list()).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

  it('un evento recibido cuyo proceso murió antes de aplicarlo se recupera', async () => {
    const c = await newConsumer(h);
    const req = await h.s.wallet.requestFunding(
      h.program,
      c.id,
      { amount: 5_000n, currency: 'VES', method: 'mobile_payment', clientKey: key() },
      c.actor
    );
    await h.ctx.admin.query(
      `INSERT INTO program_provider_events
         (tenant_id, source, event_id, event_type, occurred_at, received_at, payload)
       VALUES ($1, 'funding', $2, 'funding.confirmed', now(), now() - interval '10 minutes', $3)`,
      [
        h.program,
        key('evt'),
        JSON.stringify({
          provider_ref: req.funding.providerRef,
          amount: '5000',
          currency: 'VES',
        }),
      ]
    );
    await h.s.events.retryUnmatched(h.program);
    expect((await bal(h, c.id)).available).toBe(5_000n);
  });

  /** El efecto se guardó, pero el proceso murió antes de anotar el resultado. */
  const replay = async (source: string, eventId: string) => {
    await h.ctx.admin.query(
      `UPDATE program_provider_events
          SET status = 'received', processed_at = NULL, received_at = now() - interval '10 minutes'
        WHERE tenant_id = $1 AND source = $2 AND event_id = $3`,
      [h.program, source, eventId]
    );
    await h.s.events.retryUnmatched(h.program);
    const r = await h.ctx.admin.query<{ status: string }>(
      `SELECT status FROM program_provider_events
        WHERE tenant_id = $1 AND source = $2 AND event_id = $3`,
      [h.program, source, eventId]
    );
    return r.rows[0]!.status;
  };

  it('un ingreso ya acreditado se anota aplicado al retomarlo: no hay descuadre inventado', async () => {
    const c = await newConsumer(h);
    const req = await h.s.wallet.requestFunding(
      h.program,
      c.id,
      { amount: 5_000n, currency: 'VES', method: 'mobile_payment', clientKey: key() },
      c.actor
    );
    const eventId = key('evt');
    await h.s.events.ingest(h.program, {
      source: 'funding',
      eventId,
      eventType: 'funding.confirmed',
      payload: { provider_ref: req.funding.providerRef, amount: '5000', currency: 'VES' },
    });
    expect(await replay('funding', eventId)).toBe('applied');
    expect((await bal(h, c.id)).available).toBe(5_000n);
  });

  it('un paso de envío ya superado no queda como fallo permanente', async () => {
    const c = await newConsumer(h);
    const card = await h.s.cards.issue(
      h.program,
      c.id,
      {
        form: 'physical',
        currency: 'VES',
        shipping: { addressLine: 'Av. Bolívar 1', city: 'Caracas' },
      },
      c.actor
    );
    const ids: Record<string, string> = {};
    for (const status of ['produced', 'shipped', 'delivered']) {
      ids[status] = key('evt');
      const r = await h.s.events.ingest(h.program, {
        source: 'issuer',
        eventId: ids[status]!,
        eventType: 'shipment.updated',
        payload: { card_id: card.id, status },
      });
      expect(r.status).toBe('applied');
    }
    expect(await replay('issuer', ids.shipped!)).toBe('applied');
  });

  it('una autorización que se retoma tarde no retiene dinero: la red ya la dio por caducada', async () => {
    const c = await newConsumer(h);
    await fund(h, c.id, 50_000n);
    const card = await h.s.cards.issue(
      h.program,
      c.id,
      { form: 'virtual', currency: 'VES' },
      c.actor
    );
    const late = { id: key('evt'), ref: key('net') };
    await h.ctx.admin.query(
      `INSERT INTO program_provider_events
         (tenant_id, source, event_id, event_type, occurred_at, received_at, payload)
       VALUES ($1, 'network', $2, 'authorization.request', now(), now() - interval '10 minutes', $3)`,
      [
        h.program,
        late.id,
        JSON.stringify({
          card_id: card.id,
          amount: '15000',
          currency: 'VES',
          merchant_name: 'Farmacia',
          network_ref: late.ref,
        }),
      ]
    );
    expect(await replay('network', late.id)).toBe('ignored_out_of_order');
    expect(await bal(h, c.id)).toMatchObject({ available: 50_000n, held: 0n });
  });

  it('una autorización que falló no se aprueba en un reintento: la red ya recibió el fallo', async () => {
    const c = await newConsumer(h);
    await fund(h, c.id, 50_000n);
    const card = await h.s.cards.issue(
      h.program,
      c.id,
      { form: 'virtual', currency: 'VES' },
      c.actor
    );
    const eventId = key('evt');
    const down = vi
      .spyOn(h.s.authorizations, 'authorize')
      .mockRejectedValueOnce(new Error('conexión perdida'));
    const r = await h.s.events.ingest(h.program, {
      source: 'network',
      eventId,
      eventType: 'authorization.request',
      payload: {
        card_id: card.id,
        amount: '15000',
        currency: 'VES',
        merchant_name: 'Farmacia',
        network_ref: key('net'),
      },
    });
    down.mockRestore();
    expect(r.status).toBe('failed');
    await h.s.events.retryUnmatched(h.program);
    expect(await bal(h, c.id)).toMatchObject({ available: 50_000n, held: 0n });
  });

  it('un evento que no se puede aplicar abre un caso', async () => {
    await h.s.events.ingest(h.program, {
      source: 'funding',
      eventId: key('evt'),
      eventType: 'funding.confirmed',
      payload: { provider_ref: 'x', amount: 'no-es-un-importe', currency: 'VES' },
    });
    const failed = await h.s.events.list(h.program, { status: 'failed' });
    const cases = await h.s.cases.list(h.program, { caseType: 'unmatched_provider_event' });
    expect(cases.map((x) => x.subjectId)).toContain(failed[0]!.id);
  });
});

describe('repetición con la misma clave', () => {
  it('a otra persona o a otro destino se rechaza en vez de devolver la operación anterior', async () => {
    const [a, b, d] = [await newConsumer(h), await newConsumer(h), await newConsumer(h)];
    await fund(h, a.id, 90_000n);
    const actor: ProgramActor = a.actor;
    const clientKey = key();
    const p2p = (toEmail: string) =>
      h.s.wallet.transferP2P(
        h.program,
        a.id,
        { toEmail, amount: 5_000n, currency: 'VES', clientKey },
        actor
      );
    const first = await p2p(b.email);
    expect((await p2p(b.email.toUpperCase())).id).toBe(first.id);
    await expect(p2p(d.email)).rejects.toBeInstanceOf(IdempotencyMismatchError);

    const wKey = key();
    const out = (destination: string) =>
      h.s.wallet.withdraw(
        h.program,
        a.id,
        { amount: 5_000n, currency: 'VES', destination, clientKey: wKey },
        actor
      );
    const w = await out('sim:approve');
    expect((await out('sim:approve')).id).toBe(w.id);
    await expect(out('sim:decline')).rejects.toBeInstanceOf(IdempotencyMismatchError);
    expect((await bal(h, a.id)).available).toBe(80_000n);
  });
});
