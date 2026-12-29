import { withTenantTransaction, type Pool } from '@fluvia/db';
import { ExchangeRate, Money } from '@fluvia/money';
import { PaymentsCoreError } from './errors.js';
import type { IntentStatus } from './fsm.js';
import { InstallmentPlanNotFoundError } from './installment-plans.js';
import type { PaymentIntentDto, PaymentIntentService, TxClient } from './service.js';

/**
 * Cobros de una cuota (issue #94, migración 0083).
 *
 * - `chargeIn` crea el payment intent por la parte que se paga, en la moneda del
 *   CONTRATO, y lo ata a la cuota en la misma transacción. Si la cuota se paga
 *   en otra moneda exige la tasa: el intent la fija con su fecha y su fuente.
 * - El motor reserva el cupo bajo lock antes de cobrar (FV461): los cobros vivos
 *   de una cuota nunca superan su monto, tampoco con intentos simultáneos.
 * - Lo pagado se deriva SIEMPRE del intent; no hay un saldo propio que pueda
 *   quedar desfasado por un webhook repetido, tardío o un reinicio.
 *
 * Solo plano interno. Sin mora ni estados de vencimiento (BNPL-01, #95).
 */

export const INSTALLMENT_OVERCHARGE_SQLSTATE = 'FV461';

export class InstallmentNotFoundError extends PaymentsCoreError {
  constructor() {
    super('Installment not found');
  }
}

/** El cobro pedido no cabe en lo que falta por cobrar de la cuota. */
export class InstallmentOverchargeError extends PaymentsCoreError {
  constructor(readonly installmentId: string) {
    super('The amount exceeds what is left to charge on this installment');
  }
}

/** Falta la tasa, sobra, o no es la del par contrato → pago de la cuota. */
export class InstallmentRateMismatchError extends PaymentsCoreError {
  constructor(detail: string) {
    super(`Invalid exchange rate for this installment: ${detail}`);
  }
}

export interface ChargeInstallmentInput {
  installmentId: string;
  /** Parte a cobrar en la moneda del contrato. Ausente = todo lo que falta. */
  contractAmount?: Money;
  /** Tasa contrato → pago. Obligatoria si las monedas difieren; prohibida si no. */
  rate?: ExchangeRate;
}

export interface InstallmentChargeDto {
  paymentIntentId: string;
  status: IntentStatus;
  /** Cobrado menos devuelto, en la moneda del contrato. */
  contractNet: string;
  /** Lo mismo en la moneda de pago, a la tasa fijada en ESTE cobro. */
  paymentNet: string;
  /** `null` si la cuota se paga en la moneda del contrato. */
  rate: { value: string; source: string; asOf: string } | null;
}

export interface InstallmentStatementDto {
  installmentId: string;
  sequence: number;
  dueDate: string;
  contractCurrency: string;
  paymentCurrency: string;
  contractAmount: string;
  /** Cobrado y no devuelto. */
  paid: string;
  /** Reservado por cobros aún sin desenlace. */
  inFlight: string;
  /** contractAmount − paid − inFlight: lo que se puede cobrar ahora. */
  chargeable: string;
  settled: boolean;
  charges: InstallmentChargeDto[];
}

interface CuotaRow {
  id: string;
  sequence: number;
  due_date: string;
  contract_amount: string;
  contract_currency: string;
  payment_currency: string;
  merchant_id: string;
}

interface ChargeRow {
  installment_id: string;
  intent_id: string;
  status: IntentStatus;
  amount: string;
  amount_captured: string;
  amount_refunded: string;
  fx_rate: string | null;
  fx_rate_source: string | null;
  fx_rate_as_of: Date | null;
}

const CUOTA_COLUMNS = `i.id, i.sequence, i.due_date::text, i.contract_amount::text,
  i.contract_currency, i.payment_currency, p.merchant_id`;

const DEAD: ReadonlySet<IntentStatus> = new Set<IntentStatus>(['failed', 'canceled']);

function toStatement(cuota: CuotaRow, rows: ChargeRow[]): InstallmentStatementDto {
  let paid = 0n;
  let inFlight = 0n;
  const charges = rows.map((r): InstallmentChargeDto => {
    const captured = BigInt(r.amount_captured);
    const refunded = BigInt(r.amount_refunded);
    const net = captured - refunded;
    paid += net;
    if (!DEAD.has(r.status)) inFlight += BigInt(r.amount) - captured;

    const rate =
      r.fx_rate === null
        ? null
        : ExchangeRate.of({
            base: cuota.contract_currency,
            quote: cuota.payment_currency,
            rate: r.fx_rate,
            source: r.fx_rate_source!,
            asOf: r.fx_rate_as_of!,
          });
    // Se convierte cobrado y devuelto por separado y se resta: una devolución
    // total deja exactamente cero, sin residuo de redondeo.
    const toPayment = (minor: bigint) =>
      rate ? rate.convert(Money.of(minor, cuota.contract_currency)).amount : minor;
    return {
      paymentIntentId: r.intent_id,
      status: r.status,
      contractNet: net.toString(),
      paymentNet: (toPayment(captured) - toPayment(refunded)).toString(),
      rate: rate && {
        value: rate.toDecimalString(),
        source: rate.source,
        asOf: rate.asOf.toISOString(),
      },
    };
  });
  const total = BigInt(cuota.contract_amount);
  return {
    installmentId: cuota.id,
    sequence: cuota.sequence,
    dueDate: cuota.due_date,
    contractCurrency: cuota.contract_currency,
    paymentCurrency: cuota.payment_currency,
    contractAmount: cuota.contract_amount,
    paid: paid.toString(),
    inFlight: inFlight.toString(),
    chargeable: (total - paid - inFlight).toString(),
    settled: paid === total,
    charges,
  };
}

