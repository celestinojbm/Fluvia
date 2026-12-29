import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MenuClient, type PublicMenuItem } from '../app/m/[token]/menu-client';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
afterEach(() => {
  vi.unstubAllGlobals();
  refresh.mockReset();
});

const item = (id: string, name: string, price: number): PublicMenuItem => ({
  id,
  name,
  description: null,
  ingredients: null,
  allergen_info: null,
  price,
  currency: 'USD',
  category_name: null,
  modifier_groups: [],
});
const view = (menu: PublicMenuItem[]) => (
  <MenuClient
    token="t"
    merchant="Bodegón"
    table="4"
    menu={menu}
    ordering={{ enabled: true, needs_acceptance: false }}
  />
);

describe('pedido desde la mesa sin respuesta clara', () => {
  it.each([
    [409, 'processing_in_flight'],
    [429, 'rate_limited'],
  ])('%s %s: el reintento usa la misma clave y no duplica el pedido', async (status, code) => {
    const fn = vi.fn((_u: string, _i?: RequestInit) =>
      Promise.resolve(new Response(JSON.stringify({ error: { code } }), { status }))
    );
    vi.stubGlobal('fetch', fn);
    render(view([item('a', 'Arepa', 500)]));
    await userEvent.click(screen.getByRole('button', { name: 'Agregar Arepa' }));
    const add = screen.getAllByRole('button', { name: /Agregar/ });
    await userEvent.click(add[add.length - 1]!);
    await userEvent.click(screen.getByRole('button', { name: 'Revisar pedido' }));
    await userEvent.click(screen.getByRole('button', { name: /Confirmar/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('no se duplicará');
    await userEvent.click(screen.getByRole('button', { name: /Confirmar/ }));
    await waitFor(() => expect(fn).toHaveBeenCalledTimes(2));
    const [a, b] = fn.mock.calls.map(([, i]) => new Headers(i!.headers).get('idempotency-key'));
    expect(b).toBe(a);
  });
});

describe('pedido desde la mesa cuando cambia un precio', () => {
  it('recarga el menú, recalcula el pedido y confirma con otra clave', async () => {
    const fn = vi.fn((_u: string, _i?: RequestInit) =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { code: 'invalid_state_transition' } }), {
          status: 409,
        })
      )
    );
    vi.stubGlobal('fetch', fn);
    const { rerender } = render(view([item('a', 'Arepa', 500), item('b', 'Jugo', 200)]));
    for (const name of ['Arepa', 'Jugo']) {
      await userEvent.click(screen.getByRole('button', { name: `Agregar ${name}` }));
      const add = screen.getAllByRole('button', { name: /Agregar/ });
      await userEvent.click(add[add.length - 1]!);
    }
    await userEvent.click(screen.getByRole('button', { name: 'Revisar pedido' }));
    await userEvent.click(screen.getByRole('button', { name: /Confirmar/ }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    // El servidor devuelve el menú vigente: la arepa subió y el jugo ya no está.
    rerender(view([item('a', 'Arepa', 650)]));
    expect(screen.getByText('Total').nextElementSibling?.textContent).toContain('6,50');
    expect(screen.queryByText(/Jugo/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Confirmar/ }));
    await waitFor(() => expect(fn).toHaveBeenCalledTimes(2));
    const sent = fn.mock.calls.map(([, i]) => ({
      key: new Headers(i!.headers).get('idempotency-key'),
      body: JSON.parse(String(i!.body)) as { expected_total: number; lines: unknown[] },
    }));
    expect(sent[1]!.body.expected_total).toBe(650);
    expect(sent[1]!.body.lines).toHaveLength(1);
    expect(sent[1]!.key).not.toBe(sent[0]!.key);
  });
});
