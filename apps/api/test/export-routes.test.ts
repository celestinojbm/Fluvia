import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from '@fluvia/config';
import { createPool, type Pool } from '@fluvia/db';
import { AuthService } from '@fluvia/auth';
import { ApiKeyService, hasPermission, IdentityService, ROLES } from '@fluvia/identity';
import { buildApp } from '../src/app.js';
import { EXPORT_MAX_ROWS } from '../src/routes/exports.js';

/**
 * F6.5D — exports CSV por sesión, contra PostgreSQL real: contenido, rango,
 * tope sin recorte silencioso, aislamiento entre tenants, RBAC y auditoría.
 */

let app: FastifyInstance;
let appPool: Pool;
let authPool: Pool;
let adminPool: Pool;

let orgA: string;
let orgB: string;
let merchantA: string;
let merchantB: string;
let owner: { userId: string; headers: { authorization: string } };
let reportA: string;
let reportB: string;

const PASSWORD = 'export password 77';

async function sessionUser(role: string, orgId: string) {
  const email = `export-${randomUUID().slice(0, 12)}@example.com`;
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
  const { user_id, verification_token } = (
    await post('/v1/auth/register', { email, password: PASSWORD })
  ).json();
  await post('/v1/auth/verify-email', { token: verification_token });
  await adminPool.query('INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, $3)', [
    orgId,
    user_id,
    role,
  ]);
  const login = await post('/v1/auth/login', { email, password: PASSWORD });
  return {
    userId: user_id as string,
    headers: { authorization: `Bearer ${login.json().session_token as string}` },
  };
}

async function id(sql: string, params: unknown[]): Promise<string> {
  return (await adminPool.query<{ id: string }>(sql, params)).rows[0]!.id;
}
const createOrg = (name: string) =>
  id('INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id', [
    name,
    `org-${randomUUID()}`,
  ]);
const createMerchant = (org: string) =>
  id('INSERT INTO merchants (tenant_id, name) VALUES ($1, $2) RETURNING id', [
    org,
    `export-shop-${randomUUID().slice(0, 8)}`,
  ]);
const createIntent = (org: string, merchant: string, amount: string, createdAt: string) =>
  id(
    `INSERT INTO payment_intents (tenant_id, merchant_id, amount, currency, status, created_at)
     VALUES ($1, $2, $3, 'USD', 'created', $4) RETURNING id`,
    [org, merchant, amount, createdAt]
  );
const createPayout = (org: string, merchant: string, reason: string) =>
  id(
    `INSERT INTO payouts (tenant_id, merchant_id, amount, currency, reason, provider)
     VALUES ($1, $2, 4050, 'USD', $3, 'mock') RETURNING id`,
    [org, merchant, reason]
  );
async function createReport(org: string, currency = 'USD'): Promise<string> {
  const report = await id(
    `INSERT INTO settlement_reports (tenant_id, provider, currency, period_start, period_end)
     VALUES ($1, 'mock', $2, '2026-01-01Z', '2026-02-01Z') RETURNING id`,
    [org, currency]
  );
  await adminPool.query(
    `INSERT INTO reconciliation_entries
       (report_id, tenant_id, provider, provider_ref, status, ledger_amount, provider_amount)
     VALUES ($1, $2, 'mock', 'ref-ok', 'matched', 1000, 1000),
            ($1, $2, 'mock', '=cmd', 'amount_mismatch', 1000, 900)`,
    [report, org]
  );
  return report;
}

function get(org: string, path: string, headers = owner.headers) {
  return app.inject({
    method: 'GET',
    url: `/v1/organizations/${org}/exports/${path}`,
    headers,
  });
}
/** Filas como objetos; los datos de estos tests no llevan comas ni saltos. */
function parse(body: string): Record<string, string>[] {
  const [header, ...lines] = body
    .replace(/^\uFEFF/, '')
    .trimEnd()
    .split('\r\n');
  const names = header!.split(',');
  return lines.map((l) => {
    const cells = l.split(',');
    return Object.fromEntries(names.map((n, i) => [n, cells[i]!]));
  });
}
async function audits(org: string) {
  return (
    await adminPool.query<{
      actor_id: string;
      resource_type: string;
      resource_id: string | null;
      after_summary: Record<string, unknown>;
    }>(
      `SELECT actor_id, resource_type, resource_id, after_summary FROM audit_events
       WHERE tenant_id = $1 AND action = 'data.exported' ORDER BY id`,
      [org]
    )
  ).rows;
}

