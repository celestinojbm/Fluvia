import { randomUUID } from 'node:crypto';
import { withTenantTransaction, type Pool } from '@fluvia/db';
import { signWebhookPayload } from '@fluvia/inbox';
import { LedgerService, PostingService } from '@fluvia/ledger';
import { Money } from '@fluvia/money';
import { MOCK_PROVIDER_NAME, type MockWebhookEvent } from '@fluvia/payments-core';
import { ReconciliationService, type ReconciliationSummary } from '@fluvia/reconciliation';

/**
 * Herramienta de DEMO del sandbox (F6.5C4). Hace de «mundo exterior» en el
 * guion `docs/product/sandbox-demo-guide.md`: el banco que confirma un pago
 * PSE, el que abre y resuelve una disputa, y el que liquida los fondos.
 *
 * NO es una capacidad del producto. Reglas:
 *  - Solo corre en local/test, y solo contra una API y una BD en loopback.
 *  - No escribe SQL: pagos y disputas entran por el webhook FIRMADO del
 *    MockProvider sobre HTTP; la liberación y el informe, por los servicios
 *    normativos con RLS (rol fluvia_app).
 *  - `releaseFunds` y `settleCash` existen porque el producto todavía no tiene
 *    quien liquide: nada pasa los fondos de `merchant.pending` a
 *    `merchant.available` (sin eso falla todo reembolso, payout o disputa) ni
 *    de `provider.clearing` a `platform.cash` (sin eso todo payout se queda en
 *    `in_transit`).
 */

/** Error esperable (uso o estado): el CLI muestra el mensaje sin stack. */
export class DemoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DemoError';
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Se llama ANTES de abrir ninguna conexión. */
export function assertDemoAllowed(env: string, apiUrl: string): void {
  if (env !== 'local' && env !== 'test') {
    throw new DemoError(`la herramienta de demo solo corre en local/test (entorno: "${env}")`);
  }
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    throw new DemoError(`URL de la API inválida: "${apiUrl}"`);
  }
  if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new DemoError('la API de la demo debe ser http en loopback (127.0.0.1 o localhost)');
  }
}

/**
 * `release`, `settle-cash` y `settlement-report` escriben en la BD sin pasar por
 * la API, y NODE_ENV vale `local` si no se define: sin esta guarda, un
 * APP_DATABASE_URL remoto exportado en la shell asentaría en ese ledger.
 * El mensaje no incluye la URL porque lleva la contraseña.
 */
export function assertLoopbackDatabase(connectionString: string): void {
  let url: URL | undefined;
  try {
    url = new URL(connectionString);
  } catch {
    url = undefined;
  }
  // `?host=` gana al host de la URL en el driver de PostgreSQL.
  if (!url || !LOOPBACK_HOSTS.has(url.hostname) || url.searchParams.has('host')) {
    throw new DemoError(
      'la base de datos de la demo debe estar en loopback: revisa APP_DATABASE_URL'
    );
  }
}

export interface SandboxDemoOptions {
  env: string;
  /** Pool con rol fluvia_app: todo pasa por RLS con el tenant indicado. */
  appPool: Pool;
  apiUrl: string;
  mockWebhookSecret: string;
}

interface DemoMerchant {
  id: string;
  currency: string;
}

export class SandboxDemo {
  private readonly appPool: Pool;
  private readonly apiUrl: string;
  private readonly secret: string;
  private readonly ledger: LedgerService;
  private readonly posting: PostingService;

  constructor(options: SandboxDemoOptions) {
    assertDemoAllowed(options.env, options.apiUrl);
    this.appPool = options.appPool;
    this.apiUrl = options.apiUrl;
    this.secret = options.mockWebhookSecret;
    this.ledger = new LedgerService(options.appPool);
    this.posting = new PostingService(this.ledger, options.appPool);
  }

  /** Simula la liquidación: pasa TODO lo pendiente del comercio a disponible. */
  async releaseFunds(
    orgId: string,
    merchantId?: string
  ): Promise<{ merchantId: string; released: string; available: string; currency: string }> {
    const merchant = await this.merchant(orgId, merchantId);
    const { pending } = await this.balances(orgId, merchant);
    if (pending <= 0n) {
      throw new DemoError('el comercio no tiene fondos pendientes: completa antes un pago');
    }
    const runId = randomUUID();
    // Dos corridas a la vez no liberan de más: el motor impide que
    // `merchant.pending` quede en negativo (AUD-P1-010).
    await this.posting.releaseSettlement({
      tenantId: orgId,
      merchantId: merchant.id,
      idempotencyKey: `demo:release:${runId}`,
      sourceType: 'demo_settlement',
      sourceId: runId,
      amount: Money.of(pending, merchant.currency),
    });
    const after = await this.balances(orgId, merchant);
    return {
      merchantId: merchant.id,
      released: pending.toString(),
      available: after.available.toString(),
      currency: merchant.currency,
    };
  }

