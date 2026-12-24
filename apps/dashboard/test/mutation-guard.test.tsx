import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AckButton, AdjustmentDecision, ProposeForm } from '../app/lib/case-actions';
import { CSRF_HEADER, CSRF_HEADER_VALUE } from '../app/lib/csrf-header';
import { RespondWithEvidence } from '../app/lib/dispute-actions';
import { LoginForm } from '../app/login/login-client';

/**
 * Cobertura ESTRUCTURAL del guard CSRF: recorre todos los route handlers del BFF
 * y exige que cada método mutante exportado rechace un request de procedencia
 * ajena sin tocar el backend. Una ruta nueva sin guard rompe este test sin que
 * nadie tenga que acordarse de añadirla a una lista.
 */

vi.mock('next/headers', () => ({
  cookies: () =>
    Promise.resolve({
      get: (name: string) =>
        name === 'fluvia_session' ? { value: 'session-token-test' } : undefined,
    }),
}));

const API_DIR = join(process.cwd(), 'app', 'api');
const MUTATING = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;
const DASH = 'http://dashboard.local';

/**
 * Deuda conocida: su guard vive en las PRs #55 (payment-links) y #60 (refunds).
 * Se comprueba que siguen existiendo, no que sigan abiertas, para que fusionar
 * esas PRs no rompa `main`. Al entrar cada una, borrar su línea. NO añadir otras.
 */
const GUARD_IN_OPEN_PR = ['orgs/[orgId]/payment-links', 'orgs/[orgId]/refunds'];

type Handler = (
  req: Request,
  ctx: { params: Promise<Record<string, string>> }
) => Promise<Response>;

const PARAMS = { orgId: 'org-1', id: 'x-1', keyId: 'k-1' };
const ctx = () => ({ params: Promise.resolve({ ...PARAMS }) });

