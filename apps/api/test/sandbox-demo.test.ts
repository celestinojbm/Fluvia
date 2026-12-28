import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { Pool } from '@fluvia/db';
import { SandboxDemo, assertDemoAllowed, assertLoopbackDatabase } from '../demo/sandbox-demo.js';

/** Guardas de la herramienta de demo. El recorrido: demo-journey-smoke.test.ts. */

const LOCAL_API = 'http://127.0.0.1:3000';

describe('assertDemoAllowed', () => {
  it.each(['local', 'test'])('permite %s contra loopback', (env) => {
    for (const url of [LOCAL_API, 'http://localhost:3000', 'http://[::1]:3000']) {
      expect(() => assertDemoAllowed(env, url)).not.toThrow();
    }
  });

  it.each(['staging', 'production', 'sandbox', ''])('rechaza el entorno "%s"', (env) => {
    expect(() => assertDemoAllowed(env, LOCAL_API)).toThrow(/solo corre en local\/test/);
  });

  it.each([
    'http://api.example.com',
    'http://127.0.0.1.example.com:3000',
    'http://127.0.0.1@example.com',
    'http://0.0.0.0:3000',
    'https://127.0.0.1:3000',
    'file:///etc/passwd',
    'no-es-una-url',
  ])('rechaza la API %s', (url) => {
    expect(() => assertDemoAllowed('local', url)).toThrow(/loopback|inválida/);
  });

  it('el constructor aplica la guarda sin tocar el pool', () => {
    const untouchable = new Proxy({} as Pool, {
      get: () => {
        throw new Error('no debe usarse el pool');
      },
    });
    expect(
      () =>
        new SandboxDemo({
          env: 'production',
          appPool: untouchable,
          apiUrl: LOCAL_API,
          mockWebhookSecret: 'x',
        })
    ).toThrow(/solo corre en local\/test/);
  });
});

describe('assertLoopbackDatabase', () => {
  it.each(['127.0.0.1:5432', 'localhost', '[::1]:5432'])('permite %s', (host) => {
    expect(() => assertLoopbackDatabase(`postgres://u:clave@${host}/fluvia`)).not.toThrow();
  });

  it.each([
    'postgres://u:clave@db.example.com:5432/fluvia',
    'postgres://u:clave@127.0.0.1.example.com/fluvia',
    'postgres://u:clave@127.0.0.1/fluvia?host=db.example.com',
    'postgres:///fluvia',
    'clave-no-es-una-url',
  ])('rechaza %s sin mostrar la URL', (url) => {
    expect(() => assertLoopbackDatabase(url)).toThrow(/^(?!.*clave).*APP_DATABASE_URL$/);
  });
});

describe('CLI', () => {
  const apiDir = fileURLToPath(new URL('..', import.meta.url));
  const ORG = '00000000-0000-4000-8000-000000000000';

  async function cli(...args: string[]) {
    return cliWithEnv({}, ...args);
  }

  async function cliWithEnv(
    env: Record<string, string>,
    ...args: string[]
  ): Promise<{ code: number; out: string; err: string }> {
    try {
      const r = await promisify(execFile)(
        process.execPath,
        ['--import', 'tsx', 'demo/sandbox-demo-cli.ts', ...args],
        { cwd: apiDir, env: { ...process.env, NODE_ENV: 'test', ...env } }
      );
      return { code: 0, out: r.stdout, err: r.stderr };
    } catch (e) {
      const failure = e as { code: number; stdout: string; stderr: string };
      return { code: failure.code, out: failure.stdout, err: failure.stderr };
    }
  }

  it('sin comando muestra la ayuda', async () => {
    const r = await cli();
    expect(r.code).toBe(0);
    expect(r.out).toContain('settlement-report');
  }, 30_000);

  it.each<[string, string[], RegExp]>([
    ['organización ausente', ['release'], /--org debe ser un UUID/],
    ['comando desconocido', ['borrar', '--org', ORG], /comando desconocido/],
    ['opción desconocida', ['release', '--org', ORG, '--force'], /--force/],
    ['importe decimal', ['dispute-open', '--org', ORG, '--amount', '10.5'], /entero positivo/],
    [
      'resultado inválido',
      ['pse', '--org', ORG, '--payment', ORG, '--result', 'maybe'],
      /succeeded o failed/,
    ],
    ['API remota', ['release', '--org', ORG, '--api', 'http://api.example.com'], /loopback/],
  ])(
    '%s: sale con 1 y un mensaje sin stack',
    async (_name, args, message) => {
      const r = await cli(...args);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(message);
      expect(r.err).not.toMatch(/\n\s+at /);
    },
    30_000
  );

  it('BD remota: se niega antes de conectar', async () => {
    const r = await cliWithEnv(
      { APP_DATABASE_URL: 'postgres://u:clave@db.example.com:5432/fluvia' },
      'release',
      '--org',
      ORG
    );
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/APP_DATABASE_URL/);
    expect(r.err).not.toContain('clave');
  }, 30_000);
});
