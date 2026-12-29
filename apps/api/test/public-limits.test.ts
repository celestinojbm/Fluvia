import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from '@fluvia/config';
import { createPool, type Pool } from '@fluvia/db';
import { AuthService } from '@fluvia/auth';
import { ApiKeyService, IdentityService } from '@fluvia/identity';
import { buildApp } from '../src/app.js';

/**
 * Las páginas del comprador y del comensal llegan por su servidor web: para la
 * API todas comparten IP. El límite va por enlace, sesión o mesa, para frenar a
 * quien insiste sin cortar a los demás.
 */
let app: FastifyInstance;
let live: FastifyInstance;
const pools: Pool[] = [];

beforeAll(async () => {
  const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'error' });
  const appPool = createPool({ connectionString: config.db.app, max: 4 });
  const authPool = createPool({ connectionString: config.db.auth, max: 2 });
  pools.push(appPool, authPool);
  const build = (env: 'test' | 'production') =>
    buildApp({
      config: { ...config, env },
      appPool,
      authPool,
      authService: new AuthService(authPool),
      identityService: new IdentityService(appPool),
      apiKeyService: new ApiKeyService(appPool),
    });
  app = build('test');
  live = build('production');
  await Promise.all([app.ready(), live.ready()]);
}, 40_000);

afterAll(async () => {
  await Promise.all([app.close(), live.close()]);
  await Promise.all(pools.map((p) => p.end()));
});

const statuses = async (n: number, method: 'GET' | 'POST', url: string, payload?: object) => {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    out.push((await app.inject({ method, url, ...(payload ? { payload } : {}) })).statusCode);
  }
  return out;
};

describe('límites del plano público', () => {
  it.each([
    ['abrir un enlace de pago', 'POST', () => `/v1/payment_links/${randomUUID()}/sessions`, 600],
    [
      'confirmar un pago',
      'POST',
      () => `/v1/checkout_sessions/${randomUUID()}/confirm`,
      20,
      { payment_method_token: 'tok_x' },
    ],
    [
      'pedir desde la mesa',
      'POST',
      () => `/v1/public/tables/${'a'.repeat(31)}${randomUUID()[0]}/orders`,
      20,
    ],
  ] as Array<[string, 'GET' | 'POST', () => string, number, object?]>)(
    '%s: insistir se corta y no afecta a otro',
    async (_name, method, url, max, payload) => {
      const mine = url();
      const got = await statuses(max + 1, method, mine, payload);
      expect(got.slice(0, max)).not.toContain(429);
      expect(got[max]).toBe(429);
      let other = url();
      while (other === mine) other = url();
      expect((await statuses(1, method, other, payload))[0]).not.toBe(429);
    }
  );

  it('escribir el identificador en mayúsculas no abre otro cupo', async () => {
    const id = randomUUID();
    const url = (x: string) => `/v1/checkout_sessions/${x}/confirm`;
    const body = { payment_method_token: 'tok_x' };
    await statuses(20, 'POST', url(id), body);
    expect((await statuses(1, 'POST', url(id.toUpperCase()), body))[0]).toBe(429);
  });

  it('muchos comensales siguiendo su pedido a la vez no se cortan entre sí', async () => {
    const got: number[] = [];
    for (let i = 0; i < 320; i++) {
      const token = randomUUID().replace(/-/g, '');
      const r = await app.inject({ method: 'GET', url: `/v1/public/dining/orders/${token}` });
      got.push(r.statusCode);
    }
    expect(got).not.toContain(429);
  });
});

describe('lo simulado solo existe en local y pruebas', () => {
  it.each([
    ['POST', '/v1/checkout_sessions/:id/installments'],
    ['POST', '/v1/checkout_sessions/:id/installments/quote'],
    ['POST', '/v1/organizations/:orgId/installment_plans/:id/simulate_decision'],
    ['POST', '/v1/organizations/:orgId/installment_plans/:id/installments/:seq/simulate'],
  ] as const)('%s %s', (method, url) => {
    expect(app.hasRoute({ method, url })).toBe(true);
    expect(live.hasRoute({ method, url })).toBe(false);
  });
});
