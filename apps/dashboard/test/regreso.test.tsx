import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Regreso } from '../app/lib/regreso';

const llega = (type: string) =>
  vi
    .spyOn(performance, 'getEntriesByType')
    .mockReturnValue([{ type }] as unknown as PerformanceEntryList);

/** Next envía el esqueleto y cambia el contenido después, dentro del mismo contenedor. */
async function pantalla() {
  const { container } = render(
    <div className="px-main">
      <main aria-busy="true" />
      <Regreso />
    </div>
  );
  const caja = container.querySelector('.px-main')!;
  return {
    llegaElContenido: () =>
      act(async () => {
        caja.querySelector('main')!.replaceWith(document.createElement('main'));
        await Promise.resolve();
      }),
  };
}

describe('Regreso: al volver, la lista queda donde se dejó', () => {
  const scrollTo = vi.fn();
  beforeEach(() => {
    vi.stubGlobal('scrollTo', scrollTo);
    vi.stubGlobal('scrollY', 900);
    window.dispatchEvent(new Event('pagehide')); // nadie escucha todavía: no guarda nada
    expect(sessionStorage).toHaveLength(0);
  });
  afterEach(() => {
    scrollTo.mockReset();
    sessionStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const seFueDesde900 = () => {
    llega('navigate');
    const { unmount } = render(<Regreso />);
    window.dispatchEvent(new Event('pagehide'));
    unmount();
    expect(sessionStorage).toHaveLength(1);
  };

  it('recupera el sitio cuando llega el contenido, no con el esqueleto', async () => {
    seFueDesde900();
    llega('back_forward');
    const { llegaElContenido } = await pantalla();
    expect(scrollTo).not.toHaveBeenCalled();
    await llegaElContenido();
    expect(scrollTo).toHaveBeenCalledWith({ top: 900, behavior: 'instant' });
  });

  it('entrar por un enlace empieza arriba', async () => {
    seFueDesde900();
    llega('navigate');
    await (await pantalla()).llegaElContenido();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('si la persona ya se está moviendo, no se le quita el control', async () => {
    seFueDesde900();
    llega('back_forward');
    const { llegaElContenido } = await pantalla();
    window.dispatchEvent(new Event('wheel'));
    await llegaElContenido();
    expect(scrollTo).not.toHaveBeenCalled();
  });
});
