import { formatAmount, formatMinor, MESSAGES, type Locale } from '../messages';
import {
  liveAdjustment,
  type CaseAdjustment,
  type CaseSeverity,
  type CaseStatus,
  type OperationalCase,
  type OperationalCaseDetail,
} from './api';
import { AckButton, AdjustmentDecision, ProposeForm, ResolveForm } from './case-actions';

/**
 * Vistas de casos operativos + ajustes con four-eyes (F4-03c-ii). La lista y el
 * marco del detalle son presentación pura (server components, renderizables en
 * jsdom); las ACCIONES (acknowledge/resolve/propose/approve/reject) son islas
 * cliente. Tablas accesibles (`caption`, `th scope`). Solo se muestran acciones a
 * roles con `reconciliation:manage` (`canManage`, hint de UX); la API decide.
 */

const CASE_TYPE: Record<Locale, Record<string, string>> = {
  es: {
    reconciliation_discrepancy: 'Diferencia de conciliación',
    provider_conflict: 'El proveedor contradice lo registrado',
  },
  en: {
    reconciliation_discrepancy: 'Reconciliation discrepancy',
    provider_conflict: 'Provider contradicts our record',
  },
};
const caseTypeLabel = (type: string, locale: Locale): string => CASE_TYPE[locale][type] ?? type;

const SUBJECT: Record<
  Locale,
  Record<'payment_attempt' | 'refund' | 'payout' | 'dispute', string>
> = {
  es: {
    payment_attempt: 'Cobro',
    refund: 'Devolución',
    payout: 'Pago al banco',
    dispute: 'Disputa',
  },
  en: { payment_attempt: 'Charge', refund: 'Refund', payout: 'Payout', dispute: 'Dispute' },
};

const DISCREPANCY: Record<Locale, Record<string, string>> = {
  es: {
    amount_mismatch: 'El importe no coincide',
    currency_mismatch: 'La moneda no coincide',
    missing_in_ledger: 'Está en el proveedor y no en el libro',
    missing_at_provider: 'Está en el libro y no en el proveedor',
    second_charge_reference: 'El proveedor informa otro cargo por el mismo cobro',
    dispute_exceeds_charge: 'Se disputa un cobro que ya se había devuelto',
    dispute_charge_mismatch: 'Se disputa un cobro que aquí no consta como cobrado',
  },
  en: {
    amount_mismatch: 'Amounts differ',
    currency_mismatch: 'Currencies differ',
    missing_in_ledger: 'At the provider, not in the ledger',
    missing_at_provider: 'In the ledger, not at the provider',
    second_charge_reference: 'The provider reports another charge for the same payment',
    dispute_exceeds_charge: 'Dispute on a charge that was already refunded',
    dispute_charge_mismatch: 'Dispute on a charge not recorded as paid here',
  },
};
const OUTCOME: Record<Locale, Record<string, string>> = {
  es: {
    succeeded: 'realizado',
    paid: 'pagado',
    failed: 'fallido',
    canceled: 'cancelado',
    expired: 'vencido',
    won: 'ganada',
    lost: 'perdida',
  },
  en: { canceled: 'cancelled' },
};

/** `failed_then_succeeded` ⇒ «Registrado: fallido. El proveedor informa después: realizado». */
function discrepancyLabel(status: string | null, locale: Locale): string {
  if (!status) return '—';
  const known = DISCREPANCY[locale][status];
  if (known) return known;
  const [was, now] = status.split('_then_');
  if (!was || !now) return status;
  const word = (v: string): string => OUTCOME[locale][v] ?? v;
  return locale === 'es'
    ? `Registrado: ${word(was)}. El proveedor informa después: ${word(now)}`
    : `Recorded: ${word(was)}. The provider later reported: ${word(now)}`;
}

function shortId(v: string): string {
  return v.length > 12 ? `${v.slice(0, 8)}…${v.slice(-4)}` : v;
}
function when(v: string | null): string {
  return v ? v.replace('T', ' ').slice(0, 10) : '—';
}

function severityLabel(sev: CaseSeverity, t: (typeof MESSAGES)[Locale]): string {
  return { low: t.sevLow, medium: t.sevMedium, high: t.sevHigh, critical: t.sevCritical }[sev];
}
function SeverityBadge({ sev, t }: { sev: CaseSeverity; t: (typeof MESSAGES)[Locale] }) {
  return <span className={`badge sev-${sev}`}>{severityLabel(sev, t)}</span>;
}
function StatusBadge({ status }: { status: CaseStatus }) {
  return <span className={`badge badge-${status}`}>{status}</span>;
}