const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'fatal' });

function buildTestApp(pool: Pool): FastifyInstance {
  const generous = { max: 10_000, windowMs: 60_000 };
  return buildApp({
    config,
    appPool: pool,
    authService: new AuthService(authPool),
    identityService: new IdentityService(pool),
    apiKeyService: new ApiKeyService(pool),
    authRateLimits: {
      loginPerEmail: generous,
      loginPerIp: generous,
      registerPerIp: generous,
      mfaPerIp: generous,
    },
  });
}
function bound(target: object, prop: string | symbol): unknown {
  const value: unknown = Reflect.get(target, prop, target);
  return typeof value === 'function' ? value.bind(target) : value;
}

beforeAll(async () => {
  appPool = createPool({ connectionString: config.db.app, max: 6 });
  authPool = createPool({ connectionString: config.db.auth, max: 4 });
  adminPool = createPool({ connectionString: config.db.admin, max: 2 });
  app = buildTestApp(appPool);
  await app.ready();
  orgA = await createOrg('Export Org A');
  orgB = await createOrg('Export Org B');
  merchantA = await createMerchant(orgA);
  merchantB = await createMerchant(orgB);
  owner = await sessionUser('owner', orgA);
  reportA = await createReport(orgA);
  reportB = await createReport(orgB);
}, 40_000);

afterAll(async () => {
  await app.close();
  await Promise.all([appPool.end(), authPool.end(), adminPool.end()]);
});

describe('payment_intents', () => {
  it('exports exact amounts, newest first, honouring [created_from, created_to)', async () => {
    const before = await createIntent(orgA, merchantA, '100', '2026-03-09T23:59:59.999Z');
    const first = await createIntent(orgA, merchantA, '1025', '2026-03-10T00:00:00Z');
    const last = await createIntent(orgA, merchantA, '9007199254740993', '2026-03-10T12:00:00Z');
    const after = await createIntent(orgA, merchantA, '100', '2026-03-11T00:00:00Z');

    const res = await get(
      orgA,
      'payment_intents?created_from=2026-03-10T00:00:00Z&created_to=2026-03-11T00:00:00Z'
    );
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toMatch(
      /^attachment; filename="fluvia-sandbox-payment_intents-\d{4}-\d{2}-\d{2}\.csv"$/
    );
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.startsWith('\uFEFF')).toBe(true);
    const rows = parse(res.body);
    expect(rows.map((r) => r.id)).toEqual([last, first]);
    expect(rows[0]).toMatchObject({
      amount: '90071992547409.93',
      amount_minor: '9007199254740993',
      merchant_id: merchantA,
      currency: 'USD',
      status: 'created',
    });
    expect(rows[1]).toMatchObject({ amount: '10.25', amount_minor: '1025' });

    const all = parse((await get(orgA, 'payment_intents')).body).map((r) => r.id);
    expect(all).toEqual(expect.arrayContaining([before, first, last, after]));
  });

  it('is not capped at the 100 rows of the list endpoint, and refuses to truncate', async () => {
    const org = await createOrg('Export Org big');
    const merchant = await createMerchant(org);
    const user = await sessionUser('finance', org);
    const seed = (n: number, at: string) =>
      adminPool.query(
        `INSERT INTO payment_intents (tenant_id, merchant_id, amount, currency, status, created_at)
         SELECT $1, $2, 100, 'USD', 'created', $4::timestamptz FROM generate_series(1, $3::int)`,
        [org, merchant, n, at]
      );
    await seed(EXPORT_MAX_ROWS, '2026-04-01T00:00:00Z');
    const exact = await get(org, 'payment_intents', user.headers);
    expect(exact.statusCode).toBe(200);
    expect(parse(exact.body)).toHaveLength(EXPORT_MAX_ROWS);

    await seed(1, '2026-05-01T00:00:00Z');
    const over = await get(org, 'payment_intents', user.headers);
    expect(over.statusCode).toBe(400);
    expect(over.json().error).toMatchObject({
      code: 'validation_error',
      details: [{ path: 'created_from' }],
    });

    const narrowed = await get(
      org,
      'payment_intents?created_from=2026-05-01T00:00:00Z',
      user.headers
    );
    expect(parse(narrowed.body)).toHaveLength(1);
    // El intento rechazado no entregó datos: no figura como descarga.
    expect((await audits(org)).map((a) => a.after_summary.row_count)).toEqual([EXPORT_MAX_ROWS, 1]);
  }, 40_000);

  it.each([
    'created_from=ayer',
    'created_from=2026-03-10',
    'created_from=2026-03-11T00:00:00Z&created_to=2026-03-10T00:00:00Z',
    'created_from=2026-03-10T00:00:00Z&created_to=2026-03-10T00:00:00Z',
    // Válidos para zod, pero PostgreSQL los rechaza: 400, no 500.
    'created_from=0000-01-01T00:00:00Z',
    'created_from=2026-03-10T00:00:00%2B23:00',
    `created_from=2026-03-10T00:00:00.${'0'.repeat(200)}Z`,
    `created_to=2026-03-10T00:00:00.${'0'.repeat(200)}Z`,
    // Un filtro mal escrito no puede acabar en una descarga completa.
    'created_form=2026-03-10T00:00:00Z',
  ])('rejects ?%s', async (query) => {
    const res = await get(orgA, `payment_intents?${query}`);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_error');
  });
});

