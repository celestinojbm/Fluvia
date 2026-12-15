import { withPlatformOperation } from '@fluvia/audit';
import type { Pool, PoolClient } from '@fluvia/db';
import { Money } from '@fluvia/money';
import { z } from 'zod';
import { PaymentsCoreError } from './errors.js';

/**
 * Cargos al cliente por jurisdicción (issue #95): mora apagada por defecto y
 * ningún cobro al cliente sin dictamen.
 *
 * El MOTOR (migración 0077) es la fuente de verdad:
 *  - sin decisión para (país, tipo) la tasa es 0;
 *  - una política encendida sin `legal_opinion_ref` es imposible (CHECK);
 *  - `fluvia_assert_customer_charge_allowed()` rechaza con SQLSTATE
 *    {@link CUSTOMER_CHARGE_NOT_AUTHORIZED_SQLSTATE} todo cargo que no esté
 *    autorizado o supere la tasa. Las tablas de cargos futuras (cuotas,
 *    BNPL-01) deben invocarlo desde su trigger.
 *
 * Este módulo ofrece tres piezas:
 *  - {@link CustomerChargePolicyAdmin}: PLANO DE PLATAFORMA (pool admin,
 *    razón obligatoria, auditoría `platform.operation` de riesgo alto en la
 *    misma transacción). Jamás exponerlo a requests de usuarios finales: se
 *    opera por CLI (`customer-charges-cli.ts`).
 *  - {@link readCustomerChargeRateBps}: lectura de la tasa vigente desde
 *    runtime (fluvia_app / fluvia_worker) por la función SECURITY DEFINER.
 *  - {@link customerChargeFor}: cálculo puro; devuelve cero si la política
 *    está apagada.
 */

/** SQLSTATE dedicado del guard (0077). */
export const CUSTOMER_CHARGE_NOT_AUTHORIZED_SQLSTATE = 'FV456';

/** ¿El error viene del guard del motor? (pg propaga `code` = SQLSTATE). */
export function isCustomerChargeNotAuthorizedDbError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === CUSTOMER_CHARGE_NOT_AUTHORIZED_SQLSTATE
  );
}

export const CUSTOMER_CHARGE_KINDS = ['late_fee', 'interest', 'customer_fee'] as const;
export type CustomerChargeKind = (typeof CUSTOMER_CHARGE_KINDS)[number];

/** Política vigente de un tipo de cargo en un país. */
export interface CustomerChargePolicy {
  country: string;
  kind: CustomerChargeKind;
  enabled: boolean;
  rateBps: number;
  legalOpinionRef: string | null;
  /** null si nunca se decidió nada: apagado por defecto. */
  decidedAt: string | null;
  decidedBy: string | null;
  reason: string | null;
}

/** Una decisión del historial (fila de customer_charge_policies). */
export interface CustomerChargeDecisionDto {
  id: string;
  country: string;
  kind: CustomerChargeKind;
  enabled: boolean;
  rateBps: number;
  legalOpinionRef: string | null;
  reason: string;
  decidedBy: string;
  decidedAt: string;
}

/** Un cargo distinto de cero sin política encendida, o por encima de la tasa. */
export class CustomerChargeNotAuthorizedError extends PaymentsCoreError {
  constructor(
    readonly country: string,
    readonly kind: CustomerChargeKind,
    detail: string
  ) {
    super(`Customer charge ${kind} in ${country} is not authorized: ${detail}`);
  }
}

const Country = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2}$/, 'country must be an ISO 3166-1 alpha-2 code');

const Kind = z.enum(CUSTOMER_CHARGE_KINDS);

const Reason = z
  .string()
  .trim()
  .min(1, 'reason is required')
  .max(1000, 'reason must be at most 1000 characters');

const LegalOpinionRef = z
  .string()
  .trim()
  .min(1, 'legalOpinionRef is required: no customer charge without a legal opinion')
  .max(200, 'legalOpinionRef must be at most 200 characters');

const RateBps = z
  .number()
  .int('rateBps must be an integer')
  .min(1, 'rateBps must be > 0 to enable a charge (disable it instead)')
  .max(10_000, 'rateBps must be at most 10000');

/** Operador = id (uuid) del usuario de plataforma: es lo que guarda audit_events.actor_id. */
const Actor = z.string().trim().toLowerCase().uuid('actorId must be the operator user id (uuid)');

export interface EnableCustomerChargeInput {
  country: string;
  kind: CustomerChargeKind;
  rateBps: number;
  /** Referencia del dictamen de Legal (BNPL-07). Obligatoria. */
  legalOpinionRef: string;
  reason: string;
  actorId: string;
  requestId?: string;
}

export interface DisableCustomerChargeInput {
  country: string;
  kind: CustomerChargeKind;
  /** Opcional: p. ej. el dictamen que revoca la autorización. */
  legalOpinionRef?: string;
  reason: string;
  actorId: string;
  requestId?: string;
}

export interface CustomerChargeDecisionResult {
  policy: CustomerChargePolicy;
  /** false si la decisión coincide con la vigente (no-op, auditada igual). */
  changed: boolean;
}

