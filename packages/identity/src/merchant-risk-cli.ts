import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { loadConfig } from '@fluvia/config';
import { createPool } from '@fluvia/db';
import { MerchantRiskAdmin, type DenylistEntryDto, type MerchantRiskDto } from './merchant-risk.js';
import {
  SanctionsScreeningAdmin,
  type RescreenedMerchant,
  type SanctionsHitDto,
  type SanctionsHitStatus,
  type SanctionsImportDto,
} from './sanctions.js';

/**
 * CLI de riesgo de comercios (issue #92). Runbook: `docs/ops/runbooks/merchant-risk.md`.
 * Plano de PLATAFORMA: pool ADMIN; toda escritura exige razón y queda auditada
 * (`platform.operation`, riesgo alto).
 *
 *   pnpm --filter @fluvia/identity run merchant-risk -- screen [--include-undeclared]
 *   pnpm --filter @fluvia/identity run merchant-risk -- show --merchant <uuid>
 *   pnpm --filter @fluvia/identity run merchant-risk -- freeze \
 *     --merchant <uuid> --actor <uuid-operador> --reason "Filial de PDVSA (#92)"
 *   pnpm --filter @fluvia/identity run merchant-risk -- unfreeze \
 *     --merchant <uuid> --actor <uuid-operador> --reason "Falso positivo revisado por Legal"
 *   pnpm --filter @fluvia/identity run merchant-risk -- denylist-list [--include-retired]
 *   pnpm --filter @fluvia/identity run merchant-risk -- denylist-add \
 *     --pattern "Corporación Venezolana de Guayana" --actor <uuid> --reason "Legal 2026-12-01"
 *   pnpm --filter @fluvia/identity run merchant-risk -- denylist-retire \
 *     --id <uuid> --actor <uuid> --reason "Falso positivo"
 *
 * Sanciones (#90, migración 0071):
 *   pnpm --filter @fluvia/identity run merchant-risk -- sanctions-import \
 *     --sdn ./SDN.CSV --alt ./ALT.CSV --published 2026-11-28 --actor <uuid> --reason "Carga diaria" \
 *     [--dry-run] [--max-freezes 20]
 *   pnpm --filter @fluvia/identity run merchant-risk -- sanctions-status
 *   pnpm --filter @fluvia/identity run merchant-risk -- sanctions-rescreen --actor <uuid> --reason "…"
 *   pnpm --filter @fluvia/identity run merchant-risk -- sanctions-hits [--status open] [--merchant <uuid>]
 *   pnpm --filter @fluvia/identity run merchant-risk -- sanctions-clear \
 *     --hit <uuid> --actor <uuid> --reason "Homónimo: cédula distinta (Legal 2026-12-01)"
 *   pnpm --filter @fluvia/identity run merchant-risk -- sanctions-confirm \
 *     --hit <uuid> --actor <uuid> --reason "Coincide con la entidad listada"
 */

const COMMANDS = [
  'screen',
  'show',
  'freeze',
  'unfreeze',
  'denylist-list',
  'denylist-add',
  'denylist-retire',
  'sanctions-import',
  'sanctions-status',
  'sanctions-rescreen',
  'sanctions-hits',
  'sanctions-clear',
  'sanctions-confirm',
] as const;

const USAGE = `uso: merchant-risk <${COMMANDS.join('|')}> [opciones]
  screen           [--include-undeclared]
  show             --merchant <uuid>
  freeze|unfreeze  --merchant <uuid> --actor <uuid del operador> --reason <por qué>
  denylist-list    [--include-retired]
  denylist-add     --pattern <texto> --actor <uuid del operador> --reason <por qué>
  denylist-retire  --id <uuid> --actor <uuid del operador> --reason <por qué>
  sanctions-import --sdn <SDN.CSV> [--alt <ALT.CSV>] --published <YYYY-MM-DD>
                   --actor <uuid del operador> --reason <por qué>
                   [--min-parties <n>] [--allow-shrink] [--max-freezes <n>] [--dry-run]
  sanctions-status
  sanctions-rescreen --actor <uuid del operador> --reason <por qué>
  sanctions-hits   [--status open|cleared|confirmed] [--merchant <uuid>]
  sanctions-clear|sanctions-confirm --hit <uuid> --actor <uuid del operador> --reason <por qué>`;

