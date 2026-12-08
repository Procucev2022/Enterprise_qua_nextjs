'use client';

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Search,
  Filter,
  Download,
  Plus,
  RefreshCw,
  AlertTriangle,
  Clock,
  CheckCircle2,
  AlertCircle,
  X,
  ExternalLink,
  Flame,
  User,
  Building2,
  Calendar,
  MessageSquare,
  ChevronRight,
  Send,
  Ticket as TicketIcon,
  Settings,
  GripVertical,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
} from 'lucide-react';
import ColumnSettingsPopup, { type ColumnDef } from './ColumnSettingsPopup';
import { useDebouncedValue } from '@/lib/useDebouncedValue';
import { LOADING_INDICATOR_SIZES, USER_PREFERENCE_KEYS } from '@/lib/constants';
import { deleteUserPreference, getUserPreference, saveUserPreference } from '@/lib/userPreferencesClient';
import { LoadingValue } from '@/app/components/LoadingIndicators';
import {
  fetchTicketSummary,
  fetchTickets,
  fetchTicketById,
  createTicket,
  updateTicket,
  escalateTicket,
  addTicketComment,
  getExportTicketsUrl,
} from '@/lib/ticketClient';
import { fetchInternalAssignees } from '@/lib/internalTaskClient';
import type { InternalTeamMember, Ticket, TicketSummary, TicketPriority, TicketStatus } from '@/lib/types';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import ActionCenterComposeModal from './ActionCenterComposeModal';

const TICKET_CATEGORIES = [
  'General',
  'Technical',
  'Billing',
  'Quality',
  'Quality Issue',
  'Commercial',
  'Compliance',
  'Quality & Compliance',
  'Delivery & Logistics',
  'Logistics & Dispatch',
  'Billing & Commercial',
  'Account',
  'Vendor Performance',
];

const TICKET_PRIORITIES: TicketPriority[] = ['Critical', 'High', 'Medium', 'Low'];
const TICKET_STATUSES: TicketStatus[] = ['Pending', 'In Progress', 'Escalated', 'Completed'];

// Copy for the create-ticket form. It belongs in UI_STRINGS.tickets, which is not yet defined in lib/uiStrings.ts (NEEDS OTHER OWNER).
const CREATE_TICKET_COPY = {
  fields: {
    subject: 'Subject',
    customerName: 'Customer Name',
    customerEmail: 'Customer Email',
    customerPhone: 'Customer Phone',
    assignedTo: 'Assigned Executive',
    slaHours: 'SLA (Hours)',
  },
  missingFieldsTemplate: 'Enter {fields} before creating the ticket.',
};

const TICKET_DEFAULT_COLUMNS: ColumnDef[] = [
  { key: 'ticketId', label: 'Ticket ID', visible: true },
  { key: 'subject', label: 'Subject', visible: true, required: true },
  { key: 'customer', label: 'Customer', visible: true },
  { key: 'category', label: 'Category', visible: true },
  { key: 'priority', label: 'Priority', visible: true },
  { key: 'status', label: 'Status', visible: true },
  { key: 'assignedTo', label: 'Assigned To', visible: true },
  { key: 'createdAt', label: 'Created At', visible: true },
  { key: 'slaDeadline', label: 'SLA Deadline', visible: true },
  { key: 'actions', label: 'Actions', visible: true, required: true },
];
const TICKET_COL_PREF_KEY = USER_PREFERENCE_KEYS.TICKETS_COLUMNS;
// Shown wherever a value is missing from the record. Never a substitute value.
const EMPTY_VALUE = UI_STRINGS.dataLoad.emptyCell;

