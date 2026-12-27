import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AuthService } from '@fluvia/auth';
import { loadConfig } from '@fluvia/config';
import { createPool, defaultMigrationsDir, migrate, type Pool } from '@fluvia/db';
import { ApiKeyService, IdentityService } from '@fluvia/identity';
import { InboxProcessor } from '@fluvia/inbox';
import { LedgerService, PostingService } from '@fluvia/ledger';
import { OutboxRelay } from '@fluvia/outbox';
import {
  DisputeService,
  FlatBpsFeeSchedule,
  MOCK_PROVIDER_NAME,
  MockPaymentProvider,
  PaymentConfirmationService,
  PaymentIntentService,
  PayoutService,
  ResilientProvider,
  createMockInboxRegistration,
} from '@fluvia/payments-core';
import {
  WebhookDeliverer,
  createWebhookFanoutPublisher,
  verifyWebhookDelivery,
} from '@fluvia/webhooks';
import { SandboxDemo } from '../demo/sandbox-demo.js';
import { buildApp } from '../src/app.js';

/**
 * F6.5C4 — SMOKE del recorrido completo de `docs/product/sandbox-demo-guide.md`:
 * de una cuenta nueva a la auditoría, por HTTP real y con la herramienta de
 * demo haciendo de banco. Si un paso del guion deja de funcionar, falla aquí.
 *
 * Usa una BD EFÍMERA propia: `webhook-ingest.test.ts` corre en paralelo con
 * otro processor del inbox (sin comisión) y el claim no filtra por tenant, así
 * que en la BD compartida cada uno procesaría eventos del otro.
 *
 * Los pasos comparten estado y van en orden: si uno falla, los siguientes
 * también; el primero en rojo es el que importa.
 */

const SMOKE_DB = `fluvia_demo_smoke_${process.pid}_${Date.now()}`;
const PASSWORD = 'demo-password-123';
/** 5.000 unidades mayores al exponente 2 del motor. */
const AMOUNT = 500_000;

const onSmokeDb = (url: string) => {
  const u = new URL(url);
  u.pathname = `/${SMOKE_DB}`;
  return u.toString();
};

interface Delivery {
  topic: string;
  signatureValid: boolean;
}

let maintenance: Pool;
const pools: Pool[] = [];
let adminPool: Pool;
let app: FastifyInstance;
let baseUrl: string;
let demo: SandboxDemo;
let ledger: LedgerService;
let posting: PostingService;
let relay: OutboxRelay;
let inbox: InboxProcessor;
let deliverer: WebhookDeliverer;
let receiver: Server;
let endpointSecret = '';
const deliveries: Delivery[] = [];

let session: string;
let org: string;
let merchant: string;
let apiKey: string;
let cardPayment: string;
let psePayment: string;
let disputeId: string;
let adjustmentId: string;

