import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '@fluvia/db/testing';
import { CustomerNotFoundError, CustomerService } from '../src/index.js';

/**
 * F3-05a — CustomerService contra PG real: validación, update parcial (null
 * limpia, metadata reemplaza), baja lógica idempotente y aislamiento por tenant.
 */

let ctx: TestContext;
let service: CustomerService;
let org: string;
let orgB: string;

beforeAll(async () => {
  ctx = await createTestContext();
  service = new CustomerService(ctx.app);
  org = await ctx.createTenant(`Cust ${randomUUID().slice(0, 8)}`);
  orgB = await ctx.createTenant(`Cust-B ${randomUUID().slice(0, 8)}`);
}, 30_000);

afterAll(async () => {
  await ctx.close();
});

describe('create + validación', () => {
  it('creates a customer with whitelisted fields and defaults metadata to {}', async () => {
    const c = await service.create(org, { email: 'ana@example.com', name: 'Ana' });
    expect(c.id).toBeTruthy();
    expect(c.email).toBe('ana@example.com');
    expect(c.name).toBe('Ana');
    expect(c.phone).toBeNull();
    expect(c.metadata).toEqual({});
  });

  it('allows DUPLICATE emails (Stripe semantics: email is not unique)', async () => {
    await service.create(org, { email: 'dup@example.com', name: 'One' });
    const two = await service.create(org, { email: 'dup@example.com', name: 'Two' });
    expect(two.id).toBeTruthy();
    const list = await service.list(org, 100);
    expect(list.filter((c) => c.email === 'dup@example.com')).toHaveLength(2);
  });

  it('requires at least one of email/name/phone', async () => {
    await expect(service.create(org, { description: 'solo desc' })).rejects.toThrow(/at least one/);
  });

  it('rejects invalid email, oversized metadata and unknown keys', async () => {
    await expect(service.create(org, { email: 'not-an-email' })).rejects.toThrow();
    const tooMany = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, 'v']));
    await expect(service.create(org, { name: 'x', metadata: tooMany })).rejects.toThrow(
      /at most 50/
    );
    // Clave desconocida => anti mass-assignment.
    await expect(
      service.create(org, { name: 'x', is_admin: true } as unknown as { name: string })
    ).rejects.toThrow();
  });
});

describe('get + list', () => {
  it('get returns the customer; a foreign tenant gets not found (RLS)', async () => {
    const c = await service.create(org, { name: 'Visible' });
    expect((await service.get(org, c.id)).id).toBe(c.id);
    await expect(service.get(orgB, c.id)).rejects.toThrow(CustomerNotFoundError);
  });

  it('list is tenant-scoped, newest-first, and excludes soft-deleted', async () => {
    const isolated = await ctx.createTenant(`Cust-L ${randomUUID().slice(0, 8)}`);
    const first = await service.create(isolated, { name: 'First' });
    const second = await service.create(isolated, { name: 'Second' });
    const list = await service.list(isolated, 100);
    expect(list.map((c) => c.id)).toEqual([second.id, first.id]);

    await service.softDelete(isolated, first.id);
    const after = await service.list(isolated, 100);
    expect(after.map((c) => c.id)).toEqual([second.id]);
  });
});

describe('update parcial', () => {
  it('changes only present keys; null clears a field; metadata REPLACES the bag', async () => {
    const c = await service.create(org, {
      email: 'u@example.com',
      name: 'Name',
      phone: '+57 300',
      metadata: { a: '1', b: '2' },
    });
    // Solo name; el resto intacto.
    const r1 = await service.update(org, c.id, { name: 'New Name' });
    expect(r1.name).toBe('New Name');
    expect(r1.email).toBe('u@example.com');
    expect(r1.phone).toBe('+57 300');
    expect(r1.metadata).toEqual({ a: '1', b: '2' });

    // null limpia phone; metadata reemplaza (no merge).
    const r2 = await service.update(org, c.id, { phone: null, metadata: { c: '3' } });
    expect(r2.phone).toBeNull();
    expect(r2.metadata).toEqual({ c: '3' });
    expect(r2.name).toBe('New Name');
  });

  it('rejects an empty update and updates on a foreign/missing customer are not found', async () => {
    const c = await service.create(org, { name: 'X' });
    await expect(service.update(org, c.id, {})).rejects.toThrow(/at least one field/);
    await expect(service.update(orgB, c.id, { name: 'hack' })).rejects.toThrow(
      CustomerNotFoundError
    );
  });
});

describe('softDelete', () => {
  it('is idempotent and hides the customer from get/list; foreign tenant is not found', async () => {
    const c = await service.create(org, { name: 'ToDelete' });
    await service
      .softDelete(orgB, c.id)
      .catch((e) => expect(e).toBeInstanceOf(CustomerNotFoundError));
    const del1 = await service.softDelete(org, c.id);
    expect(del1.deleted).toBe(true);
    // Segundo borrado: no es error de estado.
    const del2 = await service.softDelete(org, c.id);
    expect(del2.deleted).toBe(true);
    await expect(service.get(org, c.id)).rejects.toThrow(CustomerNotFoundError);
  });
});

