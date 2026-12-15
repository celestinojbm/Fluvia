import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withTenantTransaction } from '@fluvia/db';
import { createTestContext, type TestContext } from '@fluvia/db/testing';
import { InvalidExchangeRateError, Money, UnknownCurrencyError } from '@fluvia/money';
import { ZodError } from 'zod';
import {
  FxRateAdmin,
  FxRateConflictError,
  FxRateUnavailableError,
  PaymentIntentService,
  resolveFxRate,
  type FxRatePolicy,
} from '../src/index.js';

/**
 * #83 — tasa BCV: registro (plano de plataforma) y resolución con fallback,
 * contra PG real (0076).
 *
 * Aislamiento: `fx_rates` es global y append-only (nada se borra entre
 * corridas), así que cada test usa una FUENTE propia y única (`t…`), nunca
 * `bcv`: lo que registre una corrida anterior o un test vecino no cambia "la
 * última tasa" de este.
 */

let ctx: TestContext;
let admin: FxRateAdmin;
const OPS = randomUUID();
const H = 60 * 60 * 1000;
// Las vigencias se anclan al reloj real: el motor rechaza una vigencia futura.
const NOW = new Date();
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const uniqueSource = () => `t${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const policyFor = (source: string): FxRatePolicy => ({
  source,
  freshForMs: 36 * H,
  maxAgeMs: 96 * H,
});

async function record(source: string, rate: string, asOf: Date) {
  return admin.record({
    base: 'USD',
    quote: 'VES',
    rate,
    source,
    asOf,
    actorId: OPS,
    reason: 'carga manual de la tasa publicada (test)',
  });
}

beforeAll(async () => {
  ctx = await createTestContext();
  admin = new FxRateAdmin(ctx.admin);
}, 30_000);

afterAll(async () => {
  await ctx.close();
});

describe('resolveFxRate (#83)', () => {
  it('tasa vigente: se usa con su fuente, sin fallback ni alerta', async () => {
    const source = uniqueSource();
    await record(source, '36.5812', ago(2 * H));
    const onFallback = vi.fn();

    const r = await resolveFxRate(ctx.admin, {
      base: 'USD',
      quote: 'VES',
      now: NOW,
      policy: policyFor(source),
      onFallback,
    });

    expect(r.fallback).toBe(false);
    expect(r.ageMs).toBe(2 * H);
    expect(r.rate.toJSON()).toEqual({
      base: 'USD',
      quote: 'VES',
      rate: '36.5812',
      source,
      asOf: ago(2 * H).toISOString(),
    });
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('tasa vieja dentro del máximo: fallback con fuente `<source>:fallback` y alerta', async () => {
    const source = uniqueSource();
    await record(source, '36.4', ago(50 * H));
    const onFallback = vi.fn();

    const r = await resolveFxRate(ctx.admin, {
      base: 'usd', // se normaliza
      quote: 'ves',
      now: NOW,
      policy: policyFor(source),
      onFallback,
    });

    expect(r.fallback).toBe(true);
    expect(r.rate.source).toBe(`${source}:fallback`);
    expect(r.rate.toDecimalString()).toBe('36.4');
    expect(r.rate.asOf.toISOString()).toBe(ago(50 * H).toISOString());
    expect(onFallback).toHaveBeenCalledOnce();
    expect(onFallback).toHaveBeenCalledWith({
      base: 'USD',
      quote: 'VES',
      source,
      asOf: ago(50 * H),
      ageMs: 50 * H,
    });
  });

  it('una alerta que falla no bloquea el cobro', async () => {
    const source = uniqueSource();
    await record(source, '36.4', ago(50 * H));
    const r = await resolveFxRate(ctx.admin, {
      base: 'USD',
      quote: 'VES',
      now: NOW,
      policy: policyFor(source),
      onFallback: () => {
        throw new Error('logger caído');
      },
    });
    expect(r.fallback).toBe(true);
  });

  it('una alerta ASÍNCRONA que rechaza no bloquea el cobro ni deja un rechazo sin manejar', async () => {
    const source = uniqueSource();
    await record(source, '36.4', ago(50 * H));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const r = await resolveFxRate(ctx.admin, {
        base: 'USD',
        quote: 'VES',
        now: NOW,
        policy: policyFor(source),
        // Un callback async es asignable a `() => void` en TS: el caller puede
        // conectar aquí un envío de alerta que rechace (red caída).
        onFallback: async () => {
          throw new Error('alertas caídas');
        },
      });
      expect(r.fallback).toBe(true);
      // Deja correr los microtasks y un tick: Node emite unhandledRejection ahí.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('toma la publicación más reciente cuya vigencia ya empezó', async () => {
    const source = uniqueSource();
    await record(source, '30', ago(60 * H));
    await record(source, '31', ago(30 * H));
    await record(source, '32', ago(1 * H));

    const latest = await resolveFxRate(ctx.admin, {
      base: 'USD',
      quote: 'VES',
      now: NOW,
      policy: policyFor(source),
    });
    expect(latest.rate.toDecimalString()).toBe('32');

    // Un cobro fechado hace 10 h no ve la tasa publicada hace 1 h.
    const earlier = await resolveFxRate(ctx.admin, {
      base: 'USD',
      quote: 'VES',
      now: ago(10 * H),
      policy: policyFor(source),
    });
    expect(earlier.rate.toDecimalString()).toBe('31');
    expect(earlier.fallback).toBe(false); // 20 h de edad respecto de ese momento
  });

  it('tasa más vieja que el máximo: bloquea con `stale` y la última vigencia conocida', async () => {
    const source = uniqueSource();
    await record(source, '36.4', ago(100 * H));
    const err = await resolveFxRate(ctx.admin, {
      base: 'USD',
      quote: 'VES',
      now: NOW,
      policy: policyFor(source),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FxRateUnavailableError);
    expect(err).toMatchObject({ reason: 'stale', base: 'USD', quote: 'VES', source });
    expect((err as FxRateUnavailableError).lastAsOf?.toISOString()).toBe(
      ago(100 * H).toISOString()
    );
  });

  it('sin ninguna tasa registrada: bloquea con `missing`', async () => {
    const source = uniqueSource();
    await expect(
      resolveFxRate(ctx.admin, { base: 'USD', quote: 'VES', now: NOW, policy: policyFor(source) })
    ).rejects.toMatchObject({ reason: 'missing', lastAsOf: null });
  });

  it('una tasa de otro par no sirve para este (sin inversas ni pares cruzados)', async () => {
    const source = uniqueSource();
    await record(source, '36.4', ago(1 * H)); // USD→VES
    await expect(
      resolveFxRate(ctx.admin, { base: 'VES', quote: 'USD', now: NOW, policy: policyFor(source) })
    ).rejects.toBeInstanceOf(FxRateUnavailableError);
  });

  it('valida monedas antes de tocar la base', async () => {
    await expect(
      resolveFxRate(ctx.admin, { base: 'USD', quote: 'XXX', now: NOW })
    ).rejects.toBeInstanceOf(UnknownCurrencyError);
    await expect(
      resolveFxRate(ctx.admin, { base: 'USD', quote: 'USD', now: NOW })
    ).rejects.toBeInstanceOf(InvalidExchangeRateError);
    await expect(
      resolveFxRate(ctx.admin, { base: 'USD', quote: 'VES', now: new Date('nope') })
    ).rejects.toBeInstanceOf(RangeError);
  });

  it('fluvia_app resuelve dentro de la transacción del tenant y la tasa queda fijada en el intent', async () => {
    const source = uniqueSource();
    await record(source, '36.5812', ago(50 * H)); // respaldo
    const org = await ctx.createTenant(`FX83 ${randomUUID().slice(0, 8)}`);
    const merchant = await ctx.admin.query<{ id: string }>(
      `INSERT INTO merchants (tenant_id, name) VALUES ($1, $2) RETURNING id`,
      [org, `fx83-shop-${randomUUID().slice(0, 8)}`]
    );

    const resolved = await withTenantTransaction(ctx.app, org, (c) =>
      resolveFxRate(c, { base: 'USD', quote: 'VES', now: NOW, policy: policyFor(source) })
    );
    const intent = await new PaymentIntentService(ctx.app).create({
      tenantId: org,
      merchantId: merchant.rows[0]!.id,
      amount: Money.fromDecimal('10.00', 'USD'),
      settlementRate: resolved.rate,
    });

    expect(intent.settlement).toEqual({
      amount: '36581', // 365.812 Bs → 365.81 (half-even)
      currency: 'VES',
      fxRate: '36.5812',
      fxRateSource: `${source}:fallback`,
      fxRateAsOf: ago(50 * H).toISOString(),
    });
  });
});

describe('FxRateAdmin.record (#83)', () => {
  it('registra con auditoría platform.operation en la misma transacción', async () => {
    const source = uniqueSource();
    const { fxRate, created } = await record(source, '036.58120', ago(3 * H));

    expect(created).toBe(true);
    expect(fxRate).toMatchObject({
      base: 'USD',
      quote: 'VES',
      rate: '36.5812', // forma canónica
      source,
      asOf: ago(3 * H).toISOString(),
      recordedBy: OPS,
    });

    const audit = await ctx.admin.query<{
      reason: string;
      risk_level: string;
      after_summary: Record<string, unknown>;
    }>(
      `SELECT reason, risk_level, after_summary FROM audit_events
        WHERE action = 'platform.operation' AND resource_type = 'fx_rate'
          AND after_summary->>'fxRateId' = $1`,
      [fxRate.id]
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      reason: 'carga manual de la tasa publicada (test)',
      risk_level: 'high',
      after_summary: { operation: 'fx_rate.record', rate: '36.5812', source, created: true },
    });
  });

  it('repetir la MISMA tasa para la misma publicación es un no-op', async () => {
    const source = uniqueSource();
    const first = await record(source, '36.5812', ago(3 * H));
    const again = await record(source, '36.581200', ago(3 * H));
    expect(again.created).toBe(false);
    expect(again.fxRate.id).toBe(first.fxRate.id);
    expect(await admin.history({ base: 'USD', quote: 'VES', source })).toHaveLength(1);
  });

  it('una tasa DISTINTA para la misma publicación no la reescribe y no deja auditoría', async () => {
    const source = uniqueSource();
    await record(source, '36.5812', ago(3 * H));
    const err = await record(source, '40', ago(3 * H)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FxRateConflictError);
    expect(err).toMatchObject({ existingRate: '36.5812' });

    const history = await admin.history({ base: 'USD', quote: 'VES', source });
    expect(history.map((h) => h.rate)).toEqual(['36.5812']);
    const audit = await ctx.admin.query(
      `SELECT 1 FROM audit_events
        WHERE resource_type = 'fx_rate' AND after_summary->>'source' = $1`,
      [source]
    );
    expect(audit.rowCount).toBe(1); // solo el registro original
  });

  it('valida antes de escribir: razón, operador, tasa, fuente y vigencia', async () => {
    const source = uniqueSource();
    const ok = {
      base: 'USD',
      quote: 'VES',
      rate: '36.5',
      source,
      asOf: ago(H),
      actorId: OPS,
      reason: 'carga',
    };
    await expect(admin.record({ ...ok, reason: '   ' })).rejects.toBeInstanceOf(ZodError);
    await expect(admin.record({ ...ok, actorId: 'ops' })).rejects.toBeInstanceOf(ZodError);
    await expect(admin.record({ ...ok, source: `${source}:fallback` })).rejects.toBeInstanceOf(
      ZodError
    );
    await expect(admin.record({ ...ok, rate: '0' })).rejects.toBeInstanceOf(
      InvalidExchangeRateError
    );
    await expect(admin.record({ ...ok, rate: '-1' })).rejects.toBeInstanceOf(
      InvalidExchangeRateError
    );
    await expect(admin.record({ ...ok, quote: 'USD' })).rejects.toBeInstanceOf(
      InvalidExchangeRateError
    );
    // Vigencia futura: la rechaza el MOTOR (0076), no solo el servicio.
    await expect(admin.record({ ...ok, asOf: new Date(Date.now() + 2 * H) })).rejects.toThrow(
      /FLUVIA_FX_RATE_FUTURE/
    );
    expect(await admin.history({ base: 'USD', quote: 'VES', source })).toEqual([]);
  });
});

describe('fx_rates — reglas del motor (0076)', () => {
  it('append-only: ni el admin puede editar, borrar ni truncar', async () => {
    const source = uniqueSource();
    const { fxRate } = await record(source, '36.5', ago(H));
    await expect(
      ctx.admin.query(`UPDATE fx_rates SET rate = 99 WHERE id = $1`, [fxRate.id])
    ).rejects.toThrow(/FLUVIA_IMMUTABLE/);
    await expect(
      ctx.admin.query(`DELETE FROM fx_rates WHERE id = $1`, [fxRate.id])
    ).rejects.toThrow(/FLUVIA_IMMUTABLE/);
    await expect(ctx.admin.query(`TRUNCATE fx_rates`)).rejects.toThrow(/FLUVIA_IMMUTABLE/);
  });

  it('recorded_at lo fija el motor y la fuente no puede llevar la marca de fallback', async () => {
    const source = uniqueSource();
    const res = await ctx.admin.query<{ recorded_at: Date }>(
      `INSERT INTO fx_rates (base, quote, rate, source, as_of, recorded_at, recorded_by)
       VALUES ('USD', 'VES', 36.5, $1, now() - interval '1 hour', '2000-01-01', $2)
       RETURNING recorded_at`,
      [source, OPS]
    );
    expect(Math.abs(res.rows[0]!.recorded_at.getTime() - Date.now())).toBeLessThan(60_000);

    await expect(
      ctx.admin.query(
        `INSERT INTO fx_rates (base, quote, rate, source, as_of, recorded_by)
         VALUES ('USD', 'VES', 36.5, 'bcv:fallback', now(), $1)`,
        [OPS]
      )
    ).rejects.toThrow(/fx_rates_source_check/);
    await expect(
      ctx.admin.query(
        `INSERT INTO fx_rates (base, quote, rate, source, as_of, recorded_by)
         VALUES ('USD', 'USD', 1, $1, now(), $2)`,
        [uniqueSource(), OPS]
      )
    ).rejects.toThrow(/fx_rates_distinct_currencies/);
    await expect(
      ctx.admin.query(
        `INSERT INTO fx_rates (base, quote, rate, source, as_of, recorded_by)
         VALUES ('USD', 'VES', 0, $1, now(), $2)`,
        [uniqueSource(), OPS]
      )
    ).rejects.toThrow(/fx_rates_rate_check/);
  });

  it('privilegios: solo fluvia_app lee; el resto de roles (worker incluido, ADR-0011), nada', async () => {
    const res = await ctx.admin.query<{ rolname: string; privilege: string }>(`
      SELECT r.rolname, p.privilege
      FROM pg_roles r
      CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p(privilege)
      WHERE r.rolname LIKE 'fluvia\\_%'
        AND has_table_privilege(r.oid, 'fx_rates', p.privilege)
      ORDER BY 1, 2
    `);
    expect(res.rows).toEqual([{ rolname: 'fluvia_app', privilege: 'SELECT' }]);

    // Y en la práctica: el runtime no puede sembrar una tasa a su favor.
    const org = await ctx.createTenant(`FX83 RO ${randomUUID().slice(0, 8)}`);
    await expect(
      withTenantTransaction(ctx.app, org, (c) =>
        c.query(
          `INSERT INTO fx_rates (base, quote, rate, source, as_of, recorded_by)
           VALUES ('USD', 'VES', 1, $1, now(), $2)`,
          [uniqueSource(), OPS]
        )
      )
    ).rejects.toThrow(/permission denied/);
    await expect(ctx.worker.query(`SELECT 1 FROM fx_rates LIMIT 1`)).rejects.toThrow(
      /permission denied/
    );
  });
});