async function call<T = Record<string, unknown>>(
  method: 'GET' | 'POST',
  path: string,
  options: { body?: unknown; token?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...options.headers,
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  return { status: res.status, body: (await res.json()) as T };
}

const get = <T>(path: string) =>
  call<T>('GET', `/v1/organizations/${org}${path}`, { token: session });
const post = <T>(path: string, body: unknown, token = session) =>
  call<T>('POST', `/v1/organizations/${org}${path}`, {
    token,
    body,
    headers: { 'idempotency-key': randomUUID() },
  });

async function registerAndLogin(label: string): Promise<{ email: string; token: string }> {
  const email = `${label}-${randomUUID().slice(0, 8)}@example.com`;
  const registered = await call('POST', '/v1/auth/register-sandbox', {
    body: { email, password: PASSWORD },
  });
  expect(registered.status).toBe(201);
  const login = await call<{ session_token: string }>('POST', '/v1/auth/login', {
    body: { email, password: PASSWORD },
  });
  expect(login.status).toBe(200);
  return { email, token: login.body.session_token };
}

/** Link desde el panel -> sesión pública -> confirmación del comprador. */
async function checkout(methodToken: string): Promise<{ intentId: string; status: string }> {
  const link = await post<{ id: string }>('/payment_links', {
    merchant_id: merchant,
    amount: AMOUNT,
    currency: 'COP',
  });
  expect(link.status).toBe(201);
  const opened = await call<{ checkout_session_id: string; client_secret: string }>(
    'POST',
    `/v1/payment_links/${link.body.id}/sessions`
  );
  expect(opened.status).toBe(200);
  const confirmed = await call<{ payment_intent: { id: string; status: string } }>(
    'POST',
    `/v1/checkout_sessions/${opened.body.checkout_session_id}/confirm`,
    {
      headers: { 'x-checkout-client-secret': opened.body.client_secret },
      body: { payment_method_token: methodToken },
    }
  );
  expect(confirmed.status).toBe(200);
  return {
    intentId: confirmed.body.payment_intent.id,
    status: confirmed.body.payment_intent.status,
  };
}

async function balances(): Promise<{ pending: number; available: number }> {
  const chart = await posting.ensureChart(org, merchant, 'COP');
  const [pending, available] = await Promise.all([
    ledger.getBalance(org, chart['merchant.pending']),
    ledger.getBalance(org, chart['merchant.available']),
  ]);
  return { pending: Number(pending.available), available: Number(available.available) };
}

async function processOneBankEvent(): Promise<void> {
  expect(await inbox.runOnce()).toMatchObject({ claimed: 1, processed: 1 });
}

beforeAll(async () => {
  const base = loadConfig({ ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'error' });
  maintenance = createPool({ connectionString: base.db.admin, max: 1 });
  await maintenance.query(`CREATE DATABASE ${SMOKE_DB}`);

  const config = {
    ...base,
    platformFeeBps: 200,
    db: Object.fromEntries(
      Object.entries(base.db).map(([role, url]) => [role, onSmokeDb(url)])
    ) as typeof base.db,
  };
  const pool = (connectionString: string, max: number) => {
    const p = createPool({ connectionString, max });
    // DROP DATABASE ... WITH (FORCE) puede cortar sockets que aún se cierran.
    p.on('error', () => undefined);
    pools.push(p);
    return p;
  };
  adminPool = pool(config.db.admin, 2);
  await migrate(adminPool, defaultMigrationsDir, { environment: 'test' });
  const appPool = pool(config.db.app, 6);
  const authPool = pool(config.db.auth, 2);

  app = buildApp({
    config,
    appPool,
    adminPool,
    authService: new AuthService(authPool, {
      mfaEncryptionKeyHex: config.mfaSecretKey,
      allowSandboxRegistration: true,
    }),
    identityService: new IdentityService(appPool),
    apiKeyService: new ApiKeyService(appPool, { hmacSecretHex: config.apiKeyHmacSecret }),
  });
  baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });

  // Mismo cableado que apps/worker/src/main.ts, a pasos con runOnce().
  ledger = new LedgerService(appPool);
  posting = new PostingService(ledger, appPool);
  const provider = new ResilientProvider(new MockPaymentProvider());
  inbox = new InboxProcessor(pool(config.db.inbox, 2), {});
  inbox.register(
    MOCK_PROVIDER_NAME,
    createMockInboxRegistration(
      new PaymentConfirmationService(
        appPool,
        new PaymentIntentService(appPool),
        posting,
        provider,
        new FlatBpsFeeSchedule(config.platformFeeBps)
      ),
      new PayoutService(appPool, posting, provider),
      new DisputeService(appPool, posting)
    )
  );
  const relayPool = pool(config.db.relay, 2);
  relay = new OutboxRelay(
    relayPool,
    createWebhookFanoutPublisher(relayPool, { info: () => undefined, error: () => undefined })
  );
  deliverer = new WebhookDeliverer(pool(config.db.webhook, 2), {
    encKeyHex: config.webhookSecretEncKey,
    ssrf: { allowPrivateNetworks: true },
  });

  receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      deliveries.push({
        topic: String(req.headers['fluvia-topic']),
        signatureValid: verifyWebhookDelivery({
          secret: endpointSecret,
          signatureHeader: String(req.headers['fluvia-signature']),
          timestampSec: Number(req.headers['fluvia-timestamp']),
          eventId: String(req.headers['fluvia-event-id']),
          rawBody: Buffer.concat(chunks).toString('utf8'),
        }),
      });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));

  demo = new SandboxDemo({
    env: config.env,
    appPool,
    apiUrl: baseUrl,
    mockWebhookSecret: config.mockWebhookSecret,
  });
}, 120_000);

afterAll(async () => {
  await app?.close();
  if (receiver) await new Promise((resolve) => receiver.close(resolve));
  await Promise.all(pools.map((p) => p.end()));
  await maintenance?.query(`DROP DATABASE IF EXISTS ${SMOKE_DB} WITH (FORCE)`);
  await maintenance?.end();
}, 60_000);

