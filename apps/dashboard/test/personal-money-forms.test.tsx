// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MoveForms } from '../app/personal/(app)/movimientos/move-forms';
import { RepayForm } from '../app/personal/(app)/cuotas/repay-form';

const ok =
  (body: unknown = {}) =>
  () =>
    Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
const keysOf = (fn: ReturnType<typeof vi.fn>) =>
  fn.mock.calls.map((c) => new Headers((c[1] as RequestInit).headers).get('idempotency-key'));

afterEach(() => vi.unstubAllGlobals());

describe('formularios de dinero del cliente', () => {
  it('tras enviar, el botón no vuelve a armarse antes de recargar', async () => {
    const fn = vi.fn(ok());
    vi.stubGlobal('fetch', fn);
    render(<MoveForms currency="VES" initial="enviar" />);
    await userEvent.type(screen.getByLabelText(/Importe/), '10,00');
    await userEvent.type(screen.getByLabelText(/Correo/), 'ana@fluvia.test');
    const button = screen.getByRole('button', { name: /^Enviar(?! a)/ });
    await userEvent.click(button);
    await screen.findByText(/Enviaste/);
    expect(button).toBeDisabled();
    await userEvent.click(button);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('sin respuesta: la clave se conserva, también si se corrigen los datos', async () => {
    const fn = vi.fn(() => Promise.reject(new TypeError('network')));
    vi.stubGlobal('fetch', fn);
    render(<MoveForms currency="VES" initial="enviar" />);
    await userEvent.type(screen.getByLabelText(/Importe/), '10,00');
    await userEvent.type(screen.getByLabelText(/Correo/), 'ana@fluvia.test');
    const button = screen.getByRole('button', { name: /^Enviar(?! a)/ });
    for (let i = 1; i <= 2; i++) {
      await userEvent.click(button);
      await waitFor(() => expect(fn).toHaveBeenCalledTimes(i));
      await waitFor(() => expect(button).toBeEnabled());
    }
    await userEvent.type(screen.getByLabelText(/Correo/), 'x');
    await userEvent.click(button);
    await waitFor(() => expect(fn).toHaveBeenCalledTimes(3));
    // El servidor rechaza la clave con otros datos: nunca dos envíos de dinero.
    expect(new Set(keysOf(fn)).size).toBe(1);
  });

  it('pagar cuotas tampoco se rearma', async () => {
    const fn = vi.fn(ok());
    vi.stubGlobal('fetch', fn);
    render(<RepayForm currencies={['VES']} plans={[]} />);
    await userEvent.type(screen.getByLabelText(/Importe/), '10,00');
    const button = screen.getByRole('button');
    await userEvent.click(button);
    await screen.findByText(/Pago aplicado/);
    expect(button).toBeDisabled();
  });
});
