'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ArrowLeftRight,
  Database,
  Filter,
  Lock,
  Plus,
  RotateCcw,
  Search,
  Settings,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { useApp } from '@/lib/store';
import {
  createAdminAccount,
  convertAdminAccountRole,
  deleteAdminAccount,
} from '@/lib/adminAccountsClient';
import {
  ADMIN_ACCOUNT_CREATE_SCHEMA,
  validateFormData,
} from '@/lib/validationSchemas';
import {
  ADMIN_INFRA_COLUMNS_STORAGE_KEY,
  DB_STATUS_ENDPOINT,
  DB_STATUS_POLL_INTERVAL_MS,
} from '@/lib/constants';
import type {
  AdminAccountCreatePayload,
  AdminAccountRecord,
  AdminAccountRole,
  AdminAccountRoleFilter,
  AdminAccountSortField,
  BuyerAccount,
  DBHealthStatus,
  DBStatusResponse,
  VendorEntry,
} from '@/lib/types';
import { formatString, UI_STRINGS } from '@/lib/uiStrings';
import { logger } from '@/lib/logger';
import ColumnSettingsPopup, { type ColumnDef } from '@/app/category-manager/components/ColumnSettingsPopup';
import ExcelCellPopover from '@/app/components/ExcelCellPopover';
import type { AzureServiceHealth, DBHealthStatus, DBStatusResponse } from '@/lib/types';
import { DB_STATUS_ENDPOINT, DB_STATUS_POLL_INTERVAL_MS, LOADING_INDICATOR_SIZES } from '@/lib/constants';
import { formatString, UI_STRINGS } from '@/lib/uiStrings';
import { logger } from '@/lib/logger';
import { startVisibleInterval } from '@/lib/visibleInterval';
import { LoadingState, LoadingValue } from '@/app/components/LoadingIndicators';
import { AlertCircle, Cloud, Database, Lock, RefreshCw, Server, ShieldCheck, Sparkles } from 'lucide-react';

type DatabaseState = 'checking' | 'connected' | 'connectionError' | 'notConfigured' | 'unavailable';
type ColumnKey = AdminAccountSortField | 'actions';

const STRINGS = UI_STRINGS.infraControl;

const DEFAULT_INFRA_COLUMNS: ColumnDef[] = [
  { key: 'companyName', label: STRINGS.columns.companyName, visible: true },
  { key: 'email', label: STRINGS.columns.email, visible: true, required: true },
  { key: 'phone', label: STRINGS.columns.phone, visible: true },
  { key: 'address', label: STRINGS.columns.address, visible: true },
  { key: 'registerDate', label: STRINGS.columns.registerDate, visible: true },
  { key: 'role', label: STRINGS.columns.role, visible: true },
  { key: 'status', label: STRINGS.columns.status, visible: true },
  { key: 'actions', label: STRINGS.columns.actions, visible: true, required: true },
];

const INITIAL_CREATE_FORM: AdminAccountCreatePayload = {
  role: 'buyer',
  email: '',
  phone: '',
  companyName: '',
  name: '',
  address: '',
  password: '',
};

const PILL_NEUTRAL = 'bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-300 border-slate-200 dark:border-gray-700';
const PILL_OK = 'bg-emerald-50 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-500/30';
const PILL_WARN = 'bg-amber-50 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-500/30';
const PILL_ERROR = 'bg-rose-50 dark:bg-rose-500/20 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-500/30';

const DATABASE_STATE_STYLE: Record<DatabaseState, string> = {
  checking: PILL_NEUTRAL,
  connected: PILL_OK,
  connectionError: PILL_ERROR,
  notConfigured: PILL_WARN,
  unavailable: PILL_ERROR,
};

function getDatabaseState(health: DBHealthStatus | null, statusFailed: boolean): DatabaseState {
  if (statusFailed) return 'unavailable';
  if (!health) return 'checking';
  if (health.isConnected) return 'connected';
  return health.isConfigured ? 'connectionError' : 'notConfigured';
}

function getDatabaseStateLabel(state: DatabaseState, latencyMs: number | undefined): string {
  switch (state) {
    case 'connected':
      return latencyMs === undefined
        ? STRINGS.databaseConnectedNoLatency
        : formatString(STRINGS.databaseConnected, { latencyMs });
    case 'connectionError':
      return STRINGS.databaseConnectionError;
    case 'notConfigured':
      return STRINGS.databaseNotConfigured;
    case 'unavailable':
      return STRINGS.databaseStatusUnavailable;
    default:
      return STRINGS.databaseChecking;
  }
}

function loadSavedColumns(): ColumnDef[] {
  if (typeof window === 'undefined') return DEFAULT_INFRA_COLUMNS;
  try {
    const raw = window.localStorage.getItem(ADMIN_INFRA_COLUMNS_STORAGE_KEY);
    if (!raw) return DEFAULT_INFRA_COLUMNS;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return DEFAULT_INFRA_COLUMNS;

    const defaultsByKey = new Map(DEFAULT_INFRA_COLUMNS.map((c) => [c.key, c]));
    const normalized: ColumnDef[] = [];
    const seen = new Set<string>();

    for (const item of parsed) {
      if (!item || typeof item.key !== 'string') continue;
      const base = defaultsByKey.get(item.key);
      if (!base || seen.has(item.key)) continue;
      seen.add(item.key);
      normalized.push({
        key: base.key,
        label: base.label,
        visible: base.required ? true : Boolean(item.visible),
        required: base.required,
      });
    }
    for (const base of DEFAULT_INFRA_COLUMNS) {
      if (!seen.has(base.key)) {
        normalized.push({ ...base });
      }
    }
    return normalized;
  } catch {
    return DEFAULT_INFRA_COLUMNS;
  }
}

function formatRegisterDate(value: string): string {
  if (!value) return '—';
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return value;
  return new Date(parsed).toISOString().slice(0, 10);
}

function formatDatabaseEngineLabel(health: DBHealthStatus | null): string {
  if (!health) return STRINGS.databaseChecking;
  const label = health.providerLabel || health.provider || STRINGS.notAvailable;
  const binding = health.database || (health.provider && health.provider !== label ? health.provider : '');
  return binding && binding !== label ? `${label} — ${binding}` : label;
}

