'use client';

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

interface FloatingCellPopoverProps {
  /** Complete untruncated text shown inside the floating popover. */
  fullText: string;
  /** Optional separate make/brand label rendered below the main text when not already included. */
  secondaryLabel?: string;
  /** Inline preview content rendered inside the table cell. */
  children: React.ReactNode;
  className?: string;
  /** Optional accessible label for keyboard focus trigger. */
  ariaLabel?: string;
}

interface PopoverCoords {
  top: number;
  left: number;
  placement: 'above' | 'below';
  maxWidth: number;
}

const VIEWPORT_PADDING = 8;
const POPOVER_GAP = 6;
const ESTIMATED_POPOVER_HEIGHT = 160;
const PREFERRED_MAX_WIDTH = 420;

/**
 * Portal-rendered floating popover positioned via `position: fixed` from the
 * trigger cell's bounding rect. Never clips inside `overflow-x-auto` /
 * `overflow-y-auto` table or modal containers, flips upward near the bottom
 * of the viewport, and supports hover, keyboard focus, and click-to-toggle.
 */
export default function FloatingCellPopover({
  fullText,
  secondaryLabel,
  children,
  className = '',
  ariaLabel,
}: FloatingCellPopoverProps) {
  const triggerRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);

  const hasContent = Boolean(fullText.trim() || secondaryLabel?.trim());

  const updatePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const popoverHeight = popoverRef.current?.offsetHeight || ESTIMATED_POPOVER_HEIGHT;
    const maxWidth = Math.min(PREFERRED_MAX_WIDTH, Math.max(200, vw - VIEWPORT_PADDING * 2));
    const spaceBelow = vh - rect.bottom - VIEWPORT_PADDING - POPOVER_GAP;
    const spaceAbove = rect.top - VIEWPORT_PADDING - POPOVER_GAP;
    const placement: 'above' | 'below' =
      spaceBelow < popoverHeight && spaceAbove > spaceBelow ? 'above' : 'below';

    const rawTop =
      placement === 'above'
        ? Math.max(VIEWPORT_PADDING, rect.top - POPOVER_GAP - popoverHeight)
        : Math.min(vh - VIEWPORT_PADDING - popoverHeight, rect.bottom + POPOVER_GAP);
    const maxLeft = Math.max(VIEWPORT_PADDING, vw - maxWidth - VIEWPORT_PADDING);
    const left = Math.min(Math.max(VIEWPORT_PADDING, rect.left), maxLeft);

    setCoords({ top: rawTop, left, placement, maxWidth });
  }, []);

  useLayoutEffect(() => {
    if (!isOpen || !hasContent) return;
    updatePosition();
  }, [isOpen, hasContent, updatePosition, fullText, secondaryLabel]);

  useEffect(() => {
    if (!isOpen) return;
    const close = () => setIsOpen(false);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [isOpen]);

  const openPopover = () => {
    if (!hasContent) return;
    setIsOpen(true);
  };

  return (
    <div
      ref={triggerRef}
      tabIndex={hasContent ? 0 : undefined}
      aria-label={ariaLabel}
      onMouseEnter={openPopover}
      onMouseLeave={() => setIsOpen(false)}
      onFocus={openPopover}
      onBlur={() => setIsOpen(false)}
      onClick={(e) => {
        if (!hasContent) return;
        e.stopPropagation();
        setIsOpen((prev) => !prev);
      }}
      className={`min-w-0 outline-none focus-visible:ring-1 focus-visible:ring-indigo-400 rounded ${
        hasContent ? 'cursor-help' : ''
      } ${className}`}
    >
      {children}
      {isOpen && hasContent && typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            role="tooltip"
            data-testid="floating-cell-popover"
            data-placement={coords?.placement || 'below'}
            style={{
              position: 'fixed',
              top: coords ? `${coords.top}px` : '-9999px',
              left: coords ? `${coords.left}px` : '-9999px',
              maxWidth: coords ? `${coords.maxWidth}px` : `${PREFERRED_MAX_WIDTH}px`,
            }}
            className="z-[9999] pointer-events-none rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-900 dark:bg-slate-950 text-white px-3 py-2 text-[11px] leading-relaxed shadow-2xl whitespace-pre-wrap break-words"
          >
            {fullText && <div className="font-medium text-slate-50">{fullText}</div>}
            {secondaryLabel && (
              <div className={`${fullText ? 'mt-1.5 pt-1.5 border-t border-slate-700/80' : ''} text-[10px] font-semibold text-amber-300`}>
                {secondaryLabel}
              </div>
            )}
          </div>,
          document.body
        )}
    </div>
  );
}
