import { createHash, randomBytes } from 'node:crypto';
import { withTenantTransaction, type Pool } from '@fluvia/db';
import { buildEnvelope } from '@fluvia/events';
import type { PaymentConfirmationService } from './confirmation.js';
import {
  CheckoutSessionInvalidCustomerError,
  CheckoutSessionInvalidRedirectUrlError,
  CheckoutSessionNotFoundError,
  InvalidStateTransitionError,
  PaymentIntentNotFoundError,
  SaleAlreadyChargedError,
  isSingleChargeViolation,
} from './errors.js';
import { SALE_RELEASING_STATUSES } from './confirmation.js';
import type { IntentStatus } from './fsm.js';
import { isSafeRedirectUrl, safeRedirectUrlOrNull } from './redirect-url.js';
import type { TxClient } from './service.js';

/** Estados del intent en los que la página alojada aún puede iniciar el pago. */
const INTENT_CONFIRMABLE: ReadonlySet<IntentStatus> = new Set<IntentStatus>([
  'created',
  'requires_payment_method',
  'requires_confirmation',
]);

/** Cobrado: la sesión cumplió, aunque el importe se devolviera después. */
const INTENT_CHARGED: ReadonlySet<IntentStatus> = new Set<IntentStatus>([
  'succeeded',
  'partially_refunded',
  'refunded',
]);

/** El cobro arrancó y puede acabar cobrado: la sesión aún no puede darse por vencida. */
const INTENT_IN_FLIGHT: ReadonlySet<IntentStatus> = new Set<IntentStatus>([
  'processing',
  'requires_action',
  'authorized',
  'partially_captured',
]);

/**
 * Checkout sessions (F3-05b) — el recurso: una sesión de checkout alojado
 * envuelve un payment_intent (y opcionalmente un customer). El comercio la
 * crea y obtiene la URL alojada + el `client_secret` (se muestra UNA vez; la
 * base guarda solo su hash, como las API keys).
 *
 * Alcance F3-05b: crear/consultar (plano API key). El retrieval por
 * client_secret, el disparo de completed/expired y los eventos
 * `checkout_session.*` llegan con el flujo alojado (F3-05c).
 *
 * Solo se abre checkout sobre un intent aún NO resuelto: crear una sesión para
 * un intent succeeded/failed/canceled/refunded es un error de estado.
 */

const INTENT_OPEN_FOR_CHECKOUT: ReadonlySet<IntentStatus> = new Set<IntentStatus>([
  'created',
  'requires_payment_method',
  'requires_confirmation',
  'requires_action',
  'processing',
]);

const DEFAULT_EXPIRES_MINUTES = 24 * 60;
const MIN_EXPIRES_MINUTES = 5;
const MAX_EXPIRES_MINUTES = 24 * 60;

export interface CheckoutSessionDto {
  id: string;
  paymentIntentId: string;
  customerId: string | null;
  status: string;
  url: string;
  successUrl: string | null;
  cancelUrl: string | null;
  expiresAt: string;
  completedAt: string | null;
  createdAt: string;
}

export interface CreatedCheckoutSession extends CheckoutSessionDto {
  /** Credencial de la página alojada — se entrega UNA única vez. */
  clientSecret: string;
}

/**
 * Vista REDACTADA para la página alojada (autenticada por client_secret): lo
 * justo para renderizar el checkout — jamás internos del comercio, tenant ni
 * el propio secreto.
 */
export interface HostedCheckoutView {
  id: string;
  status: string;
  url: string;
  expiresAt: string;
  successUrl: string | null;
  cancelUrl: string | null;
  paymentIntent: { id: string; status: string; amount: string; currency: string };
  /**
   * Venta de cobro único (POS) cuyo cobro ya retiene OTRO checkout (en curso o
   * cobrado): este checkout ya no puede cobrar. Sin datos del otro checkout.
   */
  saleClosed: boolean;
  /** El comercio desactivó el enlace de este checkout: ya no puede empezar un cobro. */
  linkInactive: boolean;
}