const CASE_FILTERS: Array<{
  value?: CaseStatus;
  key: 'filterAll' | 'filterOpen' | 'filterAcknowledged' | 'filterResolved';
}> = [
  { value: undefined, key: 'filterAll' },
  { value: 'open', key: 'filterOpen' },
  { value: 'acknowledged', key: 'filterAcknowledged' },
  { value: 'resolved', key: 'filterResolved' },
];

export function CasesList({
  cases,
  orgId,
  locale,
  activeStatus,
  signOutHref,
}: {
  cases: OperationalCase[];
  orgId: string;
  locale: Locale;
  activeStatus?: CaseStatus;
  signOutHref: string;
}) {
  const t = MESSAGES[locale];
  const langQ = locale === 'en' ? '&lang=en' : '';
  return (
    <main className="dash" aria-labelledby="cases-title">
      <header className="dash-head">
        <div>
          <h1 id="cases-title">{t.casesTitle}</h1>
          <p className="org">
            <a href={`/o/${orgId}`}>{t.backToDashboard}</a>
          </p>
        </div>
        <a className="signout" href={signOutHref}>
          {t.signOut}
        </a>
      </header>

      <nav className="filters" aria-label={t.colStatus}>
        {CASE_FILTERS.map((f) => {
          const href = `/o/${orgId}/cases${f.value ? `?status=${f.value}` : ''}${
            f.value ? langQ : locale === 'en' ? '?lang=en' : ''
          }`;
          const active = activeStatus === f.value;
          return (
            <a
              key={f.key}
              href={href}
              className={`filter${active ? ' filter-active' : ''}`}
              aria-current={active ? 'page' : undefined}
            >
              {t[f.key]}
            </a>
          );
        })}
      </nav>

      <section className="card">
        {cases.length === 0 ? (
          <p className="empty">{t.casesEmpty}</p>
        ) : (
          <div
            className="table-wrap"
            tabIndex={0}
            role="group"
            aria-label="Tabla (desplazable con teclado)"
          >
            <table>
              <caption className="sr-only">{t.casesTitle}</caption>
              <thead>
                <tr>
                  <th scope="col">{t.colCase}</th>
                  <th scope="col">{t.colType}</th>
                  <th scope="col">{t.colSeverity}</th>
                  <th scope="col">{t.colStatus}</th>
                  <th scope="col">{t.fldProviderRef}</th>
                  <th scope="col">{t.colCreated}</th>
                </tr>
              </thead>
              <tbody>
                {cases.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <a href={`/o/${orgId}/cases/${c.id}${locale === 'en' ? '?lang=en' : ''}`}>
                        <code>{shortId(c.id)}</code>
                      </a>
                    </td>
                    <td>{caseTypeLabel(c.case_type, locale)}</td>
                    <td>
                      <SeverityBadge sev={c.severity} t={t} />
                    </td>
                    <td>
                      <StatusBadge status={c.status} />
                    </td>
                    <td>{c.provider_ref ? <code>{c.provider_ref}</code> : '—'}</td>
                    <td>{when(c.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <p className="notice">{t.sandboxNotice}</p>
    </main>
  );
}

function AdjustmentsTable({
  adjustments,
  orgId,
  locale,
  canManage,
}: {
  adjustments: CaseAdjustment[];
  orgId: string;
  locale: Locale;
  canManage: boolean;
}) {
  const t = MESSAGES[locale];
  if (adjustments.length === 0) return <p className="empty">{t.noAdjustments}</p>;
  const dirLabel = (d: CaseAdjustment['direction']) =>
    d === 'debit_differences' ? t.dirDebit : t.dirCredit;
  return (
    <div
      className="table-wrap"
      tabIndex={0}
      role="group"
      aria-label="Tabla (desplazable con teclado)"
    >
      <table>
        <caption className="sr-only">{t.adjustmentsTitle}</caption>
        <thead>
          <tr>
            <th scope="col">{t.colAmount}</th>
            <th scope="col">{t.colDirection}</th>
            <th scope="col">{t.colReason}</th>
            <th scope="col">{t.colStatus}</th>
            <th scope="col">{t.colProposedBy}</th>
            {canManage && <th scope="col">{t.colAction}</th>}
          </tr>
        </thead>
        <tbody>
          {adjustments.map((a) => (
            <tr key={a.id}>
              <td>{formatAmount(a.amount, a.currency, locale)}</td>
              <td>{dirLabel(a.direction)}</td>
              <td>{a.reason}</td>
              <td>
                <span className={`badge badge-${a.status}`}>{a.status}</span>
              </td>
              <td>
                <code>{shortId(a.proposed_by_user_id)}</code>
              </td>
              {canManage && (
                <td>
                  {a.status === 'proposed' ? (
                    <AdjustmentDecision orgId={orgId} adjustmentId={a.id} locale={locale} />
                  ) : (
                    '—'
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function CaseDetail({
  kase,
  orgId,
  locale,
  canManage,
  signOutHref,
}: {
  kase: OperationalCaseDetail;
  orgId: string;
  locale: Locale;
  canManage: boolean;
  signOutHref: string;
}) {
  const t = MESSAGES[locale];
  const live = liveAdjustment(kase.adjustments);
  const canAcknowledge = canManage && kase.status === 'open';
  const canWork = canManage && kase.status !== 'resolved';
  // El monto de la discrepancia (provider vs ledger) siembra la propuesta.
  const suggested = kase.provider_amount ?? kase.ledger_amount ?? null;
  // ...y su moneda: la del MISMO lado que el monto sugerido, nunca la del otro.
  const suggestedCurrency =
    (kase.provider_amount !== null ? kase.provider_currency : kase.ledger_currency) ?? undefined;
  const money = (v: number | null, currency?: string | null) =>
    v !== null && currency ? formatAmount(v, currency, locale) : formatMinor(v, locale);

  return (
    <main className="dash" aria-labelledby="case-title">
      <header className="dash-head">
        <div>
          <h1 id="case-title">{t.caseDetail}</h1>
          <p className="org">
            <a href={`/o/${orgId}/cases${locale === 'en' ? '?lang=en' : ''}`}>{t.backToList}</a> ·{' '}
            <code>{shortId(kase.id)}</code> · <SeverityBadge sev={kase.severity} t={t} />{' '}
            <StatusBadge status={kase.status} />
          </p>
        </div>
        <a className="signout" href={signOutHref}>
          {t.signOut}
        </a>
      </header>

      <section className="card" aria-label={t.caseDetail}>
        <dl className="kv">
          <dt>{t.colType}</dt>
          <dd>{caseTypeLabel(kase.case_type, locale)}</dd>
          <dt>{t.fldDiscrepancy}</dt>
          <dd>{discrepancyLabel(kase.discrepancy_status, locale)}</dd>
          {kase.subject_type && kase.subject_id ? (
            <>
              <dt>{SUBJECT[locale][kase.subject_type]}</dt>
              <dd>
                <code>{kase.subject_id}</code>
              </dd>
            </>
          ) : null}
          <dt>{t.fldProviderRef}</dt>
          <dd>{kase.provider_ref ? <code>{kase.provider_ref}</code> : '—'}</dd>
          <dt>{t.colLedger}</dt>
          <dd>{money(kase.ledger_amount, kase.ledger_currency)}</dd>
          <dt>{t.colProviderAmount}</dt>
          <dd>{money(kase.provider_amount, kase.provider_currency)}</dd>
          {kase.resolution && (
            <>
              <dt>{t.fldResolution}</dt>
              <dd>{kase.resolution}</dd>
            </>
          )}
        </dl>
        {canAcknowledge && <AckButton orgId={orgId} caseId={kase.id} locale={locale} />}
      </section>

      <section className="card" aria-labelledby="adj-h">
        <h2 id="adj-h">{t.adjustmentsTitle}</h2>
        <AdjustmentsTable
          adjustments={kase.adjustments}
          orgId={orgId}
          locale={locale}
          canManage={canManage}
        />
        {canWork &&
          (live ? (
            <p className="hint">{t.liveAdjustmentNote}</p>
          ) : (
            <ProposeForm
              orgId={orgId}
              caseId={kase.id}
              locale={locale}
              defaultAmount={suggested}
              defaultCurrency={suggestedCurrency}
            />
          ))}
      </section>

      {canWork && (
        <section className="card" aria-label={t.resolveAction}>
          <ResolveForm orgId={orgId} caseId={kase.id} locale={locale} />
        </section>
      )}
      <p className="notice">{t.sandboxNotice}</p>
    </main>
  );
}
