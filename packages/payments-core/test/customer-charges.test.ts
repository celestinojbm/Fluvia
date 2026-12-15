import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '@fluvia/db/testing';
import { Money } from '@fluvia/money';
import { ZodError } from 'zod';
import {
  CUSTOMER_CHARGE_KINDS,
  CUSTOMER_CHARGE_NOT_AUTHORIZED_SQLSTATE,
  CustomerChargeNotAuthorizedError,
  CustomerChargePolicyAdmin,
  assertCustomerChargeAllowed,
  customerChargeFor,
  defaultCustomerChargePolicy,
  isCustomerChargeNotAuthorizedDbError,
  readCustomerChargeRateBps,
  type CustomerChargeKind,
} from '../src/index.js';

/**
 * #95 — mora apagada por defecto y ningún cobro al cliente sin dictamen.
 *
 * El motor (0077) es la fuente de verdad: se prueba contra PG real que sin
 * decisión la tasa es 0, que encender sin dictamen es imposible incluso por SQL
 * directo con el rol admin, que el guard rechaza (FV456) cualquier cargo no
 * autorizado o por encima de la tasa, y que runtime solo ve la tasa vigente.
 *
 * Aislamiento: el historial es append-only (no se puede limpiar), así que cada
 * test usa un código ISO de USO PRIVADO (QM–QZ, XA–XZ) sin decisiones previas.
 * Nunca se toca un país real.
 */

let ctx: TestContext;
let admin: CustomerChargePolicyAdmin;
const OPS = randomUUID();
const usedCountries = new Set<string>();

beforeAll(async () => {
  ctx = await createTestContext();
  admin = new CustomerChargePolicyAdmin(ctx.admin);
}, 30_000);

afterAll(async () => {
  // Dejar apagado todo lo encendido (no se puede borrar: se apaga).
  for (const country of usedCountries) {
    for (const kind of CUSTOMER_CHARGE_KINDS) {
      await admin
        .disable({ country, kind, reason: 'test cleanup', actorId: OPS })
        .catch(() => undefined);
    }
  }
  await ctx.close();
});

const PRIVATE_USE = [
  ...'MNOPQRSTUVWXYZ'.split('').map((c) => `Q${c}`),
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((c) => `X${c}`),
];

/** Un país de uso privado sin ninguna decisión registrada (estado "de fábrica"). */
async function freshCountry(): Promise<string> {
  const res = await ctx.admin.query<{ country: string }>(
    `SELECT DISTINCT country FROM customer_charge_policies WHERE country = ANY($1::text[])`,
    [PRIVATE_USE]
  );
  const taken = new Set(res.rows.map((r) => r.country));
  const free = PRIVATE_USE.find((c) => !taken.has(c) && !usedCountries.has(c));
  if (!free) {
    throw new Error('no private-use country left: recreate the test database');
  }
  usedCountries.add(free);
  return free;
}

const usd = (n: number) => Money.of(n, 'USD');

async function guard(
  country: string | null,
  kind: string,
  base: number | string,
  amount: number | string
) {
  await ctx.admin.query(`SELECT fluvia_assert_customer_charge_allowed($1, $2, $3, $4)`, [
    country,
    kind,
    base,
    amount,
  ]);
}

async function expectNotAuthorized(p: Promise<unknown>): Promise<void> {
  const err = await p.then(
    () => null,
    (e: unknown) => e
  );
  expect(err, 'expected the engine to reject the customer charge').not.toBeNull();
  expect(isCustomerChargeNotAuthorizedDbError(err)).toBe(true);
  expect((err as { code: string }).code).toBe(CUSTOMER_CHARGE_NOT_AUTHORIZED_SQLSTATE);
}

