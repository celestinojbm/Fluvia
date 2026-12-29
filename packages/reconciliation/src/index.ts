import { withTenantTransaction, type Pool, type PoolClient } from '@fluvia/db';

export * from './cases.js';
export * from './adjustments.js';

/**
 * Motor de conciliación (F4-01a). Casa lo que Fluvia cree liquidado (intentos
 * `succeeded` con `provider_ref` en payment_attempts) contra el reporte de
 * liquidación del proveedor (settlement_lines), y clasifica cada referencia.
 * Todo per-tenant bajo RLS (`fluvia_app`); append-only: cada corrida es inmutable.
 */

export const RECONCILIATION_STATUSES = [
  'matched',
  'amount_mismatch',
  'currency_mismatch',
  'missing_in_ledger',
  'missing_at_provider',
] as const;
export type ReconciliationStatus = (typeof RECONCILIATION_STATUSES)[number];

// V2-R1 (verificado en re-review): `reconcile` casa un reporte de liquidación
// completo con un solo FULL OUTER JOIN + INSERT; un reporte mensual grande puede
// superar el `statement_timeout` por defecto (30 s). Se le da un techo generoso
// pero ACOTADO (10 min) para no abortar una conciliación legítima ni reintroducir
// la espera infinita que cerró V2-R1.
const RECONCILE_TX_TIMEOUTS = { statementTimeoutMs: 600_000 } as const;

export class SettlementReportNotFoundError extends Error {
  constructor() {
    super('Settlement report not found');
    this.name = 'SettlementReportNotFoundError';
  }
}

/** Un reporte solo se concilia una vez (append-only: la corrida es inmutable). */
export class ReportAlreadyReconciledError extends Error {
  constructor() {
    super('Settlement report is already reconciled');
    this.name = 'ReportAlreadyReconciledError';
  }
}

/** El proveedor manda otra vez una referencia, con datos distintos a los guardados. */
export class SettlementLineConflictError extends Error {
  constructor(providerRef: string) {
    super(`Settlement line ${providerRef} was already received with different data`);
    this.name = 'SettlementLineConflictError';
  }
}

export interface CreateReportInput {
  provider: string;
  currency: string;
  periodStart: Date;
  periodEnd: Date;
}

export interface SettlementLineInput {
  providerRef: string;
  amount: bigint;
  fee?: bigint;
  settledAt: Date;
}

export interface SettlementReportDto {
  id: string;
  provider: string;
  currency: string;
  periodStart: string;
  periodEnd: string;
  status: string;
  createdAt: string;
  reconciledAt: string | null;
}

export type ReconciliationSummary = Record<ReconciliationStatus, number>;

export interface ReconciliationEntryDto {
  providerRef: string;
  status: ReconciliationStatus;
  ledgerAmount: string | null;
  /** Moneda del cobro si NO es la del reporte (`currency_mismatch`); si no, null. */
  ledgerCurrency: string | null;
  providerAmount: string | null;
  paymentIntentId: string | null;
}

interface ReportRow {
  id: string;
  provider: string;
  currency: string;
  period_start: Date;
  period_end: Date;
  status: string;
  created_at: Date;
  reconciled_at: Date | null;
}

function toReportDto(r: ReportRow): SettlementReportDto {
  return {
    id: r.id,
    provider: r.provider,
    currency: r.currency.trim(),
    periodStart: r.period_start.toISOString(),
    periodEnd: r.period_end.toISOString(),
    status: r.status,
    createdAt: r.created_at.toISOString(),
    reconciledAt: r.reconciled_at?.toISOString() ?? null,
  };
}

const emptySummary = (): ReconciliationSummary => ({
  matched: 0,
  amount_mismatch: 0,
  currency_mismatch: 0,
  missing_in_ledger: 0,
  missing_at_provider: 0,
});

export class ReconciliationService {
  constructor(
    /** Pool con rol fluvia_app (RLS forzado). */
    private readonly appPool: Pool
  ) {}

