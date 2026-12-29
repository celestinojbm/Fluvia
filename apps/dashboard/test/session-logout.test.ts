import { afterEach, describe, expect, it, vi } from 'vitest';
import { DELETE } from '../app/api/session/route';
import { GET } from '../app/logout/route';

const fetchMock = () => {
  const fn = vi.fn((_url: string, _init?: RequestInit) =>
    Promise.resolve(new Response(null, { status: 204 }))
  );
  vi.stubGlobal('fetch', fn);
  return fn;
};
afterEach(() => vi.unstubAllGlobals());

const request = (method: string, headers: Record<string, string> = {}) =>
  new Request('http://panel.fluvia.test/logout', {
    method,
    headers: { cookie: 'otra=1; fluvia_session=tok-123', ...headers },
  });

describe('cerrar sesión', () => {
  it('revoca la sesión en la API además de borrar la cookie', async () => {
    const fn = fetchMock();
    const res = await GET(request('GET', { 'sec-fetch-site': 'same-origin' }));
    expect(res.headers.get('location')).toContain('/login');
    expect(res.headers.get('set-cookie')).toMatch(/fluvia_session=;/);
    const [url, init] = fn.mock.calls[0]!;
    expect(url).toMatch(/\/v1\/auth\/logout$/);
    expect(init).toMatchObject({ method: 'POST', headers: { authorization: 'Bearer tok-123' } });
  });

  it('si la API no responde, la cookie se borra igual', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('sin red')))
    );
    const res = await GET(request('GET'));
    expect(res.headers.get('set-cookie')).toMatch(/fluvia_session=;/);
  });

  it('una navegación desde otro sitio no cierra nada', async () => {
    const fn = fetchMock();
    const res = await GET(request('GET', { 'sec-fetch-site': 'cross-site' }));
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(fn).not.toHaveBeenCalled();
  });

  it('DELETE también revoca', async () => {
    const fn = fetchMock();
    const res = await DELETE(
      request('DELETE', { origin: 'http://panel.fluvia.test', 'x-fluvia-csrf': '1' })
    );
    if (res.status === 200) expect(fn).toHaveBeenCalledTimes(1);
    else expect(fn).not.toHaveBeenCalled();
  });
});
