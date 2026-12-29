import { withTenantTransaction, type Pool } from '@fluvia/db';

/** Minimo comun de un client transaccional (PoolClient de pg o compatible). */
export interface TxClient {
  query: Pool['query'];
}
import { buildEnvelope } from '@fluvia/events';
import { CurrencyMismatchError, type ExchangeRate, type Money } from '@fluvia/money';
import { INTENT_TRANSITIONS, canTransition, type IntentStatus } from './fsm.js';
import {
  InvalidStateTransitionError,
  PaymentIntentNotFoundError,
  SaleReleaseUnverifiedError,
  SettlementAmountOutOfRangeError,
} from './errors.js';

/** Máximo de `settlement_amount BIGINT` (0073). */
const MAX_BIGINT = 9_223_372_036_854_775_807n;

/**
 * Servicio de transiciones de payment intents (F3-01).
 *
 * SOLO plano interno: los endpoints públicos llegan con F3-02 (siguen
 * congelados). Doble validación deliberada: el mapa TS da feedback rápido y
 * tipado; el trigger de 0017 re-valida al COMMIT — un caller que salte este
 * servicio (o un bug aquí) muere igualmente en el motor.
 *
 * Todo cambio de estado emite su evento al outbox EN la misma transacción
 * (topic `payment_intent.<estado>`, catálogo de webhook-delivery.md §3).
 */

export interface CreateIntentInput {
  tenantId: string;
  merchantId: string;
  amount: Money;
  description?: string;
  captureMethod?: 'automatic' | 'manual';
  metadata?: Record<string, string>;
  /** Link que originó el intent (vínculo persistente venta → intents, 0046). */
  paymentLinkId?: string;
  /**
   * Liquidación en OTRA moneda (issue #84): la tasa `amount.currency → quote`
   * con su fuente y vigencia. El servicio calcula el monto de liquidación (un
   * solo redondeo half-even) y lo guarda junto a la tasa en el mismo INSERT;
   * el motor (0073) impide re-tasar el intent después. La tasa la provee el
   * servidor (ingesta BCV, #83), jamás el payload de un cliente.
   */
  settlementRate?: ExchangeRate;
}

/** Liquidación en otra moneda fijada al crear el intent (0073). */
export interface PaymentIntentSettlementDto {
  /** Unidades menores en `currency`. */
  amount: string;
  currency: string;
  /** Tasa decimal exacta (1 moneda del intent = fxRate `currency`). */
  fxRate: string;
  fxRateSource: string;
  fxRateAsOf: string;
}