describe('payouts', () => {
  it('neutralizes a formula in a free-text field', async () => {
    const payout = await createPayout(orgA, merchantA, '=1+1');
    const row = parse((await get(orgA, 'payouts')).body).find((r) => r.id === payout);
    expect(row).toMatchObject({
      amount: '40.50',
      amount_minor: '4050',
      status: 'requested',
      reason: "'=1+1",
    });
  });
});

describe('settlement report entries', () => {
  it('exports every entry of the report and filters by status', async () => {
    const all = parse((await get(orgA, `settlement_reports/${reportA}/entries`)).body);
    expect(all).toHaveLength(2);
    const filtered = parse(
      (await get(orgA, `settlement_reports/${reportA}/entries?status=amount_mismatch`)).body
    );
    expect(filtered).toEqual([
      {
        report_id: reportA,
        provider: 'mock',
        provider_ref: "'=cmd",
        status: 'amount_mismatch',
        currency: 'USD',
        ledger_currency: 'USD',
        ledger_amount: '10.00',
        provider_amount: '9.00',
        ledger_amount_minor: '1000',
        provider_amount_minor: '900',
        payment_intent_id: '',
      },
    ]);
  });

  it('a charge in another currency is exported with its own currency and decimals', async () => {
    const report = await createReport(orgA);
    await adminPool.query(
      `INSERT INTO reconciliation_entries
         (report_id, tenant_id, provider, provider_ref, status,
          ledger_amount, ledger_currency, provider_amount, payment_intent_id)
       VALUES ($1, $2, 'mock', 'otra-moneda', 'currency_mismatch', 1000, 'JPY', 1000, $3)`,
      [report, orgA, await createIntent(orgA, merchantA, '1000', '2026-01-05T00:00:00Z')]
    );
    const rows = parse(
      (await get(orgA, `settlement_reports/${report}/entries?status=currency_mismatch`)).body
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      currency: 'USD',
      provider_amount: '10.00',
      ledger_currency: 'JPY',
      ledger_amount: '1000',
    });
  });

  it('a currency outside the registry keeps the minor units instead of failing', async () => {
    const report = await createReport(orgA, 'XXX');
    const rows = parse((await get(orgA, `settlement_reports/${report}/entries`)).body);
    expect(rows[0]).toMatchObject({ ledger_amount: '', ledger_amount_minor: '1000' });
  });

  it('unknown report -> 404; unknown status -> 400', async () => {
    expect((await get(orgA, `settlement_reports/${randomUUID()}/entries`)).statusCode).toBe(404);
    expect((await get(orgA, `settlement_reports/${reportA}/entries?status=nope`)).statusCode).toBe(
      400
    );
  });
});

