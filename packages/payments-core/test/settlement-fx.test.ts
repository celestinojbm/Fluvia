import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenantTransaction } from '@fluvia/db';
import { createTestContext, type TestContext } from '@fluvia/db/testing';
import { CurrencyMismatchError, ExchangeRate, Money } from '@fluvia/money';
import { PaymentIntentService, SettlementAmountOutOfRangeError } from '../src/index.js';

/**
 * Issue #84 — base multimoneda: un intent pactado en USD que se liquida en VES
 * guarda moneda/monto de liquidación + tasa, fuente y vigencia en el mismo
 * INSERT (0073), y el motor impide re-tasarlo después.
 */

let ctx: TestContext;
let service: PaymentIntentService;
let orgA: string;
let orgB: string;
let merchantA: string;

const AS_OF = new Date('2026-11-27T16:00:00.000Z');
const bcv = (rate: string, source = 'bcv') =>
  ExchangeRate.of({ base: 'USD', quote: 'VES', rate, source, asOf: AS_OF });

async function seedMerchant(tenantId: string): Promise<string> {
  const res = await ctx.admin.query<{ id: string }>(
    `INSERT INTO merchants (tenant_id, name) VALUES ($1, $2) RETURNING id`,
    [tenantId, `fx-shop-${randomUUID().slice(0, 8)}`]
  );
  return res.rows[0]!.id;
}

