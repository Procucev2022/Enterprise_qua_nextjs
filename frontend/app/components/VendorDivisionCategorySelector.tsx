'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Layers, Plus, Search, Tag, X } from 'lucide-react';
import { findMajorForMinor, getAllUniqueMinorCategories, getMinorCategories } from '@/lib/categoryTaxonomy';
import type { VendorDivisionCategorySelectorProps } from '@/lib/types';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';

const MIN_CATEGORY_SEARCH_CHARS = 3;

/**
 * Shared Division multi-select and 3-character searchable Category popup component.
 * Reused across Buyer Portal (Add/Edit/Category Vendor modals) and Category Manager Portal (Add New Vendor modal).
 */
export default function VendorDivisionCategorySelector({
  idPrefix,
  availableDivisions,
  selectedDivisions,
  onAddDivision,
  onRemoveDivision,
  categoryGroups,
  selectedCategories,
  onAddCategory,
  onRemoveCategory,
  categoryInputValue,
  onCategoryInputChange,
  divisionLabel = UI_STRINGS.vendorCategorySelect.divisionLabel,
  categoryLabel = UI_STRINGS.vendorCategorySelect.categoryLabel,
  divisionRequired = true,
  categoryRequired = true,
  requireDivisionBeforeCategorySearch = false,
  divisionSelectValueMode = 'empty-prompt',
  categoryPlaceholder,
  uppercaseLabels = false,
  labelClassName,
  selectClassName,
  inputClassName,
}: VendorDivisionCategorySelectorProps) {
  const [showSuggestions, setShowSuggestions] = useState(false);
  const categoryContainerRef = useRef<HTMLDivElement>(null);

  const divisionRequiredAndMissing = requireDivisionBeforeCategorySearch && selectedDivisions.length === 0;
  const divisionSelectId = `${idPrefix}-major-category`;
  const categoryInputId = `${idPrefix}-category-input`;
  const suggestionsListId = `${idPrefix}-category-suggestions`;

  const resolvedLabelClass =
    labelClassName ||
    `block font-semibold text-slate-700 dark:text-gray-300 mb-1${uppercaseLabels ? ' uppercase tracking-wider text-[11px]' : ''}`;

  const resolvedSelectClass =
    selectClassName ||
    'w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500';

  const resolvedInputClass =
    inputClassName ||
    'w-full text-xs pl-8 pr-2 py-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:bg-slate-100 disabled:dark:bg-gray-800 disabled:cursor-not-allowed disabled:opacity-70';

  const getMajorForCategory = useCallback(
    (categoryName: string): string => {
      const clean = categoryName.trim().toLowerCase();
      if (!clean) return '';
      for (const group of categoryGroups) {
        if (
          Array.isArray(group.minorCategories) &&
          group.minorCategories.some((minor) => minor.trim().toLowerCase() === clean)
        ) {
          return group.majorCategory;
        }
      }
      return findMajorForMinor(categoryName) || '';
    },
    [categoryGroups]
  );

  const availableCategoryOptions = useMemo(() => {
    const byNorm = new Map<string, string>();
    const addUnique = (val: string) => {
      const trimmed = val.trim();
      const key = trimmed.toLowerCase();
      if (trimmed && !byNorm.has(key)) {
        byNorm.set(key, trimmed);
      }
    };

    if (categoryGroups.length > 0) {
      if (selectedDivisions.length > 0) {
        const selectedNorms = new Set(selectedDivisions.map((div) => div.trim().toLowerCase()));
        for (const group of categoryGroups) {
          if (selectedNorms.has(group.majorCategory.trim().toLowerCase()) && Array.isArray(group.minorCategories)) {
            group.minorCategories.forEach(addUnique);
          }
        }
      } else {
        for (const group of categoryGroups) {
          if (Array.isArray(group.minorCategories)) {
            group.minorCategories.forEach(addUnique);
          }
        }
      }
    } else if (selectedDivisions.length > 0) {
      for (const div of selectedDivisions) {
        getMinorCategories(div).forEach(addUnique);
      }
    } else {
      getAllUniqueMinorCategories().forEach(addUnique);
    }

    return Array.from(byNorm.values()).sort((a, b) => a.localeCompare(b));
  }, [categoryGroups, selectedDivisions]);

  const trimmedQuery = categoryInputValue.trim();
  const queryLower = trimmedQuery.toLowerCase();

  const matchingCategories = useMemo(() => {
    if (divisionRequiredAndMissing || trimmedQuery.length < MIN_CATEGORY_SEARCH_CHARS) {
      return [];
    }
    return availableCategoryOptions.filter((cat) => cat.toLowerCase().includes(queryLower));
  }, [availableCategoryOptions, divisionRequiredAndMissing, queryLower, trimmedQuery.length]);

  useEffect(() => {
    if (!showSuggestions) return;
    const handleOutsideMouseDown = (event: MouseEvent) => {
      if (categoryContainerRef.current && !categoryContainerRef.current.contains(event.target as Node)) {
        setShowSuggestions(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideMouseDown);
    return () => {
      document.removeEventListener('mousedown', handleOutsideMouseDown);
    };
  }, [showSuggestions]);

  const selectDivisionOptions = useMemo(() => {
    const dedup = new Set<string>();
    const selectedSet = new Set(selectedDivisions.map((d) => d.trim().toLowerCase()));
    const list: string[] = [];

    const pushDivision = (rawDiv: string) => {
      const trimmed = rawDiv.trim();
      const key = trimmed.toLowerCase();
      if (!trimmed || dedup.has(key)) return;
      if (divisionSelectValueMode === 'empty-prompt' && selectedSet.has(key)) return;
      dedup.add(key);
      list.push(trimmed);
    };

    availableDivisions.forEach(pushDivision);
    if (divisionSelectValueMode === 'primary') {
      selectedDivisions.forEach(pushDivision);
    }
    return list;
  }, [availableDivisions, divisionSelectValueMode, selectedDivisions]);

  const commitCategory = (category: string) => {
    onAddCategory(category);
    setShowSuggestions(false);
  };

  const handleCategoryKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape' && showSuggestions) {
      event.preventDefault();
      event.stopPropagation();
      setShowSuggestions(false);
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      if (divisionRequiredAndMissing || !trimmedQuery) return;
      if (matchingCategories.length > 0 && showSuggestions) {
        commitCategory(matchingCategories[0]);
      } else {
        commitCategory(trimmedQuery);
      }
    }
  };

  const showEmptyPromptOption = divisionSelectValueMode === 'empty-prompt' || selectedDivisions.length === 0;
  const selectValue = divisionSelectValueMode === 'primary' ? selectedDivisions[0] || '' : '';
  const hasMinChars = trimmedQuery.length >= MIN_CATEGORY_SEARCH_CHARS;
  const exactAlreadySelected = selectedCategories.some((c) => c.toLowerCase() === queryLower);
  const resolvedPlaceholder = divisionRequiredAndMissing
    ? UI_STRINGS.vendorSelector.selectDivisionFirstPlaceholder
    : categoryPlaceholder || UI_STRINGS.vendorSelector.searchCategoryPlaceholder;

  return (
    <div className="space-y-3">
      {/* Division Multi-Select & Pills */}
      <div>
        <label htmlFor={divisionSelectId} className={resolvedLabelClass}>
          {divisionLabel}
          {divisionRequired ? (
            <>
              {' '}
              <span className="text-rose-500" aria-hidden="true">
                *
              </span>
            </>
          ) : null}
        </label>

        {selectedDivisions.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mb-2">
            {selectedDivisions.map((div) => (
              <span
                key={div}
                className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800"
              >
                <Layers size={10} />
                {div}
                <button
                  type="button"
                  onClick={() => onRemoveDivision(div)}
                  aria-label={formatString(UI_STRINGS.vendorSelector.removeTagAria, { item: div })}
                  className="ml-0.5 text-indigo-500 hover:text-rose-600 dark:hover:text-rose-400"
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}

        <select
          id={divisionSelectId}
          aria-label={divisionLabel}
          required={divisionRequired && selectedDivisions.length === 0}
          value={selectValue}
          onChange={(e) => {
            const val = e.target.value;
            if (val) {
              onAddDivision(val);
            }
          }}
          className={resolvedSelectClass}
        >
          {showEmptyPromptOption && (
            <option value="">
              {selectedDivisions.length > 0
                ? UI_STRINGS.vendorSelector.addAnotherDivisionPlaceholder
                : UI_STRINGS.vendorSelector.selectDivisionPlaceholder}
            </option>
          )}
          {selectDivisionOptions.map((div) => (
            <option key={div} value={div}>
              {div}
            </option>
          ))}
        </select>
      </div>

      {/* Category Tags & 3-Character Search Popup */}
      <div ref={categoryContainerRef} className="relative">
        <label htmlFor={categoryInputId} className={resolvedLabelClass}>
          {categoryLabel}
          {categoryRequired ? (
            <>
              {' '}
              <span className="text-rose-500" aria-hidden="true">
                *
              </span>
            </>
          ) : null}
        </label>

        {selectedCategories.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mb-2">
            {selectedCategories.map((cat) => (
              <span
                key={cat}
                className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800"
              >
                <Tag size={10} />
                {cat}
                <button
                  type="button"
                  onClick={() => onRemoveCategory(cat)}
                  aria-label={formatString(UI_STRINGS.vendorSelector.removeTagAria, { item: cat })}
                  className="ml-0.5 text-sky-500 hover:text-rose-600 dark:hover:text-rose-400"
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}

        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input
              id={categoryInputId}
              type="text"
              aria-label={categoryLabel}
              autoComplete="off"
              disabled={divisionRequiredAndMissing}
              placeholder={resolvedPlaceholder}
              value={categoryInputValue}
              onFocus={() => {
                if (!divisionRequiredAndMissing && hasMinChars) {
                  setShowSuggestions(true);
                }
              }}
              onChange={(e) => {
                const next = e.target.value;
                onCategoryInputChange(next);
                setShowSuggestions(!divisionRequiredAndMissing && next.trim().length > 0);
              }}
              onKeyDown={handleCategoryKeyDown}
              className={resolvedInputClass}
            />
          </div>
          <button
            type="button"
            disabled={divisionRequiredAndMissing}
            onClick={() => commitCategory(categoryInputValue)}
            className="shrink-0 px-3 py-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-xs font-bold text-slate-700 dark:text-gray-200 hover:bg-slate-50 dark:hover:bg-gray-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {UI_STRINGS.vendorSelector.addTagButton}
          </button>
        </div>

        {divisionRequiredAndMissing && (
          <p className="mt-1 text-[11px] font-medium text-amber-700 dark:text-amber-400">
            {UI_STRINGS.vendorSelector.selectDivisionFirstHint}
          </p>
        )}

        {!divisionRequiredAndMissing && trimmedQuery.length > 0 && !hasMinChars && (
          <p className="text-[11px] text-amber-600 dark:text-amber-400 mt-1 font-medium">
            {UI_STRINGS.vendorCategorySelect.minCharsHint}
          </p>
        )}

        {showSuggestions && !divisionRequiredAndMissing && hasMinChars && (
          <div
            id={suggestionsListId}
            role="listbox"
            aria-label={categoryLabel}
            className="absolute left-0 right-0 z-50 mt-1 rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-xl overflow-hidden"
          >
            <div className="flex items-center justify-between px-3 py-1.5 bg-slate-50 dark:bg-gray-950/60 border-b border-slate-200 dark:border-gray-800 text-[10px] font-bold uppercase tracking-wider">
              <span className="text-slate-500 dark:text-gray-400">
                {formatString(UI_STRINGS.vendorSelector.matchingCategoriesCount, {
                  count: matchingCategories.length,
                })}
              </span>
              <span className="text-indigo-700 dark:text-indigo-400">
                {UI_STRINGS.vendorSelector.masterCountBadge}
              </span>
            </div>

            {matchingCategories.length > 0 ? (
              <div className="max-h-48 overflow-y-auto divide-y divide-slate-100 dark:divide-gray-800">
                {matchingCategories.map((category) => {
                  const parentDivision = getMajorForCategory(category);
                  return (
                    <button
                      key={category}
                      type="button"
                      role="option"
                      aria-selected={selectedCategories.some((c) => c.toLowerCase() === category.toLowerCase())}
                      onClick={() => commitCategory(category)}
                      className="w-full px-3 py-2 text-left text-xs flex items-center justify-between gap-3 hover:bg-indigo-50/70 dark:hover:bg-indigo-950/50 transition-colors"
                    >
                      <span className="font-medium text-slate-800 dark:text-gray-100">{category}</span>
                      {parentDivision && (
                        <span className="text-[11px] italic text-slate-400 dark:text-gray-500 shrink-0">
                          {parentDivision}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="px-3 py-2.5 space-y-2">
                <p className="text-xs text-slate-500 dark:text-gray-400">
                  {UI_STRINGS.vendorCategorySelect.noMatches}
                </p>
                {!exactAlreadySelected && (
                  <button
                    type="button"
                    onClick={() => commitCategory(trimmedQuery)}
                    className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:underline"
                  >
                    <Plus size={12} />
                    {formatString(UI_STRINGS.vendorSelector.addCustomCategoryAction, { value: trimmedQuery })}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

