'use client';

import React, { useState } from 'react';

interface ExcelCellPopoverProps {
  text: string;
  secondaryText?: string;
  position?: 'above' | 'below';
  className?: string;
  children?: React.ReactNode;
}

/**
 * Single-line table cell wrapper with ellipsis truncation and an accessible
 * cursor-hover popover displaying the full untruncated cell value cleanly.
 */
export default function ExcelCellPopover({
  text,
  secondaryText,
  position = 'above',
  className = '',
  children,
}: ExcelCellPopoverProps) {
  const [isHovered, setIsHovered] = useState(false);
  const hasPopoverText = Boolean(text.trim() || secondaryText?.trim());

  return (
    <div
      className="relative w-full min-w-0"
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
    >
      <div className={`block w-full whitespace-nowrap overflow-hidden text-ellipsis ${className}`}>
        {children ?? (text || '—')}
      </div>
      {isHovered && hasPopoverText && (
        <div
          role="tooltip"
          data-testid="excel-cell-popover"
          className={`absolute left-0 z-50 w-max max-w-sm rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-white shadow-xl pointer-events-none whitespace-normal break-words ${
            position === 'below' ? 'top-full mt-1' : 'bottom-full mb-1'
          }`}
        >
          <span className="block font-medium leading-snug">{text}</span>
          {secondaryText && secondaryText !== text && (
            <span className="mt-0.5 block text-[11px] text-slate-300 leading-snug">{secondaryText}</span>
          )}
        </div>
      )}
    </div>
  );
}