const ROLE_BADGE_META: Record<AdminAccountRecord['role'], { cls: string; label: string; switchLabel: string }> = {
  buyer: {
    cls: 'bg-sky-50 dark:bg-sky-500/20 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-500/30',
    label: STRINGS.roleBuyerBadge,
    switchLabel: STRINGS.switchToVendorButton,
  },
  vendor: {
    cls: 'bg-emerald-50 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-500/30',
    label: STRINGS.roleVendorBadge,
    switchLabel: STRINGS.switchToBuyerButton,
  },
};

function optionalTrimmed(value?: string): string | undefined {
  const clean = value?.trim();
  return clean ? clean : undefined;
}

function FieldError({ message }: { message?: string }) {
  return message ? <p className="text-rose-600 mt-1">{message}</p> : null;
}

function isSortField(key: ColumnKey): key is AdminAccountSortField {
  return key !== 'actions';
}

export default function InfraControl({ onNavigateToAuditLog }: { onNavigateToAuditLog?: () => void }) {
  const {
    currentUserSession,
    adminAccounts,
    adminAccountsCounts,
    adminAccountsTotalMatching,
    adminAccountsHasMore,
    isLoadingAdminAccounts,
    adminAccountsError,
    refreshAdminAccounts,
    loadMoreAdminAccounts,
    applyAdminAccountMutation,
    rfqs,
    showToast,
  } = useApp();

  // Telemetry state
  const [dbStatus, setDbStatus] = useState<DBHealthStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
export default function InfraControl({ onNavigateToAuditLog }: InfraControlProps) {
  const { azureHealth, systemConfig, isLoadingDB, showToast } = useApp();
  const strings = UI_STRINGS.infraControl;

  // Filter & sort state
  const [roleFilter, setRoleFilter] = useState<AdminAccountRoleFilter>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortField, setSortField] = useState<AdminAccountSortField>('registerDate');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');
  const [showColumnFilters, setShowColumnFilters] = useState<boolean>(false);
  const [columnFilters, setColumnFilters] = useState<Partial<Record<AdminAccountSortField, string>>>({});

  // Column customization (visibility + drag reorder persisted in localStorage)
  const [columns, setColumns] = useState<ColumnDef[]>(loadSavedColumns);
  const [showColumnSettings, setShowColumnSettings] = useState<boolean>(false);

  // Modal & row action state
  const [isCreateModalOpen, setIsCreateModalOpen] = useState<boolean>(false);
  const [createForm, setCreateForm] = useState<AdminAccountCreatePayload>(INITIAL_CREATE_FORM);
  const [createFormErrors, setCreateFormErrors] = useState<Record<string, string>>({});
  const [createSubmitError, setCreateSubmitError] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState<boolean>(false);

  const [convertingAccountId, setConvertingAccountId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AdminAccountRecord | null>(null);
  const [isDeleting, setIsDeleting] = useState<boolean>(false);

  const isFirstFilterRunRef = useRef(true);

  const loadDatabaseStatus = useCallback(async (userInitiated = false): Promise<boolean> => {
    try {
      const res = await fetch(DB_STATUS_ENDPOINT, { cache: 'no-store' });
      const data = (await res.json()) as DBStatusResponse & { error?: string };
      if (data.success) {
        setDbStatus(data);
        setStatusError(null);
        if (userInitiated && !data.isConnected) {
          showToast(
            STRINGS.notConnectedToastTitle,
            data.errorMessage || data.providerLabel || STRINGS.databaseConnectionError,
            'warning'
          );
        }
        return Boolean(data.isConnected);
      }
      const errMsg = data.error || data.errorMessage || STRINGS.databaseStatusFailed;
      setStatusError(errMsg);
      if (userInitiated) {
        showToast(STRINGS.statusFailedToastTitle, errMsg, 'warning');
      }
      return false;
    } catch (error) {
      logger.error('Failed to probe database status', { error }, 'ADMIN_INFRA_CONTROL');
      setStatusError(STRINGS.databaseStatusFailed);
      if (userInitiated) {
        showToast(STRINGS.statusFailedToastTitle, STRINGS.databaseStatusFailed, 'warning');
      }
      return false;
    }
  }, [showToast]);

  const loadSnapshot = useCallback(async (userInitiated = false) => {
    setIsRefreshing(true);
    try {
      const [connected] = await Promise.all([
        loadDatabaseStatus(userInitiated),
        refreshAdminAccounts({
          role: roleFilter,
          search: searchQuery,
          sortBy: sortField,
          sortOrder,
        }),
      ]);
      if (userInitiated && connected) {
        showToast(STRINGS.refreshedToastTitle, STRINGS.refreshedToastMessage, 'success');
      }
    } finally {
      setIsRefreshing(false);
    }
  }, [loadDatabaseStatus, refreshAdminAccounts, roleFilter, searchQuery, sortField, sortOrder, showToast]);

  useEffect(() => {
    void loadDatabaseStatus(false);
    void refreshAdminAccounts({
      role: 'all',
      search: '',
      sortBy: 'registerDate',
      sortOrder: 'desc',
    });
    const timer = setInterval(() => {
      void loadDatabaseStatus(false);
    }, DB_STATUS_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Re-query server when working with large paginated datasets on filter/sort changes
  useEffect(() => {
    if (isFirstFilterRunRef.current) {
      isFirstFilterRunRef.current = false;
    void fetchDbHealth();
    // Paused in a hidden tab; showing the tab again re-reads the status once and resumes.
    return startVisibleInterval(() => void fetchDbHealth(), DB_STATUS_POLL_INTERVAL_MS);
  }, [fetchDbHealth]);

  const handleTestConnection = async () => {
    setTestingConnection(true);
    const health = await fetchDbHealth();
    setTestingConnection(false);

    if (!health) {
      showToast(strings.statusFailedToastTitle, strings.databaseStatusFailed, 'warning');
      return;
    }
    if (!adminAccountsHasMore && (!adminAccountsCounts || adminAccountsCounts.allAccountsCount === adminAccounts.length)) {
      return;
    }
    const timer = setTimeout(() => {
      void refreshAdminAccounts({
        role: roleFilter,
        search: searchQuery,
        sortBy: sortField,
        sortOrder,
      });
    }, 200);
    return () => clearTimeout(timer);
  }, [roleFilter, searchQuery, sortField, sortOrder, adminAccountsHasMore, adminAccountsCounts, adminAccounts.length, refreshAdminAccounts]);

  const handleSortClick = useCallback((field: AdminAccountSortField) => {
    setSortField((prev) => {
      if (prev === field) {
        setSortOrder((o) => (o === 'asc' ? 'desc' : 'asc'));
        return prev;
      }
      setSortOrder('asc');
      return field;
    });
  }, []);

  const handleColumnFilterChange = useCallback((field: AdminAccountSortField, value: string) => {
    setColumnFilters((prev) => ({ ...prev, [field]: value }));
  }, []);

  const handleClearFilters = useCallback(() => {
    setSearchQuery('');
    setRoleFilter('all');
    setColumnFilters({});
  }, []);

  const handleSaveColumnSettings = useCallback((nextCols: ColumnDef[]) => {
    setColumns(nextCols);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(ADMIN_INFRA_COLUMNS_STORAGE_KEY, JSON.stringify(nextCols));
      } catch {
        // Ignore storage quota / private-browsing failures
      }
    }
  }, []);

  const handleResetColumnSettings = useCallback(() => {
    setColumns(DEFAULT_INFRA_COLUMNS);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.removeItem(ADMIN_INFRA_COLUMNS_STORAGE_KEY);
      } catch {
        // Ignore storage failures
      }
    }
  }, []);

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateSubmitError(null);
    const validation = validateFormData(ADMIN_ACCOUNT_CREATE_SCHEMA, createForm as unknown as Record<string, unknown>);
    if (!validation.isValid) {
      setCreateFormErrors(validation.fieldErrors);
      return;
    }
    setCreateFormErrors({});
    setIsCreating(true);
    try {
      const res = await createAdminAccount({
        role: createForm.role,
        email: createForm.email.trim(),
        phone: createForm.phone.trim(),
        companyName: optionalTrimmed(createForm.companyName),
        name: optionalTrimmed(createForm.name),
        address: optionalTrimmed(createForm.address),
        password: optionalTrimmed(createForm.password),
      });
      if (!res.success || !res.account) {
        if (res.details) setCreateFormErrors(res.details);
        setCreateSubmitError(res.error || STRINGS.actionFailedToastTitle);
        showToast(STRINGS.actionFailedToastTitle, res.error || STRINGS.actionFailedToastTitle, 'warning');
        return;
      }
      applyAdminAccountMutation('create', {
        ...res,
        buyerProfile: res.buyerProfile as BuyerAccount | undefined,
        vendorProfile: res.vendorProfile as VendorEntry | undefined,
      });
      showToast(
        STRINGS.createdToastTitle,
        formatString(STRINGS.createdToastMessage, {
          role: res.account.role === 'buyer' ? STRINGS.roleBuyerBadge : STRINGS.roleVendorBadge,
          email: res.account.email,
        }),
        'success'
      );
      setCreateForm(INITIAL_CREATE_FORM);
      setIsCreateModalOpen(false);
    } finally {
      setIsCreating(false);
    }
  };

  const handleConvertRole = async (account: AdminAccountRecord) => {
    const targetRole: AdminAccountRole = account.role === 'buyer' ? 'vendor' : 'buyer';
    setConvertingAccountId(account.id);
    try {
      const res = await convertAdminAccountRole(account.id, targetRole);
      if (!res.success || !res.account) {
        showToast(STRINGS.actionFailedToastTitle, res.error || STRINGS.actionFailedToastTitle, 'warning');
        return;
      }
      applyAdminAccountMutation('convert', {
        ...res,
        buyerProfile: res.buyerProfile as BuyerAccount | undefined,
        vendorProfile: res.vendorProfile as VendorEntry | undefined,
      });
      showToast(
        STRINGS.convertedToastTitle,
        formatString(STRINGS.convertedToastMessage, {
          email: res.account.email,
          role: res.account.role === 'buyer' ? STRINGS.roleBuyerBadge : STRINGS.roleVendorBadge,
        }),
        'success'
      );
    } finally {
      setConvertingAccountId(null);
    }
  };
  const databaseState = getDatabaseState(dbHealth, dbStatusError !== null);
  // The health rows and the configuration arrive with the reference data load. Until its first response,
  // an empty list or a missing configuration is not yet "not received", so they show a spinner instead.
  const isHealthLoading = Boolean(isLoadingDB) && azureHealth.length === 0;
  const isConfigLoading = Boolean(isLoadingDB) && !systemConfig;
  // The first status read is in flight. Values from it show a spinner, not "not available".
  const isDbStatusChecking = databaseState === 'checking';
  const aiModelText = systemConfig?.aiModel || strings.notAvailable;
  const aiTemperatureText = typeof systemConfig?.aiTemperature === 'number'
    ? String(systemConfig.aiTemperature)
    : strings.notAvailable;
  const loadedMetrics = [
    { label: strings.loadedBuyerAccounts, value: dbHealth?.loadedRecords?.buyerAccounts },
    { label: strings.loadedVendors, value: dbHealth?.loadedRecords?.vendors },
    { label: strings.loadedRfqs, value: dbHealth?.loadedRecords?.rfqs },
  ];

  const handleRequestDelete = (account: AdminAccountRecord) => {
    const isSelfAdmin =
      (currentUserSession?.id && account.id === currentUserSession.id) ||
      (currentUserSession?.email && account.email.toLowerCase() === currentUserSession.email.toLowerCase());
    if (isSelfAdmin) {
      showToast(STRINGS.actionFailedToastTitle, STRINGS.selfDeleteBlocked, 'warning');
      return;
    }
    setDeleteTarget(account);
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setIsDeleting(true);
    try {
      const res = await deleteAdminAccount(deleteTarget.id);
      if (!res.success) {
        showToast(STRINGS.actionFailedToastTitle, res.error || STRINGS.actionFailedToastTitle, 'warning');
        return;
      }
      applyAdminAccountMutation('delete', {
        ...res,
        removedId: res.removedId || deleteTarget.id,
      });
      showToast(
        STRINGS.deletedToastTitle,
        formatString(STRINGS.deletedToastMessage, { email: deleteTarget.email }),
        'success'
      );
      setDeleteTarget(null);
    } finally {
      setIsDeleting(false);
    }
  };

  const liveCounts = useMemo(() => {
    if (adminAccountsCounts) {
      return adminAccountsCounts;
    }
    const buyersCount = adminAccounts.filter((a) => a.role === 'buyer').length;
    const vendorsCount = adminAccounts.filter((a) => a.role === 'vendor').length;
    return {
      allAccountsCount: buyersCount + vendorsCount,
      buyersCount,
      vendorsCount,
      rfqsCount: rfqs.length,
    };
  }, [adminAccountsCounts, adminAccounts, rfqs.length]);

  const activeColumnFilterCount = useMemo(
    () => Object.values(columnFilters).filter((v) => String(v || '').trim().length > 0).length,
    [columnFilters]
  );

  const visibleColumns = useMemo(() => columns.filter((col) => col.visible), [columns]);

  const filteredAndSortedAccounts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = adminAccounts.filter((acc) => {
      if (roleFilter !== 'all' && acc.role !== roleFilter) return false;
      if (q) {
        const haystack = [acc.companyName, acc.name, acc.email, acc.phone, acc.address]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      for (const [key, filterVal] of Object.entries(columnFilters)) {
        const cleanVal = String(filterVal || '').trim().toLowerCase();
        if (!cleanVal) continue;
        if (key === 'role') {
          if (acc.role.toLowerCase() !== cleanVal) return false;
        } else if (key === 'status') {
          if (acc.status.toLowerCase() !== cleanVal) return false;
        } else {
          const cellVal = String(acc[key as keyof AdminAccountRecord] || '').toLowerCase();
          if (!cellVal.includes(cleanVal)) return false;
        }
      }
      return true;
    });

    const sorted = [...filtered];
    sorted.sort((a, b) => {
      let cmp = 0;
      if (sortField === 'registerDate') {
        cmp = (Date.parse(a.registerDate) || 0) - (Date.parse(b.registerDate) || 0);
      } else {
        const aVal = String(a[sortField] || '').toLowerCase();
        const bVal = String(b[sortField] || '').toLowerCase();
        cmp = aVal.localeCompare(bVal);
      }
      if (cmp === 0) {
        cmp = a.email.localeCompare(b.email);
      }
      return sortOrder === 'asc' ? cmp : -cmp;
    });
    return sorted;
  }, [adminAccounts, roleFilter, searchQuery, columnFilters, sortField, sortOrder]);

  const dbState = getDatabaseState(dbStatus, Boolean(statusError));
  const dbStateLabel = getDatabaseStateLabel(dbState, dbStatus?.latencyMs);

  const renderSortIcon = (field: AdminAccountSortField) => {
    if (sortField !== field) {
      return <ArrowUpDown size={12} className="inline ml-1 text-slate-400 shrink-0" />;
    }
    return sortOrder === 'asc'
      ? <ArrowUp size={12} className="inline ml-1 text-purple-600 dark:text-purple-400 shrink-0" />
      : <ArrowDown size={12} className="inline ml-1 text-purple-600 dark:text-purple-400 shrink-0" />;
  };

  const renderCellContent = (account: AdminAccountRecord, key: ColumnKey, rowIndex: number) => {
    const position = rowIndex === 0 ? 'below' : 'above';
    switch (key) {
      case 'companyName':
        return (
          <ExcelCellPopover
            text={account.companyName || account.name || '—'}
            secondaryText={account.name && account.name !== account.companyName ? account.name : undefined}
            position={position}
            className="font-semibold text-slate-900 dark:text-white"
          />
        );
      case 'email':
        return (
          <ExcelCellPopover
            text={account.email}
            position={position}
            className="text-slate-700 dark:text-slate-200 font-mono text-[11px]"
          />
        );
      case 'phone':
        return (
          <ExcelCellPopover
            text={account.phone || '—'}
            position={position}
            className="text-slate-700 dark:text-slate-300 font-mono text-[11px]"
          />
        );
      case 'address':
        return (
          <ExcelCellPopover
            text={account.address || '—'}
            position={position}
            className="text-slate-600 dark:text-slate-300"
          />
        );
      case 'registerDate':
        return (
          <span className="block whitespace-nowrap overflow-hidden text-ellipsis text-slate-600 dark:text-slate-300 tabular-nums">
            {formatRegisterDate(account.registerDate)}
          </span>
        );
      case 'role': {
        const roleMeta = ROLE_BADGE_META[account.role];
        return (
          <span
            className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold border whitespace-nowrap ${roleMeta.cls}`}
          >
            {roleMeta.label}
          </span>
        );
      }
      case 'status':
        return (
          <span
            className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold border whitespace-nowrap ${
              account.status === 'Active' ? PILL_OK : PILL_NEUTRAL
            }`}
          >
            {account.status === 'Active' ? STRINGS.statusActiveBadge : STRINGS.statusInactiveBadge}
          </span>
        );
      case 'actions': {
        const isSelf =
          (currentUserSession?.id && account.id === currentUserSession.id) ||
          (currentUserSession?.email && account.email.toLowerCase() === currentUserSession.email.toLowerCase());
        const isBusy = convertingAccountId === account.id;
        return (
          <div className="inline-flex items-center justify-end gap-1.5 whitespace-nowrap">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleConvertRole(account)}
              className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-purple-50 dark:hover:bg-purple-950/40 hover:border-purple-300 text-[11px] font-semibold text-slate-700 dark:text-slate-200 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
              data-testid={`switch-role-btn-${account.id}`}
            >
              <ArrowLeftRight size={12} className="text-purple-600 dark:text-purple-400 shrink-0" />
              <span>
                {isBusy ? STRINGS.switchingRoleLabel : ROLE_BADGE_META[account.role].switchLabel}
              </span>
            </button>
            <button
              type="button"
              onClick={() => handleRequestDelete(account)}
              aria-label={formatString(STRINGS.deleteAccountAria, { email: account.email })}
              title={isSelf ? STRINGS.selfDeleteBlocked : STRINGS.deleteAccountTitle}
              className={`inline-flex items-center justify-center h-7 w-7 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 transition-colors cursor-pointer ${
                isSelf
                  ? 'opacity-40 text-slate-400'
                  : 'text-slate-500 hover:text-rose-600 hover:border-rose-300 dark:hover:text-rose-400'
              }`}
              data-testid={`delete-account-btn-${account.id}`}
            >
              <Trash2 size={13} />
            </button>
          </div>
        );
      }
    }
  };

  return (
    <div className="flex flex-col gap-2 min-h-[calc(100vh-5rem)] animate-fade-in">
      {/* Compact Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-extrabold text-slate-900 dark:text-white tracking-tight">
          {STRINGS.title}
        </h1>
        <div className="flex items-center gap-2 shrink-0">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-mono px-2.5 py-1 rounded-lg border border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 font-bold">
            <Lock size={11} /> {STRINGS.securityBadge}
          </span>
          {onNavigateToAuditLog ? (
            <button
              type="button"
              onClick={onNavigateToAuditLog}
              className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors shadow-xs cursor-pointer"
            >
              <ShieldCheck size={13} className="text-purple-600 dark:text-purple-400" />
              <span>{STRINGS.auditTrailButton}</span>
            </button>
          ) : (
            <a
              href="/admin/audit-log"
              className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors shadow-xs"
            >
              <ShieldCheck size={13} className="text-purple-600 dark:text-purple-400" />
              <span>{STRINGS.auditTrailButton}</span>
            </a>
          )}
        </div>
      </div>

      {/* Unified Single-Section Workspace Card */}
      <section className="flex-1 flex flex-col bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden min-w-0">
        {/* Top Telemetry Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-200">
              <Database size={13} className="text-purple-600 dark:text-purple-400" />
              <span>{STRINGS.databaseTitle}</span>
              <span className="font-bold text-slate-900 dark:text-white" data-testid="db-engine-value">
                {formatDatabaseEngineLabel(dbStatus)}
              </span>
            </span>
            <span
              className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold border ${DATABASE_STATE_STYLE[dbState]}`}
              data-testid="db-status-pill"
            >
              {dbStateLabel}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs font-semibold text-slate-600 dark:text-slate-300">
            <span className="tabular-nums" data-testid="telemetry-buyers-count">
              {STRINGS.countersBuyers}{' '}
              <strong className="text-slate-900 dark:text-white">{liveCounts.buyersCount}</strong>
            </span>
            <span className="tabular-nums" data-testid="telemetry-vendors-count">
              {STRINGS.countersVendors}{' '}
              <strong className="text-slate-900 dark:text-white">{liveCounts.vendorsCount}</strong>
            </span>
            <span className="tabular-nums" data-testid="telemetry-rfqs-count">
              {STRINGS.countersRfqs}{' '}
              <strong className="text-slate-900 dark:text-white">{liveCounts.rfqsCount}</strong>
            </span>
          <div className="space-y-3">
            {isHealthLoading ? (
              <LoadingState compact message={UI_STRINGS.loadingStates.messages.infraHealth} />
            ) : azureHealth.length === 0 && (
              <p className="text-xs text-slate-500 dark:text-gray-400">{strings.healthEmpty}</p>
            )}
            {azureHealth.map((srv, idx) => (
              <div
                key={`${srv.service}-${idx}`}
                className="p-3.5 rounded-xl bg-slate-50 dark:bg-gray-900/90 border border-slate-200 dark:border-gray-800 flex items-center justify-between gap-3 text-xs"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="p-2 rounded-lg bg-white dark:bg-gray-800 text-sky-600 dark:text-cyan-400 border border-slate-200 dark:border-gray-700 shadow-sm">
                    <Server size={16} />
                  </div>
                  <div className="min-w-0">
                    <h4 className="font-bold text-slate-900 dark:text-gray-100 truncate">{srv.service}</h4>
                    <p className="text-[11px] text-slate-500 dark:text-gray-400 mt-0.5">{srv.details}</p>
                  </div>
                </div>

                <div className="text-right shrink-0">
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${HEALTH_STATUS_STYLE[srv.status] ?? PILL_NEUTRAL}`}>
                    {HEALTH_STATUS_LABEL[srv.status] ?? srv.status}
                  </span>
                  <div className="text-[10px] text-slate-500 dark:text-gray-400 mono mt-1">
                    {strings.latencyLabel}: <span className="font-bold text-slate-700 dark:text-gray-200">{srv.latency}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Status Alert if Probe Failed */}
        {statusError && (
          <div
            role="alert"
            className="mx-3.5 mt-2 rounded-lg border border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-300 flex items-center gap-2"
          >
            <AlertCircle size={14} className="shrink-0" />
            <span>{statusError}</span>
          </div>
        )}

        {/* Toolbar Row */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 border-b border-slate-200 dark:border-slate-800">
          {/* Left: Search + Segmented Role Tabs */}
          <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
            <div className="relative min-w-[240px] max-w-sm flex-1">
              <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={STRINGS.searchPlaceholder}
                aria-label={STRINGS.searchPlaceholder}
                className="w-full h-9 pl-8 pr-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-purple-500"
                data-testid="accounts-search-input"
              />
            </div>

            <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
              {(
                [
                  { key: 'all' as AdminAccountRoleFilter, label: formatString(STRINGS.tabAllAccounts, { count: liveCounts.allAccountsCount }) },
                  { key: 'buyer' as AdminAccountRoleFilter, label: formatString(STRINGS.tabBuyers, { count: liveCounts.buyersCount }) },
                  { key: 'vendor' as AdminAccountRoleFilter, label: formatString(STRINGS.tabVendors, { count: liveCounts.vendorsCount }) },
                ]
              ).map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setRoleFilter(tab.key)}
                  className={`h-8 px-3 rounded-md text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                    roleFilter === tab.key
                      ? 'bg-white dark:bg-slate-900 text-purple-700 dark:text-purple-300 shadow-xs'
                      : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                  }`}
                  data-testid={`role-tab-${tab.key}`}
                >
                  {tab.label}
                </button>
              ))}
          <div className="space-y-3 text-xs">
            <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-gray-900/90 border border-slate-200 dark:border-gray-800 flex items-center justify-between gap-3">
              <span className="font-bold text-slate-800 dark:text-gray-200">{strings.configModelLabel}</span>
              <span className="mono font-bold text-slate-900 dark:text-white text-right break-all">
                <LoadingValue loading={isConfigLoading} size={LOADING_INDICATOR_SIZES.syncing}>{aiModelText}</LoadingValue>
              </span>
            </div>

            <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-gray-900/90 border border-slate-200 dark:border-gray-800 flex items-center justify-between gap-3">
              <span className="font-bold text-slate-800 dark:text-gray-200">{strings.configTemperatureLabel}</span>
              <span className="mono font-bold text-slate-900 dark:text-white">
                <LoadingValue loading={isConfigLoading} size={LOADING_INDICATOR_SIZES.syncing}>{aiTemperatureText}</LoadingValue>
              </span>
            </div>
          </div>

          {/* Right: Column Filters Toggle + Primary Create CTA + Gear + Square Icon-Only Refresh */}
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setShowColumnFilters((prev) => !prev)}
              className={`h-9 inline-flex items-center gap-1 px-2.5 rounded-lg border text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                showColumnFilters || activeColumnFilterCount > 0
                  ? 'bg-purple-50 dark:bg-purple-950/50 border-purple-300 dark:border-purple-700 text-purple-700 dark:text-purple-300'
                  : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700'
              }`}
              data-testid="toggle-column-filters-btn"
            >
              <Filter size={13} />
              <span>{STRINGS.columnFiltersToggle}</span>
              {activeColumnFilterCount > 0 && (
                <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-purple-600 text-white text-[10px] font-bold">
                  {activeColumnFilterCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                setCreateFormErrors({});
                setCreateSubmitError(null);
                setIsCreateModalOpen(true);
              }}
              className="h-9 inline-flex items-center gap-1.5 px-3 rounded-lg bg-purple-600 hover:bg-purple-700 text-white text-xs font-semibold shadow-xs transition-colors cursor-pointer whitespace-nowrap"
              data-testid="create-account-btn"
            >
              <Plus size={14} />
              <span>{STRINGS.createAccountButton}</span>
            </button>

            <button
              type="button"
              onClick={() => setShowColumnSettings(true)}
              aria-label={STRINGS.columnSettingsButton}
              title={STRINGS.columnSettingsButton}
              className="h-9 w-9 inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:text-purple-600 hover:border-purple-300 dark:hover:text-purple-400 transition-colors cursor-pointer"
              data-testid="toolbar-gear-btn"
            >
              <Settings size={15} />
            </button>

            <button
              type="button"
              onClick={() => void loadSnapshot(true)}
              aria-label={STRINGS.refreshButtonAria}
              title={STRINGS.refreshButtonAria}
              disabled={isRefreshing}
              className="h-9 w-9 inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:text-purple-600 hover:border-purple-300 dark:hover:text-purple-400 transition-colors cursor-pointer disabled:opacity-60"
              data-testid="toolbar-refresh-btn"
            >
              <RotateCcw size={15} className={isRefreshing ? 'animate-spin text-purple-600' : ''} />
            </button>
            {!systemConfig && !isConfigLoading && <p className="text-slate-500 dark:text-gray-400">{strings.configEmpty}</p>}
            <p className="text-[10px] text-slate-500 dark:text-gray-400">{strings.configReadOnlyNote}</p>
          </div>
        </div>

        {/* Excel-Style Data Grid */}
        <div className="flex-1 flex flex-col min-h-0 overflow-x-auto scrollbar-thin">
          {adminAccountsError ? (
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center gap-2">
              <AlertCircle size={24} className="text-rose-500" />
              <p className="text-xs text-rose-700 dark:text-rose-300 font-semibold">{adminAccountsError}</p>
              <button
                type="button"
                onClick={() => void loadSnapshot(false)}
                className="px-3 py-1.5 rounded-lg bg-purple-600 text-white text-xs font-semibold hover:bg-purple-700 cursor-pointer"
              >
                {STRINGS.retryButton}
              </button>
            </div>
          ) : isLoadingAdminAccounts && adminAccounts.length === 0 ? (
            <div className="flex-1 flex items-center justify-center p-10 text-xs text-slate-500">
              {STRINGS.loadingAccounts}
            <div>
              <h2 className="text-sm font-black uppercase tracking-wider text-slate-900 dark:text-white">
                {strings.databaseTitle}
              </h2>
              <p className="text-xs text-slate-500 dark:text-gray-400 mt-0.5">
                <LoadingValue loading={isDbStatusChecking} size={LOADING_INDICATOR_SIZES.syncing}>
                  {dbHealth?.providerLabel || strings.notAvailable}
                </LoadingValue>
              </p>
            </div>
          ) : (
            <table className="w-full table-fixed text-left text-xs border-collapse min-w-[1040px]">
              <thead className="bg-slate-50/90 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 border-b border-slate-200 dark:border-slate-800 font-semibold select-none">
                <tr>
                  {visibleColumns.map((col) => {
                    const key = col.key as ColumnKey;
                    const sortable = isSortField(key);
                    const widthClass =
                      key === 'actions'
                        ? 'w-[180px] text-right'
                        : key === 'role' || key === 'status'
                          ? 'w-[110px]'
                          : key === 'registerDate'
                            ? 'w-[120px]'
                            : key === 'phone'
                              ? 'w-[140px]'
                              : key === 'email'
                                ? 'w-[210px]'
                                : 'w-[180px]';
                    return (
                      <th
                        key={col.key}
                        className={`py-2 px-3 whitespace-nowrap ${widthClass}`}
                      >
                        {sortable ? (
                          <button
                            type="button"
                            onClick={() => handleSortClick(key)}
                            title={
                              sortField === key
                                ? sortOrder === 'asc'
                                  ? STRINGS.sortAscendingHint
                                  : STRINGS.sortDescendingHint
                                : formatString(STRINGS.sortNeutralHint, { column: col.label })
                            }
                            aria-label={`${col.label} sort`}
                            className="inline-flex items-center gap-1 font-semibold text-slate-700 dark:text-slate-200 hover:text-purple-700 dark:hover:text-purple-300 cursor-pointer whitespace-nowrap"
                            data-testid={`sort-col-${col.key}`}
                          >
                            <span>{col.label}</span>
                            {renderSortIcon(key)}
                          </button>
                        ) : (
                          <span>{col.label}</span>
                        )}
                      </th>
                    );
                  })}
                </tr>

                {showColumnFilters && (
                  <tr className="bg-slate-50/60 dark:bg-slate-800/40 border-t border-slate-200 dark:border-slate-800" data-testid="column-filters-row">
                    {visibleColumns.map((col) => {
                      const key = col.key as ColumnKey;
                      if (!isSortField(key)) {
                        return (
                          <th key={col.key} className="py-1.5 px-3 text-right">
                            {activeColumnFilterCount > 0 && (
                              <button
                                type="button"
                                onClick={handleClearFilters}
                                className="text-[11px] font-semibold text-purple-600 hover:underline cursor-pointer"
                              >
                                {STRINGS.clearFiltersButton}
                              </button>
                            )}
                          </th>
                        );
                      }
                      if (key === 'role') {
                        return (
                          <th key={col.key} className="py-1.5 px-3 font-normal">
                            <select
                              aria-label={formatString(STRINGS.filterColumnPlaceholder, { column: col.label })}
                              value={columnFilters.role || ''}
                              onChange={(e) => handleColumnFilterChange('role', e.target.value)}
                              className="w-full h-7 px-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] text-slate-800 dark:text-slate-200"
                              data-testid="col-filter-role"
                            >
                              <option value="">{STRINGS.filterAllOption}</option>
                              <option value="buyer">{STRINGS.roleBuyerBadge}</option>
                              <option value="vendor">{STRINGS.roleVendorBadge}</option>
                            </select>
                          </th>
                        );
                      }
                      if (key === 'status') {
                        return (
                          <th key={col.key} className="py-1.5 px-3 font-normal">
                            <select
                              aria-label={formatString(STRINGS.filterColumnPlaceholder, { column: col.label })}
                              value={columnFilters.status || ''}
                              onChange={(e) => handleColumnFilterChange('status', e.target.value)}
                              className="w-full h-7 px-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] text-slate-800 dark:text-slate-200"
                              data-testid="col-filter-status"
                            >
                              <option value="">{STRINGS.filterAllOption}</option>
                              <option value="Active">{STRINGS.statusActiveBadge}</option>
                              <option value="Inactive">{STRINGS.statusInactiveBadge}</option>
                            </select>
                          </th>
                        );
                      }
                      return (
                        <th key={col.key} className="py-1.5 px-3 font-normal">
                          <input
                            type="text"
                            aria-label={formatString(STRINGS.filterColumnPlaceholder, { column: col.label })}
                            placeholder={formatString(STRINGS.filterColumnPlaceholder, { column: col.label })}
                            value={columnFilters[key] || ''}
                            onChange={(e) => handleColumnFilterChange(key, e.target.value)}
                            className="w-full h-7 px-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] text-slate-800 dark:text-slate-200 placeholder:text-slate-400"
                            data-testid={`col-filter-${col.key}`}
                          />
                        </th>
                      );
                    })}
                  </tr>
                )}
              </thead>
          <div className="flex items-center gap-2">
            <span className={`px-3 py-1 rounded-full text-xs font-bold border flex items-center gap-1.5 shadow-sm ${DATABASE_STATE_STYLE[databaseState]}`}>
              <LoadingValue loading={isDbStatusChecking} size={LOADING_INDICATOR_SIZES.value}>
                {databaseState === 'connected' ? <span className="live-dot" /> : <AlertCircle size={13} />}
              </LoadingValue>
              {getDatabaseStateLabel(databaseState, dbHealth?.latencyMs)}
            </span>
          </div>
        </div>

              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-slate-700 dark:text-slate-300">
                {filteredAndSortedAccounts.length === 0 ? (
                  <tr>
                    <td colSpan={visibleColumns.length} className="py-12 px-4 text-center">
                      <p className="text-sm font-bold text-slate-800 dark:text-slate-200">{STRINGS.emptyAccountsTitle}</p>
                      <p className="mt-1 text-xs text-slate-500">{STRINGS.emptyAccountsDescription}</p>
                    </td>
                  </tr>
                ) : (
                  filteredAndSortedAccounts.map((account, rowIndex) => (
                    <tr
                      key={account.id}
                      className="h-11 hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors"
                      data-testid={`account-row-${account.id}`}
                    >
                      {visibleColumns.map((col) => {
                        const key = col.key as ColumnKey;
                        const isActions = key === 'actions';
                        return (
                          <td
                            key={col.key}
                            className={`h-11 px-3 align-middle whitespace-nowrap ${
                              isActions ? 'text-right overflow-visible' : 'overflow-visible max-w-0'
                            }`}
                          >
                            {renderCellContent(account, key, rowIndex)}
                          </td>
                        );
                      })}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          )}

          {adminAccountsHasMore && (
            <div className="px-4 py-2.5 border-t border-slate-200 dark:border-slate-800 flex items-center justify-center bg-slate-50/50 dark:bg-slate-800/30">
              <button
                type="button"
                disabled={isLoadingAdminAccounts}
                onClick={() => void loadMoreAdminAccounts({ role: roleFilter, search: searchQuery, sortBy: sortField, sortOrder })}
                className="px-3.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
              >
                {formatString(STRINGS.loadMoreAccounts, {
                  shown: adminAccounts.length,
                  total: adminAccountsTotalMatching,
                })}
              </button>
            </div>
          )}
        </div>
      </section>

      {/* Column Picker & Reorder Gear Modal (reused from Action Center) */}
      <ColumnSettingsPopup
        isOpen={showColumnSettings}
        onClose={() => setShowColumnSettings(false)}
        columns={columns}
        onSave={handleSaveColumnSettings}
        onReset={handleResetColumnSettings}
        title={STRINGS.columnSettingsTitle}
      />

      {/* Create Buyer / Vendor Modal */}
      {isCreateModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="create-account-modal-title"
          data-testid="create-account-modal"
        >
          <div className="w-full max-w-lg rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-100 dark:border-slate-800">
              <div>
                <h2 id="create-account-modal-title" className="text-sm font-bold text-slate-900 dark:text-white">
                  {STRINGS.createModalTitle}
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">{STRINGS.createModalSubtitle}</p>
              </div>
              <button
                type="button"
                onClick={() => setIsCreateModalOpen(false)}
                aria-label="Close modal"
                className="p-1 text-slate-400 hover:text-slate-600 rounded-lg cursor-pointer"
              >
                <X size={16} />
              </button>
        {/* Records held by this server process. Each value shows a spinner until the first status read, and
            "not available" when the read failed or the server did not send it. */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          {loadedMetrics.map((metric) => (
            <div key={metric.label} className="p-3 rounded-xl bg-slate-50 dark:bg-gray-950 border border-slate-200 dark:border-gray-800">
              <span className="text-[10px] uppercase font-bold text-slate-400 dark:text-gray-500 block">{metric.label}</span>
              <span className="text-base font-black text-slate-900 dark:text-white mt-0.5 block">
                <LoadingValue loading={isDbStatusChecking} size={LOADING_INDICATOR_SIZES.value}>
                  {metric.value ?? strings.notAvailable}
                </LoadingValue>
              </span>
            </div>

            <form onSubmit={(e) => void handleCreateSubmit(e)} className="p-5 space-y-3 text-xs">
              {createSubmitError && (
                <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-rose-700 font-medium">
                  {createSubmitError}
                </div>
              )}

              <div>
                <span id="create-account-role-label" className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  {STRINGS.fieldRoleLabel}
                </span>
                <div className="grid grid-cols-2 gap-2" role="group" aria-labelledby="create-account-role-label">
                  {(['buyer', 'vendor'] as AdminAccountRole[]).map((roleVal) => (
                    <button
                      key={roleVal}
                      type="button"
                      onClick={() => setCreateForm((prev) => ({ ...prev, role: roleVal }))}
                      className={`h-9 rounded-lg border font-semibold transition-colors cursor-pointer ${
                        createForm.role === roleVal
                          ? 'border-purple-600 bg-purple-50 text-purple-700 dark:bg-purple-950/40 dark:text-purple-300'
                          : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                      }`}
                      data-testid={`create-role-${roleVal}`}
                    >
                      {roleVal === 'buyer' ? STRINGS.roleBuyerBadge : STRINGS.roleVendorBadge}
                    </button>
                  ))}
                </div>
                <FieldError message={createFormErrors.role} />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1" htmlFor="create-account-email">
                    {STRINGS.fieldEmailLabel} *
                  </label>
                  <input
                    id="create-account-email"
                    type="email"
                    value={createForm.email}
                    onChange={(e) => setCreateForm((prev) => ({ ...prev, email: e.target.value }))}
                    placeholder={STRINGS.fieldEmailPlaceholder}
                    className="w-full h-9 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white"
                  />
                  <FieldError message={createFormErrors.email} />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1" htmlFor="create-account-phone">
                    {STRINGS.fieldPhoneLabel} *
                  </label>
                  <input
                    id="create-account-phone"
                    type="tel"
                    value={createForm.phone}
                    onChange={(e) => setCreateForm((prev) => ({ ...prev, phone: e.target.value }))}
                    placeholder={STRINGS.fieldPhonePlaceholder}
                    className="w-full h-9 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white"
                  />
                  <FieldError message={createFormErrors.phone} />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1" htmlFor="create-account-company">
                    {STRINGS.fieldCompanyNameLabel}
                  </label>
                  <input
                    id="create-account-company"
                    type="text"
                    value={createForm.companyName || ''}
                    onChange={(e) => setCreateForm((prev) => ({ ...prev, companyName: e.target.value }))}
                    placeholder={STRINGS.fieldCompanyNamePlaceholder}
                    className="w-full h-9 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white"
                  />
                  <FieldError message={createFormErrors.companyName} />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1" htmlFor="create-account-name">
                    {STRINGS.fieldContactNameLabel}
                  </label>
                  <input
                    id="create-account-name"
                    type="text"
                    value={createForm.name || ''}
                    onChange={(e) => setCreateForm((prev) => ({ ...prev, name: e.target.value }))}
                    placeholder={STRINGS.fieldContactNamePlaceholder}
                    className="w-full h-9 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white"
                  />
                  <FieldError message={createFormErrors.name} />
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1" htmlFor="create-account-address">
                  {STRINGS.fieldAddressLabel}
                </label>
                <input
                  id="create-account-address"
                  type="text"
                  value={createForm.address || ''}
                  onChange={(e) => setCreateForm((prev) => ({ ...prev, address: e.target.value }))}
                  placeholder={STRINGS.fieldAddressPlaceholder}
                  className="w-full h-9 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white"
                />
                <FieldError message={createFormErrors.address} />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1" htmlFor="create-account-password">
                  {STRINGS.fieldPasswordLabel}
                </label>
                <input
                  id="create-account-password"
                  type="password"
                  value={createForm.password || ''}
                  onChange={(e) => setCreateForm((prev) => ({ ...prev, password: e.target.value }))}
                  placeholder={STRINGS.fieldPasswordPlaceholder}
                  className="w-full h-9 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white"
                />
                <FieldError message={createFormErrors.password} />
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsCreateModalOpen(false)}
                  className="px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 font-semibold hover:bg-slate-50 cursor-pointer"
                >
                  {STRINGS.cancelButton}
                </button>
                <button
                  type="submit"
                  disabled={isCreating}
                  className="px-4 py-2 rounded-lg bg-purple-600 hover:bg-purple-700 text-white font-semibold shadow-xs disabled:opacity-50 cursor-pointer"
                  data-testid="create-account-submit-btn"
                >
                  {isCreating ? STRINGS.creatingSubmitButton : STRINGS.createSubmitButton}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-account-modal-title"
          data-testid="delete-account-modal"
        >
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl p-5 space-y-4">
            <h2 id="delete-account-modal-title" className="text-sm font-bold text-slate-900 dark:text-white">
              {STRINGS.deleteModalTitle}
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              {formatString(STRINGS.deleteModalDescription, {
                email: deleteTarget.email,
                role: deleteTarget.role === 'buyer' ? STRINGS.roleBuyerBadge : STRINGS.roleVendorBadge,
                profileTable: deleteTarget.role === 'buyer' ? 'buyer_accounts' : 'vendors',
              })}
            </p>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 cursor-pointer"
              >
                {STRINGS.cancelButton}
              </button>
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => void handleConfirmDelete()}
                className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
                data-testid="confirm-delete-account-btn"
              >
                {isDeleting ? STRINGS.deletingConfirmButton : STRINGS.deleteConfirmButton}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
