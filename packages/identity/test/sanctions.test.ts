import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '@fluvia/db/testing';
import {
  IdentityService,
  MERCHANT_SANCTIONS_HOLD_SQLSTATE,
  MerchantRiskAdmin,
  MerchantSanctionsHoldError,
  OfacCsvFormatError,
  SanctionsHitAlreadyReviewedError,
  SanctionsHitNotFoundError,
  SanctionsListTooSmallError,
  SanctionsMassFreezeError,
  SanctionsScreeningAdmin,
  parseCsv,
  parseOfacSdnCsv,
} from '../src/index.js';

/**
 * #90 — filtrado SDN de OFAC de comercios (migración 0071).
 *
 * Parte 1: parser de los CSV de OFAC (sin BD).
 * Parte 2: el motor contra PG real.
 *
 * Aislamiento: la lista vigente es GLOBAL y cada carga la reemplaza. Los tests
 * de este archivo corren en serie y cada uno carga su propia lista con palabras
 * únicas (`zq…`), así que no congelan comercios de otros archivos que corren en
 * paralelo. Todos cargan con `allowShrink` porque la lista anterior es la del
 * test previo.
 */

// ---------------------------------------------------------------------------
// Parte 1 — parser
// ---------------------------------------------------------------------------

describe('parseCsv', () => {
  it('comillas, comas y comillas escapadas dentro de un campo; CRLF; SUB final', () => {
    const csv = '1,"A, ""B"" C",-0- \r\n2,"multi\nline",x\r\n\u001a';
    expect(parseCsv(csv, 'sdn')).toEqual([
      { line: 1, fields: ['1', 'A, "B" C', '-0- '] },
      { line: 2, fields: ['2', 'multi\nline', 'x'] },
    ]);
  });

  it('ignora líneas en blanco', () => {
    expect(parseCsv('1,a\n\n2,b\n', 'sdn').map((r) => r.fields)).toEqual([
      ['1', 'a'],
      ['2', 'b'],
    ]);
  });

  it.each([
    ['comilla sin cerrar', '1,"abc\n'],
    ['comilla dentro de un campo sin comillas', '1,ab"c\n'],
    ['texto tras la comilla de cierre', '1,"ab"c\n'],
  ])('falla cerrado: %s', (_label, csv) => {
    expect(() => parseCsv(csv, 'sdn')).toThrow(OfacCsvFormatError);
  });
});

describe('parseOfacSdnCsv', () => {
  const SDN = [
    '36,"AEROCARIBBEAN AIRLINES",-0- ,"CUBA",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"Havana, Cuba."',
    '173,"ANGLO-CARIBBEAN CO., LTD.",-0- ,"CUBA",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ',
    '306,"MADURO MOROS, Nicolas","individual","VENEZUELA-EO13692",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ',
    '9000,"BARCO UNO","vessel","IRAN",-0- ,"9HXX","Crude Oil Tanker",-0- ,-0- ,"Malta",-0- ,-0- ',
  ].join('\r\n');
  const ALT = [
    '36,12,"aka","AERO-CARIBBEAN",-0- ',
    '306,500,"fka","MADURO, Nico",-0- ',
    '9000,700,"aka","BARCO DOS",-0- ',
  ].join('\r\n');

  it('personas y entidades con sus alias; buques y aeronaves fuera', () => {
    const parsed = parseOfacSdnCsv(SDN, ALT);
    expect(parsed.parties).toBe(3);
    expect(parsed.skippedVesselsAndAircraft).toBe(2);
    expect(parsed.entries).toEqual([
      {
        sourceRef: '36',
        aliasRef: null,
        name: 'AEROCARIBBEAN AIRLINES',
        nameKind: 'primary',
        partyType: 'entity',
        programs: 'CUBA',
      },
      {
        sourceRef: '173',
        aliasRef: null,
        name: 'ANGLO-CARIBBEAN CO., LTD.',
        nameKind: 'primary',
        partyType: 'entity',
        programs: 'CUBA',
      },
      {
        sourceRef: '306',
        aliasRef: null,
        name: 'MADURO MOROS, Nicolas',
        nameKind: 'primary',
        partyType: 'individual',
        programs: 'VENEZUELA-EO13692',
      },
      {
        sourceRef: '36',
        aliasRef: '12',
        name: 'AERO-CARIBBEAN',
        nameKind: 'aka',
        partyType: 'entity',
        programs: 'CUBA',
      },
      {
        sourceRef: '306',
        aliasRef: '500',
        name: 'MADURO, Nico',
        nameKind: 'fka',
        partyType: 'individual',
        programs: 'VENEZUELA-EO13692',
      },
    ]);
  });

  it.each([
    ['menos de 4 columnas', '1,"X"', undefined],
    ['ent_num no numérico', 'A1,"X",-0- ,"P"', undefined],
    ['ent_num repetido', '1,"X",-0- ,"P"\n1,"Y",-0- ,"P"', undefined],
    ['nombre vacío', '1,-0- ,-0- ,"P"', undefined],
    ['SDN_Type desconocido', '1,"X","company","P"', undefined],
    ['alias de una parte que no está en SDN.CSV', '1,"X",-0- ,"P"', '2,1,"aka","Y",-0- '],
    ['alt_type desconocido', '1,"X",-0- ,"P"', '1,1,"weak","Y",-0- '],
    ['alt_num repetido', '1,"X",-0- ,"P"', '1,1,"aka","Y",-0- \n1,1,"aka","Z",-0- '],
  ])('falla cerrado: %s', (_label, sdn, alt) => {
    expect(() => parseOfacSdnCsv(sdn, alt)).toThrow(OfacCsvFormatError);
  });

  it('el error dice el archivo y la línea', () => {
    expect(() => parseOfacSdnCsv('1,"X",-0- ,"P"\n2,"Y","boat","P"')).toThrow(
      'SDN.CSV line 2: unknown SDN_Type "boat"'
    );
  });
});

