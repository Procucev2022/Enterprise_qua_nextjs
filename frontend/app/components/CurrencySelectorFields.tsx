'use client';

import React from 'react';
import {
  CUSTOM_CURRENCY_OPTION,
  DEFAULT_CURRENCY,
  SUPPORTED_CURRENCIES,
  isPresetCurrencyCode,
} from '@/lib/constants';
import type { CurrencyCode } from '@/lib/types';

export interface CurrencySelectorFieldsProps {
  selectId: string;
  currency?: CurrencyCode | string;
  currencyName?: string;
  label: string;
  othersOptionLabel: string;
  nameLabel: string;
  namePlaceholder: string;
  codeLabel: string;
  codePlaceholder: string;
  currencyError?: string;
  currencyNameError?: string;
  labelClassName?: string;
  selectClassName?: string;
  inputClassName?: string;
  onCurrencyChange: (nextCode: CurrencyCode) => void;
  onCurrencyNameChange: (nextName: string) => void;
}

/**
 * Shared Currency dropdown with 5 presets + "Others".
 * When "Others" is active, collects ONLY Currency Name and Currency Code (no symbol).
 */
export default function CurrencySelectorFields({
  selectId,
  currency,
  currencyName,
  label,
  othersOptionLabel,
  nameLabel,
  namePlaceholder,
  codeLabel,
  codePlaceholder,
  currencyError,
  currencyNameError,
  labelClassName = 'block font-semibold text-slate-600 dark:text-gray-400 mb-1',
  selectClassName = 'font-semibold',
  inputClassName = 'w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-900 dark:text-white font-medium',
  onCurrencyChange,
  onCurrencyNameChange,
}: CurrencySelectorFieldsProps) {
  const isCustom = !isPresetCurrencyCode(currency);
  const dropdownValue = isCustom ? CUSTOM_CURRENCY_OPTION : (currency || DEFAULT_CURRENCY);
  const codeInputValue = currency === CUSTOM_CURRENCY_OPTION ? '' : (currency || '');

  return (
    <div>
      <label htmlFor={selectId} className={labelClassName}>
        {label}
      </label>
      <select
        id={selectId}
        aria-label={label}
        value={dropdownValue}
        onChange={(e) => {
          const val = e.target.value;
          if (val === CUSTOM_CURRENCY_OPTION) {
            onCurrencyChange(CUSTOM_CURRENCY_OPTION);
            onCurrencyNameChange('');
          } else {
            onCurrencyChange(val as CurrencyCode);
            onCurrencyNameChange('');
          }
        }}
        className={selectClassName}
      >
        {SUPPORTED_CURRENCIES.map((cur) => (
          <option key={cur.code} value={cur.code}>
            {cur.label}
          </option>
        ))}
        <option value={CUSTOM_CURRENCY_OPTION}>{othersOptionLabel}</option>
      </select>

      {isCustom && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 mt-2.5">
          <div>
            <label htmlFor={`${selectId}-name`} className={labelClassName}>
              {nameLabel} <span className="text-rose-500" aria-hidden="true">*</span>
            </label>
            <input
              id={`${selectId}-name`}
              type="text"
              required
              aria-required="true"
              aria-invalid={Boolean(currencyNameError)}
              value={currencyName || ''}
              onChange={(e) => onCurrencyNameChange(e.target.value)}
              placeholder={namePlaceholder}
              maxLength={64}
              className={inputClassName}
            />
            {currencyNameError && (
              <p className="mt-1 text-xs font-medium text-rose-600 dark:text-rose-400" role="alert">
                {currencyNameError}
              </p>
            )}
          </div>
          <div>
            <label htmlFor={`${selectId}-code`} className={labelClassName}>
              {codeLabel} <span className="text-rose-500" aria-hidden="true">*</span>
            </label>
            <input
              id={`${selectId}-code`}
              type="text"
              required
              aria-required="true"
              aria-invalid={Boolean(currencyError)}
              value={codeInputValue}
              onChange={(e) => {
                const upper = e.target.value.toUpperCase().slice(0, 6);
                onCurrencyChange((upper || CUSTOM_CURRENCY_OPTION) as CurrencyCode);
              }}
              placeholder={codePlaceholder}
              maxLength={6}
              className={`${inputClassName} uppercase font-mono`}
            />
            {currencyError && (
              <p className="mt-1 text-xs font-medium text-rose-600 dark:text-rose-400" role="alert">
                {currencyError}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
