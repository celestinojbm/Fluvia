import { withPlatformOperation } from '@fluvia/audit';
import type { Pool, PoolClient } from '@fluvia/db';
import { ExchangeRate, InvalidExchangeRateError, assertCurrencyCode } from '@fluvia/money';
import { z } from 'zod';
import { PaymentsCoreError } from './errors.js';

/**
 * Tasa BCV diaria: registro y resolución con fallback (issue #83, 1ª rebanada).
 *
 * Reglas (docs/product/ROADMAP-VE-CO.md, "Tasa BCV diaria"):
 * - La tasa sale de la tabla `fx_rates` (0076), nunca del payload de un cliente.
 * - Tasa reciente (edad ≤ `freshForMs`) ⇒ se usa con su fuente (`bcv`).
 * - Tasa vieja pero dentro de `maxAgeMs` ⇒ FALLBACK: se usa la última tasa
 *   válida con la fuente `bcv:fallback`, que queda fijada en el intent (0073),
 *   y se avisa por `onFallback`.
 * - Sin tasa, o más vieja que `maxAgeMs` ⇒ {@link FxRateUnavailableError}: se
 *   bloquean los cobros en esa moneda. Nunca se inventa ni se extrapola una tasa.
 * - El redondeo es el de `ExchangeRate.convert` (half-even, uno solo).
 */

/** Sufijo que marca en `fx_rate_source` que la tasa usada fue la de respaldo. */
export const FX_FALLBACK_SUFFIX = ':fallback';

const HOUR_MS = 60 * 60 * 1000;

export interface FxRatePolicy {
  /** Origen de la tasa en `fx_rates.source` (p. ej. `bcv`). */
  source: string;
  /** Hasta esta edad la tasa es la vigente (sin fallback). */
  freshForMs: number;
  /** Edad máxima de la tasa de respaldo; por encima se bloquea el cobro. */
  maxAgeMs: number;
}

/**
 * Política por defecto para USD→VES del BCV. Valores PROVISIONALES, a validar
 * con Operaciones y Legal (#82):
 * - 36 h: el BCV publica una vez por día hábil; el margen cubre el desfase
 *   entre la publicación y la ingesta.
 * - 96 h: un viernes publicado sigue sirviendo el fin de semana y un lunes
 *   feriado; más allá, el cobro en VES se bloquea.
 */
export const DEFAULT_BCV_POLICY: Readonly<FxRatePolicy> = Object.freeze({
  source: 'bcv',
  freshForMs: 36 * HOUR_MS,
  maxAgeMs: 96 * HOUR_MS,
});

/** Mismo formato que `fx_rates.source` (0076): sin ':' y ≤ 55 caracteres. */
const SourceSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_.-]{0,54}$/, 'source must be a lowercase origin name without ":"');

const PolicySchema = z
  .object({
    source: SourceSchema,
    freshForMs: z.number().int().positive(),
    maxAgeMs: z.number().int().positive(),
  })
  .refine((p) => p.freshForMs <= p.maxAgeMs, {
    message: 'freshForMs must not exceed maxAgeMs',
  });

export type FxRateFreshness = 'fresh' | 'fallback' | 'stale';

/**
 * Clasifica la edad de una tasa (pura, sin BD). Una vigencia apenas futura
 * (desfase de reloj, tolerado por 0076) cuenta como edad 0.
 */
export function classifyFxRateAge(
  asOf: Date,
  now: Date,
  policy: FxRatePolicy = DEFAULT_BCV_POLICY
): { freshness: FxRateFreshness; ageMs: number } {
  const p = PolicySchema.parse(policy);
  const ageMs = Math.max(0, now.getTime() - asOf.getTime());
  if (!Number.isFinite(ageMs)) {
    throw new RangeError('asOf and now must be valid dates');
  }
  if (ageMs <= p.freshForMs) return { freshness: 'fresh', ageMs };
  if (ageMs <= p.maxAgeMs) return { freshness: 'fallback', ageMs };
  return { freshness: 'stale', ageMs };
}

/**
 * No hay tasa usable: el cobro en `quote` debe bloquearse.
 * - `missing`: nunca se registró una tasa para el par y la fuente.
 * - `stale`: la última es más vieja que `maxAgeMs`.
 */
export class FxRateUnavailableError extends PaymentsCoreError {
  constructor(
    readonly reason: 'missing' | 'stale',
    readonly base: string,
    readonly quote: string,
    readonly source: string,
    readonly lastAsOf: Date | null
  ) {
    super(
      reason === 'missing'
        ? `No ${source} rate recorded for ${base}->${quote}`
        : `Last ${source} rate for ${base}->${quote} (as of ${lastAsOf!.toISOString()}) is too old`
    );
  }
}