export interface PaymentIntentDto {
  id: string;
  tenantId: string;
  merchantId: string;
  amount: string;
  currency: string;
  status: IntentStatus;
  captureMethod: string;
  amountCaptured: string;
  amountRefunded: string;
  version: string;
  failureCode: string | null;
  /** `null` si el intent se liquida en su propia moneda. */
  settlement: PaymentIntentSettlementDto | null;
  /** Link de origen; null = intent directo o anterior al vínculo (0046). */
  paymentLinkId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** F6.5D: rango `[createdFrom, createdTo)` de un export; el tope lo pone el caller. */
export interface ExportRange {
  createdFrom?: string;
  createdTo?: string;
  limit: number;
}

export interface TransitionOptions {
  /** Obligatorio al pasar a `failed` (código del catálogo, jamás texto libre). */
  failureCode?: string;
}

interface IntentRow {
  id: string;
  tenant_id: string;
  merchant_id: string;
  amount: string;
  currency: string;
  status: IntentStatus;
  capture_method: string;
  amount_captured: string;
  amount_refunded: string;
  version: string;
  failure_code: string | null;
  settlement_currency: string | null;
  settlement_amount: string | null;
  fx_rate: string | null;
  fx_rate_source: string | null;
  fx_rate_as_of: Date | null;
  payment_link_id: string | null;
  created_at: Date;
  updated_at: Date;
}

const INTENT_COLUMNS = `id, tenant_id, merchant_id, amount::text, currency, status,
  capture_method, amount_captured::text, amount_refunded::text, version::text,
  failure_code, payment_link_id, settlement_currency, settlement_amount::text,
  trim_scale(fx_rate)::text AS fx_rate, fx_rate_source, fx_rate_as_of,
  created_at, updated_at`;

function toSettlementDto(r: IntentRow): PaymentIntentSettlementDto | null {
  if (r.settlement_currency === null) return null;
  return {
    amount: r.settlement_amount!,
    currency: r.settlement_currency,
    fxRate: r.fx_rate!,
    fxRateSource: r.fx_rate_source!,
    fxRateAsOf: r.fx_rate_as_of!.toISOString(),
  };
}

function toDto(r: IntentRow): PaymentIntentDto {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    merchantId: r.merchant_id,
    amount: r.amount,
    currency: r.currency,
    status: r.status,
    captureMethod: r.capture_method,
    amountCaptured: r.amount_captured,
    amountRefunded: r.amount_refunded,
    version: r.version,
    failureCode: r.failure_code,
    settlement: toSettlementDto(r),
    paymentLinkId: r.payment_link_id,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

/** Estados en los que el intent aún no cobra ni retiene nada en el proveedor. */
const PRE_CHARGE: ReadonlySet<IntentStatus> = new Set<IntentStatus>([
  'created',
  'requires_payment_method',
  'requires_confirmation',
]);

export class PaymentIntentService {
  constructor(
    /** Pool con rol fluvia_app (RLS forzado). */
    private readonly appPool: Pool
  ) {}

  async create(input: CreateIntentInput): Promise<PaymentIntentDto> {
    return withTenantTransaction(this.appPool, input.tenantId, (c) => this.createIn(c, input));
  }

  /**
   * Variante para componer con otras capas (idempotencia F2-09): corre DENTRO
   * de una transaccion ajena ya scoped al tenant (SET LOCAL app.tenant_id).
   */
  async createIn(c: TxClient, input: CreateIntentInput): Promise<PaymentIntentDto> {
    {
      const rate = input.settlementRate;
      if (rate && rate.base !== input.amount.currency) {
        throw new CurrencyMismatchError(rate.base, input.amount.currency);
      }
      const settlement = rate ? rate.convert(input.amount) : null;
      if (settlement && (settlement.amount <= 0n || settlement.amount > MAX_BIGINT)) {
        throw new SettlementAmountOutOfRangeError(settlement.amount, settlement.currency);
      }
      const res = await c.query<IntentRow>(
        `INSERT INTO payment_intents
           (tenant_id, merchant_id, amount, currency, description, capture_method, metadata,
            payment_link_id, status,
            settlement_currency, settlement_amount, fx_rate, fx_rate_source, fx_rate_as_of)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'created', $9, $10, $11, $12, $13)
         RETURNING ${INTENT_COLUMNS}`,
        [
          input.tenantId,
          input.merchantId,
          input.amount.amount.toString(),
          input.amount.currency,
          input.description ?? null,
          input.captureMethod ?? 'automatic',
          JSON.stringify(input.metadata ?? {}),
          input.paymentLinkId ?? null,
          settlement?.currency ?? null,
          settlement?.amount.toString() ?? null,
          rate?.toDecimalString() ?? null,
          rate?.source ?? null,
          rate?.asOf ?? null,
        ]
      );
      const dto = toDto(res.rows[0]!);
      await this.emit(c, dto, 'created');
      return dto;
    }
  }

  async get(tenantId: string, intentId: string): Promise<PaymentIntentDto> {
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const res = await c.query<IntentRow>(
        `SELECT ${INTENT_COLUMNS} FROM payment_intents WHERE id = $1`,
        [intentId]
      );
      if (!res.rows[0]) throw new PaymentIntentNotFoundError();
      return toDto(res.rows[0]);
    });
  }

  /**
   * Transición de estado bajo lock de fila. RLS hace indistinguibles el
   * intent ajeno y el inexistente (not found).
   */
  async transition(
    tenantId: string,
    intentId: string,
    to: IntentStatus,
    opts: TransitionOptions = {}
  ): Promise<PaymentIntentDto> {
    return withTenantTransaction(this.appPool, tenantId, (c) =>
      this.transitionIn(c, intentId, to, opts)
    );
  }

