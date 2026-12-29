import React from 'react';
import { Search, X } from 'lucide-react';

export interface SearchInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> {
  type?: 'text' | 'search';
  onClear?: () => void;
  clearLabel?: string;
  containerClassName?: string;
}

/**
 * Shared search input enforcing `has-leading-icon pl-10` so the leading
 * magnifying-glass icon never overlaps typed or placeholder text.
 */
export default function SearchInput({
  type = 'text',
  value,
  onClear,
  clearLabel = 'Clear search',
  containerClassName = '',
  className = '',
  ...props
}: SearchInputProps) {
  const hasValue = typeof value === 'string' ? value.length > 0 : Boolean(value);

  return (
    <div className={`relative w-full ${containerClassName}`.trim()}>
      <Search
        size={15}
        aria-hidden="true"
        className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 dark:text-gray-500"
      />
      <input
        type={type}
        value={value}
        {...props}
        className={`has-leading-icon pl-10 ${onClear && hasValue ? 'has-trailing-icon pr-8' : 'pr-3'} ${className}`.trim()}
      />
      {onClear && hasValue && (
        <button
          type="button"
          onClick={onClear}
          aria-label={clearLabel}
          title={clearLabel}
          className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-slate-400 hover:text-slate-600 dark:hover:text-gray-200 cursor-pointer"
        >
          <X size={13} />
        </button>
      )}
    </div>
  );
}
