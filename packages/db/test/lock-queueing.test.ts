import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { createTestContext, queryWithoutLockQueueing, type TestContext } from '../src/testing.js';

/**
 * Regresión del CI de la PR #112 (run 46176242897): 19 tests de
 * `ledger-hash-chain` y `rls` murieron por timeout. Causa: `rls` hacía un
 * `TRUNCATE ledger_entries` sin cota mientras `ledger-hash-chain` tenía una tx
 * larga abierta sobre la tabla. El TRUNCATE encolado (ACCESS EXCLUSIVE) bloqueó
 * a TODA petición posterior, incluida otra conexión de la misma tx larga: ciclo
 * cerrado en el cliente, invisible para el detector de deadlocks de Postgres.
 *
 * Aquí se fuerza esa misma intercalación, sin depender del scheduler de vitest.
 */

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext();
}, 30_000);

afterAll(async () => {
  await ctx.close();
});

/** Tx abierta con un lock DÉBIL sobre ledger_entries: el papel de la tx larga. */
async function openHolder(): Promise<PoolClient> {
  const holder = await ctx.admin.connect();
  await holder.query('BEGIN');
  await holder.query('SELECT 1 FROM ledger_entries LIMIT 1');
  return holder;
}

/** ¿Puede un lector cualquiera tocar ledger_entries ahora mismo? (cota 1 s). */
async function readerGetsThrough(): Promise<boolean> {
  const reader = await ctx.admin.connect();
  try {
    await reader.query('BEGIN');
    await reader.query(`SET LOCAL statement_timeout = '1s'`);
    await reader.query('SELECT count(*) FROM ledger_entries');
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === '57014') return false;
    throw err;
  } finally {
    await reader.query('ROLLBACK').catch(() => undefined);
    reader.release();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function inTx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await ctx.admin.connect();
  try {
    await c.query('BEGIN');
    return await fn(c);
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    c.release();
  }
}

describe('queryWithoutLockQueueing — un lock fuerte no bloquea la tabla mientras espera', () => {
  it('control: un TRUNCATE encolado SIN cota bloquea a cualquier lector (el bug de CI)', async () => {
    const holder = await openHolder();
    const truncator = await ctx.admin.connect();
    try {
      await truncator.query('BEGIN');
      const pending = truncator.query('TRUNCATE ledger_entries').catch((e: Error) => e);
      await sleep(150);
      expect(await readerGetsThrough()).toBe(false);
      await holder.query('ROLLBACK');
      expect(String(await pending)).toMatch(/FLUVIA_IMMUTABLE/);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
      await truncator.query('ROLLBACK').catch(() => undefined);
      truncator.release();
    }
  });

  it('con el helper, los lectores pasan mientras espera, y el TRUNCATE acaba en el trigger', async () => {
    const holder = await openHolder();
    try {
      const pending = inTx((c) =>
        queryWithoutLockQueueing(c, 'TRUNCATE ledger_entries', [], { attemptLockTimeoutMs: 50 })
      ).catch((e: Error) => e);
      await sleep(150);
      // El ciclo de CI necesitaba esto: otra conexión del holder avanza.
      expect(await readerGetsThrough()).toBe(true);
      await holder.query('ROLLBACK');
      // Al soltar el holder, el reintento obtiene el lock y el trigger lo rechaza.
      expect(String(await pending)).toMatch(/FLUVIA_IMMUTABLE/);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });

  it('si el lock nunca se libera, falla con error claro al agotar la cota (no cuelga)', async () => {
    const holder = await openHolder();
    try {
      const started = Date.now();
      await expect(
        inTx((c) =>
          queryWithoutLockQueueing(c, 'TRUNCATE ledger_entries', [], {
            attemptLockTimeoutMs: 50,
            deadlineMs: 300,
          })
        )
      ).rejects.toThrow(/no se obtuvo el lock/);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });

  it('un error que no es de lock se relanza tal cual, sin reintentos', async () => {
    await expect(
      inTx((c) => queryWithoutLockQueueing(c, 'SELECT * FROM tabla_que_no_existe'))
    ).rejects.toMatchObject({ code: '42P01' });
  });

  it('mantiene el lock en la tx del llamador y restaura su lock_timeout', async () => {
    await inTx(async (c) => {
      await c.query(`SET LOCAL lock_timeout = '7s'`);
      await queryWithoutLockQueueing(c, 'LOCK TABLE ledger_entries IN ACCESS SHARE MODE');
      expect((await c.query('SHOW lock_timeout')).rows[0]).toEqual({ lock_timeout: '7s' });
      const held = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_locks
          WHERE pid = pg_backend_pid() AND mode = 'AccessShareLock' AND granted
            AND relation = 'ledger_entries'::regclass`
      );
      expect(held.rows[0]!.n).toBe(1);
    });
  });
});