describe('recorrido de la guía de demo del sandbox', () => {
  it('1. cuenta nueva, organización y comercio, desde cero', async () => {
    session = (await registerAndLogin('owner')).token;
    const created = await call<{ organization: { id: string } }>('POST', '/v1/organizations', {
      token: session,
      body: { organizationName: 'Demo Smoke', slug: `demo-smoke-${randomUUID().slice(0, 8)}` },
    });
    expect(created.status).toBe(201);
    org = created.body.organization.id;

    const onboarded = await post<{ merchant: { id: string } }>('/onboarding/merchant', {
      name: 'Tienda Demo',
      country: 'CO',
      defaultCurrency: 'COP',
      stateAffiliation: 'none',
    });
    expect(onboarded.status).toBe(201);
    merchant = onboarded.body.merchant.id;
  });

  it('2. webhook saliente y API key, tras confirmar la contraseña', async () => {
    const stepUp = await call('POST', '/v1/auth/step-up/password', {
      token: session,
      body: { password: PASSWORD },
    });
    expect(stepUp.status).toBe(200);

    const { port } = receiver.address() as AddressInfo;
    const endpoint = await post<{ secret: string }>('/webhook_endpoints', {
      url: `http://127.0.0.1:${port}/hook`,
      events: ['payment_intent.succeeded', 'refund.succeeded', 'dispute.won', 'payout.paid'],
    });
    expect(endpoint.status).toBe(201);
    endpointSecret = endpoint.body.secret;

    const key = await post<{ secret: string }>('/api-keys', {
      label: 'demo',
      scopes: ['read', 'payments:write'],
    });
    expect(key.status).toBe(201);
    apiKey = key.body.secret;
  });

  it('3. payment link y checkout: aprobado, rechazado y PSE en espera', async () => {
    const approved = await checkout('tok_approve');
    expect(approved.status).toBe('succeeded');
    cardPayment = approved.intentId;

    expect((await checkout('tok_decline')).status).not.toBe('succeeded');

    const pse = await checkout('tok_pse');
    expect(pse.status).toBe('processing');
    psePayment = pse.intentId;
    // 2 % de comisión: 500.000 - 10.000. El rechazado y el PSE no suman.
    expect(await balances()).toEqual({ pending: 490_000, available: 0 });
  });

  it('4. el banco confirma el PSE por el webhook firmado, una sola vez', async () => {
    await demo.resolvePayment(org, psePayment, 'succeeded');
    await processOneBankEvent();
    const intent = await get<{ status: string }>(`/payment_intents/${psePayment}`);
    expect(intent.body.status).toBe('succeeded');
    expect(await balances()).toEqual({ pending: 980_000, available: 0 });

    await expect(demo.resolvePayment(org, psePayment, 'succeeded')).rejects.toThrow(
      /no espera al banco/
    );
  });

  it('4b. el banco también puede rechazar un PSE: no entra dinero', async () => {
    const pse = await checkout('tok_pse');
    await demo.resolvePayment(org, pse.intentId, 'failed');
    await processOneBankEvent();
    const intent = await get<{ status: string }>(`/payment_intents/${pse.intentId}`);
    expect(intent.body.status).not.toBe('succeeded');
    expect(intent.body.status).not.toBe('processing');
    expect(await balances()).toEqual({ pending: 980_000, available: 0 });
  });

  it('5. sin liberar fondos, el reembolso se cancela por saldo (límite documentado)', async () => {
    const refund = await post<{ id: string }>('/refunds', {
      payment_intent_id: cardPayment,
      amount: 100_000,
    });
    expect(refund.status).toBe(201);
    const after = await get<{ status: string; failure_code: string }>(`/refunds/${refund.body.id}`);
    expect(after.body).toMatchObject({
      status: 'canceled',
      failure_code: 'insufficient_merchant_balance',
    });
    // Por lo mismo, la herramienta se niega a abrir una disputa sin disponible.
    await expect(demo.openDispute(org, 1n)).rejects.toThrow(/release/);
  });

  it('6. `release` pasa todo lo pendiente a disponible, y solo una vez', async () => {
    expect(await demo.releaseFunds(org)).toEqual({
      merchantId: merchant,
      released: '980000',
      available: '980000',
      currency: 'COP',
    });
    expect(await balances()).toEqual({ pending: 0, available: 980_000 });
    await expect(demo.releaseFunds(org)).rejects.toThrow(/no tiene fondos pendientes/);
  });

  it('7. reembolso parcial', async () => {
    const refund = await post<{ id: string }>('/refunds', {
      payment_intent_id: cardPayment,
      amount: 100_000,
    });
    const after = await get<{ status: string }>(`/refunds/${refund.body.id}`);
    expect(after.body.status).toBe('succeeded');
    expect((await balances()).available).toBe(880_000);
  });

  it('8. disputa: se abre, se presenta evidencia y se gana', async () => {
    const { providerRef } = await demo.openDispute(org, 200_000n);
    await processOneBankEvent();
    expect((await balances()).available).toBe(680_000);

    const list = await get<{ data: { id: string; status: string }[] }>('/disputes');
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({ status: 'open' });
    disputeId = list.body.data[0]!.id;
    const stored = await adminPool.query(`SELECT provider_ref FROM disputes WHERE id = $1`, [
      disputeId,
    ]);
    expect(stored.rows[0]).toEqual({ provider_ref: providerRef });

    const evidence = await post<{ status: string }>(`/disputes/${disputeId}/evidence`, {});
    expect(evidence.body.status).toBe('under_review');

    await demo.resolveDispute(org, disputeId, 'won');
    await processOneBankEvent();
    expect((await get<{ status: string }>(`/disputes/${disputeId}`)).body.status).toBe('won');
    expect((await balances()).available).toBe(880_000);
    await expect(demo.resolveDispute(org, disputeId, 'lost')).rejects.toThrow(/ya está resuelta/);
  });

  it('9. payout por API key, visible en el panel, con la caja ya ingresada', async () => {
    // En clearing queda lo cobrado menos el reembolso: 1.000.000 - 100.000.
    await expect(demo.settleCash(org, 900_001n)).rejects.toThrow(/entre 1 y lo que retiene/);
    expect(await demo.settleCash(org, 300_000n)).toEqual({ cash: '300000', currency: 'COP' });

    const created = await call<{ id: string }>('POST', '/v1/payouts', {
      token: apiKey,
      headers: { 'idempotency-key': randomUUID() },
      body: { merchant_id: merchant, amount: 300_000, currency: 'COP' },
    });
    expect(created.status).toBe(201);
    const payout = await get<{ status: string }>(`/payouts/${created.body.id}`);
    expect(payout.body.status).toBe('paid');
    expect((await balances()).available).toBe(580_000);
  });

  it('10. conciliación: los dos cobros cuadran y una línea desconocida abre un caso', async () => {
    const { reportId, summary } = await demo.settlementReport(org);
    expect(summary).toMatchObject({
      matched: 2,
      amount_mismatch: 0,
      missing_in_ledger: 1,
      missing_at_provider: 0,
    });
    const cases = await get<{ data: { id: string; report_id: string; case_type: string }[] }>(
      '/operational_cases'
    );
    expect(cases.body.data).toHaveLength(1);
    expect(cases.body.data[0]!.report_id).toBe(reportId);

    const proposed = await post<{ id: string; status: string; requires_second_approval: boolean }>(
      `/operational_cases/${cases.body.data[0]!.id}/adjustments`,
      {
        amount: 1_000,
        currency: 'COP',
        direction: 'debit_differences',
        reason: 'línea desconocida del proveedor',
      }
    );
    expect(proposed.status).toBe(201);
    expect(proposed.body).toMatchObject({ status: 'proposed', requires_second_approval: true });
    adjustmentId = proposed.body.id;
  });

  it('11. four-eyes: quien propone no aprueba; otra persona de finanzas, sí', async () => {
    const self = await post(`/case_adjustments/${adjustmentId}/approve`, {});
    expect(self.status).toBe(409);

    // Aún no hay invitaciones de miembros en el producto: el segundo par de
    // ojos se da de alta como en los drills.
    const second = await registerAndLogin('finance');
    await adminPool.query(
      `INSERT INTO memberships (tenant_id, user_id, role)
       SELECT $1, id, 'finance' FROM users WHERE email = $2`,
      [org, second.email]
    );
    const approved = await post<{ status: string }>(
      `/case_adjustments/${adjustmentId}/approve`,
      {},
      second.token
    );
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe('applied');
  });

  it('12. los webhooks salientes llegan firmados al receptor del comercio', async () => {
    while ((await relay.runOnce()).claimed > 0);
    while ((await deliverer.runOnce()).claimed > 0);
    expect(deliveries.map((d) => d.topic).sort()).toEqual([
      'dispute.won',
      'payment_intent.succeeded',
      'payment_intent.succeeded',
      'payout.paid',
      'refund.succeeded',
    ]);
    expect(deliveries.every((d) => d.signatureValid)).toBe(true);
  });

  it('13. la auditoría conserva las acciones humanas del recorrido', async () => {
    const audit = await get<{ audit_events: { action: string; actor_type: string }[] }>(
      '/audit-events?limit=100'
    );
    const byUser = audit.body.audit_events
      .filter((e) => e.actor_type === 'user')
      .map((e) => e.action);
    expect(byUser).toEqual(expect.arrayContaining(['payment_link.created', 'refund.created']));
  });

  it('14. los invariantes del ledger siguen intactos tras todo el recorrido', async () => {
    const sql = readFileSync(
      new URL('../../../scripts/verify-ledger-invariants.sql', import.meta.url),
      'utf8'
    );
    await expect(adminPool.query(sql)).resolves.toBeDefined();
  });

  it('otra organización no puede operar sobre estos recursos (RLS)', async () => {
    const outsider = randomUUID();
    await expect(demo.releaseFunds(outsider, merchant)).rejects.toThrow(/no existe/);
    await expect(demo.resolvePayment(outsider, psePayment, 'failed')).rejects.toThrow();
    await expect(demo.resolveDispute(outsider, disputeId, 'lost')).rejects.toThrow(/no existe/);
    await expect(demo.settlementReport(outsider)).rejects.toThrow(/no existe/);
  });
});
