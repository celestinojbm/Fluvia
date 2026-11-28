/**
 * React Bits — ScrollReveal (TypeScript + Tailwind), free registry
 * https://reactbits.dev/r/ScrollReveal-TS-TW.json
 * Copyright (c) 2026 David Haz. MIT License with Commons Clause.
 * Notice: ./LICENSE.md — use inside this application is allowed;
 * redistributing this component as a kit is not. Not React Bits Pro.
 *
 * The registry build animates with GSAP. GSAP's npm license field is a custom
 * "Standard 'no charge' license", which Fluvia's license gate rejects (it is
 * not SPDX and not MIT). This copy keeps the component's word split, accessible
 * name, props, and reduced-motion contract, and fades with IntersectionObserver
 * plus CSS transitions. Headings already in view stay put, so the first paint
 * does not dim when the page hydrates.
 */
'use client';

import { Children, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';

type RevealTag = 'h1' | 'h2' | 'h3';

export interface ScrollRevealProps {
  children: ReactNode;
  as?: RevealTag;
  id?: string;
  enableBlur?: boolean;
  baseOpacity?: number;
  baseRotation?: number;
  blurStrength?: number;
  baseOffset?: number;
  stagger?: number;
  effect?: 'fade' | 'rise' | 'flip' | 'scale';
  mode?: 'scrub' | 'enter';
  duration?: number;
  containerClassName?: string;
  textClassName?: string;
}

function reducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export default function ScrollReveal({
  children,
  as: Tag = 'h2',
  id,
  enableBlur = false,
  baseOpacity = 0.4,
  baseRotation = 0,
  blurStrength = 0,
  baseOffset = 0,
  stagger = 0.03,
  effect = 'fade',
  mode = 'enter',
  duration = 0.55,
  containerClassName = '',
  textClassName = '',
}: ScrollRevealProps) {
  const rootRef = useRef<HTMLHeadingElement>(null);
  const text = useMemo(() => {
    const parts = Children.toArray(children);
    return parts.every((part) => typeof part === 'string' || typeof part === 'number')
      ? parts.join('')
      : null;
  }, [children]);

  const splitText = useMemo(() => {
    if (text === null) return null;
    return text.split(/(\s+)/).map((word, index) =>
      word.trim() === '' ? (
        word
      ) : (
        <span className="inline-block" data-word key={index}>
          <span className="inline-block" data-piece>
            {word}
          </span>
        </span>
      )
    );
  }, [text]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || text === null) return;
    const pieces = Array.from(root.querySelectorAll<HTMLElement>('[data-piece]'));
    if (pieces.length === 0) return;

    const clear = (piece: HTMLElement) => {
      piece.style.opacity = '';
      piece.style.transform = '';
      piece.style.filter = '';
      piece.style.transition = '';
    };

    const rect = root.getBoundingClientRect();
    const inView = rect.top < window.innerHeight * 0.92 && rect.bottom > 0;
    const still =
      reducedMotion() || inView || mode !== 'enter' || effect !== 'fade' || baseRotation !== 0;

    if (still) {
      pieces.forEach(clear);
      return;
    }

    const blur = enableBlur ? blurStrength : 0;
    const seconds = Math.max(duration, 0.05);
    pieces.forEach((piece) => {
      piece.style.transition = 'none';
      piece.style.opacity = String(baseOpacity);
      piece.style.transform = baseOffset ? `translateY(${baseOffset}px)` : '';
      piece.style.filter = blur ? `blur(${blur}px)` : '';
    });

    let played = false;
    const play = () => {
      if (played) return;
      played = true;
      pieces.forEach((piece, index) => {
        const delay = index * Math.max(stagger, 0);
        piece.style.transition = `opacity ${seconds}s ease ${delay}s, transform ${seconds}s ease ${delay}s, filter ${seconds}s ease ${delay}s`;
        piece.style.opacity = '1';
        piece.style.transform = '';
        piece.style.filter = '';
      });
    };

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) play();
      },
      { threshold: 0.25 }
    );
    observer.observe(root);
    return () => {
      observer.disconnect();
      pieces.forEach(clear);
    };
  }, [
    text,
    enableBlur,
    baseOpacity,
    baseRotation,
    blurStrength,
    baseOffset,
    stagger,
    effect,
    mode,
    duration,
  ]);

  return (
    <Tag ref={rootRef} id={id} className={containerClassName} aria-label={text ?? undefined}>
      <span
        className={textClassName ? `block ${textClassName}` : 'block'}
        aria-hidden={text === null ? undefined : true}
      >
        {splitText ?? children}
      </span>
    </Tag>
  );
}
