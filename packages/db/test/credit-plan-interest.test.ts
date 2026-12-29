import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '../src/testing.js';

/**
 * #95 sobre `credit_plans` (0084): el interés al cliente lo decide el motor. El
 * programa de crédito no tiene país, así que no hay dictamen posible y cualquier
 * interés mayor que 0 se rechaza, aunque lo intente el rol admin y aunque exista
 * un dictamen para algún país.
 *
 * El trigger BEFORE corre antes que las claves foráneas: con interés 0 la fila
 * de prueba pasa el guard y cae después, en la clave foránea (23503).
 */
let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext();
}, 30_000);
afterAll(async () => {
  await ctx.close();
});

async function insertPlan(interestBps: number): Promise<string> {
  const id = randomUUID;
  try {
    await ctx.admin.query(
      `INSERT INTO credit_plans
         (tenant_id, consumer_id, line_id, authorization_id, capture_event_id, currency, principal,
          installments_count, interval_days, interest_bps, policy_id, terms, merchant_name)
       VALUES ($1, $2, $3, $4, $5, 'VES', 10000, 3, 14, $6, $7, '{}', 'Bodega')`,
      [id(), id(), id(), id(), id(), interestBps, id()]
    );
    return 'inserted';
  } catch (e) {
    return (e as { code: string }).code;
  }
}

describe('#95: interés de credit_plans bajo el guard del motor (0084)', () => {
  it('sin interés pasa el guard (y falla después, por la clave foránea)', async () => {
    expect(await insertPlan(0)).toBe('23503');
  });

  it('cualquier interés se rechaza: no hay dictamen sin jurisdicción', async () => {
    for (const bps of [1, 500, 50_000]) expect(await insertPlan(bps), `${bps} bps`).toBe('FV456');
  });

  it('un interés negativo tampoco entra', async () => {
    expect(await insertPlan(-1)).not.toBe('inserted');
  });
});
