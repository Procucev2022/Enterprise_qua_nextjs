'use client';

import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, Download } from 'lucide-react';

export interface DualExcelDownloadMenuProps {
  buttonLabel: string;
  buttonTitle?: string;
  buttonClassName?: string;
  iconSize?: number;
  itemWiseLabel: string;
  rfqLevelLabel: string;
  onSelectItemWise: () => void;
  onSelectRfqLevel: () => void;
  disabled?: boolean;
}

/**
 * Dropdown action menu offering both Excel formats (Item-Wise Warranty & Lead Time
 * and Entire-RFQ Warranty & Lead Time) independently of any UI column toggle.
 */
export default function DualExcelDownloadMenu({
  buttonLabel,
  buttonTitle,
  buttonClassName = 'btn btn-emerald btn-sm text-xs px-3 py-1.5 flex items-center gap-1.5 shadow-xs font-semibold',
  iconSize = 13,
  itemWiseLabel,
  rfqLevelLabel,
  onSelectItemWise,
  onSelectRfqLevel,
  disabled = false,
}: DualExcelDownloadMenuProps) {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const handleOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [isOpen]);

  return (
    <div ref={containerRef} className="relative inline-block text-left">
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        title={buttonTitle}
        onClick={() => setIsOpen((prev) => !prev)}
        className={buttonClassName}
      >
        <Download size={iconSize} />
        <span>{buttonLabel}</span>
        <ChevronDown size={Math.max(11, iconSize - 1)} />
      </button>

      {isOpen && (
        <div
          role="menu"
          className="absolute right-0 mt-1.5 w-72 rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-xl py-1 z-30"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setIsOpen(false);
              onSelectItemWise();
            }}
            className="w-full text-left px-3 py-2 text-xs font-semibold text-slate-700 dark:text-gray-200 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 hover:text-emerald-700 dark:hover:text-emerald-300 transition-colors"
          >
            {itemWiseLabel}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setIsOpen(false);
              onSelectRfqLevel();
            }}
            className="w-full text-left px-3 py-2 text-xs font-semibold text-slate-700 dark:text-gray-200 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 hover:text-indigo-700 dark:hover:text-indigo-300 transition-colors border-t border-slate-100 dark:border-gray-800"
          >
            {rfqLevelLabel}
          </button>
        </div>
      )}
    </div>
  );
}
