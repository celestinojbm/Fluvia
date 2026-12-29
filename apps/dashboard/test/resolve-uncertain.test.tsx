import { afterEach, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ResolveUncertain } from '../app/o/[orgId]/por-confirmar/resolve';

afterEach(() => vi.unstubAllGlobals());

it('dice cuántos no se pudieron aplicar y cuántos siguen sin respuesta', async () => {
  vi.stubGlobal('location', { reload: vi.fn() } as unknown as Location);
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            attempts: { resolved: 2, still_uncertain: 1, failed: 1 },
            refunds: { resolved: 0, still_uncertain: 0, failed: 1 },
          }),
          { status: 200 }
        )
      )
    )
  );
  render(<ResolveUncertain orgId="o1" />);
  await userEvent.click(screen.getByRole('button'));
  const status = await screen.findByRole('status');
  expect(status).toHaveTextContent('2 cobro(s) y 0 devolución(es) confirmados');
  expect(status).toHaveTextContent('1 sin respuesta todavía');
  expect(status).toHaveTextContent('2 no se pudieron aplicar');
});