/** Ya hay OTRA tasa registrada para la misma publicación: no se reescribe. */
export class FxRateConflictError extends PaymentsCoreError {
  constructor(
    readonly base: string,
    readonly quote: string,
    readonly source: string,
    readonly asOf: Date,
    readonly existingRate: string
  ) {
    super(
      `A different ${source} rate (${existingRate}) is already recorded for ${base}->${quote} as of ${asOf.toISOString()}`
    );
  }
}

export interface FxRateFallbackInfo {
  base: string;
  quote: string;
  source: string;
  asOf: Date;
  ageMs: number;
}

export interface ResolveFxRateInput {
  base: string;
  quote: string;
  /** Momento del cobro; por defecto, ahora. */
  now?: Date;
  policy?: FxRatePolicy;
  /**
   * Alerta: se invoca SIEMPRE que se resuelve con la tasa de respaldo. El caller
   * la conecta a su logger/métrica; un error del callback (throw o promesa
   * rechazada) no bloquea el cobro. No se espera a la promesa.
   */
  onFallback?: (info: FxRateFallbackInfo) => void | Promise<void>;
}

export interface ResolvedFxRate {
  /** Lista para `settlementRate` de PaymentIntentService.create (0073). */
  rate: ExchangeRate;
  fallback: boolean;
  ageMs: number;
}

interface FxRateRow {
  id: string;
  base: string;
  quote: string;
  rate: string;
  source: string;
  as_of: Date;
  recorded_at: Date;
  recorded_by: string;
}

const FX_RATE_COLUMNS = `id, base, quote, trim_scale(rate)::text AS rate, source, as_of, recorded_at, recorded_by`;

type Queryable = Pick<PoolClient, 'query'>;

/**
 * Resuelve la tasa a fijar en un cobro: la publicación más reciente cuya
 * vigencia ya empezó, clasificada según la política. Funciona con cualquier
 * cliente con SELECT sobre `fx_rates` (fluvia_app o admin), así
 * que puede correr DENTRO de la transacción que crea el intent.
 */
export async function resolveFxRate(
  db: Queryable,
  input: ResolveFxRateInput
): Promise<ResolvedFxRate> {
  const policy = PolicySchema.parse(input.policy ?? DEFAULT_BCV_POLICY);
  const now = input.now ?? new Date();
  if (Number.isNaN(now.getTime())) throw new RangeError('now must be a valid Date');
  // Valida monedas (y que sean distintas) antes de tocar la base.
  const base = input.base.trim().toUpperCase();
  const quote = input.quote.trim().toUpperCase();
  assertCurrencyCode(base);
  assertCurrencyCode(quote);
  if (base === quote) {
    throw new InvalidExchangeRateError(`base and quote must differ, both are ${base}`);
  }

  const res = await db.query<FxRateRow>(
    `SELECT ${FX_RATE_COLUMNS} FROM fx_rates
      WHERE base = $1 AND quote = $2 AND source = $3
        AND as_of <= $4::timestamptz + interval '5 minutes'
      ORDER BY as_of DESC
      LIMIT 1`,
    [base, quote, policy.source, now]
  );
  const row = res.rows[0];
  if (!row) {
    throw new FxRateUnavailableError('missing', base, quote, policy.source, null);
  }

  const { freshness, ageMs } = classifyFxRateAge(row.as_of, now, policy);
  if (freshness === 'stale') {
    throw new FxRateUnavailableError('stale', base, quote, policy.source, row.as_of);
  }
  const fallback = freshness === 'fallback';
  const rate = ExchangeRate.of({
    base: row.base,
    quote: row.quote,
    rate: row.rate,
    source: fallback ? `${row.source}${FX_FALLBACK_SUFFIX}` : row.source,
    asOf: row.as_of,
  });
  if (fallback && input.onFallback) {
    // La alerta no decide el cobro: la tasa de respaldo es válida por política.
    // Se tragan tanto el throw síncrono como el rechazo de un callback async
    // (asignable a `=> void` en TS): un rechazo sin manejar tumba el proceso.
    try {
      const pending: unknown = input.onFallback({
        base,
        quote,
        source: row.source,
        asOf: row.as_of,
        ageMs,
      });
      if (pending !== null && typeof pending === 'object' && 'then' in pending) {
        Promise.resolve(pending as PromiseLike<unknown>).catch(() => undefined);
      }
    } catch {
      // idem
    }
  }
  return { rate, fallback, ageMs };
}

