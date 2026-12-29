import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CSRF_HEADER, CSRF_HEADER_VALUE } from '../app/lib/csrf-header';
import { POST as signupPOST } from '../app/api/signup/route';
import golden from '../../api/test/golden/error-catalog.v1.json';

/**
 * F6.5C1 — BFF `POST /api/signup` (proxy hacia /v1/auth/register-sandbox).
 * Matriz CSRF completa (misma politica auditada de F6.5B): en TODO rechazo el
 * backend NO se invoca, el body NO se procesa, no se crea Bearer y no se
 * devuelve cookie ni secreto. En el camino legitimo: sin cookie, sin
 * Authorization, respuesta re-emitida con whitelist (jamas un token).
 */

const ORIGIN = 'http://dashboard.local';

function signupRequest(headers: Record<string, string | null>, body?: string): Request {
  const base: Record<string, string> = {
    origin: ORIGIN,
    host: 'dashboard.local',
    'sec-fetch-site': 'same-origin',
    [CSRF_HEADER]: CSRF_HEADER_VALUE,
    'content-type': 'application/json',
  };
  const merged = new Headers(base);
  for (const [k, v] of Object.entries(headers)) {
    if (v === null) merged.delete(k);
    else merged.set(k, v);
  }
  return new Request(`${ORIGIN}/api/signup`, {
    method: 'POST',
    headers: merged,
    body: body ?? JSON.stringify({ email: 'nueva@example.com', password: 'sandbox password 12' }),
  });
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ registered: true, email_verified: true }), { status: 201 })
      )
    )
  );
  vi.stubEnv('FLUVIA_DASHBOARD_ORIGIN', ORIGIN);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('camino legitimo', () => {
  it('same-origin + header CSRF => 201 minimo, sin Authorization, sin cookie', async () => {
    const req = signupRequest({});
    const res = await signupPOST(req);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ registered: true, email_verified: true });
    expect(res.headers.get('set-cookie')).toBeNull();

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toContain('/v1/auth/register-sandbox');
    const headers = init.headers as Record<string, string>;
    // Pre-sesion: jamas cookie ni Bearer hacia el backend.
    expect(headers.authorization).toBeUndefined();
    expect(headers.cookie).toBeUndefined();
  });

  it('whitelist estricta: si el backend incluyera un token, el BFF NO lo reenvia al navegador', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              registered: true,
              email_verified: true,
              verification_token: 'fluvia_verify_LEAKED',
              session_token: 'fluvia_sess_LEAKED',
            }),
            { status: 201 }
          )
        )
      )
    );
    const res = await signupPOST(signupRequest({}));
    expect(res.status).toBe(201);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ registered: true, email_verified: true });
    expect(text).not.toContain('LEAKED');
  });

  it('conserva el code estable del catalogo en errores (email_taken 409) sin stack ni detalle', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              error: { code: 'email_taken', message: 'x', stack: 'SECRET-STACK' },
            }),
            { status: 409 }
          )
        )
      )
    );
    const res = await signupPOST(signupRequest({}));
    expect(res.status).toBe(409);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: false, error: { code: 'email_taken' } });
    expect(text).not.toContain('SECRET-STACK');
  });

  it('body invalido (tipos no string) => 400 validation_error SIN llamar al backend', async () => {
    const res = await signupPOST(signupRequest({}, JSON.stringify({ email: 5, password: [] })));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('validation_error');
    expect(fetch).not.toHaveBeenCalled();
  });
});

// ── Contrato estricto con el backend (F6.5C1-P3-001) ─────────────────────────

const OK_BODY = { registered: true, email_verified: true };
const BAD_GATEWAY = { ok: false, error: { code: 'internal_error' } };

function backendReplies(status: number, body: unknown, headers?: Record<string, string>): void {
  const payload = body === null || typeof body === 'string' ? body : JSON.stringify(body);
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(new Response(payload, { status, headers })))
  );
}

async function expectBadGateway(): Promise<string> {
  const res = await signupPOST(signupRequest({}));
  expect(res.status).toBe(502);
  const text = await res.text();
  expect(JSON.parse(text)).toEqual(BAD_GATEWAY);
  expect(res.headers.get('set-cookie')).toBeNull();
  expect(res.headers.get('location')).toBeNull();
  return text;
}

describe('exito: SOLO 201 exacto con el body contractual', () => {
  for (const status of [200, 202, 203, 206]) {
    it(`${status} con body valido => 502 (jamas "cuenta creada")`, async () => {
      backendReplies(status, OK_BODY);
      await expectBadGateway();
    });
  }

  it('204 sin body => 502', async () => {
    backendReplies(204, null);
    await expectBadGateway();
  });

  const badBodies: Array<{ name: string; body: unknown }> = [
    { name: 'vacio', body: '' },
    { name: 'no JSON', body: '<html>proxy</html>' },
    { name: 'JSON null', body: 'null' },
    { name: 'objeto vacio', body: {} },
    { name: 'registered ausente', body: { email_verified: true } },
    { name: 'registered false', body: { registered: false, email_verified: true } },
    { name: 'registered no boolean', body: { registered: 'true', email_verified: true } },
    { name: 'email_verified ausente', body: { registered: true } },
    { name: 'email_verified false', body: { registered: true, email_verified: false } },
    {
      name: 'contrato de /v1/auth/register (verificacion pendiente)',
      body: { user_id: 'u1', email_verification: 'pending' },
    },
  ];
  for (const { name, body } of badBodies) {
    it(`201 con body ${name} => 502`, async () => {
      backendReplies(201, body);
      await expectBadGateway();
    });
  }

  it('redirect del backend => 502, sin seguirlo ni reflejar Location', async () => {
    backendReplies(307, null, { location: 'http://interno.local/x' });
    await expectBadGateway();
    const [, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    // Con 'follow', un 307 reenviaria email y password al destino.
    expect(init.redirect).toBe('manual');
  });

  it('backend inalcanzable => 502', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('ECONNREFUSED 10.0.0.1')))
    );
    expect(await expectBadGateway()).not.toContain('ECONNREFUSED');
  });
});