export default function TicketsDashboard() {
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [total, setTotal] = useState<number>(0);
  // Null until the summary loads. Cards show a spinner while it loads and a dash if it fails, never a zero.
  const [summary, setSummary] = useState<TicketSummary | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [isLoadingSummary, setIsLoadingSummary] = useState<boolean>(true);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // Filters
  const [search, setSearch] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [priorityFilter, setPriorityFilter] = useState<string>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [projectFilter, setProjectFilter] = useState<string>('all');
  const [dateFrom, setDateFrom] = useState<string>('');
  const [dateTo, setDateTo] = useState<string>('');
  const [isFilterOpen, setIsFilterOpen] = useState<boolean>(false);

  // Pagination
  const [page, setPage] = useState<number>(1);
  const pageSize = 20;

  // Modals & Details
  const [isCreateOpen, setIsCreateOpen] = useState<boolean>(false);
  const [selectedTicket, setSelectedTicket] = useState<Ticket | null>(null);
  const [isEscalateOpen, setIsEscalateOpen] = useState<boolean>(false);
  const [isCommModalOpen, setIsCommModalOpen] = useState<boolean>(false);
  const [escalatingTicket, setEscalatingTicket] = useState<Ticket | null>(null);

  // Close modals on Escape key
  useEffect(() => {
    if (!isCreateOpen && !isEscalateOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (isCreateOpen) setIsCreateOpen(false);
        if (isEscalateOpen) setIsEscalateOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isCreateOpen, isEscalateOpen]);

  // Create Form State
  const [newSubject, setNewSubject] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [newPriority, setNewPriority] = useState<TicketPriority>('Medium');
  const [newCategory, setNewCategory] = useState('General');
  const [newProject, setNewProject] = useState('');
  const [newCustomerName, setNewCustomerName] = useState('');
  const [newCustomerEmail, setNewCustomerEmail] = useState('');
  const [newCustomerPhone, setNewCustomerPhone] = useState('');
  const [newAssignedToName, setNewAssignedToName] = useState('');
  const [newSlaHours, setNewSlaHours] = useState<string>('');
  // Staff list for the assignee select. Nothing is preselected.
  const [staffMembers, setStaffMembers] = useState<InternalTeamMember[]>([]);
  const [staffError, setStaffError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Escalate Form State
  const [escalateTo, setEscalateTo] = useState('');
  const [escalateReason, setEscalateReason] = useState('');

  // Comment State
  const [newComment, setNewComment] = useState('');

  // Column Settings State
  const [ticketColumns, setTicketColumns] = useState<ColumnDef[]>(TICKET_DEFAULT_COLUMNS);
  const [showTicketColumnSettings, setShowTicketColumnSettings] = useState<boolean>(false);
  const [ticketSortField, setTicketSortField] = useState<string>('createdAt');
  const [ticketSortOrder, setTicketSortOrder] = useState<'asc' | 'desc'>('desc');

  // Hydrate ticket column preferences from backend user preferences API
  useEffect(() => {
    let cancelled = false;
    void getUserPreference<ColumnDef[]>(TICKET_COL_PREF_KEY).then((saved) => {
      if (!cancelled && Array.isArray(saved) && saved.length > 0) {
        setTicketColumns(saved);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  }, []);

  const isColVisible = useCallback(
    (key: string) => {
      const col = ticketColumns.find((c) => c.key === key);
      return col ? col.visible : true;
    },
    [ticketColumns]
  );

  const TicketSortIcon = ({ field }: { field: string }) => {
    if (ticketSortField !== field) return <ArrowUpDown size={11} className="inline ml-1 text-slate-400" />;
    return ticketSortOrder === 'asc' ? (
      <ArrowUp size={11} className="inline ml-1 text-indigo-600" />
    ) : (
      <ArrowDown size={11} className="inline ml-1 text-indigo-600" />
    );
  };

  const handleTicketSort = useCallback((field: string) => {
    setTicketSortField((prev) => {
      if (prev === field) {
        setTicketSortOrder((o) => (o === 'asc' ? 'desc' : 'asc'));
        return prev;
      }
      setTicketSortOrder('asc');
      return field;
    });
  }, []);

  const loadSummary = useCallback(async () => {
    setIsLoadingSummary(true);
    try {
      const result = await fetchTicketSummary();
      setSummary(result.summary);
      setSummaryError(result.error ?? null);
    } finally {
      setIsLoadingSummary(false);
    }
  }, []);

  const debouncedSearch = useDebouncedValue(search);

  const loadTickets = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const res = await fetchTickets({
        search: debouncedSearch,
        status: statusFilter,
        priority: priorityFilter,
        category: categoryFilter,
        project: projectFilter,
        dateFrom,
        dateTo,
        limit: pageSize,
        offset: (page - 1) * pageSize,
      });
      setTickets(res.data);
      setTotal(res.total);
      setErrorMessage(res.error ?? null);
    } catch {
      setTickets([]);
      setTotal(0);
      setErrorMessage(
        formatString(UI_STRINGS.dataLoad.networkFailed, { resource: UI_STRINGS.dataLoad.resources.tickets })
      );
    } finally {
      setIsLoading(false);
    }
  }, [debouncedSearch, statusFilter, priorityFilter, categoryFilter, projectFilter, dateFrom, dateTo, page]);

  const sortedTickets = useMemo(() => {
    const list = [...tickets];
    list.sort((a, b) => {
      let cmp = 0;
      if (ticketSortField === 'createdAt') {
        cmp = new Date(a.created_at || '').getTime() - new Date(b.created_at || '').getTime();
      } else if (ticketSortField === 'priority') {
        const order: Record<string, number> = { Critical: 4, High: 3, Medium: 2, Low: 1 };
        cmp = (order[a.priority] || 0) - (order[b.priority] || 0);
      } else if (ticketSortField === 'status') {
        cmp = (a.status || '').localeCompare(b.status || '');
      } else if (ticketSortField === 'subject') {
        cmp = (a.subject || '').localeCompare(b.subject || '');
      } else if (ticketSortField === 'sla') {
        cmp = (a.sla_hours || 0) - (b.sla_hours || 0);
      }
      return ticketSortOrder === 'asc' ? cmp : -cmp;
    });
    return list;
  }, [tickets, ticketSortField, ticketSortOrder]);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  useEffect(() => {
    void loadTickets();
  }, [loadTickets]);

  useEffect(() => {
    let isSubscribed = true;
    void fetchInternalAssignees().then((result) => {
      if (!isSubscribed) return;
      setStaffMembers(result.assignees);
      setStaffError(result.error ?? null);
    });
    return () => {
      isSubscribed = false;
    };
  }, []);

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    // Each required field the user left blank is named in one message. Nothing is filled in for the user.
    const slaHours = Number(newSlaHours);
    const missingFields: string[] = [];
    if (!newSubject.trim()) missingFields.push(CREATE_TICKET_COPY.fields.subject);
    if (!newCustomerName.trim()) missingFields.push(CREATE_TICKET_COPY.fields.customerName);
    if (!newCustomerEmail.trim()) missingFields.push(CREATE_TICKET_COPY.fields.customerEmail);
    if (!newCustomerPhone.trim()) missingFields.push(CREATE_TICKET_COPY.fields.customerPhone);
    if (!newAssignedToName.trim()) missingFields.push(CREATE_TICKET_COPY.fields.assignedTo);
    if (!newSlaHours.trim() || !Number.isFinite(slaHours) || slaHours <= 0) missingFields.push(CREATE_TICKET_COPY.fields.slaHours);
    if (missingFields.length > 0) {
      showToast(formatString(CREATE_TICKET_COPY.missingFieldsTemplate, { fields: missingFields.join(', ') }));
      return;
    }

    setIsSubmitting(true);
    const res = await createTicket({
      subject: newSubject.trim(),
      description: newDescription.trim(),
      priority: newPriority,
      category: newCategory,
      project: newProject.trim(),
      customer_name: newCustomerName.trim(),
      customer_email: newCustomerEmail.trim(),
      customer_phone: newCustomerPhone.trim(),
      assigned_to_name: newAssignedToName.trim(),
      sla_hours: slaHours,
    });
    setIsSubmitting(false);

    if (res.success) {
      showToast('Ticket created successfully.');
      setIsCreateOpen(false);
      setNewSubject('');
      setNewDescription('');
      void loadSummary();
      void loadTickets();
    } else {
      showToast(res.error || 'Failed to create ticket.');
    }
  };

  const handleEscalateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!escalatingTicket) return;
    if (!escalateReason.trim()) {
      showToast('Please state a reason for escalation.');
      return;
    }

    setIsSubmitting(true);
    const res = await escalateTicket(escalatingTicket.id, {
      escalatedTo: escalateTo,
      reason: escalateReason.trim(),
    });
    setIsSubmitting(false);

    if (res.success) {
      showToast('Ticket escalated successfully.');
      setIsEscalateOpen(false);
      setEscalatingTicket(null);
      setEscalateReason('');
      void loadSummary();
      void loadTickets();
      if (selectedTicket && selectedTicket.id === escalatingTicket.id) {
        void handleOpenDetails(escalatingTicket.id);
      }
    } else {
      showToast(res.error || 'Failed to escalate ticket.');
    }
  };

  const handleStatusChange = async (ticket: Ticket, newStatus: TicketStatus) => {
    const res = await updateTicket(ticket.id, { status: newStatus });
    if (res.success) {
      showToast(`Status updated to ${newStatus}.`);
      void loadSummary();
      void loadTickets();
      if (selectedTicket && selectedTicket.id === ticket.id) {
        void handleOpenDetails(ticket.id);
      }
    } else {
      showToast(res.error || 'Failed to update status.');
    }
  };

  const handleOpenDetails = async (id: string) => {
    const full = await fetchTicketById(id);
    if (full) {
      setSelectedTicket(full);
    }
  };

  const handleAddComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTicket || !newComment.trim()) return;

    const res = await addTicketComment(selectedTicket.id, { comment: newComment.trim() });
    if (res.success) {
      setNewComment('');
      showToast('Note added.');
      void handleOpenDetails(selectedTicket.id);
    } else {
      showToast(res.error || 'Failed to add note.');
    }
  };

  const getPriorityBadge = (p: TicketPriority) => {
    switch (p) {
      case 'Critical':
        return 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300 border-rose-300';
      case 'High':
        return 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border-amber-300';
      case 'Medium':
        return 'bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300 border-blue-300';
      default:
        return 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 border-slate-300';
    }
  };

  const getStatusBadge = (s: TicketStatus) => {
    switch (s) {
      case 'Completed':
        return 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 border-emerald-300';
      case 'Escalated':
        return 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300 border-rose-300';
      case 'In Progress':
        return 'bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300 border-blue-300';
      default:
        return 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border-amber-300';
    }
  };

  const strings = UI_STRINGS.actionCenter.tickets;

  // The KPI figures show a spinner until the first summary arrives. A refresh keeps them on screen.
  const isSummaryFirstLoad = isLoadingSummary && !summary;

  return (
    <div className="space-y-4">
      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed bottom-6 right-6 z-50 px-4 py-2.5 bg-slate-900 text-white text-xs font-semibold rounded-xl shadow-xl border border-slate-700 animate-slide-up flex items-center gap-2">
          <CheckCircle2 size={15} className="text-emerald-400" />
          <span>{toastMessage}</span>
        </div>
      )}

      {/* KPI Summary Cards */}
      {summaryError && (
        <div role="alert" className="p-3 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 rounded-xl text-xs text-rose-800 dark:text-rose-200">
          {summaryError}
        </div>
      )}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        <div className="bg-sky-50/70 dark:bg-sky-950/30 border border-sky-200 dark:border-sky-800/60 rounded-xl p-3.5 shadow-xs">
          <div className="flex items-center justify-between text-sky-700 dark:text-sky-300 text-xs font-semibold">
            <span>{strings.total}</span>
            <TicketIcon size={16} />
          </div>
          <div className="mt-2 text-2xl font-black text-sky-900 dark:text-sky-100">
            <LoadingValue loading={isSummaryFirstLoad} size={LOADING_INDICATOR_SIZES.block}>
              {summary ? summary.total : UI_STRINGS.dataLoad.emptyCell}
            </LoadingValue>
          </div>
        </div>

        <div className="bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 rounded-xl p-3.5 shadow-xs">
          <div className="flex items-center justify-between text-amber-700 dark:text-amber-300 text-xs font-semibold">
            <span>{strings.pending}</span>
            <Clock size={16} />
          </div>
          <div className="mt-2 text-2xl font-black text-amber-900 dark:text-amber-100">
            <LoadingValue loading={isSummaryFirstLoad} size={LOADING_INDICATOR_SIZES.block}>
              {summary ? summary.pending : UI_STRINGS.dataLoad.emptyCell}
            </LoadingValue>
          </div>
        </div>

        <div className="bg-orange-50/70 dark:bg-orange-950/30 border border-orange-200 dark:border-orange-800/60 rounded-xl p-3.5 shadow-xs">
          <div className="flex items-center justify-between text-orange-700 dark:text-orange-300 text-xs font-semibold">
            <span>{strings.escalated}</span>
            <Flame size={16} />
          </div>
          <div className="mt-2 text-2xl font-black text-orange-900 dark:text-orange-100">
            <LoadingValue loading={isSummaryFirstLoad} size={LOADING_INDICATOR_SIZES.block}>
              {summary ? summary.escalated : UI_STRINGS.dataLoad.emptyCell}
            </LoadingValue>
          </div>
        </div>

        <div className="bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/60 rounded-xl p-3.5 shadow-xs">
          <div className="flex items-center justify-between text-emerald-700 dark:text-emerald-300 text-xs font-semibold">
            <span>{strings.completed}</span>
            <CheckCircle2 size={16} />
          </div>
          <div className="mt-2 text-2xl font-black text-emerald-900 dark:text-emerald-100">
            <LoadingValue loading={isSummaryFirstLoad} size={LOADING_INDICATOR_SIZES.block}>
              {summary ? summary.completed : UI_STRINGS.dataLoad.emptyCell}
            </LoadingValue>
          </div>
        </div>

        <div className="bg-rose-50/70 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800/60 rounded-xl p-3.5 shadow-xs col-span-2 sm:col-span-1">
          <div className="flex items-center justify-between text-rose-700 dark:text-rose-300 text-xs font-semibold">
            <span>{strings.critical}</span>
            <AlertCircle size={16} />
          </div>
          <div className="mt-2 text-2xl font-black text-rose-900 dark:text-rose-100">
            <LoadingValue loading={isSummaryFirstLoad} size={LOADING_INDICATOR_SIZES.block}>
              {summary ? summary.criticalCount : UI_STRINGS.dataLoad.emptyCell}
            </LoadingValue>
          </div>
        </div>
      </div>

      {/* Error Message Banner */}
      {errorMessage && (
        <div className="p-3 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 rounded-xl flex items-center gap-2 text-xs text-rose-800 dark:text-rose-200 animate-fade-in">
          <AlertTriangle size={15} className="text-rose-600 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* Control Bar: Filters, Search, Export, Create */}
      <div className="flex flex-nowrap items-center justify-between gap-2.5 p-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs w-full min-w-0 max-w-full box-border">
        <div className="flex items-center gap-2 flex-1 min-w-[200px] max-w-xl">
          <div className="relative flex-1">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" size={15} />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={strings.searchPlaceholder}
              className="w-full has-leading-icon has-trailing-icon pr-3 py-1.5 h-8 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-hidden focus:ring-1 focus:ring-indigo-500"
            />
          </div>

          <button
            type="button"
            onClick={() => setIsFilterOpen(!isFilterOpen)}
            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border transition-all ${isFilterOpen
                ? 'bg-indigo-50 text-indigo-700 border-indigo-300 dark:bg-indigo-950/50 dark:text-indigo-300'
                : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-50'
              }`}
          >
            <Filter size={13} />
            <span>Filter</span>
          </button>
        </div>

        <div className="flex items-center gap-2">
          <a
            href={getExportTicketsUrl({ search, status: statusFilter, priority: priorityFilter, category: categoryFilter })}
            download
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-700/50"
          >
            <Download size={13} />
            <span>Export</span>
          </a>

          <button
            type="button"
            onClick={() => {
              void loadSummary();
              void loadTickets();
            }}
            title="Refresh"
            className="p-1.5 text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-50"
          >
            <RefreshCw size={14} className={isLoading ? 'animate-spin' : ''} />
          </button>

          {/* Gear - Column Settings */}
          <button
            type="button"
            onClick={() => setShowTicketColumnSettings(true)}
            className="shrink-0 h-8 w-8 inline-flex items-center justify-center border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 rounded-lg text-slate-500 hover:text-indigo-600 hover:border-indigo-300 dark:hover:text-indigo-400 transition-colors cursor-pointer"
            title="Column Settings"
          >
            <Settings size={14} />
          </button>

          <button
            type="button"
            onClick={() => setIsCreateOpen(true)}
            className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg shadow-xs transition-all"
          >
            <Plus size={14} />
            <span>{strings.createTicket}</span>
          </button>
        </div>
      </div>

      {/* Filter Row Drawer (Expandable) */}
      {isFilterOpen && (
        <div className="p-3.5 bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700 rounded-xl grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-3 text-xs animate-fade-in">
          <div>
            <label className="block text-slate-500 font-semibold mb-1">Status</label>
            <select
              aria-label="Filter by Status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="w-full p-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
            >
              <option value="all">All Statuses</option>
              {TICKET_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-slate-500 font-semibold mb-1">Priority</label>
            <select
              aria-label="Filter by Priority"
              value={priorityFilter}
              onChange={(e) => setPriorityFilter(e.target.value)}
              className="w-full p-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
            >
              <option value="all">All Priorities</option>
              {TICKET_PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-slate-500 font-semibold mb-1">Category</label>
            <select
              aria-label="Filter by Category"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="w-full p-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
            >
              <option value="all">All Categories</option>
              {TICKET_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-slate-500 font-semibold mb-1">Project</label>
            <select
              aria-label="Filter by Project"
              value={projectFilter}
              onChange={(e) => setProjectFilter(e.target.value)}
              className="w-full p-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
            >
              <option value="all">All Projects</option>
              <option value="Project Falcon">Project Falcon</option>
              <option value="Project Orion">Project Orion</option>
              <option value="Project Titan">Project Titan</option>
              <option value="Enterprise Procurement Hub">Enterprise Procurement Hub</option>
            </select>
          </div>

          <div>
            <label className="block text-slate-500 font-semibold mb-1">From Date</label>
            <input
              type="date"
              aria-label="Filter From Date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              onClick={(e) => {
                try {
                  e.currentTarget.showPicker?.();
                } catch {
                  e.currentTarget.focus();
                }
              }}
              className="w-full p-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg cursor-pointer"
            />
          </div>

          <div>
            <label className="block text-slate-500 font-semibold mb-1">To Date</label>
            <input
              type="date"
              aria-label="Filter To Date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              onClick={(e) => {
                try {
                  e.currentTarget.showPicker?.();
                } catch {
                  e.currentTarget.focus();
                }
              }}
              className="w-full p-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg cursor-pointer"
            />
          </div>

          <div className="col-span-2 sm:col-span-4 md:col-span-6 flex justify-end">
            <button
              type="button"
              onClick={() => {
                setStatusFilter('all');
                setPriorityFilter('all');
                setCategoryFilter('all');
                setProjectFilter('all');
                setDateFrom('');
                setDateTo('');
                setSearch('');
              }}
              className="px-4 py-1.5 text-xs font-semibold text-slate-600 dark:text-slate-400 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-100"
            >
              Reset Filters
            </button>
          </div>
        </div>
      )}

      {/* Ticket Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-xs">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                {isColVisible('status') && (
                  <th
                    className="py-3 px-3.5 cursor-pointer select-none hover:text-slate-900 dark:hover:text-white"
                    onClick={() => handleTicketSort('status')}
                  >
                    Status
                    <TicketSortIcon field="status" />
                  </th>
                )}
                {isColVisible('ticket') && (
                  <th
                    className="py-3 px-3.5 cursor-pointer select-none hover:text-slate-900 dark:hover:text-white"
                    onClick={() => handleTicketSort('subject')}
                  >
                    Ticket ID & Subject
                    <TicketSortIcon field="subject" />
                  </th>
                )}
                {isColVisible('project') && <th className="py-3 px-3.5">Project</th>}
                {isColVisible('customer') && <th className="py-3 px-3.5">Customer</th>}
                {isColVisible('category') && <th className="py-3 px-3.5">Category</th>}
                {isColVisible('priority') && (
                  <th
                    className="py-3 px-3.5 cursor-pointer select-none hover:text-slate-900 dark:hover:text-white"
                    onClick={() => handleTicketSort('priority')}
                  >
                    Priority
                    <TicketSortIcon field="priority" />
                  </th>
                )}
                {isColVisible('assignedTo') && <th className="py-3 px-3.5">Assigned To</th>}
                {isColVisible('sla') && (
                  <th
                    className="py-3 px-3.5 cursor-pointer select-none hover:text-slate-900 dark:hover:text-white"
                    onClick={() => handleTicketSort('sla')}
                  >
                    SLA / Due
                    <TicketSortIcon field="sla" />
                  </th>
                )}
                {isColVisible('actions') && <th className="py-3 px-3.5 text-right">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
              {isLoading ? (
                <tr>
                  <td colSpan={9} className="py-12 text-center text-slate-500">
                    <RefreshCw className="w-5 h-5 animate-spin mx-auto mb-2 text-indigo-500" />
                    <span>Loading tickets...</span>
                  </td>
                </tr>
              ) : tickets.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-12 text-center text-slate-400">
                    <TicketIcon className="w-8 h-8 mx-auto mb-2 text-slate-300 dark:text-slate-700" />
                    {/* A failed load is not an empty result. The error banner above explains it, so the row shows a dash. */}
                    <p className="font-semibold text-slate-600 dark:text-slate-300">
                      {errorMessage ? UI_STRINGS.dataLoad.emptyCell : strings.noTicketsFound}
                    </p>
                  </td>
                </tr>
              ) : (
                sortedTickets.map((ticket) => (
                  <tr key={ticket.id} className="hover:bg-slate-50/60 dark:hover:bg-slate-800/30 transition-colors">
                    {isColVisible('status') && (
                      <td className="py-3 px-3.5 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border ${getStatusBadge(
                            ticket.status
                          )}`}
                        >
                          {ticket.status}
                        </span>
                      </td>
                    )}

                    {isColVisible('ticket') && (
                      <td className="py-3 px-3.5 min-w-[220px]">
                        <div className="font-semibold text-slate-900 dark:text-white line-clamp-1">{ticket.subject}</div>
                        <div className="text-[10px] text-slate-400 mt-0.5 flex items-center gap-1.5 font-mono">
                          <span>{ticket.ticket_number}</span>
                          {ticket.escalation_level ? (
                            <span className="text-rose-500 font-bold">L{ticket.escalation_level} Escalated</span>
                          ) : null}
                        </div>
                      </td>
                    )}

                    {isColVisible('project') && (
                      <td className="py-3 px-3.5 whitespace-nowrap text-slate-600 dark:text-slate-300 font-medium">
                        {ticket.project || EMPTY_VALUE}
                      </td>
                    )}

                    {isColVisible('customer') && (
                      <td className="py-3 px-3.5 whitespace-nowrap">
                        <div className="font-medium text-slate-900 dark:text-white">{ticket.customer_name || EMPTY_VALUE}</div>
                        <div className="text-[10px] text-slate-400">{ticket.customer_email || ''}</div>
                      </td>
                    )}

                    {isColVisible('category') && (
                      <td className="py-3 px-3.5 whitespace-nowrap">
                        <span className="px-2 py-0.5 text-[10px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 rounded-md">
                          {ticket.category || EMPTY_VALUE}
                        </span>
                      </td>
                    )}

                    {isColVisible('priority') && (
                      <td className="py-3 px-3.5 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border ${getPriorityBadge(
                            ticket.priority
                          )}`}
                        >
                          {ticket.priority}
                        </span>
                      </td>
                    )}

                    {isColVisible('assignedTo') && (
                      <td className="py-3 px-3.5 whitespace-nowrap text-slate-700 dark:text-slate-300 font-medium">
                        {ticket.assigned_to_name || UI_STRINGS.actionCenter.tasks.unassigned}
                      </td>
                    )}

                    {isColVisible('sla') && (
                      <td className="py-3 px-3.5 whitespace-nowrap text-[11px] text-slate-500">
                        <div>{ticket.due_date ? new Date(ticket.due_date).toLocaleDateString() : EMPTY_VALUE}</div>
                        <div className="text-[10px] text-slate-400">{ticket.sla_hours ? `${ticket.sla_hours}h SLA` : EMPTY_VALUE}</div>
                      </td>
                    )}

                    {isColVisible('actions') && (
                      <td className="py-3 px-3.5 whitespace-nowrap text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleOpenDetails(ticket.id)}
                            title="View Details"
                            className="p-1.5 text-slate-500 hover:text-indigo-600 dark:hover:text-indigo-400 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800"
                          >
                            <ExternalLink size={14} />
                          </button>

                          {ticket.status !== 'Completed' && (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setEscalatingTicket(ticket);
                                  setIsEscalateOpen(true);
                                }}
                                title="Escalate Ticket"
                                className="p-1.5 text-slate-500 hover:text-orange-600 rounded-md hover:bg-orange-50 dark:hover:bg-orange-950/40"
                              >
                                <Flame size={14} />
                              </button>

                              <button
                                type="button"
                                onClick={() => handleStatusChange(ticket, 'Completed')}
                                title="Mark as Completed"
                                className="p-1.5 text-slate-500 hover:text-emerald-600 rounded-md hover:bg-emerald-50 dark:hover:bg-emerald-950/40"
                              >
                                <CheckCircle2 size={14} />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* CREATE TICKET MODAL */}
      {isCreateOpen && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsCreateOpen(false);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs animate-fade-in"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-900 rounded-2xl max-w-lg w-full p-5 sm:p-6 shadow-2xl border border-slate-200 dark:border-slate-800 space-y-4"
          >
            <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
              <div className="flex items-center gap-2">
                <TicketIcon className="text-indigo-600" size={18} />
                <h3 className="font-bold text-slate-900 dark:text-white text-base">{strings.createTicket}</h3>
              </div>
              <button
                type="button"
                aria-label="Close create ticket modal"
                onClick={() => setIsCreateOpen(false)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleCreateSubmit} className="space-y-3.5 text-xs">
              <div>
                <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Subject *</label>
                <input
                  type="text"
                  value={newSubject}
                  onChange={(e) => setNewSubject(e.target.value)}
                  placeholder="e.g. Discrepancy in motor test certificates"
                  className="w-full p-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg focus:ring-1 focus:ring-indigo-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Priority</label>
                  <select
                    aria-label="Ticket Priority"
                    value={newPriority}
                    onChange={(e) => setNewPriority(e.target.value as TicketPriority)}
                    className="w-full p-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
                  >
                    {TICKET_PRIORITIES.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Category</label>
                  <select
                    aria-label="Ticket Category"
                    value={newCategory}
                    onChange={(e) => setNewCategory(e.target.value)}
                    className="w-full p-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
                  >
                    {TICKET_CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Project / Entity</label>
                <input
                  type="text"
                  value={newProject}
                  onChange={(e) => setNewProject(e.target.value)}
                  placeholder="e.g. Tata Steel Mechanical Spares"
                  className="w-full p-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Customer Name</label>
                  <input
                    type="text"
                    value={newCustomerName}
                    onChange={(e) => setNewCustomerName(e.target.value)}
                    placeholder="e.g. Tata Steel Ltd"
                    className="w-full p-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Customer Email</label>
                  <input
                    type="email"
                    value={newCustomerEmail}
                    onChange={(e) => setNewCustomerEmail(e.target.value)}
                    placeholder="buyer@tatasteel.com"
                    className="w-full p-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
                  />
                </div>
                <div>
                  <label htmlFor="ticket-create-phone" className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">{CREATE_TICKET_COPY.fields.customerPhone}</label>
                  <input
                    id="ticket-create-phone"
                    type="tel"
                    aria-label={CREATE_TICKET_COPY.fields.customerPhone}
                    value={newCustomerPhone}
                    onChange={(e) => setNewCustomerPhone(e.target.value)}
                    className="w-full p-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Assigned Executive</label>
                  <select
                    aria-label="Assigned Executive"
                    value={newAssignedToName}
                    onChange={(e) => setNewAssignedToName(e.target.value)}
                    className="w-full p-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
                  >
                    <option value="">{UI_STRINGS.actionCenter.tasks.selectAssignee}</option>
                    {staffMembers.map((member) => (
                      <option key={member.id} value={member.name}>
                        {member.name} ({member.role})
                      </option>
                    ))}
                  </select>
                  {staffError && <p className="mt-1 text-[11px] text-rose-600 dark:text-rose-400">{staffError}</p>}
                </div>
                <div>
                  <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">SLA (Hours)</label>
                  <input
                    type="number"
                    aria-label="SLA Hours"
                    value={newSlaHours}
                    onChange={(e) => setNewSlaHours(e.target.value)}
                    min={1}
                    className="w-full p-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
                  />
                </div>
              </div>

              <div>
                <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Description</label>
                <textarea
                  rows={3}
                  value={newDescription}
                  onChange={(e) => setNewDescription(e.target.value)}
                  placeholder="Detail the technical or commercial fault reported..."
                  className="w-full p-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsCreateOpen(false)}
                  className="px-4 py-2 font-semibold text-slate-600 hover:bg-slate-100 rounded-lg"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-4 py-2 font-bold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg shadow-xs"
                >
                  {isSubmitting ? 'Creating...' : strings.saveTicket}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ESCALATE MODAL */}
      {isEscalateOpen && escalatingTicket && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsEscalateOpen(false);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs animate-fade-in"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-900 rounded-2xl max-w-md w-full p-5 shadow-2xl border border-slate-200 dark:border-slate-800 space-y-4"
          >
            <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
              <div className="flex items-center gap-2">
                <Flame className="text-orange-500" size={18} />
                <h3 className="font-bold text-slate-900 dark:text-white text-base">{strings.escalateTitle}</h3>
              </div>
              <button
                type="button"
                aria-label="Close escalation modal"
                onClick={() => setIsEscalateOpen(false)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X size={18} />
              </button>
            </div>

            <p className="text-xs text-slate-500">
              Escalating <span className="font-mono font-bold text-slate-700 dark:text-slate-300">{escalatingTicket.ticket_number}</span> to a higher managerial level or specialist squad.
            </p>

            <form onSubmit={handleEscalateSubmit} className="space-y-3 text-xs">
              <div>
                <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Escalate To</label>
                <input
                  type="text"
                  aria-label="Escalate Target"
                  value={escalateTo}
                  onChange={(e) => setEscalateTo(e.target.value)}
                  className="w-full p-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>

              <div>
                <label className="block text-slate-700 dark:text-slate-300 font-semibold mb-1">Reason for Escalation *</label>
                <textarea
                  rows={3}
                  value={escalateReason}
                  onChange={(e) => setEscalateReason(e.target.value)}
                  placeholder="e.g. Critical SLA breach risk, supplier non-responsiveness..."
                  className="w-full p-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsEscalateOpen(false)}
                  className="px-3.5 py-1.5 font-semibold text-slate-600 hover:bg-slate-100 rounded-lg"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-4 py-1.5 font-bold text-white bg-orange-600 hover:bg-orange-700 rounded-lg shadow-xs"
                >
                  {isSubmitting ? 'Escalating...' : 'Confirm Escalation'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* VIEW DETAILS DRAWER */}
      {selectedTicket && (
        <div className="fixed inset-y-0 right-0 z-50 max-w-xl w-full bg-white dark:bg-slate-900 shadow-2xl border-l border-slate-200 dark:border-slate-800 flex flex-col animate-slide-left">
          <div className="flex items-center justify-between p-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40">
            <div>
              <div className="text-[11px] font-mono text-indigo-600 dark:text-indigo-400 font-bold">
                {selectedTicket.ticket_number}
              </div>
              <h3 className="font-bold text-slate-900 dark:text-white text-sm line-clamp-1">{selectedTicket.subject}</h3>
            </div>
            <button
              type="button"
              onClick={() => setSelectedTicket(null)}
              className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg"
            >
              <X size={18} />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-4 text-xs">
            {/* Quick Status Bar */}
            <div className="flex items-center justify-between p-3 bg-slate-50 dark:bg-slate-800/40 rounded-xl border border-slate-200 dark:border-slate-700">
              <div>
                <span className="text-[10px] text-slate-400 block uppercase font-bold">Current Status</span>
                <span className={`inline-block px-2.5 py-0.5 rounded-full text-xs font-bold mt-1 border ${getStatusBadge(selectedTicket.status)}`}>
                  {selectedTicket.status}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setIsCommModalOpen(true)}
                  className="px-2.5 py-1 font-bold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-950/60 dark:text-indigo-300 rounded-lg border border-indigo-300 flex items-center gap-1"
                >
                  <Send size={12} />
                  <span>Send SMS / Email</span>
                </button>
                {selectedTicket.status !== 'Completed' && (
                  <button
                    type="button"
                    onClick={() => handleStatusChange(selectedTicket, 'Completed')}
                    className="px-3 py-1 font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg shadow-xs"
                  >
                    Resolve Ticket
                  </button>
                )}
                {selectedTicket.status !== 'Escalated' && selectedTicket.status !== 'Completed' && (
                  <button
                    type="button"
                    onClick={() => {
                      setEscalatingTicket(selectedTicket);
                      setIsEscalateOpen(true);
                    }}
                    className="px-3 py-1 font-bold text-orange-700 bg-orange-100 hover:bg-orange-200 dark:bg-orange-950/60 dark:text-orange-300 rounded-lg border border-orange-300"
                  >
                    Escalate
                  </button>
                )}
              </div>
            </div>

            {/* Description */}
            <div className="space-y-1">
              <span className="text-slate-400 font-bold uppercase text-[10px]">Description</span>
              <p className="p-3 bg-slate-50 dark:bg-slate-800/40 rounded-lg text-slate-700 dark:text-slate-300 leading-relaxed">
                {selectedTicket.description || 'No description provided.'}
              </p>
            </div>

            {/* Meta Grid */}
            <div className="grid grid-cols-2 gap-2.5 p-3 bg-slate-50 dark:bg-slate-800/40 rounded-xl border border-slate-200 dark:border-slate-700">
              <div>
                <span className="text-slate-400 text-[10px] uppercase font-bold block">Customer</span>
                <span className="font-semibold text-slate-800 dark:text-slate-200">{selectedTicket.customer_name || EMPTY_VALUE}</span>
                <span className="block text-[11px] text-slate-400">{selectedTicket.customer_email}</span>
              </div>
              <div>
                <span className="text-slate-400 text-[10px] uppercase font-bold block">Assigned To</span>
                <span className="font-semibold text-slate-800 dark:text-slate-200">{selectedTicket.assigned_to_name || UI_STRINGS.actionCenter.tasks.unassigned}</span>
                <span className="block text-[11px] text-slate-400">{selectedTicket.assigned_team || EMPTY_VALUE}</span>
              </div>
              <div>
                <span className="text-slate-400 text-[10px] uppercase font-bold block">Category & Priority</span>
                <span className="font-semibold text-slate-800 dark:text-slate-200">{selectedTicket.category}</span>
                <span className="block text-[11px] text-slate-400">Priority: {selectedTicket.priority}</span>
              </div>
              <div>
                <span className="text-slate-400 text-[10px] uppercase font-bold block">SLA & Due Date</span>
                <span className="font-semibold text-slate-800 dark:text-slate-200">{selectedTicket.sla_hours ? `${selectedTicket.sla_hours} Hours` : EMPTY_VALUE}</span>
                <span className="block text-[11px] text-slate-400">
                  {selectedTicket.due_date ? new Date(selectedTicket.due_date).toLocaleString() : EMPTY_VALUE}
                </span>
              </div>
            </div>

            {/* Activities & Comments Audit Trail */}
            <div className="space-y-2 pt-2">
              <span className="text-slate-400 font-bold uppercase text-[10px]">Activity & Audit History</span>
              <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                {(selectedTicket.activities || []).map((act) => (
                  <div key={act.id} className="p-2.5 bg-slate-50 dark:bg-slate-800/40 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px]">
                    <div className="flex items-center justify-between font-semibold text-slate-700 dark:text-slate-300">
                      <span>{act.actor_name || EMPTY_VALUE}</span>
                      <span className="text-[10px] text-slate-400">{new Date(act.created_at).toLocaleString()}</span>
                    </div>
                    <p className="mt-1 text-slate-600 dark:text-slate-300">{act.comment}</p>
                  </div>
                ))}
              </div>

              {/* Add Comment Form */}
              <form onSubmit={handleAddComment} className="pt-2 flex gap-2">
                <input
                  type="text"
                  value={newComment}
                  onChange={(e) => setNewComment(e.target.value)}
                  placeholder="Add an internal note or investigation update..."
                  className="flex-1 p-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-xs"
                />
                <button
                  type="submit"
                  className="px-3 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg flex items-center gap-1 font-bold"
                >
                  <Send size={13} />
                  <span>Post</span>
                </button>
              </form>
            </div>
          </div>
        </div>
      )}
      <ColumnSettingsPopup
        isOpen={showTicketColumnSettings}
        onClose={() => setShowTicketColumnSettings(false)}
        columns={ticketColumns}
        onSave={(newCols) => {
          setTicketColumns(newCols);
          void saveUserPreference(TICKET_COL_PREF_KEY, newCols);
        }}
        onReset={() => {
          setTicketColumns(TICKET_DEFAULT_COLUMNS);
          void deleteUserPreference(TICKET_COL_PREF_KEY);
        }}
        title="Column Settings"
      />

      {isCommModalOpen && selectedTicket && (
        <ActionCenterComposeModal
          isOpen={isCommModalOpen}
          onClose={() => setIsCommModalOpen(false)}
          entityType="ticket"
          entityId={selectedTicket.id}
          defaultRecipientName={selectedTicket.customer_name || ''}
          defaultRecipientEmail={selectedTicket.customer_email || ''}
          defaultRecipientPhone={selectedTicket.customer_phone || ''}
          defaultSubject={`Ticket #${selectedTicket.ticket_number}: ${selectedTicket.subject}`}
        />
      )}
    </div>
  );
}

export { TicketsDashboard };


