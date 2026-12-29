import type { ReactNode } from 'react';
import { MESSAGES, type Locale } from '../messages';

/**
 * F6.5D — descarga CSV. Formulario GET nativo, sin JavaScript: el navegador
 * guarda el archivo y la página no cambia.
 */
function ExportForm({
  action,
  locale,
  children,
}: {
  action: string;
  locale: Locale;
  children: ReactNode;
}) {
  const t = MESSAGES[locale];
  return (
    <form className="card export-form" method="get" action={action} aria-label={t.exportTitle}>
      <input type="hidden" name="lang" value={locale} />
      {children}
      <button className="btn" type="submit">
        {t.exportCsv}
      </button>
    </form>
  );
}

export function RangeExportForm({
  orgId,
  resource,
  locale,
}: {
  orgId: string;
  resource: 'payment-intents' | 'payouts';
  locale: Locale;
}) {
  const t = MESSAGES[locale];
  return (
    <ExportForm action={`/api/orgs/${orgId}/exports/${resource}`} locale={locale}>
      <label>
        {t.exportFrom}
        <input type="date" name="from" />
      </label>
      <label>
        {t.exportTo}
        <input type="date" name="to" />
      </label>
    </ExportForm>
  );
}

export function EntriesExportForm({
  orgId,
  reportId,
  locale,
}: {
  orgId: string;
  reportId: string;
  locale: Locale;
}) {
  const t = MESSAGES[locale];
  return (
    <ExportForm
      action={`/api/orgs/${orgId}/exports/settlement-reports/${reportId}`}
      locale={locale}
    >
      <label>
        {t.colStatus}
        <select name="status" defaultValue="">
          <option value="">{t.exportAll}</option>
          <option value="matched">{t.reconMatched}</option>
          <option value="amount_mismatch">{t.reconAmountMismatch}</option>
          <option value="currency_mismatch">{t.reconCurrencyMismatch}</option>
          <option value="missing_in_ledger">{t.reconMissingLedger}</option>
          <option value="missing_at_provider">{t.reconMissingProvider}</option>
        </select>
      </label>
    </ExportForm>
  );
}
