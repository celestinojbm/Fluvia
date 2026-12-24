import { assertTrustedMutationRequest } from '../../../../../../lib/csrf';
import { casePath, proxySessionPost } from '../../../../../../lib/proxy';

/** Reconocer un caso (F4-03c-ii). Requiere `reconciliation:manage` en la API. */
export async function POST(req: Request, ctx: { params: Promise<{ orgId: string; id: string }> }) {
  const rejected = assertTrustedMutationRequest(req);
  if (rejected) return rejected;

  const { orgId, id } = await ctx.params;
  return proxySessionPost(casePath(orgId, id, 'acknowledge'), '{}');
}
