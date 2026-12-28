import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenantTransaction } from '@fluvia/db';
import { createTestContext, type TestContext } from '@fluvia/db/testing';
import { Money, UnknownCurrencyError } from '@fluvia/money';
import {
  FLOW_SUSPENDED_SQLSTATE,
  InstallmentPlanInvalidCustomerError,
  InstallmentPlanInvalidMerchantError,
  InstallmentPlanInvalidTermsError,
  InstallmentPlanNotFoundError,
  InstallmentPlanService,
  KillSwitchAdmin,
  MAX_INSTALLMENT_COUNT,
  MERCHANT_FROZEN_SQLSTATE,
  type CreateInstallmentPlanInput,
  type TxClient,
} from '../src/index.js';

/**
 * #93 — moneda del contrato separada de la moneda de pago, contra PG real.
 *
 * Dos capas:
 *  1. el servicio (`InstallmentPlanService`) guarda las dos monedas en el plan
 *     y en cada cuota, valida y aísla por tenant;
 *  2. el MOTOR (0081) sostiene las mismas reglas cuando se le habla por SQL
 *     directo, saltándose el servicio: cuota coherente con su plan, calendario
 *     que cuadra al COMMIT, términos inmutables, kill switch y comercio
 *     congelado.
 *
 * Las monedas de prueba son USD (contrato) y COP (pago): el motor no conoce
 * monedas concretas, solo que son dos columnas.
 */

let ctx: TestContext;
let service: InstallmentPlanService;
let killSwitches: KillSwitchAdmin;
let org: string;
let orgB: string;
let merchantId: string;
let customerId: string;
const engaged: string[] = [];
const OPS = randomUUID();

const usd = (minor: number) => Money.of(minor, 'USD');

async function newMerchant(tenantId: string): Promise<string> {
  const res = await ctx.admin.query<{ id: string }>(
    `INSERT INTO merchants (tenant_id, name) VALUES ($1, $2) RETURNING id`,
    [tenantId, `ip-shop-${randomUUID().slice(0, 8)}`]
  );
  return res.rows[0]!.id;
}

async function newCustomer(tenantId: string): Promise<string> {
  const res = await ctx.admin.query<{ id: string }>(
    `INSERT INTO customers (tenant_id, name) VALUES ($1, $2) RETURNING id`,
    [tenantId, `ip-customer-${randomUUID().slice(0, 8)}`]
  );
  return res.rows[0]!.id;
}

/** Términos válidos: USD 100,00 en 3 cuotas quincenales, pagaderas en COP. */
function terms(overrides: Partial<CreateInstallmentPlanInput> = {}): CreateInstallmentPlanInput {
  return {
    merchantId,
    customerId,
    contractAmount: usd(10_000),
    paymentCurrency: 'COP',
    installmentCount: 3,
    firstDueDate: '2027-01-15',
    intervalDays: 14,
    ...overrides,
  };
}