  /**
   * El proveedor ingresa `amount` en la caja de Fluvia, de donde salen los
   * payouts. Va aparte de `releaseFunds` y con importe explícito: lo que pasa a
   * caja deja `provider.clearing`, que es de donde salen los reembolsos.
   */
  async settleCash(
    orgId: string,
    amount: bigint,
    merchantId?: string
  ): Promise<{ cash: string; currency: string }> {
    const merchant = await this.merchant(orgId, merchantId);
    const { clearing } = await this.balances(orgId, merchant);
    if (amount <= 0n || amount > clearing) {
      throw new DemoError(
        `el importe debe estar entre 1 y lo que retiene el proveedor (${clearing} ` +
          `${merchant.currency}, unidades menores)`
      );
    }
    const runId = randomUUID();
    await this.posting.receiveProviderSettlement({
      tenantId: orgId,
      merchantId: merchant.id,
      idempotencyKey: `demo:cash:${runId}`,
      sourceType: 'demo_settlement',
      sourceId: runId,
      amount: Money.of(amount, merchant.currency),
    });
    const after = await this.balances(orgId, merchant);
    return { cash: after.cash.toString(), currency: merchant.currency };
  }

  /** El banco confirma o rechaza un pago que quedó sin desenlace (tok_pse). */
  async resolvePayment(
    orgId: string,
    paymentIntentId: string,
    result: 'succeeded' | 'failed'
  ): Promise<{ eventId: string }> {
    const attempt = await withTenantTransaction(this.appPool, orgId, async (c) => {
      const res = await c.query<{ id: string; provider_ref: string }>(
        `SELECT id, provider_ref FROM payment_attempts
          WHERE intent_id = $1 AND status = 'submitted' AND provider_ref IS NOT NULL
          ORDER BY created_at DESC LIMIT 1`,
        [paymentIntentId]
      );
      return res.rows[0];
    });
    if (!attempt) {
      throw new DemoError(
        'ese pago no espera al banco: confírmalo antes en el checkout con el método PSE'
      );
    }
    return this.sendWebhook({
      event_id: newEventId(),
      type: `payment.${result}`,
      tenant_id: orgId,
      attempt_id: attempt.id,
      provider_ref: attempt.provider_ref,
      ...(result === 'failed' ? { failure_code: 'card_declined' } : {}),
    });
  }

  /** El banco abre una disputa contra el disponible del comercio. */
  async openDispute(
    orgId: string,
    amount: bigint,
    merchantId?: string
  ): Promise<{ eventId: string; providerRef: string }> {
    const merchant = await this.merchant(orgId, merchantId);
    const { available } = await this.balances(orgId, merchant);
    // Se comprueba aquí porque por webhook el fallo sería invisible: el evento
    // se reintentaría en el inbox hasta morir y el panel no mostraría nada.
    if (amount <= 0n || amount > available) {
      throw new DemoError(
        `el importe debe estar entre 1 y el disponible (${available} ${merchant.currency}, ` +
          'unidades menores); si es 0, ejecuta antes `release`'
      );
    }
    const providerRef = `demo_dp_${randomUUID().slice(0, 12)}`;
    const { eventId } = await this.sendWebhook({
      event_id: newEventId(),
      type: 'dispute.opened',
      tenant_id: orgId,
      merchant_id: merchant.id,
      amount: Number(amount),
      currency: merchant.currency,
      provider_ref: providerRef,
      reason: 'fraudulent',
    });
    return { eventId, providerRef };
  }

  /** El banco falla la disputa a favor (won) o en contra (lost) del comercio. */
  async resolveDispute(
    orgId: string,
    disputeId: string,
    result: 'won' | 'lost'
  ): Promise<{ eventId: string }> {
    const status = await withTenantTransaction(this.appPool, orgId, async (c) => {
      const res = await c.query<{ status: string }>(`SELECT status FROM disputes WHERE id = $1`, [
        disputeId,
      ]);
      return res.rows[0]?.status;
    });
    if (status === undefined) throw new DemoError('esa disputa no existe en la organización');
    if (status !== 'open' && status !== 'under_review') {
      throw new DemoError(`la disputa ya está resuelta (${status})`);
    }
    return this.sendWebhook({
      event_id: newEventId(),
      type: `dispute.${result}`,
      tenant_id: orgId,
      dispute_id: disputeId,
    });
  }

