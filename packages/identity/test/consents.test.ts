import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenantTransaction } from '@fluvia/db';
import { createTestContext, type TestContext } from '@fluvia/db/testing';
import {
  CONSENT_DOCUMENT_LOCALE_RE,
  CONSENT_DOCUMENT_SHA256_RE,
  CONSENT_DOCUMENT_VERSION_RE,
  ConsentPaymentIntentNotFoundError,
  ConsentService,
  CustomerNotFoundError,
  CustomerService,
  RecordConsentSchema,
  consentDocumentSha256,
  type RecordConsentInput,
} from '../src/index.js';

/**
 * Evidencia del consentimiento (RIESGOS-VE §4, bloqueo 8; migración 0079).
 * Unidad (hash y schema) + PG real: reglas de sujeto, inmutabilidad para todo
 * rol, guard FV457, FK compuesta sin oráculo cross-tenant, RLS, y que la
 * evidencia sobrevive al derecho al olvido (TM-05).
 */

const TERMS_TEXT = 'Términos de uso de prueba — versión 2026-12.\nSin cifras.';
const TERMS_SHA = consentDocumentSha256(TERMS_TEXT);
const DISCLOSURE_SHA = consentDocumentSha256('Divulgación previa de prueba');

let ctx: TestContext;
let consents: ConsentService;
let customers: CustomerService;
let org: string;
let orgB: string;

function terms(customerId: string, over: Partial<RecordConsentInput> = {}): RecordConsentInput {
  return {
    customerId,
    documentKind: 'terms_of_service',
    documentVersion: '2026-12.1',
    documentLocale: 'es-VE',
    documentSha256: TERMS_SHA,
    channel: 'hosted_checkout',
    ...over,
  };
}

async function newCustomer(tenantId: string): Promise<string> {
  const c = await customers.create(tenantId, { name: `C ${randomUUID().slice(0, 8)}` });
  return c.id;
}

async function newPaymentIntent(tenantId: string): Promise<string> {
  const m = await ctx.admin.query<{ id: string }>(
    `INSERT INTO merchants (tenant_id, name) VALUES ($1, $2) RETURNING id`,
    [tenantId, `M ${randomUUID().slice(0, 8)}`]
  );
  const pi = await ctx.admin.query<{ id: string }>(
    `INSERT INTO payment_intents (tenant_id, merchant_id, amount, currency)
     VALUES ($1, $2, 1000, 'USD') RETURNING id`,
    [tenantId, m.rows[0]!.id]
  );
  return pi.rows[0]!.id;
}

beforeAll(async () => {
  ctx = await createTestContext();
  consents = new ConsentService(ctx.app);
  customers = new CustomerService(ctx.app);
  org = await ctx.createTenant(`Consent ${randomUUID().slice(0, 8)}`);
  orgB = await ctx.createTenant(`Consent-B ${randomUUID().slice(0, 8)}`);
}, 30_000);

afterAll(async () => {
  await ctx.close();
});