export class InstallmentChargeService {
  constructor(
    /** Pool con rol fluvia_app (RLS forzado). */
    private readonly appPool: Pool,
    private readonly intents: PaymentIntentService
  ) {}

  async charge(tenantId: string, input: ChargeInstallmentInput): Promise<PaymentIntentDto> {
    return withTenantTransaction(this.appPool, tenantId, (c) => this.chargeIn(c, tenantId, input));
  }

  /** Client-bound: compone con la capa de idempotencia (F2-09). */
  async chargeIn(
    c: TxClient,
    tenantId: string,
    input: ChargeInstallmentInput
  ): Promise<PaymentIntentDto> {
    const res = await c.query<CuotaRow>(
      `SELECT ${CUOTA_COLUMNS}
       FROM installments i JOIN installment_plans p ON p.id = i.plan_id
       WHERE i.id = $1`,
      [input.installmentId]
    );
    const cuota = res.rows[0];
    if (!cuota) throw new InstallmentNotFoundError();
    this.assertRate(cuota, input.rate);

    let amount = input.contractAmount;
    if (!amount) {
      const [statement] = await this.statementsFor(c, [cuota]);
      const left = BigInt(statement!.chargeable);
      if (left <= 0n) throw new InstallmentOverchargeError(cuota.id);
      amount = Money.of(left, cuota.contract_currency);
    }

    const intent = await this.intents.createIn(c, {
      tenantId,
      merchantId: cuota.merchant_id,
      amount,
      settlementRate: input.rate,
      metadata: { installment_id: cuota.id },
    });
    try {
      await c.query(
        `INSERT INTO installment_charges (tenant_id, installment_id, payment_intent_id)
         VALUES ($1, $2, $3)`,
        [tenantId, cuota.id, intent.id]
      );
    } catch (err) {
      // La transacción entera aborta: el intent sin cupo tampoco queda creado.
      if ((err as { code?: string }).code === INSTALLMENT_OVERCHARGE_SQLSTATE) {
        throw new InstallmentOverchargeError(cuota.id);
      }
      throw err;
    }
    return intent;
  }

  /** Estado de cuenta del plan, cuota por cuota. */
  async statement(tenantId: string, planId: string): Promise<InstallmentStatementDto[]> {
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const res = await c.query<CuotaRow>(
        `SELECT ${CUOTA_COLUMNS}
         FROM installments i JOIN installment_plans p ON p.id = i.plan_id
         WHERE i.plan_id = $1 ORDER BY i.sequence`,
        [planId]
      );
      if (res.rows.length === 0) throw new InstallmentPlanNotFoundError();
      return this.statementsFor(c, res.rows);
    });
  }

  private async statementsFor(c: TxClient, cuotas: CuotaRow[]): Promise<InstallmentStatementDto[]> {
    const res = await c.query<ChargeRow>(
      `SELECT ic.installment_id, pi.id AS intent_id, pi.status, pi.amount::text,
         pi.amount_captured::text, pi.amount_refunded::text,
         trim_scale(pi.fx_rate)::text AS fx_rate, pi.fx_rate_source, pi.fx_rate_as_of
       FROM installment_charges ic JOIN payment_intents pi ON pi.id = ic.payment_intent_id
       WHERE ic.installment_id = ANY($1::uuid[])
       ORDER BY ic.created_at, ic.id`,
      [cuotas.map((q) => q.id)]
    );
    return cuotas.map((q) =>
      toStatement(
        q,
        res.rows.filter((r) => r.installment_id === q.id)
      )
    );
  }

  private assertRate(cuota: CuotaRow, rate: ExchangeRate | undefined): void {
    const { contract_currency: base, payment_currency: quote } = cuota;
    if (base === quote) {
      if (rate) throw new InstallmentRateMismatchError(`the installment is paid in ${base}`);
      return;
    }
    if (!rate) throw new InstallmentRateMismatchError(`a ${base}/${quote} rate is required`);
    if (rate.base !== base || rate.quote !== quote) {
      throw new InstallmentRateMismatchError(
        `expected ${base}/${quote}, received ${rate.base}/${rate.quote}`
      );
    }
  }
}