// `pnpm run merchant-risk -- freeze …` reenvía el `--` literal.
const argv = process.argv.slice(2);
if (argv[0] === '--') argv.shift();

const { positionals, values } = parseArgs({
  args: argv,
  allowPositionals: true,
  options: {
    merchant: { type: 'string' },
    pattern: { type: 'string' },
    id: { type: 'string' },
    actor: { type: 'string' },
    reason: { type: 'string' },
    'include-undeclared': { type: 'boolean' },
    'include-retired': { type: 'boolean' },
    sdn: { type: 'string' },
    alt: { type: 'string' },
    published: { type: 'string' },
    'min-parties': { type: 'string' },
    'allow-shrink': { type: 'boolean' },
    'max-freezes': { type: 'string' },
    'dry-run': { type: 'boolean' },
    status: { type: 'string' },
    hit: { type: 'string' },
  },
});

const command = positionals[0] as (typeof COMMANDS)[number] | undefined;
if (!command || !COMMANDS.includes(command)) {
  console.error(USAGE);
  process.exit(2);
}

const showMerchant = (m: MerchantRiskDto): string =>
  [
    m.id,
    `tenant ${m.tenantId}`,
    JSON.stringify(m.name),
    m.country,
    m.status.toUpperCase(),
    `affiliation=${m.stateAffiliation ?? 'UNDECLARED'}`,
    `declaration=${m.affiliationDeclarationStatus}`,
  ].join(' | ');

const showEntry = (e: DenylistEntryDto): string =>
  [
    e.id,
    JSON.stringify(e.pattern),
    `added ${e.addedAt} by ${e.addedBy ?? 'migration'}`,
    e.retiredAt ? `retired ${e.retiredAt} by ${e.retiredBy ?? '?'}` : 'ACTIVE',
    `reason: ${e.reason}`,
  ].join(' | ');

const showImport = (i: SanctionsImportDto): string =>
  [
    i.id,
    i.source,
    `published ${i.publishedOn}`,
    `${i.entryCount} names (${i.skippedCount} skipped)`,
    `sdn sha256 ${i.primaryFileSha256}`,
    `alt sha256 ${i.aliasFileSha256 ?? 'none'}`,
    `imported ${i.importedAt} by ${i.importedBy}`,
  ].join(' | ');

const showHit = (h: SanctionsHitDto): string =>
  [
    h.id,
    h.status.toUpperCase(),
    `merchant ${h.merchantId}`,
    `tenant ${h.tenantId}`,
    `${JSON.stringify(h.merchantName)} ~ ${JSON.stringify(h.listedName)}`,
    `${h.source}#${h.sourceRef}`,
    `detected ${h.detectedAt}`,
    h.reviewedAt ? `reviewed ${h.reviewedAt} by ${h.reviewedBy ?? '?'}: ${h.reviewReason}` : '',
  ]
    .filter(Boolean)
    .join(' | ');

const showRescreened = (list: RescreenedMerchant[]): string => {
  const frozen = list.filter((r) => r.frozen);
  const hits = list.reduce((n, r) => n + r.hitsAdded, 0);
  const lines = [`${hits} new hits, ${frozen.length} merchants frozen`];
  for (const r of list) {
    lines.push(
      `  ${r.merchantId} | tenant ${r.tenantId} | +${r.hitsAdded} hits${r.frozen ? ' | FROZEN' : ''}`
    );
  }
  return lines.join('\n');
};

const HIT_STATUSES = ['open', 'cleared', 'confirmed'] as const;