describe('consentDocumentSha256', () => {
  it('is the SHA-256 of the UTF-8 bytes, lowercase hex (known vector)', () => {
    expect(consentDocumentSha256('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
    expect(consentDocumentSha256('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    );
  });

  it('does not normalize: whitespace, line endings and Unicode form change the hash', () => {
    const base = consentDocumentSha256('Cuota en bolívares');
    expect(consentDocumentSha256('Cuota en bolívares ')).not.toBe(base);
    expect(consentDocumentSha256('a\nb')).not.toBe(consentDocumentSha256('a\r\nb'));
    // NFC (í precompuesta) frente a NFD (i + acento combinante): bytes distintos.
    expect(consentDocumentSha256('bol\u00edvares')).not.toBe(
      consentDocumentSha256('boli\u0301vares')
    );
    expect(base).toMatch(CONSENT_DOCUMENT_SHA256_RE);
  });
});

describe('RecordConsentSchema', () => {
  const customerId = randomUUID();

  it('accepts terms and privacy with a customer, disclosure with a payment intent only', () => {
    expect(() => RecordConsentSchema.parse(terms(customerId))).not.toThrow();
    expect(() =>
      RecordConsentSchema.parse(terms(customerId, { documentKind: 'privacy_policy' }))
    ).not.toThrow();
    expect(() =>
      RecordConsentSchema.parse({
        paymentIntentId: randomUUID(),
        documentKind: 'pre_contract_disclosure',
        documentVersion: 'v1',
        documentLocale: 'es-CO',
        documentSha256: DISCLOSURE_SHA,
        channel: 'api',
      })
    ).not.toThrow();
  });

  it('requires customerId for terms/privacy and paymentIntentId for the disclosure', () => {
    const noCustomer = { ...terms(customerId) };
    delete noCustomer.customerId;
    expect(() => RecordConsentSchema.parse(noCustomer)).toThrow(/requires customerId/);
    expect(() =>
      RecordConsentSchema.parse({ ...noCustomer, documentKind: 'privacy_policy' })
    ).toThrow(/requires customerId/);
    // Un customer no sustituye a la compra en la divulgación previa.
    expect(() =>
      RecordConsentSchema.parse(terms(customerId, { documentKind: 'pre_contract_disclosure' }))
    ).toThrow(/requires paymentIntentId/);
  });

  it('rejects malformed version, locale, hash, kind, channel, ids and unknown keys', () => {
    const bad: Partial<RecordConsentInput>[] = [
      { documentVersion: '' },
      { documentVersion: '-v1' },
      { documentVersion: 'v 1' },
      { documentVersion: 'v'.repeat(65) },
      { documentLocale: 'es' },
      { documentLocale: 'es_VE' },
      { documentLocale: 'ES-ve' },
      { documentSha256: TERMS_SHA.toUpperCase() },
      { documentSha256: TERMS_SHA.slice(1) },
      { documentKind: 'marketing' as never },
      { channel: 'email' as never },
      { customerId: 'not-a-uuid' },
    ];
    for (const over of bad) {
      expect(
        () => RecordConsentSchema.parse(terms(customerId, over)),
        JSON.stringify(over)
      ).toThrow();
    }
    expect(() =>
      RecordConsentSchema.parse({ ...terms(customerId), ip: '1.2.3.4' } as RecordConsentInput)
    ).toThrow();
  });

  it('accepts the version boundary of 64 chars', () => {
    expect(() =>
      RecordConsentSchema.parse(terms(customerId, { documentVersion: 'v'.repeat(64) }))
    ).not.toThrow();
  });
});

describe('espejo TS ↔ SQL de los CHECK de formato (0079)', () => {
  it('each TS regex is exactly the regex of its CHECK constraint in the engine', async () => {
    const res = await ctx.admin.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'consent_records'::regclass AND contype = 'c'`
    );
    const patternOf = (column: string): string => {
      const def = res.rows.map((r) => r.def).find((d) => d.includes(`(${column} ~ '`));
      expect(def, `CHECK de ${column}`).toBeDefined();
      return /~ '(.*)'::text/.exec(def!)![1]!;
    };
    expect(patternOf('document_version')).toBe(CONSENT_DOCUMENT_VERSION_RE.source);
    expect(patternOf('document_locale')).toBe(CONSENT_DOCUMENT_LOCALE_RE.source);
    expect(patternOf('document_sha256')).toBe(CONSENT_DOCUMENT_SHA256_RE.source);
  });
});

describe('record + lectura (PG real, rol fluvia_app)', () => {
  it('records terms acceptance with the engine clock and returns a whitelisted DTO', async () => {
    const customerId = await newCustomer(org);
    const before = Date.now();
    const rec = await consents.record(org, terms(customerId));
    expect(Object.keys(rec).sort()).toEqual(
      [
        'acceptedAt',
        'channel',
        'customerId',
        'documentKind',
        'documentLocale',
        'documentSha256',
        'documentVersion',
        'id',
        'paymentIntentId',
      ].sort()
    );
    expect(rec).toMatchObject({
      customerId,
      paymentIntentId: null,
      documentKind: 'terms_of_service',
      documentVersion: '2026-12.1',
      documentLocale: 'es-VE',
      documentSha256: TERMS_SHA,
      channel: 'hosted_checkout',
    });
    // Margen de reloj entre el proceso de test y el motor.
    expect(Date.parse(rec.acceptedAt)).toBeGreaterThan(before - 5_000);
    expect(Date.parse(rec.acceptedAt)).toBeLessThan(Date.now() + 5_000);
  });

  it('records the pre-contract disclosure of a purchase without a customer', async () => {
    const intentId = await newPaymentIntent(org);
    const rec = await consents.record(org, {
      paymentIntentId: intentId,
      documentKind: 'pre_contract_disclosure',
      documentVersion: 'disc-1',
      documentLocale: 'es-VE',
      documentSha256: DISCLOSURE_SHA,
      channel: 'hosted_checkout',
    });
    expect(rec).toMatchObject({ customerId: null, paymentIntentId: intentId });
    const byIntent = await consents.listForPaymentIntent(org, intentId);
    expect(byIntent.map((r) => r.id)).toEqual([rec.id]);
  });

  it('does not deduplicate: accepting the same version twice is two facts', async () => {
    const customerId = await newCustomer(org);
    const a = await consents.record(org, terms(customerId));
    const b = await consents.record(org, terms(customerId));
    expect(a.id).not.toBe(b.id);
    const list = await consents.listForCustomer(org, customerId);
    expect(list).toHaveLength(2);
  });

  it('lists a customer history newest first and caps the limit', async () => {
    const customerId = await newCustomer(org);
    await consents.record(org, terms(customerId, { documentVersion: 'v1' }));
    await consents.record(org, terms(customerId, { documentVersion: 'v2' }));
    await consents.record(org, terms(customerId, { documentKind: 'privacy_policy' }));
    const all = await consents.listForCustomer(org, customerId);
    expect(all.map((r) => r.documentVersion)).toEqual(['2026-12.1', 'v2', 'v1']);
    expect(await consents.listForCustomer(org, customerId, 1)).toHaveLength(1);
    // Límites fuera de rango se acotan a [1, 100], no fallan ni devuelven todo.
    expect(await consents.listForCustomer(org, customerId, 0)).toHaveLength(1);
    expect(await consents.listForCustomer(org, customerId, 10_000)).toHaveLength(3);
  });

  it('hasAccepted matches the exact version and, if given, the exact text', async () => {
    const customerId = await newCustomer(org);
    await consents.record(org, terms(customerId));
    const q = { customerId, documentKind: 'terms_of_service' as const };
    expect(await consents.hasAccepted(org, { ...q, documentVersion: '2026-12.1' })).toBe(true);
    expect(
      await consents.hasAccepted(org, {
        ...q,
        documentVersion: '2026-12.1',
        documentSha256: TERMS_SHA,
      })
    ).toBe(true);
    // Misma versión, otro texto: la evidencia NO cubre un texto editado.
    expect(
      await consents.hasAccepted(org, {
        ...q,
        documentVersion: '2026-12.1',
        documentSha256: consentDocumentSha256(TERMS_TEXT + ' '),
      })
    ).toBe(false);
    expect(await consents.hasAccepted(org, { ...q, documentVersion: '2027-01' })).toBe(false);
    expect(
      await consents.hasAccepted(org, {
        customerId,
        documentKind: 'privacy_policy',
        documentVersion: '2026-12.1',
      })
    ).toBe(false);
  });
});

describe('sujeto: inexistente, de otro tenant o dado de baja', () => {
  it('rejects an unknown customer and an unknown payment intent', async () => {
    await expect(consents.record(org, terms(randomUUID()))).rejects.toBeInstanceOf(
      CustomerNotFoundError
    );
    await expect(
      consents.record(org, {
        paymentIntentId: randomUUID(),
        documentKind: 'pre_contract_disclosure',
        documentVersion: 'disc-1',
        documentLocale: 'es-VE',
        documentSha256: DISCLOSURE_SHA,
        channel: 'api',
      })
    ).rejects.toBeInstanceOf(ConsentPaymentIntentNotFoundError);
  });

  it('a subject of ANOTHER tenant gets the SAME error as a missing one (no oracle)', async () => {
    const foreignCustomer = await newCustomer(orgB);
    const foreignIntent = await newPaymentIntent(orgB);
    await expect(consents.record(org, terms(foreignCustomer))).rejects.toBeInstanceOf(
      CustomerNotFoundError
    );
    await expect(
      consents.record(org, {
        paymentIntentId: foreignIntent,
        documentKind: 'pre_contract_disclosure',
        documentVersion: 'disc-1',
        documentLocale: 'es-VE',
        documentSha256: DISCLOSURE_SHA,
        channel: 'api',
      })
    ).rejects.toBeInstanceOf(ConsentPaymentIntentNotFoundError);
    // Y nada quedó escrito en ninguno de los dos tenants.
    const n = await ctx.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM consent_records
       WHERE customer_id = $1 OR payment_intent_id = $2`,
      [foreignCustomer, foreignIntent]
    );
    expect(n.rows[0]!.n).toBe(0);
  });

  it('a soft-deleted customer cannot accept anything new', async () => {
    const customerId = await newCustomer(org);
    await customers.softDelete(org, customerId);
    await expect(consents.record(org, terms(customerId))).rejects.toBeInstanceOf(
      CustomerNotFoundError
    );
  });

  it('right to erasure (TM-05): history survives, new acceptances are refused', async () => {
    const customerId = await newCustomer(org);
    const rec = await consents.record(org, terms(customerId));
    await customers.erase(org, customerId);
    const history = await consents.listForCustomer(org, customerId);
    expect(history.map((r) => r.id)).toEqual([rec.id]);
    expect(history[0]!.documentSha256).toBe(TERMS_SHA);
    await expect(consents.record(org, terms(customerId))).rejects.toBeInstanceOf(
      CustomerNotFoundError
    );
  });
});

describe('motor: guard FV457, CHECK de sujeto e inmutabilidad', () => {
  it('the engine guard rejects a deleted customer with FV457 even bypassing the service', async () => {
    const customerId = await newCustomer(org);
    await customers.softDelete(org, customerId);
    await expect(
      withTenantTransaction(ctx.app, org, (c) =>
        c.query(
          `INSERT INTO consent_records (tenant_id, customer_id, document_kind, document_version,
             document_locale, document_sha256, channel)
           VALUES ($1, $2, 'terms_of_service', 'v1', 'es-VE', $3, 'api')`,
          [org, customerId, TERMS_SHA]
        )
      )
    ).rejects.toMatchObject({ code: 'FV457' });
  });

  it('accepted_at is ALWAYS the engine clock: an explicit value is ignored, for app and admin', async () => {
    const customerId = await newCustomer(org);
    const forged = `INSERT INTO consent_records (tenant_id, customer_id, document_kind,
         document_version, document_locale, document_sha256, channel, accepted_at)
       VALUES ($1, $2, 'terms_of_service', 'v1', 'es-VE', $3, 'api', $4)
       RETURNING accepted_at = now() AS engine_clock`;
    for (const at of ['2020-01-01T00:00:00Z', '2099-01-01T00:00:00Z']) {
      const params = [org, customerId, TERMS_SHA, at];
      const app = await withTenantTransaction(ctx.app, org, (c) =>
        c.query<{ engine_clock: boolean }>(forged, params)
      );
      expect(app.rows[0]!.engine_clock, `app ${at}`).toBe(true);
      const admin = await ctx.admin.query<{ engine_clock: boolean }>(forged, params);
      expect(admin.rows[0]!.engine_clock, `admin ${at}`).toBe(true);
    }
  });

  it('the subject CHECK holds even for admin (terms without customer, disclosure without intent)', async () => {
    await expect(
      ctx.admin.query(
        `INSERT INTO consent_records (tenant_id, document_kind, document_version,
           document_locale, document_sha256, channel)
         VALUES ($1, 'terms_of_service', 'v1', 'es-VE', $2, 'api')`,
        [org, TERMS_SHA]
      )
    ).rejects.toMatchObject({ code: '23514', constraint: 'consent_records_subject' });
    const customerId = await newCustomer(org);
    await expect(
      ctx.admin.query(
        `INSERT INTO consent_records (tenant_id, customer_id, document_kind, document_version,
           document_locale, document_sha256, channel)
         VALUES ($1, $2, 'pre_contract_disclosure', 'v1', 'es-VE', $3, 'api')`,
        [org, customerId, TERMS_SHA]
      )
    ).rejects.toMatchObject({ code: '23514', constraint: 'consent_records_subject' });
  });

  it('the composite FK blocks cross-tenant evidence even for admin', async () => {
    const customerA = await newCustomer(org);
    await expect(
      ctx.admin.query(
        `INSERT INTO consent_records (tenant_id, customer_id, document_kind, document_version,
           document_locale, document_sha256, channel)
         VALUES ($1, $2, 'terms_of_service', 'v1', 'es-VE', $3, 'api')`,
        [orgB, customerA, TERMS_SHA]
      )
    ).rejects.toMatchObject({
      code: '23503',
      constraint: 'consent_records_customer_coherence_fk',
    });
  });

  it('fluvia_app has no UPDATE/DELETE privilege on the evidence', async () => {
    const customerId = await newCustomer(org);
    const rec = await consents.record(org, terms(customerId));
    await expect(
      withTenantTransaction(ctx.app, org, (c) =>
        c.query(`UPDATE consent_records SET document_version = 'forged' WHERE id = $1`, [rec.id])
      )
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      withTenantTransaction(ctx.app, org, (c) =>
        c.query(`DELETE FROM consent_records WHERE id = $1`, [rec.id])
      )
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('not even admin can UPDATE, DELETE or TRUNCATE it (engine triggers)', async () => {
    const customerId = await newCustomer(org);
    const rec = await consents.record(org, terms(customerId));
    await expect(
      ctx.admin.query(`UPDATE consent_records SET document_sha256 = $2 WHERE id = $1`, [
        rec.id,
        DISCLOSURE_SHA,
      ])
    ).rejects.toThrow(/FLUVIA_IMMUTABLE: UPDATE/);
    await expect(
      ctx.admin.query(`DELETE FROM consent_records WHERE id = $1`, [rec.id])
    ).rejects.toThrow(/FLUVIA_IMMUTABLE: DELETE/);
    await expect(ctx.admin.query(`TRUNCATE consent_records`)).rejects.toThrow(
      /FLUVIA_IMMUTABLE: TRUNCATE/
    );
    const still = await consents.listForCustomer(org, customerId);
    expect(still[0]).toEqual(rec);
  });
});

describe('aislamiento por tenant (RLS)', () => {
  it('another tenant sees none of the evidence, by customer, by intent or by probe', async () => {
    const customerId = await newCustomer(org);
    const intentId = await newPaymentIntent(org);
    await consents.record(org, terms(customerId));
    await consents.record(org, {
      customerId,
      paymentIntentId: intentId,
      documentKind: 'pre_contract_disclosure',
      documentVersion: 'disc-1',
      documentLocale: 'es-VE',
      documentSha256: DISCLOSURE_SHA,
      channel: 'hosted_checkout',
    });
    expect(await consents.listForCustomer(orgB, customerId)).toEqual([]);
    expect(await consents.listForPaymentIntent(orgB, intentId)).toEqual([]);
    expect(
      await consents.hasAccepted(orgB, {
        customerId,
        documentKind: 'terms_of_service',
        documentVersion: '2026-12.1',
      })
    ).toBe(false);
    // Sin contexto de tenant, fluvia_app no ve ninguna fila.
    const client = await ctx.app.connect();
    try {
      const res = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM consent_records'
      );
      expect(res.rows[0]!.n).toBe(0);
    } finally {
      client.release();
    }
  });
});
