import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, withTenantTransaction, type Pool } from '../src/index.js';
import { dbUrlsFromEnv } from '../src/config.js';
import { createTestContext, type TestContext } from '../src/testing.js';

/**
 * Follow-up de #111 — cotas por SESIÓN en `createPool`. Las queries sueltas
 * (`pool.query`) no pasan por `withTenantTransaction` y no tenían ninguna cota:
 * un lock ajeno las colgaba para siempre. Se prueba contra PG real que:
 * (1) la cota llega a cada conexión, (2) aborta una sentencia lenta y una
 * espera por lock, (3) `withTenantTransaction` sigue mandando dentro de su tx,
 * (4) un valor inválido falla al crear el pool, no en silencio.
 */

let ctx: TestContext;
let tenant: string;
let bounded: Pool;
const urls = dbUrlsFromEnv();

beforeAll(async () => {
  ctx = await createTestContext();
  tenant = await ctx.createTenant();
  bounded = createPool({
    connectionString: urls.app,
    max: 2,
    sessionTimeouts: { statementTimeoutMs: 400, lockTimeoutMs: 200 },
  });
}, 30_000);

afterAll(async () => {
  await bounded.end();
  await ctx.close();
});

async function show(pool: Pool, setting: string): Promise<string> {
  const row = (await pool.query(`SHOW ${setting}`)).rows[0] as Record<string, string>;
  return Object.values(row)[0]!;
}

describe('createPool — cotas de sesión (follow-up #111)', () => {
  it('sends the bounds to every connection of the pool', async () => {
    expect(await show(bounded, 'statement_timeout')).toBe('400ms');
    expect(await show(bounded, 'lock_timeout')).toBe('200ms');
  });

  it('leaves a pool without the option unbounded (Postgres default)', async () => {
    expect(await show(ctx.app, 'statement_timeout')).toBe('0');
    expect(await show(ctx.app, 'lock_timeout')).toBe('0');
  });

  it('aborts a slow loose query with statement_timeout (57014)', async () => {
    await expect(bounded.query('SELECT pg_sleep(2)')).rejects.toMatchObject({ code: '57014' });
    // La conexión sigue sana después del aborto.
    expect((await bounded.query('SELECT 1 AS ok')).rows[0]).toEqual({ ok: 1 });
  });

  it('aborts a loose query waiting on a foreign lock with lock_timeout (55P03)', async () => {
    const holder = await ctx.admin.connect();
    const lockKey = 4242_000_111;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1)', [lockKey]);
      const started = Date.now();
      await expect(
        bounded.query('SELECT pg_advisory_xact_lock($1)', [lockKey])
      ).rejects.toMatchObject({ code: '55P03' });
      // Abortó por la cota del lock (200 ms), no por la de la sentencia (400 ms).
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });

  it('withTenantTransaction still overrides the session bounds inside its tx', async () => {
    const inside = await withTenantTransaction(
      bounded,
      tenant,
      async (c) => Object.values((await c.query('SHOW statement_timeout')).rows[0]!)[0] as string,
      { statementTimeoutMs: 5_000 }
    );
    expect(inside).toBe('5s');
    // Al terminar la tx, la conexión vuelve a la cota de sesión.
    expect(await show(bounded, 'statement_timeout')).toBe('400ms');
  });

  it('rejects invalid bounds when the pool is created', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        createPool({ connectionString: urls.app, sessionTimeouts: { statementTimeoutMs: bad } })
      ).toThrow(RangeError);
      expect(() =>
        createPool({ connectionString: urls.app, sessionTimeouts: { lockTimeoutMs: bad } })
      ).toThrow(RangeError);
    }
  });

  it('clamps an out-of-range bound to INT_MAX instead of failing the connection', async () => {
    const huge = createPool({
      connectionString: urls.app,
      max: 1,
      sessionTimeouts: { statementTimeoutMs: 3_000_000_000 },
    });
    try {
      expect(await show(huge, 'statement_timeout')).toBe('2147483647ms');
    } finally {
      await huge.end();
    }
  });
});
