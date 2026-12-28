import { withTenantTransaction, type Pool } from '@fluvia/db';
import { Money, assertCurrencyCode } from '@fluvia/money';
import { PaymentsCoreError } from './errors.js';
import type { TxClient } from './service.js';

/**
 * Planes de cuotas con la moneda del CONTRATO separada de la moneda de PAGO
 * (issue #93, migración 0081).
 *
 * - `contractAmount` (un `Money`) fija la moneda y el monto en que se pacta la
 *   deuda. `paymentCurrency` es la moneda en que el cliente paga las cuotas.
 *   Son dos datos: «USD pagadero en Bs» y «cuota en Bs» son contratos
 *   distintos. `paymentCurrency` es obligatorio a propósito: no hay default
 *   que la iguale a la del contrato por descuido.
 * - Las cuotas reparten el monto del contrato por mayor residuo
 *   (`Money.allocate`): su suma es SIEMPRE el monto del contrato.
 * - El motor re-valida todo al COMMIT (0081): un caller que salte este
 *   servicio no puede dejar una cuota en otra moneda que su plan, ni un
 *   calendario que no sume.
 *
 * Solo plano interno. No registra pagos ni convierte montos: la tasa con su
 * fecha y fuente por cuota es el issue #94. Sin FSM, mora ni interés (BNPL-01,
 * #95). No emite eventos al outbox ni toca el ledger.
 */

/** Cota técnica del número de cuotas. Espejo del CHECK de `installment_plans` (0081). */
export const MAX_INSTALLMENT_COUNT = 60;
/** Cota técnica de la separación entre vencimientos, en días. */
export const MAX_INSTALLMENT_INTERVAL_DAYS = 366;

const DAY_MS = 24 * 60 * 60 * 1000;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export class InstallmentPlanNotFoundError extends PaymentsCoreError {
  constructor() {
    super('Installment plan not found');
  }
}

/** El plan referencia un comercio inexistente o de otro tenant. */
export class InstallmentPlanInvalidMerchantError extends PaymentsCoreError {
  constructor() {
    super('The referenced merchant does not exist');
  }
}

/** El plan referencia un cliente inexistente, dado de baja o de otro tenant. */
export class InstallmentPlanInvalidCustomerError extends PaymentsCoreError {
  constructor() {
    super('The referenced customer does not exist');
  }
}

/** Los términos pedidos no forman un plan válido (número de cuotas, fechas, monto). */
export class InstallmentPlanInvalidTermsError extends PaymentsCoreError {
  constructor(detail: string) {
    super(`Invalid installment plan terms: ${detail}`);
  }
}

export interface InstallmentScheduleInput {
  /** Monto total, en la moneda del CONTRATO. */
  contractAmount: Money;
  installmentCount: number;
  /** Vencimiento de la primera cuota, fecha de calendario `YYYY-MM-DD`. */
  firstDueDate: string;
  /** Días entre un vencimiento y el siguiente. */
  intervalDays: number;
}

export interface ScheduledInstallment {
  sequence: number;
  /** Fecha de calendario `YYYY-MM-DD`. */
  dueDate: string;
  /** Monto de la cuota, en la moneda del contrato. */
  contractAmount: Money;
}

/** `YYYY-MM-DD` → milisegundos UTC de esa fecha, o `null` si no existe en el calendario. */
function parseCalendarDate(text: string): number | null {
  const match = ISO_DATE_RE.exec(text);
  if (!match) return null;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  // Date.UTC "arregla" fechas imposibles (2027-02-30 → 2 de marzo): si al
  // volver a texto no es la misma, la fecha no existe.
  return new Date(ms).toISOString().slice(0, 10) === text ? ms : null;
}

/**
 * Calendario de un plan (pura, sin BD): N cuotas cada `intervalDays` días
 * desde `firstDueDate`, con el monto del contrato repartido por mayor residuo
 * (las primeras cuotas reciben la unidad menor sobrante, de forma determinista).
 */