async function planCount(tenantId: string): Promise<number> {
  const res = await ctx.admin.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM installment_plans WHERE tenant_id = $1`,
    [tenantId]
  );
  return res.rows[0]!.n;
}

beforeAll(async () => {
  ctx = await createTestContext();
  service = new InstallmentPlanService(ctx.app);
  killSwitches = new KillSwitchAdmin(ctx.admin);
  org = await ctx.createTenant(`IP ${randomUUID().slice(0, 8)}`);
  orgB = await ctx.createTenant(`IP-B ${randomUUID().slice(0, 8)}`);
  merchantId = await newMerchant(org);
  customerId = await newCustomer(org);
}, 30_000);

afterAll(async () => {
  // Nunca dejar un corte activo para otros archivos/ejecuciones.
  for (const id of engaged) {
    await killSwitches.release({ id, reason: 'test cleanup', actorId: OPS }).catch(() => undefined);
  }
  await ctx.close();
});

describe('el servicio guarda contrato y pago como dos monedas', () => {
  it('keeps contract and payment currency separate on the plan and on every installment', async () => {
    const plan = await service.create(org, terms());

    expect(plan).toMatchObject({
      merchantId,
      customerId,
      contractCurrency: 'USD',
      contractAmount: '10000',
      paymentCurrency: 'COP',
      installmentCount: 3,
    });
    expect(plan.installments.map((i) => [i.sequence, i.dueDate, i.contractAmount])).toEqual([
      [1, '2027-01-15', '3334'],
      [2, '2027-01-29', '3333'],
      [3, '2027-02-12', '3333'],
    ]);
    for (const installment of plan.installments) {
      expect(installment.contractCurrency).toBe('USD');
      expect(installment.paymentCurrency).toBe('COP');
    }

    // Lo que quedó en la BD, leído por fuera del servicio.
    const planRow = await ctx.admin.query(
      `SELECT contract_currency, contract_amount::text, payment_currency, installment_count
       FROM installment_plans WHERE id = $1`,
      [plan.id]
    );
    expect(planRow.rows[0]).toEqual({
      contract_currency: 'USD',
      contract_amount: '10000',
      payment_currency: 'COP',
      installment_count: 3,
    });
    const rows = await ctx.admin.query(
      `SELECT sequence, due_date::text, contract_currency, contract_amount::text, payment_currency
       FROM installments WHERE plan_id = $1 ORDER BY sequence`,
      [plan.id]
    );
    expect(rows.rows).toEqual([
      {
        sequence: 1,
        due_date: '2027-01-15',
        contract_currency: 'USD',
        contract_amount: '3334',
        payment_currency: 'COP',
      },
      {
        sequence: 2,
        due_date: '2027-01-29',
        contract_currency: 'USD',
        contract_amount: '3333',
        payment_currency: 'COP',
      },
      {
        sequence: 3,
        due_date: '2027-02-12',
        contract_currency: 'USD',
        contract_amount: '3333',
        payment_currency: 'COP',
      },
    ]);
  });

  it('the installments always add up to the contract amount', async () => {
    const plan = await service.create(
      org,
      terms({ contractAmount: usd(100_001), installmentCount: 7 })
    );
    const sum = plan.installments.reduce((acc, i) => acc + BigInt(i.contractAmount), 0n);
    expect(sum).toBe(100_001n);
    expect(plan.installments).toHaveLength(7);
  });

  it('a single-currency plan still stores both columns: nothing is inferred', async () => {
    const plan = await service.create(org, terms({ paymentCurrency: 'USD' }));
    expect(plan.contractCurrency).toBe('USD');
    expect(plan.paymentCurrency).toBe('USD');
    expect(plan.installments.every((i) => i.paymentCurrency === 'USD')).toBe(true);
  });

  it('the two currencies are not interchangeable: swapping them is a different contract', async () => {
    const usdPaidInCop = await service.create(org, terms());
    const copPaidInUsd = await service.create(
      org,
      terms({ contractAmount: Money.of(40_000_000, 'COP'), paymentCurrency: 'USD' })
    );
    expect([usdPaidInCop.contractCurrency, usdPaidInCop.paymentCurrency]).toEqual(['USD', 'COP']);
    expect([copPaidInUsd.contractCurrency, copPaidInUsd.paymentCurrency]).toEqual(['COP', 'USD']);
    // El monto de cada cuota va SIEMPRE en la moneda del contrato.
    expect(copPaidInUsd.installments[0]).toMatchObject({
      contractCurrency: 'COP',
      contractAmount: '13333334',
      paymentCurrency: 'USD',
    });
  });

  it('composes inside a caller transaction (createIn) and commits atomically', async () => {
    const plan = await withTenantTransaction(ctx.app, org, (c) =>
      service.createIn(c, org, terms())
    );
    expect((await service.get(org, plan.id)).installments).toHaveLength(3);

    // Si la transacción del caller aborta, no queda ni plan ni cuotas.
    const before = await planCount(org);
    await expect(
      withTenantTransaction(ctx.app, org, async (c) => {
        await service.createIn(c, org, terms());
        throw new Error('caller aborts');
      })
    ).rejects.toThrow('caller aborts');
    expect(await planCount(org)).toBe(before);
  });
});

describe('validación del servicio', () => {
  it('rejects an unknown payment currency before writing anything', async () => {
    const before = await planCount(org);
    await expect(service.create(org, terms({ paymentCurrency: 'ZZZ' }))).rejects.toThrow(
      UnknownCurrencyError
    );
    await expect(service.create(org, terms({ paymentCurrency: 'usd' }))).rejects.toThrow(
      UnknownCurrencyError
    );
    await expect(service.create(org, terms({ paymentCurrency: '' }))).rejects.toThrow(
      UnknownCurrencyError
    );
    expect(await planCount(org)).toBe(before);
  });

  it('rejects invalid terms with a typed error and writes nothing', async () => {
    const before = await planCount(org);
    const invalid: Partial<CreateInstallmentPlanInput>[] = [
      { installmentCount: 0 },
      { installmentCount: MAX_INSTALLMENT_COUNT + 1 },
      { installmentCount: 2.5 },
      { intervalDays: 0 },
      { firstDueDate: '2027-02-30' },
      { contractAmount: usd(0) },
      { contractAmount: usd(2) }, // 2 centavos no alcanzan para 3 cuotas
    ];
    for (const override of invalid) {
      await expect(
        service.create(org, terms(override)),
        JSON.stringify(Object.keys(override))
      ).rejects.toThrow(InstallmentPlanInvalidTermsError);
    }
    expect(await planCount(org)).toBe(before);
  });

  it('rejects a merchant that is missing or belongs to another tenant', async () => {
    const foreignMerchant = await newMerchant(orgB);
    await expect(service.create(org, terms({ merchantId: foreignMerchant }))).rejects.toThrow(
      InstallmentPlanInvalidMerchantError
    );
    await expect(service.create(org, terms({ merchantId: randomUUID() }))).rejects.toThrow(
      InstallmentPlanInvalidMerchantError
    );
  });

  it('rejects a customer that is missing, soft-deleted or belongs to another tenant', async () => {
    const foreignCustomer = await newCustomer(orgB);
    await expect(service.create(org, terms({ customerId: foreignCustomer }))).rejects.toThrow(
      InstallmentPlanInvalidCustomerError
    );
    await expect(service.create(org, terms({ customerId: randomUUID() }))).rejects.toThrow(
      InstallmentPlanInvalidCustomerError
    );

    const gone = await newCustomer(org);
    await ctx.admin.query(`UPDATE customers SET deleted_at = now() WHERE id = $1`, [gone]);
    await expect(service.create(org, terms({ customerId: gone }))).rejects.toThrow(
      InstallmentPlanInvalidCustomerError
    );
  });
});

describe('lectura aislada por tenant', () => {
  it('get returns the plan with its installments in order; list is tenant-scoped', async () => {
    const plan = await service.create(org, terms({ installmentCount: 4 }));

    const read = await service.get(org, plan.id);
    expect(read).toEqual(plan);
    expect(read.installments.map((i) => i.sequence)).toEqual([1, 2, 3, 4]);

    const listed = (await service.list(org, 100)).find((p) => p.id === plan.id);
    expect(listed).toEqual(plan);
    expect((await service.list(orgB, 100)).some((p) => p.id === plan.id)).toBe(false);
  });

  it('get on a foreign or missing plan is not found', async () => {
    const plan = await service.create(org, terms());
    await expect(service.get(orgB, plan.id)).rejects.toThrow(InstallmentPlanNotFoundError);
    await expect(service.get(org, randomUUID())).rejects.toThrow(InstallmentPlanNotFoundError);
  });

  it('another tenant sees neither the plan nor its installments', async () => {
    const plan = await service.create(org, terms());
    const seen = await withTenantTransaction(ctx.app, orgB, async (c) => {
      const plans = await c.query(`SELECT 1 FROM installment_plans WHERE id = $1`, [plan.id]);
      const rows = await c.query(`SELECT 1 FROM installments WHERE plan_id = $1`, [plan.id]);
      return [plans.rowCount, rows.rowCount];
    });
    expect(seen).toEqual([0, 0]);
  });
});

// ---------------------------------------------------------------------------
// El motor, saltándose el servicio
// ---------------------------------------------------------------------------

interface RawInstallment {
  sequence: number;
  dueDate: string;
  amount: number;
  contractCurrency?: string;
  paymentCurrency?: string;
}

interface RawPlan {
  contractCurrency?: string;
  contractAmount?: number;
  paymentCurrency?: string;
  installmentCount: number;
  installments: RawInstallment[];
}

async function insertRawPlan(c: TxClient, tenantId: string, raw: RawPlan): Promise<string> {
  const contractCurrency = raw.contractCurrency ?? 'USD';
  const paymentCurrency = raw.paymentCurrency ?? 'COP';
  const plan = await c.query<{ id: string }>(
    `INSERT INTO installment_plans
       (tenant_id, merchant_id, customer_id, contract_currency, contract_amount,
        payment_currency, installment_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [
      tenantId,
      merchantId,
      customerId,
      contractCurrency,
      raw.contractAmount ?? 10_000,
      paymentCurrency,
      raw.installmentCount,
    ]
  );
  const planId = plan.rows[0]!.id;
  for (const i of raw.installments) {
    await insertRawInstallment(c, tenantId, planId, {
      contractCurrency,
      paymentCurrency,
      ...i,
    });
  }
  return planId;
}

