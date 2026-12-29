import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/index.js';

describe('loadConfig', () => {
  it('applies safe defaults in local', () => {
    const cfg = loadConfig({});
    expect(cfg.env).toBe('local');
    expect(cfg.port).toBe(3000);
    expect(cfg.logLevel).toBe('info');
    expect(cfg.db.app).toContain('fluvia_app');
  });

  it('coerces PORT and validates its range', () => {
    expect(loadConfig({ PORT: '8080' }).port).toBe(8080);
    expect(() => loadConfig({ PORT: '0' })).toThrow(ConfigError);
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(ConfigError);
  });

  it('rejects unknown NODE_ENV and LOG_LEVEL', () => {
    expect(() => loadConfig({ NODE_ENV: 'prod' })).toThrow(ConfigError);
    expect(() => loadConfig({ LOG_LEVEL: 'verbose' })).toThrow(ConfigError);
  });

  it('parses and validates WEBHOOK_SECRET_ENC_KEY_RETIRED (rotation keyring, ADR-0012)', () => {
    const k1 = '11'.repeat(32);
    const k2 = '22'.repeat(32);
    const currentDev = 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899';
    // Sin la env → keyring sin retiradas.
    expect(loadConfig({}).webhookSecretEncKeysRetired).toEqual([]);
    // Lista separada por comas, con espacios recortados.
    expect(
      loadConfig({ WEBHOOK_SECRET_ENC_KEY_RETIRED: ` ${k1}, ${k2} ` }).webhookSecretEncKeysRetired
    ).toEqual([k1, k2]);
    // Una retirada NO puede ser la clave actual (anti-mezcla).
    expect(() => loadConfig({ WEBHOOK_SECRET_ENC_KEY_RETIRED: currentDev })).toThrow(
      /must not include the current/i
    );
    // Cada retirada debe ser 64 hex.
    expect(() => loadConfig({ WEBHOOK_SECRET_ENC_KEY_RETIRED: 'nothex' })).toThrow(/64 hex/i);
    // Sin duplicados.
    expect(() => loadConfig({ WEBHOOK_SECRET_ENC_KEY_RETIRED: `${k1},${k1}` })).toThrow(
      /duplicate/i
    );
  });

  it('parses and validates MFA_SECRET_KEY_RETIRED (rotation keyring, ADR-0012)', () => {
    const k1 = '33'.repeat(32);
    const k2 = '44'.repeat(32);
    const currentDev = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
    // Sin la env → keyring sin retiradas.
    expect(loadConfig({}).mfaSecretKeysRetired).toEqual([]);
    // Lista separada por comas, con espacios recortados.
    expect(loadConfig({ MFA_SECRET_KEY_RETIRED: ` ${k1}, ${k2} ` }).mfaSecretKeysRetired).toEqual([
      k1,
      k2,
    ]);
    // Una retirada NO puede ser la clave actual (anti-mezcla).
    expect(() => loadConfig({ MFA_SECRET_KEY_RETIRED: currentDev })).toThrow(
      /must not include the current/i
    );
    // Cada retirada debe ser 64 hex.
    expect(() => loadConfig({ MFA_SECRET_KEY_RETIRED: 'nothex' })).toThrow(/64 hex/i);
    // Sin duplicados.
    expect(() => loadConfig({ MFA_SECRET_KEY_RETIRED: `${k1},${k1}` })).toThrow(/duplicate/i);
  });

  it('parses and validates API_KEY_HMAC_SECRET_RETIRED (pepper rotation, ADR-0012)', () => {
    const k1 = '55'.repeat(32);
    const k2 = '66'.repeat(32);
    const currentDev = 'ffeeddccbbaa00112233445566778899ffeeddccbbaa00112233445566778899';
    // Sin la env → sin peppers retirados.
    expect(loadConfig({}).apiKeyHmacSecretsRetired).toEqual([]);
    // Lista separada por comas, con espacios recortados.
    expect(
      loadConfig({ API_KEY_HMAC_SECRET_RETIRED: ` ${k1}, ${k2} ` }).apiKeyHmacSecretsRetired
    ).toEqual([k1, k2]);
    // Un retirado NO puede ser el pepper actual (anti-mezcla).
    expect(() => loadConfig({ API_KEY_HMAC_SECRET_RETIRED: currentDev })).toThrow(
      /must not include the current/i
    );
    // Cada retirado debe ser 64 hex.
    expect(() => loadConfig({ API_KEY_HMAC_SECRET_RETIRED: 'nothex' })).toThrow(/64 hex/i);
    // Sin duplicados.
    expect(() => loadConfig({ API_KEY_HMAC_SECRET_RETIRED: `${k1},${k1}` })).toThrow(/duplicate/i);
  });

  it('forbids development defaults outside local/test (credential mixing)', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/ADMIN_DATABASE_URL/);
    expect(() =>
      loadConfig({
        NODE_ENV: 'sandbox',
        ADMIN_DATABASE_URL: 'postgres://x',
        APP_DATABASE_URL: 'postgres://y',
        WORKER_DATABASE_URL: 'postgres://z',
      })
    ).toThrow(/RELAY_DATABASE_URL/);
    expect(() =>
      loadConfig({
        NODE_ENV: 'sandbox',
        ADMIN_DATABASE_URL: 'postgres://x',
        APP_DATABASE_URL: 'postgres://y',
        WORKER_DATABASE_URL: 'postgres://z',
        RELAY_DATABASE_URL: 'postgres://w',
      })
    ).toThrow(/AUTH_DATABASE_URL/);
    expect(() =>
      loadConfig({
        NODE_ENV: 'sandbox',
        ADMIN_DATABASE_URL: 'postgres://x',
        APP_DATABASE_URL: 'postgres://y',
        WORKER_DATABASE_URL: 'postgres://z',
        RELAY_DATABASE_URL: 'postgres://w',
        AUTH_DATABASE_URL: 'postgres://a',
      })
    ).toThrow(/INBOX_DATABASE_URL/);
    expect(() =>
      loadConfig({
        NODE_ENV: 'sandbox',
        ADMIN_DATABASE_URL: 'postgres://x',
        APP_DATABASE_URL: 'postgres://y',
        WORKER_DATABASE_URL: 'postgres://z',
        RELAY_DATABASE_URL: 'postgres://w',
        AUTH_DATABASE_URL: 'postgres://a',
        INBOX_DATABASE_URL: 'postgres://i',
      })
    ).toThrow(/WEBHOOK_DATABASE_URL/);
    expect(() =>
      loadConfig({
        NODE_ENV: 'sandbox',
        ADMIN_DATABASE_URL: 'postgres://x',
        APP_DATABASE_URL: 'postgres://y',
        WORKER_DATABASE_URL: 'postgres://z',
        RELAY_DATABASE_URL: 'postgres://w',
        AUTH_DATABASE_URL: 'postgres://a',
        INBOX_DATABASE_URL: 'postgres://i',
        WEBHOOK_DATABASE_URL: 'postgres://h',
      })
    ).toThrow(/REDIS_URL/);
    // F1-04b: la clave de cifrado MFA tambien es anti-mezcla.
    expect(() =>
      loadConfig({
        NODE_ENV: 'sandbox',
        ADMIN_DATABASE_URL: 'postgres://x',
        APP_DATABASE_URL: 'postgres://y',
        WORKER_DATABASE_URL: 'postgres://z',
        RELAY_DATABASE_URL: 'postgres://w',
        AUTH_DATABASE_URL: 'postgres://a',
        INBOX_DATABASE_URL: 'postgres://i',
        WEBHOOK_DATABASE_URL: 'postgres://h',
        REDIS_URL: 'redis://r',
      })
    ).toThrow(/MFA_SECRET_KEY/);
    // AUD-P2-015: el pepper HMAC de API keys tambien es anti-mezcla.
    expect(() =>
      loadConfig({
        NODE_ENV: 'sandbox',
        ADMIN_DATABASE_URL: 'postgres://x',
        APP_DATABASE_URL: 'postgres://y',
        WORKER_DATABASE_URL: 'postgres://z',
        RELAY_DATABASE_URL: 'postgres://w',
        AUTH_DATABASE_URL: 'postgres://a',
        INBOX_DATABASE_URL: 'postgres://i',
        WEBHOOK_DATABASE_URL: 'postgres://h',
        REDIS_URL: 'redis://r',
        MFA_SECRET_KEY: 'a'.repeat(64),
      })
    ).toThrow(/API_KEY_HMAC_SECRET/);
    // F3-03b: el secreto de webhooks del MockProvider tambien.
    expect(() =>
      loadConfig({
        NODE_ENV: 'sandbox',
        ADMIN_DATABASE_URL: 'postgres://x',
        APP_DATABASE_URL: 'postgres://y',
        WORKER_DATABASE_URL: 'postgres://z',
        RELAY_DATABASE_URL: 'postgres://w',
        AUTH_DATABASE_URL: 'postgres://a',
        INBOX_DATABASE_URL: 'postgres://i',
        WEBHOOK_DATABASE_URL: 'postgres://h',
        REDIS_URL: 'redis://r',
        MFA_SECRET_KEY: 'a'.repeat(64),
        API_KEY_HMAC_SECRET: 'b'.repeat(64),
      })
    ).toThrow(/MOCK_WEBHOOK_SECRET/);
    // F3-07: la clave de cifrado de secretos de endpoints tambien.
    expect(() =>
      loadConfig({
        NODE_ENV: 'sandbox',
        ADMIN_DATABASE_URL: 'postgres://x',
        APP_DATABASE_URL: 'postgres://y',
        WORKER_DATABASE_URL: 'postgres://z',
        RELAY_DATABASE_URL: 'postgres://w',
        AUTH_DATABASE_URL: 'postgres://a',
        INBOX_DATABASE_URL: 'postgres://i',
        WEBHOOK_DATABASE_URL: 'postgres://h',
        REDIS_URL: 'redis://r',
        MFA_SECRET_KEY: 'a'.repeat(64),
        API_KEY_HMAC_SECRET: 'b'.repeat(64),
        MOCK_WEBHOOK_SECRET: 'whsec_explicit_secret_value',
      })
    ).toThrow(/WEBHOOK_SECRET_ENC_KEY/);
  });

  it('accepts fully explicit non-local config', () => {
    const cfg = loadConfig({
      NODE_ENV: 'production',
      ADMIN_DATABASE_URL: 'postgres://a',
      APP_DATABASE_URL: 'postgres://b',
      WORKER_DATABASE_URL: 'postgres://c',
      RELAY_DATABASE_URL: 'postgres://e',
      AUTH_DATABASE_URL: 'postgres://d',
      REDIS_URL: 'redis://r',
      MFA_SECRET_KEY: 'a'.repeat(64),
      API_KEY_HMAC_SECRET: 'b'.repeat(64),
      INBOX_DATABASE_URL: 'postgres://i',
      WEBHOOK_DATABASE_URL: 'postgres://h',
      MOCK_WEBHOOK_SECRET: 'whsec_explicit_secret_value',
      WEBHOOK_SECRET_ENC_KEY: 'c'.repeat(64),
    });
    expect(cfg.env).toBe('production');
    expect(cfg.db.inbox).toBe('postgres://i');
    expect(cfg.db.worker).toBe('postgres://c');
    expect(cfg.db.relay).toBe('postgres://e');
  });

  it('parses relay toggles with safe defaults', () => {
    const cfg = loadConfig({});
    expect(cfg.relay).toEqual({ enabled: true, intervalMs: 1000 });
    expect(loadConfig({ RELAY_ENABLED: 'false' }).relay.enabled).toBe(false);
    expect(loadConfig({ RELAY_INTERVAL_MS: '250' }).relay.intervalMs).toBe(250);
    expect(() => loadConfig({ RELAY_INTERVAL_MS: '5' })).toThrow(ConfigError);
    expect(() => loadConfig({ RELAY_ENABLED: 'yes' })).toThrow(ConfigError);
  });

  it('parses drift-check toggles with safe defaults', () => {
    const cfg = loadConfig({});
    expect(cfg.driftCheck).toEqual({ enabled: true, intervalMs: 60_000 });
    expect(loadConfig({ DRIFT_CHECK_ENABLED: 'false' }).driftCheck.enabled).toBe(false);
    expect(loadConfig({ DRIFT_CHECK_INTERVAL_MS: '5000' }).driftCheck.intervalMs).toBe(5000);
    expect(() => loadConfig({ DRIFT_CHECK_INTERVAL_MS: '10' })).toThrow(ConfigError);
  });

  it('parses the worker metrics port with the standard default (F1-07)', () => {
    expect(loadConfig({}).workerMetricsPort).toBe(9464);
    expect(loadConfig({ WORKER_METRICS_PORT: '9100' }).workerMetricsPort).toBe(9100);
    expect(loadConfig({}).workerMetricsHost).toBe('0.0.0.0');
    expect(loadConfig({ WORKER_METRICS_HOST: '127.0.0.1' }).workerMetricsHost).toBe('127.0.0.1');
    expect(() => loadConfig({ WORKER_METRICS_HOST: 'evil.example.com' })).toThrow();
    expect(() => loadConfig({ WORKER_METRICS_PORT: '0' })).toThrow(ConfigError);
  });

  it('bounds the worker watchdog pool with safe defaults (follow-up #111)', () => {
    expect(loadConfig({}).workerQueryBounds).toEqual({
      statementTimeoutMs: 300_000,
      lockTimeoutMs: 30_000,
    });
    expect(
      loadConfig({ WORKER_STATEMENT_TIMEOUT_MS: '60000', WORKER_LOCK_TIMEOUT_MS: '5000' })
        .workerQueryBounds
    ).toEqual({ statementTimeoutMs: 60_000, lockTimeoutMs: 5_000 });
    // 0 = «sin límite» en Postgres: justo lo que la cota evita.
    expect(() => loadConfig({ WORKER_STATEMENT_TIMEOUT_MS: '0' })).toThrow(ConfigError);
    expect(() => loadConfig({ WORKER_LOCK_TIMEOUT_MS: '0' })).toThrow(ConfigError);
    // Segundos en lugar de ms (300 en vez de 300000) se rechaza, no se acepta en silencio.
    expect(() => loadConfig({ WORKER_STATEMENT_TIMEOUT_MS: '300' })).toThrow(ConfigError);
    expect(() => loadConfig({ WORKER_STATEMENT_TIMEOUT_MS: '7200000' })).toThrow(ConfigError);
  });

  it('parses inbox-processor toggles with safe defaults (F3-03b)', () => {
    expect(loadConfig({}).inbox).toEqual({ enabled: true, intervalMs: 1000 });
    expect(loadConfig({ INBOX_ENABLED: 'false' }).inbox.enabled).toBe(false);
    expect(() => loadConfig({ INBOX_INTERVAL_MS: '5' })).toThrow(ConfigError);
    expect(() => loadConfig({ MOCK_WEBHOOK_SECRET: 'short' })).toThrow(ConfigError);
  });

  it('parses attempts-watchdog toggles with safe defaults (F3-04)', () => {
    expect(loadConfig({}).attemptsWatchdog).toEqual({ enabled: true, intervalMs: 60_000 });
    expect(loadConfig({ ATTEMPTS_WATCHDOG_ENABLED: 'false' }).attemptsWatchdog.enabled).toBe(false);
    expect(() => loadConfig({ ATTEMPTS_WATCHDOG_INTERVAL_MS: '10' })).toThrow(ConfigError);
  });

  it('parses purge-job toggles with safe defaults (F1-09)', () => {
    expect(loadConfig({}).purge).toEqual({ enabled: true, intervalMs: 3_600_000 });
    expect(loadConfig({ PURGE_ENABLED: 'false' }).purge.enabled).toBe(false);
    expect(loadConfig({ PURGE_INTERVAL_MS: '60000' }).purge.intervalMs).toBe(60_000);
    expect(() => loadConfig({ PURGE_INTERVAL_MS: '10' })).toThrow(ConfigError);
  });

  it('treats empty string as missing (no silent empty credentials)', () => {
    expect(() => loadConfig({ NODE_ENV: 'production', ADMIN_DATABASE_URL: '' })).toThrow(
      ConfigError
    );
  });
});
