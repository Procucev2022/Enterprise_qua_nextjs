'use client';

import React, { useEffect, useRef, useState } from 'react';
import { Check } from 'lucide-react';

interface ExpandableCellInputProps {
  label: string;
  value: string;
  onChange: (nextValue: string) => void;
  placeholder?: string;
  className?: string;
  required?: boolean;
  invalid?: boolean;
}

/**
 * Table-cell text input that pops open a larger rectangular textarea box on
 * click/focus so buyers can read and edit long line-item descriptions and
 * specifications without horizontal clipping.
 */
export default function ExpandableCellInput({
  label,
  value,
  onChange,
  placeholder,
  className = '',
  required = false,
  invalid = false,
}: ExpandableCellInputProps) {
  const [expanded, setExpanded] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (expanded && textareaRef.current) {
      const el = textareaRef.current;
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    }
  }, [expanded]);

  const handleContainerBlur = (e: React.FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setExpanded(false);
    }
  };

  return (
    <div className="relative" onBlur={handleContainerBlur}>
      <input
        type="text"
        aria-label={label}
        aria-required={required || undefined}
        aria-invalid={invalid || undefined}
        value={value}
        title={value || undefined}
        onChange={(e) => onChange(e.target.value)}
        onFocus={() => setExpanded(true)}
        onClick={() => setExpanded(true)}
        placeholder={placeholder}
        className={className}
      />

      {expanded && (
        <div
          data-testid="expanded-cell-popover"
          className="absolute left-0 top-0 z-50 w-96 max-w-[90vw] rounded-xl border border-indigo-300 dark:border-indigo-700 bg-white dark:bg-gray-900 shadow-2xl p-2.5 space-y-1.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] font-bold uppercase tracking-wide text-indigo-600 dark:text-indigo-400">
              {label}
            </span>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setExpanded(false)}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-indigo-600 text-white hover:bg-indigo-700 cursor-pointer"
            >
              <Check size={11} /> Done
            </button>
          </div>
          <textarea
            ref={textareaRef}
            aria-label={`${label} (expanded)`}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setExpanded(false);
              }
            }}
            placeholder={placeholder}
            rows={4}
            className="w-full px-2.5 py-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs text-slate-900 dark:text-white leading-relaxed resize-y focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
        </div>
      )}
    </div>
  );
}
