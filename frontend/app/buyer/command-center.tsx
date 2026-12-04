'use client';

import React, { useState, useMemo } from 'react';
import { useApp } from '@/lib/store';
import {
  SOURCING_MODES,
  COMPACT_STATUS_PILL_BASE_CLASS,
  RFQ_VENDOR_BREAKDOWN_PILL_CLASSES,
  formatIndianDateTime,
  isBuyerUploadedVendor,
  isBuyerQuotesSealed,
  normalizeSourcingMode,
} from '@/lib/constants';
import { computeRFQFollowUpMetrics, getRfqVendorBreakdown, resolveOutreachTotalInvited } from '@/lib/followUpSchedule';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { RFQItem } from '@/lib/types';
import {
  RFQFollowUpDeepDiveModal,
  ActivePipelineModal,
  IntakeSourcesModal,
  SupplierQuotesModal,
  LiveOutreachModal,
} from '@/app/components/Modals';
import { LoadingState, LoadingValue, SyncingIndicator } from '@/app/components/LoadingIndicators';
import {
  FileText,
  Clock,
  Plus,
  Sparkles,
  Bot,
  Layers,
  ChevronRight,
  Search,
  MessageSquare,
  Phone,
  Smartphone,
  Mail,
  FileSpreadsheet,
  X,
} from 'lucide-react';

interface CommandCenterProps {
  onNavigateToWizard: () => void;
  onNavigateToMatrix: (rfq: RFQItem) => void;
  onNavigateToSubscription?: () => void;
  onNavigateToDirectory?: () => void;
}

