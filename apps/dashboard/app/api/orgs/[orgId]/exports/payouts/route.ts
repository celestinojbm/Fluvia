import { proxyCsvExport, rangeFilters } from '../../../../../lib/export-proxy';

/** Export CSV de payouts (F6.5D) — lectura por sesión, `payments:read`. */
export async function GET(req: Request, ctx: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await ctx.params;
  return proxyCsvExport(req, {
    orgId,
    resource: 'payouts',
    filename: 'payouts',
    filters: rangeFilters(new URL(req.url).searchParams),
  });
}
