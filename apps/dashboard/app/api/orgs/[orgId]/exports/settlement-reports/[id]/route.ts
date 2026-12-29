import { proxyCsvExport } from '../../../../../../lib/export-proxy';

const STATUSES = new Set([
  'matched',
  'amount_mismatch',
  'currency_mismatch',
  'missing_in_ledger',
  'missing_at_provider',
]);

/** Export CSV de las líneas de un reporte (F6.5D) — lectura por sesión, `payments:read`. */
export async function GET(req: Request, ctx: { params: Promise<{ orgId: string; id: string }> }) {
  const { orgId, id } = await ctx.params;
  const status = new URL(req.url).searchParams.get('status') || null;
  return proxyCsvExport(req, {
    orgId,
    resource: `settlement_reports/${encodeURIComponent(id)}/entries`,
    filename: 'reconciliation_entries',
    filters:
      status === null
        ? new URLSearchParams()
        : STATUSES.has(status)
          ? new URLSearchParams({ status })
          : null,
  });
}
