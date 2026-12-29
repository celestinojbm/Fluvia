import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenantTransaction } from '@fluvia/db';
import { createTestContext, type TestContext } from '@fluvia/db/testing';
import { ZodError } from 'zod';
import {
  CreateMerchantSchema,
  IdentityService,
  MerchantOnboardingAlreadyCompletedError,
  MerchantOnboardingBlockedError,
} from '../src/index.js';

/**
 * #86 — RIF del comercio venezolano contra PG real (migración 0072).
 *
 * RIF de prueba: `J-07013380-5` y `J-00002961-0` (bancos públicos) y un RIF
 * `G` válido calculado para el test. Cada test usa su propio tenant.
 */

let ctx: TestContext;
let service: IdentityService;

const RIF_A = 'J070133805'; // J-07013380-5
const RIF_B = 'J000029610'; // J-00002961-0
const RIF_GOV = 'G200003030'; // G-20000303-0
const AUDIT = { actorType: 'user' as const, actorId: randomUUID(), authMethod: 'session' as const };

beforeAll(async () => {
  ctx = await createTestContext();
  service = new IdentityService(ctx.app);
}, 30_000);

afterAll(async () => {
  await ctx.close();
});

const uniq = () => randomUUID().slice(0, 8);

async function sqlstate(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (err) {
    return (err as { code?: string }).code;
  }
  throw new Error('expected the query to fail');
}

/** Comercio VE legado (anterior a 0072): sin RIF. Solo se puede sembrar
 *  saltándose los triggers, como los datos que ya existían al migrar. */
async function insertLegacyVeMerchant(tenantId: string): Promise<string> {
  const c = await ctx.admin.connect();
  try {
    await c.query('BEGIN');
    await c.query("SET LOCAL session_replication_role = 'replica'");
    const res = await c.query<{ id: string }>(
      `INSERT INTO merchants (tenant_id, name, country, default_currency, state_affiliation)
       VALUES ($1, $2, 'VE', 'USD', 'none') RETURNING id`,
      [tenantId, `Legado VE ${uniq()}`]
    );
    await c.query('COMMIT');
    return res.rows[0]!.id;
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  } finally {
    c.release();
  }
}

describe('schema de alta: RIF', () => {
  const base = { name: 'Tienda', stateAffiliation: 'none' as const };

  it('VE sin RIF → error en taxId', () => {
    const r = CreateMerchantSchema.safeParse({ ...base, country: 'VE', defaultCurrency: 'USD' });
    expect(r.success).toBe(false);
    expect(r.error!.issues.map((i) => i.path.join('.'))).toContain('taxId');
  });

  it('RIF en un país que no es VE → error (no se guarda lo que no se sabe validar)', () => {
    const r = CreateMerchantSchema.safeParse({ ...base, taxId: 'J-07013380-5' });
    expect(r.success).toBe(false);
    expect(r.error!.issues.map((i) => i.path.join('.'))).toContain('taxId');
  });

  it('dígito verificador incorrecto → error', () => {
    const r = CreateMerchantSchema.safeParse({
      ...base,
      country: 'VE',
      defaultCurrency: 'USD',
      taxId: 'J-07013380-4',
    });
    expect(r.success).toBe(false);
  });

  it('normaliza a la forma canónica y volver a parsear la salida da lo mismo', () => {
    const once = CreateMerchantSchema.parse({
      ...base,
      country: 'VE',
      defaultCurrency: 'USD',
      taxId: 'j-7013380-5',
    });
    expect(once.taxId).toBe(RIF_A);
    expect(CreateMerchantSchema.parse(once)).toEqual(once);
  });

  it('sin RIF y fuera de VE el resultado no cambia (no aparece la clave)', () => {
    expect(CreateMerchantSchema.parse(base)).not.toHaveProperty('taxId');
  });
});

