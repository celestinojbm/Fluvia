import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { dbUrlsFromEnv } from '@fluvia/db';
import { createTestContext, type TestContext } from '@fluvia/db/testing';
import { IdentityService, MerchantRiskAdmin } from '../src/index.js';

/**
 * #92 / #108 — columnas protegidas de `merchants` decididas por PRIVILEGIO, no
 * por nombre de login (migración 0074).
 *
 * 0069 reconocía al runtime por `session_user IN ('fluvia_app', …)`. Un login con
 * otro nombre que hereda de `fluvia_app` (el patrón normal en cloud) o un
 * `SET ROLE fluvia_app` desde otro login quedaban fuera: podían descongelar el
 * comercio y sacarlo de VE (esquivando el kill switch por país, #91).
 *
 * Los roles de prueba se crean dentro de una transacción del pool admin y se
 * revierten con ella, salvo el login real, que se borra en `finally`.
 */

let ctx: TestContext;
let service: IdentityService;
let admin: MerchantRiskAdmin;
const OPS = randomUUID();

beforeAll(async () => {
  ctx = await createTestContext();
  service = new IdentityService(ctx.app);
  admin = new MerchantRiskAdmin(ctx.admin);
}, 30_000);

afterAll(async () => {
  await ctx.close();
});

const uniq = () => randomUUID().replace(/-/g, '').slice(0, 10);

/** Las cuatro escrituras que solo le tocan a la plataforma. */
function protectedWrites(merchantId: string, otherTenant: string) {
  return [
    ['descongelar', `UPDATE merchants SET status = 'active' WHERE id = $1`, [merchantId]],
    ['mudarse de VE', `UPDATE merchants SET country = 'CO' WHERE id = $1`, [merchantId]],
    [
      'borrar la declaración',
      `UPDATE merchants SET state_affiliation = NULL WHERE id = $1`,
      [merchantId],
    ],
    [
      'cambiar de tenant',
      `UPDATE merchants SET tenant_id = $2 WHERE id = $1`,
      [merchantId, otherTenant],
    ],
  ] as const;
}

/**
 * Comercio VE congelado por la plataforma: el escenario que hay que defender.
 *
 * Se da de alta en CO y la plataforma lo pasa a VE (un comercio VE «legado»):
 * con #115 (0072) el alta VE exige RIF y el schema es `.strict()`, así que un
 * alta VE directa no sirve con y sin #115 a la vez. Este camino sí.
 */
async function frozenVeMerchant() {
  const org = await ctx.createTenant();
  const other = await ctx.createTenant();
  const m = await service.createMerchant(org, {
    name: `Protegido ${uniq()}`,
    country: 'CO',
    stateAffiliation: 'none',
  });
  await ctx.admin.query(`UPDATE merchants SET country = 'VE' WHERE id = $1`, [m.id]);
  await admin.freeze({ merchantId: m.id, reason: 'Revisión de sanciones', actorId: OPS });
  return { org, other, m };
}

async function merchantRow(id: string) {
  const res = await ctx.admin.query<{
    status: string;
    country: string;
    state_affiliation: string | null;
  }>(`SELECT status, country, state_affiliation FROM merchants WHERE id = $1`, [id]);
  return res.rows[0];
}

/**
 * Ejecuta `fn` en una transacción del pool admin que antes crea `setup` y hace
 * `SET LOCAL ROLE`. Todo (roles incluidos) se revierte al final.
 */
