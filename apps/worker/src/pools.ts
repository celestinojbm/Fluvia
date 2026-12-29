import { createPool, type Pool } from '@fluvia/db';

/**
 * Pools del rol `fluvia_worker` (follow-up de #111).
 *
 * Los jobs periódicos del worker llaman a sus funciones `SECURITY DEFINER` con
 * `pool.query(...)` directo, fuera de `withTenantTransaction`, así que no
 * heredan sus SET LOCAL. Sin cota, un lock ajeno (una migración, un `LOCK
 * TABLE`, una tx de admin olvidada) cuelga la corrida para siempre; el guard
 * `running` de cada job salta las siguientes sin loguear nada y sus gauges se
 * quedan con el último valor.
 *
 * Por eso hay dos pools con el mismo rol:
 *
 * - `bounded`: `statement_timeout` y `lock_timeout` de sesión. Una corrida
 *   colgada se aborta, el job lo registra como error y la siguiente corrida
 *   vuelve a intentar. Lo usan los watchdogs, el latido, el drift, el redriver
 *   y el anclaje de la cadena.
 * - `unbounded`: sin cota, como hasta ahora. Solo para los jobs cuya ÚNICA
 *   sentencia crece con el backlog y no avanza por partes: el sellador de la
 *   cadena (`seal_ledger_checkpoints()` hashea todo el segmento sin sellar) y
 *   la purga (`purge_technical_data()` borra sin lotes). Con un timeout, un
 *   backlog grande los haría fallar en cada corrida y no avanzarían nunca.
 */
export interface WorkerPools {
  bounded: Pool;
  unbounded: Pool;
}

export interface WorkerPoolsConfig {
  db: { worker: string };
  workerQueryBounds: { statementTimeoutMs: number; lockTimeoutMs: number };
}

export function createWorkerPools(config: WorkerPoolsConfig): WorkerPools {
  return {
    bounded: createPool({
      connectionString: config.db.worker,
      sessionTimeouts: {
        statementTimeoutMs: config.workerQueryBounds.statementTimeoutMs,
        lockTimeoutMs: config.workerQueryBounds.lockTimeoutMs,
      },
    }),
    // Dos jobs, cada uno con su guard `running`: no necesitan más conexiones.
    unbounded: createPool({ connectionString: config.db.worker, max: 2 }),
  };
}
