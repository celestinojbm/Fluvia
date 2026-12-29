import { proxyCsvExport, rangeFilters } from '../../../../../lib/export-proxy';

/** Export CSV de cobros (F6.5D) — lectura por sesión, `payments:read`. */
export async function GET(req: Request, ctx: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await ctx.params;
  return proxyCsvExport(req, {
    orgId,
    resource: 'payment_intents',
    filename: 'payment_intents',
    filters: rangeFilters(new URL(req.url).searchParams),
  });
}
