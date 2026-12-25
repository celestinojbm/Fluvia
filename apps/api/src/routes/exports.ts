import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { insertAuditEvent } from '@fluvia/audit';
import { withTenantTransaction, type Pool, type PoolClient } from '@fluvia/db';
import type {
  PaymentIntentDto,
  PaymentIntentService,
  PayoutDto,
  PayoutService,
} from '@fluvia/payments-core';
import {
  RECONCILIATION_STATUSES,
  type ReconciliationEntryDto,
  type ReconciliationService,
  type ReconciliationStatus,
  type SettlementReportDto,
} from '@fluvia/reconciliation';
import { majorUnits, toCsv, type CsvColumn } from '../csv.js';
import { isoDateTimeWithOffset } from '../iso-datetime.js';
import type { Security } from '../security.js';

/**
 * F6.5D — exports CSV de LECTURA del plano de sesión: cobros, payouts y líneas
 * de conciliación de un reporte. Mismo permiso que las vistas (`payments:read`)
 * y solo los campos que esas vistas ya publican.
 *
 * Dos garantías:
 *  - Nunca un archivo parcial en silencio: si el resultado supera
 *    EXPORT_MAX_ROWS se responde 400 y se pide acotar. Un CSV recortado que
 *    parece completo descuadra una contabilidad.
 *  - Toda descarga queda auditada en la MISMA transacción que la lee: sin
 *    rastro no hay datos.
 */

export const EXPORT_MAX_ROWS = 10_000;

const OrgParam = z.object({ orgId: z.string().uuid() });
const IdParams = z.object({ orgId: z.string().uuid(), id: z.string().uuid() });

// zod admite el año 0000 y offsets de hasta ±23:59; `timestamptz` no, y sin este
// filtro serían un 500. El offset real más extremo es +14:00.
const rangeInstant = () =>
  isoDateTimeWithOffset().refine(
    (v) => !v.startsWith('0000') && !/[+-](1[5-9]|2\d):?\d{2}$/.test(v),
    { message: 'datetime out of range' }
  );

// `.strict()`: un filtro mal escrito es un error, no una descarga sin filtrar.
const RangeQuery = z
  .object({
    /** Inclusivo. */
    created_from: rangeInstant().optional(),
    /** Exclusivo. */
    created_to: rangeInstant().optional(),
  })
  .strict()
  .refine(
    (q) =>
      q.created_from === undefined ||
      q.created_to === undefined ||
      new Date(q.created_from) < new Date(q.created_to),
    { path: ['created_to'], message: 'created_to must be after created_from' }
  );
const EntriesQuery = z.object({ status: z.enum(RECONCILIATION_STATUSES).optional() }).strict();

const INTENT_CSV: readonly CsvColumn<PaymentIntentDto>[] = [
  { header: 'id', value: (r) => r.id },
  { header: 'created_at', value: (r) => r.createdAt },
  { header: 'merchant_id', value: (r) => r.merchantId },
  { header: 'status', value: (r) => r.status },
  { header: 'currency', value: (r) => r.currency },
  { header: 'amount', value: (r) => majorUnits(r.amount, r.currency) },
  { header: 'amount_captured', value: (r) => majorUnits(r.amountCaptured, r.currency) },
  { header: 'amount_refunded', value: (r) => majorUnits(r.amountRefunded, r.currency) },
  { header: 'amount_minor', value: (r) => r.amount },
  { header: 'amount_captured_minor', value: (r) => r.amountCaptured },
  { header: 'amount_refunded_minor', value: (r) => r.amountRefunded },
  { header: 'failure_code', value: (r) => r.failureCode },
];

const PAYOUT_CSV: readonly CsvColumn<PayoutDto>[] = [
  { header: 'id', value: (r) => r.id },
  { header: 'created_at', value: (r) => r.createdAt },
  { header: 'merchant_id', value: (r) => r.merchantId },
  { header: 'status', value: (r) => r.status },
  { header: 'currency', value: (r) => r.currency },
  { header: 'amount', value: (r) => majorUnits(r.amount, r.currency) },
  { header: 'amount_minor', value: (r) => r.amount },
  { header: 'reason', value: (r) => r.reason },
  { header: 'failure_code', value: (r) => r.failureCode },
];

const entryColumns = (
  report: SettlementReportDto
): readonly CsvColumn<ReconciliationEntryDto>[] => [
  { header: 'report_id', value: () => report.id },
  { header: 'provider', value: () => report.provider },
  { header: 'provider_ref', value: (r) => r.providerRef },
  { header: 'status', value: (r) => r.status },
  { header: 'currency', value: () => report.currency },
  { header: 'ledger_amount', value: (r) => majorUnits(r.ledgerAmount, report.currency) },
  { header: 'provider_amount', value: (r) => majorUnits(r.providerAmount, report.currency) },
  { header: 'ledger_amount_minor', value: (r) => r.ledgerAmount },
  { header: 'provider_amount_minor', value: (r) => r.providerAmount },
  { header: 'payment_intent_id', value: (r) => r.paymentIntentId },
];