describe('errores: allowlist cerrada por par code/status', () => {
  const contractual: Array<[code: string, status: number]> = [
    ['validation_error', 400],
    ['not_found', 404],
    ['email_taken', 409],
    ['payload_too_large', 413],
    ['card_data_not_allowed', 422],
    ['rate_limited', 429],
    ['internal_error', 500],
  ];

  for (const [code, status] of contractual) {
    it(`${code}/${status} => se conserva`, async () => {
      backendReplies(status, { error: { code, message: 'DETALLE-INTERNO' } });
      const res = await signupPOST(signupRequest({}));
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ ok: false, error: { code } });
    });

    it(`${code} con un status que no es el suyo => 502`, async () => {
      backendReplies(418, { error: { code } });
      await expectBadGateway();
    });
  }

  it('los pares coinciden con el catalogo golden del API', () => {
    const catalog: Record<string, { status: number }> = golden.catalog;
    for (const [code, status] of contractual) {
      expect(catalog[code]?.status, code).toBe(status);
    }
  });

  const rejected: Array<{ name: string; status: number; body: unknown }> = [
    { name: 'code desconocido', status: 400, body: { error: { code: 'LEAK_pg_23505' } } },
    { name: 'code de otra ruta', status: 401, body: { error: { code: 'invalid_session' } } },
    { name: 'code heredado de Object', status: 400, body: { error: { code: 'constructor' } } },
    { name: 'code no string', status: 400, body: { error: { code: 42 } } },
    { name: 'sin error', status: 409, body: {} },
    { name: 'body JSON null', status: 500, body: 'null' },
    { name: 'body no JSON', status: 503, body: '<html>LEAK</html>' },
  ];
  for (const { name, status, body } of rejected) {
    it(`${name} (${status}) => 502 sin reflejarse`, async () => {
      backendReplies(status, body);
      expect(await expectBadGateway()).not.toContain('LEAK');
    });
  }
});

describe('body del navegador que no es un objeto', () => {
  for (const body of ['null', '5', '"x"', '[]', '{roto']) {
    it(`${body} => 400 validation_error SIN llamar al backend`, async () => {
      const res = await signupPOST(signupRequest({}, body));
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe('validation_error');
      expect(fetch).not.toHaveBeenCalled();
    });
  }
});

describe('matriz CSRF: todo rechazo => 403, backend intacto, body sin procesar', () => {
  const rejections: Array<{ name: string; headers: Record<string, string | null> }> = [
    {
      name: 'sibling same-site',
      headers: { origin: 'http://evil.local', 'sec-fetch-site': 'same-site' },
    },
    {
      name: 'cross-site',
      headers: { origin: 'https://attacker.test', 'sec-fetch-site': 'cross-site' },
    },
    { name: 'Origin ausente', headers: { origin: null, 'sec-fetch-site': null } },
    { name: 'Origin null opaco', headers: { origin: 'null', 'sec-fetch-site': null } },
    { name: 'header CSRF ausente', headers: { [CSRF_HEADER]: null } },
    { name: 'header CSRF invalido', headers: { [CSRF_HEADER]: '0' } },
    {
      name: 'esquema distinto (https vs http permitido)',
      headers: { origin: 'https://dashboard.local', 'sec-fetch-site': null },
    },
    {
      name: 'puerto distinto',
      headers: { origin: 'http://dashboard.local:8443', 'sec-fetch-site': null },
    },
    { name: 'Sec-Fetch-Site: same-site', headers: { 'sec-fetch-site': 'same-site' } },
    { name: 'Sec-Fetch-Site: cross-site', headers: { 'sec-fetch-site': 'cross-site' } },
    { name: 'Sec-Fetch-Site: none', headers: { 'sec-fetch-site': 'none' } },
  ];

  for (const r of rejections) {
    it(`${r.name} => 403 estable`, async () => {
      const req = signupRequest(r.headers);
      const res = await signupPOST(req);
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(JSON.parse(text).error.code).toBe('origin_not_allowed');
      // El backend jamas se invoco y el body NUNCA se leyo.
      expect(fetch).not.toHaveBeenCalled();
      expect(req.bodyUsed).toBe(false);
      // Sin Bearer, sin cookie, sin secreto en la respuesta.
      expect(text).not.toContain('Bearer');
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(text).not.toContain('password');
    });
  }
});
