'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Trophy,
  Download,
  Calendar,
  CheckCircle2,
  AlertCircle,
  Briefcase,
  TrendingUp,
  CreditCard,
  PhoneCall,
  UserCheck,
  X,
  Target,
  Award,
  Settings,
  RefreshCw,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  Search,
  UserPlus,
  Trash2,
  Eye,
  Users,
  Loader2,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import {
  addScorecardRosterMember,
  fetchScorecardData,
  removeScorecardRosterMember,
} from '@/lib/scorecardClient';
import { escapeCsvCell } from '@/lib/reportsClient';
import type { ScorecardCandidate, ScorecardData, TeamScorecardRow } from '@/lib/types';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { LOADING_INDICATOR_SIZES, USER_PREFERENCE_KEYS } from '@/lib/constants';
import { deleteUserPreference, getUserPreference, saveUserPreference } from '@/lib/userPreferencesClient';
import { LoadingState, LoadingValue, SyncingIndicator } from '@/app/components/LoadingIndicators';
import ColumnSettingsPopup, { type ColumnDef } from './ColumnSettingsPopup';

type PeriodType = 'today' | 'this_week' | 'this_month' | 'last_month' | 'this_quarter' | 'financial_year' | 'custom';
type PillarType = 'all' | 'operations' | 'revenue' | 'sales';
type ViewMode = 'team' | 'individual';
type AddMode = 'existing' | 'custom';

const EMPTY = UI_STRINGS.dataLoad.emptyCell;

function formatCurrencyOrDash(val: number | null | undefined): string {
  if (val === null || val === undefined || Number.isNaN(val)) return EMPTY;
  if (Math.abs(val) >= 10000000) return `₹${(val / 10000000).toFixed(2)} Cr`;
  if (Math.abs(val) >= 100000) return `₹${(val / 100000).toFixed(2)} L`;
  return `₹${Math.round(val).toLocaleString('en-IN')}`;
}

function formatRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || Number.isNaN(rate)) return EMPTY;
  return `${Math.round(rate)}%`;
}

function formatRatio(completed: number | null | undefined, total: number | null | undefined): string {
  if (
    completed === null ||
    completed === undefined ||
    Number.isNaN(completed) ||
    total === null ||
    total === undefined ||
    Number.isNaN(total)
  ) {
    return EMPTY;
  }
  if (completed === 0 && total === 0) return EMPTY;
  return `${completed} / ${total}`;
}

function sumNullable(values: ReadonlyArray<number | null | undefined>): number | null {
  let found = false;
  let sum = 0;
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      found = true;
      sum += v;
    }
  }
  return found ? sum : null;
}

const SCORECARD_DEFAULT_COLUMNS: ColumnDef[] = [
  { key: 'rank', label: 'Rank', visible: true, required: true },
  { key: 'executive', label: 'Team Member', visible: true, required: true },
  { key: 'tasks', label: 'Tasks', visible: true },
  { key: 'tickets', label: 'Tickets', visible: true },
  { key: 'registrations', label: 'Registrations', visible: true },
  { key: 'siteVisits', label: 'Site Visits', visible: true },
  { key: 'loansRealized', label: 'Loans', visible: true },
  { key: 'duesCollected', label: 'Dues Collected', visible: true },
  { key: 'leadsDeals', label: 'Leads & Deals', visible: true },
  { key: 'conversionRates', label: 'Conv. Rates', visible: true },
  { key: 'score', label: 'Score %', visible: true },
  { key: 'performanceStatus', label: 'Status', visible: true },
  { key: 'actions', label: 'Actions', visible: true, required: true },
];
const SCORECARD_COL_PREF_KEY = USER_PREFERENCE_KEYS.SCORECARD_COLUMNS;

function getSortValue(row: TeamScorecardRow, field: string): string | number | null {
  switch (field) {
    case 'rank':
      return row.rank;
    case 'executive':
      return row.name;
    case 'tasks':
      return row.operations.tasksCompleted;
    case 'tickets':
      return row.operations.ticketsResolved;
    case 'registrations':
      return row.operations.registrationsCompleted;
    case 'siteVisits':
      return row.operations.siteVisitsCompleted;
    case 'loansRealized':
      return row.revenue.loanAmountRealized;
    case 'duesCollected':
      return row.revenue.duesCollected;
    case 'leadsDeals':
      return row.sales.dealsClosed;
    case 'conversionRates':
      return row.sales.visitToDealRate;
    case 'score':
      return row.score;
    case 'performanceStatus':
      return row.performanceStatus;
    default:
      return null;
  }
}

