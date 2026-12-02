'use client';

import React from 'react';
import { AlertCircle, CheckCircle2, Loader2 } from 'lucide-react';
import type { PincodeAutoFillFieldProps } from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';

/**
 * Shared Indian 6-digit PIN code input with live verification status badge (Checking / Valid / Invalid)
 * and contextual error or offline-verification fallback notice.
 * Keeps <input> as a direct child of the field wrapper <div> for clean layout and label association.
 */
export default function PincodeAutoFillField({
  inputId,
  label = UI_STRINGS.pincodeVerification.pincodeLabel,
  required = false,
  placeholder = UI_STRINGS.pincodeVerification.defaultPlaceholder,
  uppercaseLabel = false,
  labelClassName,
  inputClassName,
  value,
  onChange,
  validating,
  verified,
  error,
  notice,
}: PincodeAutoFillFieldProps) {
  const showSixDigitFeedback = value.trim().length >= 6;
  const resolvedLabelClass =
    labelClassName ||
    `block font-semibold text-slate-700 dark:text-gray-300${uppercaseLabel ? ' uppercase tracking-wider text-[11px]' : ''}`;

  const defaultInputBorder = error
    ? 'border-rose-400 dark:border-rose-700'
    : 'border-slate-200 dark:border-gray-700';

  const resolvedInputClass =
    inputClassName ||
    `w-full text-xs p-2 rounded-lg border font-mono ${defaultInputBorder} bg-white dark:bg-gray-900`;

  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <label htmlFor={inputId} className={resolvedLabelClass}>
          {label}
          {required ? (
            <>
              {' '}
              <span className="text-rose-500" aria-hidden="true">
                *
              </span>
            </>
          ) : null}
        </label>
        {validating && (
          <span className="text-[10px] text-indigo-500 font-bold flex items-center gap-1">
            <Loader2 size={10} className="animate-spin" /> {UI_STRINGS.pincodeVerification.checking}
          </span>
        )}
        {!validating && verified && (
          <span className="text-[10px] font-bold text-emerald-600 dark:text-emerald-400 flex items-center gap-0.5">
            <CheckCircle2 size={10} /> {UI_STRINGS.pincodeVerification.validBadge}
          </span>
        )}
        {!validating && error && showSixDigitFeedback && (
          <span className="text-[10px] font-bold text-rose-500 flex items-center gap-0.5">
            <AlertCircle size={10} /> {UI_STRINGS.pincodeVerification.invalidBadge}
          </span>
        )}
      </div>
      <input
        id={inputId}
        type="text"
        inputMode="numeric"
        maxLength={6}
        required={required}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={resolvedInputClass}
      />
      {error && showSixDigitFeedback && (
        <p className="text-[10px] text-rose-500 mt-0.5 font-medium">{error}</p>
      )}
      {notice && showSixDigitFeedback && (
        <p className="text-[10px] text-amber-700 dark:text-amber-400 mt-0.5 font-medium">{notice}</p>
      )}
    </div>
  );
}