  async createReport(tenantId: string, input: CreateReportInput): Promise<SettlementReportDto> {
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const res = await c.query<ReportRow>(
        `INSERT INTO settlement_reports (tenant_id, provider, currency, period_start, period_end)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, provider, currency, period_start, period_end, status, created_at, reconciled_at`,
        [tenantId, input.provider, input.currency, input.periodStart, input.periodEnd]
      );
      return toReportDto(res.rows[0]!);
    });
  }

  /** Ingesta idempotente por línea: una misma (provider, provider_ref) por reporte. */
  async addLines(
    tenantId: string,
    reportId: string,
    lines: SettlementLineInput[]
  ): Promise<number> {
    if (lines.length === 0) return 0;
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const report = await this.loadOpenReport(c, reportId);
      let inserted = 0;
      for (const l of lines) {
        const res = await c.query(
          `INSERT INTO settlement_lines
             (report_id, tenant_id, provider, provider_ref, amount, currency, fee, settled_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (report_id, provider, provider_ref) DO NOTHING`,
          [
            reportId,
            tenantId,
            report.provider,
            l.providerRef,
            l.amount.toString(),
            report.currency,
            (l.fee ?? 0n).toString(),
            l.settledAt,
          ]
        );
        if (res.rowCount) {
          inserted += 1;
          continue;
        }
        // Repetir la MISMA línea es inofensivo; quedarse con la primera cuando
        // difieren daría por conciliado algo que el proveedor ya corrigió.
        const same = await c.query(
          `SELECT 1 FROM settlement_lines
            WHERE report_id = $1 AND provider = $2 AND provider_ref = $3
              AND amount = $4 AND fee = $5 AND settled_at = $6`,
          [
            reportId,
            report.provider,
            l.providerRef,
            l.amount.toString(),
            (l.fee ?? 0n).toString(),
            l.settledAt,
          ]
        );
        if (!same.rowCount) throw new SettlementLineConflictError(l.providerRef);
      }
      return inserted;
    });
  }

  /**
   * Concilia un reporte `open`: FULL OUTER JOIN entre las líneas del proveedor y
   * los intentos `succeeded` del tenant (mismo proveedor/moneda, dentro del
   * periodo), y una línea sin contraparte cuya referencia se cobró en OTRA moneda
   * es `currency_mismatch` (montos no comparables). Un cobro con liquidación
   * pactada (0073) se compara por esa moneda y ese monto. Clasifica cada
   * referencia, persiste `reconciliation_entries` y marca el reporte `reconciled`. Todo en UNA transacción.
   */
  async reconcile(tenantId: string, reportId: string): Promise<ReconciliationSummary> {
    return withTenantTransaction(
      this.appPool,
      tenantId,
      async (c) => {
        const report = await this.loadOpenReport(c, reportId);

        const res = await c.query<{ status: ReconciliationStatus }>(
          `WITH agreed AS (
           -- Lo ESPERADO de cada cobro: su liquidación pactada (0073) si la fijó
           -- al crearse; si no, su propio monto y moneda. Espejo de 0082.
           SELECT pa.id, pa.provider_ref, pa.intent_id, pa.resolved_at,
             CASE WHEN fx.applies THEN pi.settlement_amount ELSE pa.amount END AS amount,
             CASE WHEN fx.applies THEN pi.settlement_currency ELSE pa.currency END AS currency
           FROM payment_attempts pa
           JOIN payment_intents pi ON pi.id = pa.intent_id AND pi.tenant_id = pa.tenant_id
           CROSS JOIN LATERAL (
             SELECT pi.settlement_currency IS NOT NULL
                AND pa.currency = pi.currency AND pa.amount = pi.amount AS applies
           ) fx
           WHERE pa.tenant_id = $1 AND pa.provider = $2 AND pa.status = 'succeeded'
             AND pa.provider_ref IS NOT NULL
             AND pa.resolved_at >= $4 AND pa.resolved_at < $5
         ),
         charges AS (
           -- La moneda del reporte va primero: un cobro en otra moneda solo queda
           -- con rn = 1 si no hay ninguno en ella (desempate: el más antiguo).
           SELECT provider_ref, amount, currency, intent_id,
             currency <> $3 AS is_foreign,
             row_number() OVER (
               PARTITION BY provider_ref ORDER BY currency <> $3, resolved_at, id
             ) AS rn
           FROM agreed
         ),
         ledger AS (
           SELECT * FROM charges WHERE NOT is_foreign OR rn = 1
         ),
         lines AS (
           SELECT provider_ref, amount FROM settlement_lines WHERE report_id = $6
         )
         INSERT INTO reconciliation_entries
           (report_id, tenant_id, provider, provider_ref, status,
            ledger_amount, provider_amount, payment_intent_id, ledger_currency)
         SELECT $6, $1, $2,
           COALESCE(l.provider_ref, g.provider_ref),
           CASE
             WHEN g.provider_ref IS NULL THEN 'missing_in_ledger'
             WHEN g.is_foreign THEN 'currency_mismatch'
             WHEN l.provider_ref IS NULL THEN 'missing_at_provider'
             WHEN g.amount = l.amount THEN 'matched'
             ELSE 'amount_mismatch'
           END,
           g.amount, l.amount, g.intent_id,
           CASE WHEN g.is_foreign THEN g.currency END
         FROM lines l FULL OUTER JOIN ledger g ON g.provider_ref = l.provider_ref
         -- Un cobro en otra moneda que este reporte no menciona no es asunto suyo.
         WHERE l.provider_ref IS NOT NULL OR NOT g.is_foreign
         RETURNING status`,
          [
            tenantId,
            report.provider,
            report.currency,
            report.period_start,
            report.period_end,
            reportId,
          ]
        );

        await c.query(
          `UPDATE settlement_reports SET status = 'reconciled', reconciled_at = now()
         WHERE id = $1 AND status = 'open'`,
          [reportId]
        );

        const summary = emptySummary();
        for (const row of res.rows) summary[row.status] += 1;
        return summary;
      },
      RECONCILE_TX_TIMEOUTS
    );
  }

  async listReports(tenantId: string, limit = 20): Promise<SettlementReportDto[]> {
    const capped = Math.min(Math.max(Math.floor(limit), 1), 100);
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const res = await c.query<ReportRow>(
        `SELECT id, provider, currency, period_start, period_end, status, created_at, reconciled_at
         FROM settlement_reports ORDER BY created_at DESC, id LIMIT $1`,
        [capped]
      );
      return res.rows.map(toReportDto);
    });
  }

  /** Resumen de conciliación de un reporte (recuento por clase de discrepancia). */
  async getSummary(tenantId: string, reportId: string): Promise<ReconciliationSummary> {
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const exists = await c.query(`SELECT 1 FROM settlement_reports WHERE id = $1`, [reportId]);
      if ((exists.rowCount ?? 0) === 0) throw new SettlementReportNotFoundError();
      const res = await c.query<{ status: ReconciliationStatus; n: string }>(
        `SELECT status, count(*)::text AS n FROM reconciliation_entries
         WHERE report_id = $1 GROUP BY status`,
        [reportId]
      );
      const summary = emptySummary();
      for (const row of res.rows) summary[row.status] = Number(row.n);
      return summary;
    });
  }

  async getReport(tenantId: string, reportId: string): Promise<SettlementReportDto> {
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const res = await c.query<ReportRow>(
        `SELECT id, provider, currency, period_start, period_end, status, created_at, reconciled_at
         FROM settlement_reports WHERE id = $1`,
        [reportId]
      );
      if (!res.rows[0]) throw new SettlementReportNotFoundError();
      return toReportDto(res.rows[0]);
    });
  }

  async listEntries(
    tenantId: string,
    reportId: string,
    options: { status?: ReconciliationStatus; limit?: number } = {}
  ): Promise<ReconciliationEntryDto[]> {
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 100), 1), 500);
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const res = await c.query<{
        provider_ref: string;
        status: ReconciliationStatus;
        ledger_amount: string | null;
        ledger_currency: string | null;
        provider_amount: string | null;
        payment_intent_id: string | null;
      }>(
        `SELECT provider_ref, status, ledger_amount::text, ledger_currency, provider_amount::text, payment_intent_id
         FROM reconciliation_entries
         WHERE report_id = $1 AND ($2::text IS NULL OR status = $2)
         ORDER BY status, provider_ref
         LIMIT $3`,
        [reportId, options.status ?? null, limit]
      );
      return res.rows.map((r) => ({
        providerRef: r.provider_ref,
        status: r.status,
        ledgerAmount: r.ledger_amount,
        ledgerCurrency: r.ledger_currency,
        providerAmount: r.provider_amount,
        paymentIntentId: r.payment_intent_id,
      }));
    });
  }

  /**
   * F6.5D: reporte + líneas para el export CSV. Client-bound, para que la
   * lectura y su auditoría compartan transacción; el caller decide el límite.
   */
  async listEntriesForExportIn(
    c: PoolClient,
    reportId: string,
    options: { status?: ReconciliationStatus; limit: number }
  ): Promise<{ report: SettlementReportDto; entries: ReconciliationEntryDto[] }> {
    const report = await c.query<ReportRow>(
      `SELECT id, provider, currency, period_start, period_end, status, created_at, reconciled_at
       FROM settlement_reports WHERE id = $1`,
      [reportId]
    );
    if (!report.rows[0]) throw new SettlementReportNotFoundError();
    const res = await c.query<{
      provider_ref: string;
      status: ReconciliationStatus;
      ledger_amount: string | null;
      ledger_currency: string | null;
      provider_amount: string | null;
      payment_intent_id: string | null;
    }>(
      `SELECT provider_ref, status, ledger_amount::text, ledger_currency, provider_amount::text,
              payment_intent_id
       FROM reconciliation_entries
       WHERE report_id = $1 AND ($2::text IS NULL OR status = $2)
       ORDER BY status, provider_ref
       LIMIT $3`,
      [reportId, options.status ?? null, options.limit]
    );
    return {
      report: toReportDto(report.rows[0]),
      entries: res.rows.map((r) => ({
        providerRef: r.provider_ref,
        status: r.status,
        ledgerAmount: r.ledger_amount,
        ledgerCurrency: r.ledger_currency,
        providerAmount: r.provider_amount,
        paymentIntentId: r.payment_intent_id,
      })),
    };
  }

  private async loadOpenReport(c: PoolClient, reportId: string): Promise<ReportRow> {
    const res = await c.query<ReportRow>(
      `SELECT id, provider, currency, period_start, period_end, status, created_at, reconciled_at
       FROM settlement_reports WHERE id = $1 FOR UPDATE`,
      [reportId]
    );
    const row = res.rows[0];
    if (!row) throw new SettlementReportNotFoundError();
    if (row.status !== 'open') throw new ReportAlreadyReconciledError();
    return row;
  }
}
