import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient, QueryResult } from 'pg';
import { dbUrlsFromEnv } from './config.js';
import { migrate } from './migrate.js';
import { createPool, withTenantTransaction } from './pool.js';

export interface LockWithoutQueueingOptions {
  /** Espera máxima por intento en la cola de locks (ms). */
  attemptLockTimeoutMs?: number;
  /** Cota total; al agotarla, error claro en vez de cuelgue. */
  deadlineMs?: number;
}

/**
 * Ejecuta una sentencia que pide un lock FUERTE (`TRUNCATE`, `LOCK TABLE`) sin
 * quedarse esperando en la cola de locks de la tabla.
 *
 * Por qué: los archivos de test corren en paralelo contra la misma base. Una
 * petición de ACCESS EXCLUSIVE encolada bloquea a TODA petición posterior sobre
 * la tabla, aunque sea compatible con los locks ya concedidos. Si el que tiene
 * el lock (p. ej. una tx larga de `ledger-hash-chain`) espera a otra conexión
 * suya que quedó detrás del encolado, el ciclo se cierra en el cliente: Postgres
 * no lo ve como deadlock y nadie aborta (CI de la PR #112, run 46176242897).
 *
 * Cada intento espera como mucho `attemptLockTimeoutMs`; si no obtiene el lock,
 * deshace el intento (SAVEPOINT), sale de la cola, y reintenta con jitter hasta
 * `deadlineMs`. El cliente DEBE estar dentro de una transacción. Si la
 * sentencia obtiene el lock y falla por otro motivo (p. ej. un trigger que la
 * prohíbe), ese error se relanza tal cual. Al volver, `lock_timeout` queda como
 * estaba.
 */
export async function queryWithoutLockQueueing(
  client: PoolClient,
  sql: string,
  params: unknown[] = [],
  options: LockWithoutQueueingOptions = {}
): Promise<QueryResult> {
  const attempt = options.attemptLockTimeoutMs ?? 100;
  const deadline = Date.now() + (options.deadlineMs ?? 20_000);
  const prev = (await client.query<{ v: string }>(`SELECT current_setting('lock_timeout') AS v`))
    .rows[0]!.v;
  for (let tries = 1; ; tries += 1) {
    await client.query('SAVEPOINT fluvia_lock_attempt');
    try {
      await client.query(`SELECT set_config('lock_timeout', $1, true)`, [`${attempt}ms`]);
      const res = await client.query(sql, params);
      await client.query('RELEASE SAVEPOINT fluvia_lock_attempt');
      await client.query(`SELECT set_config('lock_timeout', $1, true)`, [prev]);
      return res;
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT fluvia_lock_attempt');
      await client.query('RELEASE SAVEPOINT fluvia_lock_attempt');
      if ((err as { code?: string }).code !== '55P03') throw err;
      if (Date.now() >= deadline) {
        throw new Error(
          `no se obtuvo el lock para «${sql}» tras ${tries} intentos (${options.deadlineMs ?? 20_000} ms)`
        );
      }
      await new Promise((r) => setTimeout(r, 25 + Math.floor(Math.random() * 50)));
    }
  }
}

/**
 * Contexto de integracion para tests: pools por rol + helpers de seeding.
 * La limpieza entre corridas NO borra datos (DELETE esta prohibido por
 * diseno): cada corrida crea tenants nuevos y opera aislada via RLS.
 */
export interface TestContext {
  admin: Pool;
  app: Pool;
  worker: Pool;
  relay: Pool;
  inbox: Pool;
  auth: Pool;
  webhook: Pool;
  createTenant(name?: string): Promise<string>;
  createApiKey(tenantId: string, label?: string): Promise<string>;
  createLedgerAccount(input: {
    tenantId: string;
    name: string;
    currency: string;
    normalSide: 'debit' | 'credit';
  }): Promise<string>;
  close(): Promise<void>;
}

export function hashApiKey(plaintext: string): string {
  return createHash('sha256').update(plaintext).digest('hex');
}

/** Pepper HMAC de desarrollo (espejo de @fluvia/identity para evitar el ciclo). */
export const DEV_API_KEY_HMAC_PEPPER_HEX =
  'ffeeddccbbaa00112233445566778899ffeeddccbbaa00112233445566778899'; // gitleaks:allow

export function hmacApiKey(plaintext: string, pepperHex = DEV_API_KEY_HMAC_PEPPER_HEX): string {
  return createHmac('sha256', Buffer.from(pepperHex, 'hex')).update(plaintext).digest('hex');
}

/** Huella del pepper (F6, espejo EXACTO de @fluvia/identity `apiKeyPepperFingerprint`). */
export function apiKeyPepperFp(pepperHex = DEV_API_KEY_HMAC_PEPPER_HEX): string {
  return createHash('sha256')
    .update('fluvia:api-key-pepper-fp:v1\n')
    .update(Buffer.from(pepperHex, 'hex'))
    .digest('hex')
    .slice(0, 32);
}

export async function createTestContext(): Promise<TestContext> {
  const urls = dbUrlsFromEnv();
  const admin = createPool({ connectionString: urls.admin, max: 4 });
  await migrate(admin);
  const app = createPool({ connectionString: urls.app, max: 12 });
  const worker = createPool({ connectionString: urls.worker, max: 4 });
  const relay = createPool({ connectionString: urls.relay, max: 4 });
  const inbox = createPool({ connectionString: urls.inbox, max: 4 });
  const auth = createPool({ connectionString: urls.auth, max: 4 });
  const webhook = createPool({ connectionString: urls.webhook, max: 4 });

  return {
    admin,
    app,
    worker,
    relay,
    inbox,
    auth,
    webhook,

    async createTenant(name = `tenant-${randomUUID()}`) {
      // "tenant" = organization (convencion de columna tenant_id, ver 0003).
      const res = await admin.query<{ id: string }>(
        'INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id',
        [name, `org-${randomUUID()}`]
      );
      return res.rows[0]!.id;
    },

    async createApiKey(tenantId, label = 'test') {
      const plaintext = `fluvia_sk_${randomBytes(24).toString('hex')}`;
      await admin.query('INSERT INTO api_keys (tenant_id, key_hash, label) VALUES ($1, $2, $3)', [
        tenantId,
        hashApiKey(plaintext),
        label,
      ]);
      return plaintext;
    },

    async createLedgerAccount({ tenantId, name, currency, normalSide }) {
      return withTenantTransaction(app, tenantId, async (client) => {
        const res = await client.query<{ id: string }>(
          `INSERT INTO ledger_accounts (tenant_id, name, currency, normal_side)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [tenantId, name, currency, normalSide]
        );
        return res.rows[0]!.id;
      });
    },

    async close() {
      await Promise.all([
        admin.end(),
        app.end(),
        worker.end(),
        relay.end(),
        inbox.end(),
        auth.end(),
        webhook.end(),
      ]);
    },
  };
}