describe('apagado por defecto', () => {
  it('sin decisión: tasa 0 para los tres tipos, leída por runtime (app y worker)', async () => {
    const country = await freshCountry();
    for (const kind of CUSTOMER_CHARGE_KINDS) {
      expect(await readCustomerChargeRateBps(ctx.app, country, kind)).toBe(0);
      expect(await readCustomerChargeRateBps(ctx.worker, country, kind)).toBe(0);
    }
    const current = await admin.current(country);
    expect(current).toEqual(
      CUSTOMER_CHARGE_KINDS.map((kind) => defaultCustomerChargePolicy(country, kind))
    );
    expect(current.every((p) => !p.enabled && p.rateBps === 0 && p.decidedAt === null)).toBe(true);
  });

  it('el guard rechaza cualquier mora, interés o comisión > 0 sin dictamen', async () => {
    const country = await freshCountry();
    for (const kind of CUSTOMER_CHARGE_KINDS) {
      await expectNotAuthorized(guard(country, kind, 10_000, 1));
      // Cargo 0 no es un cobro: pasa.
      await guard(country, kind, 10_000, 0);
    }
  });

  it('falla cerrado con país nulo o mal formado; un tipo desconocido es un error', async () => {
    await expectNotAuthorized(guard(null, 'late_fee', 10_000, 1));
    await expectNotAuthorized(guard('venezuela', 'late_fee', 10_000, 1));
    expect(await readCustomerChargeRateBps(ctx.app, '', 'late_fee')).toBe(0);
    await expect(guard('VE', 'penalty', 10_000, 0)).rejects.toMatchObject({ code: '22023' });
    await expect(guard('VE', 'late_fee', 10_000, -1)).rejects.toMatchObject({ code: '22023' });
  });

  it('el cálculo puro devuelve cero con la política por defecto', () => {
    const policy = defaultCustomerChargePolicy('VE', 'late_fee');
    expect(customerChargeFor(policy, usd(123_456)).isZero()).toBe(true);
    expect(() => assertCustomerChargeAllowed(policy, usd(10_000), usd(1))).toThrow(
      CustomerChargeNotAuthorizedError
    );
    expect(() => assertCustomerChargeAllowed(policy, usd(10_000), usd(0))).not.toThrow();
  });
});

describe('sin dictamen no se enciende', () => {
  it('enable exige legalOpinionRef, tasa > 0, razón y operador; no escribe nada si falla', async () => {
    const country = await freshCountry();
    const base = { country, kind: 'late_fee' as const, reason: 'r', actorId: OPS };
    await expect(admin.enable({ ...base, rateBps: 100, legalOpinionRef: '  ' })).rejects.toThrow(
      ZodError
    );
    await expect(
      admin.enable({ ...base, rateBps: 0, legalOpinionRef: 'BNPL-07/1' })
    ).rejects.toThrow(ZodError);
    await expect(
      admin.enable({ ...base, rateBps: 10_001, legalOpinionRef: 'BNPL-07/1' })
    ).rejects.toThrow(ZodError);
    await expect(
      admin.enable({ ...base, rateBps: 100, legalOpinionRef: 'BNPL-07/1', reason: ' ' })
    ).rejects.toThrow(ZodError);
    await expect(
      admin.enable({ ...base, rateBps: 100, legalOpinionRef: 'BNPL-07/1', actorId: 'ops' })
    ).rejects.toThrow(ZodError);
    await expect(
      admin.enable({
        ...base,
        kind: 'penalty' as CustomerChargeKind,
        rateBps: 100,
        legalOpinionRef: 'BNPL-07/1',
      })
    ).rejects.toThrow(ZodError);

    const rows = await ctx.admin.query(
      `SELECT 1 FROM customer_charge_policies WHERE country = $1`,
      [country]
    );
    expect(rows.rowCount).toBe(0);
  });

  it('el MOTOR rechaza una fila encendida sin dictamen o con tasa 0, incluso por SQL directo (admin)', async () => {
    const country = await freshCountry();
    const insert = (enabled: boolean, bps: number, ref: string | null) =>
      ctx.admin.query(
        `INSERT INTO customer_charge_policies
           (country, kind, enabled, rate_bps, legal_opinion_ref, reason, decided_by)
         VALUES ($1, 'late_fee', $2, $3, $4, 'sql directo', $5)`,
        [country, enabled, bps, ref, OPS]
      );
    await expect(insert(true, 100, null)).rejects.toMatchObject({ code: '23514' });
    await expect(insert(true, 0, 'BNPL-07/1')).rejects.toMatchObject({ code: '23514' });
    await expect(insert(false, 100, null)).rejects.toMatchObject({ code: '23514' });
    await expect(insert(true, 100, '   ')).rejects.toMatchObject({ code: '23514' });
    expect(await readCustomerChargeRateBps(ctx.app, country, 'late_fee')).toBe(0);
  });
});

