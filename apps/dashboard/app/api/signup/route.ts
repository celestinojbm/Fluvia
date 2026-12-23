import { NextResponse } from 'next/server';
import { apiBase } from '../../lib/api';
import { assertTrustedMutationRequest } from '../../lib/csrf';

/**
 * Signup sandbox (F6.5C1/B6). Proxy server-side hacia el endpoint local/test
 * `POST /v1/auth/register-sandbox` del API — el navegador jamás conoce la URL
 * del API. Reglas:
 *
 *  - El guard CSRF (`assertTrustedMutationRequest`) corre PRIMERO: antes de
 *    leer body, cookies, construir headers o invocar fetch. Un rechazo (403
 *    estable) jamás llega al backend.
 *  - Pre-sesión: NO lee cookie, NO construye Bearer, NO crea sesión, NO emite
 *    Set-Cookie. El registro sandbox no inicia sesión — el flujo sigue en
 *    /login.
 *  - La respuesta se RE-EMITE con campos whitelisted (jamás passthrough):
 *    aunque el backend cambiara su contrato, ningún token de verificación ni
 *    de sesión puede cruzar hacia el navegador por aquí.
 *  - Contrato de éxito ESTRICTO (F6.5C1-P3-001, jamás `res.ok`): SOLO 201
 *    exacto con `registered === true` y `email_verified === true`. Cualquier
 *    otro 2xx, un redirect o un body vacío/malformado ⇒ 502 `internal_error`:
 *    la UI nunca anuncia una cuenta que el backend no confirmó.
 *  - Los errores solo se aceptan si el PAR code/status coincide EXACTAMENTE
 *    con el mapa cerrado del proxy (mismo criterio que RA-F65C2-EXT-004); lo
 *    demás ⇒ 502 sin reflejarse.
 *  - No se loguea el password ni el body; sin stack/SQL/secretos.
 */

// Mapa CERRADO code → status canónico de lo que `register-sandbox` puede emitir.
const SIGNUP_ERROR_STATUS: Record<string, number> = {
  validation_error: 400,
  // Fuera de local/test la ruta del API no existe.
  not_found: 404,
  email_taken: 409,
  // bodyLimit del API (1 MiB): es un error del cliente, no un fallo del backend.
  payload_too_large: 413,
  // Guard PCI del API (TM-06): una contraseña con forma de PAN.
  card_data_not_allowed: 422,
  rate_limited: 429,
  internal_error: 500,
};

const badGateway = () =>
  NextResponse.json({ ok: false, error: { code: 'internal_error' } }, { status: 502 });

export async function POST(req: Request) {
  const rejected = assertTrustedMutationRequest(req);
  if (rejected) return rejected;

  // `null` es JSON válido: sin el `?.` la ruta lanzaría en vez de responder 400.
  const raw = (await req.json().catch(() => null)) as {
    email?: unknown;
    password?: unknown;
  } | null;
  if (typeof raw?.email !== 'string' || typeof raw.password !== 'string') {
    return NextResponse.json({ ok: false, error: { code: 'validation_error' } }, { status: 400 });
  }

  let res: Response;
  try {
    res = await fetch(`${apiBase()}/v1/auth/register-sandbox`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: raw.email, password: raw.password }),
      cache: 'no-store',
      // Un 307/308 seguido reenviaría email y password a otro destino.
      redirect: 'manual',
    });
  } catch {
    return badGateway();
  }

  const body = (await res.json().catch(() => null)) as {
    registered?: unknown;
    email_verified?: unknown;
    error?: { code?: unknown };
  } | null;

  if (res.status === 201) {
    if (body?.registered !== true || body.email_verified !== true) return badGateway();
    // Whitelist estricta: nada más que la confirmación mínima.
    return NextResponse.json({ registered: true, email_verified: true }, { status: 201 });
  }

  const code = body?.error?.code;
  if (typeof code !== 'string' || SIGNUP_ERROR_STATUS[code] !== res.status) return badGateway();
  return NextResponse.json({ ok: false, error: { code } }, { status: res.status });
}
