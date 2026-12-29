import { withTenantTransaction, type Pool, type PoolClient } from '@fluvia/db';

/**
 * Auditoria append-only (F1-05, V4 §36).
 *
 * Regla de uso: insertAuditEvent se llama con el CLIENT de la transaccion de
 * la accion auditada — el evento y la accion se confirman atomicamente.
 */

export const AUDIT_ACTIONS = [
  'user.registered',
  'user.email_verified',
  'auth.login_succeeded',
  'auth.login_failed',
  'auth.account_locked',
  'auth.logout',
  'auth.sessions_revoked',
  'auth.mfa_challenge',
  'auth.mfa_verified',
  'auth.mfa_failed',
  'auth.mfa_enabled',
  'auth.mfa_disabled',
  'auth.step_up',
  'auth.step_up_password',
  'auth.step_up_password_failed',
  'api_key.created',
  'api_key.revoked',
  'customer.pii_erased',
  'merchant.created',
  'merchant.updated',
  'ledger.transaction_reversed',
  'platform.operation',
  'platform.technical_purge',
  'payment_attempt.swept_indeterminate',
  'webhook_event.resent',
  // F6.5A-bis: escrituras del plano de sesión (dashboard) sobre pagos. El plano
  // de API key no audita estas creaciones (actor máquina, rastro en idempotency
  // keys); aquí el actor es un operador HUMANO y el acto queda auditado.
  'refund.created',
  'payment_link.created',
  // F6.5B1: gestión de endpoints de webhook por SESIÓN (operador humano). El
  // plano de API key no audita estas mutaciones; en el plano de sesión el acto
  // queda auditado en la MISMA transacción de la mutación (rastro atómico).
  'webhook_endpoint.created',
  'webhook_endpoint.rotated',
  'webhook_endpoint.disabled',
  // F6.5C2 (B5): onboarding de organización por SESIÓN (plano de plataforma).
  // Ambos eventos se emiten DENTRO de la misma transacción que crea la
  // organización y la membership owner (fallo de auditoría ⇒ rollback total);
  // actor `user`, solo IDs de tenant/org/user — sin email/password/token.
  'organization.created',
  'membership.created',
  // F6.5D: descarga CSV de datos del tenant por SESIÓN. Se emite en la MISMA
  // transacción que lee las filas; `after` lleva filtros y recuento, no datos.
  'data.exported',
  'operational_case.acknowledged',
  'operational_case.resolved',
  'operational_case.provider_conflict_opened',
  'operational_case.adjustment_proposed',
  'operational_case.adjustment_applied',
  'operational_case.adjustment_rejected',
  // Plataforma del comercio (sandbox): escrituras por SESIÓN de un operador
  // humano, auditadas en la MISMA transacción del cambio.
  'catalog_category.created',
  'catalog_product.created',
  'catalog_product.updated',
  'customer.created',
  'customer.updated',
  'order.created',
  'order.cancelled',
  'inventory.changed',
  // Cuotas SANDBOX: evento simulado disparado por un operador (no mueve dinero).
  'installment_plan.simulated_event',
  // Programa de consumo (0052): cliente, wallet, garantía, crédito, tarjetas y
  // operación. Las acciones del CLIENTE llevan actor `consumer`; las de un
  // operador, actor `user` con motivo.
  'program.created',
  'consumer.registered',
  'consumer.login_succeeded',
  'consumer.login_failed',
  'consumer.logout',
  'consumer.status_changed',
  'wallet.funding_requested',
  'wallet.funding_confirmed',
  'wallet.funding_failed',
  'wallet.transfer_completed',
  'wallet.withdrawal_requested',
  'wallet.withdrawal_resolved',
  'collateral.locked',
  'collateral.released',
  'collateral.applied',
  'credit.policy_created',
  'credit.policy_activated',
  'credit.application_submitted',
  'credit.application_decided',
  'credit.limit_changed',
  'credit.line_status_changed',
  'credit.repayment_applied',
  'credit.overdue_marked',
  'card.issued',
  'card.activated',
  'card.blocked',
  'card.unblocked',
  'card.limits_changed',
  'card.replaced',
  'card.closed',
  'card.shipment_updated',
  'card.payment_code_created',
  'card.authorization_decided',
  'card.captured',
  'card.reversed',
  'card.refunded',
  'program.case_opened',
  'program.case_acknowledged',
  'program.case_resolved',
  'program.approval_proposed',
  'program.approval_decided',
  'program.uncertain_resolved',
  'program.provider_event_ingested',
  // Directorio «Dónde comprar» (0054): perfil público del comercio.
  'directory_profile.saved',
  'directory_profile.published',
  'directory_profile.hidden',
  // Tiendas Fluvia (0063): publicación, pedidos en línea y entrega.
  'shop.settings_saved',
  'shop.listing_saved',
  'shop.order_created',
  'shop.order_cancelled',
  'shop.return_requested',
  'shop.fulfillment_changed',
  // Ecosistema (0067): capacidades por mercado y verificación de inciertos.
  'capability.withdrawn',
  'capability.restored',
  'uncertain.verification_requested',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export type ActorType = 'user' | 'api_key' | 'system' | 'consumer';
export type AuthMethod = 'session' | 'api_key' | 'platform' | 'none' | 'consumer_session';
export type AuditResult = 'success' | 'failure';
export type RiskLevel = 'low' | 'medium' | 'high';

/** Contexto del request que las capas superiores propagan a los servicios. */
export interface AuditContext {
  actorType: ActorType;
  actorId?: string;
  authMethod?: AuthMethod;
  requestId?: string;
  ip?: string;
  userAgent?: string;
}

export interface AuditEventInput {
  action: AuditAction;
  /** NULL/undefined => evento del plano de autenticacion (sin tenant). */
  tenantId?: string | null;
  context: AuditContext;
  resourceType?: string;
  resourceId?: string;
  result?: AuditResult;
  riskLevel?: RiskLevel;
  reason?: string;
  before?: unknown;
  after?: unknown;
}

const SENSITIVE_KEY_RE = /secret|token|password|key_hash|authorization|cvv|pan/i;

/**
 * Defensa en profundidad RA-F65B-EXT-001: la redaccion por NOMBRE de clave no
 * ve secretos EMBEBIDOS dentro de strings (p. ej. una URL con `?token=…`,
 * `user:pass@`, `#fragment` o un token OPACO en el path). Toda URL absoluta
 * dentro de un string de resumen conserva como maximo scheme+host(+puerto);
 * el PATH se redacta ENTERO (no hay forma fiable de distinguir un segmento
 * benigno de un token opaco) y query/fragment/userinfo se marcan redactados.
 * Un match que ni siquiera parsea como URL se redacta entero (fail-closed).
 */
const URL_IN_STRING_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>\\]+/gi;
function redactEmbeddedUrls(s: string): string {
  return s.replace(URL_IN_STRING_RE, (match) => {
    let url: URL;
    try {
      url = new URL(match);
    } catch {
      return '[REDACTED_URL]';
    }
    const cred = url.username !== '' || url.password !== '' ? '[REDACTED]@' : '';
    const path = url.pathname !== '' && url.pathname !== '/' ? '/[REDACTED_PATH]' : '';
    const query = url.search !== '' ? '?[REDACTED]' : '';
    const fragment = url.hash !== '' ? '#[REDACTED]' : '';
    if (!cred && !path && !query && !fragment) return match;
    return `${url.protocol}//${cred}${url.host}${path}${query}${fragment}`;
  });
}