describe('con dictamen', () => {
  it('encender solo afecta a ese país y ese tipo; runtime ve la tasa', async () => {
    const country = await freshCountry();
    const other = await freshCountry();
    const res = await admin.enable({
      country: country.toLowerCase(), // normaliza
      kind: 'late_fee',
      rateBps: 150,
      legalOpinionRef: 'BNPL-07/2027-01',
      reason: 'Dictamen autoriza mora de 1,5 %',
      actorId: OPS,
    });
    expect(res.changed).toBe(true);
    expect(res.policy).toMatchObject({
      country,
      kind: 'late_fee',
      enabled: true,
      rateBps: 150,
      legalOpinionRef: 'BNPL-07/2027-01',
      decidedBy: OPS,
    });

    expect(await readCustomerChargeRateBps(ctx.app, country, 'late_fee')).toBe(150);
    expect(await readCustomerChargeRateBps(ctx.app, country, 'interest')).toBe(0);
    expect(await readCustomerChargeRateBps(ctx.app, country, 'customer_fee')).toBe(0);
    expect(await readCustomerChargeRateBps(ctx.app, other, 'late_fee')).toBe(0);
  });

  it('el guard admite hasta la tasa (redondeo HACIA ABAJO: es un tope legal) y rechaza por encima', async () => {
    const country = await freshCountry();
    await admin.enable({
      country,
      kind: 'late_fee',
      rateBps: 150,
      legalOpinionRef: 'BNPL-07/2027-01',
      reason: 'r',
      actorId: OPS,
    });
    // 1,5 % de 10 000 = 150 exacto.
    await guard(country, 'late_fee', 10_000, 150);
    await expectNotAuthorized(guard(country, 'late_fee', 10_000, 151));
    // 1,5 % de 1 001 = 15,015 -> se admite 15 (floor), no 16: 16 superaría el tope.
    await guard(country, 'late_fee', 1_001, 15);
    await expectNotAuthorized(guard(country, 'late_fee', 1_001, 16));
    // 1,5 % de 50 = 0,75 -> ningún cargo cabe: 1 unidad sería un 2 % efectivo.
    await expectNotAuthorized(guard(country, 'late_fee', 50, 1));
    // Sin base no hay cargo posible.
    await expectNotAuthorized(guard(country, 'late_fee', 0, 1));
    // Los otros tipos siguen apagados.
    await expectNotAuthorized(guard(country, 'interest', 10_000, 1));
    // Montos grandes: sin desbordar bigint.
    await guard(country, 'late_fee', '9000000000000000000', '135000000000000000');
    await expectNotAuthorized(
      guard(country, 'late_fee', '9000000000000000000', '135000000000000001')
    );
  });

  it('nunca se cobra por encima del tope en bases pequeñas (motor y aplicación)', async () => {
    const country = await freshCountry();
    const { policy } = await admin.enable({
      country,
      kind: 'late_fee',
      rateBps: 500,
      legalOpinionRef: 'BNPL-07/2027-03',
      reason: 'r',
      actorId: OPS,
    });
    // 5 % de 10 = 0,5. Redondear hacia arriba cobraría 1 = 10 % efectivo.
    expect(customerChargeFor(policy, usd(10)).isZero()).toBe(true);
    expect(() => assertCustomerChargeAllowed(policy, usd(10), usd(1))).toThrow(
      CustomerChargeNotAuthorizedError
    );
    await expectNotAuthorized(guard(country, 'late_fee', 10, 1));
    // Para toda base, el cargo calculado cumple cargo · 10000 <= base · bps.
    for (let base = 1; base <= 1_000; base++) {
      const charge = customerChargeFor(policy, usd(base));
      expect(charge.amount * 10_000n <= BigInt(base) * 500n).toBe(true);
      expect((charge.amount + 1n) * 10_000n > BigInt(base) * 500n).toBe(true);
    }
  });

  it('el cálculo de aplicación coincide con el guard del motor', async () => {
    const country = await freshCountry();
    const { policy } = await admin.enable({
      country,
      kind: 'customer_fee',
      rateBps: 333,
      legalOpinionRef: 'BNPL-07/2027-02',
      reason: 'r',
      actorId: OPS,
    });
    for (const amount of [1, 7, 99, 1_001, 12_345, 10_000_000]) {
      const base = usd(amount);
      const charge = customerChargeFor(policy, base);
      expect(charge.compare(base)).toBeLessThanOrEqual(0);
      assertCustomerChargeAllowed(policy, base, charge);
      await guard(country, 'customer_fee', amount, charge.amount.toString());
      const tooMuch = charge.add(usd(1));
      expect(() => assertCustomerChargeAllowed(policy, base, tooMuch)).toThrow(
        CustomerChargeNotAuthorizedError
      );
    }
  });

  it('apagar vuelve a tasa 0 y el historial conserva todas las decisiones', async () => {
    const country = await freshCountry();
    await admin.enable({
      country,
      kind: 'interest',
      rateBps: 200,
      legalOpinionRef: 'BNPL-07/A',
      reason: 'encender',
      actorId: OPS,
    });
    await admin.enable({
      country,
      kind: 'interest',
      rateBps: 250,
      legalOpinionRef: 'BNPL-07/B',
      reason: 'nuevo dictamen',
      actorId: OPS,
    });
    const off = await admin.disable({
      country,
      kind: 'interest',
      legalOpinionRef: 'BNPL-07/C',
      reason: 'dictamen revocado',
      actorId: OPS,
    });
    expect(off.changed).toBe(true);
    expect(off.policy).toMatchObject({ enabled: false, rateBps: 0, legalOpinionRef: 'BNPL-07/C' });
    expect(await readCustomerChargeRateBps(ctx.app, country, 'interest')).toBe(0);
    await expectNotAuthorized(guard(country, 'interest', 10_000, 1));

    const history = await admin.history({ country });
    expect(history.map((d) => [d.enabled, d.rateBps, d.reason])).toEqual([
      [false, 0, 'dictamen revocado'],
      [true, 250, 'nuevo dictamen'],
      [true, 200, 'encender'],
    ]);
  });

  it('repetir la misma decisión es un no-op (sin fila nueva) pero queda auditado', async () => {
    const country = await freshCountry();
    // Apagar lo que ya está apagado por defecto: no crea historial.
    const noop = await admin.disable({
      country,
      kind: 'late_fee',
      reason: 'ya apagado',
      actorId: OPS,
    });
    expect(noop.changed).toBe(false);
    expect(noop.policy.decidedAt).toBeNull();

    const input = {
      country,
      kind: 'late_fee' as const,
      rateBps: 100,
      legalOpinionRef: 'BNPL-07/1',
      actorId: OPS,
    };
    const first = await admin.enable({ ...input, reason: 'primera orden' });
    const second = await admin.enable({ ...input, reason: 'segunda orden' });
    expect(first.changed).toBe(true);
    expect(second.changed).toBe(false);
    expect(second.policy.reason).toBe('primera orden'); // no se reescribe

    const rows = await ctx.admin.query(
      `SELECT 1 FROM customer_charge_policies WHERE country = $1`,
      [country]
    );
    expect(rows.rowCount).toBe(1);

    const audit = await ctx.admin.query<{
      reason: string;
      risk_level: string;
      auth_method: string;
      after_summary: { operation: string; changed: boolean; legalOpinionRef: string | null };
    }>(
      `SELECT reason, risk_level, auth_method, after_summary FROM audit_events
        WHERE action = 'platform.operation'
          AND resource_type = 'customer_charge_policy'
          AND after_summary->>'country' = $1
        ORDER BY id`,
      [country]
    );
    expect(
      audit.rows.map((r) => [r.after_summary.operation, r.reason, r.after_summary.changed])
    ).toEqual([
      ['customer_charge.disable', 'ya apagado', false],
      ['customer_charge.enable', 'primera orden', true],
      ['customer_charge.enable', 'segunda orden', false],
    ]);
    expect(audit.rows.every((r) => r.risk_level === 'high' && r.auth_method === 'platform')).toBe(
      true
    );
    expect(audit.rows[1]!.after_summary.legalOpinionRef).toBe('BNPL-07/1');
  });

  it('decisiones concurrentes sobre el mismo (país, tipo) se serializan: la última confirmada es la vigente', async () => {
    const country = await freshCountry();
    const results = await Promise.all(
      [110, 120, 130, 140].map((rateBps) =>
        admin.enable({
          country,
          kind: 'late_fee',
          rateBps,
          legalOpinionRef: `BNPL-07/${rateBps}`,
          reason: `r${rateBps}`,
          actorId: OPS,
        })
      )
    );
    expect(results.every((r) => r.changed)).toBe(true);
    const [latest] = await admin.history({ country, limit: 1 });
    expect(await readCustomerChargeRateBps(ctx.app, country, 'late_fee')).toBe(latest!.rateBps);
    const current = await admin.current(country);
    expect(current.find((p) => p.kind === 'late_fee')!.rateBps).toBe(latest!.rateBps);
  });
});

