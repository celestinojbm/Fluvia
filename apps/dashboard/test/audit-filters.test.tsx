import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import axe from 'axe-core';
import { fetchAuditEvents, type AuditEvent } from '../app/lib/api';
import { AuditEventsList } from '../app/lib/audit-events-view';
import {
  AUDIT_ACTION_SUGGESTIONS,
  auditApiParams,
  auditEventsHref,
  parseAuditFilters,
  type AuditFilterKey,
  type AuditFilters,
} from '../app/lib/audit-filters';

/** F6.5D — filtros de «ver eventos»: parseo, llamada al API y vista. */

const ACTOR = '3f2b8c1a-4d5e-4f60-8a7b-9c0d1e2f3a4b';
const EVENT: AuditEvent = {
  id: '100',
  actor_type: 'user',
  actor_id: ACTOR,
  auth_method: 'session',
  action: 'api_key.created',
  resource_type: 'api_key',
  resource_id: 'k1',
  result: 'success',
  risk_level: 'high',
  reason: null,
  request_id: null,
  created_at: '2026-03-10T10:00:00Z',
};

function view(
  props: {
    events?: AuditEvent[];
    nextBefore?: string | null;
    locale?: 'es' | 'en';
    filters?: AuditFilters;
    invalid?: AuditFilterKey[];
    failed?: boolean;
  } = {}
) {
  return render(
    <AuditEventsList
      events={[]}
      nextBefore={null}
      orgId="o1"
      locale="es"
      signOutHref="/logout"
      {...props}
    />
  );
}

describe('parseAuditFilters', () => {
  it('ignora los campos vacíos del formulario y recorta espacios al pegar', () => {
    expect(
      parseAuditFilters({ action: '', result: '', from: '', actor_id: ` ${ACTOR} `, before: '9' })
    ).toEqual({ filters: { actor_id: ACTOR }, invalid: [] });
  });

  it.each([
    [{ action: 'API Key' }, ['action']],
    [{ result: 'ok' }, ['result']],
    [{ risk_level: 'critical' }, ['risk_level']],
    [{ actor_id: '3f2b8c1a…3a4b' }, ['actor_id']],
    [{ from: '2026-02-31' }, ['from']],
    [{ from: '0000-01-01' }, ['from']],
    [{ to: '9999-12-31' }, ['to']],
    [{ from: '2026-03-11', to: '2026-03-10' }, ['from', 'to']],
    [{ action: ['a', 'b'] }, ['action']],
  ])('señala %j', (query, invalid) => {
    expect(parseAuditFilters(query as Record<string, string>).invalid).toEqual(invalid);
  });

  it('un solo día es un rango válido y cubre sus 24 horas UTC', () => {
    const { filters, invalid } = parseAuditFilters({ from: '2026-02-28', to: '2026-02-28' });
    expect(invalid).toEqual([]);
    expect(auditApiParams(filters)).toEqual({
      created_from: '2026-02-28T00:00:00.000Z',
      created_to: '2026-03-01T00:00:00.000Z',
    });
  });
});

describe('AUDIT_ACTION_SUGGESTIONS', () => {
  it('solo sugiere acciones que el backend emite', () => {
    const source = readFileSync(resolve('../../packages/audit/src/index.ts'), 'utf8');
    const catalog = source.slice(source.indexOf('AUDIT_ACTIONS'), source.indexOf('] as const'));
    for (const action of AUDIT_ACTION_SUGGESTIONS) expect(catalog).toContain(`'${action}'`);
  });
});

describe('fetchAuditEvents con filtros', () => {
  it('los envía al API junto al cursor', async () => {
    const spy = vi.fn(async (_url: string) => Response.json({ audit_events: [] }));
    const page = await fetchAuditEvents({
      apiBase: 'http://api',
      orgId: 'o1',
      before: '99',
      filters: { action: 'api_key.created', result: 'failure', to: '2026-03-10' },
      fetchImpl: spy as unknown as typeof fetch,
    });
    expect(page.failed).toBe(false);
    expect(Object.fromEntries(new URL(spy.mock.calls[0]![0]).searchParams)).toEqual({
      limit: '50',
      before: '99',
      action: 'api_key.created',
      result: 'failure',
      created_to: '2026-03-11T00:00:00.000Z',
    });
  });
});

describe('AuditEventsList con filtros', () => {
  const filters: AuditFilters = { action: 'api_key.created', risk_level: 'high' };

  it('repone los valores y conserva los filtros al paginar', () => {
    view({ events: [EVENT], nextBefore: '100', filters, locale: 'en' });
    expect(screen.getByLabelText('Action')).toHaveValue('api_key.created');
    expect(screen.getByLabelText('Risk')).toHaveValue('high');
    expect(screen.getByRole('link', { name: 'Older →' })).toHaveAttribute(
      'href',
      '/o/o1/events?lang=en&action=api_key.created&risk_level=high&before=100'
    );
    expect(screen.getByRole('link', { name: 'Clear filters' })).toHaveAttribute(
      'href',
      '/o/o1/events?lang=en'
    );
  });

  it('el formulario es GET, conserva el idioma y NO arrastra el cursor', () => {
    view({ events: [EVENT], nextBefore: '100', filters, locale: 'en' });
    const form = screen.getByRole<HTMLFormElement>('form', { name: 'Filter audit events' });
    expect(form.method).toBe('get');
    expect([...new FormData(form).keys()]).toEqual([
      'lang',
      'action',
      'result',
      'risk_level',
      'actor_id',
      'from',
      'to',
    ]);
  });

  it('el actor de una fila enlaza a sus eventos sin perder los demás filtros', () => {
    const { unmount } = view({ events: [EVENT], filters });
    const link = () => screen.queryByTitle('Ver solo los eventos de este actor');
    expect(link()).toHaveAttribute(
      'href',
      auditEventsHref('o1', 'es', { ...filters, actor_id: ACTOR })
    );
    unmount();
    view({ events: [EVENT], filters: { actor_id: ACTOR } });
    expect(link()).toBeNull();
  });

  it('distingue «nada coincide», «no se pudo cargar» y «filtro inválido»', () => {
    const none = 'Ningún evento coincide con los filtros.';
    const { unmount } = view({ filters });
    expect(screen.getByText(none)).toBeInTheDocument();
    unmount();

    const failed = view({ filters, failed: true });
    expect(screen.getByRole('alert')).toHaveTextContent('No se pudieron cargar los eventos');
    expect(screen.queryByText(none)).toBeNull();
    failed.unmount();

    view({ filters: { actor_id: 'x' }, invalid: ['actor_id'] });
    expect(screen.getByRole('alert')).toHaveTextContent('ID del actor');
    expect(screen.getByLabelText('ID del actor')).toBeInvalid();
    expect(screen.queryByText(none)).toBeNull();
  });

  it('sin violaciones de accesibilidad estructural (axe)', async () => {
    const { container } = view({ filters: { from: 'x' }, invalid: ['from'] });
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
});