export interface ExportRoutesOptions {
  security: Security;
  /** Pool con rol fluvia_app (RLS forzado): lectura y auditoría en una tx. */
  appPool: Pool;
  paymentIntentService: PaymentIntentService;
  payoutService: PayoutService;
  reconciliationService: ReconciliationService;
}

interface ExportSpec<T> {
  kind: 'payment_intents' | 'payouts' | 'reconciliation_entries';
  /** Filtros aplicados, tal como quedan en la auditoría. */
  filters: Record<string, string | undefined>;
  /** Parámetro que el operador debe usar para acotar un export demasiado grande. */
  narrowBy: string;
  resourceId?: string;
  load: (
    client: PoolClient,
    limit: number
  ) => Promise<{ rows: T[]; columns: readonly CsvColumn<T>[] }>;
}

export function registerExportRoutes(
  app: FastifyInstance,
  {
    security,
    appPool,
    paymentIntentService,
    payoutService,
    reconciliationService,
  }: ExportRoutesOptions
): void {
  // Sin HEAD automático: ejecutaría (y auditaría) un export sin entregarlo.
  const guard = {
    exposeHeadRoute: false,
    preHandler: [security.session, security.org('payments:read')],
  };

  async function sendExport<T>(
    req: FastifyRequest,
    reply: FastifyReply,
    spec: ExportSpec<T>
  ): Promise<FastifyReply> {
    const tenantId = req.org!.organizationId;
    const csv = await withTenantTransaction(appPool, tenantId, async (client) => {
      // Una fila de más distingue «justo el tope» de «hay más».
      const { rows, columns } = await spec.load(client, EXPORT_MAX_ROWS + 1);
      if (rows.length > EXPORT_MAX_ROWS) {
        throw new z.ZodError([
          {
            code: 'custom',
            path: [spec.narrowBy],
            message: `export exceeds ${EXPORT_MAX_ROWS} rows; narrow it with ${spec.narrowBy}`,
            input: undefined,
          },
        ]);
      }
      await insertAuditEvent(client, {
        action: 'data.exported',
        tenantId,
        context: {
          actorType: 'user',
          actorId: req.identity!.userId,
          authMethod: 'session',
          requestId: String(req.id),
          ip: req.ip,
          userAgent: req.headers['user-agent'],
        },
        resourceType: spec.kind,
        resourceId: spec.resourceId,
        riskLevel: 'medium',
        reason: 'csv export from the operations dashboard (session plane)',
        after: { format: 'csv', row_count: rows.length, filters: spec.filters },
      });
      return toCsv(columns, rows);
    });
    const day = new Date().toISOString().slice(0, 10);
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header(
        'content-disposition',
        `attachment; filename="fluvia-sandbox-${spec.kind}-${day}.csv"`
      )
      .header('cache-control', 'no-store')
      .send(csv);
  }

  app.get('/v1/organizations/:orgId/exports/payment_intents', guard, async (req, reply) => {
    OrgParam.parse(req.params);
    const q = RangeQuery.parse(req.query ?? {});
    return sendExport(req, reply, {
      kind: 'payment_intents',
      filters: q,
      narrowBy: 'created_from',
      load: async (client, limit) => ({
        columns: INTENT_CSV,
        rows: await paymentIntentService.listForExportIn(client, {
          createdFrom: q.created_from,
          createdTo: q.created_to,
          limit,
        }),
      }),
    });
  });

  app.get('/v1/organizations/:orgId/exports/payouts', guard, async (req, reply) => {
    OrgParam.parse(req.params);
    const q = RangeQuery.parse(req.query ?? {});
    return sendExport(req, reply, {
      kind: 'payouts',
      filters: q,
      narrowBy: 'created_from',
      load: async (client, limit) => ({
        columns: PAYOUT_CSV,
        rows: await payoutService.listForExportIn(client, {
          createdFrom: q.created_from,
          createdTo: q.created_to,
          limit,
        }),
      }),
    });
  });

  app.get(
    '/v1/organizations/:orgId/exports/settlement_reports/:id/entries',
    guard,
    async (req, reply) => {
      const { id } = IdParams.parse(req.params);
      const q = EntriesQuery.parse(req.query ?? {});
      return sendExport(req, reply, {
        kind: 'reconciliation_entries',
        filters: q,
        narrowBy: 'status',
        resourceId: id,
        load: async (client, limit) => {
          const { report, entries } = await reconciliationService.listEntriesForExportIn(
            client,
            id,
            { status: q.status as ReconciliationStatus | undefined, limit }
          );
          return { columns: entryColumns(report), rows: entries };
        },
      });
    }
  );
}
