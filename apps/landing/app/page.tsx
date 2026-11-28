import { MostradorFigure } from '@/components/figures/mostrador/figure';
import { ContactForm } from '@/app/lib/contact-form';
import { FluviaLogo, FluviaSymbol } from '@/app/lib/brand';
import FadeContent from '@/components/reactbits/FadeContent';
import ScrollReveal from '@/components/reactbits/ScrollReveal';
import SpotlightCard from '@/components/reactbits/SpotlightCard';

const reveal = {
  enableBlur: false,
  baseRotation: 0,
  baseOffset: 0,
  baseOpacity: 0.4,
  effect: 'fade' as const,
  mode: 'enter' as const,
  duration: 0.55,
  stagger: 0.03,
};

function Heading({
  as,
  id,
  className,
  children,
}: {
  as: 'h1' | 'h2' | 'h3';
  id?: string;
  className: string;
  children: string;
}) {
  return (
    <ScrollReveal as={as} id={id} containerClassName={className} {...reveal}>
      {children}
    </ScrollReveal>
  );
}

const card = {
  theme: 'light' as const,
  spotlightColor: '#000000',
  softness: 0.85,
  flare: false,
  grain: 0,
  ambient: false,
  border: 'transparent',
};

export default function HomePage() {
  return (
    <>
      <a
        href="#contenido"
        className="sr-only focus:not-sr-only focus:absolute focus:top-3 focus:left-3 focus:z-10 focus:bg-[var(--fl-black)] focus:px-3 focus:py-2 focus:text-[var(--fl-mint)]"
      >
        Saltar al contenido
      </a>
      <header className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-x-6 gap-y-4 px-5 py-6 md:px-8 md:py-8">
        <a href="#inicio" aria-label="Fluvia, inicio">
          <FluviaLogo height={40} />
        </a>
        <nav
          aria-label="Secciones"
          className="flex flex-wrap items-center gap-x-6 gap-y-2 text-lg font-extrabold md:text-xl"
        >
          <a href="#como-funciona">Cómo funciona</a>
          <a href="#escribir">Escríbenos</a>
        </nav>
      </header>

      <main id="contenido">
        <section
          id="inicio"
          className="mx-auto grid w-full max-w-6xl items-start gap-8 px-5 pt-4 pb-16 md:px-8 md:pt-6 lg:grid-cols-[minmax(0,1.1fr)_minmax(22rem,0.9fr)] lg:gap-x-12 lg:pb-24"
        >
          <p className="flex items-center gap-3 text-lg leading-snug font-extrabold tracking-[0.08em] text-[var(--fl-ink-2)] uppercase md:text-xl lg:col-span-2">
            <FluviaSymbol size={36} />
            Para tu comercio
          </p>
          <Heading as="h1" className="fl-h1 lg:col-span-2">
            Pagos que mueven tu negocio
          </Heading>
          <div>
            <p className="max-w-2xl text-[var(--fl-ink-2)]">
              Cobra en el mostrador, con un enlace o con un código. Quien te compra paga con su
              saldo, con su tarjeta virtual o en cuotas si tiene un límite aprobado.
            </p>
            <p className="mt-4 max-w-2xl">
              El saldo propio, lo retenido y la garantía se ven aparte. El crédito también: no es
              saldo propio.
            </p>
          </div>
          <SpotlightCard
            id="escribir"
            {...card}
            intensity={0.5}
            spotlightSize={320}
            borderGlow={0.18}
            shadow="0 16px 40px rgba(0,0,0,0.08)"
            className="p-7 md:p-10"
          >
            <Heading as="h2" className="fl-h2">
              Escríbenos
            </Heading>
            <p className="mt-3 mb-6 text-[var(--fl-ink-2)]">
              Cuéntanos de tu comercio con tu correo.
            </p>
            <ContactForm />
          </SpotlightCard>
        </section>

        <section
          id="como-funciona"
          aria-labelledby="como-title"
          className="mx-auto w-full max-w-6xl px-5 pb-16 md:px-8"
        >
          <div className="mb-8 max-w-3xl">
            <Heading as="h2" id="como-title" className="fl-h2">
              Cómo se mueve un pago
            </Heading>
            <FadeContent duration={0.6} initialOpacity={0.45} threshold={0.15}>
              <p className="mt-4 text-[var(--fl-ink-2)]">
                Una ficha sale de quien paga y llega a tu cajón. Si el recorrido no se completa,
                vuelve a la bandeja. El crédito va en otro cajón, cerrado, y no se mezcla con el
                saldo.
              </p>
            </FadeContent>
          </div>
          <FadeContent duration={0.65} initialOpacity={0.45} threshold={0.12}>
            <div className="mostrador-card">
              <MostradorFigure />
            </div>
          </FadeContent>
        </section>

        <section aria-labelledby="orillas" className="mx-auto w-full max-w-6xl px-5 pb-20 md:px-8">
          <Heading as="h2" id="orillas" className="fl-h2 mb-8">
            Las dos orillas
          </Heading>
          <FadeContent duration={0.6} initialOpacity={0.45} threshold={0.12}>
            <div className="grid gap-4 md:grid-cols-3">
              <SpotlightCard
                as="article"
                {...card}
                intensity={0.45}
                spotlightSize={260}
                borderGlow={0.12}
                shadow="none"
                className="p-7 md:p-8"
              >
                <Heading as="h3" className="fl-h3">
                  Tu comercio
                </Heading>
                <p className="mt-3 text-[var(--fl-ink-2)]">
                  Cobras en el mostrador, con un enlace de pago o con un código. Publicas tu perfil
                  en el directorio solo si tú lo decides.
                </p>
              </SpotlightCard>
              <SpotlightCard
                as="article"
                {...card}
                intensity={0.45}
                spotlightSize={260}
                borderGlow={0.12}
                shadow="none"
                className="p-7 md:p-8"
              >
                <Heading as="h3" className="fl-h3">
                  Quien paga
                </Heading>
                <p className="mt-3 text-[var(--fl-ink-2)]">
                  La billetera guarda el saldo propio. Con la tarjeta virtual pagas en comercios
                  Fluvia: la bloqueas y le pones límites cuando quieras.
                </p>
              </SpotlightCard>
              <SpotlightCard
                as="article"
                {...card}
                intensity={0.4}
                spotlightSize={260}
                borderGlow={0}
                shadow="none"
                className="border-2 border-[var(--fl-credit)] p-7 md:p-8"
              >
                <Heading as="h3" className="fl-h3 fl-credit">
                  Cuotas
                </Heading>
                <p className="mt-3">
                  Con un límite aprobado, una compra se divide en cuotas. El crédito no es saldo
                  propio.
                </p>
              </SpotlightCard>
            </div>
          </FadeContent>
        </section>
      </main>

      <footer className="border-t border-[var(--fl-black)]/15">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-5 py-10 md:flex-row md:items-end md:justify-between md:px-8">
          <div>
            <FluviaLogo height={32} />
            <p className="mt-4 max-w-xl text-[var(--fl-ink-2)]">
              Esta página no cobra ni mueve dinero. Fluvia, en sandbox, no opera con dinero real.
            </p>
            <p className="mt-3 max-w-xl text-[var(--fl-ink-2)]">
              ScrollReveal, FadeContent, SpotlightCard y StarBorder son de React Bits (David Haz),
              licencia MIT con Commons Clause. Se usan en esta página y no se redistribuyen como
              kit.
            </p>
          </div>
          <p>
            <a href="#escribir">Escríbenos</a>
            <span aria-hidden="true"> · </span>
            <a href="/licenses/manrope-OFL-1.1.txt">Manrope, OFL-1.1</a>
            <span aria-hidden="true"> · </span>
            <a href="/licenses/react-bits-MIT-Commons-Clause.txt">React Bits</a>
          </p>
        </div>
      </footer>
    </>
  );
}
