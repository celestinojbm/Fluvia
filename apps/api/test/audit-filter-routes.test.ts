import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from '@fluvia/config';
import { createPool, type Pool } from '@fluvia/db';
import { AuthService } from '@fluvia/auth';
import { ApiKeyService, IdentityService } from '@fluvia/identity';
import { buildApp } from '../src/app.js';

/**
 * F6.5D — filtros de `GET /v1/organizations/:orgId/audit-events` contra
 * PostgreSQL real, con dos tenants que tienen eventos idénticos.
 */

const PASSWORD = 'audit filter password 55';
const ACTOR_1 = randomUUID();
const ACTOR_2 = randomUUID();

let app: FastifyInstance;
let pools: Pool[];
let admin: Pool;
let orgA: string;
let orgB: string;
let headers: { authorization: string };

/** [resource_id, action, result, risk, actor, created_at] */
const ROWS = [
  ['e1', 'merchant.created', 'success', 'low', ACTOR_1, '2026-03-09T23:59:59.999Z'],
  ['e2', 'merchant.updated', 'success', 'medium', ACTOR_1, '2026-03-10T00:00:00.000Z'],
  ['e3', 'api_key.created', 'success', 'high', ACTOR_1, '2026-03-10T12:00:00.000Z'],
  ['e4', 'api_key.created', 'failure', 'high', ACTOR_2, '2026-03-10T23:59:59.999Z'],
  ['e5', 'payout.redrive_claimed', 'success', 'medium', null, '2026-03-11T00:00:00.000Z'],
] as const;

async function createOrg(): Promise<string> {
  const res = await admin.query<{ id: string }>(
    'INSERT INTO organizations (name, slug) VALUES ($1, $1) RETURNING id',
    [`audit-filter-${randomUUID()}`]
  );
  return res.rows[0]!.id;
}

beforeAll(async () => {
  const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'error' });
  const appPool = createPool({ connectionString: config.db.app, max: 4 });
  const authPool = createPool({ connectionString: config.db.auth, max: 4 });
  admin = createPool({ connectionString: config.db.admin, max: 2 });
  pools = [appPool, authPool, admin];
  app = buildApp({
    config,
    appPool,
    authService: new AuthService(authPool),
    identityService: new IdentityService(appPool),
    apiKeyService: new ApiKeyService(appPool),
  });

  orgA = await createOrg();
  orgB = await createOrg();
  for (const org of [orgA, orgB]) {
    for (const [ref, action, result, risk, actor, at] of ROWS) {
      await admin.query(
        `INSERT INTO audit_events
           (tenant_id, actor_type, actor_id, action, resource_id, result, risk_level, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [org, actor ? 'user' : 'system', actor, action, `${org}:${ref}`, result, risk, at]
      );
    }
  }

  const email = `audit-filter-${randomUUID()}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/v1/auth/register',
    payload: { email, password: PASSWORD },
  });
  const { user_id, verification_token } = reg.json();
  await app.inject({
    method: 'POST',
    url: '/v1/auth/verify-email',
    payload: { token: verification_token },
  });
  // Miembro SOLO de A.
  await admin.query(
    "INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, 'analyst')",
    [orgA, user_id]
  );
  const login = await app.inject({
    method: 'POST',
    url: '/v1/auth/login',
    payload: { email, password: PASSWORD },
  });
  headers = { authorization: `Bearer ${login.json().session_token as string}` };
}, 30_000);

afterAll(async () => {
  await app.close();
  await Promise.all(pools.map((p) => p.end()));
});

const get = (query: string, org = orgA) =>
  app.inject({ method: 'GET', url: `/v1/organizations/${org}/audit-events?${query}`, headers });

/** Referencias devueltas; falla si aparece una fila de otro tenant. */
async function refs(query: string): Promise<string[]> {
  const res = await get(query);
  expect(res.statusCode, res.body).toBe(200);
  return (res.json().audit_events as Array<{ resource_id: string }>).map((e) => {
    const [org, ref] = e.resource_id.split(':');
    expect(org).toBe(orgA);
    return ref!;
  });
}

describe('filtros de auditoría', () => {
  it.each([
    ['', ['e5', 'e4', 'e3', 'e2', 'e1']],
    ['action=api_key.created', ['e4', 'e3']],
    // Acción emitida por SQL: no está en AUDIT_ACTIONS y aun así se puede filtrar.
    ['action=payout.redrive_claimed', ['e5']],
    // Igualdad exacta, no prefijo.
    ['action=api_key', []],
    ['result=failure', ['e4']],
    ['risk_level=medium', ['e5', 'e2']],
    [`actor_id=${ACTOR_1}`, ['e3', 'e2', 'e1']],
    ['action=api_key.created&result=success&risk_level=high', ['e3']],
    // [created_from, created_to): incluye el primer instante y excluye el último.
    ['created_from=2026-03-10T00:00:00Z&created_to=2026-03-11T00:00:00Z', ['e4', 'e3', 'e2']],
    ['created_from=2026-03-11T00:00:00Z', ['e5']],
    ['created_to=2026-03-10T00:00:00Z', ['e1']],
    // El offset se respeta: 20:00-04:00 (Caracas) es la medianoche UTC siguiente.
    ['created_from=2026-03-10T20:00:00-04:00', ['e5']],
  ])('?%s', async (query, expected) => {
    expect(await refs(query)).toEqual(expected);
  });

  it('pagina DENTRO del filtro y anuncia el final con next_before null', async () => {
    const seen: string[] = [];
    let before = '';
    const cursors: Array<string | null> = [];
    do {
      const res = await get(`actor_id=${ACTOR_1}&limit=1${before}`);
      const body = res.json();
      expect(body.audit_events).toHaveLength(1);
      seen.push(body.audit_events[0].resource_id.split(':')[1]);
      cursors.push(body.next_before);
      before = `&before=${body.next_before}`;
    } while (cursors.at(-1) !== null && cursors.length < 10);
    expect(seen).toEqual(['e3', 'e2', 'e1']);
    expect(cursors.at(-1)).toBeNull();
  });

  it('un listado vacío o que cabe entero no ofrece más páginas', async () => {
    expect((await get('action=nada.de_nada')).json()).toEqual({
      audit_events: [],
      next_before: null,
    });
    expect((await get('limit=5')).json().next_before).toBeNull();
  });

  it.each([
    'acction=api_key.created',
    'action=',
    "action=x'%20OR%20'1'='1",
    `action=${'a'.repeat(101)}`,
    'result=ok',
    'risk_level=critical',
    'actor_id=no-uuid',
    'action=a&action=b',
    'created_from=2026-03-10',
    'created_from=0000-01-01T00:00:00Z',
    'created_from=2026-03-10T00:00:00%2B23:00',
    // Fracción válida para zod pero más larga de lo que Postgres sabe leer.
    `created_from=2026-03-10T00:00:00.${'0'.repeat(150)}Z`,
    `created_to=2026-03-10T00:00:00.${'0'.repeat(150)}Z`,
    'created_from=2026-03-11T00:00:00Z&created_to=2026-03-10T00:00:00Z',
    'created_from=2026-03-10T00:00:00Z&created_to=2026-03-10T00:00:00Z',
  ])('rechaza con 400 en vez de listar sin filtrar: ?%s', async (query) => {
    const res = await get(query);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_error');
  });

  it('filtrar no abre la auditoría de una organización ajena', async () => {
    const res = await get(`actor_id=${ACTOR_1}`, orgB);
    expect([403, 404]).toContain(res.statusCode);
    expect(res.body).not.toContain('merchant.created');
  });
});