export interface CreateCheckoutSessionInput {
  paymentIntentId: string;
  customerId?: string;
  successUrl?: string;
  cancelUrl?: string;
  /** Minutos hasta expirar (default 24 h; acotado 5 min–24 h). */
  expiresInMinutes?: number;
}

interface SessionRow {
  id: string;
  payment_intent_id: string;
  customer_id: string | null;
  status: string;
  success_url: string | null;
  cancel_url: string | null;
  expires_at: Date;
  completed_at: Date | null;
  created_at: Date;
}

export interface CheckoutSessionServiceOptions {
  /** Base de la URL alojada; el buyer se redirige a `{base}/c/{id}`. */
  checkoutBaseUrl?: string;
  /**
   * Servicio de confirmación (F3-03). Necesario SOLO para el confirm alojado
   * (F3-05c-iii): sin él, `confirmByClientSecret` no está disponible.
   */
  confirmation?: PaymentConfirmationService;
}

export function hashClientSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export class CheckoutSessionService {
  private readonly baseUrl: string;
  private readonly confirmation: PaymentConfirmationService | undefined;

  constructor(
    /** Pool con rol fluvia_app (RLS forzado). */
    private readonly appPool: Pool,
    options: CheckoutSessionServiceOptions = {}
  ) {
    this.baseUrl = (options.checkoutBaseUrl ?? 'https://checkout.fluvia.local').replace(/\/+$/, '');
    this.confirmation = options.confirmation;
  }

  /** Resuelve (session_id + client_secret) -> tenant_id (cross-tenant, 0023). */
  private async authenticate(sessionId: string, clientSecret: string): Promise<string> {
    const auth = await this.appPool.query<{ tenant_id: string | null }>(
      `SELECT checkout_session_authenticate($1, $2) AS tenant_id`,
      [sessionId, hashClientSecret(clientSecret)]
    );
    const tenantId = auth.rows[0]?.tenant_id ?? null;
    if (!tenantId) throw new CheckoutSessionNotFoundError();
    return tenantId;
  }

  /**
   * Credencial del COMPRADOR para el asistente del checkout: valida el
   * `client_secret` (mismo camino que la página alojada) y devuelve SOLO lo
   * necesario para decidir su vigencia. Inexistente o secreto incorrecto =
   * not-found (anti-enumeración).
   */
  async resolveForBuyer(
    sessionId: string,
    clientSecret: string
  ): Promise<{ tenantId: string; status: string; expiresAt: Date; completedAt: Date | null }> {
    const tenantId = await this.authenticate(sessionId, clientSecret);
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const r = await c.query<{ status: string; expires_at: Date; completed_at: Date | null }>(
        `SELECT status, expires_at, completed_at FROM checkout_sessions WHERE id = $1`,
        [sessionId]
      );
      const row = r.rows[0];
      if (!row) throw new CheckoutSessionNotFoundError();
      return {
        tenantId,
        status: row.status,
        expiresAt: row.expires_at,
        completedAt: row.completed_at,
      };
    });
  }

  private toDto(r: SessionRow): CheckoutSessionDto {
    return {
      id: r.id,
      paymentIntentId: r.payment_intent_id,
      customerId: r.customer_id,
      status: r.status,
      url: `${this.baseUrl}/c/${r.id}`,
      // Saneado al leer: una fila previa a la regla jamás sale con `javascript:`.
      successUrl: safeRedirectUrlOrNull(r.success_url),
      cancelUrl: safeRedirectUrlOrNull(r.cancel_url),
      expiresAt: r.expires_at.toISOString(),
      completedAt: r.completed_at?.toISOString() ?? null,
      createdAt: r.created_at.toISOString(),
    };
  }

  /** Client-bound: compone con la capa de idempotencia (F2-09). */
  async createIn(
    c: TxClient,
    tenantId: string,
    input: CreateCheckoutSessionInput
  ): Promise<CreatedCheckoutSession> {
    // Antes de tocar la BD: la página alojada navegará a estas URLs, así que
    // solo se aceptan http(s) (anti-XSS por `javascript:` y similares).
    if (input.successUrl !== undefined && !isSafeRedirectUrl(input.successUrl)) {
      throw new CheckoutSessionInvalidRedirectUrlError('success_url');
    }
    if (input.cancelUrl !== undefined && !isSafeRedirectUrl(input.cancelUrl)) {
      throw new CheckoutSessionInvalidRedirectUrlError('cancel_url');
    }

    const intent = await c.query<{ status: IntentStatus }>(
      `SELECT status FROM payment_intents WHERE id = $1`,
      [input.paymentIntentId]
    );
    if (!intent.rows[0]) throw new PaymentIntentNotFoundError();
    if (!INTENT_OPEN_FOR_CHECKOUT.has(intent.rows[0].status)) {
      // El intent ya está resuelto: no hay pago que alojar.
      throw new InvalidStateTransitionError(intent.rows[0].status, 'checkout_open');
    }

    // Customer opcional: pre-check bajo RLS (ajeno o borrado => invisible) para
    // dar un error limpio en vez de una violación de FK cruda a mitad de la tx.
    if (input.customerId !== undefined) {
      const cust = await c.query(`SELECT 1 FROM customers WHERE id = $1 AND deleted_at IS NULL`, [
        input.customerId,
      ]);
      if ((cust.rowCount ?? 0) === 0) throw new CheckoutSessionInvalidCustomerError();
    }

    const minutes = Math.min(
      Math.max(Math.floor(input.expiresInMinutes ?? DEFAULT_EXPIRES_MINUTES), MIN_EXPIRES_MINUTES),
      MAX_EXPIRES_MINUTES
    );
    // `cs_` + 36 bytes aleatorios (base64url) — se entrega una vez, se guarda su hash.
    const clientSecret = `cs_${randomBytes(36).toString('base64url')}`;

    const res = await c.query<SessionRow>(
      `INSERT INTO checkout_sessions
         (tenant_id, payment_intent_id, customer_id, client_secret_hash, success_url, cancel_url, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(mins => $7))
       RETURNING id, payment_intent_id, customer_id, status, success_url, cancel_url,
                 expires_at, completed_at, created_at`,
      [
        tenantId,
        input.paymentIntentId,
        input.customerId ?? null,
        hashClientSecret(clientSecret),
        input.successUrl ?? null,
        input.cancelUrl ?? null,
        minutes,
      ]
    );
    return { ...this.toDto(res.rows[0]!), clientSecret };
  }

  async get(tenantId: string, sessionId: string): Promise<CheckoutSessionDto> {
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const res = await c.query<SessionRow>(
        `SELECT id, payment_intent_id, customer_id, status, success_url, cancel_url,
                expires_at, completed_at, created_at
         FROM checkout_sessions WHERE id = $1`,
        [sessionId]
      );
      if (!res.rows[0]) throw new CheckoutSessionNotFoundError();
      return this.toDto(res.rows[0]);
    });
  }

  async list(tenantId: string, limit = 20): Promise<CheckoutSessionDto[]> {
    const capped = Math.min(Math.max(Math.floor(limit), 1), 100);
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const res = await c.query<SessionRow>(
        `SELECT id, payment_intent_id, customer_id, status, success_url, cancel_url,
                expires_at, completed_at, created_at
         FROM checkout_sessions ORDER BY created_at DESC, id LIMIT $1`,
        [capped]
      );
      return res.rows.map((r) => this.toDto(r));
    });
  }

  /**
   * Plano ALOJADO (F3-05c): la página del comprador consulta la sesión con el
   * `client_secret` (sin API key). Autenticación cross-tenant vía la función
   * SECURITY DEFINER `checkout_session_authenticate` (0023); ya con el tenant
   * resuelto, sincroniza el estado de forma perezosa (completed si el intent
   * tuvo éxito; expired si venció el TTL) emitiendo el evento
   * `checkout_session.*`, y devuelve una vista redactada. Un secreto/ id
   * equivocado es indistinguible de inexistente (anti-enumeración).
   */
  async getByClientSecret(sessionId: string, clientSecret: string): Promise<HostedCheckoutView> {
    const tenantId = await this.authenticate(sessionId, clientSecret);
    return withTenantTransaction(this.appPool, tenantId, (c) =>
      this.syncStatusIn(c, tenantId, sessionId)
    );
  }

  /**
   * Confirm ALOJADO (F3-05c-iii): la página del comprador envía un método de
   * pago y confirma, SIN API key — la credencial es el `client_secret`. Mismo
   * patrón de dos fases que el confirm de la API (V4 Nivel A): fase 1 (intent
   * -> processing + attempt submitting) bajo lock; el proveedor FUERA de la tx;
   * luego sincroniza la sesión. Idempotente ante doble submit: si el intent ya
   * no es confirmable (una confirmación previa lo dejó en processing/terminal),
   * devuelve la vista actual sin crear un segundo attempt.
   */
  async confirmByClientSecret(
    sessionId: string,
    clientSecret: string,
    paymentMethodToken: string
  ): Promise<HostedCheckoutView> {
    if (!this.confirmation) {
      throw new Error('CheckoutSessionService was constructed without a confirmation service');
    }
    const confirmation = this.confirmation;
    const tenantId = await this.authenticate(sessionId, clientSecret);

    // Fase 1 bajo lock de la sesión: decide si hay algo que confirmar. Una
    // venta de cobro único ya retenida por otro checkout falla aquí (409), sin
    // attempt ni llamada al proveedor.
    const phase1 = await withTenantTransaction(this.appPool, tenantId, async (c) => {
      const res = await c.query<{
        status: string;
        payment_intent_id: string;
        expired_now: boolean;
      }>(
        `SELECT status, payment_intent_id, (expires_at <= now()) AS expired_now
         FROM checkout_sessions WHERE id = $1
         FOR UPDATE`,
        [sessionId]
      );
      const locked = res.rows[0];
      if (!locked) throw new CheckoutSessionNotFoundError();
      // El intent se lee en una sentencia POSTERIOR al lock: con READ COMMITTED
      // ve lo que confirmó el doble submit que tenía el lock (un JOIN en la
      // misma sentencia devolvería el intent de la instantánea previa a la
      // espera y reintentaría confirmar un intent ya en processing).
      const intent = await c.query<{ status: string }>(
        `SELECT status FROM payment_intents WHERE id = $1`,
        [locked.payment_intent_id]
      );
      const row = { ...locked, intent_status: intent.rows[0]?.status ?? '' };
      // Sesión ya terminal, TTL vencido (aunque el barrido aún no la marcara:
      // lo que el operador ve como «expirado» jamás cobra), o intent ya en
      // curso/resuelto: nada que iniciar.
      if (
        row.status !== 'open' ||
        row.expired_now ||
        !INTENT_CONFIRMABLE.has(row.intent_status as IntentStatus)
      ) {
        return { attemptId: null as string | null };
      }
      const begun = await confirmation.beginIn(c, tenantId, row.payment_intent_id);
      return { attemptId: begun.attemptId };
    }).catch((err: unknown) => {
      if (isSingleChargeViolation(err)) throw new SaleAlreadyChargedError();
      throw err;
    });

    // Fase 2 FUERA de toda tx (Nivel A): solo si iniciamos una confirmación.
    if (phase1.attemptId) {
      await confirmation.execute(tenantId, phase1.attemptId, paymentMethodToken);
    }

    // Estado final: sincroniza (completed si el intent tuvo éxito) y devuelve.
    return withTenantTransaction(this.appPool, tenantId, (c) =>
      this.syncStatusIn(c, tenantId, sessionId)
    );
  }

  /**
   * Avance perezoso e idempotente del estado bajo lock de la sesión: open ->
   * completed (intent cobrado, aunque luego se devolviera) | expired (TTL
   * vencido sin cobro en curso). Solo transiciona una vez; una segunda consulta
   * ve el estado terminal sin re-emitir. Mismo criterio que el barrido (0085).
   * Bloquea también el intent: tras esperar a una confirmación, decide con el
   * estado que esta dejó y no con el de la instantánea previa.
   */
  private async syncStatusIn(
    c: TxClient,
    tenantId: string,
    sessionId: string
  ): Promise<HostedCheckoutView> {
    const res = await c.query<{
      id: string;
      payment_intent_id: string;
      status: string;
      success_url: string | null;
      cancel_url: string | null;
      expires_at: Date;
      intent_status: string;
      intent_amount: string;
      intent_currency: string;
      expired_now: boolean;
      sale_closed: boolean;
      link_inactive: boolean;
    }>(
      `SELECT cs.id, cs.payment_intent_id, cs.status, cs.success_url, cs.cancel_url, cs.expires_at,
              i.status AS intent_status, i.amount::text AS intent_amount, i.currency AS intent_currency,
              (cs.expires_at <= now()) AS expired_now,
              (i.single_charge_link_id IS NOT NULL AND EXISTS (
                 SELECT 1 FROM payment_intents o
                 WHERE o.single_charge_link_id = i.single_charge_link_id
                   AND o.id <> i.id AND NOT (o.status = ANY($2::text[]))
              )) AS sale_closed,
              EXISTS (
                 SELECT 1 FROM payment_links l
                 WHERE l.id = i.payment_link_id AND l.status <> 'active'
              ) AS link_inactive
       FROM checkout_sessions cs
       JOIN payment_intents i ON i.id = cs.payment_intent_id
       WHERE cs.id = $1
       FOR UPDATE OF cs FOR SHARE OF i`,
      [sessionId, SALE_RELEASING_STATUSES]
    );
    const row = res.rows[0];
    if (!row) throw new CheckoutSessionNotFoundError();

    let status = row.status;
    if (status === 'open') {
      if (INTENT_CHARGED.has(row.intent_status as IntentStatus)) {
        await c.query(
          `UPDATE checkout_sessions SET status = 'completed', completed_at = now(), updated_at = now()
           WHERE id = $1`,
          [sessionId]
        );
        status = 'completed';
        await this.emit(c, tenantId, sessionId, row.payment_intent_id, 'completed');
      } else if (row.expired_now && !INTENT_IN_FLIGHT.has(row.intent_status as IntentStatus)) {
        await c.query(
          `UPDATE checkout_sessions SET status = 'expired', updated_at = now() WHERE id = $1`,
          [sessionId]
        );
        status = 'expired';
        await this.emit(c, tenantId, sessionId, row.payment_intent_id, 'expired');
      }
    }

    return {
      id: row.id,
      status,
      url: `${this.baseUrl}/c/${row.id}`,
      expiresAt: row.expires_at.toISOString(),
      successUrl: safeRedirectUrlOrNull(row.success_url),
      cancelUrl: safeRedirectUrlOrNull(row.cancel_url),
      paymentIntent: {
        id: row.payment_intent_id,
        status: row.intent_status,
        amount: row.intent_amount,
        currency: row.intent_currency.trim(),
      },
      saleClosed: row.sale_closed,
      linkInactive: row.link_inactive,
    };
  }

  private async emit(
    c: TxClient,
    tenantId: string,
    sessionId: string,
    paymentIntentId: string,
    status: 'completed' | 'expired'
  ): Promise<void> {
    const envelope = buildEnvelope({
      producer: 'fluvia.payments',
      resource: { type: 'checkout_session', id: sessionId },
      data: { checkout_session_id: sessionId, payment_intent_id: paymentIntentId, status },
    });
    await c.query(`INSERT INTO outbox_events (tenant_id, topic, payload) VALUES ($1, $2, $3)`, [
      tenantId,
      `checkout_session.${status}`,
      JSON.stringify(envelope),
    ]);
  }
}