export interface FxRateDto {
  id: string;
  base: string;
  quote: string;
  rate: string;
  source: string;
  asOf: string;
  recordedAt: string;
  recordedBy: string;
}

const toDto = (r: FxRateRow): FxRateDto => ({
  id: r.id,
  base: r.base,
  quote: r.quote,
  rate: r.rate,
  source: r.source,
  asOf: r.as_of.toISOString(),
  recordedAt: r.recorded_at.toISOString(),
  recordedBy: r.recorded_by,
});

export interface RecordFxRateInput {
  base: string;
  quote: string;
  /** Decimal exacto en unidad mayor ("36.5812"). Nunca number. */
  rate: string;
  source: string;
  asOf: Date;
  actorId: string;
  reason: string;
  requestId?: string;
}

export interface RecordFxRateResult {
  fxRate: FxRateDto;
  /** false si la MISMA tasa ya estaba registrada para esa publicación (no-op). */
  created: boolean;
}

const Actor = z.string().trim().toLowerCase().uuid('actorId must be the operator user id (uuid)');
const Reason = z
  .string()
  .trim()
  .min(1, 'reason is required')
  .max(1000, 'reason must be at most 1000 characters');

/**
 * PLANO DE PLATAFORMA: registrar una tasa publicada. Solo con el pool
 * administrativo (el único rol de runtime con acceso, fluvia_app, solo lee `fx_rates`), con razón
 * obligatoria y auditoría `platform.operation` en la misma transacción.
 * Jamás exponer a requests de usuarios finales.
 */
export class FxRateAdmin {
  constructor(private readonly adminPool: Pool) {}

  /**
   * Idempotente por publicación (base, quote, source, asOf): repetir la MISMA
   * tasa devuelve `created: false`; una tasa DISTINTA lanza
   * {@link FxRateConflictError} y no escribe nada.
   */
  async record(input: RecordFxRateInput): Promise<RecordFxRateResult> {
    const source = SourceSchema.parse(input.source);
    const rate = ExchangeRate.of({
      base: input.base.trim().toUpperCase(),
      quote: input.quote.trim().toUpperCase(),
      rate: input.rate,
      source,
      asOf: input.asOf,
    });
    const actorId = Actor.parse(input.actorId);
    const reason = Reason.parse(input.reason);
    const canonical = rate.toDecimalString();

    const details: Record<string, unknown> = {
      operation: 'fx_rate.record',
      base: rate.base,
      quote: rate.quote,
      rate: canonical,
      source,
      asOf: rate.asOf.toISOString(),
    };
    return withPlatformOperation(
      this.adminPool,
      { actorId, reason, requestId: input.requestId, resourceType: 'fx_rate', details },
      async (client) => {
        const inserted = await client.query<FxRateRow>(
          `INSERT INTO fx_rates (base, quote, rate, source, as_of, recorded_by)
           VALUES ($1, $2, $3::numeric, $4, $5, $6)
           ON CONFLICT ON CONSTRAINT fx_rates_one_per_publication DO NOTHING
           RETURNING ${FX_RATE_COLUMNS}`,
          [rate.base, rate.quote, canonical, source, rate.asOf, actorId]
        );
        let row = inserted.rows[0];
        const created = row !== undefined;
        if (!row) {
          const existing = await client.query<FxRateRow>(
            `SELECT ${FX_RATE_COLUMNS} FROM fx_rates
              WHERE base = $1 AND quote = $2 AND source = $3 AND as_of = $4`,
            [rate.base, rate.quote, source, rate.asOf]
          );
          row = existing.rows[0]!;
          if (row.rate !== canonical) {
            throw new FxRateConflictError(rate.base, rate.quote, source, rate.asOf, row.rate);
          }
        }
        details.fxRateId = row.id;
        details.created = created;
        return { fxRate: toDto(row), created };
      }
    );
  }

  /** Historial reciente de un par y fuente, del más nuevo al más viejo. */
  async history(input: {
    base: string;
    quote: string;
    source?: string;
    limit?: number;
  }): Promise<FxRateDto[]> {
    const source = SourceSchema.parse(input.source ?? DEFAULT_BCV_POLICY.source);
    const n = z
      .number()
      .int()
      .min(1)
      .max(500)
      .parse(input.limit ?? 50);
    const res = await this.adminPool.query<FxRateRow>(
      `SELECT ${FX_RATE_COLUMNS} FROM fx_rates
        WHERE base = $1 AND quote = $2 AND source = $3
        ORDER BY as_of DESC, id DESC LIMIT $4`,
      [input.base.trim().toUpperCase(), input.quote.trim().toUpperCase(), source, n]
    );
    return res.rows.map(toDto);
  }
}
