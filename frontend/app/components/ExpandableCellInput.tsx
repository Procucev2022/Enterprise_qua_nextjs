'use client';

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check } from 'lucide-react';

interface ExpandableCellInputProps {
  label: string;
  value: string;
  onChange: (nextValue: string) => void;
  placeholder?: string;
  className?: string;
  required?: boolean;
  invalid?: boolean;
  focusKey?: number;
  testId?: string;
}

const VIEWPORT_MARGIN = 8;
const MAX_POPOVER_WIDTH = 384;
const MIN_POPOVER_WIDTH = 240;
const DEFAULT_POPOVER_HEIGHT = 176;
const POPOVER_Z_INDEX = 9999;

/**
 * Table-cell text input that pops open a larger rectangular textarea box in a
 * viewport-clamped document.body portal on click/focus so buyers can read and
 * edit long line-item descriptions and specifications without clipping.
 */
export default function ExpandableCellInput({
  label,
  value,
  onChange,
  placeholder,
  className = '',
  required = false,
  invalid = false,
  focusKey,
  testId,
}: ExpandableCellInputProps) {
  const [expanded, setExpanded] = useState(false);
  const [isDarkMode, setIsDarkMode] = useState(false);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [popoverPosition, setPopoverPosition] = useState<{
    top: number;
    left: number;
    width: number;
  }>({
    top: VIEWPORT_MARGIN,
    left: VIEWPORT_MARGIN,
    width: MAX_POPOVER_WIDTH,
  });

  const updatePopoverPosition = useCallback(() => {
    if (!anchorRef.current || typeof window === 'undefined') return;
    const rect = anchorRef.current.getBoundingClientRect();
    const maxAllowedWidth = Math.max(
      MIN_POPOVER_WIDTH,
      window.innerWidth - VIEWPORT_MARGIN * 2
    );
    const width = Math.min(MAX_POPOVER_WIDTH, maxAllowedWidth);
    const measuredHeight =
      popoverRef.current?.offsetHeight && popoverRef.current.offsetHeight > 0
        ? popoverRef.current.offsetHeight
        : DEFAULT_POPOVER_HEIGHT;
    const maxTop = Math.max(
      VIEWPORT_MARGIN,
      window.innerHeight - measuredHeight - VIEWPORT_MARGIN
    );
    const maxLeft = Math.max(
      VIEWPORT_MARGIN,
      window.innerWidth - width - VIEWPORT_MARGIN
    );
    setPopoverPosition({
      top: Math.max(VIEWPORT_MARGIN, Math.min(rect.top, maxTop)),
      left: Math.max(VIEWPORT_MARGIN, Math.min(rect.left, maxLeft)),
      width,
    });
  }, []);

  useLayoutEffect(() => {
    if (!expanded) return;
    updatePopoverPosition();
  }, [expanded, updatePopoverPosition]);

  useEffect(() => {
    if (!focusKey) return;
    setExpanded(true);
  }, [focusKey]);

  useEffect(() => {
    if (!expanded) return;
    setIsDarkMode(document.documentElement.classList.contains('dark'));
    if (textareaRef.current) {
      const el = textareaRef.current;
      el.focus({ preventScroll: true });
      const len = el.value.length;
      el.setSelectionRange(len, len);
    }

    const handleOutsideMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        !anchorRef.current?.contains(target) &&
        !popoverRef.current?.contains(target)
      ) {
        setExpanded(false);
      }
    };

    window.addEventListener('scroll', updatePopoverPosition, true);
    window.addEventListener('resize', updatePopoverPosition);
    document.addEventListener('mousedown', handleOutsideMouseDown);
    return () => {
      window.removeEventListener('scroll', updatePopoverPosition, true);
      window.removeEventListener('resize', updatePopoverPosition);
      document.removeEventListener('mousedown', handleOutsideMouseDown);
    };
  }, [expanded, updatePopoverPosition]);

  const handleContainerBlur = (e: React.FocusEvent<HTMLDivElement>) => {
    const related = e.relatedTarget as Node | null;
    if (
      anchorRef.current?.contains(related) ||
      popoverRef.current?.contains(related)
    ) {
      return;
    }
    setExpanded(false);
  };

  const expandedPopover =
    expanded && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={popoverRef}
            data-testid="expanded-cell-popover"
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setExpanded(false);
              }
            }}
            style={{
              position: 'fixed',
              top: popoverPosition.top,
              left: popoverPosition.left,
              width: popoverPosition.width,
              zIndex: POPOVER_Z_INDEX,
            }}
            className="max-w-[calc(100vw-16px)] rounded-xl border border-indigo-300 dark:border-indigo-700 bg-white dark:bg-gray-900 shadow-2xl p-2.5 space-y-1.5"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-bold uppercase tracking-wide text-indigo-600 dark:text-indigo-400">
                {label}
              </span>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setExpanded(false)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-indigo-600 text-white hover:bg-indigo-700 cursor-pointer shrink-0"
              >
                <Check size={11} /> Done
              </button>
            </div>
            <textarea
              ref={textareaRef}
              aria-label={`${label} (expanded)`}
              value={value}
              onChange={(e) => onChange(e.target.value)}
              style={{
                textIndent: '0px',
                ...(isDarkMode ? {} : { caretColor: '#0F172A' }),
              }}
              placeholder={placeholder}
              rows={4}
              className="w-full px-2.5 py-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs text-[#0F172A] dark:text-white caret-[#0F172A] dark:caret-white indent-0 leading-relaxed resize-y focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>,
          document.body
        )
      : null;

  return (
    <div ref={anchorRef} className="relative" onBlur={handleContainerBlur}>
      <input
        type="text"
        data-testid={testId}
        aria-label={label}
        aria-required={required || undefined}
        aria-invalid={invalid || undefined}
        value={value}
        title={value || undefined}
        onChange={(e) => onChange(e.target.value)}
        onFocus={() => setExpanded(true)}
        onClick={() => setExpanded(true)}
        style={{ textIndent: '0px' }}
        placeholder={placeholder}
        className={`text-[#0F172A] dark:text-white caret-[#0F172A] dark:caret-white indent-0 ${className}`.trim()}
      />

      {expandedPopover}
    </div>
  );
}
