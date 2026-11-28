/**
 * React Bits — FadeContent (TypeScript + Tailwind), free registry
 * https://reactbits.dev/r/FadeContent-TS-TW.json
 * Copyright (c) 2026 David Haz. MIT License with Commons Clause.
 * Notice: ./LICENSE.md — use inside this application is allowed;
 * redistributing this component as a kit is not. Not React Bits Pro.
 *
 * The registry build animates with GSAP and starts at `visibility: hidden`.
 * GSAP's npm license field is a custom "Standard 'no charge' license", which
 * Fluvia's license gate rejects. This copy keeps the fade-on-enter props and
 * the reduced-motion contract, stays visible without JavaScript, and fades
 * with IntersectionObserver plus a CSS transition. Sections already in view
 * do not dim.
 */
'use client';

import { useLayoutEffect, useRef, type HTMLAttributes, type ReactNode } from 'react';

export interface FadeContentProps extends HTMLAttributes<HTMLDivElement> {
  children?: ReactNode;
  effect?: 'fade' | 'focus' | 'develop' | 'dissolve' | 'mist' | 'pixel';
  blur?: boolean | number;
  duration?: number;
  /** Seconds to wait before the fade, so siblings can reveal in order. */
  delay?: number;
  initialOpacity?: number;
  threshold?: number;
  trigger?: 'scroll' | 'mount';
  once?: boolean;
}

function reducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export default function FadeContent({
  children,
  className,
  effect = 'fade',
  blur = false,
  duration = 0.6,
  delay = 0,
  initialOpacity = 0.35,
  threshold = 0.15,
  trigger = 'scroll',
  once = true,
  ...props
}: FadeContentProps) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;

    const reset = () => {
      el.style.opacity = '';
      el.style.filter = '';
      el.style.transition = '';
    };

    if (reducedMotion() || effect !== 'fade') {
      reset();
      return;
    }

    const rect = el.getBoundingClientRect();
    const inView = rect.top < window.innerHeight * (1 - threshold) && rect.bottom > 0;
    if (trigger === 'scroll' && inView) {
      reset();
      return;
    }

    const seconds = Math.max(duration, 0.05);
    const wait = Math.max(delay, 0);
    const blurPx = blur === true ? 6 : typeof blur === 'number' ? Math.max(blur, 0) : 0;
    el.style.transition = 'none';
    el.style.opacity = String(initialOpacity);
    el.style.filter = blurPx > 0 ? `blur(${blurPx}px)` : '';

    const show = () => {
      el.style.transition = `opacity ${seconds}s ease ${wait}s, filter ${seconds}s ease ${wait}s`;
      el.style.opacity = '1';
      el.style.filter = '';
    };

    if (trigger === 'mount') {
      const frame = requestAnimationFrame(show);
      return () => cancelAnimationFrame(frame);
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        show();
        if (once) observer.disconnect();
      },
      { threshold }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [blur, delay, duration, effect, initialOpacity, once, threshold, trigger]);

  return (
    <div ref={ref} className={className} {...props}>
      {children}
    </div>
  );
}