export function ScorecardDashboard() {
  const strings = UI_STRINGS.actionCenter.scorecard;

  const [viewMode, setViewMode] = useState<ViewMode>('team');
  const [selectedExecutiveId, setSelectedExecutiveId] = useState<string>('all');
  const [period, setPeriod] = useState<PeriodType>('this_month');
  const [selectedPillar, setSelectedPillar] = useState<PillarType>('all');
  const [selectedProject, setSelectedProject] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [customStartDate, setCustomStartDate] = useState<string>('');
  const [customEndDate, setCustomEndDate] = useState<string>('');
  const [showCustomPicker, setShowCustomPicker] = useState<boolean>(false);
  const [showBreakdown, setShowBreakdown] = useState<boolean>(false);
  const [showSettingsMenu, setShowSettingsMenu] = useState<boolean>(false);
  const settingsMenuRef = useRef<HTMLDivElement>(null);

  const [scorecardData, setScorecardData] = useState<ScorecardData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  // Toast feedback
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showToast = useCallback((message: string, type: 'success' | 'error' = 'success') => {
    setToast({ message, type });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 3500);
  }, []);
  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);

  // Slide-over drawer for executive
  const [drilldownExecutive, setDrilldownExecutive] = useState<TeamScorecardRow | null>(null);

  // Add Person modal state
  const [isAddModalOpen, setIsAddModalOpen] = useState<boolean>(false);
  const [addMode, setAddMode] = useState<AddMode>('existing');
  const [selectedCandidateId, setSelectedCandidateId] = useState<string>('');
  const [customName, setCustomName] = useState<string>('');
  const [customRole, setCustomRole] = useState<string>('');
  const [customEmail, setCustomEmail] = useState<string>('');
  const [addError, setAddError] = useState<string | null>(null);
  const [isAddingPerson, setIsAddingPerson] = useState<boolean>(false);

  // Delete Person confirmation dialog state
  const [pendingDeleteMember, setPendingDeleteMember] = useState<TeamScorecardRow | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [isDeletingPerson, setIsDeletingPerson] = useState<boolean>(false);

  // Column customization & sorting
  const [scorecardColumns, setScorecardColumns] = useState<ColumnDef[]>(SCORECARD_DEFAULT_COLUMNS);
  const [showScorecardColumnSettings, setShowScorecardColumnSettings] = useState<boolean>(false);
  const [scorecardSortField, setScorecardSortField] = useState<string>('rank');
  const [scorecardSortOrder, setScorecardSortOrder] = useState<'asc' | 'desc'>('asc');

  useEffect(() => {
    let cancelled = false;
    void getUserPreference<ColumnDef[]>(SCORECARD_COL_PREF_KEY).then((saved) => {
      if (!cancelled && Array.isArray(saved) && saved.length > 0) {
        setScorecardColumns(saved);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (settingsMenuRef.current && !settingsMenuRef.current.contains(e.target as Node)) {
        setShowSettingsMenu(false);
      }
    };
    if (showSettingsMenu) {
      document.addEventListener('mousedown', handleOutsideClick);
    }
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [showSettingsMenu]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (pendingDeleteMember && !isDeletingPerson) {
        setPendingDeleteMember(null);
      } else if (isAddModalOpen && !isAddingPerson) {
        setIsAddModalOpen(false);
      } else if (drilldownExecutive) {
        setDrilldownExecutive(null);
      } else if (showSettingsMenu) {
        setShowSettingsMenu(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [pendingDeleteMember, isDeletingPerson, isAddModalOpen, isAddingPerson, drilldownExecutive, showSettingsMenu]);

  const handleScorecardSort = (field: string) => {
    if (scorecardSortField === field) {
      setScorecardSortOrder((o) => (o === 'asc' ? 'desc' : 'asc'));
    } else {
      setScorecardSortField(field);
      setScorecardSortOrder('asc');
    }
  };

  const isColVisible = (key: string) =>
    scorecardColumns.find((c) => c.key === key)?.visible !== false;

  const visibleColumns = useMemo(
    () => scorecardColumns.filter((c) => c.visible),
    [scorecardColumns]
  );

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await fetchScorecardData({
        period,
        startDate: period === 'custom' ? customStartDate : undefined,
        endDate: period === 'custom' ? customEndDate : undefined,
        project: selectedProject,
        pillar: selectedPillar,
        executiveId: viewMode === 'individual' && selectedExecutiveId !== 'all' ? selectedExecutiveId : undefined,
      });
      setScorecardData(result.data);
      setError(result.error ?? null);
    } catch {
      setScorecardData(null);
      setError(
        formatString(UI_STRINGS.dataLoad.networkFailed, { resource: UI_STRINGS.dataLoad.resources.scorecard })
      );
    } finally {
      setLoading(false);
    }
  }, [period, customStartDate, customEndDate, selectedProject, selectedPillar, viewMode, selectedExecutiveId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const availableCandidates: ScorecardCandidate[] = useMemo(
    () => scorecardData?.availableCandidates || [],
    [scorecardData]
  );

  const isFirstLoad = loading && !scorecardData;
  const isRefreshing = loading && scorecardData !== null;

  // Filtered and sorted rows strictly from the visible roster
  const visibleRows = useMemo(() => {
    if (!scorecardData) return [];
    const q = searchQuery.trim().toLowerCase();
    const base = viewMode === 'individual' && selectedExecutiveId !== 'all'
      ? scorecardData.teamScores.filter((e) => e.id === selectedExecutiveId)
      : scorecardData.teamScores;
    const rows = q
      ? base.filter((row) => {
          const name = (row.name || '').toLowerCase();
          const role = (row.role || '').toLowerCase();
          const email = (row.email || '').toLowerCase();
          return name.includes(q) || role.includes(q) || email.includes(q);
        })
      : [...base];

    if (scorecardSortField) {
      rows.sort((a, b) => {
        const valA = getSortValue(a, scorecardSortField);
        const valB = getSortValue(b, scorecardSortField);
        if (valA === null && valB === null) return a.name.localeCompare(b.name);
        if (valA === null) return 1;
        if (valB === null) return -1;
        if (typeof valA === 'string' && typeof valB === 'string') {
          const cmp = valA.localeCompare(valB);
          return scorecardSortOrder === 'asc' ? cmp : -cmp;
        }
        if (typeof valA === 'number' && typeof valB === 'number') {
          return scorecardSortOrder === 'asc' ? valA - valB : valB - valA;
        }
        return 0;
      });
    }
    return rows;
  }, [scorecardData, viewMode, selectedExecutiveId, searchQuery, scorecardSortField, scorecardSortOrder]);

  // Dynamic 4-KPI strip computed strictly from the visible roster
  const kpiStats = useMemo(() => {
    const scoredValues = visibleRows
      .map((r) => r.score)
      .filter((s): s is number => typeof s === 'number' && Number.isFinite(s));
    const avgScore = scoredValues.length > 0
      ? Math.round(scoredValues.reduce((acc, s) => acc + s, 0) / scoredValues.length)
      : null;

    return {
      memberCount: visibleRows.length,
      scoredCount: scoredValues.length,
      tasksDone: sumNullable(visibleRows.map((r) => r.operations.tasksCompleted)),
      tasksAssigned: sumNullable(visibleRows.map((r) => r.operations.tasksAssigned)),
      ticketsDone: sumNullable(visibleRows.map((r) => r.operations.ticketsResolved)),
      duesCollected: sumNullable(visibleRows.map((r) => r.revenue.duesCollected)),
      loansDisbursed: sumNullable(visibleRows.map((r) => r.revenue.loansDisbursed)),
      leadsContacted: sumNullable(visibleRows.map((r) => r.sales.leadsContacted)),
      dealsClosed: sumNullable(visibleRows.map((r) => r.sales.dealsClosed)),
      avgScore,
    };
  }, [visibleRows]);

  const activeExecutive = useMemo(() => {
    if (viewMode !== 'individual' || !scorecardData || selectedExecutiveId === 'all') return null;
    return scorecardData.teamScores.find((e) => e.id === selectedExecutiveId) || null;
  }, [viewMode, scorecardData, selectedExecutiveId]);

  const operations = scorecardData?.pillarSummary.operations;
  const revenue = scorecardData?.pillarSummary.revenue;
  const sales = scorecardData?.pillarSummary.sales;

  // Export CSV with shared formula-injection escaping, UTF-8 BOM, and CRLF line endings
  const handleExport = useCallback(() => {
    if (!visibleRows.length) return;

    const headers = [
      strings.rank,
      strings.teamMemberCol,
      'Email',
      'Role',
      'Project',
      'Tasks Completed',
      'Tasks Assigned',
      'Task Completion %',
      'Tickets Resolved',
      'Tickets Assigned',
      'Ticket Resolution %',
      'Registrations Done',
      'Registrations Target',
      'Site Visits Done',
      'Site Visits Planned',
      'Loans Disbursed',
      'Loans Target',
      'Loan Realized (INR)',
      'Dues Collected (INR)',
      'Total Dues (INR)',
      'Leads Contacted',
      'Lead -> Visit Rate %',
      'Visit -> Deal Rate %',
      'Deals Closed',
      strings.scorePctCol,
      strings.performanceStatusCol,
    ];

    const rows = visibleRows.map((row) => [
      row.rank ?? EMPTY,
      row.name,
      row.email ?? '',
      row.role ?? '',
      row.project ?? '',
      row.operations.tasksCompleted ?? EMPTY,
      row.operations.tasksAssigned ?? EMPTY,
      formatRate(row.operations.taskCompletionRate),
      row.operations.ticketsResolved ?? EMPTY,
      row.operations.ticketsAssigned ?? EMPTY,
      formatRate(row.operations.ticketResolutionRate),
      row.operations.registrationsCompleted ?? EMPTY,
      row.operations.registrationsTarget ?? EMPTY,
      row.operations.siteVisitsCompleted ?? EMPTY,
      row.operations.siteVisitsPlanned ?? EMPTY,
      row.revenue.loansDisbursed ?? EMPTY,
      row.revenue.loansTarget ?? EMPTY,
      row.revenue.loanAmountRealized ?? EMPTY,
      row.revenue.duesCollected ?? EMPTY,
      row.revenue.totalDues ?? EMPTY,
      row.sales.leadsContacted ?? EMPTY,
      formatRate(row.sales.leadToVisitRate),
      formatRate(row.sales.visitToDealRate),
      row.sales.dealsClosed ?? EMPTY,
      row.score ?? EMPTY,
      row.performanceStatus ?? EMPTY,
    ]);

    const csvText = '\uFEFF' + [
      headers.map(escapeCsvCell).join(','),
      ...rows.map((line) => line.map(escapeCsvCell).join(',')),
    ].join('\r\n');

    const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', `scorecard_export_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, [visibleRows, strings]);

  const openAddModal = () => {
    setAddError(null);
    setSelectedCandidateId(availableCandidates[0]?.id || '');
    setAddMode(availableCandidates.length > 0 ? 'existing' : 'custom');
    setCustomName('');
    setCustomRole('');
    setCustomEmail('');
    setIsAddModalOpen(true);
  };

  const handleSubmitAddPerson = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isAddingPerson) return;
    setAddError(null);

    let payload: { name: string; role?: string | null; email?: string | null; existingId?: string | null };
    if (addMode === 'existing') {
      const candidate = availableCandidates.find((c) => c.id === selectedCandidateId);
      if (!candidate) {
        setAddError(strings.personNameRequired);
        return;
      }
      payload = {
        name: candidate.name,
        role: candidate.role,
        email: candidate.email,
        existingId: candidate.id,
      };
    } else {
      const trimmed = customName.trim();
      if (!trimmed) {
        setAddError(strings.personNameRequired);
        return;
      }
      payload = {
        name: trimmed,
        role: customRole.trim() || null,
        email: customEmail.trim() || null,
      };
    }

    setIsAddingPerson(true);
    try {
      const res = await addScorecardRosterMember(payload);
      if (!res.success) {
        setAddError(res.error || 'Failed to add person to Scorecard.');
        return;
      }
      setIsAddModalOpen(false);
      showToast(
        formatString(res.restored ? strings.restoredToast : strings.addedToast, { name: payload.name }),
        'success'
      );
      await loadData();
    } finally {
      setIsAddingPerson(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDeleteMember || isDeletingPerson) return;
    setDeleteError(null);
    setIsDeletingPerson(true);
    try {
      const res = await removeScorecardRosterMember(pendingDeleteMember.id);
      if (!res.success) {
        setDeleteError(res.error || 'Failed to remove person from Scorecard.');
        return;
      }
      const removedName = pendingDeleteMember.name;
      const removedId = pendingDeleteMember.id;
      setPendingDeleteMember(null);
      if (selectedExecutiveId === removedId) {
        setSelectedExecutiveId('all');
      }
      if (drilldownExecutive?.id === removedId) {
        setDrilldownExecutive(null);
      }
      showToast(formatString(strings.removedToast, { name: removedName }), 'success');
      await loadData();
    } finally {
      setIsDeletingPerson(false);
    }
  };

  const handleKpiClick = (targetPillar: PillarType) => {
    if (targetPillar === 'all') {
      setSelectedPillar('all');
      return;
    }
    const next = selectedPillar === targetPillar ? 'all' : targetPillar;
    setSelectedPillar(next);
    if (next !== 'all') setShowBreakdown(true);
  };

  const handleKpiKeyDown = (e: React.KeyboardEvent, targetPillar: PillarType) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleKpiClick(targetPillar);
    }
  };

  const renderPillarCards = (
    ops: ScorecardData['pillarSummary']['operations'],
    rev: ScorecardData['pillarSummary']['revenue'],
    sls: ScorecardData['pillarSummary']['sales']
  ) => (
    <div className="space-y-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/40 p-3">
      {(selectedPillar === 'all' || selectedPillar === 'operations') && (
        <div className="space-y-2">
          <div className="flex items-center gap-1.5 text-[11px] font-bold text-teal-800 dark:text-teal-300 uppercase tracking-wider">
            <CheckCircle2 className="w-3.5 h-3.5 text-teal-600" />
            <span>{strings.operationsPillar}</span>
          </div>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
            <div className="bg-white dark:bg-slate-900 p-2.5 rounded-lg border border-teal-100 dark:border-slate-800">
              <div className="flex items-center justify-between text-[10px] font-semibold text-slate-500">
                <span>{strings.tasksCompleted}</span>
                <Briefcase className="w-3.5 h-3.5 text-teal-600" />
              </div>
              <div className="mt-1 text-base font-bold text-slate-900 dark:text-white">
                {formatRatio(ops.tasksCompleted, ops.tasksAssigned)}
              </div>
              <p className="text-[10px] text-slate-400">{formatRate(ops.taskCompletionRate)}</p>
            </div>
            <div className="bg-white dark:bg-slate-900 p-2.5 rounded-lg border border-pink-100 dark:border-slate-800">
              <div className="flex items-center justify-between text-[10px] font-semibold text-slate-500">
                <span>{strings.ticketsCompleted}</span>
                <AlertCircle className="w-3.5 h-3.5 text-pink-600" />
              </div>
              <div className="mt-1 text-base font-bold text-slate-900 dark:text-white">
                {formatRatio(ops.ticketsCompleted, ops.ticketsAssigned)}
              </div>
              <p className="text-[10px] text-slate-400">{formatRate(ops.ticketResolutionRate)}</p>
            </div>
            <div className="bg-white dark:bg-slate-900 p-2.5 rounded-lg border border-cyan-100 dark:border-slate-800">
              <div className="flex items-center justify-between text-[10px] font-semibold text-slate-500">
                <span>{strings.registrations}</span>
                <UserCheck className="w-3.5 h-3.5 text-cyan-600" />
              </div>
              <div className="mt-1 text-base font-bold text-slate-900 dark:text-white">
                {ops.registrationsTarget !== null && ops.registrationsTarget !== undefined
                  ? formatRatio(ops.registrations, ops.registrationsTarget)
                  : (ops.registrations ?? EMPTY)}
              </div>
              <p className="text-[10px] text-slate-400">{formatRate(ops.registrationRate)}</p>
            </div>
            <div className="bg-white dark:bg-slate-900 p-2.5 rounded-lg border border-purple-100 dark:border-slate-800">
              <div className="flex items-center justify-between text-[10px] font-semibold text-slate-500">
                <span>{strings.siteVisitsDone}</span>
                <Target className="w-3.5 h-3.5 text-purple-600" />
              </div>
              <div className="mt-1 text-base font-bold text-slate-900 dark:text-white">
                {formatRatio(ops.siteVisits, ops.siteVisitsPlanned)}
              </div>
              <p className="text-[10px] text-slate-400">{formatRate(ops.siteVisitRate)}</p>
            </div>
          </div>
        </div>
      )}

      {(selectedPillar === 'all' || selectedPillar === 'revenue') && (
        <div className="space-y-2">
          <div className="flex items-center gap-1.5 text-[11px] font-bold text-blue-800 dark:text-blue-300 uppercase tracking-wider">
            <CreditCard className="w-3.5 h-3.5 text-blue-600" />
            <span>{strings.revenuePillar}</span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div className="bg-white dark:bg-slate-900 p-2.5 rounded-lg border border-blue-100 dark:border-slate-800">
              <div className="flex items-center justify-between text-[10px] font-semibold text-slate-500">
                <span>{strings.dueCollectedPending}</span>
                <CreditCard className="w-3.5 h-3.5 text-blue-600" />
              </div>
              <div className="mt-1 text-base font-bold text-slate-900 dark:text-white">
                {rev.duesCollected !== null && rev.totalDues !== null
                  ? `${formatCurrencyOrDash(rev.duesCollected)} / ${formatCurrencyOrDash(rev.totalDues)}`
                  : formatCurrencyOrDash(rev.duesCollected)}
              </div>
              <p className="text-[10px] text-slate-400">
                {rev.pendingDues !== null
                  ? `${formatRate(rev.collectionPercentage)} (${formatCurrencyOrDash(rev.pendingDues)} pend.)`
                  : formatRate(rev.collectionPercentage)}
              </p>
            </div>
            <div className="bg-white dark:bg-slate-900 p-2.5 rounded-lg border border-sky-100 dark:border-slate-800">
              <div className="flex items-center justify-between text-[10px] font-semibold text-slate-500">
                <span>{strings.loansDisbursed}</span>
                <TrendingUp className="w-3.5 h-3.5 text-sky-600" />
              </div>
              <div className="mt-1 text-base font-bold text-slate-900 dark:text-white">
                {rev.loansTarget !== null && rev.loansTarget !== undefined
                  ? formatRatio(rev.loansDisbursed, rev.loansTarget)
                  : (rev.loansDisbursed ?? EMPTY)}
              </div>
              <p className="text-[10px] text-slate-400">{formatRate(rev.loanDisbursementRate)}</p>
            </div>
            <div className="bg-white dark:bg-slate-900 p-2.5 rounded-lg border border-indigo-100 dark:border-slate-800">
              <div className="flex items-center justify-between text-[10px] font-semibold text-slate-500">
                <span>{strings.loanRealized}</span>
                <CreditCard className="w-3.5 h-3.5 text-indigo-600" />
              </div>
              <div className="mt-1 text-base font-bold text-slate-900 dark:text-white">
                {rev.loanRealized !== null && rev.loanRealizedTarget !== null
                  ? `${formatCurrencyOrDash(rev.loanRealized)} / ${formatCurrencyOrDash(rev.loanRealizedTarget)}`
                  : formatCurrencyOrDash(rev.loanRealized)}
              </div>
              <p className="text-[10px] text-slate-400">{formatRate(rev.loanRealizationRate)}</p>
            </div>
          </div>
        </div>
      )}

      {(selectedPillar === 'all' || selectedPillar === 'sales') && (
        <div className="space-y-2">
          <div className="flex items-center gap-1.5 text-[11px] font-bold text-amber-800 dark:text-amber-300 uppercase tracking-wider">
            <TrendingUp className="w-3.5 h-3.5 text-amber-600" />
            <span>{strings.salesPillar}</span>
          </div>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
            <div className="bg-white dark:bg-slate-900 p-2.5 rounded-lg border border-amber-100 dark:border-slate-800">
              <div className="flex items-center justify-between text-[10px] font-semibold text-slate-500">
                <span>{strings.leadsContacted}</span>
                <PhoneCall className="w-3.5 h-3.5 text-amber-600" />
              </div>
              <div className="mt-1 text-base font-bold text-slate-900 dark:text-white">
                {sls.leadsTarget !== null && sls.leadsTarget !== undefined
                  ? formatRatio(sls.leadsContacted, sls.leadsTarget)
                  : (sls.leadsContacted ?? EMPTY)}
              </div>
              <p className="text-[10px] text-slate-400">{formatRate(sls.leadContactRate)}</p>
            </div>
            <div className="bg-white dark:bg-slate-900 p-2.5 rounded-lg border border-blue-100 dark:border-slate-800">
              <div className="flex items-center justify-between text-[10px] font-semibold text-slate-500">
                <span>{strings.leadVisitRate}</span>
                <Target className="w-3.5 h-3.5 text-blue-600" />
              </div>
              <div className="mt-1 text-base font-bold text-slate-900 dark:text-white">
                {formatRate(sls.leadToVisitRate)}
              </div>
            </div>
            <div className="bg-white dark:bg-slate-900 p-2.5 rounded-lg border border-lime-100 dark:border-slate-800">
              <div className="flex items-center justify-between text-[10px] font-semibold text-slate-500">
                <span>{strings.visitConversion}</span>
                <TrendingUp className="w-3.5 h-3.5 text-lime-600" />
              </div>
              <div className="mt-1 text-base font-bold text-slate-900 dark:text-white">
                {formatRate(sls.visitToDealRate)}
              </div>
            </div>
            <div className="bg-white dark:bg-slate-900 p-2.5 rounded-lg border border-rose-100 dark:border-slate-800">
              <div className="flex items-center justify-between text-[10px] font-semibold text-slate-500">
                <span>{strings.dealsClosed}</span>
                <Award className="w-3.5 h-3.5 text-rose-600" />
              </div>
              <div className="mt-1 text-base font-bold text-slate-900 dark:text-white">
                {sls.dealsTarget !== null && sls.dealsTarget !== undefined
                  ? formatRatio(sls.dealsClosed, sls.dealsTarget)
                  : (sls.dealsClosed ?? EMPTY)}
              </div>
              <p className="text-[10px] text-slate-400">{formatRate(sls.dealAchievementRate)}</p>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  const buildSummaryFromRow = (row: TeamScorecardRow): ScorecardData['pillarSummary'] => ({
    operations: {
      tasksCompleted: row.operations.tasksCompleted,
      tasksAssigned: row.operations.tasksAssigned,
      taskCompletionRate: row.operations.taskCompletionRate,
      ticketsCompleted: row.operations.ticketsResolved,
      ticketsAssigned: row.operations.ticketsAssigned,
      ticketResolutionRate: row.operations.ticketResolutionRate,
      registrations: row.operations.registrationsCompleted,
      registrationsTarget: row.operations.registrationsTarget,
      registrationRate: row.operations.registrationAchievementRate,
      siteVisits: row.operations.siteVisitsCompleted,
      siteVisitsPlanned: row.operations.siteVisitsPlanned,
      siteVisitRate: row.operations.siteVisitAchievementRate,
    },
    revenue: {
      duesCollected: row.revenue.duesCollected,
      totalDues: row.revenue.totalDues,
      pendingDues: row.revenue.pendingDues,
      collectionPercentage: row.revenue.collectionPercentage,
      loansDisbursed: row.revenue.loansDisbursed,
      loansTarget: row.revenue.loansTarget,
      loanDisbursementRate: row.revenue.loanDisbursementRate,
      loanRealized: row.revenue.loanAmountRealized,
      loanRealizedTarget: row.revenue.loanRealizedTarget,
      loanRealizationRate: row.revenue.loanRealizationRate,
    },
    sales: {
      leadsContacted: row.sales.leadsContacted,
      leadsTarget: row.sales.leadsTarget,
      leadContactRate: row.sales.leadContactRate,
      leadToVisitRate: row.sales.leadToVisitRate,
      visitToDealRate: row.sales.visitToDealRate,
      dealsClosed: row.sales.dealsClosed,
      dealsTarget: row.sales.dealsTarget,
      dealAchievementRate: row.sales.dealAchievementRate,
    },
  });

  return (
    <div className="w-full bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm p-4 sm:p-5 space-y-3 min-w-0 max-w-full">
      {/* Toast Notification */}
      {toast && (
        <div
          role="status"
          className={`fixed top-4 right-4 z-50 px-4 py-2.5 rounded-xl shadow-lg border text-xs font-semibold flex items-center gap-2 ${
            toast.type === 'success'
              ? 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/90 dark:text-emerald-300 dark:border-emerald-800'
              : 'bg-rose-50 text-rose-800 border-rose-200 dark:bg-rose-950/90 dark:text-rose-300 dark:border-rose-800'
          }`}
        >
          <span>{toast.message}</span>
        </div>
      )}

      {/* Slim 4-KPI Summary Strip (matches Registrations tab) */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-2.5 w-full">
        {/* Card 1: Team Members */}
        <div
          role="button"
          tabIndex={0}
          onClick={() => handleKpiClick('all')}
          onKeyDown={(e) => handleKpiKeyDown(e, 'all')}
          data-testid="scorecard-kpi-members"
          className={`bg-white dark:bg-slate-900 px-2.5 py-2 rounded-lg border shadow-xs transition cursor-pointer flex flex-col justify-between text-left h-full ${
            selectedPillar === 'all'
              ? 'border-indigo-500 ring-1 ring-indigo-500/20'
              : 'border-slate-200 dark:border-slate-800 hover:border-indigo-400'
          }`}
        >
          <div className="flex items-center justify-between gap-1 w-full">
            <span className="text-[10px] sm:text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-tight whitespace-nowrap truncate">
              {strings.kpiTeamMembers}
            </span>
            <Users className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
          </div>
          <div className="mt-1 flex items-baseline justify-between gap-1 w-full">
            <span className="text-base sm:text-lg font-bold text-slate-900 dark:text-white leading-none">
              <LoadingValue loading={isFirstLoad} size={LOADING_INDICATOR_SIZES.compact}>
                {kpiStats.memberCount}
              </LoadingValue>
            </span>
            <span className="text-[10px] text-slate-400 dark:text-slate-500 whitespace-nowrap">
              {kpiStats.scoredCount > 0
                ? formatString(strings.scoredSubtext, { count: kpiStats.scoredCount })
                : strings.noDataYet}
            </span>
          </div>
        </div>

        {/* Card 2: Tasks / Tickets Done */}
        <div
          role="button"
          tabIndex={0}
          onClick={() => handleKpiClick('operations')}
          onKeyDown={(e) => handleKpiKeyDown(e, 'operations')}
          data-testid="scorecard-kpi-operations"
          className={`bg-white dark:bg-slate-900 px-2.5 py-2 rounded-lg border shadow-xs transition cursor-pointer flex flex-col justify-between text-left h-full ${
            selectedPillar === 'operations'
              ? 'border-teal-500 ring-1 ring-teal-500/20'
              : 'border-slate-200 dark:border-slate-800 hover:border-teal-400'
          }`}
        >
          <div className="flex items-center justify-between gap-1 w-full">
            <span className="text-[10px] sm:text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-tight whitespace-nowrap truncate">
              {strings.kpiTasksTickets}
            </span>
            <Briefcase className="w-3.5 h-3.5 text-teal-600 shrink-0" />
          </div>
          <div className="mt-1 flex items-baseline justify-between gap-1 w-full">
            <span className="text-base sm:text-lg font-bold text-teal-700 dark:text-teal-400 leading-none">
              <LoadingValue loading={isFirstLoad} size={LOADING_INDICATOR_SIZES.compact}>
                {formatRatio(kpiStats.tasksDone, kpiStats.tasksAssigned)}
              </LoadingValue>
            </span>
            <span className="text-[10px] text-slate-400 dark:text-slate-500 whitespace-nowrap">
              {kpiStats.ticketsDone !== null
                ? formatString(strings.ticketsSubtext, { done: kpiStats.ticketsDone })
                : strings.noDataYet}
            </span>
          </div>
        </div>

        {/* Card 3: Revenue & Dues */}
        <div
          role="button"
          tabIndex={0}
          onClick={() => handleKpiClick('revenue')}
          onKeyDown={(e) => handleKpiKeyDown(e, 'revenue')}
          data-testid="scorecard-kpi-revenue"
          className={`bg-white dark:bg-slate-900 px-2.5 py-2 rounded-lg border shadow-xs transition cursor-pointer flex flex-col justify-between text-left h-full ${
            selectedPillar === 'revenue'
              ? 'border-sky-500 ring-1 ring-sky-500/20'
              : 'border-slate-200 dark:border-slate-800 hover:border-sky-400'
          }`}
        >
          <div className="flex items-center justify-between gap-1 w-full">
            <span className="text-[10px] sm:text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-tight whitespace-nowrap truncate">
              {strings.kpiRevenueDues}
            </span>
            <CreditCard className="w-3.5 h-3.5 text-sky-600 shrink-0" />
          </div>
          <div className="mt-1 flex items-baseline justify-between gap-1 w-full">
            <span className="text-base sm:text-lg font-bold text-sky-700 dark:text-sky-400 leading-none">
              <LoadingValue loading={isFirstLoad} size={LOADING_INDICATOR_SIZES.compact}>
                {formatCurrencyOrDash(kpiStats.duesCollected)}
              </LoadingValue>
            </span>
            <span className="text-[10px] text-slate-400 dark:text-slate-500 whitespace-nowrap">
              {kpiStats.loansDisbursed !== null
                ? formatString(strings.loansSubtext, { count: kpiStats.loansDisbursed })
                : strings.noDataYet}
            </span>
          </div>
        </div>

        {/* Card 4: Leads & Deals / Avg Score */}
        <div
          role="button"
          tabIndex={0}
          onClick={() => handleKpiClick('sales')}
          onKeyDown={(e) => handleKpiKeyDown(e, 'sales')}
          data-testid="scorecard-kpi-sales"
          className={`bg-white dark:bg-slate-900 px-2.5 py-2 rounded-lg border shadow-xs transition cursor-pointer flex flex-col justify-between text-left h-full ${
            selectedPillar === 'sales'
              ? 'border-amber-500 ring-1 ring-amber-500/20'
              : 'border-slate-200 dark:border-slate-800 hover:border-amber-400'
          }`}
        >
          <div className="flex items-center justify-between gap-1 w-full">
            <span className="text-[10px] sm:text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-tight whitespace-nowrap truncate">
              {strings.kpiLeadsDeals}
            </span>
            <Award className="w-3.5 h-3.5 text-amber-500 shrink-0" />
          </div>
          <div className="mt-1 flex items-baseline justify-between gap-1 w-full">
            <span className="text-base sm:text-lg font-bold text-amber-600 dark:text-amber-400 leading-none">
              <LoadingValue loading={isFirstLoad} size={LOADING_INDICATOR_SIZES.compact}>
                {formatRate(kpiStats.avgScore)}
              </LoadingValue>
            </span>
            <span className="text-[10px] text-slate-400 dark:text-slate-500 whitespace-nowrap">
              {kpiStats.leadsContacted !== null || kpiStats.dealsClosed !== null
                ? formatString(strings.leadsDealsSubtext, {
                    leads: kpiStats.leadsContacted ?? 0,
                    deals: kpiStats.dealsClosed ?? 0,
                  })
                : strings.noDataYet}
            </span>
          </div>
        </div>
      </div>

      {/* Single-Row Compact Toolbar (matches Registrations tab) */}
      <div className="rounded-xl border border-slate-200 bg-white p-2.5 shadow-2xs dark:border-slate-800 dark:bg-gray-900/80">
        <div className="flex items-center gap-2 w-full overflow-x-auto">
          {/* 1. Search Box */}
          <div className="relative flex-1 min-w-[160px]">
            <Search size={15} aria-hidden="true" className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={strings.searchPlaceholder}
              aria-label={strings.searchPlaceholder}
              data-testid="scorecard-search-input"
              className={`h-9 w-full rounded-lg border border-slate-200 bg-white pl-9 text-xs font-medium text-slate-800 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none dark:border-slate-800 dark:bg-gray-950 dark:text-gray-200 ${searchQuery ? 'pr-8' : 'pr-3'}`}
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label={strings.clearSearch}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X size={14} />
              </button>
            )}
          </div>

          {/* 2. View Mode Toggle (Team / Individual) */}
          <div className="inline-flex h-9 shrink-0 rounded-lg border border-slate-200 dark:border-slate-700 p-0.5 bg-slate-50 dark:bg-slate-800 text-xs font-semibold">
            <button
              type="button"
              onClick={() => {
                setViewMode('team');
                setSelectedExecutiveId('all');
              }}
              className={`px-2.5 rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                viewMode === 'team' ? 'bg-indigo-600 text-white shadow-xs' : 'text-slate-600 dark:text-slate-300 hover:text-slate-900'
              }`}
            >
              {strings.teamShort}
            </button>
            <button
              type="button"
              onClick={() => setViewMode('individual')}
              className={`px-2.5 rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                viewMode === 'individual' ? 'bg-indigo-600 text-white shadow-xs' : 'text-slate-600 dark:text-slate-300 hover:text-slate-900'
              }`}
            >
              {strings.individualShort}
            </button>
          </div>

          {/* Individual Executive Selector */}
          {viewMode === 'individual' && scorecardData && (
            <select
              aria-label={strings.individualExecutive}
              value={selectedExecutiveId}
              onChange={(e) => setSelectedExecutiveId(e.target.value)}
              className="h-9 shrink-0 max-w-[160px] rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-semibold text-slate-800 focus:border-indigo-500 focus:outline-none dark:border-slate-800 dark:bg-gray-950 dark:text-gray-200 cursor-pointer"
            >
              <option value="all">All Executives</option>
              {scorecardData.teamScores.map((exec) => (
                <option key={exec.id} value={exec.id}>
                  {exec.name}
                </option>
              ))}
            </select>
          )}

          {/* 3. Period Preset Selector */}
          <select
            aria-label={strings.periodLabel}
            value={period}
            onChange={(e) => {
              const next = e.target.value as PeriodType;
              setPeriod(next);
              setShowCustomPicker(next === 'custom');
            }}
            data-testid="scorecard-period-select"
            className="h-9 w-[125px] shrink-0 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-semibold text-slate-800 focus:border-indigo-500 focus:outline-none dark:border-slate-800 dark:bg-gray-950 dark:text-gray-200 cursor-pointer"
          >
            <option value="today">{strings.today}</option>
            <option value="this_week">{strings.thisWeek}</option>
            <option value="this_month">{strings.thisMonth}</option>
            <option value="last_month">{strings.lastMonth}</option>
            <option value="this_quarter">{strings.thisQuarter}</option>
            <option value="financial_year">{strings.financialYear}</option>
            <option value="custom">{strings.customRange}</option>
          </select>

          {/* 4. Project Filter */}
          <select
            aria-label={strings.allProjects}
            value={selectedProject}
            onChange={(e) => setSelectedProject(e.target.value)}
            className="h-9 w-[130px] shrink-0 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-semibold text-slate-800 focus:border-indigo-500 focus:outline-none dark:border-slate-800 dark:bg-gray-950 dark:text-gray-200 cursor-pointer"
          >
            <option value="all">{strings.allProjects}</option>
            <option value="Tata Steel Mechanical">Tata Steel Mechanical</option>
            <option value="JSW Heavy Valves">JSW Heavy Valves</option>
            <option value="L&T Construction">L&T Construction</option>
            <option value="Godrej Consumer">Godrej Consumer</option>
          </select>

          {/* 5. + Add Person */}
          <button
            type="button"
            onClick={openAddModal}
            data-testid="scorecard-add-person-btn"
            className="inline-flex items-center gap-1.5 h-9 shrink-0 whitespace-nowrap rounded-lg bg-indigo-600 hover:bg-indigo-700 px-3 text-xs font-bold text-white shadow-xs transition-colors cursor-pointer"
          >
            <UserPlus size={14} className="shrink-0" />
            <span>{strings.addPersonBtn}</span>
          </button>

          {/* 6. Export CSV (Emerald, matches Registrations) */}
          <button
            type="button"
            onClick={handleExport}
            disabled={loading || visibleRows.length === 0}
            data-testid="scorecard-export-csv"
            className="inline-flex items-center gap-1.5 h-9 shrink-0 whitespace-nowrap rounded-lg bg-emerald-600 hover:bg-emerald-700 px-3.5 text-xs font-bold text-white shadow-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
          >
            <Download size={14} className="shrink-0" />
            <span>{strings.exportBtn}</span>
          </button>

          {/* 7. Refresh */}
          <button
            type="button"
            onClick={() => void loadData()}
            disabled={loading}
            title="Refresh"
            aria-label="Refresh scorecard"
            data-testid="scorecard-refresh-btn"
            className="inline-flex items-center justify-center h-9 w-9 shrink-0 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 hover:text-indigo-600 dark:border-slate-800 dark:bg-gray-950 dark:text-gray-200 shadow-2xs transition-colors cursor-pointer"
          >
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
          </button>

          {/* 8. Settings / Breakdown Gear */}
          <div className="relative shrink-0" ref={settingsMenuRef}>
            <button
              type="button"
              onClick={() => setShowSettingsMenu((prev) => !prev)}
              title={strings.settingsTooltip}
              aria-label={strings.settingsTooltip}
              aria-expanded={showSettingsMenu}
              data-testid="scorecard-settings-btn"
              className="inline-flex items-center justify-center h-9 w-9 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 hover:text-indigo-600 dark:border-slate-800 dark:bg-gray-950 dark:text-gray-200 shadow-2xs transition-colors cursor-pointer"
            >
              <Settings size={15} />
            </button>

            {showSettingsMenu && (
              <div
                role="menu"
                className="absolute right-0 mt-1 w-52 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-xl z-30 py-1 text-xs"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setShowBreakdown((prev) => !prev);
                    setShowSettingsMenu(false);
                  }}
                  className="w-full text-left px-3 py-2 flex items-center justify-between text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <span>{strings.breakdownToggle}</span>
                  {showBreakdown ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setShowScorecardColumnSettings(true);
                    setShowSettingsMenu(false);
                  }}
                  className="w-full text-left px-3 py-2 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  {strings.customizeColumnsBtn}
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Custom Date Range Strip (shown only when Custom Range is selected) */}
        {showCustomPicker && (
          <div className="mt-2 pt-2 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center gap-2 text-xs">
            <Calendar className="w-3.5 h-3.5 text-slate-400" />
            <input
              type="date"
              aria-label="Start Date"
              value={customStartDate}
              onChange={(e) => setCustomStartDate(e.target.value)}
              className="h-8 border border-slate-200 dark:border-slate-700 rounded-lg px-2 bg-white dark:bg-slate-950 text-xs"
            />
            <span className="text-slate-400">to</span>
            <input
              type="date"
              aria-label="End Date"
              value={customEndDate}
              onChange={(e) => setCustomEndDate(e.target.value)}
              className="h-8 border border-slate-200 dark:border-slate-700 rounded-lg px-2 bg-white dark:bg-slate-950 text-xs"
            />
            <button
              type="button"
              onClick={() => {
                if (customStartDate && customEndDate) {
                  setPeriod('custom');
                  void loadData();
                }
              }}
              className="h-8 px-3 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 font-semibold text-xs cursor-pointer"
            >
              Apply
            </button>
          </div>
        )}
      </div>

      {/* Collapsible 11-Pillar Breakdown Panel */}
      {showBreakdown && operations && revenue && sales && (
        <div data-testid="scorecard-breakdown-panel">
          {renderPillarCards(operations, revenue, sales)}
        </div>
      )}

      {/* Loading / Error States */}
      {isFirstLoad && (
        <LoadingState
          message={UI_STRINGS.loadingStates.messages.scorecard}
          className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800"
        />
      )}

      {error && !loading && (
        <div role="alert" className="p-6 text-center bg-rose-50 dark:bg-rose-950/30 rounded-xl border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300 text-xs font-semibold">
          {error}
        </div>
      )}

      {/* Individual Executive Compact Summary */}
      {scorecardData && viewMode === 'individual' && (
        <div className="rounded-xl border border-indigo-200 dark:border-indigo-900/60 bg-indigo-50/40 dark:bg-indigo-950/20 p-3 space-y-2.5">
          {activeExecutive ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-full bg-indigo-600 text-white flex items-center justify-center font-bold text-xs uppercase">
                    {activeExecutive.name.charAt(0)}
                  </div>
                  <div>
                    <div className="text-sm font-bold text-slate-900 dark:text-white">{activeExecutive.name}</div>
                    <div className="text-[11px] text-slate-500">
                      {activeExecutive.role || EMPTY}
                      {activeExecutive.rank !== null ? ` · Rank #${activeExecutive.rank}` : ''}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-bold text-indigo-700 dark:text-indigo-300">
                    Score: {activeExecutive.score !== null ? `${activeExecutive.score}%` : EMPTY}
                  </span>
                  {activeExecutive.performanceStatus && (
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
                        activeExecutive.performanceStatus === 'On Track'
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                          : activeExecutive.performanceStatus === 'Average'
                          ? 'bg-amber-50 text-amber-700 border-amber-200'
                          : 'bg-rose-50 text-rose-700 border-rose-200'
                      }`}
                    >
                      {activeExecutive.performanceStatus}
                    </span>
                  )}
                </div>
              </div>
              {(() => {
                const s = buildSummaryFromRow(activeExecutive);
                return renderPillarCards(s.operations, s.revenue, s.sales);
              })()}
            </>
          ) : (
            <p className="text-xs text-slate-500 dark:text-slate-400">{strings.selectExecutivePrompt}</p>
          )}
        </div>
      )}

      {/* Compact Single-Line Excel-Style Data Table (matches Registrations tab) */}
      {scorecardData && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 px-1">
            <div className="flex items-center gap-2 min-w-0">
              <Trophy className="w-4 h-4 text-amber-500 shrink-0" />
              <h3 className="text-xs font-bold text-slate-800 dark:text-slate-200 truncate">
                {strings.teamScorecardTitle} ({scorecardData.dateRange.label})
              </h3>
              <SyncingIndicator active={isRefreshing} />
            </div>
            <span
              data-testid="scorecard-members-count"
              className="text-[11px] font-semibold px-2.5 py-0.5 bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 rounded-full border border-indigo-200 dark:border-indigo-800 whitespace-nowrap"
            >
              {formatString(strings.teamMembersCount, { count: visibleRows.length })}
            </span>
          </div>

          <div className="w-full overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="sticky top-0 z-10">
                <tr className="bg-slate-100/90 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-bold border-b border-slate-200 dark:border-slate-700">
                  {visibleColumns.map((col) => {
                    const isSortable = col.key !== 'actions';
                    const isSorted = scorecardSortField === col.key;
                    const isActions = col.key === 'actions';
                    return (
                      <th
                        key={col.key}
                        className={`py-2.5 px-3 whitespace-nowrap ${
                          isActions
                            ? 'sticky right-0 z-20 text-center bg-slate-100 dark:bg-slate-800 border-l border-slate-200 dark:border-slate-700'
                            : ['rank', 'tasks', 'tickets', 'registrations', 'siteVisits', 'score', 'performanceStatus'].includes(col.key)
                            ? 'text-center'
                            : ''
                        }`}
                      >
                        {isSortable ? (
                          <button
                            type="button"
                            onClick={() => handleScorecardSort(col.key)}
                            className="inline-flex items-center gap-1 font-bold hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors cursor-pointer whitespace-nowrap"
                            data-testid={`scorecard-sort-${col.key}`}
                          >
                            <span>{col.label}</span>
                            {isSorted ? (
                              scorecardSortOrder === 'asc' ? (
                                <ArrowUp className="w-3 h-3 text-indigo-600 dark:text-indigo-400" />
                              ) : (
                                <ArrowDown className="w-3 h-3 text-indigo-600 dark:text-indigo-400" />
                              )
                            ) : (
                              <ArrowUpDown className="w-3 h-3 opacity-40" />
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
                {visibleRows.length === 0 ? (
                  <tr>
                    <td colSpan={visibleColumns.length} className="py-10 text-center text-slate-400 font-semibold">
                      {strings.noDataFound}
                    </td>
                  </tr>
                ) : (
                  visibleRows.map((row, index) => {
                    const isEven = index % 2 === 0;
                    const rowBg = isEven
                      ? 'bg-[#fff5ee] dark:bg-slate-800/40'
                      : 'bg-[#f0f7ff] dark:bg-slate-800/70';

                    return (
                      <tr
                        key={row.id}
                        className={`${rowBg} hover:opacity-95 transition-opacity text-slate-800 dark:text-slate-200`}
                      >
                        {isColVisible('rank') && (
                          <td className="py-2 px-3 text-center whitespace-nowrap">
                            {row.rank === 1 ? (
                              <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-amber-100 text-amber-700 font-bold text-[11px]">1</span>
                            ) : row.rank === 2 ? (
                              <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-slate-200 text-slate-700 font-bold text-[11px]">2</span>
                            ) : row.rank === 3 ? (
                              <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-orange-100 text-orange-800 font-bold text-[11px]">3</span>
                            ) : (
                              <span className="font-semibold text-slate-600 dark:text-slate-400">
                                {row.rank ?? EMPTY}
                              </span>
                            )}
                          </td>
                        )}

                        {isColVisible('executive') && (
                          <td
                            className="py-2 px-3 whitespace-nowrap max-w-[200px] truncate"
                            title={[row.name, row.role].filter(Boolean).join(' — ')}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="w-6 h-6 rounded-full bg-indigo-100 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 flex items-center justify-center font-bold text-[10px] uppercase shrink-0">
                                {row.name.charAt(0)}
                              </span>
                              <span className="font-semibold text-slate-900 dark:text-white truncate">{row.name}</span>
                              {row.role && (
                                <span className="text-[10px] text-slate-400 truncate hidden xl:inline">· {row.role}</span>
                              )}
                            </div>
                          </td>
                        )}

                        {isColVisible('tasks') && (
                          <td className="py-2 px-3 text-center whitespace-nowrap" title={formatRate(row.operations.taskCompletionRate)}>
                            {formatRatio(row.operations.tasksCompleted, row.operations.tasksAssigned)}
                          </td>
                        )}

                        {isColVisible('tickets') && (
                          <td className="py-2 px-3 text-center whitespace-nowrap" title={formatRate(row.operations.ticketResolutionRate)}>
                            {formatRatio(row.operations.ticketsResolved, row.operations.ticketsAssigned)}
                          </td>
                        )}

                        {isColVisible('registrations') && (
                          <td className="py-2 px-3 text-center whitespace-nowrap">
                            {row.operations.registrationsTarget !== null && row.operations.registrationsTarget !== undefined
                              ? formatRatio(row.operations.registrationsCompleted, row.operations.registrationsTarget)
                              : (row.operations.registrationsCompleted ? String(row.operations.registrationsCompleted) : EMPTY)}
                          </td>
                        )}

                        {isColVisible('siteVisits') && (
                          <td className="py-2 px-3 text-center whitespace-nowrap">
                            {formatRatio(row.operations.siteVisitsCompleted, row.operations.siteVisitsPlanned)}
                          </td>
                        )}

                        {isColVisible('loansRealized') && (
                          <td className="py-2 px-3 whitespace-nowrap max-w-[140px] truncate">
                            {row.revenue.loansDisbursed !== null || row.revenue.loanAmountRealized !== null
                              ? `${row.revenue.loansDisbursed ?? 0} (${formatCurrencyOrDash(row.revenue.loanAmountRealized)})`
                              : EMPTY}
                          </td>
                        )}

                        {isColVisible('duesCollected') && (
                          <td className="py-2 px-3 whitespace-nowrap font-semibold text-emerald-700 dark:text-emerald-400">
                            {formatCurrencyOrDash(row.revenue.duesCollected)}
                          </td>
                        )}

                        {isColVisible('leadsDeals') && (
                          <td className="py-2 px-3 whitespace-nowrap">
                            {(row.sales.leadsContacted ?? 0) > 0 || (row.sales.dealsClosed ?? 0) > 0
                              ? formatString(strings.leadsDealsSubtext, {
                                  leads: row.sales.leadsContacted ?? 0,
                                  deals: row.sales.dealsClosed ?? 0,
                                })
                              : EMPTY}
                          </td>
                        )}

                        {isColVisible('conversionRates') && (
                          <td className="py-2 px-3 whitespace-nowrap text-slate-600 dark:text-slate-300">
                            {row.sales.leadToVisitRate !== null || row.sales.visitToDealRate !== null
                              ? `${formatRate(row.sales.leadToVisitRate)} / ${formatRate(row.sales.visitToDealRate)}`
                              : EMPTY}
                          </td>
                        )}

                        {isColVisible('score') && (
                          <td className="py-2 px-3 text-center whitespace-nowrap font-bold">
                            {row.score !== null && row.score !== undefined ? `${row.score}%` : EMPTY}
                          </td>
                        )}

                        {isColVisible('performanceStatus') && (
                          <td className="py-2 px-3 text-center whitespace-nowrap">
                            {row.performanceStatus ? (
                              <span
                                className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-semibold border whitespace-nowrap ${
                                  row.performanceStatus === 'On Track'
                                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800'
                                    : row.performanceStatus === 'Average'
                                    ? 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800'
                                    : 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800'
                                }`}
                              >
                                {row.performanceStatus}
                              </span>
                            ) : (
                              <span className="text-slate-400">{EMPTY}</span>
                            )}
                          </td>
                        )}

                        {isColVisible('actions') && (
                          <td
                            className={`sticky right-0 py-1.5 px-2.5 text-center whitespace-nowrap border-l border-slate-200 dark:border-slate-700 ${rowBg}`}
                          >
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => setDrilldownExecutive(row)}
                                data-testid={`scorecard-view-${row.id}`}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold bg-indigo-50 text-indigo-700 hover:bg-indigo-100 border border-indigo-200 dark:bg-indigo-950/50 dark:text-indigo-300 dark:border-indigo-800 cursor-pointer"
                                title={strings.viewDetails}
                              >
                                <Eye className="w-3 h-3" />
                                <span>{strings.viewBtn}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setDeleteError(null);
                                  setPendingDeleteMember(row);
                                }}
                                data-testid={`scorecard-delete-${row.id}`}
                                aria-label={formatString(strings.removePersonAria, { name: row.name })}
                                title={formatString(strings.removePersonAria, { name: row.name })}
                                className="inline-flex items-center justify-center p-1 rounded-md text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/40 border border-transparent hover:border-rose-200 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        )}
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Slide-Over Details Drawer (Full 11-Pillar Breakdown) */}
      {drilldownExecutive && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={strings.executivePerformanceTitle}
          onClick={(e) => {
            if (e.target === e.currentTarget) setDrilldownExecutive(null);
          }}
          className="fixed inset-0 z-50 flex justify-end bg-slate-900/50 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-900 h-full w-full max-w-xl shadow-2xl border-l border-slate-200 dark:border-slate-800 flex flex-col"
          >
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50/60 dark:bg-slate-800/40">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">{strings.executivePerformanceTitle}</h3>
                <p className="text-xs text-slate-500">
                  {drilldownExecutive.name}
                  {drilldownExecutive.role ? ` · ${drilldownExecutive.role}` : ''}
                  {drilldownExecutive.rank !== null ? ` · Rank #${drilldownExecutive.rank}` : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDrilldownExecutive(null)}
                aria-label={strings.closeModal}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg hover:bg-slate-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto flex-1 space-y-4">
              <div className="flex items-center justify-between bg-indigo-50 dark:bg-indigo-950/40 p-3 rounded-lg border border-indigo-100 dark:border-indigo-900">
                <div>
                  <span className="text-[11px] text-indigo-600 dark:text-indigo-300 font-semibold">Composite Score</span>
                  <div className="text-xl font-bold text-indigo-900 dark:text-white">
                    {drilldownExecutive.score !== null ? `${drilldownExecutive.score}%` : EMPTY}
                  </div>
                </div>
                {drilldownExecutive.performanceStatus ? (
                  <span
                    className={`px-3 py-1 rounded-full text-xs font-semibold ${
                      drilldownExecutive.performanceStatus === 'On Track'
                        ? 'bg-emerald-100 text-emerald-800'
                        : drilldownExecutive.performanceStatus === 'Average'
                        ? 'bg-amber-100 text-amber-800'
                        : 'bg-rose-100 text-rose-800'
                    }`}
                  >
                    {drilldownExecutive.performanceStatus}
                  </span>
                ) : (
                  <span className="text-xs text-slate-400">{EMPTY}</span>
                )}
              </div>

              {(() => {
                const s = buildSummaryFromRow(drilldownExecutive);
                return renderPillarCards(s.operations, s.revenue, s.sales);
              })()}
            </div>

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 flex justify-end">
              <button
                type="button"
                onClick={() => setDrilldownExecutive(null)}
                className="px-4 py-1.5 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-200 font-semibold rounded-lg text-xs cursor-pointer"
              >
                {strings.closeModal}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Person Modal */}
      {isAddModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={strings.addPersonTitle}
          onClick={(e) => {
            if (e.target === e.currentTarget && !isAddingPerson) setIsAddModalOpen(false);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-4"
        >
          <form
            onSubmit={handleSubmitAddPerson}
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-900 rounded-xl shadow-2xl border border-slate-200 dark:border-slate-800 w-full max-w-md overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50/50 dark:bg-slate-800/40">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">{strings.addPersonTitle}</h3>
                <p className="text-[11px] text-slate-500 mt-0.5">{strings.addPersonSubtitle}</p>
              </div>
              <button
                type="button"
                onClick={() => setIsAddModalOpen(false)}
                disabled={isAddingPerson}
                aria-label={strings.closeModal}
                className="p-1 text-slate-400 hover:text-slate-600 rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              <div className="inline-flex w-full rounded-lg border border-slate-200 dark:border-slate-700 p-0.5 bg-slate-50 dark:bg-slate-800">
                <button
                  type="button"
                  onClick={() => {
                    setAddMode('existing');
                    setAddError(null);
                  }}
                  className={`flex-1 py-1.5 rounded-md font-semibold cursor-pointer ${
                    addMode === 'existing' ? 'bg-indigo-600 text-white' : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {strings.addModeExisting}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAddMode('custom');
                    setAddError(null);
                  }}
                  className={`flex-1 py-1.5 rounded-md font-semibold cursor-pointer ${
                    addMode === 'custom' ? 'bg-indigo-600 text-white' : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {strings.addModeCustom}
                </button>
              </div>

              {addMode === 'existing' ? (
                <div className="space-y-1.5">
                  <label htmlFor="scorecard-candidate-select" className="font-semibold text-slate-700 dark:text-slate-300 block">
                    {strings.selectCandidateLabel}
                  </label>
                  {availableCandidates.length === 0 ? (
                    <p className="text-slate-500 py-2">{strings.noCandidatesAvailable}</p>
                  ) : (
                    <select
                      id="scorecard-candidate-select"
                      value={selectedCandidateId}
                      onChange={(e) => setSelectedCandidateId(e.target.value)}
                      className="w-full h-9 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 text-xs"
                    >
                      <option value="">{strings.selectCandidatePlaceholder}</option>
                      {availableCandidates.map((cand) => (
                        <option key={cand.id} value={cand.id}>
                          {cand.name}
                          {cand.removedDefault ? ` (${strings.removedDefaultTag})` : cand.role ? ` (${cand.role})` : ''}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="space-y-1">
                    <label htmlFor="scorecard-custom-name" className="font-semibold text-slate-700 dark:text-slate-300 block">
                      {strings.personNameLabel}
                    </label>
                    <input
                      id="scorecard-custom-name"
                      type="text"
                      value={customName}
                      onChange={(e) => setCustomName(e.target.value)}
                      placeholder={strings.personNamePlaceholder}
                      maxLength={100}
                      className="w-full h-9 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="scorecard-custom-role" className="font-semibold text-slate-700 dark:text-slate-300 block">
                      {strings.personRoleLabel}
                    </label>
                    <input
                      id="scorecard-custom-role"
                      type="text"
                      value={customRole}
                      onChange={(e) => setCustomRole(e.target.value)}
                      placeholder={strings.personRolePlaceholder}
                      maxLength={80}
                      className="w-full h-9 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="scorecard-custom-email" className="font-semibold text-slate-700 dark:text-slate-300 block">
                      {strings.personEmailLabel}
                    </label>
                    <input
                      id="scorecard-custom-email"
                      type="email"
                      value={customEmail}
                      onChange={(e) => setCustomEmail(e.target.value)}
                      placeholder={strings.personEmailPlaceholder}
                      maxLength={200}
                      className="w-full h-9 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 text-xs"
                    />
                  </div>
                </div>
              )}

              {addError && (
                <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-rose-700 font-medium">
                  {addError}
                </div>
              )}
            </div>

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/40 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setIsAddModalOpen(false)}
                disabled={isAddingPerson}
                className="px-3.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-100 cursor-pointer"
              >
                {strings.cancelBtn}
              </button>
              <button
                type="submit"
                disabled={isAddingPerson || (addMode === 'existing' && availableCandidates.length === 0)}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
              >
                {isAddingPerson && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{isAddingPerson ? strings.addingPerson : strings.savePersonBtn}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Delete Person Confirmation Dialog */}
      {pendingDeleteMember && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={strings.deletePersonTitle}
          onClick={(e) => {
            if (e.target === e.currentTarget && !isDeletingPerson) setPendingDeleteMember(null);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-900 rounded-xl shadow-2xl border border-slate-200 dark:border-slate-800 w-full max-w-md p-5 space-y-4"
          >
            <div className="flex items-start gap-3">
              <div className="p-2 rounded-lg bg-rose-50 dark:bg-rose-950/50 text-rose-600 shrink-0">
                <Trash2 className="w-4 h-4" />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">{strings.deletePersonTitle}</h3>
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                  {formatString(strings.deletePersonMessage, { name: pendingDeleteMember.name })}
                </p>
              </div>
            </div>

            {deleteError && (
              <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 font-medium">
                {deleteError}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setPendingDeleteMember(null)}
                disabled={isDeletingPerson}
                className="px-3.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-100 cursor-pointer"
              >
                {strings.cancelBtn}
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmDelete()}
                disabled={isDeletingPerson}
                data-testid="scorecard-confirm-delete-btn"
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
              >
                {isDeletingPerson && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{isDeletingPerson ? strings.deletingPerson : strings.confirmDeleteBtn}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Column Customization Modal */}
      <ColumnSettingsPopup
        isOpen={showScorecardColumnSettings}
        onClose={() => setShowScorecardColumnSettings(false)}
        columns={scorecardColumns}
        onSave={(newCols) => {
          setScorecardColumns(newCols);
          void saveUserPreference(SCORECARD_COL_PREF_KEY, newCols);
        }}
        onReset={() => {
          setScorecardColumns(SCORECARD_DEFAULT_COLUMNS);
          void deleteUserPreference(SCORECARD_COL_PREF_KEY);
        }}
      />
    </div>
  );
}

export default ScorecardDashboard;