export function buildInstallmentSchedule(input: InstallmentScheduleInput): ScheduledInstallment[] {
  const { contractAmount, installmentCount, firstDueDate, intervalDays } = input;

  if (
    !Number.isSafeInteger(installmentCount) ||
    installmentCount < 1 ||
    installmentCount > MAX_INSTALLMENT_COUNT
  ) {
    throw new InstallmentPlanInvalidTermsError(
      `installmentCount must be an integer between 1 and ${MAX_INSTALLMENT_COUNT}`
    );
  }
  if (
    !Number.isSafeInteger(intervalDays) ||
    intervalDays < 1 ||
    intervalDays > MAX_INSTALLMENT_INTERVAL_DAYS
  ) {
    throw new InstallmentPlanInvalidTermsError(
      `intervalDays must be an integer between 1 and ${MAX_INSTALLMENT_INTERVAL_DAYS}`
    );
  }
  if (!contractAmount.isPositive()) {
    throw new InstallmentPlanInvalidTermsError('contractAmount must be strictly positive');
  }
  const firstMs = typeof firstDueDate === 'string' ? parseCalendarDate(firstDueDate) : null;
  if (firstMs === null) {
    throw new InstallmentPlanInvalidTermsError(
      'firstDueDate must be an existing calendar date in YYYY-MM-DD format'
    );
  }

  const shares = contractAmount.allocate(new Array<number>(installmentCount).fill(1));
  if (shares.some((share) => !share.isPositive())) {
    throw new InstallmentPlanInvalidTermsError(
      `contractAmount ${contractAmount.toString()} is too small to split into ${installmentCount} installments`
    );
  }

  return shares.map((share, index) => {
    const dueDate = new Date(firstMs + index * intervalDays * DAY_MS).toISOString().slice(0, 10);
    if (!ISO_DATE_RE.test(dueDate)) {
      throw new InstallmentPlanInvalidTermsError('the schedule runs past the year 9999');
    }
    return { sequence: index + 1, dueDate, contractAmount: share };
  });
}

export interface CreateInstallmentPlanInput {
  merchantId: string;
  customerId: string;
  /** Monto total y moneda del CONTRATO. */
  contractAmount: Money;
  /** Moneda en la que el cliente paga las cuotas. Puede ser la del contrato u otra. */
  paymentCurrency: string;
  installmentCount: number;
  /** Vencimiento de la primera cuota, `YYYY-MM-DD`. */
  firstDueDate: string;
  /** Días entre vencimientos. */
  intervalDays: number;
}

export interface InstallmentDto {
  id: string;
  sequence: number;
  /** Fecha de calendario `YYYY-MM-DD`. */
  dueDate: string;
  /** Monto de la cuota en unidades menores de `contractCurrency`. */
  contractAmount: string;
  contractCurrency: string;
  paymentCurrency: string;
}

export interface InstallmentPlanDto {
  id: string;
  merchantId: string;
  customerId: string;
  /** Monto total en unidades menores de `contractCurrency`. */
  contractAmount: string;
  contractCurrency: string;
  paymentCurrency: string;
  installmentCount: number;
  createdAt: string;
  /** Ordenadas por `sequence`. */
  installments: InstallmentDto[];
}

interface PlanRow {
  id: string;
  merchant_id: string;
  customer_id: string;
  contract_amount: string;
  contract_currency: string;
  payment_currency: string;
  installment_count: number;
  created_at: Date;
}

interface InstallmentRow {
  id: string;
  plan_id: string;
  sequence: number;
  due_date: string;
  contract_amount: string;
  contract_currency: string;
  payment_currency: string;
}

const INSTALLMENT_PLAN_COLUMNS = `id, merchant_id, customer_id, contract_amount::text,
  contract_currency, payment_currency, installment_count, created_at`;

// due_date::text y no la columna cruda: el driver convertiría DATE a un Date en
// la zona horaria del proceso, y una fecha de calendario no tiene zona.
const INSTALLMENT_COLUMNS = `id, plan_id, sequence, due_date::text, contract_amount::text,
  contract_currency, payment_currency`;

function installmentToDto(r: InstallmentRow): InstallmentDto {
  return {
    id: r.id,
    sequence: r.sequence,
    dueDate: r.due_date,
    contractAmount: r.contract_amount,
    contractCurrency: r.contract_currency,
    paymentCurrency: r.payment_currency,
  };
}

function planToDto(r: PlanRow, installments: InstallmentRow[]): InstallmentPlanDto {
  return {
    id: r.id,
    merchantId: r.merchant_id,
    customerId: r.customer_id,
    contractAmount: r.contract_amount,
    contractCurrency: r.contract_currency,
    paymentCurrency: r.payment_currency,
    installmentCount: r.installment_count,
    createdAt: r.created_at.toISOString(),
    installments: installments
      .filter((i) => i.plan_id === r.id)
      .sort((a, b) => a.sequence - b.sequence)
      .map(installmentToDto),
  };
}

export class InstallmentPlanService {
  constructor(
    /** Pool con rol fluvia_app (RLS forzado). */
    private readonly appPool: Pool
  ) {}