const routes = readdirSync(API_DIR, { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith(`${sep}route.ts`))
  .map((f) => relative(API_DIR, join(API_DIR, f)).split(sep).slice(0, -1).join('/'))
  .sort();

async function mutatingHandlers(route: string): Promise<Array<[string, Handler]>> {
  const mod = (await import(join(API_DIR, ...route.split('/'), 'route.ts'))) as Record<
    string,
    Handler | undefined
  >;
  return MUTATING.flatMap((m) => {
    const handler = mod[m];
    return handler ? [[m, handler] as [string, Handler]] : [];
  });
}

function request(method: string, headers: Record<string, string>, body?: string): Request {
  return new Request(`${DASH}/api/x`, { method, headers, body });
}

const TRUSTED = {
  origin: DASH,
  'sec-fetch-site': 'same-origin',
  [CSRF_HEADER]: CSRF_HEADER_VALUE,
  'content-type': 'application/json',
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(() =>
    Promise.resolve(new Response(JSON.stringify({ session_token: 'tok-new' }), { status: 200 }))
  );
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('FLUVIA_DASHBOARD_ORIGIN', DASH);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('toda ruta mutante del BFF rechaza una procedencia ajena', () => {
  it('el barrido encuentra las rutas (no pasa en vacío)', () => {
    expect(routes).toContain('session');
    expect(routes).toContain('orgs/[orgId]/case-adjustments/[id]/approve');
    for (const r of GUARD_IN_OPEN_PR) expect(routes, r).toContain(r);
  });

  for (const route of routes.filter((r) => !GUARD_IN_OPEN_PR.includes(r))) {
    it(route, async () => {
      for (const [method, handler] of await mutatingHandlers(route)) {
        const attacks: Array<[string, Record<string, string>]> = [
          ['sibling', { origin: 'http://evil.dashboard.local', 'sec-fetch-site': 'same-site' }],
          ['cross-site', { origin: 'https://attacker.test', 'sec-fetch-site': 'cross-site' }],
          ['sin Origin', { [CSRF_HEADER]: CSRF_HEADER_VALUE }],
          ['sin header CSRF', { origin: DASH, 'sec-fetch-site': 'same-origin' }],
        ];
        for (const [name, headers] of attacks) {
          const req = request(method, { 'content-type': 'text/plain', ...headers }, '{}');
          const res = await handler(req, ctx());
          expect(res.status, `${method} ${name}`).toBe(403);
          expect(await res.json()).toEqual({ ok: false, error: { code: 'origin_not_allowed' } });
          expect(res.headers.get('set-cookie')).toBeNull();
          // El guard corre ANTES de consumir el body.
          expect(req.bodyUsed, `${method} ${name}: body leído`).toBe(false);
        }
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }
});

describe('las rutas recién protegidas siguen reenviando el request legítimo', () => {
  const org = '/v1/organizations/org-1';
  const cases: Array<[string, string, string, string]> = [
    // ruta, path de la API, body enviado, body que debe llegar a la API
    [
      'orgs/[orgId]/operational-cases/[id]/acknowledge',
      `${org}/operational_cases/x-1/acknowledge`,
      '',
      '{}',
    ],
    [
      'orgs/[orgId]/operational-cases/[id]/resolve',
      `${org}/operational_cases/x-1/resolve`,
      '{"resolution":"ok"}',
      '{"resolution":"ok"}',
    ],
    [
      'orgs/[orgId]/operational-cases/[id]/adjustments',
      `${org}/operational_cases/x-1/adjustments`,
      '{"amount":9000}',
      '{"amount":9000}',
    ],
    ['orgs/[orgId]/case-adjustments/[id]/approve', `${org}/case_adjustments/x-1/approve`, '', '{}'],
    [
      'orgs/[orgId]/case-adjustments/[id]/reject',
      `${org}/case_adjustments/x-1/reject`,
      '{"reason":"no"}',
      '{"reason":"no"}',
    ],
    ['orgs/[orgId]/disputes/[id]/evidence', `${org}/disputes/x-1/evidence`, '', '{}'],
  ];

  for (const [route, apiPath, sent, forwarded] of cases) {
    it(route, async () => {
      const [[, handler]] = (await mutatingHandlers(route)) as [[string, Handler]];
      const res = await handler(request('POST', TRUSTED, sent || undefined), ctx());
      expect(res.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(new URL(url).pathname).toBe(apiPath);
      expect(init.body).toBe(forwarded);
      expect((init.headers as Record<string, string>).authorization).toBe(
        'Bearer session-token-test'
      );
    });
  }

  it('login legítimo fija la cookie httpOnly; logout legítimo la borra', async () => {
    const handlers = Object.fromEntries(await mutatingHandlers('session'));
    const login = await handlers.POST!(
      request('POST', TRUSTED, JSON.stringify({ email: 'a@b.co', password: 'pw' })),
      ctx()
    );
    expect(login.status).toBe(200);
    expect(login.headers.get('set-cookie')).toMatch(/^fluvia_session=tok-new;.*HttpOnly/i);

    const logout = await handlers.DELETE!(request('DELETE', TRUSTED), ctx());
    expect(logout.status).toBe(200);
    expect(logout.headers.get('set-cookie')).toMatch(/^fluvia_session=;.*Max-Age=0/i);
  });

  it('login-CSRF: el form text/plain con credenciales del atacante no fija sesión', async () => {
    const handlers = Object.fromEntries(await mutatingHandlers('session'));
    const res = await handlers.POST!(
      request(
        'POST',
        { origin: 'https://attacker.test', 'content-type': 'text/plain' },
        JSON.stringify({ email: 'attacker@evil.test', password: 'pw' })
      ),
      ctx()
    );
    expect(res.status).toBe(403);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('las acciones de cliente envían el header CSRF', () => {
  // Status de error a propósito: evita la recarga diferida de la página.
  beforeEach(() => {
    fetchMock.mockImplementation(() => Promise.resolve(new Response('{}', { status: 500 })));
  });

  function sentHeaders(): Record<string, string> {
    expect(fetchMock).toHaveBeenCalledTimes(1);
    return (fetchMock.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
  }
  const click = (name: string) =>
    userEvent.click(screen.getAllByRole('button', { name }).at(-1) as HTMLElement);

  it('reconocer un caso (sin body: sin content-type)', async () => {
    render(<AckButton orgId="o1" caseId="c1" locale="es" />);
    await click('Reconocer');
    expect(sentHeaders()).toEqual({ [CSRF_HEADER]: CSRF_HEADER_VALUE });
  });

  it('proponer un ajuste (con body: conserva content-type)', async () => {
    render(<ProposeForm orgId="o1" caseId="c1" locale="es" defaultAmount={9_000} />);
    await userEvent.type(screen.getByLabelText('Motivo'), 'x');
    await click('Proponer');
    expect(sentHeaders()).toEqual({
      [CSRF_HEADER]: CSRF_HEADER_VALUE,
      'content-type': 'application/json',
    });
  });

  it('aprobar un ajuste', async () => {
    render(<AdjustmentDecision orgId="o1" adjustmentId="a1" locale="es" />);
    await click('Aprobar');
    expect(sentHeaders()[CSRF_HEADER]).toBe(CSRF_HEADER_VALUE);
  });

  it('responder una disputa', async () => {
    render(<RespondWithEvidence orgId="o1" disputeId="d1" status="open" locale="es" />);
    await click('Responder con evidencia');
    expect(sentHeaders()[CSRF_HEADER]).toBe(CSRF_HEADER_VALUE);
  });

  it('login; y un 403 del guard no se anuncia como contraseña incorrecta', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ ok: false, error: { code: 'origin_not_allowed' } }), {
          status: 403,
        })
      )
    );
    render(<LoginForm locale="es" />);
    await userEvent.type(screen.getByLabelText('Correo electrónico'), 'a@b.co');
    await userEvent.type(screen.getByLabelText('Contraseña'), 'secret12');
    await click('Entrar');
    expect(sentHeaders()[CSRF_HEADER]).toBe(CSRF_HEADER_VALUE);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('No se pudo completar la acción.');
    expect(alert).not.toHaveTextContent('inválidos');
  });
});
