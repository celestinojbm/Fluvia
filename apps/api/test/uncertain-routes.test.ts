import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PersonalServices } from '@fluvia/personal';
import type { UncertainPaymentResolver } from '@fluvia/payments-core';
import { registerProgramOpsRoutes } from '../src/routes/program-ops.js';
import type { Security } from '../src/security.js';

/** «Consultar ahora» con un elemento que no se pudo aplicar. */
const lines: string[] = [];
const app = Fastify({ logger: { stream: { write: (l: string) => void lines.push(l) } } });

beforeAll(async () => {
  const pass = async (req: { org?: unknown }) => {
    req.org = { organizationId: 'org-1' };
  };
  registerProgramOpsRoutes(app, {
    security: { session: pass, org: () => pass, stepUp: pass } as unknown as Security,
    personal: {} as PersonalServices,
    merchantResolver: {
      resolveTenant: async () => ({
        attempts: { resolved: 1, stillUncertain: 0, failed: 1 },
        refunds: { resolved: 0, stillUncertain: 0, failed: 0 },
        errors: [
          { kind: 'payment_attempt', id: 'a-1', error: 'error: violates check constraint "x_y"' },
        ],
      }),
    } as unknown as UncertainPaymentResolver,
    sandboxSimulation: false,
  });
  await app.ready();
});
afterAll(() => app.close());

describe('resolver inciertos del comercio', () => {
  it('cuenta los fallidos y deja el texto interno en el registro, no en la respuesta', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/organizations/o/uncertain/resolve' });
    expect(r.json()).toEqual({
      attempts: { resolved: 1, still_uncertain: 0, failed: 1 },
      refunds: { resolved: 0, still_uncertain: 0, failed: 0 },
    });
    expect(lines.join('')).toContain('x_y');
  });
});