// ---------------------------------------------------------------------------
// Parte 2 — motor (PG real)
// ---------------------------------------------------------------------------

let ctx: TestContext;
let service: IdentityService;
let risk: MerchantRiskAdmin;
let sanctions: SanctionsScreeningAdmin;
const OPS = randomUUID();
let refSeq = 1_000_000 + Math.floor(Math.random() * 1_000_000);

beforeAll(async () => {
  ctx = await createTestContext();
  service = new IdentityService(ctx.app);
  risk = new MerchantRiskAdmin(ctx.admin);
  sanctions = new SanctionsScreeningAdmin(ctx.admin);
}, 30_000);

afterAll(async () => {
  await ctx.close();
});

/** Palabra única: solo la usan los nombres de este test. */
const word = () => `zq${randomUUID().replace(/-/g, '').slice(0, 10)}`;

interface ListParty {
  name: string;
  type?: 'individual' | 'entity';
  aliases?: string[];
}

/** Carga una lista SDN sintética y devuelve los ent_num asignados. */
async function importList(parties: ListParty[], extra: { reason?: string } = {}) {
  const refs: string[] = [];
  const sdn: string[] = [];
  const alt: string[] = [];
  for (const p of parties) {
    const ref = String(refSeq++);
    refs.push(ref);
    const type = p.type === 'individual' ? '"individual"' : '-0- ';
    sdn.push(
      `${ref},"${p.name}",${type},"VENEZUELA-EO13850",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- `
    );
    for (const a of p.aliases ?? []) alt.push(`${ref},${refSeq++},"aka","${a}",-0- `);
  }
  const result = await sanctions.importOfacSdn({
    sdnCsv: Buffer.from(sdn.join('\r\n') + '\r\n\u001a', 'latin1'),
    altCsv: Buffer.from(alt.join('\r\n'), 'latin1'),
    publishedOn: '2026-11-28',
    actorId: OPS,
    reason: extra.reason ?? 'test import',
    minParties: 1,
    allowShrink: true,
  });
  return { refs, result };
}

async function newMerchant(name: string) {
  const org = await ctx.createTenant();
  const m = await service.createMerchant(org, { name, stateAffiliation: 'none' });
  return { org, m };
}

async function statusOf(merchantId: string) {
  const res = await ctx.admin.query<{ status: string }>(
    'SELECT status FROM merchants WHERE id = $1',
    [merchantId]
  );
  return res.rows[0]!.status;
}