  async create(tenantId: string, input: CreateInstallmentPlanInput): Promise<InstallmentPlanDto> {
    return withTenantTransaction(this.appPool, tenantId, (c) => this.createIn(c, tenantId, input));
  }

  /**
   * Client-bound: corre DENTRO de una transacción ajena ya scoped al tenant
   * (compone con la capa de idempotencia). El calendario se valida otra vez en
   * el motor al COMMIT de esa transacción.
   */
  async createIn(
    c: TxClient,
    tenantId: string,
    input: CreateInstallmentPlanInput
  ): Promise<InstallmentPlanDto> {
    // Las dos monedas se validan por separado: la del contrato ya la validó
    // Money; la de pago, aquí. Ninguna se deriva de la otra.
    assertCurrencyCode(input.paymentCurrency);
    const schedule = buildInstallmentSchedule(input);

    // Comercio y cliente validados bajo RLS (ajeno/inexistente ⇒ invisible)
    // para dar un error limpio en vez de una violación de FK cruda.
    const merchant = await c.query(`SELECT 1 FROM merchants WHERE id = $1 AND deleted_at IS NULL`, [
      input.merchantId,
    ]);
    if ((merchant.rowCount ?? 0) === 0) throw new InstallmentPlanInvalidMerchantError();
    const customer = await c.query(`SELECT 1 FROM customers WHERE id = $1 AND deleted_at IS NULL`, [
      input.customerId,
    ]);
    if ((customer.rowCount ?? 0) === 0) throw new InstallmentPlanInvalidCustomerError();

    const plan = await c.query<PlanRow>(
      `INSERT INTO installment_plans
         (tenant_id, merchant_id, customer_id, contract_currency, contract_amount,
          payment_currency, installment_count)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING ${INSTALLMENT_PLAN_COLUMNS}`,
      [
        tenantId,
        input.merchantId,
        input.customerId,
        input.contractAmount.currency,
        input.contractAmount.amount.toString(),
        input.paymentCurrency,
        schedule.length,
      ]
    );
    const planRow = plan.rows[0]!;

    // Una sola sentencia parametrizada para las N cuotas (los arreglos viajan
    // como $N; nada se interpola).
    const installments = await c.query<InstallmentRow>(
      `INSERT INTO installments
         (tenant_id, plan_id, sequence, due_date, contract_currency, contract_amount,
          payment_currency)
       SELECT $1, $2, s.sequence, s.due_date, $3, s.contract_amount, $4
       FROM unnest($5::smallint[], $6::date[], $7::bigint[])
         AS s(sequence, due_date, contract_amount)
       RETURNING ${INSTALLMENT_COLUMNS}`,
      [
        tenantId,
        planRow.id,
        input.contractAmount.currency,
        input.paymentCurrency,
        schedule.map((s) => s.sequence),
        schedule.map((s) => s.dueDate),
        schedule.map((s) => s.contractAmount.amount.toString()),
      ]
    );
    return planToDto(planRow, installments.rows);
  }

  /** RLS hace indistinguibles el plan ajeno y el inexistente (not found). */
  async get(tenantId: string, planId: string): Promise<InstallmentPlanDto> {
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const plan = await c.query<PlanRow>(
        `SELECT ${INSTALLMENT_PLAN_COLUMNS} FROM installment_plans WHERE id = $1`,
        [planId]
      );
      if (!plan.rows[0]) throw new InstallmentPlanNotFoundError();
      const installments = await c.query<InstallmentRow>(
        `SELECT ${INSTALLMENT_COLUMNS} FROM installments WHERE plan_id = $1`,
        [planId]
      );
      return planToDto(plan.rows[0], installments.rows);
    });
  }

  /** Listado por tenant, más reciente primero (paginación simple por limit). */
  async list(tenantId: string, limit = 20): Promise<InstallmentPlanDto[]> {
    const capped = Math.min(Math.max(Math.floor(limit), 1), 100);
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const plans = await c.query<PlanRow>(
        `SELECT ${INSTALLMENT_PLAN_COLUMNS} FROM installment_plans
         ORDER BY created_at DESC, id LIMIT $1`,
        [capped]
      );
      if (plans.rows.length === 0) return [];
      const installments = await c.query<InstallmentRow>(
        `SELECT ${INSTALLMENT_COLUMNS} FROM installments WHERE plan_id = ANY($1::uuid[])`,
        [plans.rows.map((p) => p.id)]
      );
      return plans.rows.map((p) => planToDto(p, installments.rows));
    });
  }
}