describe('aislamiento, RBAC y sesión', () => {
  it('never carries rows from another tenant', async () => {
    const foreignIntent = await createIntent(orgB, merchantB, '777', '2026-03-10T00:00:00Z');
    const foreignPayout = await createPayout(orgB, merchantB, 'ajeno');
    // El dato existe y su dueño sí lo exporta.
    const ownerB = await sessionUser('owner', orgB);
    expect((await get(orgB, 'payment_intents', ownerB.headers)).body).toContain(foreignIntent);

    expect((await get(orgA, 'payment_intents')).body).not.toContain(foreignIntent);
    expect((await get(orgA, 'payouts')).body).not.toContain(foreignPayout);
    // Reporte ajeno: indistinguible de uno inexistente.
    expect((await get(orgA, `settlement_reports/${reportB}/entries`)).statusCode).toBe(404);
  });

  it('a non-member gets no data and leaves no export trace', async () => {
    const before = (await audits(orgB)).length;
    for (const path of ['payment_intents', 'payouts', `settlement_reports/${reportB}/entries`]) {
      const res = await get(orgB, path);
      expect([403, 404]).toContain(res.statusCode);
      expect(res.headers['content-type']).toContain('application/json');
    }
    expect(await audits(orgB)).toHaveLength(before);
  });

  it('only roles with payments:read can export (same reach as the views)', async () => {
    // `staff` (mesero, cocina, caja) no tiene payments:read: no exporta.
    for (const role of ROLES) {
      const user = await sessionUser(role, orgA);
      const esperado = hasPermission(role, 'payments:read') ? 200 : 403;
      expect((await get(orgA, 'payouts', user.headers)).statusCode, role).toBe(esperado);
    }
    expect(ROLES.filter((r) => !hasPermission(r, 'payments:read'))).toEqual(['staff']);
  }, 40_000);

  it('without a session -> 401', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/organizations/${orgA}/exports/payment_intents`,
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('auditoría', () => {
  it('records who, what, the filters and the row count, without the data', async () => {
    await get(orgA, `settlement_reports/${reportA}/entries?status=matched`);
    const last = (await audits(orgA)).at(-1)!;
    expect(last).toEqual({
      actor_id: owner.userId,
      resource_type: 'reconciliation_entries',
      resource_id: reportA,
      after_summary: { format: 'csv', row_count: 1, filters: { status: 'matched' } },
    });
  });

  it('if the audit cannot be written, no data leaves', async () => {
    const org = await createOrg('Export Org audit');
    const merchant = await createMerchant(org);
    const intent = await createIntent(org, merchant, '100', '2026-03-10T00:00:00Z');
    const user = await sessionUser('owner', org);
    // Mismo pool, salvo que el INSERT de esta auditoría falla. Sin DDL: las
    // demás suites comparten la base y corren en paralelo.
    const failing = new Proxy(appPool, {
      get(pool, prop) {
        if (prop !== 'connect') return bound(pool, prop);
        return async () =>
          new Proxy(await pool.connect(), {
            get(client, key) {
              if (key !== 'query') return bound(client, key);
              return (sql: string, params?: unknown[]) =>
                params?.includes('data.exported')
                  ? Promise.reject(new Error('audit unavailable'))
                  : client.query(sql, params);
            },
          });
      },
    });
    const broken = buildTestApp(failing);
    await broken.ready();
    try {
      const url = `/v1/organizations/${org}/exports/payment_intents`;
      const res = await broken.inject({ method: 'GET', url, headers: user.headers });
      expect(res.statusCode).toBe(500);
      expect(res.body).not.toContain(intent);
      // Control: con el pool sano, la misma petición sí entrega la fila.
      expect((await get(org, 'payment_intents', user.headers)).body).toContain(intent);
    } finally {
      await broken.close();
    }
  });

  it('HEAD does not run (nor audit) an export', async () => {
    const before = (await audits(orgA)).length;
    const res = await app.inject({
      method: 'HEAD',
      url: `/v1/organizations/${orgA}/exports/payouts`,
      headers: owner.headers,
    });
    expect(res.statusCode).toBe(404);
    expect(await audits(orgA)).toHaveLength(before);
  });
});