describe('alta de comercios contra la lista', () => {
  it('coincidencia: el comercio nace congelado, la coincidencia queda registrada y el motor corta su dinero', async () => {
    const w = word();
    const { refs } = await importList([
      { name: `${w.toUpperCase()} MOROS, Nicolas`, type: 'individual' },
    ]);
    // Otro orden, tildes y mayúsculas distintas, más palabras.
    const { org, m } = await newMerchant(`Bodegón Nicolás ${w} Moros`);
    expect(m.status).toBe('frozen');

    const hits = await sanctions.listHits({ merchantId: m.id });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      tenantId: org,
      status: 'open',
      source: 'ofac_sdn',
      sourceRef: refs[0],
      listedName: `${w.toUpperCase()} MOROS, Nicolas`,
      merchantName: `Bodegón Nicolás ${w} Moros`,
    });
    // Mismo guard que usan intents, attempts y payouts (0069).
    await expect(
      ctx.admin.query('SELECT fluvia_assert_merchant_active($1)', [m.id])
    ).rejects.toMatchObject({ code: 'FV453' });
  });

  it('formas societarias y artículos no impiden la coincidencia', async () => {
    const w = word();
    await importList([{ name: `INVERSIONES ${w.toUpperCase()}, C.A.` }]);
    const { m } = await newMerchant(`Inversiones ${w}`);
    expect(m.status).toBe('frozen');
  });

  // El comercio elige su propio nombre: letras de ancho completo, tildes fuera de
  // la tabla de 0069 o una letra cirílica idéntica a la latina no deben bastar
  // para esquivar la lista.
  it.each([
    ['ancho completo', 'ＣＯＮＶＩＡＳＡ'],
    ['cedilla (ş)', 'Conviaşa'],
    ['i cirílica (і, U+0456)', 'Convіasa'],
    ['a cirílica (а, U+0430)', 'Conviаsa'],
  ])('un nombre con %s no esquiva la coincidencia', async (_label, variant) => {
    const w = word();
    await importList([{ name: `CONVIASA ${w.toUpperCase()}` }]);
    const { m } = await newMerchant(`${variant} ${w} Tours`);
    expect(m.status).toBe('frozen');
  });

  it('ł, ø y ß se pliegan a su letra latina', async () => {
    const w = word();
    await importList([{ name: `PETROLEOS OSTERSUND STRASSE ${w.toUpperCase()}` }]);
    const { m } = await newMerchant(`Petrołeos Østersund Straße ${w}`);
    expect(m.status).toBe('frozen');
  });

  it('un CSV en UTF-8 con tildes coincide (no se decodifica a ciegas como latin1)', async () => {
    const w = word();
    const ref = String(refSeq++);
    const sdn = `${ref},"PETRÓLEOS ${w.toUpperCase()}, S.A.",-0- ,"VENEZUELA-EO13850",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- \r\n`;
    await sanctions.importOfacSdn({
      sdnCsv: Buffer.from(sdn, 'utf8'),
      publishedOn: '2026-11-28',
      actorId: OPS,
      reason: 'utf8',
      minParties: 1,
      allowShrink: true,
    });
    const listed = await ctx.admin.query<{ name: string }>(
      `SELECT name FROM sanctions_list_entries WHERE source_ref = $1`,
      [ref]
    );
    expect(listed.rows[0]!.name).toBe(`PETRÓLEOS ${w.toUpperCase()}, S.A.`);
    const { m } = await newMerchant(`Petróleos ${w}`);
    expect(m.status).toBe('frozen');
  });

  it('coincide por un alias y registra el alias que coincidió', async () => {
    const [a, b] = [word(), word()];
    await importList([
      { name: `${a.toUpperCase()} TRADING`, aliases: [`${b.toUpperCase()} GROUP`] },
    ]);
    const { m } = await newMerchant(`${b} Group Caracas`);
    expect(m.status).toBe('frozen');
    expect((await sanctions.listHits({ merchantId: m.id }))[0]!.listedName).toBe(
      `${b.toUpperCase()} GROUP`
    );
  });

  it('principal y alias de la misma parte: una sola coincidencia, con el nombre principal', async () => {
    const w = word();
    await importList([{ name: `${w.toUpperCase()} HOLDING`, aliases: [w.toUpperCase()] }]);
    const { m } = await newMerchant(`${w} Holding`);
    const hits = await sanctions.listHits({ merchantId: m.id });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.listedName).toBe(`${w.toUpperCase()} HOLDING`);
  });

  it.each([
    ['solo una parte de las palabras', (w: string) => `${w} Bodegón`],
    ['la palabra pegada a otra', (w: string) => `X${w}moros Nicolas`],
  ])('sin coincidencia: %s', async (_label, nameFor) => {
    const w = word();
    await importList([{ name: `${w.toUpperCase()} MOROS, Nicolas`, type: 'individual' }]);
    const { m } = await newMerchant(nameFor(w));
    expect(m.status).toBe('active');
    expect(await sanctions.listHits({ merchantId: m.id })).toEqual([]);
  });

  it('el motor decide, no el servicio: un INSERT directo también queda congelado y registrado', async () => {
    const w = word();
    await importList([{ name: `${w.toUpperCase()} PETROLEUM` }]);
    const org = await ctx.createTenant();
    const res = await ctx.admin.query<{ id: string; status: string }>(
      `INSERT INTO merchants (tenant_id, name, state_affiliation) VALUES ($1, $2, 'none')
       RETURNING id, status`,
      [org, `${w} Petroleum`]
    );
    expect(res.rows[0]!.status).toBe('frozen');
    expect(await sanctions.listHits({ merchantId: res.rows[0]!.id })).toHaveLength(1);
  });

  it('renombrar (rol de runtime) a un nombre listado congela y registra; el orden de triggers lo permite', async () => {
    const w = word();
    await importList([{ name: `${w.toUpperCase()} LOGISTICS` }]);
    const { org, m } = await newMerchant(`Limpia ${word()}`);
    expect(m.status).toBe('active');

    const renamed = await service.updateMerchant(org, m.id, { name: `${w} Logistics` });
    expect(renamed.status).toBe('frozen');
    const hits = await sanctions.listHits({ merchantId: m.id });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.merchantName).toBe(`${w} Logistics`);
  });

  it('el comercio no ve sus coincidencias: ningún privilegio para fluvia_app', async () => {
    await expect(ctx.app.query('SELECT 1 FROM sanctions_screening_hits')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(ctx.app.query('SELECT 1 FROM sanctions_list_entries')).rejects.toMatchObject({
      code: '42501',
    });
  });
});