  /** Variante client-bound (misma regla que createIn). */
  async transitionIn(
    c: TxClient,
    intentId: string,
    to: IntentStatus,
    opts: TransitionOptions = {}
  ): Promise<PaymentIntentDto> {
    {
      const cur = await c.query<IntentRow>(
        `SELECT ${INTENT_COLUMNS} FROM payment_intents WHERE id = $1 FOR UPDATE`,
        [intentId]
      );
      const row = cur.rows[0];
      if (!row) throw new PaymentIntentNotFoundError();
      if (!canTransition(INTENT_TRANSITIONS, row.status, to)) {
        throw new InvalidStateTransitionError(row.status, to);
      }
      // Venta de cobro único (0046/0047): cancelar LOCALMENTE un intent que ya
      // retiene la venta (p. ej. `authorized`: fondos retenidos en el
      // proveedor) la liberaría sin anulación verificada. Error de dominio
      // limpio; el trigger del motor es la garantía para cualquier otro camino.
      if (to === 'canceled' && !PRE_CHARGE.has(row.status)) {
        const sc = await c.query<{ single_charge_link_id: string | null }>(
          `SELECT single_charge_link_id FROM payment_intents WHERE id = $1`,
          [intentId]
        );
        if (sc.rows[0]?.single_charge_link_id) throw new SaleReleaseUnverifiedError();
      }

      const res = await c.query<IntentRow>(
        `UPDATE payment_intents
         SET status = $2,
             version = version + 1,
             updated_at = now(),
             canceled_at  = CASE WHEN $2 = 'canceled'  THEN now() ELSE canceled_at END,
             succeeded_at = CASE WHEN $2 = 'succeeded' THEN now() ELSE succeeded_at END,
             failure_code = CASE WHEN $2 = 'failed' THEN $3 ELSE failure_code END
         WHERE id = $1
         RETURNING ${INTENT_COLUMNS}`,
        [intentId, to, opts.failureCode ?? null]
      );
      const dto = toDto(res.rows[0]!);
      await this.emit(c, dto, to);
      return dto;
    }
  }

  /**
   * F6.5D: filas para el export CSV. Client-bound, para que la lectura y su
   * auditoría compartan transacción. Sin el tope de 100 de `list`: el caller
   * decide el límite y detecta el exceso.
   */
  async listForExportIn(c: TxClient, range: ExportRange): Promise<PaymentIntentDto[]> {
    const res = await c.query<IntentRow>(
      `SELECT ${INTENT_COLUMNS} FROM payment_intents
       WHERE ($1::timestamptz IS NULL OR created_at >= $1)
         AND ($2::timestamptz IS NULL OR created_at < $2)
       ORDER BY created_at DESC, id LIMIT $3`,
      [range.createdFrom ?? null, range.createdTo ?? null, range.limit]
    );
    return res.rows.map(toDto);
  }

  /** Listado por tenant, mas reciente primero (paginacion simple por limit). */
  async list(tenantId: string, limit = 20): Promise<PaymentIntentDto[]> {
    const capped = Math.min(Math.max(Math.floor(limit), 1), 100);
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const res = await c.query<IntentRow>(
        `SELECT ${INTENT_COLUMNS} FROM payment_intents ORDER BY created_at DESC, id LIMIT $1`,
        [capped]
      );
      return res.rows.map(toDto);
    });
  }

  private async emit(c: TxClient, intent: PaymentIntentDto, status: string): Promise<void> {
    const envelope = buildEnvelope({
      producer: 'fluvia.payments',
      resource: { type: 'payment_intent', id: intent.id },
      data: {
        payment_intent_id: intent.id,
        status,
        amount: intent.amount,
        currency: intent.currency,
        merchant_id: intent.merchantId,
      },
    });
    await c.query(`INSERT INTO outbox_events (tenant_id, topic, payload) VALUES ($1, $2, $3)`, [
      intent.tenantId,
      `payment_intent.${status}`,
      JSON.stringify(envelope),
    ]);
  }
}
