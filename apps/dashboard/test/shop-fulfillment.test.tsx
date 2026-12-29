// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { FulfillmentControl } from '../app/lib/shop-editor';

afterEach(cleanup);

const control = (props: { paid: boolean; refunded?: boolean; status?: string }) =>
  render(
    <FulfillmentControl
      orgId="o1"
      orderId="p1"
      fulfillment="pickup"
      canEdit
      status={props.status ?? 'received'}
      paid={props.paid}
      {...(props.refunded !== undefined ? { refunded: props.refunded } : {})}
    />
  );
const labels = () => screen.queryAllByRole('button').map((b) => b.textContent);

describe('entrega de un pedido de la tienda', () => {
  it('cobrado: avanza y no ofrece cancelar, que la API rechazaría', () => {
    control({ paid: true });
    expect(labels()).toEqual(['Empezar a preparar']);
  });

  it('devuelto por completo: solo ofrece cancelar la entrega', () => {
    control({ paid: false, refunded: true, status: 'preparing' });
    expect(labels()).toEqual(['Cancelar entrega']);
  });

  it('sin cobrar: espera el cobro', () => {
    control({ paid: false });
    expect(labels()).toEqual([]);
    expect(screen.getByText('Espera el cobro')).toBeTruthy();
  });
});
