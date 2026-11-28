import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@fluvia/config';
import { createPool, type Pool } from '@fluvia/db';
import { queryWithoutLockQueueing } from '@fluvia/db/testing';
import { MerchantRiskWatchdog, type MerchantRiskHealth } from '../src/merchant-risk-watchdog.js';
import { createWorkerPools, type WorkerPools } from '../src/pools.js';

/**
 * Follow-up de #111 — «corrida colgada». Los sweeps del worker son queries
 * sueltas, sin las cotas de withTenantTransaction. Escenario real contra PG:
 * una tx ajena (una migración, un LOCK TABLE de admin) toma ACCESS EXCLUSIVE
 * sobre `merchants` y `sweep_merchant_risk()` se queda esperando.
 *
 * - Pool `unbounded` (lo que había): la corrida espera sin fin y el guard
 *   `running` salta las siguientes sin dejar rastro.
 * - Pool `bounded`: la corrida se aborta, el job lo loguea como error y la
 *   siguiente corrida funciona en cuanto se libera el lock.
 */

let pools: WorkerPools;
let adminPool: Pool;

// Cotas pequeñas para que el test sea rápido. El lock sobre `merchants` se
// mantiene ~1 s como mucho: otros tests en paralelo solo esperan, no fallan.
const LOCK_TIMEOUT_MS = 150;

beforeAll(() => {
  const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'error' });
  pools = createWorkerPools({
    db: { worker: config.db.worker },
    workerQueryBounds: { statementTimeoutMs: 1_000, lockTimeoutMs: LOCK_TIMEOUT_MS },
  });
  adminPool = createPool({ connectionString: config.db.admin, max: 2 });
});

afterAll(async () => {
  await Promise.all([pools.bounded.end(), pools.unbounded.end(), adminPool.end()]);
});

async function show(pool: Pool, setting: string): Promise<string> {
  const row = (await pool.query(`SHOW ${setting}`)).rows[0] as Record<string, string>;
  return Object.values(row)[0]!;
}

/** Ejecuta `fn` con un ACCESS EXCLUSIVE sobre `merchants` tomado por otra sesión. */
async function withMerchantsLocked<T>(fn: () => Promise<T>): Promise<T> {
  const holder = await adminPool.connect();
  try {
    await holder.query('BEGIN');
    // Sin quedarse en la cola: un ACCESS EXCLUSIVE encolado bloquearía a todos
    // los demás archivos de test sobre `merchants` (ver queryWithoutLockQueueing).
    await queryWithoutLockQueueing(holder, 'LOCK TABLE merchants IN ACCESS EXCLUSIVE MODE');
    return await fn();
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('worker pools — cotas de sesión (follow-up #111)', () => {
  it('bounds the watchdog pool and leaves the sealer/purge pool as before', async () => {
    expect(await show(pools.bounded, 'statement_timeout')).toBe('1s');
    expect(await show(pools.bounded, 'lock_timeout')).toBe(`${LOCK_TIMEOUT_MS}ms`);
    expect(await show(pools.unbounded, 'statement_timeout')).toBe('0');
    expect(await show(pools.unbounded, 'lock_timeout')).toBe('0');
    // Mismo rol en los dos: el reparto no cambia privilegios.
    expect(await show(pools.bounded, 'role')).toBe(await show(pools.unbounded, 'role'));
    expect((await pools.bounded.query('SELECT current_user AS u')).rows[0]).toEqual({
      u: 'fluvia_worker',
    });
  });

  it('without bounds, a sweep blocked by a foreign lock just waits (the #111 blind spot)', async () => {
    let settled = false;
    const pending = withMerchantsLocked(async () => {
      const run = pools.unbounded
        .query('SELECT metric FROM sweep_merchant_risk()')
        .finally(() => (settled = true));
      await sleep(600);
      // 4 veces la cota del pool acotado y sigue esperando, sin error.
      expect(settled).toBe(false);
      // Envuelta: devolver la promesa tal cual haría esperar al lock que la bloquea.
      return { run };
    });
    // Al liberar el lock, la misma corrida termina bien: esperaba, no falló.
    await expect((await pending).run).resolves.toMatchObject({ rowCount: 3 });
  });

  it('with bounds, the blocked sweep aborts with lock_timeout (55P03)', async () => {
    await withMerchantsLocked(async () => {
      const started = Date.now();
      await expect(
        pools.bounded.query('SELECT metric FROM sweep_merchant_risk()')
      ).rejects.toMatchObject({ code: '55P03' });
      expect(Date.now() - started).toBeLessThan(1_000);
    });
  });

  it('the watchdog logs the hung run as an error and recovers once the lock is gone', async () => {
    const errors: string[] = [];
    const results: MerchantRiskHealth[] = [];
    const watchdog = new MerchantRiskWatchdog(
      pools.bounded,
      { info: () => undefined, error: (_obj, msg) => errors.push(msg) },
      { onResult: (h) => results.push(h) }
    );
    try {
      watchdog.start(50);
      await withMerchantsLocked(async () => {
        await sleep(500);
        // Durante el lock: ninguna corrida correcta, y el fallo queda en el log.
        expect(results).toHaveLength(0);
        expect(errors).toContain('merchant risk watchdog run failed');
      });
      // Sin el lock, el guard `running` ya está libre y la siguiente corrida va.
      const deadline = Date.now() + 3_000;
      while (results.length === 0 && Date.now() < deadline) await sleep(25);
      expect(results.length).toBeGreaterThan(0);
    } finally {
      watchdog.stop();
    }
  });
});
