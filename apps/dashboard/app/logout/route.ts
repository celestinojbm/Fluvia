import { NextResponse } from 'next/server';
import { revokeSession } from '../lib/api';

/**
 * Cierra sesión: la revoca en la API, borra la cookie httpOnly y vuelve al login.
 *
 * Es un GET que muta (los enlaces «Cerrar sesión» son `<a href>`), así que
 * `assertTrustedMutationRequest` no aplica: una navegación no lleva `Origin` ni
 * headers propios. Se usa `Sec-Fetch-Site`: si la navegación nace en otro sitio
 * (`cross-site`) o en un sibling (`same-site`), la sesión NO se toca y se vuelve
 * al panel. `none` (URL escrita a mano) y la ausencia del header (navegador sin
 * Fetch Metadata) sí cierran sesión: el peor caso es volver a entrar.
 */
export async function GET(req: Request) {
  const site = req.headers.get('sec-fetch-site')?.toLowerCase();
  if (site === 'cross-site' || site === 'same-site') {
    return NextResponse.redirect(new URL('/', req.url));
  }
  await revokeSession(req.headers.get('cookie'));
  const res = NextResponse.redirect(new URL('/login', req.url));
  res.cookies.set('fluvia_session', '', { httpOnly: true, path: '/', maxAge: 0 });
  return res;
}
