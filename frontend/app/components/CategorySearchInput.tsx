'use client';

import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { searchCategoryOptions } from '@/lib/categorySearch';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import type { CategorySearchInputProps } from '@/lib/types';

const optionId = (listId: string, index: number): string => `${listId}-option-${index}`;

/** The line above the list: how many categories there are, or how many of the matches are shown. */
function describeMatches(shown: number, total: number, searching: boolean): string {
  if (total > shown) {
    const template = searching
      ? UI_STRINGS.categorySearch.countShowingMatches
      : UI_STRINGS.categorySearch.countShowingAll;
    return formatString(template, { shown, total });
  }
  if (searching) return formatString(UI_STRINGS.categorySearch.countMatching, { total });
  return formatString(UI_STRINGS.categorySearch.countAll, { total });
}

/**
 * A search field that chooses one category. As the user types, the matching categories appear below the field.
 * A category is chosen only by picking it from that list, so the field never holds a name outside the taxonomy.
 * Text that was typed but not picked is discarded when the field loses focus.
 */
export default function CategorySearchInput({
  label,
  options,
  value,
  onChange,
  placeholder,
  disabled = false,
  required = false,
  invalid = false,
  minChars = 0,
  className = 'w-44 max-w-full',
  dropdownClassName,
}: CategorySearchInputProps) {
  const listId = useId();
  const anchorRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  // Until the user types, the field shows the chosen category and the list shows every category.
  const [typing, setTyping] = useState(false);
  const [typed, setTyped] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [menuPosition, setMenuPosition] = useState<{
    bottom?: number;
    top?: number;
    left: number;
    width: number;
    maxHeight: number;
  }>({
    bottom: 8,
    left: 8,
    width: 260,
    maxHeight: 240,
  });

  const query = typing ? typed.trim() : '';
  const meetsMinChars = minChars === 0 || query.length >= minChars;
  const searching = typing && query !== '';
  const { shown, total } = meetsMinChars
    ? searchCategoryOptions(options, searching ? query : '')
    : { shown: [], total: 0 };
  const expanded = open && !disabled;
  const hasList = expanded && meetsMinChars && shown.length > 0;
  const highlighted = Math.min(activeIndex, Math.max(shown.length - 1, 0));
  const text = typing ? typed : value;

  const updateMenuPosition = useCallback(() => {
    if (!anchorRef.current || typeof window === 'undefined') return;
    const rect = anchorRef.current.getBoundingClientRect();
    const margin = 8;
    const gap = 6;
    const preferredHeight = 270;
    const width = Math.min(
      Math.max(rect.width, 260),
      Math.max(200, window.innerWidth - margin * 2)
    );
    const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
    const spaceAbove = rect.top - margin;
    const spaceBelow = window.innerHeight - rect.bottom - margin;

    if (spaceAbove >= preferredHeight || spaceAbove >= spaceBelow) {
      setMenuPosition({
        bottom: Math.max(margin, window.innerHeight - rect.top + gap),
        left,
        width,
        maxHeight: Math.max(120, Math.min(240, spaceAbove - gap - 32)),
      });
      return;
    }

    setMenuPosition({
      top: Math.max(margin, Math.min(rect.bottom + gap, window.innerHeight - margin - 120)),
      left,
      width,
      maxHeight: Math.max(120, Math.min(240, spaceBelow - gap - 32)),
    });
  }, []);

  useLayoutEffect(() => {
    if (!expanded) return;
    updateMenuPosition();
  }, [expanded, updateMenuPosition]);

  useEffect(() => {
    if (!expanded) return;
    const handleOutsideMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        !anchorRef.current?.contains(target) &&
        !dropdownRef.current?.contains(target)
      ) {
        setOpen(false);
        setTyping(false);
        setTyped('');
      }
    };
    window.addEventListener('scroll', updateMenuPosition, true);
    window.addEventListener('resize', updateMenuPosition);
    document.addEventListener('mousedown', handleOutsideMouseDown);
    return () => {
      window.removeEventListener('scroll', updateMenuPosition, true);
      window.removeEventListener('resize', updateMenuPosition);
      document.removeEventListener('mousedown', handleOutsideMouseDown);
    };
  }, [expanded, updateMenuPosition]);

  const choose = (category: string) => {
    onChange(category);
    setTyping(false);
    setTyped('');
    setOpen(false);
    setActiveIndex(0);
  };

  const handleChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const next = event.target.value;
    // The first keystroke lands after the chosen category, which the field still shows. Keep only the new text.
    const typedText = !typing && value !== '' && next.startsWith(value) ? next.slice(value.length) : next;
    setTyping(true);
    setTyped(typedText);
    setOpen(true);
    setActiveIndex(0);
  };

  const handleBlur = () => {
    setOpen(false);
    setTyping(false);
    setTyped('');
  };

  const handleClick = () => {
    setOpen(true);
    setActiveIndex(0);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!expanded) {
        setOpen(true);
        setActiveIndex(0);
      } else if (shown.length > 0) {
        setActiveIndex(Math.min(highlighted + 1, shown.length - 1));
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex(Math.max(highlighted - 1, 0));
    } else if (event.key === 'Enter') {
      // Enter picks the highlighted category. It never submits the form around this field.
      event.preventDefault();
      if (hasList) choose(shown[highlighted]);
    } else if (event.key === 'Escape' && expanded) {
      // Escape closes the list only, so a dialog around the field stays open.
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    }
  };

  const dropdownMenu =
    expanded && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={dropdownRef}
            style={{
              position: 'fixed',
              ...(menuPosition.bottom !== undefined ? { bottom: menuPosition.bottom } : {}),
              ...(menuPosition.top !== undefined ? { top: menuPosition.top } : {}),
              left: menuPosition.left,
              width: menuPosition.width,
              zIndex: 9999,
            }}
            className={`rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-lg overflow-hidden ${
              dropdownClassName || ''
            }`}
          >
            {!meetsMinChars ? (
              <p className="px-2.5 py-2 text-xs text-slate-500 dark:text-gray-400">
                {formatString(UI_STRINGS.categorySearch.minCharsHint, { minChars })}
              </p>
            ) : shown.length > 0 ? (
              <>
                <p className="px-2.5 pt-1.5 pb-1 text-[10px] font-bold uppercase tracking-wide text-slate-500 dark:text-gray-400">
                  {describeMatches(shown.length, total, searching)}
                </p>
                <div
                  id={listId}
                  role="listbox"
                  aria-label={label}
                  style={{ maxHeight: menuPosition.maxHeight }}
                  className="overflow-y-auto pb-1"
                >
                  {shown.map((option, index) => (
                    <div
                      key={option}
                      id={optionId(listId, index)}
                      role="option"
                      aria-selected={index === highlighted}
                      onMouseDown={(event) => {
                        // Keeps focus in the field, so the list does not close before the choice is recorded.
                        event.preventDefault();
                        choose(option);
                      }}
                      onMouseEnter={() => setActiveIndex(index)}
                      className={`px-2.5 py-1.5 text-xs cursor-pointer ${
                        index === highlighted
                          ? 'bg-indigo-50 text-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-200'
                          : 'text-slate-700 dark:text-gray-200'
                      }`}
                    >
                      {option}
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <p className="px-2.5 py-2 text-xs text-slate-500 dark:text-gray-400">{UI_STRINGS.categorySearch.noMatches}</p>
            )}
          </div>,
          document.body
        )
      : null;

  return (
    <div className={`relative ${className}`}>
      <div ref={anchorRef} className="relative">
        <input
          type="text"
          role="combobox"
          aria-label={label}
          aria-autocomplete="list"
          aria-expanded={expanded}
          aria-controls={hasList ? listId : undefined}
          aria-activedescendant={hasList ? optionId(listId, highlighted) : undefined}
          aria-required={required || undefined}
          aria-invalid={invalid || undefined}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          value={text}
          placeholder={value || placeholder}
          onChange={handleChange}
          onBlur={handleBlur}
          onClick={handleClick}
          onKeyDown={handleKeyDown}
          style={{ textIndent: '0px' }}
          className={`w-full pl-2.5 pr-6 py-1.5 rounded-lg border bg-white dark:bg-gray-800 text-xs font-medium text-[#0F172A] dark:text-white caret-[#0F172A] dark:caret-white indent-0 focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed ${
            invalid ? 'border-rose-400 dark:border-rose-700' : 'border-slate-200 dark:border-gray-700'
          }`}
        />
        {value !== '' && !disabled && (
          <button
            type="button"
            aria-label={UI_STRINGS.categorySearch.clearAria}
            title={UI_STRINGS.categorySearch.clearAria}
            onClick={() => choose('')}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-slate-400 hover:text-slate-700 dark:hover:text-gray-200 cursor-pointer"
          >
            <X size={11} />
          </button>
        )}
      </div>
      {dropdownMenu}
    </div>
  );
}