async function insertRawInstallment(
  c: TxClient,
  tenantId: string,
  planId: string,
  i: RawInstallment
): Promise<void> {
  await c.query(
    `INSERT INTO installments
       (tenant_id, plan_id, sequence, due_date, contract_currency, contract_amount,
        payment_currency)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      tenantId,
      planId,
      i.sequence,
      i.dueDate,
      i.contractCurrency ?? 'USD',
      i.amount,
      i.paymentCurrency ?? 'COP',
    ]
  );
}

/** Dos cuotas válidas de USD 50,00: la base que cada caso tuerce en un punto. */
const twoHalves: RawInstallment[] = [
  { sequence: 1, dueDate: '2027-03-01', amount: 5_000 },
  { sequence: 2, dueDate: '2027-03-15', amount: 5_000 },
];

const asApp = <T>(fn: (c: TxClient) => Promise<T>) => withTenantTransaction(ctx.app, org, fn);

async function dbError(p: Promise<unknown>): Promise<{ code?: string; message: string }> {
  const err = await p.then(
    () => null,
    (e: unknown) => e
  );
  expect(err, 'expected the engine to reject').not.toBeNull();
  return err as { code?: string; message: string };
}

describe('el motor: la cuota no puede contradecir a su plan (0081)', () => {
  it('a hand-written plan that follows the rules commits (anti-vacuidad)', async () => {
    const planId = await asApp((c) =>
      insertRawPlan(c, org, { installmentCount: 2, installments: twoHalves })
    );
    expect((await service.get(org, planId)).installments).toHaveLength(2);
  });

  it('rejects an installment in a different CONTRACT currency than its plan', async () => {
    const before = await planCount(org);
    const err = await dbError(
      asApp((c) =>
        insertRawPlan(c, org, {
          installmentCount: 2,
          installments: [twoHalves[0]!, { ...twoHalves[1]!, contractCurrency: 'COP' }],
        })
      )
    );
    expect(err.code).toBe('23503');
    expect(err.message).toContain('installments_plan_terms_fk');
    expect(await planCount(org)).toBe(before);
  });

  it('rejects an installment in a different PAYMENT currency than its plan', async () => {
    const err = await dbError(
      asApp((c) =>
        insertRawPlan(c, org, {
          installmentCount: 2,
          installments: [twoHalves[0]!, { ...twoHalves[1]!, paymentCurrency: 'USD' }],
        })
      )
    );
    expect(err.code).toBe('23503');
    expect(err.message).toContain('installments_plan_terms_fk');
  });

  it('rejects a payment currency smuggled into the contract column and vice versa', async () => {
    // Plan USD→COP; una cuota con las dos monedas invertidas (COP→USD).
    const err = await dbError(
      asApp((c) =>
        insertRawPlan(c, org, {
          installmentCount: 2,
          installments: [
            twoHalves[0]!,
            { ...twoHalves[1]!, contractCurrency: 'COP', paymentCurrency: 'USD' },
          ],
        })
      )
    );
    expect(err.code).toBe('23503');
  });

  it('rejects malformed currency codes and non-positive amounts (CHECK)', async () => {
    for (const raw of [
      { contractCurrency: 'usd' },
      { paymentCurrency: 'CO' },
      { paymentCurrency: 'cop' },
      { contractAmount: 0 },
      { contractAmount: -10_000 },
    ]) {
      const err = await dbError(
        asApp((c) => insertRawPlan(c, org, { installmentCount: 2, installments: [], ...raw }))
      );
      expect(err.code, JSON.stringify(raw)).toBe('23514');
    }
    const zeroInstallment = await dbError(
      asApp((c) =>
        insertRawPlan(c, org, {
          installmentCount: 2,
          installments: [
            { sequence: 1, dueDate: '2027-03-01', amount: 10_000 },
            { sequence: 2, dueDate: '2027-03-15', amount: 0 },
          ],
        })
      )
    );
    expect(zeroInstallment.code).toBe('23514');
  });

  it('rejects more installments than the technical cap', async () => {
    const err = await dbError(
      asApp((c) =>
        insertRawPlan(c, org, { installmentCount: MAX_INSTALLMENT_COUNT + 1, installments: [] })
      )
    );
    expect(err.code).toBe('23514');
  });
});

describe('el motor: el calendario cuadra al COMMIT (0081)', () => {
  async function expectScheduleRejected(raw: RawPlan, detail: RegExp): Promise<void> {
    const before = await planCount(org);
    const err = await dbError(asApp((c) => insertRawPlan(c, org, raw)));
    expect(err.code).toBe('23514');
    expect(err.message).toMatch(/FLUVIA_INSTALLMENT_SCHEDULE/);
    expect(err.message).toMatch(detail);
    // Atómico: ni el plan ni las cuotas sobreviven.
    expect(await planCount(org)).toBe(before);
  }

  it('a plan without installments does not commit', async () => {
    await expectScheduleRejected(
      { installmentCount: 2, installments: [] },
      /has 0 installments .* expected exactly 1\.\.2/
    );
  });

  it('fewer installments than installment_count do not commit', async () => {
    await expectScheduleRejected(
      { installmentCount: 3, installments: twoHalves },
      /has 2 installments .* expected exactly 1\.\.3/
    );
  });

  it('more installments than installment_count do not commit', async () => {
    await expectScheduleRejected(
      {
        installmentCount: 1,
        installments: twoHalves,
      },
      /has 2 installments .* expected exactly 1\.\.1/
    );
  });

  it('a gap in the numbering does not commit (1, 3 is not 1..2)', async () => {
    await expectScheduleRejected(
      {
        installmentCount: 2,
        installments: [twoHalves[0]!, { ...twoHalves[1]!, sequence: 3 }],
      },
      /highest sequence 3/
    );
  });

  it('installments that add up to LESS than the contract amount do not commit', async () => {
    await expectScheduleRejected(
      {
        installmentCount: 2,
        installments: [twoHalves[0]!, { ...twoHalves[1]!, amount: 4_999 }],
      },
      /add up to 9999 but the contract amount is 10000/
    );
  });

  it('installments that add up to MORE than the contract amount do not commit', async () => {
    // Una unidad menor de más es un cargo al cliente que nadie pactó.
    await expectScheduleRejected(
      {
        installmentCount: 2,
        installments: [twoHalves[0]!, { ...twoHalves[1]!, amount: 5_001 }],
      },
      /add up to 10001 but the contract amount is 10000/
    );
  });

  it('due dates that repeat or go backwards do not commit', async () => {
    await expectScheduleRejected(
      {
        installmentCount: 2,
        installments: [twoHalves[0]!, { ...twoHalves[1]!, dueDate: '2027-03-01' }],
      },
      /not strictly increasing/
    );
    await expectScheduleRejected(
      {
        installmentCount: 2,
        installments: [twoHalves[0]!, { ...twoHalves[1]!, dueDate: '2027-02-01' }],
      },
      /not strictly increasing/
    );
  });

  it('two installments cannot share a sequence number', async () => {
    const err = await dbError(
      asApp((c) =>
        insertRawPlan(c, org, {
          installmentCount: 2,
          installments: [twoHalves[0]!, { ...twoHalves[1]!, sequence: 1 }],
        })
      )
    );
    expect(err.code).toBe('23505');
  });

  it('an installment cannot be appended later to a committed plan', async () => {
    const plan = await service.create(org, terms());
    const err = await dbError(
      asApp((c) =>
        insertRawInstallment(c, org, plan.id, {
          sequence: 4,
          dueDate: '2027-06-01',
          amount: 1,
        })
      )
    );
    expect(err.code).toBe('23514');
    expect(err.message).toMatch(/FLUVIA_INSTALLMENT_SCHEDULE/);
    expect((await service.get(org, plan.id)).installments).toHaveLength(3);
  });

  it('the check also binds the superuser (no bypass by role)', async () => {
    const client = await ctx.admin.connect();
    try {
      await client.query('BEGIN');
      await insertRawPlan(client, org, { installmentCount: 2, installments: [twoHalves[0]!] });
      const err = await dbError(client.query('COMMIT'));
      expect(err.message).toMatch(/FLUVIA_INSTALLMENT_SCHEDULE/);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });
});

describe('el motor: términos inmutables y aislamiento (0081)', () => {
  it('the app role has no UPDATE privilege on plans or installments', async () => {
    const plan = await service.create(org, terms());
    for (const sql of [
      `UPDATE installment_plans SET payment_currency = 'USD' WHERE id = $1`,
      `UPDATE installments SET payment_currency = 'USD' WHERE plan_id = $1`,
    ]) {
      const err = await dbError(asApp((c) => c.query(sql, [plan.id])));
      expect(err.code, sql).toBe('42501');
    }
  });

  it('privileges: only fluvia_app reaches the tables, with SELECT and INSERT and nothing else', async () => {
    // Descubierto en pg_catalog: un rol nuevo o un GRANT de más rompe el test.
    const grants = await ctx.admin.query<{ grant: string }>(`
      SELECT r.rolname || ' ' || t.tbl || ' ' || p.privilege AS grant
      FROM pg_roles r
      CROSS JOIN unnest(ARRAY['installment_plans', 'installments']) AS t(tbl)
      CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p(privilege)
      WHERE r.rolname LIKE 'fluvia\\_%'
        AND has_table_privilege(r.oid, t.tbl, p.privilege)
    `);
    expect(grants.rows.map((r) => r.grant).sort()).toEqual(
      [
        'fluvia_app installment_plans INSERT',
        'fluvia_app installment_plans SELECT',
        'fluvia_app installments INSERT',
        'fluvia_app installments SELECT',
      ].sort()
    );

    // El guard de cumplimiento es SECURITY DEFINER: solo lo invoca el trigger.
    const execs = await ctx.admin.query(`
      SELECT r.rolname
      FROM pg_roles r
      WHERE r.rolname LIKE 'fluvia\\_%'
        AND has_function_privilege(r.oid, 'fluvia_installment_plan_flow_guard()', 'EXECUTE')
    `);
    expect(execs.rows).toEqual([]);
  });

  it('not even the admin role can re-denominate a signed plan', async () => {
    const plan = await service.create(org, terms());
    const statements = [
      `UPDATE installment_plans SET contract_currency = 'COP' WHERE id = $1`,
      `UPDATE installment_plans SET payment_currency = 'USD' WHERE id = $1`,
      `UPDATE installment_plans SET contract_amount = contract_amount + 1 WHERE id = $1`,
      `UPDATE installments SET contract_amount = contract_amount + 1 WHERE plan_id = $1`,
      `UPDATE installments SET due_date = due_date + 30 WHERE plan_id = $1`,
      `DELETE FROM installments WHERE plan_id = $1`,
      `DELETE FROM installment_plans WHERE id = $1`,
    ];
    for (const sql of statements) {
      const err = await dbError(ctx.admin.query(sql, [plan.id]));
      expect(err.message, sql).toMatch(/FLUVIA_IMMUTABLE/);
    }
    for (const table of ['installments', 'installment_plans']) {
      const err = await dbError(ctx.admin.query(`TRUNCATE ${table} CASCADE`));
      expect(err.message, table).toMatch(/FLUVIA_IMMUTABLE/);
    }
    // Intacto.
    expect(await service.get(org, plan.id)).toEqual(plan);
  });

  it('a plan cannot point across tenants to a merchant or a customer (composite FK)', async () => {
    const foreignMerchant = await newMerchant(orgB);
    const foreignCustomer = await newCustomer(orgB);
    for (const [m, cust] of [
      [foreignMerchant, customerId],
      [merchantId, foreignCustomer],
    ]) {
      // Como admin (sin RLS): la coherencia la sostiene la FK, no la política.
      const err = await dbError(
        ctx.admin.query(
          `INSERT INTO installment_plans
             (tenant_id, merchant_id, customer_id, contract_currency, contract_amount,
              payment_currency, installment_count)
           VALUES ($1, $2, $3, 'USD', 10000, 'COP', 1)`,
          [org, m, cust]
        )
      );
      expect(err.code).toBe('23503');
    }
  });

  it('a tenant cannot write an installment into the plan of another tenant', async () => {
    const plan = await service.create(org, terms());
    const extra = { sequence: 4, dueDate: '2027-06-01', amount: 1 };
    // Con el tenant ajeno en la fila: lo corta la política RLS (WITH CHECK).
    const asForeign = await dbError(
      withTenantTransaction(ctx.app, orgB, (c) => insertRawInstallment(c, org, plan.id, extra))
    );
    expect(asForeign.code).toBe('42501');
    // Con su propio tenant en la fila: el plan no es suyo, lo corta la FK.
    const asSelf = await dbError(
      withTenantTransaction(ctx.app, orgB, (c) => insertRawInstallment(c, orgB, plan.id, extra))
    );
    expect(asSelf.code).toBe('23503');
    expect((await service.get(org, plan.id)).installments).toHaveLength(3);
  });
});

describe('un plan nuevo respeta los cortes de cumplimiento (0068, 0069)', () => {
  it('kill switch on the merchant blocks new plans; releasing restores them', async () => {
    const tenant = await ctx.createTenant(`IP-KS ${randomUUID().slice(0, 8)}`);
    const m = await newMerchant(tenant);
    const cust = await newCustomer(tenant);
    const input = terms({ merchantId: m, customerId: cust });

    expect((await service.create(tenant, input)).installments).toHaveLength(3);

    const { killSwitch } = await killSwitches.engage({
      scope: 'merchant',
      target: m,
      reason: 'test installment plans',
      actorId: OPS,
    });
    engaged.push(killSwitch.id);

    const before = await planCount(tenant);
    const err = await dbError(service.create(tenant, input));
    expect(err.code).toBe(FLOW_SUSPENDED_SQLSTATE);
    // La razón del corte (posible dato sensible) no viaja en el error.
    expect(err.message).not.toContain('test installment plans');
    expect(await planCount(tenant)).toBe(before);

    await killSwitches.release({ id: killSwitch.id, reason: 'test done', actorId: OPS });
    expect((await service.create(tenant, input)).installments).toHaveLength(3);
  });

  it('a frozen merchant cannot open new plans; unfreezing restores them', async () => {
    const tenant = await ctx.createTenant(`IP-FZ ${randomUUID().slice(0, 8)}`);
    const m = await newMerchant(tenant);
    const cust = await newCustomer(tenant);
    const input = terms({ merchantId: m, customerId: cust });

    await ctx.admin.query(`UPDATE merchants SET status = 'frozen' WHERE id = $1`, [m]);
    const err = await dbError(service.create(tenant, input));
    expect(err.code).toBe(MERCHANT_FROZEN_SQLSTATE);
    expect(await planCount(tenant)).toBe(0);

    await ctx.admin.query(`UPDATE merchants SET status = 'active' WHERE id = $1`, [m]);
    expect((await service.create(tenant, input)).installments).toHaveLength(3);
  });
});