describe('revisión de coincidencias y descongelar', () => {
  async function frozenWithHit() {
    const w = word();
    const listName = `${w.toUpperCase()} MINING`;
    await importList([{ name: listName }]);
    const { org, m } = await newMerchant(`${w} Mining`);
    const [hit] = await sanctions.listHits({ merchantId: m.id });
    return { org, m, hit: hit!, w, listName };
  }

  it('con una coincidencia abierta, descongelar falla con FV454 (también por SQL directo)', async () => {
    const { m } = await frozenWithHit();
    await expect(
      risk.unfreeze({ merchantId: m.id, reason: 'intento', actorId: OPS })
    ).rejects.toBeInstanceOf(MerchantSanctionsHoldError);
    await expect(
      ctx.admin.query(`UPDATE merchants SET status = 'active' WHERE id = $1`, [m.id])
    ).rejects.toMatchObject({ code: MERCHANT_SANCTIONS_HOLD_SQLSTATE });
    expect(await statusOf(m.id)).toBe('frozen');
  });

  it('descartada (falso positivo): se audita y luego se puede descongelar', async () => {
    const { org, m, hit } = await frozenWithHit();
    const cleared = await sanctions.reviewHit({
      hitId: hit.id,
      decision: 'cleared',
      actorId: OPS,
      reason: 'Homónimo: RIF distinto',
    });
    expect(cleared).toMatchObject({
      status: 'cleared',
      reviewedBy: OPS,
      reviewReason: 'Homónimo: RIF distinto',
    });
    // Descartar no descongela por sí solo.
    expect(await statusOf(m.id)).toBe('frozen');

    const res = await risk.unfreeze({ merchantId: m.id, reason: 'Legal OK', actorId: OPS });
    expect(res).toMatchObject({ changed: true, merchant: { status: 'active' } });

    const audit = await ctx.admin.query<{
      tenant_id: string;
      reason: string;
      after: Record<string, unknown>;
    }>(
      `SELECT tenant_id, reason, after_summary AS after FROM audit_events
       WHERE action = 'platform.operation' AND resource_id = $1`,
      [hit.id]
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      tenant_id: org,
      reason: 'Homónimo: RIF distinto',
      after: { operation: 'sanctions_hit.clear', merchantId: m.id },
    });
  });

  it('confirmada: el comercio no puede volver a estar activo', async () => {
    const { m, hit } = await frozenWithHit();
    await sanctions.reviewHit({
      hitId: hit.id,
      decision: 'confirmed',
      actorId: OPS,
      reason: 'Es la entidad',
    });
    await expect(
      risk.unfreeze({ merchantId: m.id, reason: 'intento', actorId: OPS })
    ).rejects.toBeInstanceOf(MerchantSanctionsHoldError);
  });

  it('una coincidencia se revisa una sola vez', async () => {
    const { hit } = await frozenWithHit();
    await sanctions.reviewHit({ hitId: hit.id, decision: 'cleared', actorId: OPS, reason: 'fp' });
    await expect(
      sanctions.reviewHit({ hitId: hit.id, decision: 'confirmed', actorId: OPS, reason: 'otra' })
    ).rejects.toBeInstanceOf(SanctionsHitAlreadyReviewedError);
    await expect(
      sanctions.reviewHit({ hitId: randomUUID(), decision: 'cleared', actorId: OPS, reason: 'x' })
    ).rejects.toBeInstanceOf(SanctionsHitNotFoundError);
  });

  it('el motor protege la coincidencia: no se edita, no se reabre, no se borra', async () => {
    const { hit } = await frozenWithHit();
    await expect(
      ctx.admin.query(`UPDATE sanctions_screening_hits SET listed_name = 'otra' WHERE id = $1`, [
        hit.id,
      ])
    ).rejects.toThrow(/FLUVIA_IMMUTABLE/);
    await sanctions.reviewHit({ hitId: hit.id, decision: 'cleared', actorId: OPS, reason: 'fp' });
    await expect(
      ctx.admin.query(
        `UPDATE sanctions_screening_hits
         SET status = 'open', reviewed_by = NULL, reviewed_at = NULL, review_reason = NULL
         WHERE id = $1`,
        [hit.id]
      )
    ).rejects.toThrow(/already reviewed/);
    await expect(
      ctx.admin.query('DELETE FROM sanctions_screening_hits WHERE id = $1', [hit.id])
    ).rejects.toThrow(/FLUVIA_IMMUTABLE/);
  });

  it('un falso positivo descartado no reaparece al recargar la lista (clave = ent_num)', async () => {
    const { m, hit, listName } = await frozenWithHit();
    await sanctions.reviewHit({ hitId: hit.id, decision: 'cleared', actorId: OPS, reason: 'fp' });
    await risk.unfreeze({ merchantId: m.id, reason: 'Legal OK', actorId: OPS });

    // Misma parte (mismo ent_num) en una carga nueva.
    const sdn = `${hit.sourceRef},"${listName}",-0- ,"VENEZUELA-EO13850"`;
    const res = await sanctions.importOfacSdn({
      sdnCsv: Buffer.from(sdn),
      publishedOn: '2026-11-29',
      actorId: OPS,
      reason: 'recarga',
      minParties: 1,
      allowShrink: true,
    });
    expect(res.rescreened.find((r) => r.merchantId === m.id)).toBeUndefined();
    expect(await statusOf(m.id)).toBe('active');
    expect(await sanctions.listHits({ merchantId: m.id })).toHaveLength(1);
  });

  it('el descarte vale para ESE nombre: renombrarse al nombre listado exacto vuelve a congelar y abre otra coincidencia', async () => {
    const { org, m, hit, listName } = await frozenWithHit();
    await sanctions.reviewHit({ hitId: hit.id, decision: 'cleared', actorId: OPS, reason: 'fp' });
    await risk.unfreeze({ merchantId: m.id, reason: 'Legal OK', actorId: OPS });

    // Renombrado cosmético (mayúsculas, tildes, forma societaria): mismas
    // palabras comparables, el descarte sigue valiendo.
    const cosmetic = await service.updateMerchant(org, m.id, {
      name: `${m.name.toUpperCase()} C.A.`,
    });
    expect(cosmetic.status).toBe('active');
    expect(await sanctions.listHits({ merchantId: m.id })).toHaveLength(1);

    // El comercio, con su propio rol, se renombra al nombre listado exacto
    // más una palabra: Legal no revisó ESTE nombre.
    const renamed = await service.updateMerchant(org, m.id, { name: `${listName} Holding` });
    expect(renamed.status).toBe('frozen');
    const hits = await sanctions.listHits({ merchantId: m.id });
    expect(hits.map((h) => h.status).sort()).toEqual(['cleared', 'open']);
    expect(hits.find((h) => h.status === 'open')).toMatchObject({
      sourceRef: hit.sourceRef,
      merchantName: `${listName} Holding`,
    });
    await expect(
      risk.unfreeze({ merchantId: m.id, reason: 'intento', actorId: OPS })
    ).rejects.toBeInstanceOf(MerchantSanctionsHoldError);

    // El re-screening no duplica la coincidencia nueva.
    await sanctions.rescreen({ actorId: OPS, reason: 'verificación' });
    expect(await sanctions.listHits({ merchantId: m.id })).toHaveLength(2);
  });

  it('descartar una parte no libera de otra: con una segunda coincidencia abierta sigue retenido', async () => {
    const [a, b] = [word(), word()];
    await importList([{ name: a.toUpperCase() + ' ALFA' }, { name: b.toUpperCase() + ' BETA' }]);
    const { m } = await newMerchant(`${a} Alfa ${b} Beta`);
    const hits = await sanctions.listHits({ merchantId: m.id });
    expect(hits).toHaveLength(2);
    await sanctions.reviewHit({
      hitId: hits[0]!.id,
      decision: 'cleared',
      actorId: OPS,
      reason: 'fp',
    });
    await expect(
      risk.unfreeze({ merchantId: m.id, reason: 'intento', actorId: OPS })
    ).rejects.toBeInstanceOf(MerchantSanctionsHoldError);
  });
});

