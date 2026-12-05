'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '@/lib/store';
import { formatIndianDateTime, LOADING_INDICATOR_SIZES } from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { LoadingState, LoadingValue } from '@/app/components/LoadingIndicators';
import {
  ENTERPRISE_INQUIRY_NOTES_MAX_LENGTH,
  FORM_SCHEMAS,
  validateFormData,
} from '@/lib/validationSchemas';
import { logger } from '@/lib/logger';
import { authClient } from '@/lib/authClient';
import type {
  EnterpriseInquiry,
  EnterpriseInquiryFormData,
  EnterpriseInquiryStatus,
} from '@/lib/types';
import {
  Building2,
  Mail,
  Phone,
  Search,
  RefreshCw,
  Clock,
  CheckCircle2,
  AlertCircle,
  MessageCircle,
  FileText,
  UserCheck,
  ChevronRight,
  X,
  ExternalLink,
  Shield,
  Briefcase,
} from 'lucide-react';

function authHeaders(): Record<string, string> {
  const token = authClient.getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

const INITIAL_ADD_INQUIRY_FORM: EnterpriseInquiryFormData = {
  companyName: '',
  email: '',
  mobile: '',
  notes: '',
};

const STATUS_LABELS: Record<EnterpriseInquiryStatus, { label: string; badge: string; dot: string }> = {
  NEW: {
    label: 'New — Action Required',
    badge: 'bg-amber-100 dark:bg-amber-950/80 text-amber-800 dark:text-amber-200 border-amber-300 dark:border-amber-700/80',
    dot: 'bg-amber-500 animate-pulse',
  },
  CONTACTED: {
    label: 'Contacted',
    badge: 'bg-indigo-100 dark:bg-indigo-950/80 text-indigo-800 dark:text-indigo-200 border-indigo-300 dark:border-indigo-700/80',
    dot: 'bg-indigo-500',
  },
  IN_DISCUSSION: {
    label: 'In Discussion',
    badge: 'bg-sky-100 dark:bg-sky-950/80 text-sky-800 dark:text-sky-200 border-sky-300 dark:border-sky-700/80',
    dot: 'bg-sky-500',
  },
  CONTRACT_SIGNED: {
    label: 'Contract Signed',
    badge: 'bg-emerald-100 dark:bg-emerald-950/80 text-emerald-800 dark:text-emerald-200 border-emerald-300 dark:border-emerald-700/80',
    dot: 'bg-emerald-500',
  },
  CLOSED: {
    label: 'Closed / Inactive',
    badge: 'bg-slate-100 dark:bg-gray-800 text-slate-700 dark:text-gray-300 border-slate-200 dark:border-gray-700',
    dot: 'bg-slate-400',
  },
};

export default function EnterpriseInquiriesConsole() {
  const { showToast } = useApp();
  const showToastRef = useRef(showToast);

  const [inquiries, setInquiries] = useState<EnterpriseInquiry[]>([]);
  // The list is fetched on mount, so the first paint is already the loading state.
  const [loading, setLoading] = useState(true);
  // False until the list loads once, so the counts never show a zero that was not fetched.
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | EnterpriseInquiryStatus>('ALL');
  const [selectedInquiry, setSelectedInquiry] = useState<EnterpriseInquiry | null>(null);
  const [editingNotes, setEditingNotes] = useState('');
  const [savingNotes, setSavingNotes] = useState(false);
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [addForm, setAddForm] = useState<EnterpriseInquiryFormData>(INITIAL_ADD_INQUIRY_FORM);
  const [addFieldErrors, setAddFieldErrors] = useState<Record<string, string>>({});
  const [addSubmitError, setAddSubmitError] = useState('');
  const [addRequestKey, setAddRequestKey] = useState('');
  const [submittingAdd, setSubmittingAdd] = useState(false);

  useEffect(() => {
    showToastRef.current = showToast;
  }, [showToast]);

  const fetchInquiries = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/enterprise-inquiries?limit=100', { headers: authHeaders() });
      const json = await res.json();
      if (!res.ok || !json?.success || !Array.isArray(json.data)) {
        throw new Error('Enterprise inquiry list response was unsuccessful or malformed.');
      }
      const persisted = (json.data as EnterpriseInquiry[]).filter((item) => item && item.id);
      const sorted = persisted.sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
      setInquiries(sorted);
      setHasLoaded(true);
      setLoadError(false);
    } catch (error) {
      setLoadError(true);
      showToastRef.current(UI_STRINGS.enterpriseInquiry.loadErrorTitle, UI_STRINGS.enterpriseInquiry.loadErrorMessage, 'warning');
      logger.error('Database-backed enterprise inquiry list request failed', { error }, 'ENTERPRISE_INQUIRIES');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchInquiries();
  }, [fetchInquiries]);

  // Update status or notes on an inquiry
  const handleUpdateInquiry = async (
    id: string,
    updates: { status?: EnterpriseInquiryStatus; notes?: string }
  ) => {
    setSavingNotes(true);
    try {
      const res = await fetch(`/api/enterprise-inquiries/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify(updates),
      });
      const json = await res.json();
      if (!res.ok || !json?.success || !json.data) {
        throw new Error('Enterprise inquiry update was not confirmed by the database.');
      }
      setInquiries((previous) => previous.map((item) => {
        if (item.id !== id) return item;
        const merged = { ...item, ...json.data } as EnterpriseInquiry;
        if (selectedInquiry?.id === id) setSelectedInquiry(merged);
        return merged;
      }));
      showToast('Lead Updated', 'Enterprise inquiry details saved.', 'success');
    } catch (error) {
      showToast(UI_STRINGS.enterpriseInquiry.updateErrorTitle, UI_STRINGS.enterpriseInquiry.updateErrorMessage, 'warning');
      logger.error('Database-backed enterprise inquiry update failed', { error, inquiryId: id }, 'ENTERPRISE_INQUIRIES');
    } finally {
      setSavingNotes(false);
    }
  };

  const openAddModal = () => {
    setAddForm(INITIAL_ADD_INQUIRY_FORM);
    setAddFieldErrors({});
    setAddSubmitError('');
    setAddRequestKey('');
    setIsAddModalOpen(true);
  };

  const closeAddModal = () => {
    setIsAddModalOpen(false);
    setAddFieldErrors({});
    setAddSubmitError('');
  };

  const updateAddField = (field: keyof EnterpriseInquiryFormData, value: string) => {
    setAddForm((previous) => ({ ...previous, [field]: value }));
    setAddFieldErrors((previous) => {
      if (!previous[field]) return previous;
      const next = { ...previous };
      delete next[field];
      return next;
    });
    if (addSubmitError) setAddSubmitError('');
  };

  const handleAddInquirySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingAdd) return;

    const candidatePayload: EnterpriseInquiryFormData = {
      companyName: addForm.companyName.trim(),
      email: addForm.email.trim(),
      mobile: addForm.mobile.trim(),
      notes: addForm.notes.trim(),
    };
    const validation = validateFormData(FORM_SCHEMAS.enterpriseInquiry, { ...candidatePayload });
    if (!validation.isValid) {
      setAddFieldErrors(validation.fieldErrors);
      setAddSubmitError(UI_STRINGS.enterpriseInquiry.validationErrorSummary);
      return;
    }

    setAddFieldErrors({});
    setAddSubmitError('');
    setSubmittingAdd(true);
    const idempotencyKey = addRequestKey || crypto.randomUUID();
    setAddRequestKey(idempotencyKey);

    try {
      const res = await fetch('/api/enterprise-inquiries', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
          ...authHeaders(),
        },
        body: JSON.stringify({
          companyName: candidatePayload.companyName,
          email: candidatePayload.email,
          mobile: candidatePayload.mobile,
          ...(candidatePayload.notes ? { notes: candidatePayload.notes } : {}),
        }),
      });

      let json: {
        success?: boolean;
        error?: string;
        details?: Record<string, string>;
        data?: { id?: string };
      } | null = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }

      if (!res.ok || !json?.success || !json.data?.id) {
        if (json?.details && typeof json.details === 'object') {
          setAddFieldErrors(json.details);
        }
        const serverMessage =
          typeof json?.error === 'string' && json.error.trim()
            ? json.error
            : UI_STRINGS.enterpriseInquiry.manualCreateErrorMessage;
        setAddSubmitError(serverMessage);
        showToast(UI_STRINGS.enterpriseInquiry.manualCreateErrorTitle, serverMessage, 'warning');
        logger.error(
          'Database-backed manual enterprise inquiry creation failed',
          { status: res.status, error: serverMessage },
          'ENTERPRISE_INQUIRIES'
        );
        return;
      }

      setIsAddModalOpen(false);
      setAddForm(INITIAL_ADD_INQUIRY_FORM);
      setAddFieldErrors({});
      setAddSubmitError('');
      setAddRequestKey('');
      showToast(
        UI_STRINGS.enterpriseInquiry.manualCreateSuccessTitle,
        UI_STRINGS.enterpriseInquiry.manualCreateSuccessMessage,
        'success'
      );
      await fetchInquiries();
    } catch (error) {
      setAddSubmitError(UI_STRINGS.enterpriseInquiry.manualCreateErrorMessage);
      showToast(
        UI_STRINGS.enterpriseInquiry.manualCreateErrorTitle,
        UI_STRINGS.enterpriseInquiry.manualCreateErrorMessage,
        'warning'
      );
      logger.error('Database-backed manual enterprise inquiry creation failed', { error }, 'ENTERPRISE_INQUIRIES');
    } finally {
      setSubmittingAdd(false);
    }
  };

  // Metrics
  const totalCount = inquiries.length;
  const newCount = inquiries.filter((i) => i.status === 'NEW').length;
  const inDiscussionCount = inquiries.filter((i) => i.status === 'IN_DISCUSSION' || i.status === 'CONTACTED').length;
  const signedCount = inquiries.filter((i) => i.status === 'CONTRACT_SIGNED').length;

  // Counts show a spinner until the first list arrives and a dash if that load failed.
  // A refresh keeps the counts and the list already on screen.
  const isFirstLoad = loading && !hasLoaded;
  const renderCount = (count: number, size: number) => (
    <LoadingValue loading={isFirstLoad} size={size}>
      {hasLoaded ? count : UI_STRINGS.dataLoad.emptyCell}
    </LoadingValue>
  );

  // Filtered
  const filteredInquiries = useMemo(() => {
    return inquiries.filter((item) => {
      if (statusFilter !== 'ALL' && item.status !== statusFilter) {
        return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const matchesComp = item.companyName.toLowerCase().includes(q);
        const matchesEmail = item.email.toLowerCase().includes(q);
        const matchesMobile = item.mobile.toLowerCase().includes(q);
        const matchesNotes = (item.notes || '').toLowerCase().includes(q);
        if (!matchesComp && !matchesEmail && !matchesMobile && !matchesNotes) {
          return false;
        }
      }
      return true;
    });
  }, [inquiries, statusFilter, searchQuery]);

  // Clean phone number for tel/wa links
  const sanitizePhone = (phone: string) => phone.replace(/[^\d+]/g, '');

  return (
    <div className="space-y-4 animate-fade-in pb-10">
      {loadError && (
        <div role="alert" className="rounded-xl border border-rose-300 bg-rose-50 p-3 text-sm text-rose-900 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-100">
          {UI_STRINGS.enterpriseInquiry.loadErrorMessage}
        </div>
      )}
      {/* ── Top Actions ── */}
      <div className="flex items-center justify-end gap-2 pb-1">
        <button
          type="button"
          onClick={() => void fetchInquiries()}
          disabled={loading}
          className="btn btn-secondary text-xs px-3.5 py-2 flex items-center gap-2 rounded-xl"
        >
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          <span>{loading ? 'Refreshing...' : 'Refresh Leads'}</span>
        </button>
        <button
          type="button"
          onClick={openAddModal}
          className="btn btn-primary text-xs px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold shadow-sm flex items-center gap-1.5"
        >
          <span>{UI_STRINGS.enterpriseInquiry.addInquiryButton}</span>
        </button>
      </div>

      {/* ── KPI Stat Cards ── */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <div className="glass-panel p-3.5 sm:p-4 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900/70 shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-slate-500 dark:text-gray-400 uppercase tracking-wider">
              Total Inquiries
            </span>
            <div className="p-1.5 rounded-lg bg-indigo-50 dark:bg-indigo-950/40 text-indigo-600 dark:text-indigo-400">
              <Briefcase size={16} />
            </div>
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl sm:text-3xl font-black text-slate-900 dark:text-white">
              {renderCount(totalCount, LOADING_INDICATOR_SIZES.block)}
            </span>
            <span className="text-[10px] text-slate-500 dark:text-gray-400 font-semibold">
              submissions
            </span>
          </div>
        </div>

        <div className="glass-panel p-3.5 sm:p-4 rounded-xl border border-amber-300 dark:border-amber-800/60 bg-amber-50/40 dark:bg-amber-950/20 shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-amber-800 dark:text-amber-300 uppercase tracking-wider flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse" />
              New / Pending
            </span>
            <div className="p-1.5 rounded-lg bg-amber-100 dark:bg-amber-900/60 text-amber-700 dark:text-amber-300">
              <AlertCircle size={16} />
            </div>
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl sm:text-3xl font-black text-amber-900 dark:text-amber-100">
              {renderCount(newCount, LOADING_INDICATOR_SIZES.block)}
            </span>
            <span className="text-[10px] text-amber-700 dark:text-amber-300 font-semibold">
              need outreach
            </span>
          </div>
        </div>

        <div className="glass-panel p-3.5 sm:p-4 rounded-xl border border-sky-300 dark:border-sky-800/60 bg-sky-50/40 dark:bg-sky-950/20 shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-sky-800 dark:text-sky-300 uppercase tracking-wider">
              In Discussion
            </span>
            <div className="p-1.5 rounded-lg bg-sky-100 dark:bg-sky-900/60 text-sky-700 dark:text-sky-300">
              <UserCheck size={16} />
            </div>
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl sm:text-3xl font-black text-sky-900 dark:text-sky-100">
              {renderCount(inDiscussionCount, LOADING_INDICATOR_SIZES.block)}
            </span>
            <span className="text-[10px] text-sky-700 dark:text-sky-300 font-semibold">
              in talks
            </span>
          </div>
        </div>

        <div className="glass-panel p-3.5 sm:p-4 rounded-xl border border-emerald-300 dark:border-emerald-800/60 bg-emerald-50/40 dark:bg-emerald-950/20 shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-emerald-800 dark:text-emerald-300 uppercase tracking-wider">
              Contracts Signed
            </span>
            <div className="p-1.5 rounded-lg bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300">
              <CheckCircle2 size={16} />
            </div>
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl sm:text-3xl font-black text-emerald-900 dark:text-emerald-100">
              {renderCount(signedCount, LOADING_INDICATOR_SIZES.block)}
            </span>
            <span className="text-[10px] text-emerald-700 dark:text-emerald-300 font-semibold">
              converted
            </span>
          </div>
        </div>
      </div>

      {/* ── Filters & Search Bar ── */}
      <div className="glass-panel p-3 sm:p-4 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900/80 shadow-xs space-y-3">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          {/* Status Tabs */}
          <div className="flex items-center p-1 rounded-xl bg-slate-100 dark:bg-gray-800/90 border border-slate-200/80 dark:border-gray-700/80 shadow-inner self-start sm:self-auto overflow-x-auto max-w-full">
            <button
              type="button"
              onClick={() => setStatusFilter('ALL')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 whitespace-nowrap ${
                statusFilter === 'ALL'
                  ? 'bg-white dark:bg-gray-900 text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-500 hover:text-slate-900 dark:text-gray-400 dark:hover:text-white'
              }`}
            >
              <span>All Leads</span>
              <span className="px-1.5 py-0.2 rounded-full text-[10px] font-mono bg-slate-200 dark:bg-gray-700">
                {renderCount(totalCount, LOADING_INDICATOR_SIZES.syncing)}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setStatusFilter('NEW')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 whitespace-nowrap ${
                statusFilter === 'NEW'
                  ? 'bg-amber-500 text-white shadow-xs'
                  : 'text-amber-700 hover:text-amber-900 dark:text-amber-400 dark:hover:text-amber-200'
              }`}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
              <span>New</span>
              <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono ${
                statusFilter === 'NEW' ? 'bg-amber-600 text-white' : 'bg-amber-100 dark:bg-amber-900/60'
              }`}>
                {renderCount(newCount, LOADING_INDICATOR_SIZES.syncing)}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setStatusFilter('IN_DISCUSSION')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 whitespace-nowrap ${
                statusFilter === 'IN_DISCUSSION'
                  ? 'bg-sky-600 text-white shadow-xs'
                  : 'text-sky-700 hover:text-sky-900 dark:text-sky-400 dark:hover:text-sky-200'
              }`}
            >
              <span>In Discussion</span>
            </button>
            <button
              type="button"
              onClick={() => setStatusFilter('CONTRACT_SIGNED')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 whitespace-nowrap ${
                statusFilter === 'CONTRACT_SIGNED'
                  ? 'bg-emerald-600 text-white shadow-xs'
                  : 'text-emerald-700 hover:text-emerald-900 dark:text-emerald-400 dark:hover:text-emerald-200'
              }`}
            >
              <span>Signed</span>
              <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono ${
                statusFilter === 'CONTRACT_SIGNED' ? 'bg-emerald-700 text-white' : 'bg-emerald-100 dark:bg-emerald-900/60'
              }`}>
                {renderCount(signedCount, LOADING_INDICATOR_SIZES.syncing)}
              </span>
            </button>
          </div>

          {/* Search Input */}
          <div className="relative flex-1 max-w-md">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search by company name, email, or phone..."
              className="w-full pl-9 pr-8 py-2 text-xs rounded-xl border border-slate-200 dark:border-gray-700 bg-slate-50 dark:bg-gray-800/80 text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-gray-200"
              >
                <X size={14} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* ── Leads List / Table ── */}
      <div className="glass-panel rounded-2xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900/80 shadow-xs overflow-hidden">
        {isFirstLoad ? (
          <LoadingState message={UI_STRINGS.loadingStates.messages.inquiries} />
        ) : filteredInquiries.length === 0 ? (
          <div className="text-center py-16 px-4 space-y-3">
            <div className="w-12 h-12 rounded-full bg-slate-100 dark:bg-gray-800 text-slate-400 mx-auto flex items-center justify-center">
              <Building2 size={24} />
            </div>
            <h3 className="text-sm font-bold text-slate-800 dark:text-gray-200">
              No Enterprise Contract Inquiries Found
            </h3>
            <p className="text-xs text-slate-500 dark:text-gray-400 max-w-sm mx-auto leading-relaxed">
              {searchQuery
                ? `No enterprise inquiries match "${searchQuery}". Try clearing your search.`
                : 'When buyers click "Contact Us" on the Enterprise Contracts banner in the Subscription Center, their contact submissions will appear right here.'}
            </p>
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="btn btn-secondary text-xs px-4 py-1.5 rounded-lg"
              >
                Clear Search
              </button>
            )}
          </div>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-gray-800">
            {filteredInquiries.map((inq) => {
              const statusCfg = STATUS_LABELS[inq.status] || STATUS_LABELS.NEW;
              return (
                <div
                  key={inq.id}
                  className="p-4 sm:p-5 transition-all hover:bg-slate-50/80 dark:hover:bg-gray-800/40 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
                >
                  {/* Left Column: Company & Contact Information */}
                  <div className="space-y-2 min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      {/* Status Badge */}
                      <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider border flex items-center gap-1.5 ${statusCfg.badge}`}>
                        <span className={`w-1.5 h-1.5 rounded-full ${statusCfg.dot}`} />
                        {statusCfg.label}
                      </span>

                      {/* Submission Timestamp */}
                      <span className="text-[11px] text-slate-400 dark:text-gray-500 flex items-center gap-1">
                        <Clock size={11} />
                        {inq.createdAt ? formatIndianDateTime(inq.createdAt) : UI_STRINGS.dataLoad.emptyCell}
                      </span>
                    </div>

                    {/* Company Name */}
                    <div className="flex items-center gap-2">
                      <div className="p-2 rounded-lg bg-indigo-50 dark:bg-indigo-950/40 text-indigo-600 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-800/60 shrink-0">
                        <Building2 size={16} />
                      </div>
                      <div>
                        <h3 className="text-base font-black text-slate-900 dark:text-white tracking-tight">
                          {inq.companyName}
                        </h3>
                      </div>
                    </div>

                    {/* Contact Details Grid */}
                    <div className="flex flex-wrap items-center gap-3 sm:gap-5 text-xs text-slate-600 dark:text-gray-300">
                      {/* Email */}
                      <a
                        href={`mailto:${inq.email}?subject=Enterprise%20Contract%20Inquiry%20-%20Procucev`}
                        className="flex items-center gap-1.5 hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors"
                      >
                        <Mail size={13} className="text-slate-400 shrink-0" />
                        <span className="font-semibold">{inq.email}</span>
                      </a>

                      {/* Phone */}
                      <a
                        href={`tel:${sanitizePhone(inq.mobile)}`}
                        className="flex items-center gap-1.5 hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors"
                      >
                        <Phone size={13} className="text-slate-400 shrink-0" />
                        <span className="font-mono font-semibold">{inq.mobile}</span>
                      </a>

                      {/* WhatsApp Direct */}
                      <a
                        href={`https://wa.me/${sanitizePhone(inq.mobile)}?text=Hi%20${encodeURIComponent(inq.companyName)}%2C%20thank%20you%20for%20your%20interest%20in%20Procucev%20Enterprise%20Contracts.`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex items-center gap-1 text-emerald-600 dark:text-emerald-400 hover:underline font-semibold"
                      >
                        <MessageCircle size={13} />
                        <span>WhatsApp Chat</span>
                      </a>
                    </div>

                    {/* Notes preview if any */}
                    {inq.notes && (
                      <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-gray-800/60 border border-slate-200/80 dark:border-gray-700/60 text-xs text-slate-700 dark:text-gray-300">
                        <span className="font-bold text-slate-900 dark:text-white">Internal Notes: </span>
                        <span>{inq.notes}</span>
                      </div>
                    )}
                  </div>

                  {/* Right Column: Actions */}
                  <div className="flex sm:flex-row lg:flex-col items-stretch sm:items-center lg:items-end justify-end gap-2 shrink-0">
                    {/* Status quick select */}
                    <select
                      value={inq.status}
                      onChange={(e) =>
                        handleUpdateInquiry(inq.id, {
                          status: e.target.value as EnterpriseInquiryStatus,
                        })
                      }
                      className="px-2.5 py-1.5 text-xs rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-800 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-indigo-500 font-bold"
                    >
                      <option value="NEW">New Lead</option>
                      <option value="CONTACTED">Contacted</option>
                      <option value="IN_DISCUSSION">In Discussion</option>
                      <option value="CONTRACT_SIGNED">Contract Signed</option>
                      <option value="CLOSED">Closed</option>
                    </select>

                    <button
                      type="button"
                      onClick={() => {
                        setSelectedInquiry(inq);
                        setEditingNotes(inq.notes || '');
                      }}
                      className="btn btn-secondary text-xs px-3.5 py-2 rounded-xl flex items-center justify-center gap-1.5"
                    >
                      <FileText size={13} />
                      <span>Manage & Notes</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* ═══════════════════════════════════════════════════════════════ */}
      {/* LEAD DETAILS & NOTES MODAL */}
      {/* ═══════════════════════════════════════════════════════════════ */}
      {selectedInquiry && (
        <div className="modal-overlay">
          <div className="modal-content max-w-lg p-5 sm:p-6 bg-white dark:bg-gray-900 text-slate-900 dark:text-white rounded-2xl shadow-2xl border border-slate-200 dark:border-gray-800 animate-fade-in relative space-y-4">
            {/* Header */}
            <div className="flex items-start justify-between pb-3 border-b border-slate-200 dark:border-gray-800 gap-3">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-800/60">
                  <Building2 size={18} />
                </div>
                <div>
                  <h3 className="text-base font-black text-slate-900 dark:text-white">
                    {selectedInquiry.companyName}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-gray-400">
                    Enterprise Contracts Inquiry Details
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setSelectedInquiry(null)}
                className="text-slate-400 hover:text-slate-900 dark:hover:text-white p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-gray-800 transition-colors"
                aria-label="Close"
              >
                <X size={18} />
              </button>
            </div>

            {/* Quick Contact Buttons */}
            <div className="grid grid-cols-3 gap-2">
              <a
                href={`tel:${sanitizePhone(selectedInquiry.mobile)}`}
                className="p-2.5 rounded-xl border border-slate-200 dark:border-gray-700 bg-slate-50 dark:bg-gray-800/60 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 text-center flex flex-col items-center gap-1 transition-all"
              >
                <Phone size={16} className="text-indigo-600 dark:text-indigo-400" />
                <span className="text-[11px] font-bold">Call Now</span>
              </a>

              <a
                href={`https://wa.me/${sanitizePhone(selectedInquiry.mobile)}?text=Hi%20${encodeURIComponent(selectedInquiry.companyName)}%2C%20thank%20you%20for%20your%20interest%20in%20Procucev%20Enterprise%20Contracts.`}
                target="_blank"
                rel="noopener noreferrer"
                className="p-2.5 rounded-xl border border-slate-200 dark:border-gray-700 bg-slate-50 dark:bg-gray-800/60 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 text-center flex flex-col items-center gap-1 transition-all"
              >
                <MessageCircle size={16} className="text-emerald-600 dark:text-emerald-400" />
                <span className="text-[11px] font-bold">WhatsApp</span>
              </a>

              <a
                href={`mailto:${selectedInquiry.email}?subject=Procucev%20Enterprise%20Contracts%20-%20Discussion`}
                className="p-2.5 rounded-xl border border-slate-200 dark:border-gray-700 bg-slate-50 dark:bg-gray-800/60 hover:bg-sky-50 dark:hover:bg-sky-950/40 text-center flex flex-col items-center gap-1 transition-all"
              >
                <Mail size={16} className="text-sky-600 dark:text-sky-400" />
                <span className="text-[11px] font-bold">Send Email</span>
              </a>
            </div>

            {/* Information Grid */}
            <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-gray-800/60 border border-slate-200/80 dark:border-gray-700/60 space-y-2 text-xs">
              <div className="flex justify-between">
                <span className="text-slate-500 dark:text-gray-400 font-bold">Email ID:</span>
                <span className="font-semibold text-slate-900 dark:text-white">{selectedInquiry.email}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 dark:text-gray-400 font-bold">Mobile Number:</span>
                <span className="font-mono font-semibold text-slate-900 dark:text-white">{selectedInquiry.mobile}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 dark:text-gray-400 font-bold">Received At:</span>
                <span className="text-slate-700 dark:text-gray-300">
                  {selectedInquiry.createdAt ? formatIndianDateTime(selectedInquiry.createdAt) : UI_STRINGS.dataLoad.emptyCell}
                </span>
              </div>
              {selectedInquiry.contactedBy && (
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-gray-400 font-bold">Last Handled By:</span>
                  <span className="text-slate-700 dark:text-gray-300">{selectedInquiry.contactedBy}</span>
                </div>
              )}
            </div>

            {/* Status Selector */}
            <div className="space-y-1.5">
              <label htmlFor="modal-status-select" className="block text-xs font-bold text-slate-700 dark:text-gray-300">
                Lead Status:
              </label>
              <select
                id="modal-status-select"
                value={selectedInquiry.status}
                onChange={(e) =>
                  handleUpdateInquiry(selectedInquiry.id, {
                    status: e.target.value as EnterpriseInquiryStatus,
                  })
                }
                className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 dark:border-gray-700 bg-slate-50 dark:bg-gray-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500 font-bold"
              >
                <option value="NEW">New Lead (Needs Action)</option>
                <option value="CONTACTED">Contacted</option>
                <option value="IN_DISCUSSION">In Discussion / Proposal Shared</option>
                <option value="CONTRACT_SIGNED">Contract Signed (Closed Won)</option>
                <option value="CLOSED">Closed / Inactive</option>
              </select>
            </div>

            {/* Follow-up Notes */}
            <div className="space-y-1.5">
              <label htmlFor="modal-notes-textarea" className="block text-xs font-bold text-slate-700 dark:text-gray-300">
                Category Manager Notes:
              </label>
              <textarea
                id="modal-notes-textarea"
                rows={3}
                value={editingNotes}
                onChange={(e) => setEditingNotes(e.target.value)}
                placeholder="Add conversation notes, agreed SLA discount terms, or follow-up schedule..."
                className="w-full p-3 text-xs rounded-xl border border-slate-200 dark:border-gray-700 bg-slate-50 dark:bg-gray-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>

            {/* Modal Actions */}
            <div className="pt-2 flex items-center justify-end gap-2 border-t border-slate-100 dark:border-gray-800">
              <button
                type="button"
                onClick={() => setSelectedInquiry(null)}
                className="btn btn-secondary text-xs px-4 py-2 rounded-xl"
              >
                Close
              </button>
              <button
                type="button"
                disabled={savingNotes}
                onClick={() =>
                  handleUpdateInquiry(selectedInquiry.id, {
                    notes: editingNotes.trim(),
                  })
                }
                className="btn btn-primary text-xs px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold shadow-sm"
              >
                {savingNotes ? 'Saving...' : 'Save Notes'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ═══════════════════════════════════════════════════════════════ */}
      {/* ADD ENTERPRISE INQUIRY MODAL */}
      {/* ═══════════════════════════════════════════════════════════════ */}
      {isAddModalOpen && (
        <div className="modal-overlay">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="add-inquiry-modal-title"
            className="modal-content max-w-lg p-5 sm:p-6 bg-white dark:bg-gray-900 text-slate-900 dark:text-white rounded-2xl shadow-2xl border border-slate-200 dark:border-gray-800 animate-fade-in relative space-y-4"
          >
            {/* Header */}
            <div className="flex items-start justify-between pb-3 border-b border-slate-200 dark:border-gray-800 gap-3">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-800/60">
                  <Building2 size={18} />
                </div>
                <div>
                  <h3 id="add-inquiry-modal-title" className="text-base font-black text-slate-900 dark:text-white">
                    {UI_STRINGS.enterpriseInquiry.addModalTitle}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-gray-400">
                    {UI_STRINGS.enterpriseInquiry.addModalSubtitle}
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={closeAddModal}
                disabled={submittingAdd}
                className="text-slate-400 hover:text-slate-900 dark:hover:text-white p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-gray-800 transition-colors disabled:opacity-50"
                aria-label={UI_STRINGS.enterpriseInquiry.closeModalAriaLabel}
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={(e) => void handleAddInquirySubmit(e)} noValidate className="space-y-4">
              {addSubmitError && (
                <div
                  role="alert"
                  className="rounded-xl border border-rose-300 bg-rose-50 p-3 text-xs text-rose-900 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-100"
                >
                  {addSubmitError}
                </div>
              )}

              <div className="space-y-1.5">
                <label
                  htmlFor="add-inquiry-company-name"
                  className="block text-xs font-bold text-slate-700 dark:text-gray-300"
                >
                  {UI_STRINGS.enterpriseInquiry.companyNameLabel} <span className="text-rose-500">*</span>
                </label>
                <input
                  id="add-inquiry-company-name"
                  type="text"
                  value={addForm.companyName}
                  onChange={(e) => updateAddField('companyName', e.target.value)}
                  placeholder={UI_STRINGS.enterpriseInquiry.companyNamePlaceholder}
                  aria-invalid={Boolean(addFieldErrors.companyName)}
                  className={`w-full px-3 py-2 text-xs rounded-xl border bg-slate-50 dark:bg-gray-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 ${
                    addFieldErrors.companyName
                      ? 'border-rose-400 dark:border-rose-500 focus:ring-rose-500'
                      : 'border-slate-200 dark:border-gray-700 focus:ring-indigo-500'
                  }`}
                />
                {addFieldErrors.companyName && (
                  <p className="text-[11px] font-semibold text-rose-600 dark:text-rose-400">
                    {addFieldErrors.companyName}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="add-inquiry-email"
                  className="block text-xs font-bold text-slate-700 dark:text-gray-300"
                >
                  {UI_STRINGS.enterpriseInquiry.emailLabel} <span className="text-rose-500">*</span>
                </label>
                <input
                  id="add-inquiry-email"
                  type="email"
                  value={addForm.email}
                  onChange={(e) => updateAddField('email', e.target.value)}
                  placeholder={UI_STRINGS.enterpriseInquiry.emailPlaceholder}
                  aria-invalid={Boolean(addFieldErrors.email)}
                  className={`w-full px-3 py-2 text-xs rounded-xl border bg-slate-50 dark:bg-gray-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 ${
                    addFieldErrors.email
                      ? 'border-rose-400 dark:border-rose-500 focus:ring-rose-500'
                      : 'border-slate-200 dark:border-gray-700 focus:ring-indigo-500'
                  }`}
                />
                {addFieldErrors.email && (
                  <p className="text-[11px] font-semibold text-rose-600 dark:text-rose-400">
                    {addFieldErrors.email}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="add-inquiry-mobile"
                  className="block text-xs font-bold text-slate-700 dark:text-gray-300"
                >
                  {UI_STRINGS.enterpriseInquiry.mobileLabel} <span className="text-rose-500">*</span>
                </label>
                <input
                  id="add-inquiry-mobile"
                  type="tel"
                  value={addForm.mobile}
                  onChange={(e) => updateAddField('mobile', e.target.value)}
                  placeholder={UI_STRINGS.enterpriseInquiry.mobilePlaceholder}
                  aria-invalid={Boolean(addFieldErrors.mobile)}
                  className={`w-full px-3 py-2 text-xs rounded-xl border bg-slate-50 dark:bg-gray-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 ${
                    addFieldErrors.mobile
                      ? 'border-rose-400 dark:border-rose-500 focus:ring-rose-500'
                      : 'border-slate-200 dark:border-gray-700 focus:ring-indigo-500'
                  }`}
                />
                {addFieldErrors.mobile && (
                  <p className="text-[11px] font-semibold text-rose-600 dark:text-rose-400">
                    {addFieldErrors.mobile}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label
                    htmlFor="add-inquiry-notes"
                    className="block text-xs font-bold text-slate-700 dark:text-gray-300"
                  >
                    {UI_STRINGS.enterpriseInquiry.notesLabel}{' '}
                    <span className="font-normal text-slate-400 dark:text-gray-500">
                      ({UI_STRINGS.enterpriseInquiry.notesOptionalLabel})
                    </span>
                  </label>
                  <span className="text-[11px] font-mono text-slate-400 dark:text-gray-500">
                    {formatString(UI_STRINGS.enterpriseInquiry.notesCharCount, {
                      count: addForm.notes.length,
                      max: ENTERPRISE_INQUIRY_NOTES_MAX_LENGTH,
                    })}
                  </span>
                </div>
                <textarea
                  id="add-inquiry-notes"
                  rows={3}
                  value={addForm.notes}
                  onChange={(e) => updateAddField('notes', e.target.value)}
                  placeholder={UI_STRINGS.enterpriseInquiry.notesPlaceholder}
                  aria-invalid={Boolean(addFieldErrors.notes)}
                  className={`w-full p-3 text-xs rounded-xl border bg-slate-50 dark:bg-gray-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 ${
                    addFieldErrors.notes
                      ? 'border-rose-400 dark:border-rose-500 focus:ring-rose-500'
                      : 'border-slate-200 dark:border-gray-700 focus:ring-indigo-500'
                  }`}
                />
                {addFieldErrors.notes && (
                  <p className="text-[11px] font-semibold text-rose-600 dark:text-rose-400">
                    {addFieldErrors.notes}
                  </p>
                )}
              </div>

              {/* Modal Actions */}
              <div className="pt-2 flex items-center justify-end gap-2 border-t border-slate-100 dark:border-gray-800">
                <button
                  type="button"
                  onClick={closeAddModal}
                  disabled={submittingAdd}
                  className="btn btn-secondary text-xs px-4 py-2 rounded-xl disabled:opacity-50"
                >
                  {UI_STRINGS.enterpriseInquiry.cancelButton}
                </button>
                <button
                  type="submit"
                  disabled={submittingAdd}
                  className="btn btn-primary text-xs px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold shadow-sm disabled:opacity-60"
                >
                  {submittingAdd
                    ? UI_STRINGS.enterpriseInquiry.submittingButton
                    : UI_STRINGS.enterpriseInquiry.submitButton}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
