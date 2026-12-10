'use client';

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Search,
  Globe,
  MessageSquare,
  Mail,
  Loader2,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  AlertCircle,
  Users,
  RefreshCw,
  X,
  Settings,
  GripVertical,
  RotateCcw,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  Calendar,
  Download,
} from 'lucide-react';
import ActionCenterSummaryPopupModal from './ActionCenterSummaryPopupModal';
import { UI_STRINGS } from '@/lib/uiStrings';
import { useDebouncedValue } from '@/lib/useDebouncedValue';
import type { RegisteredClient, ActionCenterSummaryPopupColumn, RegistrationColumnConfig, RegistrationColumnKey } from '@/lib/types';
import {
  REGISTRATION_CLIENT_TYPES,
  REGISTRATION_COLUMN_PREF_KEY,
  DEFAULT_REGISTRATION_COLUMNS,
  LOADING_INDICATOR_SIZES,
} from '@/lib/constants';
import { authClient } from '@/lib/authClient';
import { exportReportToCsv } from '@/lib/reportsClient';
import { getUserPreference, saveUserPreference } from '@/lib/userPreferencesClient';
import { LoadingValue } from '@/app/components/LoadingIndicators';

// Shown in a summary card when no registration list has loaded. Never a substitute count.
const EMPTY_VALUE = UI_STRINGS.dataLoad.emptyCell;

export interface RegistrationsDashboardProps {
  onTotalCountChange?: (count: number) => void;
}