/** INSERT crudo como fluvia_app (RLS activa) para probar las reglas del motor. */
async function rawInsert(columns: Record<string, unknown>): Promise<void> {
  const base: Record<string, unknown> = {
    tenant_id: orgA,
    merchant_id: merchantA,
    amount: 1000,
    currency: 'USD',
    status: 'created',
    ...columns,
  };
  const keys = Object.keys(base);
  await withTenantTransaction(ctx.app, orgA, (c) =>
    c.query(
      `INSERT INTO payment_intents (${keys.join(', ')})
       VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
      keys.map((k) => base[k])
    )
  );
}

const FULL_FX = {
  settlement_currency: 'VES',
  settlement_amount: 36581,
  fx_rate: '36.5812',
  fx_rate_source: 'bcv',
  fx_rate_as_of: AS_OF,
};

beforeAll(async () => {
  ctx = await createTestContext();
  service = new PaymentIntentService(ctx.app);
  orgA = await ctx.createTenant(`FX A ${randomUUID().slice(0, 8)}`);
  orgB = await ctx.createTenant(`FX B ${randomUUID().slice(0, 8)}`);
  merchantA = await seedMerchant(orgA);
}, 30_000);

afterAll(async () => {
  await ctx.close();
});

describe('PaymentIntentService — liquidación en otra moneda (#84)', () => {
  it('fija moneda, monto y tasa de liquidación al crear y los devuelve en el DTO', async () => {
    const intent = await service.create({
      tenantId: orgA,
      merchantId: merchantA,
      amount: Money.fromDecimal('10.00', 'USD'),
      settlementRate: bcv('36.5812'),
    });
    expect(intent.amount).toBe('1000');
    expect(intent.currency).toBe('USD');
    expect(intent.settlement).toEqual({
      amount: '36581', // 365.812 Bs → 365.81 (half-even)
      currency: 'VES',
      fxRate: '36.5812',
      fxRateSource: 'bcv',
      fxRateAsOf: '2026-11-27T16:00:00.000Z',
    });

    // Lo guardado es lo que se lee (get y list), no solo lo que devolvió el INSERT.
    expect((await service.get(orgA, intent.id)).settlement).toEqual(intent.settlement);
    const listed = (await service.list(orgA, 100)).find((i) => i.id === intent.id);
    expect(listed?.settlement).toEqual(intent.settlement);

    const row = await ctx.admin.query<{ fx_rate: string; currency: string }>(
      `SELECT fx_rate::text AS fx_rate, settlement_currency AS currency
       FROM payment_intents WHERE id = $1`,
      [intent.id]
    );
    expect(row.rows[0]).toEqual({ fx_rate: '36.581200000000', currency: 'VES' });
  });

  it('un intent en una sola moneda deja la liquidación en null (compatibilidad)', async () => {
    const intent = await service.create({
      tenantId: orgA,
      merchantId: merchantA,
      amount: Money.of(5000, 'VES'),
    });
    expect(intent.currency).toBe('VES');
    expect(intent.settlement).toBeNull();
  });

  it('rechaza una tasa cuya base no es la moneda del intent, sin escribir nada', async () => {
    const before = await ctx.admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM payment_intents WHERE tenant_id = $1`,
      [orgA]
    );
    await expect(
      service.create({
        tenantId: orgA,
        merchantId: merchantA,
        amount: Money.of(1000, 'COP'),
        settlementRate: bcv('36.58'),
      })
    ).rejects.toBeInstanceOf(CurrencyMismatchError);
    const after = await ctx.admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM payment_intents WHERE tenant_id = $1`,
      [orgA]
    );
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);
  });

  it('rechaza, sin escribir nada, una liquidación que redondea a 0 o no cabe en BIGINT', async () => {
    const count = async () =>
      (
        await ctx.admin.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM payment_intents WHERE tenant_id = $1`,
          [orgA]
        )
      ).rows[0]!.n;
    const before = await count();
    // 0.10 Bs × 0.027 = 0.0027 USD → 0 centavos: se cobraría algo y se liquidaría nada.
    const vesUsd = ExchangeRate.of({
      base: 'VES',
      quote: 'USD',
      rate: '0.027',
      source: 'bcv',
      asOf: AS_OF,
    });
    const zero = service.create({
      tenantId: orgA,
      merchantId: merchantA,
      amount: Money.of(10, 'VES'),
      settlementRate: vesUsd,
    });
    await expect(zero).rejects.toBeInstanceOf(SettlementAmountOutOfRangeError);
    // El mínimo que sí liquida (0.19 Bs → 0.00513 USD → 1 centavo) pasa.
    const ok = await service.create({
      tenantId: orgA,
      merchantId: merchantA,
      amount: Money.of(19, 'VES'),
      settlementRate: vesUsd,
    });
    expect(ok.settlement).toMatchObject({ amount: '1', currency: 'USD' });

    // 9e17 centavos USD × 36.5812 desborda BIGINT en settlement_amount.
    await expect(
      service.create({
        tenantId: orgA,
        merchantId: merchantA,
        amount: Money.of(900_000_000_000_000_000n, 'USD'),
        settlementRate: bcv('36.5812'),
      })
    ).rejects.toBeInstanceOf(SettlementAmountOutOfRangeError);
    expect(Number(await count())).toBe(Number(before) + 1);
  });

  it('las transiciones de estado conservan la tasa (el trigger solo salta si cambia)', async () => {
    const intent = await service.create({
      tenantId: orgA,
      merchantId: merchantA,
      amount: Money.of(250, 'USD'),
      settlementRate: bcv('40.1', 'bcv:fallback'),
    });
    const moved = await service.transition(orgA, intent.id, 'requires_payment_method');
    expect(moved.settlement).toEqual(intent.settlement);
    expect(moved.settlement?.fxRateSource).toBe('bcv:fallback');
  });

  it('la liquidación es tenant-scoped: otro tenant no ve el intent (RLS)', async () => {
    const intent = await service.create({
      tenantId: orgA,
      merchantId: merchantA,
      amount: Money.of(100, 'USD'),
      settlementRate: bcv('36.58'),
    });
    const seen = await withTenantTransaction(ctx.app, orgB, (c) =>
      c.query(`SELECT settlement_amount FROM payment_intents WHERE id = $1`, [intent.id])
    );
    expect(seen.rowCount).toBe(0);
  });
});