describe('alta de comercio VE con RIF', () => {
  it('se guarda canónico, sale en el DTO y queda en la auditoría del alta', async () => {
    const org = await ctx.createTenant();
    const m = await service.createMerchant(
      org,
      {
        name: `Bodega ${uniq()}`,
        stateAffiliation: 'none',
        country: 'VE',
        defaultCurrency: 'USD',
        taxId: 'J-07013380-5',
      },
      AUDIT
    );
    expect(m.taxId).toBe(RIF_A);
    expect((await service.getMerchant(org, m.id)).taxId).toBe(RIF_A);
    expect((await service.listMerchants(org)).map((x) => x.taxId)).toEqual([RIF_A]);

    const audit = await ctx.admin.query<{ after: { taxId?: string } }>(
      `SELECT after_summary AS after FROM audit_events
       WHERE action = 'merchant.created' AND resource_id = $1`,
      [m.id]
    );
    expect(audit.rows[0]!.after.taxId).toBe(RIF_A);
  });

  it('un comercio fuera de VE sigue igual: taxId null', async () => {
    const org = await ctx.createTenant();
    const m = await service.createMerchant(org, { name: `CO ${uniq()}`, stateAffiliation: 'none' });
    expect(m.country).toBe('CO');
    expect(m.taxId).toBeNull();
  });

  it('el mismo RIF en dos comercios se permite (sucursales; sin unicidad)', async () => {
    const org = await ctx.createTenant();
    for (const name of [`Sucursal A ${uniq()}`, `Sucursal B ${uniq()}`]) {
      const m = await service.createMerchant(org, {
        name,
        stateAffiliation: 'none',
        country: 'VE',
        defaultCurrency: 'USD',
        taxId: RIF_B,
      });
      expect(m.taxId).toBe(RIF_B);
    }
  });

  it('onboarding: replay con el RIF escrito de otra forma; otro RIF → ya completado', async () => {
    const org = await ctx.createTenant();
    const payload = {
      name: `Onboarding VE ${uniq()}`,
      stateAffiliation: 'none' as const,
      country: 'VE',
      defaultCurrency: 'USD' as const,
    };
    const first = await service.ensureMerchantForOnboarding(
      org,
      { ...payload, taxId: 'J-07013380-5' },
      AUDIT
    );
    expect(first.replayed).toBe(false);
    expect(first.merchant.taxId).toBe(RIF_A);

    const again = await service.ensureMerchantForOnboarding(
      org,
      { ...payload, taxId: RIF_A },
      AUDIT
    );
    expect(again).toEqual({ merchant: first.merchant, replayed: true });

    await expect(
      service.ensureMerchantForOnboarding(org, { ...payload, taxId: RIF_B }, AUDIT)
    ).rejects.toBeInstanceOf(MerchantOnboardingAlreadyCompletedError);
  });

  it('el servicio rechaza VE sin RIF antes de tocar la base', async () => {
    const org = await ctx.createTenant();
    await expect(
      service.createMerchant(org, {
        name: `Sin RIF ${uniq()}`,
        stateAffiliation: 'none',
        country: 'VE',
        defaultCurrency: 'USD',
      })
    ).rejects.toBeInstanceOf(ZodError);
  });
});