describe('carga de la lista y re-screening', () => {
  it('una carga nueva congela a los comercios existentes que ahora coinciden y lo audita', async () => {
    const w = word();
    const { m } = await newMerchant(`${w} Exportaciones`);
    expect(m.status).toBe('active');

    const { result } = await importList([{ name: `${w.toUpperCase()} EXPORTACIONES` }], {
      reason: 'Publicación OFAC 2026-11-28',
    });
    expect(result.rescreened).toContainEqual({
      merchantId: m.id,
      tenantId: expect.any(String),
      hitsAdded: 1,
      frozen: true,
    });
    expect(await statusOf(m.id)).toBe('frozen');

    const audit = await ctx.admin.query<{ reason: string; after: Record<string, unknown> }>(
      `SELECT reason, after_summary AS after FROM audit_events
       WHERE action = 'platform.operation' AND resource_type = 'sanctions_list'
         AND after_summary->>'importId' = $1`,
      [result.import.id]
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]!.reason).toBe('Publicación OFAC 2026-11-28');
    expect(audit.rows[0]!.after).toMatchObject({
      operation: 'sanctions_list.import',
      publishedOn: '2026-11-28',
      primaryFileSha256: result.import.primaryFileSha256,
      entryCount: 1,
    });
    expect(audit.rows[0]!.after.frozenMerchantIds).toContain(m.id);

    // Re-screening sin cambios: no duplica coincidencias ni vuelve a congelar.
    const again = await sanctions.rescreen({ actorId: OPS, reason: 'verificación' });
    expect(again.find((r) => r.merchantId === m.id)).toBeUndefined();
    expect(await sanctions.listHits({ merchantId: m.id })).toHaveLength(1);
  });

  it('guarda la evidencia de la carga: fecha publicada, SHA-256 y conteos', async () => {
    const w = word();
    const { result } = await importList([{ name: `${w.toUpperCase()} UNO` }, { name: 'S.A.' }]);
    expect(result.import).toMatchObject({
      source: 'ofac_sdn',
      publishedOn: '2026-11-28',
      entryCount: 1,
      // "S.A." no tiene palabras comparables: coincidiría con medio padrón.
      skippedCount: 1,
      importedBy: OPS,
    });
    expect(result.import.primaryFileSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await sanctions.latestImport()).toEqual(result.import);
    const entries = await ctx.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM sanctions_list_entries`
    );
    expect(entries.rows[0]!.n).toBe(1);
  });

  it('rechaza una lista por debajo del mínimo de partes', async () => {
    await expect(
      sanctions.importOfacSdn({
        sdnCsv: Buffer.from(`1,"${word()} UNO",-0- ,"P"`),
        publishedOn: '2026-11-28',
        actorId: OPS,
        reason: 'pequeña',
        minParties: 2,
      })
    ).rejects.toBeInstanceOf(SanctionsListTooSmallError);
  });

  it('rechaza una lista con menos de la mitad de partes que la vigente (archivo truncado) salvo --allow-shrink', async () => {
    const before = await sanctions.latestImport();
    await importList([
      { name: `${word()} A1` },
      { name: `${word()} B2` },
      { name: `${word()} C3` },
    ]);
    const vigente = await sanctions.latestImport();
    await expect(
      sanctions.importOfacSdn({
        sdnCsv: Buffer.from(`1,"${word()} UNO",-0- ,"P"`),
        publishedOn: '2026-11-29',
        actorId: OPS,
        reason: 'truncada',
        minParties: 1,
      })
    ).rejects.toBeInstanceOf(SanctionsListTooSmallError);
    // Nada a medias: la lista vigente y la última carga no cambiaron.
    expect(await sanctions.latestImport()).toEqual(vigente);
    expect(vigente).not.toEqual(before);
    const entries = await ctx.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM sanctions_list_entries`
    );
    expect(entries.rows[0]!.n).toBe(3);
  });

  it('una carga que congelaría a más comercios activos que el límite falla sin tocar nada; --dry-run los muestra', async () => {
    const w = word();
    const merchants = await Promise.all(
      ['Norte', 'Sur', 'Este'].map((s) => newMerchant(`${w} Repuestos ${s}`))
    );
    const ids = merchants.map(({ m }) => m.id).sort();
    const vigente = await sanctions.latestImport();
    const load = (opts: { maxFreezes?: number; dryRun?: boolean }) =>
      sanctions.importOfacSdn({
        sdnCsv: Buffer.from(`${refSeq++},"${w.toUpperCase()} REPUESTOS",-0- ,"P"`),
        publishedOn: '2026-11-29',
        actorId: OPS,
        reason: 'carga con muchos congelados',
        minParties: 1,
        allowShrink: true,
        ...opts,
      });
    const untouched = async () => {
      expect(await sanctions.latestImport()).toEqual(vigente);
      for (const id of ids) {
        expect(await statusOf(id)).toBe('active');
        expect(await sanctions.listHits({ merchantId: id })).toEqual([]);
      }
    };

    const err = await load({ maxFreezes: 2 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SanctionsMassFreezeError);
    expect([...(err as SanctionsMassFreezeError).merchantIds].sort()).toEqual(ids);
    await untouched();

    // Simulación: dice a quién congelaría, sin límite, y no deja rastro.
    const dry = await load({ maxFreezes: 0, dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(
      dry.rescreened
        .filter((r) => r.frozen)
        .map((r) => r.merchantId)
        .sort()
    ).toEqual(ids);
    await untouched();
    const audit = await ctx.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_events
       WHERE action = 'platform.operation' AND after_summary->>'importId' = $1`,
      [dry.import.id]
    );
    expect(audit.rows[0]!.n).toBe(0);

    // Con el límite subido a conciencia, carga y congela.
    const done = await load({ maxFreezes: 3 });
    expect(done.dryRun).toBe(false);
    for (const id of ids) expect(await statusOf(id)).toBe('frozen');
  });

  it('un archivo mal formado no toca la lista vigente', async () => {
    const vigente = await sanctions.latestImport();
    await expect(
      sanctions.importOfacSdn({
        sdnCsv: Buffer.from('esto no es un CSV de OFAC'),
        publishedOn: '2026-11-29',
        actorId: OPS,
        reason: 'basura',
        minParties: 1,
        allowShrink: true,
      })
    ).rejects.toBeInstanceOf(OfacCsvFormatError);
    expect(await sanctions.latestImport()).toEqual(vigente);
  });

  it('valida la fecha publicada', async () => {
    await expect(
      sanctions.importOfacSdn({
        sdnCsv: Buffer.from(`1,"${word()} UNO",-0- ,"P"`),
        publishedOn: '2026-02-30',
        actorId: OPS,
        reason: 'x',
        minParties: 1,
      })
    ).rejects.toThrow(/real date/);
  });

  it('la carga queda como evidencia: append-only', async () => {
    const latest = await sanctions.latestImport();
    await expect(
      ctx.admin.query(`UPDATE sanctions_list_imports SET reason = 'otra' WHERE id = $1`, [
        latest!.id,
      ])
    ).rejects.toThrow(/FLUVIA_IMMUTABLE/);
    await expect(
      ctx.admin.query('DELETE FROM sanctions_list_imports WHERE id = $1', [latest!.id])
    ).rejects.toThrow(/FLUVIA_IMMUTABLE/);
  });
});

describe('falla CERRADO si el dueño está sometido a RLS (cloud sin BYPASSRLS)', () => {
  // Todo dentro de una tx que se revierte: el rol y el cambio de dueño no los ve
  // ningún otro test (mismo patrón que sweep_merchant_risk, 0070).
  const blindRole = () => `san_blind_${randomUUID().replace(/-/g, '').slice(0, 8)}`;

  it('descongelar no ve 0 coincidencias: el guard lanza en lugar de dejar pasar', async () => {
    const w = word();
    await importList([{ name: `${w.toUpperCase()} BLIND` }]);
    const { m } = await newMerchant(`${w} Blind`);
    const role = blindRole();
    const client = await ctx.admin.connect();
    try {
      await client.query('BEGIN');
      await client.query(`CREATE ROLE ${role} NOLOGIN`);
      await client.query(
        `GRANT SELECT ON sanctions_screening_hits, sanctions_list_entries TO ${role}`
      );
      await client.query(`GRANT EXECUTE ON FUNCTION fluvia_sanctions_matches(TEXT) TO ${role}`);
      await client.query(
        `ALTER FUNCTION fluvia_merchant_sanctions_held(UUID, TEXT) OWNER TO ${role}`
      );
      await expect(
        client.query(`UPDATE merchants SET status = 'active' WHERE id = $1`, [m.id])
      ).rejects.toThrow(/FLUVIA_SANCTIONS_SCREEN_BLIND/);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect(await statusOf(m.id)).toBe('frozen');
  });

  it('el re-screening no devuelve un «nada que congelar» falso', async () => {
    const role = blindRole();
    const client = await ctx.admin.connect();
    try {
      await client.query('BEGIN');
      await client.query(`CREATE ROLE ${role} NOLOGIN`);
      await client.query(`GRANT SELECT, UPDATE ON merchants TO ${role}`);
      await client.query(`GRANT SELECT, INSERT ON sanctions_screening_hits TO ${role}`);
      await client.query(
        `GRANT EXECUTE ON FUNCTION fluvia_sanctions_rescreen_merchants() TO ${role}`
      );
      await client.query(`SET LOCAL ROLE ${role}`);
      await expect(
        client.query('SELECT * FROM fluvia_sanctions_rescreen_merchants()')
      ).rejects.toThrow(/FLUVIA_SANCTIONS_SCREEN_BLIND/);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('CLI merchant-risk sanctions-* (proceso real)', () => {
  // En este archivo y no en merchant-risk-cli.test.ts: la lista es global y
  // los archivos corren en paralelo; aquí los tests de la lista van en serie.
  const run = promisify(execFile);
  const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..');
  const tsx = join(pkgDir, 'node_modules', '.bin', 'tsx');

  async function cli(...args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
    try {
      const { stdout, stderr } = await run(tsx, ['src/merchant-risk-cli.ts', '--', ...args], {
        cwd: pkgDir,
        env: process.env,
        maxBuffer: 64 * 1024 * 1024,
      });
      return { stdout, stderr, code: 0 };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; code?: number };
      return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: e.code ?? 1 };
    }
  }

  it('import → hits → clear → unfreeze, con los archivos de OFAC desde disco', async () => {
    const w = word();
    const { m } = await newMerchant(`${w} Cli Trading`);
    expect(m.status).toBe('active');

    const dir = await mkdtemp(join(tmpdir(), 'fluvia-sdn-'));
    try {
      const ref = String(refSeq++);
      await writeFile(
        join(dir, 'SDN.CSV'),
        `${ref},"${w.toUpperCase()} CLI TRADING",-0- ,"VENEZUELA"\r\n\u001a`
      );
      await writeFile(
        join(dir, 'ALT.CSV'),
        `${ref},${refSeq++},"aka","${w.toUpperCase()} CLI",-0- \r\n`
      );

      const imported = await cli(
        'sanctions-import',
        '--sdn',
        join(dir, 'SDN.CSV'),
        '--alt',
        join(dir, 'ALT.CSV'),
        '--published',
        '2026-11-28',
        '--actor',
        OPS,
        '--reason',
        'Carga CLI',
        '--min-parties',
        '1',
        '--allow-shrink'
      );
      expect(imported.stderr).toBe('');
      expect(imported.code).toBe(0);
      expect(imported.stdout).toMatch(
        /^IMPORTED: .* \| published 2026-11-28 \| 2 names \(0 skipped\)/m
      );
      expect(imported.stdout).toContain(`${m.id} | tenant `);
      expect(imported.stdout).toContain('| FROZEN');

      const hits = await cli('sanctions-hits', '--status', 'open', '--merchant', m.id);
      expect(hits.code).toBe(0);
      const line = hits.stdout.split('\n').find((l) => l.includes(m.id))!;
      expect(line).toMatch(/^[0-9a-f-]{36} \| OPEN \|/);
      const hitId = line.split(' | ')[0]!;

      const blocked = await cli(
        'unfreeze',
        '--merchant',
        m.id,
        '--actor',
        OPS,
        '--reason',
        'intento'
      );
      expect(blocked.code).toBe(1);
      expect(blocked.stderr).toContain('MerchantSanctionsHoldError');

      const cleared = await cli(
        'sanctions-clear',
        '--hit',
        hitId,
        '--actor',
        OPS,
        '--reason',
        'Homónimo'
      );
      expect(cleared.code).toBe(0);
      expect(cleared.stdout).toMatch(/^CLEARED: .* \| CLEARED \|/);

      const unfrozen = await cli(
        'unfreeze',
        '--merchant',
        m.id,
        '--actor',
        OPS,
        '--reason',
        'Legal OK'
      );
      expect(unfrozen.code).toBe(0);
      expect(unfrozen.stdout).toMatch(/^UNFROZEN: /);

      const status = await cli('sanctions-status');
      expect(status.stdout).toMatch(/^LATEST: .* \| published 2026-11-28 \|/m);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('sanctions-hits rechaza un --status inválido', async () => {
    const res = await cli('sanctions-hits', '--status', 'todas');
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('--status must be one of open|cleared|confirmed');
  }, 60_000);
});