async function asRole<T>(
  setup: (role: string) => string[],
  tenantId: string,
  fn: (c: pg.PoolClient) => Promise<T>
): Promise<T> {
  const role = `mpc_${uniq()}`;
  const client = await ctx.admin.connect();
  try {
    await client.query('BEGIN');
    for (const sql of setup(role)) await client.query(sql);
    await client.query(`SET LOCAL ROLE ${role}`);
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    return await fn(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

/** Ejecuta cada escritura en su propio SAVEPOINT y devuelve el SQLSTATE (o 'ok'). */
async function outcomes(c: pg.PoolClient, writes: ReturnType<typeof protectedWrites>) {
  const out: Record<string, string> = {};
  for (const [label, sql, params] of writes) {
    await c.query('SAVEPOINT w');
    try {
      await c.query(sql, [...params]);
      out[label] = 'ok';
    } catch (err) {
      out[label] = (err as { code?: string }).code ?? String(err);
    } finally {
      await c.query('ROLLBACK TO SAVEPOINT w');
    }
  }
  return out;
}

const ALL_DENIED = {
  descongelar: '42501',
  'mudarse de VE': '42501',
  'borrar la declaración': '42501',
  'cambiar de tenant': '42501',
};

describe('0074: un login que HEREDA de fluvia_app sigue siendo runtime', () => {
  it('login real con otro nombre (patrón cloud): 42501 en las cuatro columnas; renombrar sí puede', async () => {
    const { org, other, m } = await frozenVeMerchant();
    const login = `mpc_login_${uniq()}`;
    const password = randomBytes(18).toString('hex');
    await ctx.admin.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE fluvia_app`);
    const url = new URL(dbUrlsFromEnv().app);
    url.username = login;
    url.password = password;
    const pool = new pg.Pool({ connectionString: url.toString(), max: 1 });
    try {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [org]);
        expect(await outcomes(client, protectedWrites(m.id, other))).toEqual(ALL_DENIED);

        // Lo que sí le corresponde no se bloquea de más.
        const renamed = await client.query<{ name: string }>(
          `UPDATE merchants SET name = name || ' Bis' WHERE id = $1 RETURNING name`,
          [m.id]
        );
        expect(renamed.rows[0]?.name).toBe(`${m.name} Bis`);
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
      await ctx.admin.query(`DROP ROLE ${login}`);
    }
    expect(await merchantRow(m.id)).toMatchObject({
      status: 'frozen',
      country: 'VE',
      state_affiliation: 'none',
    });
  });

  it('miembro NOINHERIT que hace SET ROLE fluvia_app: también 42501', async () => {
    const { org, other, m } = await frozenVeMerchant();
    const out = await asRole(
      (r) => [`CREATE ROLE ${r} NOLOGIN NOINHERIT IN ROLE fluvia_app`],
      org,
      async (c) => {
        await c.query('SET LOCAL ROLE fluvia_app');
        return outcomes(c, protectedWrites(m.id, other));
      }
    );
    expect(out).toEqual(ALL_DENIED);
  });

  it('SET ROLE fluvia_app desde el login admin escribe como runtime: 42501 (0069 lo dejaba pasar)', async () => {
    const { org, other, m } = await frozenVeMerchant();
    const client = await ctx.admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE fluvia_app');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [org]);
      expect(await outcomes(client, protectedWrites(m.id, other))).toEqual(ALL_DENIED);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('0074: falla CERRADO para cualquier rol que no sea plataforma', () => {
  it('un rol sin relación con fluvia_* pero con UPDATE directo sobre merchants: 42501', async () => {
    const { org, other, m } = await frozenVeMerchant();
    const out = await asRole(
      (r) => [`CREATE ROLE ${r} NOLOGIN`, `GRANT SELECT, UPDATE ON merchants TO ${r}`],
      org,
      (c) => outcomes(c, protectedWrites(m.id, other))
    );
    expect(out).toEqual(ALL_DENIED);
  });

  it('un rol que hereda los privilegios del DUEÑO de la tabla es plataforma (login admin en cloud)', async () => {
    const { org, m } = await frozenVeMerchant();
    const owner = await ctx.admin.query<{ owner: string }>(
      `SELECT relowner::regrole::text AS owner FROM pg_class WHERE oid = 'merchants'::regclass`
    );
    const ownerRole = owner.rows[0]!.owner;
    const res = await asRole(
      (r) => [`CREATE ROLE ${r} NOLOGIN`, `GRANT ${ownerRole} TO ${r}`],
      org,
      async (c) => {
        const rolsuper = await c.query<{ s: boolean }>(
          `SELECT rolsuper AS s FROM pg_roles WHERE rolname = current_user`
        );
        // El caso que importa es un NO superusuario con privilegios de dueño.
        expect(rolsuper.rows[0]?.s).toBe(false);
        return c.query<{ status: string }>(
          `UPDATE merchants SET status = 'active' WHERE id = $1 RETURNING status`,
          [m.id]
        );
      }
    );
    expect(res.rows[0]?.status).toBe('active');
  });

  it('el pool admin sigue congelando y descongelando por el camino auditado', async () => {
    const { m } = await frozenVeMerchant();
    const back = await admin.unfreeze({ merchantId: m.id, reason: 'Falso positivo', actorId: OPS });
    expect(back).toMatchObject({ changed: true, merchant: { status: 'active' } });
  });

  it('sin tocar columnas protegidas, el guard no interviene (UPDATE de name/updated_at)', async () => {
    const { org, m } = await frozenVeMerchant();
    const res = await asRole(
      (r) => [`CREATE ROLE ${r} NOLOGIN IN ROLE fluvia_app`],
      org,
      (c) =>
        c.query<{ status: string }>(
          `UPDATE merchants SET updated_at = now(), status = status WHERE id = $1 RETURNING status`,
          [m.id]
        )
    );
    expect(res.rows[0]?.status).toBe('frozen');
  });
});

describe('0074: meta-tests', () => {
  it('es el PRIMER trigger BEFORE UPDATE de merchants (ve el NEW del llamador, antes que #114)', async () => {
    // tgtype: ROW=1, BEFORE=2, UPDATE=16. PG los dispara por nombre (orden C).
    const res = await ctx.admin.query<{ tgname: string }>(`
      SELECT tgname FROM pg_trigger
      WHERE tgrelid = 'merchants'::regclass AND NOT tgisinternal
        AND (tgtype & 1) = 1 AND (tgtype & 2) = 2 AND (tgtype & 16) = 16
      ORDER BY tgname COLLATE "C"
    `);
    expect(res.rows[0]?.tgname).toBe('merchants_protected_columns_guard');
  });

  it('el guard es SECURITY INVOKER (por eso ve el rol efectivo) y ningún fluvia_% tiene EXECUTE', async () => {
    const def = await ctx.admin.query<{ prosecdef: boolean }>(
      `SELECT prosecdef FROM pg_proc WHERE oid = 'fluvia_merchant_protected_columns_guard()'::regprocedure`
    );
    expect(def.rows[0]?.prosecdef).toBe(false);
    const exec = await ctx.admin.query(`
      SELECT rolname FROM pg_roles
      WHERE rolname LIKE 'fluvia\\_%'
        AND has_function_privilege(oid, 'fluvia_merchant_protected_columns_guard()', 'EXECUTE')
    `);
    expect(exec.rows).toEqual([]);
  });

  it('ningún rol de runtime tiene los privilegios del dueño de merchants (la regla se apoya en esto)', async () => {
    const res = await ctx.admin.query<{ rolname: string }>(`
      SELECT r.rolname FROM pg_roles r, pg_class c
      WHERE c.oid = 'merchants'::regclass
        AND r.rolname IN ('fluvia_app', 'fluvia_worker', 'fluvia_relay', 'fluvia_inbox', 'fluvia_auth', 'fluvia_webhook')
        AND pg_has_role(r.oid, c.relowner, 'MEMBER')
    `);
    expect(res.rows).toEqual([]);
  });

  it('el guard de 0069 ya no decide por nombre de login', async () => {
    const res = await ctx.admin.query<{ src: string }>(
      `SELECT prosrc AS src FROM pg_proc WHERE oid = 'fluvia_merchant_state_guard()'::regprocedure`
    );
    expect(res.rows[0]?.src).not.toMatch(/session_user/);
  });
});