export default function RegistrationsDashboard({ onTotalCountChange }: RegistrationsDashboardProps) {
  const strings = UI_STRINGS.actionCenter.registrationsDashboard;

  const [clients, setClients] = useState<RegisteredClient[]>([]);
  const [totalCount, setTotalCount] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  // False until a registration list loads, so the summary cards never show a count that was not fetched.
  const [hasLoadedCounts, setHasLoadedCounts] = useState<boolean>(false);
  // Filters & Search
  const [search, setSearch] = useState<string>('');
  const [sourceType, setSourceType] = useState<string>('all');
  const [clientType, setClientType] = useState<string>('all');
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');

  // Column Reordering & Visibility state
  const [columns, setColumns] = useState<RegistrationColumnConfig[]>(DEFAULT_REGISTRATION_COLUMNS);

  const [showColumnSettings, setShowColumnSettings] = useState<boolean>(false);
  const [draggedColIndex, setDraggedColIndex] = useState<number | null>(null);
  const [sortField, setSortField] = useState<RegistrationColumnKey>('regDate');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');

  // Hydrate registration column preferences from backend user preferences API
  useEffect(() => {
    let cancelled = false;
    void getUserPreference<RegistrationColumnConfig[]>(REGISTRATION_COLUMN_PREF_KEY).then((saved) => {
      if (!cancelled && Array.isArray(saved) && saved.length > 0) {
        setColumns(saved);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSort = (field: RegistrationColumnKey) => {
    if (sortField === field) {
      setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortOrder('asc');
    }
  };

  const sortedClients = useMemo(() => {
    if (!clients.length) return [];
    let list = clients;
    if (startDate || endDate) {
      const startMs = startDate ? new Date(startDate).getTime() : 0;
      const endMs = endDate ? new Date(endDate).getTime() + 86400000 : Infinity;
      list = list.filter((c) => {
        const regMs = c.regDate ? new Date(c.regDate).getTime() : 0;
        return regMs >= startMs && regMs <= endMs;
      });
    }
    return [...list].sort((a, b) => {
      if (sortField === 'regDate') {
        const timeA = new Date(a.regDate || 0).getTime();
        const timeB = new Date(b.regDate || 0).getTime();
        return sortOrder === 'asc' ? timeA - timeB : timeB - timeA;
      }
      const valA = String(a[sortField as keyof RegisteredClient] || '');
      const valB = String(b[sortField as keyof RegisteredClient] || '');
      const cmp = valA.localeCompare(valB);
      return sortOrder === 'asc' ? cmp : -cmp;
    });
  }, [clients, sortField, sortOrder, startDate, endDate]);

  const saveColumns = useCallback((newCols: RegistrationColumnConfig[]) => {
    setColumns(newCols);
    void saveUserPreference(REGISTRATION_COLUMN_PREF_KEY, newCols);
  }, []);

  const handleToggleColumn = (key: RegistrationColumnKey) => {
    const updated = columns.map((col) => {
      if (col.key === key && !col.required) {
        return { ...col, visible: !col.visible };
      }
      return col;
    });
    saveColumns(updated);
  };

  const handleDragStart = (e: React.DragEvent, index: number) => {
    setDraggedColIndex(index);
    e.dataTransfer.effectAllowed = 'move';
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  };

  const handleDrop = (e: React.DragEvent, targetIndex: number) => {
    e.preventDefault();
    if (draggedColIndex === null || draggedColIndex === targetIndex) return;
    const reordered = [...columns];
    const [moved] = reordered.splice(draggedColIndex, 1);
    reordered.splice(targetIndex, 0, moved);
    setDraggedColIndex(null);
    saveColumns(reordered);
  };

  const handleResetColumns = () => {
    saveColumns(DEFAULT_REGISTRATION_COLUMNS);
  };

  const visibleColumns = useMemo(() => columns.filter((c) => c.visible), [columns]);


  // Pagination
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(100);

  // Summary counts for KPI cards
  const [summaryCounts, setSummaryCounts] = useState<{
    total: number;
    webApp: number;
    whatsApp: number;
    email: number;
  }>({ total: 0, webApp: 0, whatsApp: 0, email: 0 });

  // Summary popup modal state
  const [summaryModalState, setSummaryModalState] = useState<{
    isOpen: boolean;
    title: string;
    subtitle?: string;
    totalCount: number;
    records: RegisteredClient[];
  }>({
    isOpen: false,
    title: '',
    subtitle: '',
    totalCount: 0,
    records: [],
  });

  const debouncedSearch = useDebouncedValue(search);

  const fetchRegistrations = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (debouncedSearch.trim()) params.append('search', debouncedSearch.trim());
      if (sourceType !== 'all') params.append('sourceType', sourceType);
      if (clientType !== 'all') params.append('clientType', clientType);
      if (startDate) params.append('startDate', startDate);
      if (endDate) params.append('endDate', endDate);
      params.append('limit', String(pageSize));
      params.append('offset', String((currentPage - 1) * pageSize));

      const token = authClient.getToken();
      const res = await fetch(`/api/internal-tasks/registrations?${params.toString()}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const json = await res.json();
      if (json.success && Array.isArray(json.data)) {
        setClients(json.data);
        setTotalCount(json.total ?? json.data.length);
        if (sourceType === 'all' && !debouncedSearch.trim()) {
          const tally = { total: json.total ?? json.data.length, webApp: 0, whatsApp: 0, email: 0 };
          json.data.forEach((c: RegisteredClient) => {
            const s = String(c.sourceType || '').toLowerCase();
            if (s.includes('web')) tally.webApp++;
            else if (s.includes('whatsapp')) tally.whatsApp++;
            else if (s.includes('email')) tally.email++;
          });
          setSummaryCounts(tally);
        }
        if (onTotalCountChange) onTotalCountChange(json.total ?? json.data.length);
        setHasLoadedCounts(true);
      } else {
        setError(json.error || strings.noClientsFound);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : strings.actionError;
      setError(msg);
    } finally {
      setLoading(false);
    }
  }, [debouncedSearch, sourceType, clientType, startDate, endDate, currentPage, pageSize, onTotalCountChange, strings.noClientsFound, strings.actionError]);

  useEffect(() => {
    fetchRegistrations();
  }, [fetchRegistrations]);

  const formatDate = (isoString?: string): string => {
    if (!isoString) return '-';
    const d = new Date(isoString);
    if (isNaN(d.getTime())) return isoString;
    const day = String(d.getDate()).padStart(2, '0');
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const month = months[d.getMonth()];
    const year = d.getFullYear();
    return `${day}-${month}-${year}`;
  };

  const startDateInputRef = useRef<HTMLInputElement>(null);
  const endDateInputRef = useRef<HTMLInputElement>(null);

  const openStartDatePicker = () => {
    const el = startDateInputRef.current;
    if (!el) return;
    if (typeof el.showPicker === 'function') {
      try {
        el.showPicker();
      } catch {
        el.focus();
      }
    } else {
      el.focus();
    }
  };

  const openEndDatePicker = () => {
    const el = endDateInputRef.current;
    if (!el) return;
    if (typeof el.showPicker === 'function') {
      try {
        el.showPicker();
      } catch {
        el.focus();
      }
    } else {
      el.focus();
    }
  };

  const handleExportCsv = useCallback(() => {
    const rows = sortedClients.map((c) => ({
      'User Name': c.userName || '',
      'Client View': c.clientType || '',
      'Company Name': c.companyName || '',
      'Phone Number': c.phoneNumber || '',
      'User Email': c.userEmail || '',
      'Reg. Date': formatDate(c.regDate),
      'Status': c.status || '',
      'Source Type': c.sourceType || '',
    }));
    exportReportToCsv(rows, `registrations_${new Date().toISOString().split('T')[0]}`);
  }, [sortedClients]);

  // Escape key support for column settings and summary modals
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (showColumnSettings) setShowColumnSettings(false);
        if (summaryModalState.isOpen) setSummaryModalState((prev) => ({ ...prev, isOpen: false }));
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showColumnSettings, summaryModalState.isOpen]);

  const registrationPopupColumns = useMemo<ActionCenterSummaryPopupColumn<RegisteredClient>[]>(() => [
    {
      key: 'userName',
      label: strings.colUserName,
      render: (c) => <span className="font-semibold text-slate-900 dark:text-white">{c.userName}</span>,
    },
    {
      key: 'companyName',
      label: strings.colCompanyName,
      render: (c) => <span>{c.companyName}</span>,
    },
    {
      key: 'phoneNumber',
      label: strings.colPhoneNumber,
      render: (c) => <span className="font-mono text-[11px]">{c.phoneNumber || '–'}</span>,
    },
    {
      key: 'userEmail',
      label: strings.colUserEmail,
      render: (c) => <span className="font-mono text-[11px]">{c.userEmail}</span>,
    },
    {
      key: 'regDate',
      label: strings.colRegDate,
      render: (c) => <span>{formatDate(c.regDate)}</span>,
    },
    {
      key: 'status',
      label: strings.colStatus,
      render: (c) => {
        const isRejected = c.status === 'Rejected';
        return (
          <span
            className={`px-2 py-0.5 rounded text-[11px] font-semibold ${
              isRejected
                ? 'bg-rose-50 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
            }`}
          >
            {isRejected ? strings.statusRejected : strings.statusAutoApproved}
          </span>
        );
      },
    },
    {
      key: 'sourceType',
      label: strings.colSourceType,
      render: (c) => (
        <span className="px-2 py-0.5 rounded text-[11px] font-medium bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300">
          {c.sourceType}
        </span>
      ),
    },
  ], [strings]);

  const handleCardKeyDown = (e: React.KeyboardEvent, type: string) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleSummaryCardClick(type);
    }
  };

  const handleSummaryCardClick = (type: string) => {
    setSourceType(type);
    setCurrentPage(1);

    const titleMap: Record<string, string> = {
      all: strings.kpiTotalClients,
      'Web App': strings.webApp,
      WhatsApp: strings.whatsapp,
      Email: strings.email,
    };

    const matchingClients = clients.filter((c) => {
      if (type === 'all') return true;
      const s = String(c.sourceType || '').toLowerCase();
      const t = type.toLowerCase();
      return s.includes(t) || c.sourceType === type;
    });

    setSummaryModalState({
      isOpen: true,
      title: titleMap[type] || type,
      subtitle: type === 'all' ? strings.title : `${type} ${strings.title}`,
      totalCount: matchingClients.length,
      records: matchingClients,
    });
  };

  const totalPages = useMemo(() => Math.max(1, Math.ceil(totalCount / pageSize)), [totalCount, pageSize]);

  // The summary counts show a spinner until the first list arrives and a dash if that load failed.
  // Later re-queries (filters, paging, refresh) keep the counts already on screen.
  const isCountsFirstLoad = loading && !hasLoadedCounts;
  const renderCount = (count: number) => (
    <LoadingValue loading={isCountsFirstLoad} size={LOADING_INDICATOR_SIZES.compact}>
      {hasLoadedCounts ? count : EMPTY_VALUE}
    </LoadingValue>
  );

  return (
    <div className="w-full bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm p-4 sm:p-6 space-y-4">
      {/* 4 Dynamic Compact Summary Cards (1 Horizontal Row) */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-2.5 w-full">
        {/* Total Registered Clients */}
        <div
          role="group"
          tabIndex={0}
          onClick={() => handleSummaryCardClick('all')}
          onKeyDown={(e) => handleCardKeyDown(e, 'all')}
          className="bg-white dark:bg-slate-900 px-2.5 py-2 rounded-lg border border-slate-200 dark:border-slate-800 shadow-xs hover:border-orange-400 hover:bg-slate-50/60 dark:hover:bg-slate-800/40 transition cursor-pointer flex flex-col justify-between text-left h-full"
        >
          <div className="flex items-center justify-between gap-1 w-full">
            <span className="text-[10px] sm:text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-tight whitespace-nowrap">
              {strings.kpiTotalClients}
            </span>
            <Users className="w-3.5 h-3.5 text-orange-500 shrink-0" />
          </div>
          <div className="mt-1 flex items-baseline justify-between gap-1 w-full">
            <span className="text-base sm:text-lg font-bold text-slate-900 dark:text-white leading-none">
              {renderCount(summaryCounts.total || totalCount)}
            </span>
            <span className="text-[10px] text-slate-400 dark:text-slate-500 whitespace-nowrap">
              Total clients
            </span>
          </div>
        </div>

        {/* Web App */}
        <div
          role="group"
          tabIndex={0}
          onClick={() => handleSummaryCardClick('Web App')}
          onKeyDown={(e) => handleCardKeyDown(e, 'Web App')}
          className="bg-white dark:bg-slate-900 px-2.5 py-2 rounded-lg border border-slate-200 dark:border-slate-800 shadow-xs hover:border-sky-400 hover:bg-slate-50/60 dark:hover:bg-slate-800/40 transition cursor-pointer flex flex-col justify-between text-left h-full"
        >
          <div className="flex items-center justify-between gap-1 w-full">
            <span className="text-[10px] sm:text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-tight whitespace-nowrap">
              {strings.kpiWebApp}
            </span>
            <Globe className="w-3.5 h-3.5 text-sky-500 shrink-0" />
          </div>
          <div className="mt-1 flex items-baseline justify-between gap-1 w-full">
            <span className="text-base sm:text-lg font-bold text-sky-600 dark:text-sky-400 leading-none">
              {renderCount(summaryCounts.webApp)} clients
            </span>
            <span className="text-[10px] text-slate-400 dark:text-slate-500 whitespace-nowrap">
              Web Portal
            </span>
          </div>
        </div>

        {/* WhatsApp */}
        <div
          role="group"
          tabIndex={0}
          onClick={() => handleSummaryCardClick('WhatsApp')}
          onKeyDown={(e) => handleCardKeyDown(e, 'WhatsApp')}
          className="bg-white dark:bg-slate-900 px-2.5 py-2 rounded-lg border border-slate-200 dark:border-slate-800 shadow-xs hover:border-emerald-400 hover:bg-slate-50/60 dark:hover:bg-slate-800/40 transition cursor-pointer flex flex-col justify-between text-left h-full"
        >
          <div className="flex items-center justify-between gap-1 w-full">
            <span className="text-[10px] sm:text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-tight whitespace-nowrap">
              {strings.kpiWhatsApp}
            </span>
            <MessageSquare className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
          </div>
          <div className="mt-1 flex items-baseline justify-between gap-1 w-full">
            <span className="text-base sm:text-lg font-bold text-emerald-600 dark:text-emerald-400 leading-none">
              {renderCount(summaryCounts.whatsApp)} clients
            </span>
            <span className="text-[10px] text-slate-400 dark:text-slate-500 whitespace-nowrap">
              WhatsApp bot
            </span>
          </div>
        </div>

        {/* Email */}
        <div
          role="group"
          tabIndex={0}
          onClick={() => handleSummaryCardClick('Email')}
          onKeyDown={(e) => handleCardKeyDown(e, 'Email')}
          className="bg-white dark:bg-slate-900 px-2.5 py-2 rounded-lg border border-slate-200 dark:border-slate-800 shadow-xs hover:border-indigo-400 hover:bg-slate-50/60 dark:hover:bg-slate-800/40 transition cursor-pointer flex flex-col justify-between text-left h-full"
        >
          <div className="flex items-center justify-between gap-1 w-full">
            <span className="text-[10px] sm:text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-tight whitespace-nowrap">
              {strings.kpiEmail}
            </span>
            <Mail className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
          </div>
          <div className="mt-1 flex items-baseline justify-between gap-1 w-full">
            <span className="text-base sm:text-lg font-bold text-indigo-600 dark:text-indigo-400 leading-none">
              {renderCount(summaryCounts.email)} clients
            </span>
            <span className="text-[10px] text-slate-400 dark:text-slate-500 whitespace-nowrap">
              Email gateway
            </span>
          </div>
        </div>
      </div>

      {/* Registrations Filter Toolbar: Single Horizontal Row */}
      <div className="rounded-xl border border-slate-200 bg-white p-2.5 shadow-2xs dark:border-slate-800 dark:bg-gray-900/80">
        <div className="flex items-center gap-2 w-full">
          {/* 1. Search input (flex-1 min-w-[180px]) */}
          <div className="relative flex-1 min-w-[180px]">
            <Search size={15} aria-hidden="true" className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input
              id="registrations-search"
              type="text"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setCurrentPage(1);
              }}
              placeholder={strings.searchPlaceholder}
              aria-label={strings.searchPlaceholder}
              className={`h-9 w-full rounded-lg border border-slate-200 bg-white pl-9 pr-8 text-xs font-medium text-slate-800 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none dark:border-slate-800 dark:bg-gray-950 dark:text-gray-200 ${search ? 'pr-8' : ''}`}
            />
            {search && (
              <button
                type="button"
                onClick={() => {
                  setSearch('');
                  setCurrentPage(1);
                }}
                aria-label={strings.clearSearch}
                title={strings.clearSearch}
                className="absolute right-2 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-gray-200 cursor-pointer"
              >
                <X size={14} />
              </button>
            )}
          </div>

          {/* 2. All Users dropdown */}
          <select
            id="client-type-select"
            value={clientType}
            onChange={(e) => {
              setClientType(e.target.value);
              setCurrentPage(1);
            }}
            aria-label={strings.clientTypeLabel}
            className="h-9 w-[130px] shrink-0 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-800 focus:border-indigo-500 focus:outline-none dark:border-slate-800 dark:bg-gray-950 dark:text-gray-200 cursor-pointer"
          >
            {REGISTRATION_CLIENT_TYPES.map((ct) => (
              <option key={ct.id} value={ct.id}>
                {ct.label}
              </option>
            ))}
          </select>

          {/* 3. Source dropdown */}
          <select
            id="source-type-select"
            value={sourceType}
            onChange={(e) => {
              setSourceType(e.target.value);
              setCurrentPage(1);
            }}
            aria-label={strings.sourceTypeLabel}
            className="h-9 w-[120px] shrink-0 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-800 focus:border-indigo-500 focus:outline-none dark:border-slate-800 dark:bg-gray-950 dark:text-gray-200 cursor-pointer"
          >
            <option value="all">{strings.sourceDropdownLabel}</option>
            <option value="Web App">{strings.webApp}</option>
            <option value="WhatsApp">{strings.whatsapp}</option>
            <option value="Email">{strings.email}</option>
          </select>

          {/* 4. Start Date */}
          <div
            role="button"
            tabIndex={0}
            onClick={openStartDatePicker}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openStartDatePicker();
              }
            }}
            className="relative flex items-center justify-between h-9 w-[135px] shrink-0 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-700 hover:border-slate-300 dark:border-slate-800 dark:bg-gray-950 dark:text-gray-250 cursor-pointer select-none"
          >
            <span className={startDate ? 'font-semibold text-slate-800 dark:text-gray-200 truncate' : 'text-slate-500 dark:text-gray-400 truncate'}>
              {startDate || strings.startDatePlaceholder}
            </span>
            <Calendar size={14} className="text-slate-400 shrink-0 ml-1.5 pointer-events-none" />
            <input
              ref={startDateInputRef}
              id="registrations-start-date"
              type="date"
              value={startDate}
              onChange={(e) => {
                setStartDate(e.target.value);
                setCurrentPage(1);
              }}
              onClick={(e) => {
                try {
                  e.currentTarget.showPicker?.();
                } catch {
                  e.currentTarget.focus();
                }
              }}
              aria-label={strings.startDatePlaceholder}
              className="absolute inset-0 opacity-0 cursor-pointer w-full h-full"
            />
          </div>

          {/* 5. End Date */}
          <div
            role="button"
            tabIndex={0}
            onClick={openEndDatePicker}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openEndDatePicker();
              }
            }}
            className="relative flex items-center justify-between h-9 w-[135px] shrink-0 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-700 hover:border-slate-300 dark:border-slate-800 dark:bg-gray-950 dark:text-gray-250 cursor-pointer select-none"
          >
            <span className={endDate ? 'font-semibold text-slate-800 dark:text-gray-200 truncate' : 'text-slate-500 dark:text-gray-400 truncate'}>
              {endDate || strings.endDatePlaceholder}
            </span>
            <Calendar size={14} className="text-slate-400 shrink-0 ml-1.5 pointer-events-none" />
            <input
              ref={endDateInputRef}
              id="registrations-end-date"
              type="date"
              value={endDate}
              onChange={(e) => {
                setEndDate(e.target.value);
                setCurrentPage(1);
              }}
              onClick={(e) => {
                try {
                  e.currentTarget.showPicker?.();
                } catch {
                  e.currentTarget.focus();
                }
              }}
              aria-label={strings.endDatePlaceholder}
              className="absolute inset-0 opacity-0 cursor-pointer w-full h-full"
            />
          </div>

          {/* 6. Export button */}
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={loading || sortedClients.length === 0}
            aria-label={strings.exportBtn}
            data-testid="registrations-export-csv"
            className="inline-flex items-center gap-1.5 h-9 shrink-0 whitespace-nowrap rounded-lg bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 px-3.5 text-xs font-bold text-white shadow-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
          >
            <Download size={14} className="shrink-0" />
            <span>{strings.exportBtn}</span>
          </button>

          {/* 7. Refresh icon button */}
          <button
            type="button"
            onClick={() => void fetchRegistrations()}
            disabled={loading}
            title={strings.refreshTooltip}
            aria-label={strings.refreshTooltip}
            data-testid="registrations-refresh-btn"
            className="inline-flex items-center justify-center h-9 w-9 shrink-0 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 hover:text-indigo-600 disabled:cursor-wait disabled:opacity-60 dark:border-slate-800 dark:bg-gray-950 dark:text-gray-250 dark:hover:bg-gray-900 shadow-2xs transition-colors cursor-pointer"
          >
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
          </button>

          {/* 8. Gear icon button */}
          <button
            type="button"
            onClick={() => setShowColumnSettings(true)}
            title={strings.columnSettingsTooltip}
            aria-label={strings.columnSettingsTooltip}
            data-testid="registrations-column-settings-btn"
            className="inline-flex items-center justify-center h-9 w-9 shrink-0 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 hover:text-indigo-600 dark:border-slate-800 dark:bg-gray-950 dark:text-gray-250 dark:hover:bg-gray-900 shadow-2xs transition-colors cursor-pointer"
          >
            <Settings size={15} />
          </button>
        </div>
      </div>

      {/* Column Customization Modal */}
      {showColumnSettings && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={strings.columnSettingsTitle}
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowColumnSettings(false);
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-2xl w-full max-w-md overflow-hidden flex flex-col max-h-[85vh]"
          >
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50/50 dark:bg-slate-800/30">
              <div className="flex items-center gap-2">
                <Settings className="w-4 h-4 text-orange-600 dark:text-orange-400" />
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-white">{strings.columnSettingsTitle}</h3>
                  <p className="text-[11px] text-slate-500">{strings.columnSettingsSubtitle}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowColumnSettings(false)}
                className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                aria-label="Close column settings"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 overflow-y-auto space-y-1 divide-y divide-slate-100 dark:divide-slate-800/60 flex-1">
              {columns.map((col, idx) => (
                <div
                  key={col.key}
                  draggable={true}
                  onDragStart={(e) => handleDragStart(e, idx)}
                  onDragOver={handleDragOver}
                  onDrop={(e) => handleDrop(e, idx)}
                  className="flex items-center justify-between py-2 px-2 hover:bg-slate-50 dark:hover:bg-slate-800/50 rounded-lg transition-colors cursor-move group"
                >
                  <div className="flex items-center gap-2.5">
                    <GripVertical className="w-3.5 h-3.5 text-slate-400 group-hover:text-slate-600 dark:group-hover:text-slate-200 shrink-0" />
                    <input
                      type="checkbox"
                      id={`col-toggle-${col.key}`}
                      checked={col.visible}
                      disabled={col.required}
                      onChange={() => handleToggleColumn(col.key)}
                      className="rounded border-slate-300 text-orange-600 focus:ring-orange-500 cursor-pointer disabled:opacity-50"
                    />
                    <label
                      htmlFor={`col-toggle-${col.key}`}
                      className="text-xs font-medium text-slate-800 dark:text-slate-200 cursor-pointer select-none"
                    >
                      {col.label}
                      {col.required && <span className="ml-1 text-[10px] text-slate-400">({strings.lockedBadge})</span>}
                    </label>
                  </div>
                  <span className="text-[10px] font-mono text-slate-400">#{idx + 1}</span>
                </div>
              ))}
            </div>

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/30 flex items-center justify-between">
              <button
                type="button"
                onClick={handleResetColumns}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>{strings.resetToDefault}</span>
              </button>
              <button
                type="button"
                onClick={() => setShowColumnSettings(false)}
                className="px-4 py-1.5 rounded-lg bg-orange-600 hover:bg-orange-700 text-white text-xs font-semibold shadow-xs transition-all cursor-pointer"
              >
                {strings.doneBtn}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Data Table */}
      <div className="w-full overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
        <table className="w-full text-left text-xs border-collapse">
          <thead>
            <tr className="bg-slate-100/80 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-bold border-b border-slate-200 dark:border-slate-700">
              {visibleColumns.map((col) => {
                const isSortable = col.key !== 'actions';
                const isSorted = sortField === col.key;
                return (
                  <th
                    key={col.key}
                    className={`py-3 px-3.5 whitespace-nowrap ${col.key === 'actions' ? 'text-center' : ''}`}
                  >
                    {isSortable ? (
                      <button
                        type="button"
                        onClick={() => handleSort(col.key)}
                        className="inline-flex items-center gap-1 font-bold hover:text-orange-600 dark:hover:text-orange-400 transition-colors cursor-pointer"
                        data-testid={`sort-col-${col.key}`}
                      >
                        <span>{col.label}</span>
                        {isSorted ? (
                          sortOrder === 'asc' ? (
                            <ArrowUp className="w-3.5 h-3.5 text-orange-600 dark:text-orange-400" />
                          ) : (
                            <ArrowDown className="w-3.5 h-3.5 text-orange-600 dark:text-orange-400" />
                          )
                        ) : (
                          <ArrowUpDown className="w-3.5 h-3.5 opacity-40" />
                        )}
                      </button>
                    ) : (
                      <span>{col.label}</span>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800 font-medium">
            {loading ? (
              <tr>
                <td colSpan={visibleColumns.length} className="py-16 text-center text-slate-400">
                  <div className="flex flex-col items-center justify-center gap-2">
                    <Loader2 className="w-6 h-6 animate-spin text-orange-500" />
                    <span>{strings.loadingClients}</span>
                  </div>
                </td>
              </tr>
            ) : error ? (
              <tr>
                <td colSpan={visibleColumns.length} className="py-12 text-center text-rose-500 font-semibold">
                  <div className="flex flex-col items-center justify-center gap-2">
                    <AlertCircle className="w-6 h-6" />
                    <span>{error}</span>
                  </div>
                </td>
              </tr>
            ) : clients.length === 0 ? (
              <tr>
                <td colSpan={visibleColumns.length} className="py-12 text-center text-slate-400 font-semibold">
                  {strings.noClientsFound}
                </td>
              </tr>
            ) : (
              sortedClients.map((client, index) => {
                // Alternating peach and soft blue stripes matching reference image
                const isEven = index % 2 === 0;
                const rowBg = isEven
                  ? 'bg-[#fff5ee] dark:bg-slate-800/40' // Soft seashell/apricot tint
                  : 'bg-[#f0f7ff] dark:bg-slate-800/70'; // Soft sky blue tint

                const isRejected = client.status === 'Rejected';

                return (
                  <tr
                    key={client.id}
                    className={`${rowBg} hover:opacity-90 transition-opacity text-slate-800 dark:text-slate-200`}
                  >
                    {visibleColumns.map((col) => {
                      if (col.key === 'userName') {
                        return (
                          <td key={col.key} className="py-2.5 px-3.5 font-semibold text-slate-900 dark:text-white max-w-[150px] truncate" title={client.userName}>
                            {client.userName}
                          </td>
                        );
                      }
                      if (col.key === 'clientType') {
                        const isSeller = client.clientType === 'Seller';
                        return (
                          <td key={col.key} className="py-2.5 px-3.5 whitespace-nowrap">
                            {isSeller ? (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-purple-50 dark:bg-purple-950/40 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-800">
                                {strings.sellers}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800">
                                {strings.buyers}
                              </span>
                            )}
                          </td>
                        );
                      }
                      if (col.key === 'companyName') {
                        return (
                          <td key={col.key} className="py-2.5 px-3.5 font-semibold text-slate-700 dark:text-slate-300 max-w-[180px] truncate" title={client.companyName}>
                            {client.companyName}
                          </td>
                        );
                      }
                      if (col.key === 'phoneNumber') {
                        return (
                          <td key={col.key} className="py-2.5 px-3.5 font-mono text-slate-600 dark:text-slate-400 whitespace-nowrap">
                            {client.phoneNumber}
                          </td>
                        );
                      }
                      if (col.key === 'userEmail') {
                        return (
                          <td key={col.key} className="py-2.5 px-3.5 text-slate-600 dark:text-slate-400 max-w-[180px] truncate" title={client.userEmail}>
                            {client.userEmail}
                          </td>
                        );
                      }
                      if (col.key === 'regDate') {
                        return (
                          <td key={col.key} className="py-2.5 px-3.5 whitespace-nowrap text-slate-600 dark:text-slate-400">
                            {formatDate(client.regDate)}
                          </td>
                        );
                      }
                      if (col.key === 'status') {
                        return (
                          <td key={col.key} className="py-2.5 px-3.5 whitespace-nowrap">
                            <span
                              className={`font-semibold ${
                                isRejected
                                  ? 'text-rose-600 dark:text-rose-400'
                                  : 'text-emerald-600 dark:text-emerald-400'
                              }`}
                            >
                              {isRejected ? strings.statusRejected : strings.statusAutoApproved}
                            </span>
                          </td>
                        );
                      }
                      if (col.key === 'sourceType') {
                        return (
                          <td key={col.key} className="py-2.5 px-3.5 whitespace-nowrap">
                            <div className="flex items-center gap-1.5 font-medium">
                              {client.sourceType === 'WhatsApp' ? (
                                <MessageSquare className="w-4 h-4 text-emerald-500 shrink-0" />
                              ) : client.sourceType === 'Email' ? (
                                <Mail className="w-4 h-4 text-sky-500 shrink-0" />
                              ) : (
                                <Globe className="w-4 h-4 text-sky-600 shrink-0" />
                              )}
                              <span className="text-slate-700 dark:text-slate-300">{client.sourceType}</span>
                            </div>
                          </td>
                        );
                      }
                      if (col.key === 'actions') {
                        return (
                          <td key={col.key} className="py-2.5 px-3.5 text-center whitespace-nowrap">
                            {isRejected ? (
                              <span className="text-[11px] font-semibold text-rose-700 dark:text-rose-400 px-2.5 py-0.5 rounded-full bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800">
                                {strings.statusRejected}
                              </span>
                            ) : (
                              <span className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 px-2.5 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800">
                                {strings.statusAutoApproved}
                              </span>
                            )}
                          </td>
                        );
                      }
                      return null;
                    })}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-center gap-3 pt-2 text-xs">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setCurrentPage(1)}
            disabled={currentPage <= 1 || loading}
            aria-label="First page"
            className="p-1.5 rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
          >
            <ChevronsLeft className="w-3.5 h-3.5 text-slate-500" />
          </button>
          <button
            type="button"
            onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
            disabled={currentPage <= 1 || loading}
            aria-label="Previous page"
            className="p-1.5 rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
          >
            <ChevronLeft className="w-3.5 h-3.5 text-slate-500" />
          </button>

          <span className="px-3 py-1 font-semibold text-slate-700 dark:text-slate-300">
            {currentPage}
          </span>

          <button
            type="button"
            onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
            disabled={currentPage >= totalPages || loading}
            aria-label="Next page"
            className="p-1.5 rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
          >
            <ChevronRight className="w-3.5 h-3.5 text-slate-500" />
          </button>
          <button
            type="button"
            onClick={() => setCurrentPage(totalPages)}
            disabled={currentPage >= totalPages || loading}
            aria-label="Last page"
            className="p-1.5 rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
          >
            <ChevronsRight className="w-3.5 h-3.5 text-slate-500" />
          </button>
        </div>

        {/* Page Size Dropdown */}
        <div className="flex items-center gap-1.5 ml-2">
          <select
            value={pageSize}
            onChange={(e) => {
              setPageSize(Number(e.target.value));
              setCurrentPage(1);
            }}
            aria-label="Select page size"
            className="h-7 px-2 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-semibold cursor-pointer text-xs"
          >
            <option value={10}>10</option>
            <option value={25}>25</option>
            <option value={50}>50</option>
            <option value={100}>100</option>
          </select>
        </div>
      </div>
    
      {/* Dynamic Summary Card Records Popup Modal */}
      <ActionCenterSummaryPopupModal
        isOpen={summaryModalState.isOpen}
        onClose={() => setSummaryModalState((prev) => ({ ...prev, isOpen: false }))}
        title={summaryModalState.title}
        subtitle={summaryModalState.subtitle}
        totalCount={summaryModalState.totalCount}
        columns={registrationPopupColumns}
        records={summaryModalState.records}
      />
</div>
  );
}

