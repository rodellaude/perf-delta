/**
 * Global Theme-Aware Floating Tooltip Layer (`dashboard-ui/src/components/GlobalTooltipLayer.tsx`)
 *
 * Automatically upgrades all native browser `title="..."` attributes across the entire
 * dashboard into crisp, theme-matched floating tooltips using viewport-clamped `fixed`
 * positioning (so tooltips are never clipped by `overflow-hidden` tables or sidebars).
 */
import React, { useEffect, useRef, useState } from 'react';

interface TooltipState {
  text: string;
  x: number;
  y: number;
  placement: 'top' | 'bottom';
}

const HOVER_DELAY_MS = 180;
const EDGE_PAD = 12;

export const GlobalTooltipLayer: React.FC = () => {
  const [tip, setTip] = useState<TooltipState | null>(null);
  const timerRef = useRef<number | null>(null);
  const activeElRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const hide = () => {
      clearTimer();
      activeElRef.current = null;
      setTip(null);
    };

    const findTooltipHost = (start: EventTarget | null): HTMLElement | null => {
      let node = start instanceof HTMLElement ? start : null;
      while (node && node !== document.body) {
        if (node.hasAttribute('title') || node.hasAttribute('data-tooltip')) {
          const rawTitle = node.getAttribute('title');
          if (rawTitle !== null) {
            if (rawTitle.trim()) {
              node.setAttribute('data-tooltip', rawTitle.trim());
            }
            // Strip native title so the OS tooltip never pops up alongside ours
            node.removeAttribute('title');
          }
          const txt = node.getAttribute('data-tooltip');
          if (txt && txt.trim()) return node;
        }
        node = node.parentElement;
      }
      return null;
    };

    const showForElement = (el: HTMLElement) => {
      const text = el.getAttribute('data-tooltip')?.trim();
      if (!text) return;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;

      const preferTop = rect.top > 72;
      const placement: 'top' | 'bottom' = preferTop ? 'top' : 'bottom';
      const centerX = rect.left + rect.width / 2;
      const clampedX = Math.max(EDGE_PAD + 110, Math.min(window.innerWidth - EDGE_PAD - 110, centerX));
      const y = placement === 'top' ? rect.top - 8 : rect.bottom + 8;

      setTip({ text, x: clampedX, y, placement });
    };

    const onMouseOver = (e: MouseEvent) => {
      const host = findTooltipHost(e.target);
      if (!host) {
        if (activeElRef.current) hide();
        return;
      }
      if (host === activeElRef.current) return;
      clearTimer();
      activeElRef.current = host;
      setTip(null);
      timerRef.current = window.setTimeout(() => {
        if (activeElRef.current === host && document.contains(host)) {
          showForElement(host);
        }
      }, HOVER_DELAY_MS);
    };

    const onMouseOut = (e: MouseEvent) => {
      if (!activeElRef.current) return;
      const related = e.relatedTarget as Node | null;
      if (related && activeElRef.current.contains(related)) return;
      hide();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') hide();
    };

    document.addEventListener('mouseover', onMouseOver, true);
    document.addEventListener('mouseout', onMouseOut, true);
    document.addEventListener('mousedown', hide, true);
    document.addEventListener('scroll', hide, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', hide);

    return () => {
      clearTimer();
      document.removeEventListener('mouseover', onMouseOver, true);
      document.removeEventListener('mouseout', onMouseOut, true);
      document.removeEventListener('mousedown', hide, true);
      document.removeEventListener('scroll', hide, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', hide);
    };
  }, []);

  if (!tip) return null;

  return (
    <div
      role="tooltip"
      className="pointer-events-none fixed z-[9999] max-w-[290px] rounded-md border px-2.5 py-1.5 text-[11px] font-medium leading-snug shadow-2xl transition-opacity duration-100"
      style={{
        left: `${tip.x}px`,
        top: `${tip.y}px`,
        transform:
          tip.placement === 'top'
            ? 'translate(-50%, -100%)'
            : 'translate(-50%, 0%)',
        backgroundColor: 'var(--t-surface)',
        borderColor: 'var(--t-border-strong)',
        color: 'var(--t-text)',
      }}
    >
      {tip.text}
    </div>
  );
};