interface DecisionRow {
  id: string;
  country: string;
  kind: CustomerChargeKind;
  enabled: boolean;
  rate_bps: number;
  legal_opinion_ref: string | null;
  reason: string;
  decided_by: string;
  decided_at: Date;
}

const CUSTOMER_CHARGE_COLUMNS = `id, country, kind, enabled, rate_bps, legal_opinion_ref, reason, decided_by, decided_at`;

const toDecisionDto = (r: DecisionRow): CustomerChargeDecisionDto => ({
  id: r.id,
  country: r.country,
  kind: r.kind,
  enabled: r.enabled,
  rateBps: r.rate_bps,
  legalOpinionRef: r.legal_opinion_ref,
  reason: r.reason,
  decidedBy: r.decided_by,
  decidedAt: r.decided_at.toISOString(),
});

/** Política por defecto: apagada, sin decisión. */
export function defaultCustomerChargePolicy(
  country: string,
  kind: CustomerChargeKind
): CustomerChargePolicy {
  return {
    country,
    kind,
    enabled: false,
    rateBps: 0,
    legalOpinionRef: null,
    decidedAt: null,
    decidedBy: null,
    reason: null,
  };
}

const toPolicy = (r: DecisionRow): CustomerChargePolicy => ({
  country: r.country,
  kind: r.kind,
  enabled: r.enabled,
  rateBps: r.rate_bps,
  legalOpinionRef: r.legal_opinion_ref,
  decidedAt: r.decided_at.toISOString(),
  decidedBy: r.decided_by,
  reason: r.reason,
});

/**
 * Cargo autorizado sobre `base` según la política: cero si está apagada.
 * La tasa del dictamen es un TOPE LEGAL: se redondea HACIA ABAJO a la unidad
 * menor, `floor(base · bps / 10000)`, igual que el guard del motor. Nunca
 * hacia arriba: en bases pequeñas una unidad de más multiplica la tasa
 * efectiva por encima de lo autorizado.
 */
export function customerChargeFor(
  policy: Pick<CustomerChargePolicy, 'enabled' | 'rateBps'>,
  base: Money
): Money {
  if (!policy.enabled || policy.rateBps <= 0 || !base.isPositive()) {
    return Money.zero(base.currency);
  }
  const bps = BigInt(Math.min(Math.trunc(policy.rateBps), 10_000));
  return Money.of((base.amount * bps) / 10_000n, base.currency);
}

/**
 * Comprueba en aplicación lo mismo que el guard del motor, para fallar antes y
 * con un error tipado. NO sustituye al guard: el motor sigue decidiendo.
 */
export function assertCustomerChargeAllowed(
  policy: Pick<CustomerChargePolicy, 'country' | 'kind' | 'enabled' | 'rateBps'>,
  base: Money,
  charge: Money
): void {
  if (charge.isNegative()) {
    throw new CustomerChargeNotAuthorizedError(policy.country, policy.kind, 'negative charge');
  }
  if (charge.isZero()) return;
  if (!policy.enabled || policy.rateBps <= 0) {
    throw new CustomerChargeNotAuthorizedError(
      policy.country,
      policy.kind,
      'no legal opinion on record (disabled by default)'
    );
  }
  if (charge.compare(customerChargeFor(policy, base)) > 0) {
    throw new CustomerChargeNotAuthorizedError(
      policy.country,
      policy.kind,
      `exceeds the authorized ${policy.rateBps} bps`
    );
  }
}

/**
 * Tasa vigente (bps) para runtime. 0 = apagado (por defecto o por decisión).
 * Funciona con el pool/cliente de `fluvia_app` o `fluvia_worker`: la tabla no
 * es legible para ellos, solo la función SECURITY DEFINER.
 */
export async function readCustomerChargeRateBps(
  db: Pool | PoolClient,
  country: string,
  kind: CustomerChargeKind
): Promise<number> {
  const k = Kind.parse(kind);
  const res = await db.query<{ bps: number }>(
    `SELECT fluvia_customer_charge_rate_bps($1, $2) AS bps`,
    [country, k]
  );
  return res.rows[0]?.bps ?? 0;
}

export class CustomerChargePolicyAdmin {
  constructor(
    /** Pool ADMINISTRATIVO (plano de plataforma). */
    private readonly adminPool: Pool
  ) {}

  /**
   * Enciende un cargo en un país. Exige el dictamen (`legalOpinionRef`) y una
   * tasa > 0; el motor lo vuelve a exigir por CHECK.
   */
  async enable(input: EnableCustomerChargeInput): Promise<CustomerChargeDecisionResult> {
    const country = Country.parse(input.country);
    const kind = Kind.parse(input.kind);
    const rateBps = RateBps.parse(input.rateBps);
    const legalOpinionRef = LegalOpinionRef.parse(input.legalOpinionRef);
    return this.decide({
      country,
      kind,
      enabled: true,
      rateBps,
      legalOpinionRef,
      reason: Reason.parse(input.reason),
      actorId: Actor.parse(input.actorId),
      requestId: input.requestId,
    });
  }