/** Redaccion superficial-recursiva de claves sensibles en los resumenes. */
export function redactSummary(value: unknown): unknown {
  if (typeof value === 'string') return redactEmbeddedUrls(value);
  if (Array.isArray(value)) return value.map(redactSummary);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : redactSummary(v),
      ])
    );
  }
  return value;
}

export async function insertAuditEvent(
  client: PoolClient | Pool,
  event: AuditEventInput
): Promise<void> {
  const ctx = event.context;
  await client.query(
    `INSERT INTO audit_events
       (tenant_id, actor_type, actor_id, auth_method, action, resource_type, resource_id,
        result, risk_level, reason, before_summary, after_summary, ip, user_agent, request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      event.tenantId ?? null,
      ctx.actorType,
      ctx.actorId ?? null,
      ctx.authMethod ?? null,
      event.action,
      event.resourceType ?? null,
      event.resourceId ?? null,
      event.result ?? 'success',
      event.riskLevel ?? 'low',
      event.reason ?? null,
      event.before === undefined ? null : JSON.stringify(redactSummary(event.before)),
      event.after === undefined ? null : JSON.stringify(redactSummary(event.after)),
      ctx.ip ?? null,
      ctx.userAgent ?? null,
      ctx.requestId ?? null,
    ]
  );
}

export interface AuditEventDto {
  id: string;
  actorType: string;
  actorId: string | null;
  authMethod: string | null;
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  result: string;
  riskLevel: string;
  reason: string | null;
  ip: string | null;
  requestId: string | null;
  createdAt: string;
}

export interface ListAuditOptions {
  limit?: number;
  /** Cursor: solo eventos con id < before (orden descendente). */
  before?: string | number;
  // Filtros (F6.5D): igualdad exacta, combinados con AND. Ausente = sin filtrar.
  action?: string;
  result?: AuditResult;
  riskLevel?: RiskLevel;
  actorId?: string;
  /** Instante ISO con zona, INCLUSIVO. */
  createdFrom?: string;
  /** Instante ISO con zona, EXCLUSIVO. */
  createdTo?: string;
}

export interface AuditPage {
  events: AuditEventDto[];
  /** Cursor de la página más antigua; null si esta es la última. */
  nextBefore: string | null;
}

export class PlatformReasonRequiredError extends Error {
  constructor() {
    super('Platform operations require an explicit, non-empty reason (V4 §36)');
    this.name = 'PlatformReasonRequiredError';
  }
}

export interface PlatformOperationOptions {
  /** Tenant objetivo de la operacion (null para operaciones globales). */
  tenantId?: string | null;
  /** Operador humano/proceso que ordena la operacion. */
  actorId?: string;
  /** OBLIGATORIA: sin razon no hay bypass. */
  reason: string;
  requestId?: string;
  /** Recurso afectado (p.ej. 'outbox_event'), para trazabilidad fina. */
  resourceType?: string;
  resourceId?: string;
  /** Detalle estructurado del efecto (se redacta y persiste como after). */
  details?: unknown;
}

/**
 * UNICO camino sancionado para operar fuera del aislamiento de tenant
 * (plano de plataforma / panel admin futuro). Garantias:
 *  - Exige razon explicita; sin ella lanza antes de tocar la base.
 *  - Registra SIEMPRE un audit event 'platform.operation' de riesgo alto
 *    EN LA MISMA transaccion: si la operacion se confirma, su rastro tambien.
 *  - Corre sobre el pool administrativo: jamas exponer este helper a
 *    requests de usuarios finales.
 */
export async function withPlatformOperation<T>(
  adminPool: Pool,
  options: PlatformOperationOptions,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  if (!options.reason || options.reason.trim().length === 0) {
    throw new PlatformReasonRequiredError();
  }
  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    // options.details se lee DESPUES de fn: un caller puede pasar un objeto
    // mutable y rellenarlo dentro de fn con el efecto real (p.ej. ids tocados).
    await insertAuditEvent(client, {
      action: 'platform.operation',
      tenantId: options.tenantId ?? null,
      context: {
        actorType: 'system',
        actorId: options.actorId,
        authMethod: 'platform',
        requestId: options.requestId,
      },
      resourceType: options.resourceType,
      resourceId: options.resourceId,
      riskLevel: 'high',
      reason: options.reason.trim(),
      after: options.details,
    });
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Lectura del plano de tenant (rol fluvia_app, RLS aplica). */
export class AuditReader {
  constructor(private readonly appPool: Pool) {}

  async list(tenantId: string, options: ListAuditOptions = {}): Promise<AuditEventDto[]> {
    return (await this.page(tenantId, options)).events;
  }

  /** Página + cursor. Lee una fila de más para saber si hay más antiguas. */
  async page(tenantId: string, options: ListAuditOptions = {}): Promise<AuditPage> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const rows = await this.query(tenantId, limit + 1, options);
    const events = rows.slice(0, limit);
    return { events, nextBefore: rows.length > limit ? events[limit - 1]!.id : null };
  }

  private query(
    tenantId: string,
    maxRows: number,
    options: ListAuditOptions
  ): Promise<AuditEventDto[]> {
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const res = await c.query<{
        id: string;
        actor_type: string;
        actor_id: string | null;
        auth_method: string | null;
        action: string;
        resource_type: string | null;
        resource_id: string | null;
        result: string;
        risk_level: string;
        reason: string | null;
        ip: string | null;
        request_id: string | null;
        created_at: Date;
      }>(
        `SELECT id, actor_type, actor_id, auth_method, action, resource_type, resource_id,
                result, risk_level, reason, ip, request_id, created_at
         FROM audit_events
         WHERE ($2::bigint IS NULL OR id < $2)
           AND ($3::text IS NULL OR action = $3)
           AND ($4::text IS NULL OR result = $4)
           AND ($5::text IS NULL OR risk_level = $5)
           AND ($6::uuid IS NULL OR actor_id = $6)
           AND ($7::timestamptz IS NULL OR created_at >= $7)
           AND ($8::timestamptz IS NULL OR created_at < $8)
         ORDER BY id DESC
         LIMIT $1`,
        [
          maxRows,
          options.before ?? null,
          options.action ?? null,
          options.result ?? null,
          options.riskLevel ?? null,
          options.actorId ?? null,
          options.createdFrom ?? null,
          options.createdTo ?? null,
        ]
      );
      return res.rows.map((r) => ({
        id: r.id,
        actorType: r.actor_type,
        actorId: r.actor_id,
        authMethod: r.auth_method,
        action: r.action,
        resourceType: r.resource_type,
        resourceId: r.resource_id,
        result: r.result,
        riskLevel: r.risk_level,
        reason: r.reason,
        ip: r.ip,
        requestId: r.request_id,
        createdAt: r.created_at.toISOString(),
      }));
    });
  }
}
