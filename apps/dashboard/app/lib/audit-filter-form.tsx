import { MESSAGES, type Locale } from '../messages';
import {
  AUDIT_ACTION_SUGGESTIONS,
  auditEventsHref,
  type AuditFilterKey,
  type AuditFilters,
} from './audit-filters';

/**
 * F6.5D — formulario GET nativo, sin JavaScript. No lleva el cursor: filtrar
 * siempre vuelve a la primera página.
 */
export function AuditFilterForm({
  orgId,
  locale,
  filters,
  invalid,
}: {
  orgId: string;
  locale: Locale;
  filters: AuditFilters;
  invalid: AuditFilterKey[];
}) {
  const t = MESSAGES[locale];
  const labels: Record<AuditFilterKey, string> = {
    action: t.colAction,
    result: t.colResult,
    risk_level: t.colRisk,
    actor_id: t.auditFilterActor,
    from: t.auditFilterFrom,
    to: t.auditFilterTo,
  };
  const field = (key: AuditFilterKey) => ({
    id: `audit-${key}`,
    name: key,
    defaultValue: filters[key] ?? '',
    'aria-invalid': invalid.includes(key) || undefined,
    'aria-describedby': invalid.includes(key) ? 'audit-filter-error' : undefined,
  });

  return (
    <form
      className="audit-filters"
      method="get"
      action={`/o/${orgId}/events`}
      aria-label={t.auditFilterTitle}
    >
      {locale === 'en' && <input type="hidden" name="lang" value="en" />}
      <div className="field-grid">
        <div>
          <label htmlFor="audit-action">{labels.action}</label>
          <input
            {...field('action')}
            type="text"
            list="audit-actions"
            autoComplete="off"
            spellCheck={false}
          />
          <datalist id="audit-actions">
            {AUDIT_ACTION_SUGGESTIONS.map((a) => (
              <option key={a} value={a} />
            ))}
          </datalist>
        </div>
        <div>
          <label htmlFor="audit-result">{labels.result}</label>
          <select {...field('result')}>
            <option value="">{t.filterAll}</option>
            <option value="success">{t.resultSuccess}</option>
            <option value="failure">{t.resultFailure}</option>
          </select>
        </div>
        <div>
          <label htmlFor="audit-risk_level">{labels.risk_level}</label>
          <select {...field('risk_level')}>
            <option value="">{t.filterAll}</option>
            <option value="low">{t.sevLow}</option>
            <option value="medium">{t.sevMedium}</option>
            <option value="high">{t.sevHigh}</option>
          </select>
        </div>
        <div>
          <label htmlFor="audit-actor_id">{labels.actor_id}</label>
          <input {...field('actor_id')} type="text" autoComplete="off" spellCheck={false} />
        </div>
        <div>
          <label htmlFor="audit-from">{labels.from}</label>
          <input {...field('from')} type="date" />
        </div>
        <div>
          <label htmlFor="audit-to">{labels.to}</label>
          <input {...field('to')} type="date" />
        </div>
      </div>
      {invalid.length > 0 && (
        <p className="error" role="alert" id="audit-filter-error">
          {t.auditFilterInvalid} {invalid.map((k) => labels[k]).join(', ')}.
        </p>
      )}
      <p className="action-inline">
        <button className="btn" type="submit">
          {t.auditFilterApply}
        </button>
        {Object.keys(filters).length > 0 && (
          <a href={auditEventsHref(orgId, locale)}>{t.auditFilterClear}</a>
        )}
      </p>
    </form>
  );
}