describe('el motor hace cumplir el RIF (sin pasar por el servicio)', () => {
  it('INSERT directo (incluso admin) de un comercio VE sin RIF → FV455', async () => {
    const org = await ctx.createTenant();
    const code = await sqlstate(
      ctx.admin.query(
        `INSERT INTO merchants (tenant_id, name, country, default_currency, state_affiliation)
         VALUES ($1, $2, 'VE', 'USD', 'none')`,
        [org, `Directo ${uniq()}`]
      )
    );
    expect(code).toBe('FV455');
  });

  it.each([
    ['dígito verificador incorrecto', 'VE', 'J070133804'],
    ['forma no canónica (con guiones)', 'VE', 'J-07013380-5'],
    ['minúsculas', 'VE', 'j070133805'],
    ['RIF en un comercio CO', 'CO', RIF_A],
  ])('%s → CHECK (23514)', async (_label, country, taxId) => {
    const org = await ctx.createTenant();
    const code = await sqlstate(
      ctx.admin.query(
        `INSERT INTO merchants (tenant_id, name, country, default_currency, state_affiliation, tax_id)
         VALUES ($1, $2, $3, 'USD', 'none', $4)`,
        [org, `Check ${uniq()}`, country, taxId]
      )
    );
    expect(code).toBe('23514');
  });

  it('el rol de runtime no puede cambiar el RIF, pero sí renombrar el comercio', async () => {
    const org = await ctx.createTenant();
    const m = await service.createMerchant(org, {
      name: `Runtime ${uniq()}`,
      stateAffiliation: 'none',
      country: 'VE',
      defaultCurrency: 'USD',
      taxId: RIF_A,
    });
    const code = await sqlstate(
      withTenantTransaction(ctx.app, org, (c) =>
        c.query('UPDATE merchants SET tax_id = $2 WHERE id = $1', [m.id, RIF_B])
      )
    );
    expect(code).toBe('42501');

    const renamed = await service.updateMerchant(org, m.id, { name: `Renombrado ${uniq()}` });
    expect(renamed.taxId).toBe(RIF_A);
  });

  it('comercio VE legado sin RIF: sigue operando; la plataforma le pone el RIF; no se puede quitar', async () => {
    const org = await ctx.createTenant();
    const id = await insertLegacyVeMerchant(org);

    // Un UPDATE ajeno al RIF no lo rompe (la regla solo mira altas).
    const renamed = await service.updateMerchant(org, id, { name: `Legado renombrado ${uniq()}` });
    expect(renamed.taxId).toBeNull();

    // El runtime tampoco puede ponérselo: es plano de plataforma.
    expect(
      await sqlstate(
        withTenantTransaction(ctx.app, org, (c) =>
          c.query('UPDATE merchants SET tax_id = $2 WHERE id = $1', [id, RIF_A])
        )
      )
    ).toBe('42501');

    await ctx.admin.query('UPDATE merchants SET tax_id = $2 WHERE id = $1', [id, RIF_A]);
    expect((await service.getMerchant(org, id)).taxId).toBe(RIF_A);

    expect(
      await sqlstate(ctx.admin.query('UPDATE merchants SET tax_id = NULL WHERE id = $1', [id]))
    ).toBe('FV455');
  });
});

describe('cruce con #92: RIF `G` (ente gubernamental)', () => {
  it('declarar `none` con un RIF G no sirve: el alta se rechaza (FV452) y no queda nada', async () => {
    const org = await ctx.createTenant();
    const input = {
      name: `Ente ${uniq()}`,
      stateAffiliation: 'none' as const,
      country: 'VE',
      defaultCurrency: 'USD' as const,
      taxId: 'G-20000303-0',
    };
    await expect(service.createMerchant(org, input, AUDIT)).rejects.toBeInstanceOf(
      MerchantOnboardingBlockedError
    );
    await expect(service.ensureMerchantForOnboarding(org, input, AUDIT)).rejects.toBeInstanceOf(
      MerchantOnboardingBlockedError
    );
    const rows = await ctx.admin.query('SELECT 1 FROM merchants WHERE tenant_id = $1', [org]);
    expect(rows.rowCount).toBe(0);
    const audits = await ctx.admin.query(
      `SELECT 1 FROM audit_events WHERE tenant_id = $1 AND action = 'merchant.created'`,
      [org]
    );
    expect(audits.rowCount).toBe(0);
  });

  it('un comercio congelado con RIF G no se puede descongelar; ponerle un RIF G a uno activo tampoco', async () => {
    const org = await ctx.createTenant();
    const frozen = await ctx.admin.query<{ id: string }>(
      `INSERT INTO merchants (tenant_id, name, country, default_currency, state_affiliation, tax_id, status)
       VALUES ($1, $2, 'VE', 'USD', 'none', $3, 'frozen') RETURNING id`,
      [org, `Congelado G ${uniq()}`, RIF_GOV]
    );
    const frozenId = frozen.rows[0]!.id;
    expect(
      await sqlstate(
        ctx.admin.query(`UPDATE merchants SET status = 'active' WHERE id = $1`, [frozenId])
      )
    ).toBe('FV452');

    const active = await service.createMerchant(org, {
      name: `Activo ${uniq()}`,
      stateAffiliation: 'none',
      country: 'VE',
      defaultCurrency: 'USD',
      taxId: RIF_A,
    });
    expect(
      await sqlstate(
        ctx.admin.query('UPDATE merchants SET tax_id = $2 WHERE id = $1', [active.id, RIF_GOV])
      )
    ).toBe('FV452');
  });
});
