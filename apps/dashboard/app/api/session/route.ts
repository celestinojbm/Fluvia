import { NextResponse } from 'next/server';
import { apiBase, login, revokeSession } from '../../lib/api';
import { assertTrustedMutationRequest } from '../../lib/csrf';

/**
 * Plano de sesión del dashboard (server-side). `POST` proxya el login a la API y,
 * si hay sesión, fija la cookie httpOnly `fluvia_session` (el token NUNCA llega
 * al JS del navegador). `DELETE` cierra sesión: la revoca en la
 * API y borra la cookie.
 *
 * Ambos pasan por el guard CSRF ANTES de leer el body o tocar la cookie. Aquí no
 * se protege una sesión existente sino que NO se imponga otra (login-CSRF): sin
 * él, un sitio ajeno podía iniciar sesión en el navegador del operador con la
 * cuenta del atacante, porque `req.json()` acepta el `text/plain` de un form.
 */

const COOKIE = 'fluvia_session';

export async function POST(req: Request) {
  const rejected = assertTrustedMutationRequest(req);
  if (rejected) return rejected;

  const { email, password } = (await req.json().catch(() => ({}))) as {
    email?: string;
    password?: string;
  };
  if (typeof email !== 'string' || typeof password !== 'string') {
    return NextResponse.json({ ok: false, reason: 'bad_request' }, { status: 400 });
  }

  const result = await login({ apiBase: apiBase(), email, password });
  if (!result.ok) {
    return NextResponse.json(
      { ok: false, reason: result.mfaRequired ? 'mfa' : 'invalid' },
      { status: 401 }
    );
  }

  const res = NextResponse.json({ ok: true });
  res.cookies.set(COOKIE, result.sessionToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 60 * 60 * 8,
  });
  return res;
}

export async function DELETE(req: Request) {
  const rejected = assertTrustedMutationRequest(req);
  if (rejected) return rejected;

  await revokeSession(req.headers.get('cookie'));
  const res = NextResponse.json({ ok: true });
  res.cookies.set(COOKIE, '', { httpOnly: true, path: '/', maxAge: 0 });
  return res;
}