describe('documento de identidad (#86 — cédula venezolana del cliente)', () => {
  it('stores the cédula canonically and returns it in the DTO', async () => {
    const c = await service.create(org, {
      name: 'María',
      id_document: { type: 've_cedula', number: 'v-12.345.678' },
    });
    expect(c.idDocument).toEqual({ type: 've_cedula', number: 'V12345678' });
    expect((await service.get(org, c.id)).idDocument).toEqual({
      type: 've_cedula',
      number: 'V12345678',
    });
    const row = await ctx.admin.query<{ t: string; n: string }>(
      'SELECT id_document_type AS t, id_document_number AS n FROM customers WHERE id = $1',
      [c.id]
    );
    expect(row.rows[0]).toEqual({ t: 've_cedula', n: 'V12345678' });
  });

  it('defaults to null and counts as the only identifier', async () => {
    expect((await service.create(org, { name: 'Sin doc' })).idDocument).toBeNull();
    const onlyDoc = await service.create(org, {
      id_document: { type: 've_cedula', number: 'E-81.234.567' },
    });
    expect(onlyDoc.idDocument?.number).toBe('E81234567');
    expect(onlyDoc.name).toBeNull();
  });

  it('allows the same cédula on two customers (no uniqueness, like email)', async () => {
    const doc = { type: 've_cedula' as const, number: 'V7654321' };
    await service.create(org, { name: 'Uno', id_document: doc });
    const two = await service.create(org, { name: 'Dos', id_document: doc });
    expect(two.idDocument).toEqual(doc);
  });

  it('rejects invalid cédulas, unknown types and extra keys before touching the DB', async () => {
    for (const number of ['12345678', 'J12345678', 'V123456789', 'V-0', 'V12345O78']) {
      await expect(
        service.create(org, { name: 'x', id_document: { type: 've_cedula', number } })
      ).rejects.toThrow(/invalid Venezuelan cédula/);
    }
    await expect(
      service.create(org, {
        name: 'x',
        id_document: { type: 'co_cc', number: '1020304050' } as unknown as {
          type: 've_cedula';
          number: string;
        },
      })
    ).rejects.toThrow();
    await expect(
      service.create(org, {
        name: 'x',
        id_document: { type: 've_cedula', number: 'V1', verified: true } as unknown as {
          type: 've_cedula';
          number: string;
        },
      })
    ).rejects.toThrow();
  });

  it('update sets, replaces and clears the document as a pair; other fields stay', async () => {
    const c = await service.create(org, { name: 'Cambia', email: 'cambia@example.com' });
    const set = await service.update(org, c.id, {
      id_document: { type: 've_cedula', number: 'V 1.111.111' },
    });
    expect(set.idDocument).toEqual({ type: 've_cedula', number: 'V1111111' });
    expect(set.email).toBe('cambia@example.com');

    const renamed = await service.update(org, c.id, { name: 'Otro nombre' });
    expect(renamed.idDocument).toEqual({ type: 've_cedula', number: 'V1111111' });

    const cleared = await service.update(org, c.id, { id_document: null });
    expect(cleared.idDocument).toBeNull();
    const row = await ctx.admin.query<{ t: string | null; n: string | null }>(
      'SELECT id_document_type AS t, id_document_number AS n FROM customers WHERE id = $1',
      [c.id]
    );
    expect(row.rows[0]).toEqual({ t: null, n: null });

    await expect(
      service.update(org, c.id, { id_document: { type: 've_cedula', number: 'V' } })
    ).rejects.toThrow(/invalid Venezuelan cédula/);
  });

  it('the engine enforces the pair, the known type and the canonical format (23514)', async () => {
    const insert = (type: string | null, num: string | null) =>
      ctx.admin.query(
        `INSERT INTO customers (tenant_id, name, id_document_type, id_document_number)
         VALUES ($1, 'motor', $2, $3)`,
        [org, type, num]
      );
    const cases: Array<[string | null, string | null, string]> = [
      ['ve_cedula', null, 'customers_id_document_pair'],
      [null, 'V12345678', 'customers_id_document_pair'],
      ['co_cc', '1020304050', 'customers_id_document_type_known'],
      ['ve_cedula', 'V-12.345.678', 'customers_id_document_format'], // no canónica
      ['ve_cedula', 'V012345', 'customers_id_document_format'],
      ['ve_cedula', 'V123456789', 'customers_id_document_format'],
      ['ve_cedula', 'v12345678', 'customers_id_document_format'],
      ['ve_cedula', 'J12345678', 'customers_id_document_format'],
    ];
    for (const [type, num, constraint] of cases) {
      await expect(insert(type, num)).rejects.toMatchObject({ code: '23514', constraint });
    }
    await expect(insert('ve_cedula', 'E1')).resolves.toBeDefined();
    await expect(insert(null, null)).resolves.toBeDefined();
  });

  it('the runtime role (RLS) cannot write a malformed document either', async () => {
    const c = await service.create(org, { name: 'Runtime' });
    const client = await ctx.app.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [org]);
      await expect(
        client.query(
          `UPDATE customers SET id_document_type = 've_cedula', id_document_number = 'V-1'
           WHERE id = $1`,
          [c.id]
        )
      ).rejects.toMatchObject({ code: '23514' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('erase (TM-05) wipes the document together with the rest of the PII', async () => {
    const c = await service.create(org, {
      name: 'Borrable',
      id_document: { type: 've_cedula', number: 'V-23.456.789' },
    });
    await service.erase(org, c.id);
    const row = await ctx.admin.query<{ t: string | null; n: string | null; leak: boolean }>(
      `SELECT id_document_type AS t, id_document_number AS n,
              customers::text LIKE '%23456789%' AS leak
       FROM customers WHERE id = $1`,
      [c.id]
    );
    expect(row.rows[0]).toEqual({ t: null, n: null, leak: false });
  });
});
