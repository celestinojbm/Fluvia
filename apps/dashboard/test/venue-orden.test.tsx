import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { OrderWorkspace } from '../app/lib/venue/orden';
import type { Bill, DiningOrder } from '../app/lib/venue/api';

/**
 * Pedido de sala (jsdom): un pedido sin nada vigente no ofrece «Pedir la
 * cuenta» (quedaría una cuenta imposible y la mesa bloqueada), se cancela; y
 * una parte devuelta no se presenta como cobrada.
 */
const ORG = '1bfed2e0-1de8-52d5-9352-0cfd7e27a5e1';
const ORDER = '55555555-5555-4555-8555-555555555555';
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const line = (voided: boolean) => ({
  id: '77777777-7777-4777-8777-777777777777',
  name: 'Sopa',
  quantity: 1,
  modifiers: [],
  note: null,
  line_total: 1000,
  voided,
  void_reason: voided ? 'se equivocaron' : null,
  prep_status: 'delivered',
});
const order = (over: Partial<Record<keyof DiningOrder, unknown>>) =>
  ({
    id: ORDER,
    number: 7,
    branch_id: 'b1',
    mode: 'dine_in',
    table_id: 't1',
    table_label: '4',
    status: 'open',
    currency: 'USD',
    total: 1000,
    version: 3,
    lines: [line(false)],
    tickets: [],
    attention_requested_at: null,
    ...over,
  }) as unknown as DiningOrder;

class NoStream {
  addEventListener() {}
  close() {}
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('pedido de sala', () => {
  it('sin líneas vigentes: cancela el pedido con motivo en vez de pedir la cuenta', async () => {
    vi.stubGlobal('EventSource', NoStream);
    const calls: Array<[string, unknown]> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        calls.push([url, init?.body ? JSON.parse(String(init.body)) : null]);
        return Promise.resolve(
          json(200, order({ status: 'cancelled', lines: [line(true)], total: 0 }))
        );
      })
    );
    render(
      <OrderWorkspace
        orgId={ORG}
        initialOrder={order({ lines: [line(true)], total: 0 })}
        initialBill={null}
        menu={[]}
        tables={[]}
      />
    );
    expect(screen.queryByRole('button', { name: 'Pedir la cuenta' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Cancelar pedido vacío…' }));
    await userEvent.type(screen.getByLabelText(/Motivo/), 'mesa equivocada');
    await userEvent.click(screen.getByRole('button', { name: 'Cancelar pedido' }));
    expect(await screen.findByText(/Anulado/, { selector: '.vn-pill' })).toBeInTheDocument();
    const c = calls.find(([u]) => u.endsWith(`/dining/orders/${ORDER}/cancel`));
    expect(c?.[1]).toEqual({ expected_version: 3, reason: 'mesa equivocada' });
  });

  it('una parte devuelta se muestra devuelta y se puede anular', async () => {
    vi.stubGlobal('EventSource', NoStream);
    const bill = {
      id: 'bill-1',
      status: 'open',
      currency: 'USD',
      total: 1000,
      charged: 0,
      remainder: 1000,
      version: 4,
      lines: [],
      anomalies: [],
      allocations: [
        {
          id: 'a1',
          kind: 'amount',
          amount: 1000,
          label: 'Ana',
          payment_link_id: 'l1',
          pay_url: null,
          voided: false,
          void_reason: null,
          charge: 'refunded',
          refunded: 1000,
          payment_intent_id: 'p1',
          bill_line_ids: [],
        },
      ],
    } as unknown as Bill;
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve(json(200, bill))
    );
    vi.stubGlobal('fetch', fetchMock);
    render(
      <OrderWorkspace
        orgId={ORG}
        initialOrder={order({ status: 'bill_requested' })}
        initialBill={bill}
        menu={[]}
        tables={[]}
      />
    );
    expect(await screen.findByText('Devuelto')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Anular parte devuelta' }));
    expect(
      fetchMock.mock.calls.some(([u]) =>
        String(u).endsWith('/dining/bills/bill-1/allocations/a1/void')
      )
    ).toBe(true);
  });

  const bill = (over: object) =>
    ({
      id: 'bill-1',
      status: 'open',
      currency: 'USD',
      total: 1000,
      charged: 700,
      refunded: 300,
      remainder: 300,
      allocated: 700,
      closable_refunded: true,
      version: 4,
      lines: [],
      anomalies: [],
      allocations: [],
      ...over,
    }) as unknown as Bill;
  const show = (o: DiningOrder, b: Bill | null) =>
    render(<OrderWorkspace orgId={ORG} initialOrder={o} initialBill={b} menu={[]} tables={[]} />);

  it('con la cuenta ya pedida y nada vigente, el pedido también se puede cancelar', () => {
    vi.stubGlobal('EventSource', NoStream);
    show(order({ status: 'bill_requested', lines: [line(true)], total: 0 }), null);
    expect(screen.getByRole('button', { name: 'Cancelar pedido vacío…' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Abrir cuenta' })).toBeNull();
  });

  it('una devolución de cortesía permite cerrar la cuenta con su motivo', async () => {
    vi.stubGlobal('EventSource', NoStream);
    const calls: Array<[string, unknown]> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.body) calls.push([url, JSON.parse(String(init.body))]);
        return Promise.resolve(
          json(200, bill({ status: 'paid', remainder: 0, closable_refunded: false }))
        );
      })
    );
    show(order({ status: 'bill_requested' }), bill({}));
    await userEvent.click(
      await screen.findByRole('button', { name: 'Cerrar sin volver a cobrar lo devuelto…' })
    );
    await userEvent.type(screen.getByLabelText(/Motivo/), 'cortesía');
    await userEvent.click(screen.getByRole('button', { name: 'Cerrar cuenta' }));
    expect(await screen.findByText('Pagada (verificada)')).toBeInTheDocument();
    expect(calls[0]![0]).toMatch(/dining\/bills\/bill-1\/close-refunded$/);
    expect(calls[0]![1]).toEqual({ expected_version: 4, reason: 'cortesía' });
    expect(screen.queryByText(/Falta asignar/)).toBeNull();
    expect(screen.getByText(/Devuelto/)).toHaveTextContent('3,00');
  });
});
