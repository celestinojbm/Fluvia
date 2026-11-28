import pg from 'pg';

export type { Pool, PoolClient } from 'pg';

export interface CreatePoolOptions {
  connectionString: string;
  max?: number;
  /**
   * Cotas por SESIÓN: valores por defecto de cada conexión física del pool,
   * enviados como parámetros de arranque. Cubren las queries sueltas
   * (`pool.query(...)`), que no pasan por `withTenantTransaction` y por eso no
   * llevan sus SET LOCAL. Dentro de `withTenantTransaction` mandan sus SET LOCAL.
   * Sin esta opción, la conexión no tiene cota (default de Postgres: 0).
   */
  sessionTimeouts?: SessionTimeouts;
}

export interface SessionTimeouts {
  /** Máximo por sentencia (ms). Incluye la espera por locks. */
  statementTimeoutMs?: number;
  /** Máxima espera por un lock (ms), incluidos los advisory locks. */
  lockTimeoutMs?: number;
}

/**
 * Cotas de tiempo por transacción (re-auditoría v2, hallazgo V2-R1). Sin ellas,
 * una query patológica, un lock no resuelto o un cliente que deja la tx abierta
 * mantiene una conexión del pool ocupada indefinidamente → agotamiento de pool y
 * cascading failure. Se aplican como SET LOCAL (mueren con el COMMIT/ROLLBACK).
 * Defaults conservadores; un caller con trabajo legítimamente largo (p. ej. una
 * conciliación batch) puede subirlos por transacción.
 */
export interface TxTimeouts {
  /** Máximo por sentencia (ms). Default 30 s. */
  statementTimeoutMs?: number;
  /** Máxima espera por un lock (ms). Default 15 s — holgado para la contención
   *  legítima de los tests de concurrencia, pero acota un hang real. */
  lockTimeoutMs?: number;
  /** Máximo idle DENTRO de una tx antes de abortarla (ms). Default 60 s. */
  idleInTxTimeoutMs?: number;
}

const DEFAULT_TX_TIMEOUTS: Required<TxTimeouts> = {
  statementTimeoutMs: 30_000,
  lockTimeoutMs: 15_000,
  idleInTxTimeoutMs: 60_000,
};

/**
 * Techo de los *_timeout de Postgres: son `integer` en ms, así que set_config
 * RECHAZA (22023) cualquier valor > 2^31-1. Se acota aquí para que un override
 * fuera de rango (o un error segundos-vs-ms) nunca aborte la tx en el setup.
 */
const PG_MAX_TIMEOUT_MS = 2_147_483_647;

/** ms → string entero en (0, INT_MAX] para set_config (0 = sin límite; lo evitamos). */
function ms(value: number, fallback: number): string {
  const n = Math.trunc(value);
  if (!Number.isFinite(n) || n <= 0) return String(fallback);
  return String(Math.min(n, PG_MAX_TIMEOUT_MS));
}

/**
 * Valida una cota de sesión. A diferencia de `ms()`, aquí NO hay fallback: un
 * valor inválido es un error de configuración y falla al crear el pool. Un 0
 * significaría «sin límite» en Postgres, que es justo lo que la opción evita.
 */
function sessionMs(name: string, value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || Math.trunc(value) <= 0) {
    throw new RangeError(`${name} must be a positive number of ms, got ${String(value)}`);
  }
  return Math.min(Math.trunc(value), PG_MAX_TIMEOUT_MS);
}

export function createPool(options: CreatePoolOptions): pg.Pool {
  const statementTimeout = sessionMs(
    'sessionTimeouts.statementTimeoutMs',
    options.sessionTimeouts?.statementTimeoutMs
  );
  const lockTimeout = sessionMs(
    'sessionTimeouts.lockTimeoutMs',
    options.sessionTimeouts?.lockTimeoutMs
  );
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: options.max ?? 10,
    // Fail fast: en fintech preferimos error explicito a requests colgados.
    connectionTimeoutMillis: 10_000,
    ...(statementTimeout !== undefined ? { statement_timeout: statementTimeout } : {}),
    ...(lockTimeout !== undefined ? { lock_timeout: lockTimeout } : {}),
  });
  // F6 (drill de caos): node-pg emite un evento `error` cuando una conexión falla
  // FUERA del ciclo de una query (failover de Postgres, kill administrativo,
  // partición de red, reinicio de la BD). SIN un listener, Node lo trata como
  // excepción no capturada y TUMBA el proceso — un blip de conexión transitorio
  // derribaría toda la API/worker. Se cubren AMBOS casos:
  //   - `pool 'error'`: una conexión OCIOSA del pool falla (no hay query que la
  //     cargue). Se registra; el pool la descarta y abre otra al demandarla.
  //   - `client 'error'` (atado en `connect`, vive con cada conexión física del
  //     pool): una conexión TOMADA cuya query muere EN VUELO (kill/failover). El
  //     rechazo de la query/ROLLBACK sigue siendo la señal que maneja el caller;
  //     este listener solo evita el crash por el evento duplicado del cliente.
  // En ningún caso se tragan errores de QUERY (esos rechazan la promesa del caller).
  pool.on('error', (err: Error) => {
    console.error(`[db] pool idle-client error (descartada, el pool se recupera): ${err.message}`);
  });
  pool.on('connect', (client) => {
    client.on('error', () => {
      /* la query en vuelo ya rechaza; este listener solo evita el crash del proceso */
    });
  });
  return pool;
}

/**
 * Ejecuta `fn` dentro de una transaccion con el contexto de tenant inyectado
 * como variable local (SET LOCAL via set_config(..., is_local: true)).
 *
 * Este es el UNICO camino sancionado para tocar tablas con RLS desde la API:
 * el contexto muere en el COMMIT/ROLLBACK, por lo que una conexion del pool
 * jamas puede "filtrar" el tenant de un request anterior.
 */
export async function withTenantTransaction<T>(
  pool: pg.Pool,
  tenantId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
  timeouts: TxTimeouts = {}
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // V2-R1: contexto de tenant + cotas de tiempo, todo como SET LOCAL en una
    // ronda. `set_config(..., is_local=true)` es SET LOCAL parametrizable (sin
    // interpolar SQL). Los timeouts numéricos van como texto en ms.
    await client.query(
      `SELECT set_config('app.tenant_id', $1, true),
              set_config('statement_timeout', $2, true),
              set_config('lock_timeout', $3, true),
              set_config('idle_in_transaction_session_timeout', $4, true)`,
      [
        tenantId,
        ms(timeouts.statementTimeoutMs ?? NaN, DEFAULT_TX_TIMEOUTS.statementTimeoutMs),
        ms(timeouts.lockTimeoutMs ?? NaN, DEFAULT_TX_TIMEOUTS.lockTimeoutMs),
        ms(timeouts.idleInTxTimeoutMs ?? NaN, DEFAULT_TX_TIMEOUTS.idleInTxTimeoutMs),
      ]
    );
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