const config = loadConfig();
const pool = createPool({ connectionString: config.db.admin });
const admin = new MerchantRiskAdmin(pool);
const sanctions = new SanctionsScreeningAdmin(pool);
const write = {
  actorId: values.actor ?? '',
  reason: values.reason ?? '',
};

try {
  switch (command) {
    case 'screen': {
      const found = await admin.screen({ includeUndeclared: values['include-undeclared'] });
      if (found.length === 0) console.log('No active merchants need review.');
      for (const f of found) console.log(`${f.findings.join(',')} | ${showMerchant(f.merchant)}`);
      break;
    }
    case 'show':
      console.log(showMerchant(await admin.getMerchant(values.merchant ?? '')));
      break;
    case 'freeze':
    case 'unfreeze': {
      const input = { merchantId: values.merchant ?? '', ...write };
      const res = command === 'freeze' ? await admin.freeze(input) : await admin.unfreeze(input);
      const label = command === 'freeze' ? 'FROZEN' : 'UNFROZEN';
      console.log(`${res.changed ? label : 'UNCHANGED'}: ${showMerchant(res.merchant)}`);
      break;
    }
    case 'denylist-list':
      for (const e of await admin.listDenylist({ includeRetired: values['include-retired'] })) {
        console.log(showEntry(e));
      }
      break;
    case 'denylist-add': {
      const res = await admin.addPattern({ pattern: values.pattern ?? '', ...write });
      console.log(`${res.created ? 'ADDED' : 'ALREADY ACTIVE'}: ${showEntry(res.entry)}`);
      break;
    }
    case 'denylist-retire':
      console.log(
        `RETIRED: ${showEntry(await admin.retirePattern({ id: values.id ?? '', ...write }))}`
      );
      break;
    case 'sanctions-import': {
      if (!values.sdn) throw new Error('--sdn <SDN.CSV> is required');
      const minParties =
        values['min-parties'] === undefined ? undefined : Number(values['min-parties']);
      const maxFreezes =
        values['max-freezes'] === undefined ? undefined : Number(values['max-freezes']);
      const res = await sanctions.importOfacSdn({
        sdnCsv: await readFile(values.sdn),
        altCsv: values.alt ? await readFile(values.alt) : undefined,
        publishedOn: values.published ?? '',
        minParties,
        allowShrink: values['allow-shrink'],
        maxFreezes,
        dryRun: values['dry-run'],
        ...write,
      });
      console.log(
        res.dryRun
          ? `DRY RUN (nothing saved): ${res.import.entryCount} names | ${res.parties} parties`
          : `IMPORTED: ${showImport(res.import)} | ${res.parties} parties`
      );
      console.log(showRescreened(res.rescreened));
      break;
    }
    case 'sanctions-status': {
      const latest = await sanctions.latestImport();
      console.log(latest ? `LATEST: ${showImport(latest)}` : 'No sanctions list imported yet.');
      const open = await sanctions.listHits({ status: 'open' });
      console.log(`${open.length} open hits`);
      break;
    }
    case 'sanctions-rescreen':
      console.log(showRescreened(await sanctions.rescreen(write)));
      break;
    case 'sanctions-hits': {
      const status = values.status as SanctionsHitStatus | undefined;
      if (status !== undefined && !HIT_STATUSES.includes(status)) {
        throw new Error(`--status must be one of ${HIT_STATUSES.join('|')}`);
      }
      const hits = await sanctions.listHits({ status, merchantId: values.merchant });
      if (hits.length === 0) console.log('No sanctions hits.');
      for (const h of hits) console.log(showHit(h));
      break;
    }
    case 'sanctions-clear':
    case 'sanctions-confirm': {
      const decision = command === 'sanctions-clear' ? 'cleared' : 'confirmed';
      const hit = await sanctions.reviewHit({ hitId: values.hit ?? '', decision, ...write });
      console.log(`${decision.toUpperCase()}: ${showHit(hit)}`);
      break;
    }
  }
} catch (err) {
  console.error(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  process.exitCode = 1;
} finally {
  await pool.end();
}
