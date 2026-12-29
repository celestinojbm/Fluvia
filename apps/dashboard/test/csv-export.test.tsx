import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import axe from 'axe-core';
import { GET as intentsGET } from '../app/api/orgs/[orgId]/exports/payment-intents/route';
import { GET as payoutsGET } from '../app/api/orgs/[orgId]/exports/payouts/route';
import { GET as entriesGET } from '../app/api/orgs/[orgId]/exports/settlement-reports/[id]/route';
import { EntriesExportForm, RangeExportForm } from '../app/lib/export-form';

/** F6.5D — descarga CSV: proxies BFF y formularios (jsdom + axe). */

const cookieState = vi.hoisted(() => ({ value: 'session-token-test' as string | null }));
vi.mock('next/headers', () => ({
  cookies: () =>
    Promise.resolve({
      get: () => (cookieState.value === null ? undefined : { value: cookieState.value }),
    }),
}));

const API = 'http://api.local';
const CSV = '\uFEFFid,reason\r\n1,ñ\r\n';
const fetchMock = vi.fn<typeof fetch>();
const csvResponse = () =>
  new Response(new TextEncoder().encode(CSV), {
    status: 200,
    headers: { 'content-type': 'text/csv; charset=utf-8' },
  });

const request = (query = '', headers: Record<string, string> = {}) =>
  new Request(`http://dashboard.local/x${query}`, { headers });
const intents = (query?: string, headers?: Record<string, string>) =>
  intentsGET(request(query, headers), { params: Promise.resolve({ orgId: 'org 1' }) });
const entries = (query?: string) =>
  entriesGET(request(query), { params: Promise.resolve({ orgId: 'o1', id: '../x' }) });
const calledUrl = () => String(fetchMock.mock.calls[0]![0]);

beforeEach(() => {
  cookieState.value = 'session-token-test';
  fetchMock.mockReset().mockImplementation(() => Promise.resolve(csvResponse()));
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('FLUVIA_API_URL', API);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('proxy de descarga', () => {
  it('streams the CSV byte by byte (BOM included) as an attachment', async () => {
    const res = await intents();
    expect(res.status).toBe(200);
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([
      ...new TextEncoder().encode(CSV),
    ]);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="fluvia-sandbox-payment_intents.csv"'
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(calledUrl()).toBe(`${API}/v1/organizations/org%201/exports/payment_intents`);
    expect(new Headers(fetchMock.mock.calls[0]![1]!.headers).get('authorization')).toBe(
      'Bearer session-token-test'
    );
  });

  it('both days are included: `to` becomes the next midnight UTC', async () => {
    await intents('?lang=es&from=2026-02-28&to=2026-02-28');
    const sent = new URL(calledUrl()).searchParams;
    expect(Object.fromEntries(sent)).toEqual({
      created_from: '2026-02-28T00:00:00.000Z',
      created_to: '2026-03-01T00:00:00.000Z',
    });
  });

  it('empty form fields are no filter', async () => {
    await intents('?lang=es&from=&to=');
    expect(new URL(calledUrl()).search).toBe('');
  });

  it.each([
    '?from=2026-02-31',
    '?to=ayer',
    '?from=2026-03-02&to=2026-03-01',
    // Fuera de lo que el API puede representar: no es «demasiadas filas».
    '?from=0000-01-01',
    '?to=9999-12-31',
  ])(
    'rejects %s without calling the API',
    async (query) => {
      const res = await intents(query);
      expect(res.status).toBe(400);
      expect(await res.text()).toMatch(/filtro no es válido/);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('entries: encodes the report id and only passes known statuses', async () => {
    await entries('?status=matched');
    expect(calledUrl()).toBe(
      `${API}/v1/organizations/o1/exports/settlement_reports/..%2Fx/entries?status=matched`
    );
    fetchMock.mockClear();
    expect((await entries('?status=otra')).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('payouts points to its own resource', async () => {
    await payoutsGET(request(), { params: Promise.resolve({ orgId: 'o1' }) });
    expect(calledUrl()).toBe(`${API}/v1/organizations/o1/exports/payouts`);
  });

  it('another site, sibling included, never reaches the API; own origin and typed URLs do', async () => {
    expect((await intents('', { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await intents('', { 'sec-fetch-site': 'same-site' })).status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await intents('', { 'sec-fetch-site': 'same-origin' })).status).toBe(200);
    expect((await intents('', { 'sec-fetch-site': 'none' })).status).toBe(200);
  });

  it('no session, or an expired one, goes to login', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 401 }));
    const expired = await intents();
    cookieState.value = null;
    const missing = await intents();
    for (const res of [expired, missing]) {
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe('http://dashboard.local/login');
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    [400, 400, /too many rows/],
    [403, 403, /could not be generated/],
    [404, 404, /could not be generated/],
    [500, 502, /could not be generated/],
    [307, 502, /could not be generated/],
  ])('API %i -> %i with readable text, never a file', async (api, bff, text) => {
    fetchMock.mockResolvedValueOnce(new Response('{"error":"interno"}', { status: api }));
    const res = await intents('?lang=en');
    expect(res.status).toBe(bff);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBeNull();
    const body = await res.text();
    expect(body).toMatch(text);
    expect(body).not.toContain('interno');
  });

  it('a 200 that is not CSV, or a network failure, is a 502', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true }));
    expect((await intents()).status).toBe(502);
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    expect((await intents()).status).toBe(502);
  });
});

describe('formularios', () => {
  it('are native GET forms pointing at the BFF, labelled and accessible', async () => {
    const { container } = render(
      <main>
        <h1>x</h1>
        <RangeExportForm orgId="o1" resource="payment-intents" locale="es" />
        <EntriesExportForm orgId="o1" reportId="r1" locale="en" />
      </main>
    );
    const range = screen.getByRole('form', { name: 'Exportar a CSV' });
    expect(range).toHaveAttribute('method', 'get');
    expect(range).toHaveAttribute('action', '/api/orgs/o1/exports/payment-intents');
    expect(screen.getByLabelText('Desde (UTC)')).toHaveAttribute('name', 'from');
    expect(screen.getByLabelText('Hasta, incluido (UTC)')).toHaveAttribute('name', 'to');
    expect(screen.getByRole('form', { name: 'Export to CSV' })).toHaveAttribute(
      'action',
      '/api/orgs/o1/exports/settlement-reports/r1'
    );
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations).toEqual([]);
  });
});
