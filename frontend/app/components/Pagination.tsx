import React from 'react';
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from 'lucide-react';
import { LoadingValue } from '@/app/components/LoadingIndicators';

export interface PaginationProps {
  currentPage: number;
  totalItems: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  onPageSizeChange?: (pageSize: number) => void;
  itemLabel?: string;
  pageSizeOptions?: number[];
  loading?: boolean;
  loadingLabel?: string;
  className?: string;
}

/**
 * Shared ellipsis pagination bar (`«`, `‹`, `1, 2, ..., N`, `›`, `»`) with
 * single-line `Rows per page:` control and zero-state guard (`Showing 0 items`).
 */
export default function Pagination({
  currentPage,
  totalItems,
  pageSize,
  onPageChange,
  onPageSizeChange,
  itemLabel = 'items',
  pageSizeOptions = [5, 10, 25, 50],
  loading = false,
  loadingLabel,
  className = '',
}: PaginationProps) {
  const safePageSize = pageSize > 0 ? pageSize : 10;
  const totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
  const safeCurrentPage = Math.min(Math.max(1, currentPage), totalPages);
  const startIdx = (safeCurrentPage - 1) * safePageSize;
  const endIdx = Math.min(startIdx + safePageSize, totalItems);

  const visiblePages = Array.from({ length: totalPages }, (_, i) => i + 1).filter((page) => {
    if (totalPages <= 7) return true;
    if (page === 1 || page === totalPages) return true;
    return Math.abs(page - safeCurrentPage) <= 1;
  });

  const navBtnClass =
    'p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:text-slate-400 dark:disabled:text-slate-500 disabled:border-slate-200 dark:disabled:border-slate-700/80 disabled:bg-slate-50 dark:disabled:bg-slate-900/60 disabled:cursor-not-allowed transition cursor-pointer';

  return (
    <div
      className={`flex flex-col sm:flex-row items-center justify-between gap-3 p-4 border-t border-slate-100 dark:border-gray-800 text-xs text-slate-600 dark:text-gray-300 bg-white dark:bg-gray-900 ${className}`.trim()}
    >
      <div className="font-semibold text-slate-600 dark:text-gray-300 whitespace-nowrap">
        <LoadingValue loading={loading} label={loadingLabel}>
          {totalItems === 0
            ? `Showing 0 ${itemLabel}`
            : `Showing ${startIdx + 1} - ${endIdx} of ${totalItems} ${itemLabel}`}
        </LoadingValue>
      </div>

      <div className="flex items-center gap-1 flex-wrap justify-center">
        <button
          type="button"
          onClick={() => onPageChange(1)}
          disabled={safeCurrentPage <= 1}
          className={navBtnClass}
          title="First Page"
          aria-label="First page"
        >
          <ChevronsLeft size={14} />
        </button>
        <button
          type="button"
          onClick={() => onPageChange(Math.max(1, safeCurrentPage - 1))}
          disabled={safeCurrentPage <= 1}
          className={navBtnClass}
          title="Previous Page"
          aria-label="Previous page"
        >
          <ChevronLeft size={14} />
        </button>

        {visiblePages.map((page, index, arr) => {
          const prev = arr[index - 1];
          const showEllipsis = Boolean(prev && page - prev > 1);
          return (
            <React.Fragment key={page}>
              {showEllipsis && (
                <span className="px-1.5 text-slate-500 dark:text-slate-400 select-none" aria-hidden="true">
                  ...
                </span>
              )}
              <button
                type="button"
                onClick={() => onPageChange(page)}
                aria-current={page === safeCurrentPage ? 'page' : undefined}
                className={`min-w-7 h-7 px-2 rounded-lg text-xs font-bold transition cursor-pointer ${
                  page === safeCurrentPage
                    ? 'bg-blue-600 text-white shadow-sm'
                    : 'text-slate-700 dark:text-gray-200 hover:bg-slate-100 dark:hover:bg-gray-800 border border-slate-200 dark:border-slate-700'
                }`}
              >
                {page}
              </button>
            </React.Fragment>
          );
        })}

        <button
          type="button"
          onClick={() => onPageChange(Math.min(totalPages, safeCurrentPage + 1))}
          disabled={safeCurrentPage >= totalPages}
          className={navBtnClass}
          title="Next Page"
          aria-label="Next page"
        >
          <ChevronRight size={14} />
        </button>
        <button
          type="button"
          onClick={() => onPageChange(totalPages)}
          disabled={safeCurrentPage >= totalPages}
          className={navBtnClass}
          title="Last Page"
          aria-label="Last page"
        >
          <ChevronsRight size={14} />
        </button>
      </div>

      {onPageSizeChange && (
        <div className="flex items-center gap-2 shrink-0 whitespace-nowrap">
          <span className="text-xs font-medium text-slate-500 dark:text-gray-400 whitespace-nowrap">
            Rows per page:
          </span>
          <select
            aria-label="Rows per page"
            value={safePageSize}
            onChange={(e) => {
              onPageSizeChange(Number(e.target.value));
              onPageChange(1);
            }}
            className="w-auto min-w-[60px] rounded-lg border border-slate-200 bg-white py-1 px-2 text-xs font-bold text-slate-700 dark:border-slate-700 dark:bg-gray-900 dark:text-gray-200"
          >
            {pageSizeOptions.map((opt) => (
              <option key={opt} value={opt}>
                {opt}
              </option>
            ))}
          </select>
        </div>
      )}
    </div>
  );
}
