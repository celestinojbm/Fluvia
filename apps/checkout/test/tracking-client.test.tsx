import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TrackingClient } from '../app/p/tracking-client';

const VIEW = {
  number: 7,
  table_label: '4',
  status: 'closed',
  currency: 'USD',
  total: 3000,
  attention_requested: false,
  lines: [],
};
const bill = (over: object) => ({
  currency: 'USD',
  total: 3000,
  status: 'paid',
  remainder: 0,
  charged: 3000,
  refunded: 0,
  parts: [],
  ...over,
});

function show(b: object) {
  window.location.hash = `#${'t'.repeat(32)}`;
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      Promise.resolve(new Response(JSON.stringify(url.endsWith('/bill') ? b : VIEW)))
    )
  );
  render(<TrackingClient />);
}
afterEach(() => {
  vi.unstubAllGlobals();
  window.location.hash = '';
});

describe('la cuenta que ve el comensal', () => {
  it('pagada y devuelta: dice lo que pagó y lo que se le devolvió', async () => {
    show(bill({ charged: 2700, refunded: 300 }));
    const p = await screen.findByText(/Pagada/);
    expect(p).toHaveTextContent('30,00');
    expect(p).toHaveTextContent(/Te devolvieron.*3,00/);
  });

  it('pagada sin devoluciones: solo lo pagado', async () => {
    show(bill({}));
    expect(await screen.findByText(/Pagada/)).not.toHaveTextContent('devolvieron');
  });
});