  /**
   * Crea y concilia un informe de liquidación de las últimas 24 h: todos los
   * cobros reales más UNA línea que el ledger no conoce, para que el panel
   * tenga una discrepancia y su caso operativo.
   */
  async settlementReport(
    orgId: string,
    merchantId?: string
  ): Promise<{ reportId: string; summary: ReconciliationSummary }> {
    const { currency } = await this.merchant(orgId, merchantId);
    const now = Date.now();
    const periodStart = new Date(now - 24 * 3_600_000);
    // Fin en el futuro a propósito: el watchdog del worker concilia los periodos
    // ya cerrados y podría adelantarse entre crear el informe y cargar líneas.
    const periodEnd = new Date(now + 5 * 60_000);

    const charges = await withTenantTransaction(this.appPool, orgId, async (c) => {
      const res = await c.query<{ provider_ref: string; amount: string; resolved_at: Date }>(
        `SELECT provider_ref, amount::text, resolved_at FROM payment_attempts
          WHERE provider = $1 AND currency = $2 AND status = 'succeeded'
            AND provider_ref IS NOT NULL AND resolved_at >= $3 AND resolved_at < $4`,
        [MOCK_PROVIDER_NAME, currency, periodStart, periodEnd]
      );
      return res.rows;
    });
    if (charges.length === 0) {
      throw new DemoError(`no hay cobros en ${currency} en las últimas 24 h que conciliar`);
    }

    const reconciliation = new ReconciliationService(this.appPool);
    const report = await reconciliation.createReport(orgId, {
      provider: MOCK_PROVIDER_NAME,
      currency,
      periodStart,
      periodEnd,
    });
    await reconciliation.addLines(orgId, report.id, [
      ...charges.map((c) => ({
        providerRef: c.provider_ref,
        amount: BigInt(c.amount),
        settledAt: c.resolved_at,
      })),
      {
        providerRef: `demo_unknown_${randomUUID().slice(0, 12)}`,
        amount: 1_000n,
        settledAt: new Date(now),
      },
    ]);
    return { reportId: report.id, summary: await reconciliation.reconcile(orgId, report.id) };
  }

  private async merchant(orgId: string, merchantId?: string): Promise<DemoMerchant> {
    const rows = await withTenantTransaction(this.appPool, orgId, async (c) => {
      const res = await c.query<{ id: string; default_currency: string }>(
        `SELECT id, default_currency FROM merchants
          WHERE deleted_at IS NULL AND ($1::uuid IS NULL OR id = $1) ORDER BY created_at LIMIT 2`,
        [merchantId ?? null]
      );
      return res.rows;
    });
    if (rows.length === 0) throw new DemoError('la organización no existe o no tiene ese comercio');
    if (rows.length > 1) throw new DemoError('hay varios comercios: indica cuál con --merchant');
    return { id: rows[0]!.id, currency: rows[0]!.default_currency.trim() };
  }

  private async balances(
    orgId: string,
    merchant: DemoMerchant
  ): Promise<Record<'pending' | 'available' | 'clearing' | 'cash', bigint>> {
    const chart = await this.posting.ensureChart(orgId, merchant.id, merchant.currency);
    // Cada cuenta del chart usa su bucket `available` (decisión #18).
    const balance = async (accountId: string) =>
      BigInt((await this.ledger.getBalance(orgId, accountId)).available);
    const [pending, available, clearing, cash] = await Promise.all([
      balance(chart['merchant.pending']),
      balance(chart['merchant.available']),
      balance(chart['provider.clearing']),
      balance(chart['platform.cash']),
    ]);
    return { pending, available, clearing, cash };
  }

  /** El 200 significa «durable»: quien aplica el efecto es el worker. */
  private async sendWebhook(event: MockWebhookEvent): Promise<{ eventId: string }> {
    const rawBody = JSON.stringify(event);
    const timestamp = Date.now();
    let status: number;
    try {
      const res = await fetch(new URL('/v1/providers/mock/webhook', this.apiUrl), {
        method: 'POST',
        // Sin redirects: el evento firmado no debe salir de loopback.
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          'x-fluvia-timestamp': String(timestamp),
          'x-fluvia-signature': signWebhookPayload(this.secret, timestamp, rawBody),
        },
        body: rawBody,
      });
      status = res.status;
    } catch {
      throw new DemoError(`no se pudo contactar la API en ${this.apiUrl}: ¿está arrancada?`);
    }
    if (status === 401) {
      throw new DemoError(
        'la API rechazó la firma: MOCK_WEBHOOK_SECRET debe ser el mismo en ambas'
      );
    }
    if (status !== 200) throw new DemoError(`la API respondió ${status} al webhook`);
    return { eventId: event.event_id };
  }
}

function newEventId(): string {
  return `demo_evt_${randomUUID()}`;
}