  /** Apaga un cargo en un país (vuelve a tasa 0). */
  async disable(input: DisableCustomerChargeInput): Promise<CustomerChargeDecisionResult> {
    const country = Country.parse(input.country);
    const kind = Kind.parse(input.kind);
    const legalOpinionRef =
      input.legalOpinionRef === undefined || input.legalOpinionRef.trim() === ''
        ? null
        : LegalOpinionRef.parse(input.legalOpinionRef);
    return this.decide({
      country,
      kind,
      enabled: false,
      rateBps: 0,
      legalOpinionRef,
      reason: Reason.parse(input.reason),
      actorId: Actor.parse(input.actorId),
      requestId: input.requestId,
    });
  }

  /** Política vigente de cada tipo en un país (apagada si nunca se decidió). */
  async current(countryInput: string): Promise<CustomerChargePolicy[]> {
    const country = Country.parse(countryInput);
    const rows = await this.read(
      `SELECT DISTINCT ON (kind) ${CUSTOMER_CHARGE_COLUMNS}
         FROM customer_charge_policies
        WHERE country = $1
        ORDER BY kind, seq DESC`,
      [country]
    );
    const byKind = new Map(rows.map((r) => [r.kind, r]));
    return CUSTOMER_CHARGE_KINDS.map((kind) => {
      const row = byKind.get(kind);
      return row ? toPolicy(row) : defaultCustomerChargePolicy(country, kind);
    });
  }

  /** Historial de decisiones, de la más nueva a la más vieja. */
  async history(
    options: { country?: string; limit?: number } = {}
  ): Promise<CustomerChargeDecisionDto[]> {
    const limit = z
      .number()
      .int()
      .min(1)
      .max(500)
      .parse(options.limit ?? 50);
    const country = options.country === undefined ? null : Country.parse(options.country);
    const rows = await this.read(
      `SELECT ${CUSTOMER_CHARGE_COLUMNS} FROM customer_charge_policies
        WHERE ($1::text IS NULL OR country = $1)
        ORDER BY seq DESC
        LIMIT $2`,
      [country, limit]
    );
    return rows.map(toDecisionDto);
  }

  private async decide(d: {
    country: string;
    kind: CustomerChargeKind;
    enabled: boolean;
    rateBps: number;
    legalOpinionRef: string | null;
    reason: string;
    actorId: string;
    requestId?: string;
  }): Promise<CustomerChargeDecisionResult> {
    const details: Record<string, unknown> = {
      operation: d.enabled ? 'customer_charge.enable' : 'customer_charge.disable',
      country: d.country,
      kind: d.kind,
      rateBps: d.rateBps,
      legalOpinionRef: d.legalOpinionRef,
    };
    return withPlatformOperation(
      this.adminPool,
      {
        actorId: d.actorId,
        reason: d.reason,
        requestId: d.requestId,
        resourceType: 'customer_charge_policy',
        details,
      },
      async (client) => {
        // Serializa decisiones concurrentes sobre el mismo (país, tipo): así
        // `seq` respeta el orden de commit y "la última" es la vigente.
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtext('customer_charge_policy'), hashtext($1))`,
          [`${d.country}:${d.kind}`]
        );
        const cur = await client.query<DecisionRow>(
          `SELECT ${CUSTOMER_CHARGE_COLUMNS} FROM customer_charge_policies
            WHERE country = $1 AND kind = $2
            ORDER BY seq DESC LIMIT 1`,
          [d.country, d.kind]
        );
        const prev = cur.rows[0];
        const currentEnabled = prev?.enabled ?? false;
        const currentBps = prev?.rate_bps ?? 0;
        const currentRef = prev?.legal_opinion_ref ?? null;
        const same =
          currentEnabled === d.enabled &&
          currentBps === d.rateBps &&
          (!d.enabled || currentRef === d.legalOpinionRef);
        if (same) {
          details.changed = false;
          return {
            policy: prev ? toPolicy(prev) : defaultCustomerChargePolicy(d.country, d.kind),
            changed: false,
          };
        }
        const ins = await client.query<DecisionRow>(
          `INSERT INTO customer_charge_policies
             (country, kind, enabled, rate_bps, legal_opinion_ref, reason, decided_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING ${CUSTOMER_CHARGE_COLUMNS}`,
          [d.country, d.kind, d.enabled, d.rateBps, d.legalOpinionRef, d.reason, d.actorId]
        );
        const row = ins.rows[0]!;
        details.changed = true;
        details.decisionId = row.id;
        details.previous = prev
          ? {
              enabled: prev.enabled,
              rateBps: prev.rate_bps,
              legalOpinionRef: prev.legal_opinion_ref,
            }
          : null;
        return { policy: toPolicy(row), changed: true };
      }
    );
  }

  private async read(sql: string, params: unknown[]): Promise<DecisionRow[]> {
    const client = await this.adminPool.connect();
    try {
      return (await client.query<DecisionRow>(sql, params)).rows;
    } finally {
      client.release();
    }
  }
}