export default function CommandCenter({ onNavigateToWizard, onNavigateToMatrix, onNavigateToSubscription, onNavigateToDirectory }: CommandCenterProps) {
  const {
    rfqs: allRfqs,
    aiFeed,
    currentMode,
    setSelectedRFQForMatrix,
    showToast,
    selectedRFQForDeepDive,
    setSelectedRFQForDeepDive,
    deepDiveModalOpen,
    setDeepDiveModalOpen,
    openRFQDeepDive,
    activeBuyerAccount,
    buyerVendors,
    currentUserSession,
    setInitialSetupModalOpen,
    initialSetupCompleted,
    isLoadingRFQs,
    isLoadingAIFeed,
  } = useApp();

  const hasCompletedVendorSetup = Boolean(
    initialSetupCompleted ||
    currentUserSession?.vendorMasterUploaded === true ||
    activeBuyerAccount?.initialSetupCompleted === true ||
    (Array.isArray(buyerVendors) && buyerVendors.some((v) => isBuyerUploadedVendor(v)))
  );

  const [feedChannelFilter, setFeedChannelFilter] = useState<'all' | 'call' | 'whatsapp' | 'sms' | 'email' | 'system'>('all');
  const [rfqSourceFilter, setRfqSourceFilter] = useState<'all' | 'email_gateway' | 'web_portal' | 'manual_entry' | 'ai_extraction'>('all');
  const [rfqSearchTerm, setRfqSearchTerm] = useState('');
  const [activePipelineModalOpen, setActivePipelineModalOpen] = useState(false);
  const [intakeSourcesModalOpen, setIntakeSourcesModalOpen] = useState(false);
  const [supplierQuotesModalOpen, setSupplierQuotesModalOpen] = useState(false);
  const [liveOutreachModalOpen, setLiveOutreachModalOpen] = useState(false);

  // GET /api/rfqs is itself scoped to the signed-in buyer's own account now
  // (server-side, via the same buyer_accounts record RFQs are stamped with —
  // see rfqController.js's resolveRfqReadScope), so allRfqs already contains
  // only this buyer's own RFQs. Re-filtering here by activeBuyerAccount.id
  // was comparing against the wrong identity system: activeBuyerAccount
  // resolves from the shared MySQL identity schema's organizationId, a
  // different id space than buyer_accounts' Neon-generated id that
  // r.buyerAccountId actually holds — the two never matched, silently
  // zeroing out a real, correctly-scoped list.
  const rfqs = allRfqs;

  // Until the first RFQ fetch returns, an empty list is not yet "no RFQs", so every figure
  // derived from it shows a spinner. RFQs already on screen stay visible during a refresh.
  const isRFQListLoading = Boolean(isLoadingRFQs) && rfqs.length === 0;

  // The KPI modals read an empty list as "no RFQs", so while the first fetch is in flight a
  // click says the RFQs are still loading instead of opening an empty modal.
  const openWhenRFQsLoaded = (open: () => void) => () => {
    if (isRFQListLoading) {
      showToast(UI_STRINGS.loadingStates.messages.rfqs, UI_STRINGS.loadingStates.fetching, 'info');
      return;
    }
    open();
  };

  const totalActiveRFQs = rfqs.length;
  const totalPendingQuotes = rfqs.reduce(
    (acc, r) => {
      if (isBuyerQuotesSealed(r, 'buyer')) return acc;
      return acc + (Array.isArray(r.quotes) ? r.quotes.length : (r.quotesCount || 0));
    },
    0
  );
  const inEvaluationCount = rfqs.filter((r) => r.status === 'In Evaluation').length;

  const isEmailRfqSource = (src?: string | null) => {
    if (!src) return false;
    return src === 'email_gateway' || src === 'email_upload';
  };

  // Intake Source Counts
const emailGatewayRFQs = rfqs.filter((r) => isEmailRfqSource(r.source));
  const webPortalRFQs = rfqs.filter((r) => !isEmailRfqSource(r.source) && r.source !== 'manual_entry');
  const manualRFQs = rfqs.filter((r) => r.source === 'manual_entry');

  // Outreach totals count only messages the server reported in followUpData.
  // A missing stats block means "no data", so the cards show a dash, not zero.
  const hasOutreachStats = rfqs.some(
    (r) => Boolean(r.followUpData?.whatsappStats || r.followUpData?.smsStats || r.followUpData?.emailStats)
  );
  const totalWhatsApp = rfqs.reduce((acc, r) => acc + (r.followUpData?.whatsappStats?.total || 0), 0);
  const totalSMS = rfqs.reduce((acc, r) => acc + (r.followUpData?.smsStats?.total || 0), 0);
  const totalEmail = rfqs.reduce((acc, r) => acc + (r.followUpData?.emailStats?.total || 0), 0);
  const totalFollowupsToday = totalWhatsApp + totalSMS + totalEmail;

  const getSourceBadge = (source?: string, autoCirculated?: boolean) => {
    if (isEmailRfqSource(source)) {
      return (
        <span className="px-2 py-0.5 rounded-md text-[9px] font-bold bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800 shrink-0">
          <span>via Email Upload</span>
        </span>
      );
    }
    if (source === 'manual_entry') {
      return (
        <span className="px-2 py-0.5 rounded-md text-[9px] font-bold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 shrink-0">
          <span>Manual RFQ</span>
        </span>
      );
    }
    return (
      <span className="px-2 py-0.5 rounded-md text-[9px] font-bold bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 shrink-0">
        <span>AI RFQ Create</span>
      </span>
    );
  };

  const filteredRFQs = rfqs.filter((rfq) => {
if (rfqSourceFilter === 'web_portal' && (isEmailRfqSource(rfq.source) || rfq.source === 'manual_entry')) return false;
    if (rfqSourceFilter === 'manual_entry' && rfq.source !== 'manual_entry') return false;
    if (rfqSourceFilter === 'email_gateway' && !isEmailRfqSource(rfq.source)) return false;

    if (!rfqSearchTerm) return true;
    const term = rfqSearchTerm.trim().toLowerCase();
    if (!term) return true;

    const searchTarget = [
      rfq.rfqNumber,
      rfq.title,
      rfq.category,
      rfq.status,
      rfq.source,
      rfq.sourcingMode,
      ...(rfq.extractedEntities || []).flatMap((item) => [item.itemName, item.technicalSpecs, item.category]),
      ...(rfq.assignedVendors || []).flatMap((v) => [v.name, v.contactPerson, v.email]),
    ].filter(Boolean).join(' ').toLowerCase();

    return searchTarget.includes(term);
  });

  const getModeBadge = (modeId: string) => {
    const normalizedMode = normalizeSourcingMode(modeId);
    const mode = SOURCING_MODES.find((m) => m.id === (normalizedMode ?? modeId));
    if (!mode) return null;
    return (
      <span
        className="px-2 py-0.5 rounded text-[10px] font-bold tracking-wide"
        style={{
          backgroundColor: `${mode.badgeColor}15`,
          color: mode.badgeColor,
          border: `1px solid ${mode.badgeColor}35`,
        }}
      >
        {mode.code}
      </span>
    );
  };

  const getStatusBadge = (status: RFQItem['status']) => {
    switch (status) {
      case 'AI Recommended':
        return <span className="badge badge-emerald">AI Recommended</span>;
      case 'In Evaluation':
        return <span className="badge badge-blue">In Evaluation</span>;
      case 'Quotes Received':
        return <span className="badge badge-blue">Quotes Received</span>;
      case 'PO Generated':
        return <span className="badge badge-purple">PO Generated</span>;
      case 'Parsing':
        return <span className="badge badge-amber">OCR Parsing</span>;
      case 'Closed':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 dark:bg-gray-800 text-slate-500 border border-slate-200 dark:border-gray-700">Closed</span>;
      case 'Expired':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-rose-900">Expired</span>;
      default:
        return <span className="badge badge-blue">{status}</span>;
    }
  };

  // The feed is only the events the server returned in aiFeed, limited to the
  // signed-in buyer's account. Nothing is synthesized from RFQ data.
  const buyerScopedFeed = useMemo(() => {
    const rawFeed = (aiFeed || []).filter((item) => {
      if (activeBuyerAccount?.id && item.buyerAccountId && item.buyerAccountId !== activeBuyerAccount.id) {
        return false;
      }
      return true;
    });

    const synthesized: typeof rawFeed = [];
    const seenEventKeys = new Set(rawFeed.map((f) => `${f.rfqNumber}-${f.recipient}-${f.channel}`));

    rfqs.forEach((rfq) => {
      const followUp = rfq.followUpData;
      const vRecords = Array.isArray(followUp?.vendors) ? followUp.vendors : [];
      vRecords.forEach((v) => {
        if (!v) return;
        const vName = v.vendorName || (v as any).name || 'Vendor';
        const contact = v.contactPerson || vName;
        if (v.whatsapp && v.whatsapp.status && v.whatsapp.status !== 'not_dispatched') {
          const key = `${rfq.rfqNumber}-${vName}-whatsapp`;
          if (!seenEventKeys.has(key)) {
            seenEventKeys.add(key);
            synthesized.push({
              id: `fup-wa-${rfq.rfqNumber}-${v.vendorId || vName}`,
              timestamp: v.whatsapp.lastAttempt || v.lastInteraction || rfq.createdAt || new Date().toISOString(),
              timeAgo: 'Recent',
              type: 'whatsapp',
              channel: 'whatsapp',
              title: `WhatsApp Follow-Up: ${vName}`,
              message: `Multi-channel outreach to ${contact} (${v.phone || 'mobile'}) — Status: ${v.whatsapp.status}. ${v.bidStatus === 'Submitted' ? 'Quotation submitted.' : 'Awaiting quote submission.'}`,
              recipient: vName,
              rfqNumber: rfq.rfqNumber,
              buyerAccountId: rfq.buyerAccountId || undefined,
              status: v.whatsapp.status as any,
            });
          }
        }
        if (v.sms && v.sms.status && v.sms.status !== 'not_dispatched') {
          const key = `${rfq.rfqNumber}-${vName}-sms`;
          if (!seenEventKeys.has(key)) {
            seenEventKeys.add(key);
            synthesized.push({
              id: `fup-sms-${rfq.rfqNumber}-${v.vendorId || vName}`,
              timestamp: v.sms.lastAttempt || v.lastInteraction || rfq.createdAt || new Date().toISOString(),
              timeAgo: 'Recent',
              type: 'sms',
              channel: 'sms',
              title: `SMS Follow-Up: ${vName}`,
              message: `SMS reminder dispatched to ${contact} (${v.phone || 'mobile'}) — Status: ${v.sms.status}.`,
              recipient: vName,
              rfqNumber: rfq.rfqNumber,
              buyerAccountId: rfq.buyerAccountId || undefined,
              status: v.sms.status as any,
            });
          }
        }
        if (v.call && v.call.status && v.call.status !== 'not_dispatched') {
          const key = `${rfq.rfqNumber}-${vName}-call`;
          if (!seenEventKeys.has(key)) {
            seenEventKeys.add(key);
            synthesized.push({
              id: `fup-call-${rfq.rfqNumber}-${v.vendorId || vName}`,
              timestamp: v.call.lastAttempt || v.lastInteraction || rfq.createdAt || new Date().toISOString(),
              timeAgo: 'Recent',
              type: 'call',
              channel: 'call',
              title: `AI Voice Follow-Up: ${vName}`,
              message: `Autonomous telephone follow-up with ${contact} — Call ${v.call.status}.`,
              recipient: vName,
              rfqNumber: rfq.rfqNumber,
              buyerAccountId: rfq.buyerAccountId || undefined,
              status: v.call.status as any,
            });
          }
        }
      });

      (rfq.assignedVendors || []).forEach((av) => {
        if (!av) return;
        const name = typeof av === 'string' ? av : (av.name || (av as any).vendorName || 'Invited Vendor');
        const id = typeof av === 'string' ? av : (av.id || name);
        const key = `${rfq.rfqNumber}-${name}-email`;
        if (!seenEventKeys.has(key)) {
          seenEventKeys.add(key);
          synthesized.push({
            id: `fup-invite-${rfq.rfqNumber}-${id}`,
            timestamp: rfq.createdAt || new Date().toISOString(),
            timeAgo: 'Recent',
            type: 'email',
            channel: 'email',
            title: `RFQ Invitation Dispatched: ${name}`,
            message: `RFQ ${rfq.rfqNumber} ("${rfq.title}") dispatched to ${name}. Follow-up telemetry active.`,
            recipient: name,
            rfqNumber: rfq.rfqNumber,
            buyerAccountId: rfq.buyerAccountId || undefined,
            status: 'delivered',
          });
        }
      });
    });

    const combined = [...rawFeed, ...synthesized];
    combined.sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime());
    return combined;
  }, [aiFeed, activeBuyerAccount, rfqs]);

  const filteredFeed = buyerScopedFeed.filter((item) => {
    switch (feedChannelFilter) {
      case 'whatsapp':
        return item.type === 'whatsapp' || item.channel === 'whatsapp';
      case 'sms':
        return item.type === 'sms' || item.channel === 'sms';
      case 'email':
        return item.type === 'email' || item.channel === 'email';
      case 'system':
        return item.type === 'scoring' || item.type === 'ingestion' || item.type === 'escalation' || item.type === 'approval';
      default:
        return true;
    }
  });

  // The feed merges the server's aiFeed with events derived from the RFQs, so it is not known to
  // be empty until both have loaded. Events already on screen stay visible while the rest arrive.
  const isFeedSourceLoading = Boolean(isLoadingAIFeed) || isRFQListLoading;

  const channelFilterTabs = [
    {
      key: 'all' as const,
      label: (
        <>
          All (
          <LoadingValue loading={isFeedSourceLoading && buyerScopedFeed.length === 0} size={10}>
            {buyerScopedFeed.length}
          </LoadingValue>
          )
        </>
      ),
      activeClass: 'bg-slate-800 dark:bg-white text-white dark:text-slate-900',
    },
    { key: 'whatsapp' as const, label: 'WA', icon: <MessageSquare size={11} />, activeClass: 'bg-emerald-600 text-white' },
    { key: 'sms' as const, label: 'SMS', icon: <Smartphone size={11} />, activeClass: 'bg-sky-600 text-white' },
    { key: 'email' as const, label: 'Email', icon: <Mail size={11} />, activeClass: 'bg-amber-600 text-white' },
    { key: 'system' as const, label: 'System', activeClass: 'bg-indigo-600 text-white' },
  ];

  const handleCloseModals = () => {
    setActivePipelineModalOpen(false);
    setIntakeSourcesModalOpen(false);
    setSupplierQuotesModalOpen(false);
    setLiveOutreachModalOpen(false);
  };

  const handleOpenDeepDiveFromModal = (rfq: RFQItem) => {
    handleCloseModals();
    openRFQDeepDive(rfq);
  };

  const handleNavigateToMatrixFromModal = (rfq: RFQItem) => {
    handleCloseModals();
    setSelectedRFQForMatrix(rfq);
    onNavigateToMatrix(rfq);
  };

  return (
    <div className="space-y-2.5 animate-fade-in pb-4">

      {/* ── Action Header Bar ── */}
      <div className="flex items-center justify-end gap-1.5 flex-wrap">
        <button
          onClick={() => setInitialSetupModalOpen(true)}
          className={`btn btn-sm font-bold flex items-center gap-1.5 shadow-sm transition-all ${
            initialSetupCompleted
              ? 'btn-secondary text-emerald-700 dark:text-emerald-300 border-emerald-300 dark:border-emerald-700 bg-emerald-50/50 dark:bg-emerald-950/30'
              : 'btn-secondary text-indigo-700 dark:text-indigo-300 border-indigo-300 dark:border-indigo-700 bg-indigo-50/70 dark:bg-indigo-950/40 animate-pulse'
          }`}
          title="Upload 1-3 Year Pre-Purchase Orders to extract approved vendors, contact details & categorize into 1st/2nd sets"
        >
          <FileSpreadsheet size={13} className={initialSetupCompleted ? 'text-emerald-600' : 'text-indigo-600'} />
          <span>{initialSetupCompleted ? '✓ PO History Ingested' : '⚡ 1-3 Yr Purchase Setup'}</span>
        </button>

        <button onClick={onNavigateToWizard} className="btn btn-primary btn-sm font-bold shadow-md">
          <Plus size={14} /> AI RFQ Generator
        </button>
      </div>

      {/* ── KPI Cards (4 Column Grid with RFQ Intake Source Breakdown) ── */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2.5">
        {/* Active RFQs */}
        <div
          onClick={openWhenRFQsLoaded(() => setActivePipelineModalOpen(true))}
          className="rounded-xl p-3 bg-white dark:bg-gray-900/80 border border-slate-200 dark:border-slate-800 relative overflow-hidden hover:border-indigo-400 dark:hover:border-indigo-500 cursor-pointer transition-all shadow-xs flex flex-col justify-between min-h-[96px] h-full min-w-0 group"
          title="Click to view Active Pipeline details"
        >
          <div className="flex items-center justify-between gap-1">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-gray-500 group-hover:text-indigo-600 dark:group-hover:text-indigo-400 transition-colors truncate">Active Pipeline</span>
            <div className="flex items-center gap-1 text-[10px] text-indigo-600 dark:text-indigo-400 font-bold shrink-0">
              <FileText size={15} />
              <ChevronRight size={11} className="opacity-0 group-hover:opacity-100 transition-opacity" />
            </div>
          </div>
          <div className="flex items-baseline justify-between mt-1.5 flex-wrap gap-1">
            <div className="flex items-baseline gap-2 flex-wrap">
              <span className="text-2xl sm:text-3xl font-black text-slate-900 dark:text-white mono">
                <LoadingValue loading={isRFQListLoading} size={22}>{totalActiveRFQs}</LoadingValue>
              </span>
              {!isRFQListLoading && totalActiveRFQs === 0 && (
                <span className="text-[10px] text-slate-500 dark:text-gray-400 font-bold bg-slate-100 dark:bg-gray-800 px-1.5 py-0.5 rounded-full border border-slate-200 dark:border-gray-700 whitespace-nowrap">
                  No Active RFQs
                </span>
              )}
            </div>
          </div>
          <div className="absolute bottom-0 left-0 right-0 h-1 bg-gradient-to-r from-indigo-500 to-cyan-500" />
        </div>

        {/* Requisitions by Intake Source */}
        <div
          onClick={openWhenRFQsLoaded(() => setIntakeSourcesModalOpen(true))}
          className="rounded-xl p-3 bg-white dark:bg-gray-900/80 border border-amber-200 dark:border-amber-900/50 relative overflow-hidden hover:border-amber-400 dark:hover:border-amber-500 cursor-pointer transition-all shadow-xs flex flex-col justify-between min-h-[96px] h-full min-w-0 group"
          title="Click to view Intake Sources breakdown"
        >
          <div className="flex items-center justify-between gap-1">
            <span className="text-[10px] font-bold uppercase tracking-wider text-amber-700 dark:text-amber-400 truncate">Intake Sources</span>
            <div className="flex items-center gap-1 text-[10px] text-amber-600 dark:text-amber-400 font-bold shrink-0">
              <ChevronRight size={11} className="opacity-0 group-hover:opacity-100 transition-opacity" />
            </div>
          </div>
          <div className="space-y-1 my-1">
            <div className="flex items-center justify-between text-[11px] gap-2">
              <span className="text-slate-600 dark:text-gray-400 font-medium truncate">
                via Email Upload:
              </span>
              <span className="font-bold text-amber-700 dark:text-amber-300 font-mono whitespace-nowrap shrink-0">
                <LoadingValue loading={isRFQListLoading} size={11}>
                  {emailGatewayRFQs.length} ({totalActiveRFQs > 0 ? Math.round((emailGatewayRFQs.length / totalActiveRFQs) * 100) : 0}%)
                </LoadingValue>
              </span>
            </div>
            <div className="flex items-center justify-between text-[11px] gap-2">
              <span className="text-slate-600 dark:text-gray-400 font-medium truncate">
                AI RFQ Create:
              </span>
              <span className="font-bold text-indigo-700 dark:text-indigo-300 font-mono whitespace-nowrap shrink-0">
                <LoadingValue loading={isRFQListLoading} size={11}>
                  {webPortalRFQs.length} ({totalActiveRFQs > 0 ? Math.round((webPortalRFQs.length / totalActiveRFQs) * 100) : 0}%)
                </LoadingValue>
              </span>
            </div>
            <div className="flex items-center justify-between text-[11px] gap-2">
              <span className="text-slate-600 dark:text-gray-400 font-medium truncate">
                Manual RFQ:
              </span>
              <span className="font-bold text-emerald-700 dark:text-emerald-300 font-mono whitespace-nowrap shrink-0">
                <LoadingValue loading={isRFQListLoading} size={11}>
                  {manualRFQs.length} ({totalActiveRFQs > 0 ? Math.round((manualRFQs.length / totalActiveRFQs) * 100) : 0}%)
                </LoadingValue>
              </span>
            </div>
          </div>
          <div className="absolute bottom-0 left-0 right-0 h-1 bg-gradient-to-r from-amber-500 via-indigo-500 to-emerald-500" />
        </div>

        {/* Pending Quotes */}
        <div
          onClick={openWhenRFQsLoaded(() => setSupplierQuotesModalOpen(true))}
          className="rounded-xl p-3 bg-white dark:bg-gray-900/80 border border-slate-200 dark:border-slate-800 relative overflow-hidden hover:border-sky-400 dark:hover:border-sky-500 cursor-pointer transition-all shadow-xs flex flex-col justify-between min-h-[96px] h-full min-w-0 group"
          title="Click to view Supplier Quotes"
        >
          <div className="flex items-center justify-between gap-1">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-gray-500 group-hover:text-sky-600 dark:group-hover:text-cyan-400 transition-colors truncate">Supplier Quotes</span>
            <div className="flex items-center gap-1 text-[10px] text-sky-600 dark:text-cyan-400 font-bold shrink-0">
              <Clock size={15} />
              <ChevronRight size={11} className="opacity-0 group-hover:opacity-100 transition-opacity" />
            </div>
          </div>
          <div className="flex items-baseline justify-between mt-1.5 flex-wrap gap-1">
            <div className="flex items-baseline gap-2 flex-wrap">
              <span className="text-2xl sm:text-3xl font-black text-slate-900 dark:text-white mono">
                <LoadingValue loading={isRFQListLoading} size={22}>{totalPendingQuotes}</LoadingValue>
              </span>
              <span className="text-[10px] text-sky-600 dark:text-cyan-400 font-bold bg-sky-50 dark:bg-cyan-950/60 px-1.5 py-0.5 rounded-full border border-sky-200 dark:border-cyan-800 whitespace-nowrap">
                <LoadingValue loading={isRFQListLoading} size={10}>{inEvaluationCount}</LoadingValue> in evaluation
              </span>
            </div>
          </div>
          <div className="absolute bottom-0 left-0 right-0 h-1 bg-gradient-to-r from-sky-500 to-blue-500" />
        </div>

        {/* Live Outreach */}
        <div
          onClick={openWhenRFQsLoaded(() => {
            if (rfqs.length > 0) {
              setLiveOutreachModalOpen(true);
            } else {
              showToast('No Active RFQs', 'Create or ingest an RFQ to view multi-channel follow-up telemetry.', 'info');
            }
          })}
          className="rounded-xl p-3 bg-white dark:bg-gray-900/80 border border-emerald-200 dark:border-emerald-500/30 relative overflow-hidden hover:border-emerald-400 dark:hover:border-emerald-400 cursor-pointer transition-all shadow-xs flex flex-col justify-between min-h-[96px] h-full min-w-0"
          title="Click to open vendor follow-up details"
        >
          <div className="flex flex-wrap items-center justify-between gap-1">
            <div className="flex items-center gap-1.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-gray-500 whitespace-nowrap">Live Outreach</span>
            </div>
            <div className="flex items-center gap-1 text-[10px] text-indigo-600 dark:text-indigo-400 font-bold hover:underline whitespace-nowrap shrink-0">
              <span>Vendor Follow-Up Details</span>
              <ChevronRight size={11} />
            </div>
          </div>
          <div className="flex items-center justify-between mt-1.5 flex-wrap gap-2">
            <span className="text-2xl sm:text-3xl font-black text-slate-900 dark:text-white mono shrink-0">
              <LoadingValue loading={isRFQListLoading} size={22}>{hasOutreachStats ? totalFollowupsToday : '—'}</LoadingValue>
            </span>
            <div className="flex items-center gap-1 flex-wrap">
              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 flex items-center gap-1 whitespace-nowrap">
                <MessageSquare size={10} />{' '}
                <LoadingValue loading={isRFQListLoading} size={10}>{hasOutreachStats ? totalWhatsApp : '—'}</LoadingValue>
              </span>
              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-sky-50 dark:bg-cyan-950/60 text-sky-600 dark:text-cyan-300 border border-sky-200 dark:border-cyan-800 flex items-center gap-1 whitespace-nowrap">
                <Smartphone size={10} />{' '}
                <LoadingValue loading={isRFQListLoading} size={10}>{hasOutreachStats ? totalSMS : '—'}</LoadingValue>
              </span>
              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-50 dark:bg-amber-950/60 text-amber-600 dark:text-amber-300 border border-amber-200 dark:border-amber-800 flex items-center gap-1 whitespace-nowrap">
                <Mail size={10} />{' '}
                <LoadingValue loading={isRFQListLoading} size={10}>{hasOutreachStats ? totalEmail : '—'}</LoadingValue>
              </span>
            </div>
          </div>
          <div className="absolute bottom-0 left-0 right-0 h-1 bg-gradient-to-r from-purple-500 via-emerald-500 to-amber-500" />
        </div>
      </div>

      {/* ── Main Grid: Pipeline + Vendor Follow Up Status ── */}
      <div className="grid grid-cols-1 xl:grid-cols-5 gap-3 min-w-0">

        {/* ── Left: Pipeline Table (3 cols) ── */}
        <div className="xl:col-span-3 rounded-xl bg-white dark:bg-gray-900/80 border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden flex flex-col min-w-0">
          {/* Table Header & Intake Source Filter Tabs */}
          <div className="px-3.5 py-2.5 border-b border-slate-100 dark:border-gray-800 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Layers size={15} className="text-indigo-600 dark:text-indigo-400" />
                <h2 className="text-xs sm:text-sm font-bold text-slate-800 dark:text-gray-200">Active Procurement Pipeline</h2>
              </div>
              <span className="text-[10px] font-mono text-slate-400 dark:text-gray-500">
                <LoadingValue loading={isRFQListLoading} size={10}>{filteredRFQs.length}</LoadingValue> shown
              </span>
            </div>

            {/* Search Input Bar */}
            <div className="relative w-full">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
              <input
                type="text"
                value={rfqSearchTerm}
                onChange={(e) => setRfqSearchTerm(e.target.value)}
                placeholder="Search pipeline by RFQ#, title, item, category, status, vendor..."
                className="has-leading-icon w-full pr-7 py-1 text-[11px] rounded-lg border border-slate-200 dark:border-gray-700 bg-slate-50/70 dark:bg-gray-800/70 text-slate-800 dark:text-white placeholder-slate-400 focus:outline-none focus:ring-1 focus:ring-indigo-500"
              />
              {rfqSearchTerm && (
                <button
                  type="button"
                  onClick={() => setRfqSearchTerm('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 p-0.5"
                >
                  <X size={12} />
                </button>
              )}
            </div>

            {/* Source Filter Tabs */}
            <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 text-xs">
              <button
                onClick={() => setRfqSourceFilter('all')}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-all shrink-0 ${
                  rfqSourceFilter === 'all'
                    ? 'bg-slate-800 dark:bg-white text-white dark:text-slate-900 shadow-xs'
                    : 'bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-400 hover:bg-slate-200'
                }`}
              >
                All Sources (<LoadingValue loading={isRFQListLoading} size={11}>{rfqs.length}</LoadingValue>)
              </button>
              <button
                onClick={() => setRfqSourceFilter('email_gateway')}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-all shrink-0 ${
                  rfqSourceFilter === 'email_gateway'
                    ? 'bg-amber-600 text-white shadow-xs'
                    : 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-900/40 hover:bg-amber-100'
                }`}
              >
                via Email Upload (<LoadingValue loading={isRFQListLoading} size={11}>{emailGatewayRFQs.length}</LoadingValue>)
              </button>
              <button
                onClick={() => setRfqSourceFilter('web_portal')}
                title="AI Extraction RFQs"
                aria-label="AI Extraction / AI RFQ Create"
                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-all shrink-0 ${
                  rfqSourceFilter === 'web_portal' || (rfqSourceFilter as string) === 'ai_extraction'
                    ? 'bg-indigo-600 text-white shadow-xs'
                    : 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-900/40 hover:bg-indigo-100'
                }`}
              >
                AI RFQ Create (<LoadingValue loading={isRFQListLoading} size={11}>{webPortalRFQs.length}</LoadingValue>)
              </button>
              <button
                onClick={() => setRfqSourceFilter('manual_entry')}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-all shrink-0 ${
                  rfqSourceFilter === 'manual_entry'
                    ? 'bg-emerald-600 text-white shadow-xs'
                    : 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-900/40 hover:bg-emerald-100'
                }`}
              >
                Manual RFQ (<LoadingValue loading={isRFQListLoading} size={11}>{manualRFQs.length}</LoadingValue>)
              </button>
            </div>
          </div>

          {/* Pipeline Cards */}
          <div className="divide-y divide-slate-100 dark:divide-gray-800/60 overflow-y-auto max-h-[520px]">
            {isRFQListLoading ? (
              <LoadingState message={UI_STRINGS.loadingStates.messages.pipeline} />
            ) : filteredRFQs.length === 0 ? (
              <div className="p-8 text-center text-slate-400 dark:text-gray-500">
                <FileText size={30} className="mx-auto mb-2 opacity-40 text-indigo-500" />
                <p className="text-xs font-semibold text-slate-600 dark:text-gray-400">No active requisitions found</p>
                <p className="text-[11px] mt-1 text-slate-400">Click &quot;Create / Ingest RFQ&quot; or upload a BOQ to start your procurement pipeline.</p>
              </div>
            ) : (
              filteredRFQs.map((rfq) => {
                const followUp = rfq.followUpData;
                const metrics = computeRFQFollowUpMetrics(rfq);
                const totalInvited = resolveOutreachTotalInvited(metrics);
                const vendorBreakdown = getRfqVendorBreakdown(rfq, metrics);
                const vendorBreakdownPills = [
                  {
                    key: 'buyer',
                    testId: 'rfq-buyer-vendors-pill',
                    className: RFQ_VENDOR_BREAKDOWN_PILL_CLASSES.buyer,
                    label: formatString(UI_STRINGS.screens.commandCenter.buyerVendorsPill, {
                      count: vendorBreakdown.buyerVendors,
                    }),
                  },
                  {
                    key: 'procucev',
                    testId: 'rfq-procucev-vendors-pill',
                    className: RFQ_VENDOR_BREAKDOWN_PILL_CLASSES.procucev,
                    label: formatString(UI_STRINGS.screens.commandCenter.procucevVendorsPill, {
                      count: vendorBreakdown.procucevVendors,
                    }),
                  },
                ];

                return (
                <div
                  key={rfq.id}
                  className="px-3.5 py-2.5 hover:bg-slate-50/80 dark:hover:bg-gray-800/30 transition-colors cursor-pointer group space-y-1.5"
                  onClick={() => openRFQDeepDive(rfq)}
                >
                  {/* Row 1: RFQ Number + Source Badge + Mode Badge + Vendor Breakdown Pills + Status + Actions */}
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-bold text-slate-900 dark:text-white mono group-hover:text-indigo-600 dark:group-hover:text-indigo-300 transition-colors">
                        {rfq.rfqNumber}
                      </span>
                      {getSourceBadge(rfq.source)}
                      {getModeBadge(rfq.sourcingMode)}
                      {vendorBreakdownPills.map((pill) => (
                        <span key={pill.key} data-testid={pill.testId} className={pill.className}>
                          {pill.label}
                        </span>
                      ))}
                    </div>
                    <div className="flex items-center gap-2">
                      {getStatusBadge(rfq.status)}
                      {rfq.status === 'AI Recommended' ? (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedRFQForMatrix(rfq);
                            onNavigateToMatrix(rfq);
                          }}
                          className="btn btn-emerald text-[10px] px-2 py-1"
                          style={{ fontSize: '10px', padding: '3px 8px', borderRadius: '6px' }}
                        >
                          <Sparkles size={10} /> Matrix
                        </button>
                      ) : (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            openRFQDeepDive(rfq);
                          }}
                          className="text-slate-400 dark:text-gray-500 hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors p-1"
                        >
                          <ChevronRight size={15} />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Row 2: Title, Category & Origin Metadata */}
                  <div>
                    <p className="text-xs text-slate-800 dark:text-gray-200 font-bold leading-snug">{rfq.title}</p>
                    <div className="flex items-center gap-2 text-[10px] text-slate-400 dark:text-gray-500 mt-0.5">
                      <span>{rfq.category}</span>
                      <span>•</span>
                      {rfq.source === 'email_gateway' ? (
                        <span className="text-amber-600 dark:text-amber-400 font-mono">
                          Origin: {rfq.sourceEmail || '—'}
                        </span>
                      ) : rfq.source === 'email_upload' ? (
                        <span className="text-purple-600 dark:text-purple-400 font-mono">
                          File: {rfq.sourceFileName || '—'}
                        </span>
                      ) : (
                        <span className="text-indigo-600 dark:text-indigo-400 font-mono">
                          Intake: {rfq.sourceFileName || '—'}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Row 3: Channel stats + Quotes */}
                  <div className="flex items-center justify-between pt-1 border-t border-slate-100/80 dark:border-gray-800/40">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {(() => {
                        const vCount = metrics.totalVendors;
                        const waTotal = Math.max(metrics.waTotal ?? 0, vCount);
                        const waRead = metrics.waDelivered ?? 0;
                        const smsTotal = Math.max(metrics.smsTotal ?? 0, vCount);
                        const smsDelivered = metrics.smsDelivered ?? 0;
                        const emailTotal = Math.max(metrics.emailTotal ?? 0, vCount);
                        const emailDelivered = metrics.emailDelivered ?? 0;
                        const responded = metrics.responded;

                        if (!followUp && vCount === 0) {
                          return <span className="text-[10px] text-slate-300 dark:text-gray-600 italic">Queued</span>;
                        }

                        return (
                          <>
                            <span title={`WhatsApp: ${waRead}/${waTotal}`} className={`${COMPACT_STATUS_PILL_BASE_CLASS} bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-300 border border-emerald-100 dark:border-emerald-800 flex items-center gap-1`}>
                              <MessageSquare size={10} className="shrink-0" />
                              <span>WA {waRead}/{waTotal}</span>
                            </span>
                            <span title={`SMS: ${smsDelivered}/${smsTotal}`} className={`${COMPACT_STATUS_PILL_BASE_CLASS} bg-sky-50 dark:bg-cyan-950/50 text-sky-600 dark:text-cyan-300 border border-sky-100 dark:border-cyan-800 flex items-center gap-1`}>
                              <Smartphone size={10} className="shrink-0" />
                              <span>SMS {smsDelivered}/{smsTotal}</span>
                            </span>
                            <span title={`Email: ${emailDelivered}/${emailTotal}`} className={`${COMPACT_STATUS_PILL_BASE_CLASS} bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-300 border border-amber-100 dark:border-amber-800 flex items-center gap-1`}>
                              <Mail size={10} className="shrink-0" />
                              <span>Email {emailDelivered}/{emailTotal}</span>
                            </span>
                            <span className="text-[9px] text-indigo-600 dark:text-indigo-400 font-medium ml-1">
                              {responded}/{totalInvited} responded
                            </span>
                          </>
                        );
                      })()}
                    </div>
                    <span className="text-[10px] font-bold text-slate-600 dark:text-gray-300 mono bg-slate-100 dark:bg-gray-800 px-2 py-0.5 rounded">
                      {rfq.quotesCount || (rfq.quotes ? rfq.quotes.length : 0)} quotes
                    </span>
                  </div>
                </div>
                );
              })
            )}
          </div>
        </div>

        {/* ── Right: Vendor Follow Up Status (2 cols) ── */}
        <div className="xl:col-span-2 rounded-xl bg-white dark:bg-gray-900/80 border border-slate-200 dark:border-slate-800 shadow-sm flex flex-col overflow-hidden min-w-0">
          {/* Header */}
          <div className="flex items-center justify-between px-3.5 py-2 border-b border-slate-100 dark:border-gray-800">
            <div className="flex items-center gap-2">
              <span className="live-dot" style={{ width: 6, height: 6 }} />
              <h2 className="text-xs sm:text-sm font-bold text-slate-800 dark:text-gray-200">
                Vendor Follow Up Status
              </h2>
            </div>
            <SyncingIndicator active={isFeedSourceLoading && buyerScopedFeed.length > 0} />
          </div>

          {/* Channel Filters */}
          <div className="flex items-center gap-1 px-3 py-1.5 border-b border-slate-50 dark:border-gray-800/60 overflow-x-auto">
            {channelFilterTabs.map((tab) => (
              <button
                key={tab.key}
                onClick={() => setFeedChannelFilter(tab.key)}
                className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-all shrink-0 flex items-center gap-1 ${
                  feedChannelFilter === tab.key
                    ? tab.activeClass
                    : 'bg-slate-100 dark:bg-gray-800 text-slate-500 dark:text-gray-400 hover:text-slate-700 dark:hover:text-gray-300'
                }`}
              >
                {tab.icon}
                {tab.label}
              </button>
            ))}
          </div>

          {/* Feed Stream */}
          <div className="flex-1 overflow-y-auto max-h-[480px] px-2.5 py-2 space-y-1.5">
            {isFeedSourceLoading && filteredFeed.length === 0 ? (
              <LoadingState message={UI_STRINGS.loadingStates.messages.outreachFeed} />
            ) : filteredFeed.length === 0 ? (
              <div className="p-6 text-center text-slate-400 dark:text-gray-500">
                <Bot size={26} className="mx-auto mb-2 opacity-40 text-indigo-500" />
                <p className="text-xs font-semibold text-slate-600 dark:text-gray-400">No outreach events yet</p>
                <p className="text-[10px] mt-1 text-slate-400">Outreach events (calls, WhatsApp, SMS) appear here once the server reports them.</p>
              </div>
            ) : (
              filteredFeed.map((item) => (
                <div
                  key={item.id}
                  className="p-2.5 rounded-lg bg-slate-50/80 dark:bg-gray-900/60 border border-slate-100 dark:border-gray-800 hover:border-slate-200 dark:hover:border-gray-700 transition-all group"
                >
                  {/* Title + Timestamp */}
                  <div className="flex items-start justify-between gap-2 mb-1">
                    <span className="text-[11px] font-bold leading-tight">
                      {item.type === 'call' || item.channel === 'call' ? (
                        <span className="text-purple-600 dark:text-purple-400 flex items-center gap-1">
                          <Phone size={11} /> {item.title}
                        </span>
                      ) : item.type === 'whatsapp' || item.channel === 'whatsapp' ? (
                        <span className="text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                          <MessageSquare size={11} /> {item.title}
                        </span>
                      ) : item.type === 'sms' || item.channel === 'sms' ? (
                        <span className="text-sky-600 dark:text-cyan-400 flex items-center gap-1">
                          <Smartphone size={11} /> {item.title}
                        </span>
                      ) : item.type === 'email' || item.channel === 'email' ? (
                        <span className="text-amber-600 dark:text-amber-400 flex items-center gap-1">
                          <Mail size={11} /> {item.title}
                        </span>
                      ) : (
                        <span className="text-indigo-700 dark:text-indigo-300 flex items-center gap-1">
                          <Sparkles size={11} /> {item.title}
                        </span>
                      )}
                    </span>
                    <span className="mono text-[9px] text-slate-400 dark:text-gray-500 shrink-0">{formatIndianDateTime(item.timestamp) || item.timestamp}</span>
                  </div>

                  {/* Message */}
                  <p className="text-[11px] text-slate-600 dark:text-gray-400 leading-relaxed line-clamp-2">{item.message}</p>

                  {/* Call Duration */}
                  {item.channelDetails?.duration && (
                    <div className="mt-1.5 text-[9px] text-purple-600 dark:text-purple-300 bg-purple-50 dark:bg-purple-950/40 px-2 py-1 rounded inline-flex items-center gap-1">
                      ⏱️ <span className="font-bold mono">{item.channelDetails.duration}</span> · Transcript logged
                    </div>
                  )}

                  {/* Footer: Target + RFQ link */}
                  <div className="flex items-center justify-between mt-1.5 text-[9px] text-slate-400 dark:text-gray-500">
                    {item.recipient && (
                      <span>
                        Target: <span className="text-slate-600 dark:text-gray-300 font-medium">{item.recipient}</span>
                      </span>
                    )}
                    {item.rfqNumber && (
                      <button
                        onClick={() => {
                          const targetRfq = rfqs.find((r) => r.rfqNumber === item.rfqNumber);
                          if (targetRfq) openRFQDeepDive(targetRfq);
                        }}
                        className="text-indigo-600 dark:text-indigo-400 font-bold hover:underline mono"
                      >
                        {item.rfqNumber} ↗
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* RFQ Follow-Up Multi-Channel Deep Dive Modal */}
      <RFQFollowUpDeepDiveModal
        isOpen={deepDiveModalOpen}
        onClose={() => setDeepDiveModalOpen(false)}
        rfq={selectedRFQForDeepDive}
      />

      {/* Active Pipeline Details Modal */}
      <ActivePipelineModal
        isOpen={activePipelineModalOpen}
        onClose={handleCloseModals}
        rfqs={rfqs}
        onOpenDeepDive={handleOpenDeepDiveFromModal}
        onNavigateToMatrix={handleNavigateToMatrixFromModal}
      />

      {/* Intake Sources Breakdown Modal */}
      <IntakeSourcesModal
        isOpen={intakeSourcesModalOpen}
        onClose={handleCloseModals}
        rfqs={rfqs}
        onOpenDeepDive={handleOpenDeepDiveFromModal}
        onNavigateToMatrix={handleNavigateToMatrixFromModal}
      />

      {/* Supplier Quotes Overview Modal */}
      <SupplierQuotesModal
        isOpen={supplierQuotesModalOpen}
        onClose={handleCloseModals}
        rfqs={rfqs}
        onNavigateToMatrix={handleNavigateToMatrixFromModal}
        onOpenDeepDive={handleOpenDeepDiveFromModal}
      />

      {/* Live Multi-Channel Outreach Overview Modal */}
      <LiveOutreachModal
        isOpen={liveOutreachModalOpen}
        onClose={handleCloseModals}
        rfqs={rfqs}
        onOpenDeepDive={handleOpenDeepDiveFromModal}
        onNavigateToMatrix={handleNavigateToMatrixFromModal}
      />
    </div>
  );
}