describe('0073 — reglas del motor sobre la liquidación', () => {
  it('acepta el juego completo de columnas', async () => {
    await expect(rawInsert(FULL_FX)).resolves.toBeUndefined();
  });

  it.each([
    ['settlement_currency', { settlement_currency: null }],
    ['settlement_amount', { settlement_amount: null }],
    ['fx_rate', { fx_rate: null }],
    ['fx_rate_source', { fx_rate_source: null }],
    ['fx_rate_as_of', { fx_rate_as_of: null }],
  ])('rechaza el juego incompleto (falta %s)', async (_name, override) => {
    await expect(rawInsert({ ...FULL_FX, ...override })).rejects.toThrow(
      /payment_intents_settlement_fx_coherent/
    );
  });

  it.each([
    ['liquidar en la misma moneda', { settlement_currency: 'USD' }],
    ['moneda mal formada', { settlement_currency: 'ves' }],
    ['monto cero', { settlement_amount: 0 }],
    ['monto negativo', { settlement_amount: -1 }],
    ['tasa cero', { fx_rate: '0' }],
    ['tasa negativa', { fx_rate: '-36.58' }],
    ['fuente vacía', { fx_rate_source: '' }],
    ['fuente con espacios', { fx_rate_source: 'BCV oficial' }],
    ['vigencia en el futuro', { fx_rate_as_of: new Date(Date.now() + 60 * 60 * 1000) }],
  ])('rechaza %s', async (_name, override) => {
    await expect(rawInsert({ ...FULL_FX, ...override })).rejects.toThrow(
      /payment_intents_settlement_fx_coherent/
    );
  });

  it('la columna acota los dígitos enteros de la tasa (más de 12 desborda)', async () => {
    // Límite conocido: NUMERIC(24,12) REDONDEA en silencio los decimales sobrantes
    // (1.0000000000005 → 1.000000000001) y un CHECK no lo ve. La defensa de la
    // precisión decimal es ExchangeRate (packages/money), que los rechaza antes.
    await expect(rawInsert({ ...FULL_FX, fx_rate: '1234567890123' })).rejects.toThrow(
      /numeric field overflow/
    );
  });

  it('impide re-tasar un intent ya creado, incluso con acceso directo a la tabla', async () => {
    const intent = await service.create({
      tenantId: orgA,
      merchantId: merchantA,
      amount: Money.of(1000, 'USD'),
      settlementRate: bcv('36.58'),
    });
    const attempts: Array<[string, unknown]> = [
      ['fx_rate', '99'],
      ['settlement_amount', 1],
      ['fx_rate_source', 'manual'],
      ['fx_rate_as_of', new Date('2026-11-01T00:00:00Z')],
    ];
    for (const [column, value] of attempts) {
      await expect(
        withTenantTransaction(ctx.app, orgA, (c) =>
          c.query(`UPDATE payment_intents SET ${column} = $2 WHERE id = $1`, [intent.id, value])
        )
      ).rejects.toThrow(/FLUVIA_FX_IMMUTABLE/);
    }
    // Tampoco el superusuario (admin) puede borrarla a NULL.
    await expect(
      ctx.admin.query(
        `UPDATE payment_intents SET settlement_currency = NULL, settlement_amount = NULL,
           fx_rate = NULL, fx_rate_source = NULL, fx_rate_as_of = NULL WHERE id = $1`,
        [intent.id]
      )
    ).rejects.toThrow(/FLUVIA_FX_IMMUTABLE/);
    expect((await service.get(orgA, intent.id)).settlement?.fxRate).toBe('36.58');
  });

  it('impide añadir una tasa a posteriori a un intent creado en una sola moneda', async () => {
    const intent = await service.create({
      tenantId: orgA,
      merchantId: merchantA,
      amount: Money.of(1000, 'USD'),
    });
    await expect(
      withTenantTransaction(ctx.app, orgA, (c) =>
        c.query(
          `UPDATE payment_intents SET settlement_currency = 'VES', settlement_amount = 36580,
             fx_rate = 36.58, fx_rate_source = 'bcv', fx_rate_as_of = now() WHERE id = $1`,
          [intent.id]
        )
      )
    ).rejects.toThrow(/FLUVIA_FX_IMMUTABLE/);
  });

  it('un UPDATE que reescribe la tasa con el MISMO valor no se rechaza', async () => {
    const intent = await service.create({
      tenantId: orgA,
      merchantId: merchantA,
      amount: Money.of(1000, 'USD'),
      settlementRate: bcv('36.58'),
    });
    await expect(
      withTenantTransaction(ctx.app, orgA, (c) =>
        c.query(`UPDATE payment_intents SET fx_rate = fx_rate WHERE id = $1`, [intent.id])
      )
    ).resolves.toBeDefined();
  });
});