describe('gobierno', () => {
  it('el historial es append-only: ni UPDATE ni DELETE ni TRUNCATE, ni siquiera como admin', async () => {
    const country = await freshCountry();
    await admin.enable({
      country,
      kind: 'late_fee',
      rateBps: 100,
      legalOpinionRef: 'BNPL-07/1',
      reason: 'r',
      actorId: OPS,
    });
    await expect(
      ctx.admin.query(`UPDATE customer_charge_policies SET rate_bps = 5000 WHERE country = $1`, [
        country,
      ])
    ).rejects.toThrow(/FLUVIA_IMMUTABLE/);
    await expect(
      ctx.admin.query(`DELETE FROM customer_charge_policies WHERE country = $1`, [country])
    ).rejects.toThrow(/FLUVIA_IMMUTABLE/);
    await expect(ctx.admin.query(`TRUNCATE customer_charge_policies`)).rejects.toThrow(
      /FLUVIA_IMMUTABLE/
    );
    expect(await readCustomerChargeRateBps(ctx.app, country, 'late_fee')).toBe(100);
  });

  it('runtime no puede leer ni escribir la tabla ni invocar el guard', async () => {
    const country = await freshCountry();
    await expect(ctx.app.query(`SELECT * FROM customer_charge_policies`)).rejects.toMatchObject({
      code: '42501',
    });
    await expect(
      ctx.app.query(
        `INSERT INTO customer_charge_policies
           (country, kind, enabled, rate_bps, legal_opinion_ref, reason, decided_by)
         VALUES ($1, 'late_fee', true, 9999, 'falso', 'x', $2)`,
        [country, OPS]
      )
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      ctx.worker.query(`SELECT fluvia_assert_customer_charge_allowed($1, 'late_fee', 1, 0)`, [
        country,
      ])
    ).rejects.toMatchObject({ code: '42501' });
  });
});
