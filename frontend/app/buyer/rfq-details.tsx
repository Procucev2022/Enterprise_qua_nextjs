'use client';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useApp } from '@/lib/store';
import { useWorkspaceBasePath } from '@/lib/useWorkspaceBasePath';
import { authClient } from '@/lib/authClient';
import { logger } from '@/lib/logger';
import { isRfqAwardedToVendor, isVendorQuoteMatch, resolveVendorBuyerVisibility } from '@/lib/vendorBuyerVisibility';
import { normalizeAttachmentBlob, parseEmlContent, readBlobAsText } from '@/lib/attachmentPreview';
import {
  SOURCING_MODES,
  isDirectVendorAddSupportedRfqMode,
  PRESENCE_POLL_INTERVAL_MS,
  DEFAULT_EXTENSION_DAYS,
  EXTENSION_HOURS_PER_DAY,
  EXTENSION_MIN_DAYS,
  EXTENSION_MAX_DAYS,
  calculateExtendedDeadline,
  extensionDaysFromHours,
  formatExtensionDayCount,
  parseExtensionDays,
  resolveRfqClosingDeadline,
  stepExtensionDays,
  formatCurrency,
  formatFileSize,
  formatIndianDate,
  formatIndianDateTime,
  getCurrencyHeaderTag,
  isBuyerQuotesSealed,
  resolveQuotesUnsealIso,
  createBackdropClickHandler,
  canViewUnmaskedVendorContacts,
} from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { rfqAttachmentUrl, updateRFQ, extendRFQ, replyToRFQInquiry, submitRFQInquiry, publishRFQBroadcast, uploadRFQAttachment } from '@/lib/rfqClient';
import { getVendorPresence } from '@/lib/vendorPresenceClient';
import { startVisibleInterval } from '@/lib/visibleInterval';
import QuoteAttachmentLink from '@/app/components/QuoteAttachmentLink';
import AttachmentPreviewModal from '@/app/components/AttachmentPreviewModal';
import AddVendorButton from '@/app/components/AddVendorButton';
import InviteVendorsModal from '@/app/category-manager/InviteVendorsModal';
import { getMinorCategories, hasMajorCategory } from '@/lib/categoryTaxonomy';
import { isBuyerUploaded, isProcucevVendor } from './vendor-summary';
import { downloadBidComparisonExcel, downloadFullQuotesExcel, downloadSingleVendorQuoteExcel } from '@/lib/bidComparisonExport';
import { computeQuoteCompleteness } from '@/lib/partialQuoteHelper';
import { resolveRfqRemarksDisplay } from '@/lib/rfqRemarks';
import type {
  AttachmentPreviewState,
  ExtractedEntity,
  ParsedEmlPreview,
  QuoteComparison,
  RFQAttachment,
  RFQBroadcast,
  RFQInquiry,
  RFQItem,
  RFQQuoteAttachment,
  RFQSource,
  SupplierCategoryFilterResult,
  SupplierCategoryOption,
  SupplierFilterableCategory,
  VendorChatChannel,
  VendorEntry,
} from '@/lib/types';
import {
  ArrowLeft,
  ClipboardList,
  MapPin,
  Wallet,
  CalendarDays,
  Layers,
  FileText,
  Mail,
  Globe,
  Pencil,
  Search,
  Download,
  Loader2,
  Paperclip,
  Trash2,
  ExternalLink,
  ShieldCheck,
  AlertCircle,
  Inbox,
  ArrowUp,
  ArrowDown,
  X,
  Sparkles,
  Users,
  UserPlus,
  Lock,
  CheckCircle2,
  Check,
  Minus,
  Plus,
  Building2,
  MessageSquare,
  Reply,
  Send,
  User,
  Phone,
  Clock,
  CheckCheck,
  MessageCircle,
  ChevronDown,
  ChevronUp,
  Package,
  Megaphone,
  Radio,
} from 'lucide-react';

const DETAILS = UI_STRINGS.rfqDetails;
const EDIT = UI_STRINGS.rfqEdit;

/** Sentinel meaning "no minor-category filter applied". */
const ALL_MINORS = 'all';

/** Sentinel meaning "no major-category (division) filter applied" in CM supplier list. */
const ALL_SUPPLIER_MAJORS = 'all';

function normalizeSupplierCategoryLabel(raw: string | null | undefined): string {
  return (raw || '').trim() || 'General';
}

function summarizeCategoryOptions<T>(
  items: T[],
  getLabel: (item: T) => string | null | undefined,
  selected: string,
  allSentinel: string
): {
  options: SupplierCategoryOption[];
  effectiveSelected: string;
  scopedItems: T[];
} {
  const buckets = new Map<string, SupplierCategoryOption>();
  for (const item of items) {
    const label = normalizeSupplierCategoryLabel(getLabel(item));
    const existing = buckets.get(label.toLowerCase());
    if (existing) {
      existing.count += 1;
    } else {
      buckets.set(label.toLowerCase(), { value: label, count: 1 });
    }
  }
  const options = Array.from(buckets.values()).sort((a, b) => a.value.localeCompare(b.value));
  const matched =
    selected !== allSentinel
      ? options.find((opt) => opt.value.toLowerCase() === selected.trim().toLowerCase())?.value
      : undefined;
  const effectiveSelected = matched ?? allSentinel;
  const scopedItems =
    effectiveSelected === allSentinel
      ? items
      : items.filter((item) => normalizeSupplierCategoryLabel(getLabel(item)).toLowerCase() === effectiveSelected.toLowerCase());
  return { options, effectiveSelected, scopedItems };
}

/**
 * Computes sorted Division (major category) and Minor Category options with vendor counts,
 * cascading the Minor Category options to the active Division when one is selected.
 */
export function buildSupplierCategoryFilters<T extends SupplierFilterableCategory>(
  suppliers: T[],
  selectedMajor: string,
  selectedMinor: string
): SupplierCategoryFilterResult<T> {
  const majorSummary = summarizeCategoryOptions(suppliers, (s) => s.majorCategory, selectedMajor, ALL_SUPPLIER_MAJORS);
  const minorSummary = summarizeCategoryOptions(
    majorSummary.scopedItems,
    (s) => s.minorCategory,
    selectedMinor,
    ALL_MINORS
  );
  return {
    majorOptions: majorSummary.options,
    minorOptions: minorSummary.options,
    effectiveMajor: majorSummary.effectiveSelected,
    effectiveMinor: minorSummary.effectiveSelected,
    filteredSuppliers: minorSummary.scopedItems,
  };
}

/** Confidence at or above this is reported as high rather than needing review. */
const HIGH_CONFIDENCE = 90;

/** Human label for each intake channel an RFQ can arrive through. */
const SOURCE_LABELS: Record<RFQSource, string> = {
  web_portal: DETAILS.sourceWebPortal,
  email_gateway: DETAILS.sourceEmailGateway,
  email_upload: DETAILS.sourceEmailUpload,
  manual_entry: DETAILS.sourceManualEntry,
  ai_extraction: DETAILS.sourceAiExtraction || 'AI Extraction',
};

/** Line-item columns the buyer can order the table by. */
type SortKey = 'item' | 'category' | 'quantity' | 'targetDate';
type SortDirection = 'asc' | 'desc';

/**
 * Resolves major and minor category for a vendor, ensuring inverted taxonomy
 * in imported records (e.g. majorCategory="clamps", minorCategories=["Raw Material", "Steels"])
 * is realigned with standard taxonomy, and matching against RFQ line items.
 */
export function resolveVendorCategories(
  v: any,
  found: any,
  isProc: boolean,
  activeRfq: RFQItem | null | undefined,
  idx: number,
  rfqEntities: ExtractedEntity[]
): { majorCategory: string; minorCategory: string } {
  let major =
    (typeof v === 'object' && v?.majorCategory) ||
    found?.majorCategory ||
    (typeof v === 'object' && v?.category) ||
    (found as any)?.category ||
    (isProc ? activeRfq?.category || null : null) ||
    'General';

  const ownMinors: string[] = [];
  if (typeof v === 'object' && typeof v?.minorCategory === 'string' && v.minorCategory.trim()) {
    ownMinors.push(v.minorCategory.trim());
  }
  if (typeof v === 'object' && Array.isArray(v?.minorCategories)) {
    v.minorCategories.forEach((m: any) => { if (typeof m === 'string' && m.trim()) ownMinors.push(m.trim()); });
  }
  if (typeof (found as any)?.minorCategory === 'string' && (found as any).minorCategory.trim()) {
    ownMinors.push((found as any).minorCategory.trim());
  }
  if (Array.isArray(found?.minorCategories)) {
    found.minorCategories.forEach((m: any) => { if (typeof m === 'string' && m.trim()) ownMinors.push(m.trim()); });
  }

  // Realignment: if major is not recognized in standard taxonomy, but one of ownMinors IS a recognized major category
  if (!hasMajorCategory(major)) {
    const recognizedMajor = ownMinors.find((m) => hasMajorCategory(m));
    if (recognizedMajor) major = recognizedMajor;
  }

  const vMajorClean = major.trim().toLowerCase();
  const matchingLineItems = rfqEntities.filter((e) => {
    const itemMajor = (e.majorCategory || (e as any).major || '').trim().toLowerCase();
    return itemMajor && (itemMajor === vMajorClean || vMajorClean.includes(itemMajor) || itemMajor.includes(vMajorClean));
  });

  const lineItemMinors: string[] = [];
  matchingLineItems.forEach((e) => {
    const m = (e.minorCategory || e.category || '').trim();
    if (m && !lineItemMinors.some((x) => x.toLowerCase() === m.toLowerCase())) {
      lineItemMinors.push(m);
    }
  });

  const trueOwnMinors = ownMinors.filter((m) => m.toLowerCase() !== major.toLowerCase());
  const taxonomyMinors = major ? getMinorCategories(major) : [];

  let minor = '';
  if (trueOwnMinors.length > 0) {
    const matched = trueOwnMinors.find((om) =>
      rfqEntities.some((e) => (e.minorCategory || e.category || '').trim().toLowerCase() === om.toLowerCase())
    );
    minor = matched || trueOwnMinors[0];
  } else if (lineItemMinors.length > 0) {
    minor = lineItemMinors[idx % lineItemMinors.length];
  } else if (taxonomyMinors.length > 0) {
    minor = taxonomyMinors[idx % taxonomyMinors.length];
  } else {
    minor = 'General';
  }

  return { majorCategory: major, minorCategory: minor };
}

export interface RFQDetailsProps {
  /** The RFQ to render, or null when the number in the URL matches nothing. */
  rfq: RFQItem | null;
  onBack: () => void;
  /**
   * Open the edit dialog. Optional so the screen can be rendered read-only, and
   * the button is left out entirely rather than shown disabled when it is absent.
   */
  onEdit?: () => void;
  /** Open the delete confirmation. Optional for the same reason. */
  onDelete?: () => void;
  /** Callback when RFQ is modified inline (e.g. suppliers assigned or status changed). */
  onUpdate?: (updatedRfq: RFQItem) => void;
  /** Whether the current view is for a vendor (hides buyer-only supplier roster and invite affordances). */
  isVendorView?: boolean;
}

/** Blank optional values read as explicitly unset rather than as empty cells. */
function orUnset(value: string | undefined): string {
  return value && value.trim() !== '' ? value : DETAILS.unsetValue;
}

/**
 * Whole days between today and a target date, or null when no date is set.
 *
 * Compared at date granularity so a delivery later today counts as due today
 * rather than as already overdue by a fraction of a day.
 */
export function daysUntil(targetDate: string, today = new Date()): number | null {
  if (!targetDate || Number.isNaN(Date.parse(targetDate))) return null;

  const target = new Date(targetDate);
  const startOfTarget = Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), target.getUTCDate());
  const startOfToday = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return Math.round((startOfTarget - startOfToday) / 86400000);
}

/** How the remaining time to delivery reads, and whether it is a warning. */
function deliveryCountdown(days: number | null): { label: string; overdue: boolean } | null {
  if (days === null) return null;
  if (days === 0) return { label: DETAILS.dueToday, overdue: false };
  if (days < 0) return { label: formatString(DETAILS.overdueBy, { days: Math.abs(days) }), overdue: true };
  return { label: formatString(DETAILS.daysRemaining, { days }), overdue: false };
}

/**
 * Line items as CSV.
 *
 * Every field is quoted and embedded quotes are doubled, so a specification
 * containing a comma or a quote cannot break the column alignment.
 */
export function lineItemsToCsv(items: ExtractedEntity[]): string {
  const includeRemarks = items.some((item) => Boolean(item.remarks?.trim()));
  const headers = [
    DETAILS.colItem,
    DETAILS.colSpecs,
    DETAILS.colMajor,
    DETAILS.colMinor,
    DETAILS.colQty,
    DETAILS.colUnit,
    DETAILS.colTargetDate,
    ...(includeRemarks ? [DETAILS.colRemarks] : []),
  ];
  // Doubling embedded quotes is the RFC 4180 escape, which keeps commas and
  // newlines inside a field intact.
  const cell = (value: string | number) => `"${String(value).replace(/"/g, '""')}"`;

  return [
    headers.map(cell).join(','),
    ...items.map((item) =>
      [
        item.itemName,
        item.technicalSpecs,
        item.majorCategory,
        item.minorCategory,
        item.quantity,
        item.unit,
        item.targetDate,
        ...(includeRemarks ? [item.remarks?.trim() || ''] : []),
      ]
        .map(cell)
        .join(',')
    ),
  ].join('\n');
}

/** One label/value pair inside an overview card. */
function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <span className="text-slate-500 dark:text-gray-400 shrink-0">{label}</span>
      <span className="text-right font-semibold text-slate-900 dark:text-white min-w-0 break-words">{children}</span>
    </div>
  );
}

/** Overview card with a tinted header strip, a body, and a footer summary line. */
function Card({
  title,
  icon,
  meta,
  footer,
  children,
}: {
  title: string;
  icon: React.ReactNode;
  meta?: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-sm flex flex-col">
      <header className="flex items-center justify-between gap-2 px-3.5 py-2 rounded-t-xl bg-slate-50 dark:bg-gray-950/60 border-b border-slate-200 dark:border-gray-800">
        <h2 className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
          {icon}
          {title}
        </h2>
        {meta && <span className="shrink-0 truncate max-w-[40%]">{meta}</span>}
      </header>
      <div className="p-3 space-y-2 text-xs flex-1">{children}</div>
      {footer && (
        <footer className="px-3.5 py-2 border-t border-slate-100 dark:border-gray-800 flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-gray-400">
          {footer}
        </footer>
      )}
    </section>
  );
}

/** Full-width section with a heading, a count pill and optional toolbar. */
function Panel({
  title,
  count,
  subtitle,
  toolbar,
  footer,
  children,
}: {
  title: string;
  /** Omitted by panels that are not a list of anything, such as the summary. */
  count?: number;
  subtitle?: string;
  toolbar?: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-sm overflow-hidden">
      <header className="px-3.5 py-2.5 flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
        <div className="flex items-center gap-2 flex-wrap">
          <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white">{title}</h2>
          {count !== undefined && (
            <span className="px-2 py-0.5 rounded-full bg-indigo-100 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 text-[11px] mono font-bold">
              {count}
            </span>
          )}
          {subtitle && <span className="text-[11px] text-slate-400 dark:text-gray-500">{subtitle}</span>}
        </div>
        {toolbar}
      </header>
      {children}
      {footer && (
        <footer className="px-3.5 py-2 bg-slate-50 dark:bg-gray-950/60 border-t border-slate-200 dark:border-gray-800 flex flex-col sm:flex-row items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-gray-400 text-center sm:text-left">
          {footer}
        </footer>
      )}
    </section>
  );
}

/**
 * A column header that orders the table by its column.
 *
 * `aria-sort` carries the current state for assistive technology, while the
 * button's own label names what pressing it will do next — announcing "sort
 * descending" on a column already sorted ascending, rather than restating what
 * the header visually shows.
 */
function SortableHeader({
  column,
  sortKey,
  activeKey,
  direction,
  onSort,
  align = 'left',
}: {
  column: string;
  sortKey: SortKey;
  activeKey: SortKey | null;
  direction: SortDirection;
  onSort: (key: SortKey) => void;
  align?: 'left' | 'right';
}) {
  const isActive = activeKey === sortKey;
  const nextDirection: SortDirection = isActive && direction === 'asc' ? 'desc' : 'asc';
  return (
    <th
      scope="col"
      aria-sort={isActive ? (direction === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={`px-4 py-2.5 font-bold ${align === 'right' ? 'text-right' : 'text-left'}`}
    >
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        aria-label={formatString(
          nextDirection === 'asc' ? DETAILS.sortAscAria : DETAILS.sortDescAria,
          { column }
        )}
        className={`inline-flex items-center gap-1 uppercase tracking-wider font-bold transition-colors hover:text-indigo-700 dark:hover:text-indigo-300 ${
          align === 'right' ? 'flex-row-reverse' : ''
        } ${isActive ? 'text-indigo-700 dark:text-indigo-300' : ''}`}
      >
        {column}
        {isActive &&
          (direction === 'asc' ? (
            <ArrowUp size={11} className="shrink-0" />
          ) : (
            <ArrowDown size={11} className="shrink-0" />
          ))}
      </button>
    </th>
  );
}

/** Small "label: value" pair used inside mobile item/quote cards. */
function CardField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 text-[11px]">
      <span className="text-slate-500 dark:text-gray-400">{label}</span>
      <span className="text-right font-semibold text-slate-900 dark:text-white min-w-0 break-words">{children}</span>
    </div>
  );
}

/** Confidence pill shared by the desktop table cell and the mobile card. */
export function ConfidenceBadge({ confidence }: { confidence: number }) {
  if (confidence <= 0) {
    // A keyed row carries no AI confidence, so it says so instead of claiming a
    // score that was never computed.
    return <span className="text-[10px] text-slate-400 dark:text-gray-500">{DETAILS.manualConfidence}</span>;
  }
  const highConfidence = confidence >= HIGH_CONFIDENCE;
  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-bold whitespace-nowrap ${
        highConfidence
          ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
          : 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-400'
      }`}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${highConfidence ? 'bg-emerald-500' : 'bg-amber-500'}`} />
      {highConfidence ? DETAILS.confidenceHigh : DETAILS.confidenceReview}
    </span>
  );
}

/**
 * Detects whether an RFQ is considered a public / marketplace opportunity for a vendor.
 * Mode 0, Mode 3, and any RFQs where the vendor is not directly invited/assigned or is
 * viewing marketplace opportunities are treated as public RFQs.
 */
export function isPublicRfqForVendor(
  rfq: RFQItem | null,
  options?: {
    vendorOpportunities?: any[];
    rfqs?: RFQItem[];
    currentUserSession?: any;
    buyerVendors?: any[];
  }
): boolean {
  if (!rfq) return false;

  const mode = String(rfq.sourcingMode || '').toLowerCase().trim();
  if (
    mode === 'mode_0' ||
    mode === 'v0' ||
    mode === 'version_0' ||
    mode === 'mode_3' ||
    mode === 'v3' ||
    mode === 'version_3'
  ) {
    return true;
  }

  if (Boolean((rfq as any).isPublic)) {
    return true;
  }

  const rfqNum = String(rfq.rfqNumber || rfq.id || '').toLowerCase().trim();

  // Check vendorOpportunities if available
  const opp = options?.vendorOpportunities?.find(
    (o) => String(o.rfqNumber || o.id || '').toLowerCase().trim() === rfqNum
  );
  if (opp) {
    const oppMode = String(opp.sourcingMode || '').toLowerCase().trim();
    if (
      oppMode === 'mode_0' ||
      oppMode === 'v0' ||
      oppMode === 'version_0' ||
      oppMode === 'mode_3' ||
      oppMode === 'v3' ||
      oppMode === 'version_3'
    ) {
      return true;
    }
    if (opp.type === 'marketplace' || opp.type === 'network_open' || opp.type === 'public_enquiry' || Boolean(opp.isPublic)) {
      return true;
    }
    if (opp.type === 'direct_invitation') {
      return false;
    }
  }

  // Check store RFQs if present
  const storeRfq = options?.rfqs?.find(
    (r) => String(r.rfqNumber || r.id || '').toLowerCase().trim() === rfqNum
  );
  if (storeRfq) {
    const storeMode = String(storeRfq.sourcingMode || '').toLowerCase().trim();
    if (
      storeMode === 'mode_0' ||
      storeMode === 'v0' ||
      storeMode === 'version_0' ||
      storeMode === 'mode_3' ||
      storeMode === 'v3' ||
      storeMode === 'version_3'
    ) {
      return true;
    }
    if (Boolean((storeRfq as any).isPublic)) {
      return true;
    }
  }

  // Check explicit assignedVendors
  const session = options?.currentUserSession;
  const sessionEmail = String(session?.email || '').toLowerCase().trim();
  const myVendorId = String(session?.orgId || session?.vendorId || '').toLowerCase().trim();
  const myVendorName = String(session?.orgName || session?.name || '').toLowerCase().trim();

  // A vendor's copy of an RFQ lists only its own invite entry, so the server's verdict decides.
  // The list search below is for an RFQ without one.
  const assignment = rfq.viewerAssignment || storeRfq?.viewerAssignment;
  if (assignment?.hasAssignedVendors) return !assignment.isAssigned;
  const assignedList = assignment ? undefined : (rfq.assignedVendors || storeRfq?.assignedVendors);
  if (Array.isArray(assignedList) && assignedList.length > 0) {
    const isExplicitlyAssigned = assignedList.some((v: any) => {
      if (!v) return false;
      const vEmail = String(v.email || '').toLowerCase().trim();
      if (vEmail && sessionEmail && vEmail === sessionEmail) return true;
      const vId = String(v.id || v.vendorId || '').toLowerCase().trim();
      if (vId && myVendorId && vId === myVendorId) return true;
      const vName = String(v.name || v.vendorName || '').toLowerCase().trim();
      if (vName && myVendorName && vName === myVendorName) return true;
      return false;
    });
    if (isExplicitlyAssigned) {
      return false;
    }
    return true;
  }

  // Check client roster
  const buyerCompany = String(rfq.buyerAccountName || (rfq as any).buyerCompany || opp?.buyer || '').toLowerCase().trim();
  const buyerId = String(rfq.buyerAccountId || (opp as any)?.buyerAccountId || '').toLowerCase().trim();
  const buyerVendors = options?.buyerVendors;
  if (Array.isArray(buyerVendors) && buyerVendors.length > 0) {
    const isDirectClient = buyerVendors.some((bv: any) => {
      if (!bv) return false;
      const bvBuyerCompany = String(bv.addedByBuyerCompany || bv.buyerCompany || '').toLowerCase().trim();
      const bvBuyerId = String(bv.buyerId || bv.buyerAccountId || '').toLowerCase().trim();
      if (buyerCompany && bvBuyerCompany && buyerCompany === bvBuyerCompany) return true;
      if (buyerId && bvBuyerId && buyerId === bvBuyerId) return true;
      return false;
    });
    if (isDirectClient) return false;
  }

  return true;
}

/**
 * Checks whether this RFQ has already been downloaded/unlocked by the authenticated vendor.
 */
export function isRfqDownloadedByVendor(
  rfq: RFQItem | null,
  options?: {
    vendorUnlockedRfqIds?: string[];
    localUnlockedIds?: string[];
    vendorEmail?: string;
    vendorId?: string;
  }
): boolean {
  if (!rfq) return false;

  const rfqNum = String(rfq.rfqNumber || '').toLowerCase().trim();
  const rfqId = String(rfq.id || '').toLowerCase().trim();

  // If vendor context is provided, check if THIS vendor has already submitted a quote
  const vEmail = (options?.vendorEmail || '').toLowerCase().trim();
  const vId = (options?.vendorId || '').toLowerCase().trim();
  if (Array.isArray(rfq.quotes) && rfq.quotes.length > 0) {
    if (vEmail || vId) {
      const hasMyQuote = rfq.quotes.some((q: any) => {
        if (!q) return false;
        const qEmail = String(q.vendorEmail || q.submittedBy || '').toLowerCase().trim();
        const qId = String(q.vendorId || '').toLowerCase().trim();
        return (vEmail && qEmail && qEmail === vEmail) || (vId && qId && qId === vId);
      });
      if (hasMyQuote) return true;
    } else {
      // Fallback for callers/tests without vendor session options
      return true;
    }
  }

  const isUnlockedInStore = (options?.vendorUnlockedRfqIds || []).some((id) => {
    const norm = String(id).toLowerCase().trim();
    return norm === rfqNum || norm === rfqId;
  });
  if (isUnlockedInStore) return true;

  const isUnlockedLocally = (options?.localUnlockedIds || []).some((id) => {
    const norm = String(id).toLowerCase().trim();
    return norm === rfqNum || norm === rfqId;
  });
  return isUnlockedLocally;
}

/**
 * Generates standard fallback HTML specification for client-side download when offline or before preview API responds.
 */
export function generateRfqSpecHtml(rfq: RFQItem): string {
  const lineItemsHtml = (rfq.extractedEntities || [])
    .map(
      (item, idx) => `
    <tr>
      <td style="padding: 8px; border: 1px solid #cbd5e1;">${idx + 1}</td>
      <td style="padding: 8px; border: 1px solid #cbd5e1;"><strong>${item.itemName || (item as any).description || ''}</strong>${item.technicalSpecs ? `<br><small style="color: #64748b;">${item.technicalSpecs}</small>` : ''}</td>
      <td style="padding: 8px; border: 1px solid #cbd5e1;">${item.category || item.minorCategory || ''}</td>
      <td style="padding: 8px; border: 1px solid #cbd5e1;">${item.quantity || ''} ${item.unit || ''}</td>
      <td style="padding: 8px; border: 1px solid #cbd5e1;">${(item as any).targetPrice ? formatCurrency(Number((item as any).targetPrice), rfq.currency) : 'Not provided'}</td>
    </tr>`
    )
    .join('');

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>RFQ Specification - ${rfq.rfqNumber}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 24px; color: #1e293b; background: #fff; }
    h1 { color: #0f172a; margin-bottom: 4px; font-size: 22px; }
    p { margin: 4px 0; font-size: 13px; color: #475569; }
    table { width: 100%; border-collapse: collapse; margin-top: 16px; font-size: 13px; }
    th { background: #f8fafc; padding: 10px 8px; border: 1px solid #cbd5e1; text-align: left; font-weight: 700; color: #334155; }
  </style>
</head>
<body>
  <h1>${rfq.rfqNumber} - ${rfq.title || 'Requirement Specification'}</h1>
  <p><strong>Category:</strong> ${rfq.category || 'General'}</p>
  <p><strong>Delivery Location:</strong> ${rfq.deliveryLocation || 'Not provided'} ${rfq.deliveryPincode ? `(PIN: ${rfq.deliveryPincode})` : ''}</p>
  <p><strong>Target Delivery / Deadline:</strong> ${rfq.targetDeliveryDate || 'Not specified'}</p>
  <h2 style="font-size: 16px; margin-top: 20px; color: #0f172a;">Line Items / Technical BOQ</h2>
  <table>
    <thead>
      <tr><th>#</th><th>Description</th><th>Category</th><th>Qty</th><th>Target Price</th></tr>
    </thead>
    <tbody>${lineItemsHtml}</tbody>
  </table>
</body>
</html>`;
}

/**
 * Screen 1.4 — Buyer RFQ Details.
 *
 * Everything submitted for one RFQ: how it arrived, its commercial and delivery
 * terms, outreach telemetry, every line item with its classification, the
 * supporting documents, and any quotations received.
 *
 * The RFQ is resolved by the caller from the number in the URL rather than held
 * in store state, so the page survives a reload and can be linked to directly.
 *
 * Below the `md` breakpoint, the line-item and quote tables give way to a
 * stacked card list — a fixed-column table forces a horizontal scroll on a
 * phone-width viewport, which hides columns off-screen rather than reflowing
 * them, so a card per row is used instead of `overflow-x-auto` there.
 */
export default function RFQDetails({ rfq, onBack, onEdit, onDelete, onUpdate, isVendorView }: RFQDetailsProps) {
  let router: any = null;
  try {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    router = useRouter();
  } catch {
    router = null;
  }
  const {
    currentRole,
    showToast,
    refreshFromDB,
    refreshRFQs,
    syncRFQRecord,
    buyerVendors,
    currentUserSession,
    activeBuyerAccount,
    vendorUnlockedRfqIds = [],
    unlockRFQForVendor,
    refreshVendorCredits,
    vendorOpportunities = [],
    rfqs = [],
  } = useApp();
  const isVendor = Boolean(isVendorView || currentUserSession?.role === 'vendor' || currentRole === 'vendor');
  // Category managers, admins, and verified @procucev.com buyers can see full
  // vendor contact details across all sourcing modes (Mode 0-3).
  // Category-manager tab split remains scoped to internal oversight roles.
  const isCategoryManager = (currentRole === 'category_manager' || currentRole === 'admin') && !isVendor;
  const oversightBasePath = useWorkspaceBasePath();
  const [localRfq, setLocalRfq] = useState<RFQItem | null>(rfq);
  const [locallyDownloaded, setLocallyDownloaded] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const creditsLoadedRef = useRef(false);

  useEffect(() => {
    if (isVendor && !creditsLoadedRef.current && typeof refreshVendorCredits === 'function') {
      creditsLoadedRef.current = true;
      void refreshVendorCredits();
    }
  }, [isVendor, refreshVendorCredits]);
  const [isClosing, setIsClosing] = useState(false);
  const [closeModalOpen, setCloseModalOpen] = useState(false);
  const [extendModalOpen, setExtendModalOpen] = useState(false);
  // The day count typed in the extension dialog, and its parsed value (null while blank, fractional or out of range).
  const [extensionDaysInput, setExtensionDaysInput] = useState<string>(String(DEFAULT_EXTENSION_DAYS));
  const extensionDays = parseExtensionDays(extensionDaysInput);
  const [isExtending, setIsExtending] = useState(false);
  const [inviteModalOpen, setInviteModalOpen] = useState(false);
  // Category-manager assigned-suppliers tab: 'procucev' | 'own'.
  const [supplierTab, setSupplierTab] = useState<'procucev' | 'own'>('procucev');
  const [supplierMajorFilter, setSupplierMajorFilter] = useState<string>(ALL_SUPPLIER_MAJORS);
  const [supplierMinorFilter, setSupplierMinorFilter] = useState<string>(ALL_MINORS);
  const [itemSearch, setItemSearch] = useState('');
  const [minorFilter, setMinorFilter] = useState<string>(ALL_MINORS);
  const [sortKey, setSortKey] = useState<SortKey | null>(null);
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');

  useEffect(() => {
    if (rfq) {
      setLocalRfq((prev) => {
        if (!prev) return rfq;
        const prevAssigned = Array.isArray(prev.assignedVendors) ? prev.assignedVendors : [];
        const incomingAssigned = Array.isArray(rfq.assignedVendors) ? rfq.assignedVendors : [];
        if (prevAssigned.length > incomingAssigned.length) {
          return { ...rfq, assignedVendors: prevAssigned };
        }
        return rfq;
      });
    }
  }, [rfq]);

  const activeRfq = localRfq || rfq;
  const canViewVendorContacts =
    !isVendor &&
    canViewUnmaskedVendorContacts(currentUserSession, currentRole, {
      rfq: activeRfq,
      buyerAccount: activeBuyerAccount,
    });
  const isV0 =
    activeRfq?.sourcingMode === 'mode_0' ||
    (activeRfq?.sourcingMode as any) === 'v0' ||
    (activeRfq?.sourcingMode as any) === 'version_0';
  // V3 (Autonomous) routes exclusively to the Procucev network under the
  // double-blind protocol, so every assigned supplier on a V3 RFQ is a
  // Procucev vendor whose contact details must stay confidential.
  const isV3 =
    activeRfq?.sourcingMode === 'mode_3' ||
    (activeRfq?.sourcingMode as any) === 'v3' ||
    (activeRfq?.sourcingMode as any) === 'version_3';
  const isV2 =
    activeRfq?.sourcingMode === 'mode_2' ||
    (activeRfq?.sourcingMode as any) === 'v2' ||
    (activeRfq?.sourcingMode as any) === 'version_2';
  const quotesSealed = !isVendor && isBuyerQuotesSealed(activeRfq, currentRole);
  const isBuyerMode0 = isV0 && currentRole === 'buyer' && !isVendor;
  const unsealIso = resolveQuotesUnsealIso(activeRfq);

  const isPublic = useMemo(() => {
    return isPublicRfqForVendor(activeRfq, {
      vendorOpportunities,
      rfqs,
      currentUserSession,
      buyerVendors,
    });
  }, [activeRfq, vendorOpportunities, rfqs, currentUserSession, buyerVendors]);

  const isDownloaded = useMemo(() => {
    return isRfqDownloadedByVendor(activeRfq, {
      vendorUnlockedRfqIds,
      localUnlockedIds: locallyDownloaded ? [activeRfq?.rfqNumber || '', activeRfq?.id || ''] : [],
      vendorEmail: currentUserSession?.email,
      vendorId: currentUserSession?.orgId || (currentUserSession as any)?.vendorId || (currentUserSession as any)?.id,
    });
  }, [activeRfq, vendorUnlockedRfqIds, locallyDownloaded, currentUserSession]);

  // For direct buyer-uploaded vendors in Mode 1/2/3, no download or credit is required.
  // Mode 0 always requires download/credit even for own vendors.
  // Non-own vendors on Mode 2/3 still require download/credit.
  const isOwnMode3Vendor = useMemo(() => {
    if (!isV3 || !activeRfq) return false;
    const assignment = activeRfq.viewerAssignment;
    if (assignment?.hasAssignedVendors) return Boolean(assignment.isAssigned && (assignment as any).isDirectClient !== false);
    const email = String(currentUserSession?.email || '').toLowerCase().trim();
    const vendorRec = email ? buyerVendors?.find((v: any) => String(v?.email || '').toLowerCase().trim() === email) : null;
    if (vendorRec && activeRfq.buyerAccountId && (vendorRec.buyerId || vendorRec.buyerAccountId)) {
      const vb = String(vendorRec.buyerId || vendorRec.buyerAccountId || '').toLowerCase().trim();
      return vb === String(activeRfq.buyerAccountId).toLowerCase().trim();
    }
    if (vendorRec && activeRfq.buyerAccountName && vendorRec.addedByBuyerCompany) {
      return String(vendorRec.addedByBuyerCompany).toLowerCase().trim() === String(activeRfq.buyerAccountName).toLowerCase().trim();
    }
    return false;
  }, [isV3, activeRfq, currentUserSession?.email, buyerVendors]);

  const isPublicOpportunity = isV0 || (isV3 ? !isOwnMode3Vendor : (isPublic || Boolean((activeRfq as any)?.isPublic)));
  const requiresDownload = isPublicOpportunity && !isDownloaded;
  const isClosedOrExpired = activeRfq ? (activeRfq.status === 'Closed' || activeRfq.status === 'Expired') : false;
  const isSubmitDisabled = isClosedOrExpired || requiresDownload;

  const handleDownloadRfq = async () => {
    if (!activeRfq || isDownloading || isClosedOrExpired) return;
    setIsDownloading(true);
    try {
      let downloadData: any = null;
      if (typeof unlockRFQForVendor === 'function') {
        const unlockRes = await unlockRFQForVendor(activeRfq.rfqNumber);
        if (!unlockRes.success) {
          if (unlockRes.exhausted) {
            showToast(
              'Free Credits Exhausted',
              unlockRes.error || UI_STRINGS.vendorSubscriptionModal.subscriptionRequiredToastDesc,
              'warning'
            );
          } else {
            showToast('Download Failed', unlockRes.error || 'Could not download the RFQ.', 'warning');
          }
          setIsDownloading(false);
          return;
        }
        downloadData = (unlockRes as any).data;
      }

      if (!downloadData?.htmlBody) {
        try {
          const token = authClient.getToken();
          const res = await fetch(`/api/rfqs/${encodeURIComponent(activeRfq.rfqNumber)}/download`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
          });
          const json = await res.json().catch(() => null);
          if (res.ok && json?.success && json.data) {
            downloadData = json.data;
          }
        } catch {
          // Fallback to local HTML generation
        }
      }

      // Download only the RFQ specification HTML (matching the table's Download RFQ action);
      // attached RFQ documents are downloaded individually via handleDownloadAttachment.
      const htmlBody = downloadData?.htmlBody || generateRfqSpecHtml(activeRfq);
      const specBlob = new Blob([htmlBody], { type: 'text/html' });
      const specUrl = URL.createObjectURL(specBlob);
      const specLink = document.createElement('a');
      specLink.href = specUrl;
      specLink.download = `${activeRfq.rfqNumber}-specification.html`;
      document.body.appendChild(specLink);
      specLink.click();
      specLink.remove();
      URL.revokeObjectURL(specUrl);

      setLocallyDownloaded(true);
      showToast(
        'RFQ Downloaded',
        `Downloaded RFQ specification for ${activeRfq.rfqNumber}. Quote submission is now unlocked.`,
        'success'
      );
    } catch (err: unknown) {
      showToast(
        'Download Failed',
        err instanceof Error && err.message ? err.message : 'Could not download the RFQ specification.',
        'warning'
      );
    } finally {
      setIsDownloading(false);
    }
  };

  const syncUpdatedRfq = async (updatedRfq?: RFQItem | null) => {
    if (updatedRfq) {
      setLocalRfq(updatedRfq);
      if (onUpdate) onUpdate(updatedRfq);
      syncRFQRecord?.(updatedRfq);
    }
    if (typeof refreshRFQs === 'function') {
      await refreshRFQs();
    }
    await refreshFromDB();
  };

  const openCloseModal = () => {
    setCloseModalOpen(true);
  };

  const handleVendorAdded = async (vendor: VendorEntry) => {
    logger.info(
      'Added vendor from RFQ details',
      { vendorId: vendor.id, vendorName: vendor.name, rfqNumber: activeRfq?.rfqNumber },
      'RFQ_DETAILS'
    );
    await syncUpdatedRfq();
  };

  const handleCloseRFQ = async () => {
    if (!activeRfq || isClosing || isVendor) return;
    setIsClosing(true);
    try {
      const result = await updateRFQ(activeRfq.id, { status: 'Closed' });
      if (result.success) {
        showToast(
          DETAILS.closeSuccessTitle,
          formatString(DETAILS.closeSuccessMessage, { rfqNumber: activeRfq.rfqNumber }),
          'success'
        );
        setCloseModalOpen(false);
        await syncUpdatedRfq(result.rfq);
      } else {
        throw new Error(result.error || DETAILS.closeFailedMessage);
      }
    } catch (err: unknown) {
      const message = err instanceof Error && err.message ? err.message : DETAILS.closeFailedMessage;
      showToast(DETAILS.closeFailedTitle, message, 'warning');
    } finally {
      setIsClosing(false);
    }
  };

  const openExtendModal = () => {
    setExtensionDaysInput(String(DEFAULT_EXTENSION_DAYS));
    setExtendModalOpen(true);
  };

  const handleExtendRFQ = async () => {
    if (!activeRfq || isExtending || extensionDays === null) return;
    setIsExtending(true);
    try {
      const result = await extendRFQ(activeRfq.id, extensionDays);
      if (result.success) {
        const closingIso = resolveRfqClosingDeadline(result.rfq);
        const formattedDeadline = closingIso ? formatIndianDateTime(closingIso) : '';
        showToast(
          DETAILS.extensionSuccessTitle,
          formatString(DETAILS.extensionSuccessMessage, {
            rfqNumber: activeRfq.rfqNumber,
            duration: formatExtensionDayCount(extensionDays),
            newDeadline: formattedDeadline,
          }),
          'success'
        );
        setExtendModalOpen(false);
        await syncUpdatedRfq(result.rfq);
      } else {
        throw new Error(result.error || DETAILS.extensionFailedTitle);
      }
    } catch (err: any) {
      showToast(DETAILS.extensionFailedTitle, err?.message || DETAILS.extensionFailedTitle, 'warning');
    } finally {
      setIsExtending(false);
    }
  };

  const [selectedVendorKey, setSelectedVendorKey] = useState<string | null>(null);
  const [chatSearchText, setChatSearchText] = useState('');
  const [chatFilter, setChatFilter] = useState<'all' | 'pending' | 'answered'>('all');
  const [chatInputText, setChatInputText] = useState('');
  const [isSendingChatMessage, setIsSendingChatMessage] = useState(false);
  const chatBottomRef = React.useRef<HTMLDivElement>(null);

  const [replyModalInquiry, setReplyModalInquiry] = useState<RFQInquiry | null>(null);
  const [replyMessage, setReplyMessage] = useState('');
  const [isSubmittingReply, setIsSubmittingReply] = useState(false);
  const [expandedQuoteIds, setExpandedQuoteIds] = useState<Set<string>>(new Set());

  const toggleQuoteExpand = (vendorId: string) => {
    setExpandedQuoteIds((prev) => {
      const next = new Set(prev);
      if (next.has(vendorId)) {
        next.delete(vendorId);
      } else {
        next.add(vendorId);
      }
      return next;
    });
  };

  // ─── Information Broadcast State & Handlers ───
  const [broadcastTitle, setBroadcastTitle] = useState('');
  const [broadcastMessage, setBroadcastMessage] = useState('');
  const [broadcastAttachments, setBroadcastAttachments] = useState<RFQAttachment[]>([]);
  const [isPublishingBroadcast, setIsPublishingBroadcast] = useState(false);
  const [isUploadingBroadcastAttachment, setIsUploadingBroadcastAttachment] = useState(false);
  const [isBroadcastComposerExpanded, setIsBroadcastComposerExpanded] = useState(false);
  const broadcastFileInputRef = useRef<HTMLInputElement>(null);
  const clarificationsRef = useRef<HTMLDivElement>(null);
  const vendorChatInputRef = useRef<HTMLTextAreaElement>(null);

  const handleBroadcastFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setIsUploadingBroadcastAttachment(true);
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const res = await uploadRFQAttachment(file);
        if (res.success && res.data) {
          setBroadcastAttachments((prev) => [...prev, res.data!]);
        } else {
          showToast('Upload Failed', res.error || `Failed to upload ${file.name}`, 'warning');
        }
      }
    } catch {
      showToast('Upload Failed', 'Error uploading attachment.', 'warning');
    } finally {
      setIsUploadingBroadcastAttachment(false);
      if (e.target) e.target.value = '';
    }
  };

  const handleRemoveBroadcastAttachment = (indexToRemove: number) => {
    setBroadcastAttachments((prev) => prev.filter((_, idx) => idx !== indexToRemove));
  };

  const handlePublishBroadcast = async () => {
    const text = broadcastMessage.trim();
    if (!text || !activeRfq || isPublishingBroadcast) return;
    setIsPublishingBroadcast(true);
    try {
      const res = await publishRFQBroadcast(activeRfq.id, {
        title: broadcastTitle.trim() || undefined,
        message: text,
        attachments: broadcastAttachments,
      });
      if (!res.success) {
        showToast('Broadcast Failed', res.error || 'Failed to publish broadcast announcement.', 'warning');
        return;
      }
      const updatedRfq = res.rfq || {
        ...activeRfq,
        broadcasts: [...(activeRfq.broadcasts || []), res.data!],
      };
      setLocalRfq(updatedRfq);
      if (onUpdate) onUpdate(updatedRfq);
      syncRFQRecord?.(updatedRfq);
      setBroadcastTitle('');
      setBroadcastMessage('');
      setBroadcastAttachments([]);
      setIsBroadcastComposerExpanded(false);
      await syncUpdatedRfq();
      showToast('Broadcast Published', 'Information broadcast successfully shared with all participating vendors.', 'success');
    } catch (err: unknown) {
      showToast('Broadcast Failed', err instanceof Error ? err.message : 'Error publishing broadcast.', 'warning');
    } finally {
      setIsPublishingBroadcast(false);
    }
  };

  const handleDownloadAttachment = async (att: RFQAttachment) => {
    try {
      let downloadBlob =
        attachmentPreview?.file?.id === att.id && attachmentPreview.blob
          ? attachmentPreview.blob
          : null;

      if (!downloadBlob) {
        const token = authClient.getToken();
        const res = await fetch(rfqAttachmentUrl(att.id), {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok) {
          showToast('Download Failed', 'Could not download the requested document.', 'warning');
          return;
        }
        downloadBlob = await res.blob();
      }

      const octetBlob = new Blob([downloadBlob], { type: 'application/octet-stream' });
      const url = window.URL.createObjectURL(octetBlob);
      const link = document.createElement('a');
      link.style.display = 'none';
      link.href = url;
      link.download = att.fileName || 'attachment';
      document.body.appendChild(link);
      link.click();
      setTimeout(() => {
        if (document.body.contains(link)) {
          document.body.removeChild(link);
        }
        window.URL.revokeObjectURL(url);
      }, 1000);
    } catch {
      showToast('Download Error', 'An error occurred while downloading the attachment.', 'warning');
    }
  };

  const handleDownloadBroadcastAttachment = handleDownloadAttachment;

  const handleInitiatePrivateReply = (bcast: RFQBroadcast) => {
    const refHeader = bcast.title ? `[Re Broadcast: "${bcast.title}"] ` : `[Re Broadcast: "${bcast.message.slice(0, 30)}..."] `;
    setChatInputText((prev) => (prev ? `${prev}\n${refHeader}` : refHeader));
    if (clarificationsRef.current) {
      clarificationsRef.current.scrollIntoView({ behavior: 'smooth' });
    }
    if (vendorChatInputRef.current) {
      vendorChatInputRef.current.focus();
    }
    showToast(
      'Private Clarification Desk',
      'Your response will be sent privately to the buyer. It is never visible to other vendors.',
      'info'
    );
  };

  const checkIsProcucevVendor = useCallback(
    (
      vendorId?: string | null,
      vendorName?: string | null,
      vendorEmail?: string | null,
      extra?: any
    ): boolean => {
      // 1. Direct explicit category checks on provided object
      const category = extra?.vendorCategory || extra?.category;
      if (category === 'Procucev Network' || category === 'Procucev - AI Rec') return true;
      if (category === 'Client List') return false;

      // 2. Check activeRfq.quotes for explicit vendorCategory
      if (activeRfq && Array.isArray(activeRfq.quotes)) {
        const matchedQuote = activeRfq.quotes.find((q: any) =>
          (vendorId && q.vendorId && String(q.vendorId).toLowerCase() === String(vendorId).toLowerCase()) ||
          (vendorName && q.vendorName && String(q.vendorName).toLowerCase().trim() === String(vendorName).toLowerCase().trim())
        );
        if (matchedQuote) {
          if (matchedQuote.vendorCategory === 'Procucev Network' || matchedQuote.vendorCategory === 'Procucev - AI Rec') {
            return true;
          }
          if (matchedQuote.vendorCategory === 'Client List') {
            return false;
          }
        }
      }

      // 3. Check activeRfq.assignedVendors
      if (activeRfq && Array.isArray(activeRfq.assignedVendors)) {
        const matchedAssigned = activeRfq.assignedVendors.find((v: any) => {
          if (typeof v === 'string') {
            return (vendorId && v === vendorId) || (vendorName && v === vendorName);
          }
          const aId = v.id || v.vendorId;
          const aName = v.name || v.companyName || v.vendorName;
          return (
            (vendorId && aId && String(aId).toLowerCase() === String(vendorId).toLowerCase()) ||
            (vendorEmail && v.email && String(v.email).toLowerCase() === String(vendorEmail).toLowerCase()) ||
            (vendorName && aName && String(aName).toLowerCase().trim() === String(vendorName).toLowerCase().trim())
          );
        });
        if (matchedAssigned && typeof matchedAssigned === 'object') {
          const vCat = (matchedAssigned as any).vendorCategory;
          if (vCat === 'Procucev Network' || vCat === 'Procucev - AI Rec') {
            return true;
          }
          if (vCat === 'Client List') {
            return false;
          }
          if (
            isBuyerUploaded({
              id: (matchedAssigned as any).id || (matchedAssigned as any).vendorId || undefined,
              source: matchedAssigned.source ?? undefined,
              buyerId: matchedAssigned.buyerId ?? undefined,
              buyerAccountId: matchedAssigned.buyerAccountId ?? undefined,
              addedByBuyerCompany: matchedAssigned.addedByBuyerCompany ?? undefined,
              isBuyerUploaded: (matchedAssigned as any).isBuyerUploaded,
              isProcucevNetwork: (matchedAssigned as any).isProcucevNetwork,
              isOwnVendor: (matchedAssigned as any).isOwnVendor,
            } as any)
          ) {
            return false;
          }
        }
      }

      // 4. Check buyerVendors list from useApp()
      if (Array.isArray(buyerVendors)) {
        const matchedBuyer = buyerVendors.find((bv: any) =>
          (vendorId && bv.id && String(bv.id).toLowerCase() === String(vendorId).toLowerCase()) ||
          (vendorEmail && bv.email && String(bv.email).toLowerCase() === String(vendorEmail).toLowerCase()) ||
          (vendorName && bv.name && String(bv.name).toLowerCase().trim() === String(vendorName).toLowerCase().trim())
        );
        if (matchedBuyer) {
          if (isBuyerUploaded(matchedBuyer)) return false;
          return isProcucevVendor(matchedBuyer);
        }
      }

      // 5. Check if the provided object or ID qualifies as buyer uploaded
      if (extra && isBuyerUploaded(extra)) return false;

      // 6. If extra explicitly has Procucev sources
      const src = String(extra?.source || '').toLowerCase().trim();
      if (src === 'procucev_network' || src === 'category_manager_upload' || src === 'self_onboarded' || src === 'excel') {
        return true;
      }

      // 7. V3 (Autonomous) default: the mode sources only from the Procucev
      // network under double-blind, so any assigned vendor that reached this
      // point without being confirmed a client/buyer vendor (steps 1–5 already
      // returned false for those) is a Procucev vendor and must be confidential.
      // This covers backend-populated V3 assignments that carry no explicit tag.
      if (isV3) {
        return true;
      }

      return false;
    },
    [activeRfq, buyerVendors, isV3]
  );

  const vendorChannels = useMemo<VendorChatChannel[]>(() => {
    if (!activeRfq) return [];

    // ─── If Vendor View: Strictly ONLY show this vendor's direct conversation with the buyer ───
    if (isVendor) {
      // The vendor's own name from the session. Empty when the session has none, so no inquiry is matched by a made-up name.
      const vName = currentUserSession?.name || '';
      const vEmail = currentUserSession?.email || null;
      const vId = currentUserSession?.id || null;

      const inquiries = Array.isArray(activeRfq.inquiries) ? activeRfq.inquiries : [];
      const matchedInqs = inquiries.filter(
        (inq) =>
          (vEmail && inq.vendorEmail && inq.vendorEmail.toLowerCase() === vEmail.toLowerCase()) ||
          (vId && inq.vendorId && inq.vendorId === vId) ||
          (vName && inq.vendorName && inq.vendorName.toLowerCase() === vName.toLowerCase())
      );

      const msgs: Array<{
        id: string;
        senderRole: 'vendor' | 'buyer';
        senderName: string;
        senderEmail?: string | null;
        message: string;
        timestamp: string;
      }> = [];

      (matchedInqs.length > 0 ? matchedInqs : inquiries).forEach((inq) => {
        if (Array.isArray(inq.messages) && inq.messages.length > 0) {
          msgs.push(...inq.messages);
        } else {
          if (inq.message) {
            msgs.push({
              id: `msg-${inq.id}-v`,
              senderRole: 'vendor',
              senderName: inq.vendorName || vName || DETAILS.nameNotRecorded,
              senderEmail: inq.vendorEmail,
              message: inq.message,
              timestamp: inq.createdAt || new Date().toISOString(),
            });
          }
          if (inq.reply) {
            msgs.push({
              id: `msg-${inq.id}-b`,
              senderRole: 'buyer',
              senderName: inq.repliedBy || DETAILS.nameNotRecorded,
              message: inq.reply,
              timestamp: inq.repliedAt || inq.createdAt || new Date().toISOString(),
            });
          }
        }
      });

      msgs.sort((a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime());

      const latestInq = matchedInqs.length > 0 ? matchedInqs[matchedInqs.length - 1] : inquiries[0];
      const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
      const isProc = checkIsProcucevVendor(vId || latestInq?.vendorId, vName, vEmail, latestInq || currentUserSession);

      return [
        {
          key: 'vendor-direct-channel',
          vendorId: vId || latestInq?.vendorId,
          vendorName: vName,
          vendorEmail: vEmail,
          inquiryId: latestInq?.id,
          inquiry: latestInq,
          messages: msgs,
          status: latestInq?.status || (latestInq?.reply ? 'answered' : (latestInq ? 'open' : 'no_messages')),
          lastMessage: lastMsg
            ? { message: lastMsg.message, timestamp: lastMsg.timestamp, senderRole: lastMsg.senderRole }
            : undefined,
          isProcucev: isProc,
        },
      ];
    }

    // ─── Buyer View: If RFQ is V0, strictly hide all vendor inquiry channels for buyer ───
    if (isV0) return [];

    // ─── Buyer View: Aggregate all vendor channels (V1, V2, V3) ───
    const map = new Map<string, VendorChatChannel>();

    // 1. Inquiries
    const inquiries = Array.isArray(activeRfq.inquiries) ? activeRfq.inquiries : [];
    inquiries.forEach((inq) => {
      const isProc = checkIsProcucevVendor(inq.vendorId, inq.vendorName, inq.vendorEmail, inq);

      const key = inq.vendorId || inq.vendorEmail || inq.vendorName || inq.id;
      const msgs = Array.isArray(inq.messages) && inq.messages.length > 0
        ? inq.messages
        : [
            ...(inq.message
              ? [
                  {
                    id: `msg-${inq.id}-vendor`,
                    senderRole: 'vendor' as const,
                    senderName: inq.vendorName,
                    senderEmail: inq.vendorEmail,
                    message: inq.message,
                    timestamp: inq.createdAt || new Date().toISOString(),
                  },
                ]
              : []),
            ...(inq.reply
              ? [
                  {
                    id: `msg-${inq.id}-buyer`,
                    senderRole: 'buyer' as const,
                    senderName: inq.repliedBy || DETAILS.nameNotRecorded,
                    message: inq.reply,
                    timestamp: inq.repliedAt || inq.createdAt || new Date().toISOString(),
                  },
                ]
              : []),
          ];

      const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;

      const hideChannelContact = isProc && !canViewVendorContacts;
      map.set(key, {
        key,
        vendorId: inq.vendorId,
        vendorName: inq.vendorName || 'Vendor',
        vendorEmail: hideChannelContact ? undefined : inq.vendorEmail,
        inquiryId: inq.id,
        inquiry: inq,
        messages: msgs,
        status: inq.status || (inq.reply ? 'answered' : 'open'),
        lastMessage: lastMsg
          ? { message: lastMsg.message, timestamp: lastMsg.timestamp, senderRole: lastMsg.senderRole }
          : undefined,
        isProcucev: isProc,
      });
    });

    // 2. Assigned Vendors
    const assigned = Array.isArray(activeRfq.assignedVendors) ? activeRfq.assignedVendors : [];
    assigned.forEach((v: any) => {
      const vId = typeof v === 'string' ? v : v.id || v.email || v.name;
      const vName = typeof v === 'string' ? v : v.name || DETAILS.nameNotRecorded;
      const vEmail = typeof v === 'string' ? null : v.email;
      const vContact = typeof v === 'string' ? null : v.contactPerson;
      const vPhone = typeof v === 'string' ? null : v.phone;

      const isProc = checkIsProcucevVendor(
        typeof v === 'string' ? v : v.id,
        vName,
        vEmail,
        typeof v === 'object' ? v : undefined
      );

      const hideAssignedContact = isProc && !canViewVendorContacts;
      // Retain the classification for the buyer-only filter below.
      const key = vId || vEmail || vName;
      const existing = Array.from(map.values()).find(
        (c) => (vEmail && c.vendorEmail === vEmail) || c.vendorName === vName || (vId && c.vendorId === vId)
      );

      if (!existing) {
        map.set(key, {
          key,
          vendorId: typeof v === 'string' ? v : v.id,
          vendorName: vName,
          vendorEmail: hideAssignedContact ? undefined : vEmail,
          messages: [],
          status: 'no_messages',
          contactPerson: hideAssignedContact ? undefined : vContact,
          phone: hideAssignedContact ? undefined : vPhone,
          isProcucev: isProc,
        });
      } else {
        if (!existing.contactPerson && vContact && !hideAssignedContact) existing.contactPerson = vContact;
        if (!existing.phone && vPhone && !hideAssignedContact) existing.phone = vPhone;
        if (existing.isProcucev === undefined) existing.isProcucev = isProc;
      }
    });

    // 3. Quoted Vendors
    const quotes = !quotesSealed && Array.isArray(activeRfq.quotes) ? activeRfq.quotes : [];
    quotes.forEach((q: any) => {
      const isProc = checkIsProcucevVendor(q.vendorId, q.vendorName, q.vendorEmail, q);
      // Procucev/internal vendors are shown by name only.
      const vId = q.vendorId || q.vendorName;
      const key = vId || q.vendorName;
      const existing = Array.from(map.values()).find(
        (c) => c.vendorName === q.vendorName || (q.vendorId && c.vendorId === q.vendorId)
      );

      if (!existing) {
        map.set(key, {
          key,
          vendorId: q.vendorId,
          vendorName: q.vendorName || 'Quoting Vendor',
          messages: [],
          status: 'no_messages',
          isProcucev: isProc,
        });
      } else if (existing.isProcucev === undefined) {
        existing.isProcucev = isProc;
      }
    });

    return Array.from(map.values())
      .filter((channel) => !channel.isProcucev)
      .sort((a, b) => {
        if (a.status === 'open' && b.status !== 'open') return -1;
        if (b.status === 'open' && a.status !== 'open') return 1;
        if (a.messages.length > 0 && b.messages.length === 0) return -1;
        if (b.messages.length > 0 && a.messages.length === 0) return 1;
        return 0;
      });
  }, [activeRfq, isVendor, isV0, currentUserSession, checkIsProcucevVendor, quotesSealed, canViewVendorContacts]);

  // Live vendor presence state (Online / Offline based on heartbeat / session activity)
  const [onlineVendors, setOnlineVendors] = useState<Set<string>>(new Set());

  const presenceIdentifiers = useMemo(() => {
    if (isVendor) return [];
    return Array.from(
      new Set(
        vendorChannels.flatMap((c) => [c.vendorEmail, c.vendorId].filter(Boolean) as string[])
      )
    ).sort();
  }, [vendorChannels, isVendor]);
  const presenceKey = presenceIdentifiers.join('|');

  useEffect(() => {
    if (isVendor || !presenceKey) return;
    let mounted = true;
    const identifiers = presenceKey.split('|').filter(Boolean);
    const fetchPresence = async () => {
      const res = await getVendorPresence(identifiers);
      if (mounted && res.success && Array.isArray(res.onlineVendors)) {
        setOnlineVendors(new Set(res.onlineVendors.map((s) => s.toLowerCase())));
      }
    };

    void fetchPresence();
    // Paused in a hidden tab; showing the tab again re-reads presence once and resumes.
    const stopPolling = startVisibleInterval(() => {
      void fetchPresence();
    }, PRESENCE_POLL_INTERVAL_MS);
    return () => {
      mounted = false;
      stopPolling();
    };
  }, [presenceKey, isVendor]);

  // Set default selected vendor
  useEffect(() => {
    if (!selectedVendorKey && vendorChannels.length > 0) {
      setSelectedVendorKey(vendorChannels[0].key);
    } else if (
      selectedVendorKey &&
      !vendorChannels.some((c) => c.key === selectedVendorKey) &&
      vendorChannels.length > 0
    ) {
      setSelectedVendorKey(vendorChannels[0].key);
    }
  }, [vendorChannels, selectedVendorKey]);

  const activeChannel = useMemo(() => {
    return vendorChannels.find((c) => c.key === selectedVendorKey) || vendorChannels[0] || null;
  }, [vendorChannels, selectedVendorKey]);

  useEffect(() => {
    if (chatBottomRef.current) {
      chatBottomRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [selectedVendorKey, activeChannel?.messages?.length]);

  const filteredChannels = useMemo(() => {
    let list = vendorChannels;
    if (chatFilter === 'pending') {
      list = list.filter((c) => c.status === 'open');
    } else if (chatFilter === 'answered') {
      list = list.filter((c) => c.status === 'answered');
    }
    const q = chatSearchText.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (c) =>
        c.vendorName.toLowerCase().includes(q) ||
        (c.vendorEmail && c.vendorEmail.toLowerCase().includes(q)) ||
        (c.contactPerson && c.contactPerson.toLowerCase().includes(q))
    );
  }, [vendorChannels, chatFilter, chatSearchText]);

  const handleSendChatMessage = async (customMessage?: string) => {
    const textToSend = (customMessage || chatInputText).trim();
    if (!textToSend || !activeRfq || isSendingChatMessage) return;

    setIsSendingChatMessage(true);
    try {
      if (isVendor) {
        // Vendor submitting question / clarification to Buyer. The thread changes only
        // after the server returns the stored inquiry, so a failed send adds nothing.
        const res = await submitRFQInquiry(activeRfq.id || activeRfq.rfqNumber, {
          message: textToSend,
          vendorName: currentUserSession?.name || undefined,
          vendorEmail: currentUserSession?.email || null,
        });
        if (!res.success) {
          showToast(DETAILS.sendFailedTitle, res.error || DETAILS.sendFailedMessage, 'warning');
          return;
        }
        if (res.rfq) {
          setLocalRfq(res.rfq);
          if (onUpdate) onUpdate(res.rfq);
          syncRFQRecord?.(res.rfq);
        }

        setChatInputText('');
        await syncUpdatedRfq();
        showToast(DETAILS.clarificationSentTitle, DETAILS.clarificationSentToBuyer, 'success');
      } else {
        // Buyer replying to Vendor
        if (!activeChannel) return;

        if (activeChannel.inquiryId) {
          const res = await replyToRFQInquiry(activeRfq.id || activeRfq.rfqNumber, activeChannel.inquiryId, {
            reply: textToSend,
            repliedBy: currentUserSession?.name,
          });
          if (!res.success) {
            showToast(DETAILS.sendFailedTitle, res.error || DETAILS.sendFailedMessage, 'warning');
            return;
          }
          if (res.rfq) {
            setLocalRfq(res.rfq);
            if (onUpdate) onUpdate(res.rfq);
            syncRFQRecord?.(res.rfq);
          }
        } else {
          // A new thread stores the sender's name, so a session without one cannot send it.
          const senderName = currentUserSession?.name || currentUserSession?.email || null;
          if (!senderName) {
            showToast(DETAILS.sessionIdentityMissingTitle, DETAILS.sessionIdentityMissingMessage, 'warning');
            return;
          }
          // The stored inquiry id is the server's. Only the request payload carries these random ids.
          const timestamp = new Date().toISOString();
          const newInquiry: RFQInquiry = {
            id: globalThis.crypto.randomUUID(),
            rfqNumber: activeRfq.rfqNumber,
            rfqId: activeRfq.id,
            vendorId: activeChannel.vendorId,
            vendorName: activeChannel.vendorName,
            vendorEmail: activeChannel.vendorEmail,
            message: textToSend,
            createdAt: timestamp,
            reply: textToSend,
            repliedAt: timestamp,
            repliedBy: senderName,
            status: 'answered',
            messages: [
              {
                id: globalThis.crypto.randomUUID(),
                senderRole: 'buyer',
                senderName,
                // senderEmail intentionally omitted: buyer email must not be
                // exposed to vendor-side views via the inquiry message thread.
                message: textToSend,
                timestamp,
              },
            ],
          };
          const updatedInquiries = [...(activeRfq.inquiries || []), newInquiry];
          const res = await updateRFQ(activeRfq.id, { inquiries: updatedInquiries });
          if (!res.success) {
            showToast(DETAILS.sendFailedTitle, res.error || DETAILS.sendFailedMessage, 'warning');
            return;
          }
          setLocalRfq(res.rfq);
          if (onUpdate) onUpdate(res.rfq);
          syncRFQRecord?.(res.rfq);
        }

        setChatInputText('');
        await syncUpdatedRfq();
        showToast(
          DETAILS.clarificationSentTitle,
          formatString(DETAILS.clarificationDispatchedTemplate, { vendorName: activeChannel.vendorName }),
          'success'
        );
      }
    } catch (err: unknown) {
      showToast(DETAILS.sendFailedTitle, err instanceof Error && err.message ? err.message : DETAILS.sendFailedMessage, 'warning');
    } finally {
      setIsSendingChatMessage(false);
    }
  };

  const handleSendReply = async () => {
    if (!replyModalInquiry || !replyMessage.trim() || !activeRfq) return;
    setIsSubmittingReply(true);
    try {
      const res = await replyToRFQInquiry(activeRfq.id || activeRfq.rfqNumber, replyModalInquiry.id, {
        reply: replyMessage.trim(),
        repliedBy: currentUserSession?.name,
      });
      if (!res.success) {
        // The dialog stays open with the reply text so the buyer can send it again.
        showToast(DETAILS.replyFailedTitle, res.error || DETAILS.replyFailedMessage, 'warning');
        return;
      }
      if (res.rfq) {
        setLocalRfq(res.rfq);
        if (onUpdate) onUpdate(res.rfq);
        syncRFQRecord?.(res.rfq);
      }
      await syncUpdatedRfq();
      setReplyModalInquiry(null);
      setReplyMessage('');
      showToast(
        DETAILS.clarificationAnsweredTitle,
        formatString(DETAILS.replyDispatchedTemplate, { vendorName: replyModalInquiry.vendorName }),
        'success'
      );
    } catch (err: unknown) {
      showToast(DETAILS.replyFailedTitle, err instanceof Error && err.message ? err.message : DETAILS.replyFailedMessage, 'warning');
    } finally {
      setIsSubmittingReply(false);
    }
  };

  const [attachmentPreview, setAttachmentPreview] = useState<AttachmentPreviewState | null>(null);
  const previewRequestIdRef = useRef(0);
  const activeObjectUrlRef = useRef<string | null>(null);

  const revokeActivePreviewUrl = useCallback(() => {
    if (activeObjectUrlRef.current) {
      if (typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(activeObjectUrlRef.current);
      }
      activeObjectUrlRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      revokeActivePreviewUrl();
    };
  }, [revokeActivePreviewUrl]);

  const handleCloseAttachmentPreview = useCallback(() => {
    previewRequestIdRef.current += 1;
    revokeActivePreviewUrl();
    setAttachmentPreview(null);
  }, [revokeActivePreviewUrl]);

  // GET /api/rfqs/attachments/:id requires authentication, and this app's
  // session token lives only in localStorage (never a cookie) — a plain
  // `<a href>` navigation carries no Authorization header, so it always 401s.
  // Calling window.open asynchronously after fetch() is also blocked by browser
  // popup blockers and fails on .eml / Office files. Instead, open a declarative
  // React preview modal synchronously and bind a blob URL once loaded so both
  // inline previews (.eml/.pdf/images/text) and synchronous Download / New Tab
  // links work reliably across every browser.
  const handleViewAttachment = async (file: RFQAttachment) => {
    const requestId = previewRequestIdRef.current + 1;
    previewRequestIdRef.current = requestId;
    revokeActivePreviewUrl();

    const declaredMime = file.mimeType || (file as RFQAttachment & { type?: string }).type || '';
    setAttachmentPreview({
      file,
      status: 'loading',
      previewKind: 'download',
      resolvedMime: declaredMime,
      objectUrl: null,
      textContent: null,
      emailPreview: null,
      errorMessage: null,
    });

    try {
      const token = authClient.getToken();
      const res = await fetch(rfqAttachmentUrl(file.id), {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) {
        const errorBody = typeof res.json === 'function' ? await res.json().catch(() => null) : null;
        const serverError =
          errorBody && typeof errorBody === 'object' && typeof (errorBody as { error?: unknown }).error === 'string'
            ? (errorBody as { error: string }).error
            : '';
        throw new Error(serverError || DETAILS.attachmentLoadFailed);
      }

      const rawBlob = await res.blob();
      const responseContentType = typeof res.headers?.get === 'function' ? res.headers.get('content-type') : null;
      const normalized = normalizeAttachmentBlob(rawBlob, file.fileName, responseContentType, declaredMime);

      let emailPreview: ParsedEmlPreview | null = null;
      let textContent: string | null = null;
      if (normalized.previewKind === 'email') {
        const rawText = await readBlobAsText(normalized.blob);
        emailPreview = parseEmlContent(rawText);
      } else if (normalized.previewKind === 'text') {
        textContent = await readBlobAsText(normalized.blob);
      }

      if (previewRequestIdRef.current !== requestId) {
        return;
      }

      const objectUrl = URL.createObjectURL(normalized.blob);
      activeObjectUrlRef.current = objectUrl;
      logger.info(
        'Opened supporting document preview',
        {
          attachmentId: file.id,
          fileName: file.fileName,
          previewKind: normalized.previewKind,
          resolvedMime: normalized.resolvedMime,
        },
        'RFQ_DETAILS'
      );

      setAttachmentPreview({
        file,
        status: 'ready',
        previewKind: normalized.previewKind,
        resolvedMime: normalized.resolvedMime,
        objectUrl,
        blob: normalized.blob,
        textContent,
        emailPreview,
        errorMessage: null,
      });
    } catch (err: unknown) {
      if (previewRequestIdRef.current !== requestId) {
        return;
      }
      const message = err instanceof Error && err.message ? err.message : DETAILS.attachmentLoadFailed;
      logger.warn(
        'Failed to open supporting document preview',
        {
          attachmentId: file.id,
          fileName: file.fileName,
          error: message,
        },
        'RFQ_DETAILS'
      );
      setAttachmentPreview({
        file,
        status: 'error',
        previewKind: 'download',
        resolvedMime: declaredMime,
        objectUrl: null,
        textContent: null,
        emailPreview: null,
        errorMessage: message,
      });
      showToast(DETAILS.attachmentOpenFailedTitle, message, 'warning');
    }
  };

  // Memoised because the `|| []` fallback would otherwise hand every dependent
  // memo a fresh array on each render, recomputing the filter and the CSV needlessly.
  const lineItems = useMemo(() => rfq?.extractedEntities || [], [rfq?.extractedEntities]);

  /** Minor categories actually present, so the filter never offers an empty option. */
  const minorCategories = useMemo(
    () => Array.from(new Set(lineItems.map((i) => i.minorCategory).filter(Boolean))).sort(),
    [lineItems]
  );

  const filteredItems = useMemo(() => {
    const term = itemSearch.trim().toLowerCase();
    return lineItems.filter((item) => {
      const matchesMinor = minorFilter === ALL_MINORS || item.minorCategory === minorFilter;
      const matchesTerm =
        term === '' ||
        `${item.itemName} ${item.technicalSpecs} ${item.majorCategory} ${item.minorCategory} ${item.unit}`
          .toLowerCase()
          .includes(term);
      return matchesMinor && matchesTerm;
    });
  }, [lineItems, itemSearch, minorFilter]);

  /**
   * Sorted view of the filtered rows.
   *
   * Unsorted by default, because a BOQ's own order carries meaning the buyer put
   * there. Comparisons are stable: `sort` on a copy, and equal keys keep their
   * document order so re-sorting on one column never scrambles the rest.
   */
  const visibleItems = useMemo(() => {
    if (!sortKey) return filteredItems;
    const direction = sortDirection === 'asc' ? 1 : -1;
    const compare = (a: ExtractedEntity, b: ExtractedEntity): number => {
      if (sortKey === 'quantity') return (a.quantity - b.quantity) * direction;
      if (sortKey === 'targetDate') {
        // Rows with no date sort last in either direction, so an unanswered field
        // never displaces a real deadline from the top of the list.
        if (!a.targetDate) return 1;
        if (!b.targetDate) return -1;
        return a.targetDate.localeCompare(b.targetDate) * direction;
      }
      const left = sortKey === 'item' ? a.itemName : `${a.majorCategory} ${a.minorCategory}`;
      const right = sortKey === 'item' ? b.itemName : `${b.majorCategory} ${b.minorCategory}`;
      return left.localeCompare(right) * direction;
    };
    return [...filteredItems].sort(compare);
  }, [filteredItems, sortKey, sortDirection]);

  /** Click a column: sort ascending, then flip, on the same column. */
  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'));
      return;
    }
    setSortKey(key);
    setSortDirection('asc');
  };

  /** Sort control for the mobile card list, where there is no column to click. */
  const sortSelectValue = sortKey ? `${sortKey}:${sortDirection}` : '';
  const onSortSelectChange = (value: string) => {
    if (!value) {
      setSortKey(null);
      return;
    }
    const [key, direction] = value.split(':') as [SortKey, SortDirection];
    setSortKey(key);
    setSortDirection(direction);
  };

  const filtersApplied = itemSearch.trim() !== '' || minorFilter !== ALL_MINORS;
  const clearFilters = () => {
    setItemSearch('');
    setMinorFilter(ALL_MINORS);
  };

  /**
   * A data URL rather than a generated blob and a synthetic click: the anchor is
   * declarative, so React owns the DOM and the export needs no direct DOM calls.
   */
  const csvHref = useMemo(
    () => `data:text/csv;charset=utf-8,${encodeURIComponent(lineItemsToCsv(lineItems))}`,
    [lineItems]
  );

  if (!activeRfq) {
    return (
      <div className="max-w-3xl mx-auto p-8 sm:p-12 text-center rounded-2xl space-y-3 border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80">
        <AlertCircle size={32} className="mx-auto text-amber-500" />
        <h2 className="text-base font-bold text-slate-900 dark:text-white">{DETAILS.notFoundTitle}</h2>
        <p className="text-xs text-slate-500 dark:text-gray-400 max-w-md mx-auto">{DETAILS.notFoundMessage}</p>
        <button onClick={onBack} className="btn btn-secondary btn-sm font-bold inline-flex items-center gap-1.5">
          <ArrowLeft size={13} /> {DETAILS.backAction}
        </button>
      </div>
    );
  }

  const mode = SOURCING_MODES.find((m) => m.id === activeRfq.sourcingMode);
  const remarksDisplay = resolveRfqRemarksDisplay(activeRfq, lineItems, {
    paymentTerms: DETAILS.paymentTermsLabel,
    termsAndConditions: DETAILS.termsAndConditionsLabel,
    remarks: DETAILS.generalRemarksLabel,
    otherInformation: DETAILS.otherInformationLabel,
  });
  const attachments = activeRfq.attachments || [];
  const quotes = quotesSealed ? [] : (activeRfq.quotes || []);
  const resolvedTargetDeliveryDate =
    activeRfq.targetDeliveryDate ||
    (activeRfq as any).target_delivery_date ||
    (activeRfq as any).deadline ||
    (activeRfq as any).deliveryDate ||
    lineItems.find((i) => i.targetDate)?.targetDate ||
    '';
  const countdown = deliveryCountdown(daysUntil(resolvedTargetDeliveryDate));
  const totalQuantity = filteredItems.reduce((sum, item) => sum + item.quantity, 0);

  const isDateValue = (val: unknown): boolean => {
    if (!val || typeof val !== 'string') return false;
    const trimmed = val.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return true;
    if (/^\d{1,2}\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4}/i.test(trimmed)) return true;
    if (/^\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}/.test(trimmed)) return true;
    return false;
  };

  const resolvedVendorId =
    currentUserSession?.orgId ?? (currentUserSession as any)?.vendorId ?? (activeRfq as any)?.viewerVendorId ?? null;
  const isVendorQuote = (q: any) =>
    isVendorQuoteMatch(q, {
      vendorId: resolvedVendorId,
      email: currentUserSession?.email ?? null,
      names: [currentUserSession?.orgName ?? currentUserSession?.name ?? null],
    });

  const myQuote = (quotes || []).find(isVendorQuote);
  const isAwardedToViewer = isRfqAwardedToVendor({
    awardedVendorId: (activeRfq as any)?.awardedVendorId,
    awardedVendor: activeRfq.awardedVendor,
    quotes: myQuote ? [myQuote as any] : [],
    vendorId: resolvedVendorId,
    email: currentUserSession?.email,
    vendorName: currentUserSession?.orgName ?? currentUserSession?.name,
  });
  const { isBuyerHidden } = resolveVendorBuyerVisibility({
    buyerDetailsHidden: (activeRfq as any)?.buyerDetailsHidden,
    quotes: myQuote ? [myQuote as any] : [],
    sourcingMode: activeRfq.sourcingMode,
    isAwarded: isAwardedToViewer,
  });

  const canViewBuyerDetails = !isVendor || !isBuyerHidden;

  const candidateNames = isVendor
    ? [
        (activeRfq as any).buyerCompany,
        (activeRfq as any).buyerAccountName,
        (activeRfq as any).raisedByName,
        (activeRfq as any).buyerName,
        (activeRfq as any).buyerContact,
        (activeRfq as any).contactPerson,
        (activeRfq as any).userName,
        (activeRfq as any).requestedBy,
      ]
    : [
        (activeRfq as any).raisedByName,
        (activeRfq as any).buyerName,
        (activeRfq as any).buyerContact,
        (activeRfq as any).contactPerson,
        (activeRfq as any).userName,
        (activeRfq as any).requestedBy,
        activeBuyerAccount?.contactPerson,
        currentUserSession?.name,
        activeBuyerAccount?.organizationName,
        (activeRfq as any).buyerAccountName,
      ];

  const validName = candidateNames.find(
    (name) => typeof name === 'string' && name.trim().length > 0 && !isDateValue(name)
  )?.trim();

  const fallbackFromEmail = (
    activeRfq.raisedByEmail ||
    (activeRfq as any).buyerEmail ||
    (activeRfq as any).corporateEmail ||
    (activeRfq as any).userEmail ||
    (activeRfq as any).sourceEmail ||
    (!isVendor ? activeBuyerAccount?.corporateEmail : '') ||
    (!isVendor ? currentUserSession?.email : '') ||
    ''
  )
    .split('@')[0]
    ?.replace(/[._-]/g, ' ')
    ?.replace(/\b\w/g, (c: string) => c.toUpperCase());

  const requestedByName = isVendor && !canViewBuyerDetails
    ? 'Procurement Team'
    : (validName || fallbackFromEmail || 'Buyer');

  const candidateEmails = isVendor
    ? [
        (activeRfq as any).buyerEmail,
        activeRfq.raisedByEmail,
        (activeRfq as any).corporateEmail,
        (activeRfq as any).userEmail,
        (activeRfq as any).sourceEmail,
      ]
    : [
        (activeRfq as any).buyerEmail,
        activeRfq.raisedByEmail,
        (activeRfq as any).corporateEmail,
        (activeRfq as any).userEmail,
        (activeRfq as any).sourceEmail,
        activeBuyerAccount?.corporateEmail,
        currentUserSession?.email,
      ];
  const requestedByEmail =
    candidateEmails.find((email) => typeof email === 'string' && email.includes('@'))?.trim() || '';

  const getStatusBadgeClass = (status: string) => {
    switch (status) {
      case 'Closed':
        return 'bg-slate-100 dark:bg-gray-800 text-slate-700 dark:text-gray-300 border-slate-300 dark:border-gray-700';
      case 'Expired':
        return 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800';
      case 'PO Generated':
        return 'bg-purple-50 dark:bg-purple-950/40 text-purple-700 dark:text-purple-300 border-purple-200 dark:border-purple-800';
      case 'In Evaluation':
      case 'Quotes Received':
        return 'bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800';
      case 'AI Recommended':
        return 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800';
      default:
        return 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/40';
    }
  };

  return (
    <div className="max-w-7xl mx-auto space-y-2.5 px-1 sm:px-2 lg:px-0 animate-fade-in pb-4">
      {/* Provenance strip */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <button
          onClick={onBack}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-indigo-700 dark:text-indigo-300 hover:text-indigo-900 dark:hover:text-indigo-100 transition-colors"
        >
          <ArrowLeft size={14} /> {DETAILS.backAction}
        </button>
      </div>

      {/* Header bar */}
      <header className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-sm p-3.5 sm:p-4 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="px-2.5 py-0.5 rounded-full bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 text-[10px] font-bold uppercase tracking-wider">
            {DETAILS.documentTypeBadge}
          </span>
          {mode && !isVendor && (
            <span className={`px-2.5 py-0.5 rounded-full border text-[10px] font-bold ${mode.badgeColor}`}>
              {mode.code}
            </span>
          )}
          <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] font-bold border ${getStatusBadgeClass(activeRfq.status)}`}>
            {activeRfq.status}
          </span>
          {!isVendor && !isV0 && (
            <span
              className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold border ${
                activeRfq.notificationMode === 'fast'
                  ? 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-500/30'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
              }`}
            >
              {activeRfq.notificationMode === 'fast' ? 'Express Mode' : 'Normal Mode'}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-start justify-between gap-2.5">
          <div className="flex flex-wrap items-baseline gap-2 sm:gap-3 min-w-0">
            <h1 className="text-lg sm:text-xl lg:text-2xl font-black text-slate-900 dark:text-white mono tracking-tight break-all">
              {activeRfq.rfqNumber}
            </h1>
            <span className="text-xs text-slate-600 dark:text-gray-300 font-medium">{activeRfq.title}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            {isVendor && (
              <>
                <button
                  type="button"
                  onClick={handleDownloadRfq}
                  disabled={isDownloading || isClosedOrExpired}
                  className={`btn btn-sm font-bold inline-flex items-center gap-1.5 rounded-xl shadow-xs px-3.5 py-1.5 text-xs border transition-all ${
                    isClosedOrExpired
                      ? 'bg-slate-200 dark:bg-gray-800 text-slate-400 border-slate-300 dark:border-gray-700 cursor-not-allowed opacity-60'
                      : requiresDownload
                      ? 'bg-blue-600 hover:bg-blue-700 text-white border-blue-600 cursor-pointer'
                      : 'bg-white hover:bg-slate-100 text-slate-700 dark:bg-gray-800 dark:hover:bg-gray-700 dark:text-gray-200 border-slate-300 dark:border-gray-600 cursor-pointer'
                  }`}
                  title={
                    isClosedOrExpired
                      ? 'Closed RFQs cannot be downloaded'
                      : isDownloading
                      ? 'Downloading RFQ specification...'
                      : isDownloaded
                      ? 'Download RFQ specification file again'
                      : 'Download RFQ specification file to unlock bidding'
                  }
                  aria-label="Download RFQ"
                >
                  {isDownloading ? (
                    <Loader2 size={13} className="animate-spin text-current" />
                  ) : (
                    <Download size={13} />
                  )}
                  <span>{isDownloading ? 'Downloading...' : 'Download RFQ'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (isSubmitDisabled) return;
                    if (router) {
                      router.push(`/vendor/quotation-form?rfq=${encodeURIComponent(activeRfq.rfqNumber)}`);
                    } else {
                      window.location.href = `/vendor/quotation-form?rfq=${encodeURIComponent(activeRfq.rfqNumber)}`;
                    }
                  }}
                  disabled={isSubmitDisabled}
                  className="btn btn-sm font-bold inline-flex items-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 dark:disabled:bg-gray-800 disabled:text-slate-500 text-white rounded-xl shadow-xs px-3.5 py-1.5 cursor-pointer disabled:cursor-not-allowed border-none text-xs"
                  title={
                    activeRfq.status === 'Closed' || activeRfq.status === 'Expired'
                      ? 'Bidding is closed for this RFQ'
                      : requiresDownload
                      ? 'Download RFQ first to enable bidding'
                      : quotes.length > 0
                      ? 'Update or resubmit quotation'
                      : 'Submit quotation for this RFQ'
                  }
                  aria-label={quotes.length > 0 ? (computeQuoteCompleteness(quotes[0], activeRfq).isPartialQuote ? 'Edit & Resubmit All Line Items' : 'Edit & Resubmit Quotation') : 'Submit Quote'}
                >
                  <Send size={13} />
                  <span>{quotes.length > 0 ? (computeQuoteCompleteness(quotes[0], activeRfq).isPartialQuote ? 'Edit & Resubmit All Line Items' : 'Edit & Resubmit Quotation') : 'Submit Quote'}</span>
                </button>
              </>
            )}
            {!isVendor && !isCategoryManager && isDirectVendorAddSupportedRfqMode(activeRfq.sourcingMode) && (() => {
              const isRfqClosedForVendorAdd =
                activeRfq.status === 'Closed' ||
                activeRfq.status === 'Expired' ||
                activeRfq.status === 'PO Generated' ||
                Boolean((activeRfq as any).poFinalised);
              return (
                <AddVendorButton
                  rfqId={activeRfq.id || activeRfq.rfqNumber}
                  assignedVendors={activeRfq.assignedVendors}
                  disabled={isRfqClosedForVendorAdd}
                  disabledTitle={isRfqClosedForVendorAdd ? 'Cannot add vendors to a closed RFQ' : undefined}
                  buttonClassName="btn btn-primary btn-xs font-bold inline-flex items-center gap-1.5 shadow-xs"
                  iconSize={12}
                  onSuccess={handleVendorAdded}
                />
              );
            })()}
            {activeRfq.status !== 'Closed' &&
              activeRfq.status !== 'Expired' &&
              activeRfq.status !== 'PO Generated' &&
              !Boolean((activeRfq as any).poFinalised) &&
              !isVendor && (
              <>
                {activeRfq.isExtended ? (
                  <span
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-bold bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-700/60"
                    title={formatString(DETAILS.alreadyExtendedTooltip, { duration: formatExtensionDayCount(extensionDaysFromHours(activeRfq.extensionHours)) })}
                  >
                    <Clock size={12} className="text-amber-600 dark:text-amber-400" />
                    {formatString(DETAILS.extendedBadge, { duration: formatExtensionDayCount(extensionDaysFromHours(activeRfq.extensionHours)) })}
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={openExtendModal}
                    className="btn btn-xs font-bold inline-flex items-center gap-1.5 bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-600 hover:to-amber-700 text-white shadow-xs"
                    title={formatString(DETAILS.extendRfqAria, { rfqNumber: activeRfq.rfqNumber, min: EXTENSION_MIN_DAYS, max: EXTENSION_MAX_DAYS })}
                  >
                    <Clock size={12} /> {DETAILS.extendRfqAction}
                  </button>
                )}
              </>
            )}
            {activeRfq.status !== 'Closed' &&
              activeRfq.status !== 'Expired' &&
              activeRfq.status !== 'PO Generated' &&
              !Boolean((activeRfq as any).poFinalised) &&
              !isVendor && (
              <button
                type="button"
                onClick={openCloseModal}
                disabled={isClosing}
                className="btn btn-xs font-bold inline-flex items-center gap-1.5 border border-slate-300 dark:border-gray-700 text-slate-700 dark:text-gray-300 hover:bg-slate-100 dark:hover:bg-gray-800 disabled:opacity-50"
                title={formatString(DETAILS.closeRfqAria, { rfqNumber: activeRfq.rfqNumber })}
              >
                <Lock size={12} /> {isClosing ? DETAILS.closeRfqClosingAction : DETAILS.closeRfqAction}
              </button>
            )}
            {onEdit && (
              <button
                onClick={onEdit}
                aria-label={formatString(EDIT.editAria, { rfqNumber: activeRfq.rfqNumber })}
                className="btn btn-secondary btn-xs font-bold inline-flex items-center gap-1.5"
              >
                <Pencil size={12} /> {EDIT.editAction}
              </button>
            )}
            {onDelete && (
              <button
                onClick={onDelete}
                aria-label={formatString(EDIT.deleteAria, { rfqNumber: activeRfq.rfqNumber })}
                className="btn btn-xs font-bold inline-flex items-center gap-1.5 border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40"
              >
                <Trash2 size={12} /> {EDIT.deleteAction}
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Closed RFQ Banner (cannot be reopened) */}
      {activeRfq.status === 'Closed' && !Boolean((activeRfq as any).poFinalised) && (
        <div
          role="status"
          className="p-3.5 sm:p-4 rounded-xl bg-slate-100 dark:bg-gray-800/80 border border-slate-300 dark:border-gray-700 text-slate-800 dark:text-gray-200 text-xs flex items-start gap-3 shadow-xs"
        >
          <span className="w-8 h-8 rounded-lg bg-slate-200 dark:bg-gray-700 text-slate-700 dark:text-gray-200 flex items-center justify-center shrink-0">
            <Lock size={16} />
          </span>
          <div>
            <div className="font-extrabold text-sm text-slate-900 dark:text-white">
              {DETAILS.closedPermanentBannerTitle}
            </div>
            <p className="text-slate-600 dark:text-gray-300 text-xs mt-0.5">
              {isVendor ? DETAILS.closedPermanentBannerVendor : DETAILS.closedPermanentBannerBuyer}
            </p>
          </div>
        </div>
      )}

      {/* Finalised PO Banner */}
      {(activeRfq.status === 'PO Generated' || Boolean((activeRfq as any).poFinalised)) && (
        <div className="p-3.5 sm:p-4 rounded-xl bg-gradient-to-r from-emerald-50 to-teal-50 dark:from-emerald-950/40 dark:to-teal-950/40 border border-emerald-300 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
          <div className="flex items-center gap-2.5">
            <span className="w-8 h-8 rounded-lg bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300 flex items-center justify-center shrink-0">
              <CheckCircle2 size={18} />
            </span>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-extrabold text-sm text-emerald-900 dark:text-emerald-100">
                  Pre-Purchase Order Finalised
                </span>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-200/80 dark:bg-emerald-800/60 text-emerald-800 dark:text-emerald-200 mono">
                  {(activeRfq as any).poNumber || 'PO Generated'}
                </span>
              </div>
              <p className="text-emerald-800/90 dark:text-emerald-300/90 text-xs mt-0.5">
                Awarded to <span className="font-bold">{activeRfq.awardedVendor || 'Awarded Vendor'}</span>
                {activeRfq.awardedAmount ? ` for ${formatCurrency(Number(activeRfq.awardedAmount), activeRfq.currency)}` : ''}
                {(activeRfq as any).poIssueDate ? ` on ${(activeRfq as any).poIssueDate}` : ''}.
              </p>
            </div>
          </div>
          {!isBuyerMode0 && (
            <button
              type="button"
              onClick={() => {
                const matrixRoute = (currentRole === 'category_manager' || currentRole === 'admin')
                  ? `${oversightBasePath}/quote-matrix?rfq=${encodeURIComponent(activeRfq.rfqNumber)}`
                  : `/buyer/quote-matrix?rfq=${encodeURIComponent(activeRfq.rfqNumber)}`;
                router.push(matrixRoute);
              }}
              className="btn btn-emerald btn-xs px-3.5 py-1.5 font-bold shrink-0 inline-flex items-center gap-1.5"
            >
              <Sparkles size={12} /> View Finalised Matrix &amp; PO ↗
            </button>
          )}
        </div>
      )}

      {/* Overview cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <Card
          title={DETAILS.submittedHeading}
          icon={<ClipboardList size={15} className="text-indigo-600 dark:text-indigo-400" />}
        >
          {!isVendor && (
            <Row label={DETAILS.requestedByLabel || 'Requested By'}>
              <span className="font-semibold text-slate-900 dark:text-white">
                {requestedByName}
              </span>
            </Row>
          )}
          {!isVendor && requestedByEmail && (
            <Row label={DETAILS.userEmailLabel || 'User Email'}>
              <span className="mono text-indigo-600 dark:text-indigo-400">
                {requestedByEmail}
              </span>
            </Row>
          )}
          <Row label={DETAILS.sourceLabel}>
            <span className="inline-flex items-center gap-1.5">
              {activeRfq.source === 'email_gateway' || activeRfq.source === 'email_upload' ? (
                <Mail size={12} className="text-indigo-600 dark:text-indigo-400 shrink-0" />
              ) : activeRfq.source === 'manual_entry' ? (
                <Pencil size={12} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
              ) : activeRfq.source === 'ai_extraction' || (!activeRfq.source && activeRfq.aiSummary) ? (
                <Sparkles size={12} className="text-purple-600 dark:text-purple-400 shrink-0" />
              ) : (
                <Globe size={12} className="text-indigo-600 dark:text-indigo-400 shrink-0" />
              )}
              {activeRfq.source
                ? (SOURCE_LABELS[activeRfq.source] || activeRfq.source)
                : activeRfq.aiSummary
                  ? (DETAILS.sourceAiExtraction || 'AI Extraction')
                  : DETAILS.unsetValue}
            </span>
          </Row>
          <Row label={DETAILS.createdLabel}>
            <span className="mono">{formatIndianDateTime(activeRfq.createdAt)}</span>
          </Row>
          {isVendor && (
            canViewBuyerDetails ? (
              <>
                <Row label={DETAILS.buyerCompanyLabel}>
                  <span className="font-semibold text-slate-900 dark:text-white">
                    {String(
                      (activeRfq as any).buyerCompany ||
                        (activeRfq as any).buyerAccountName ||
                        (activeRfq as any).buyerName ||
                        ''
                    ).trim() || DETAILS.unsetValue}
                  </span>
                </Row>
                <Row label={DETAILS.buyerEmailLabel}>
                  <span className="mono text-indigo-600 dark:text-indigo-400">
                    {requestedByEmail || DETAILS.unsetValue}
                  </span>
                </Row>
                <Row label={DETAILS.buyerPhoneLabel}>
                  <span className="mono text-slate-800 dark:text-gray-200">
                    {String(
                      (activeRfq as any).buyerPhone ||
                        (activeRfq as any).buyerContact ||
                        ''
                    ).trim() || DETAILS.unsetValue}
                  </span>
                </Row>
              </>
            ) : (
              <>
                <Row label={DETAILS.buyerCompanyLabel}>
                  <span className="inline-flex items-center gap-1 font-semibold text-slate-500 dark:text-gray-400">
                    <Lock size={11} className="shrink-0" /> Protected
                  </span>
                </Row>
                <Row label={DETAILS.buyerEmailLabel}>
                  <span className="inline-flex items-center gap-1 font-semibold text-slate-500 dark:text-gray-400">
                    <Lock size={11} className="shrink-0" /> Protected
                  </span>
                </Row>
                <Row label={DETAILS.buyerPhoneLabel}>
                  <span className="inline-flex items-center gap-1 font-semibold text-slate-500 dark:text-gray-400">
                    <Lock size={11} className="shrink-0" /> Protected
                  </span>
                </Row>
              </>
            )
          )}
        </Card>

        <Card
          title={DETAILS.commercialHeading}
          icon={<Wallet size={15} className="text-emerald-600 dark:text-emerald-400" />}
          footer={
            <>
              <span>{DETAILS.statusLabel}</span>
              <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${getStatusBadgeClass(activeRfq.status)}`}>
                {activeRfq.status}
              </span>
            </>
          }
        >
          <Row label={DETAILS.categoryLabel}>
            <span className="inline-flex items-center gap-1.5">
              <Layers size={12} className="text-slate-400 shrink-0" />
              {activeRfq.category}
            </span>
          </Row>
          <Row label={DETAILS.budgetLabel}>
            {activeRfq.budget > 0 ? (
              <span className="mono">{formatCurrency(activeRfq.budget, activeRfq.currency)}</span>
            ) : (
              <span className="text-slate-400 dark:text-gray-500 font-normal">{DETAILS.unsetValue}</span>
            )}
          </Row>
          <Row label={DETAILS.closingDeadlineLabel}>
            <span>
              <span className="inline-flex items-center gap-1.5 mono">
                <Clock size={12} className="text-slate-400 shrink-0" />
                {formatIndianDateTime(resolveRfqClosingDeadline(activeRfq) ?? undefined) || DETAILS.unsetValue}
              </span>
              {activeRfq.isExtended && (
                <span className="block text-[10px] font-semibold text-amber-700 dark:text-amber-400 mt-0.5">
                  {formatString(DETAILS.extendedBadge, { duration: formatExtensionDayCount(extensionDaysFromHours(activeRfq.extensionHours)) })} — {DETAILS.revisedDeadlineNote}
                </span>
              )}
            </span>
          </Row>
          <Row label={DETAILS.targetDateLabel}>
            <span>
              <span className="inline-flex items-center gap-1.5 mono">
                <CalendarDays size={12} className="text-slate-400 shrink-0" />
                {orUnset(formatIndianDate(resolvedTargetDeliveryDate))}
              </span>
              {countdown && (
                <span
                  className={`block text-[10px] font-semibold mt-0.5 ${
                    countdown.overdue ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-700 dark:text-emerald-400'
                  }`}
                >
                  {countdown.label}
                </span>
              )}
            </span>
          </Row>
          <Row label={DETAILS.deliveryLocationLabel}>
            <span>
              <span className="inline-flex items-center gap-1.5">
                <MapPin size={12} className="text-rose-500 shrink-0" />
                {orUnset(activeRfq.deliveryLocation)}
              </span>
              {activeRfq.deliveryPincode && (
                <span className="block text-[10px] mono text-slate-400 dark:text-gray-500 mt-0.5">
                  {formatString(DETAILS.deliveryPincodeLabel, { pincode: activeRfq.deliveryPincode })}
                </span>
              )}
            </span>
          </Row>
        </Card>
      </div>

      {/* Line items */}
      <Panel
        title={DETAILS.lineItemsHeading}
        count={lineItems.length}
        toolbar={
          <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2">
            <div className="flex flex-col xs:flex-row sm:flex-row gap-2">
              <div className="relative flex items-center flex-1 sm:flex-none">
                <Search size={13} className="absolute left-2.5 text-slate-400 pointer-events-none" />
                <input
                  type="search"
                  value={itemSearch}
                  onChange={(e) => setItemSearch(e.target.value)}
                  placeholder={DETAILS.lineItemSearchPlaceholder}
                  aria-label={DETAILS.lineItemSearchAria}
                  className="text-xs w-full sm:w-48 lg:w-56 !py-1.5 !pl-8 !pr-2.5 rounded-lg border border-slate-200 dark:border-gray-800"
                />
              </div>
              <select
                value={minorFilter}
                onChange={(e) => setMinorFilter(e.target.value)}
                aria-label={DETAILS.minorFilterAria}
                className="text-xs font-semibold rounded-lg border border-slate-200 dark:border-gray-800 !py-1.5 !px-2.5 w-full sm:w-auto sm:max-w-[13rem]"
              >
                <option value={ALL_MINORS}>{DETAILS.allMinorCategories}</option>
                {minorCategories.map((minor) => (
                  <option key={minor} value={minor}>
                    {minor}
                  </option>
                ))}
              </select>
              {/* Sort control only renders on the mobile card list, where there are
                  no column headers to click. It mirrors the same sortKey/direction
                  state the desktop table's SortableHeader buttons drive. */}
              <select
                value={sortSelectValue}
                onChange={(e) => onSortSelectChange(e.target.value)}
                aria-label={DETAILS.colItem}
                className="md:hidden text-xs font-semibold rounded-lg border border-slate-200 dark:border-gray-800 !py-1.5 !px-2.5 w-full"
              >
                <option value="">Default order</option>
                <option value="item:asc">{DETAILS.colItem} A–Z</option>
                <option value="item:desc">{DETAILS.colItem} Z–A</option>
                <option value="category:asc">{DETAILS.colCategory} A–Z</option>
                <option value="quantity:desc">{DETAILS.colQty} ↓</option>
                <option value="quantity:asc">{DETAILS.colQty} ↑</option>
                <option value="targetDate:asc">{DETAILS.colTargetDate} ↑</option>
              </select>
            </div>
            <div className="flex items-center gap-2">
              {filtersApplied && (
                <button
                  onClick={clearFilters}
                  className="btn btn-ghost btn-xs font-bold inline-flex items-center gap-1 text-slate-500 dark:text-gray-400"
                >
                  <X size={12} /> {DETAILS.clearFiltersAction}
                </button>
              )}
              <a
                href={csvHref}
                download={`${activeRfq.rfqNumber}-line-items.csv`}
                aria-label={formatString(DETAILS.exportCsvAria, { rfqNumber: activeRfq.rfqNumber })}
                className="btn btn-secondary btn-xs font-bold flex items-center gap-1.5 flex-1 sm:flex-none justify-center"
              >
                <Download size={12} /> {DETAILS.exportCsvAction}
              </a>
            </div>
          </div>
        }
        footer={
          lineItems.length > 0 || remarksDisplay.showBottomRemarks ? (
            <div className="w-full space-y-2.5">
              {lineItems.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {formatString(DETAILS.displayingCount, { shown: filteredItems.length, total: lineItems.length })}
                  </span>
                  <span className="flex flex-wrap items-center justify-center gap-3 sm:gap-4">
                    <span className="inline-flex items-center gap-1">
                      {DETAILS.totalQuantityLabel}
                      <span className="mono font-bold text-slate-900 dark:text-white tabular-nums">
                        {totalQuantity}
                      </span>
                    </span>
                  </span>
                </div>
              )}
              {remarksDisplay.showBottomRemarks && (
                <div
                  data-testid="rfq-bottom-remarks"
                  className="rounded-lg border border-slate-200 dark:border-gray-800 bg-slate-50/70 dark:bg-gray-950/50 px-3 py-2.5 text-left space-y-1.5"
                >
                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400">
                    {DETAILS.remarksHeading}
                  </p>
                  <dl className="space-y-1 text-xs text-slate-700 dark:text-gray-200">
                    {remarksDisplay.bottomEntries.map((entry) => (
                      <div key={entry.key} className="flex flex-col sm:flex-row sm:gap-2">
                        <dt className="font-semibold text-slate-600 dark:text-gray-300 shrink-0">
                          {entry.label}:
                        </dt>
                        <dd className="whitespace-pre-line break-words text-slate-700 dark:text-gray-200">
                          {entry.value}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </div>
              )}
            </div>
          ) : undefined
        }
      >
        {lineItems.length === 0 ? (
          <p className="px-4 pb-4 text-xs text-slate-500 dark:text-gray-400">{DETAILS.noLineItems}</p>
        ) : (
          <>
            {/* Desktop / tablet: full table, no horizontal scroll needed once it
                fits four columns instead of eight (spec sits under the item it
                describes, unit under the quantity it counts). */}
            <div className="hidden md:block border-t border-slate-200 dark:border-gray-800">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs min-w-[640px]">
                  <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-gray-950/95 text-slate-600 dark:text-gray-400 text-[10px] uppercase tracking-wider font-bold">
                    <tr>
                      <th scope="col" className="w-10 px-2.5 py-2 text-right font-bold">
                        {DETAILS.colIndex}
                      </th>
                      <SortableHeader
                        column={DETAILS.colItem}
                        sortKey="item"
                        activeKey={sortKey}
                        direction={sortDirection}
                        onSort={toggleSort}
                      />
                      <SortableHeader
                        column={DETAILS.colCategory}
                        sortKey="category"
                        activeKey={sortKey}
                        direction={sortDirection}
                        onSort={toggleSort}
                      />
                      <SortableHeader
                        column={DETAILS.colQty}
                        sortKey="quantity"
                        activeKey={sortKey}
                        direction={sortDirection}
                        onSort={toggleSort}
                        align="right"
                      />
                      <SortableHeader
                        column={DETAILS.colTargetDate}
                        sortKey="targetDate"
                        activeKey={sortKey}
                        direction={sortDirection}
                        onSort={toggleSort}
                      />
                      {remarksDisplay.showItemRemarksColumn && (
                        <th scope="col" className="px-3 py-2 font-bold">
                          {DETAILS.colRemarks}
                        </th>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {visibleItems.map((item, index) => (
                      <tr
                        key={item.id || `item-${index}`}
                        className="align-top border-t border-slate-100 dark:border-gray-800/70 hover:bg-indigo-50/40 dark:hover:bg-indigo-950/20 transition-colors"
                      >
                        <td className="px-2.5 py-2 text-right mono text-[10px] text-slate-400 dark:text-gray-600 tabular-nums">
                          {index + 1}
                        </td>
                        <td className="px-3 py-2 max-w-md">
                          <span className="block font-semibold text-slate-900 dark:text-white leading-snug">
                            {item.itemName}
                          </span>
                          {item.technicalSpecs?.trim() && (
                            <span className="block mt-0.5 text-[11px] text-slate-500 dark:text-gray-400 leading-snug">
                              <span className="text-slate-400 dark:text-gray-600">{DETAILS.specsInlineLabel}: </span>
                              {item.technicalSpecs}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2">
                          <span className="inline-flex items-center px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 text-[10px] font-bold whitespace-nowrap">
                            {item.minorCategory}
                          </span>
                          <span className="block mt-1 text-[10px] text-slate-500 dark:text-gray-500 leading-snug">
                            {item.majorCategory}
                          </span>
                        </td>
                        <td className="px-3 py-2 text-right whitespace-nowrap">
                          <span className="mono font-bold text-slate-900 dark:text-white tabular-nums">
                            {item.quantity}
                          </span>
                          <span className="block text-[10px] text-slate-500 dark:text-gray-400">{item.unit}</span>
                        </td>
                        <td className="px-3 py-2 mono whitespace-nowrap tabular-nums">{orUnset(formatIndianDate(item.targetDate))}</td>
                        {remarksDisplay.showItemRemarksColumn && (
                          <td className="px-3 py-2 max-w-xs text-[11px] text-slate-600 dark:text-gray-300 whitespace-pre-line break-words">
                            {item.remarks?.trim() || '—'}
                          </td>
                        )}
                      </tr>
                    ))}

                    {visibleItems.length === 0 && (
                      <tr>
                        <td colSpan={remarksDisplay.showItemRemarksColumn ? 6 : 5} className="px-4 py-10 text-center space-y-2">
                          <span className="block text-slate-400 dark:text-gray-500">{DETAILS.noLineItemMatches}</span>
                          <button
                            onClick={clearFilters}
                            className="btn btn-secondary btn-xs font-bold inline-flex items-center gap-1"
                          >
                            <X size={12} /> {DETAILS.clearFiltersAction}
                          </button>
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Mobile: one card per row instead of a table forced into horizontal
                scroll, which would hide columns off-screen rather than reflow them. */}
            <div className="md:hidden border-t border-slate-200 dark:border-gray-800 divide-y divide-slate-100 dark:divide-gray-800/70">
              {visibleItems.length === 0 ? (
                <div className="px-4 py-10 text-center space-y-2">
                  <span className="block text-slate-400 dark:text-gray-500 text-xs">{DETAILS.noLineItemMatches}</span>
                  <button
                    onClick={clearFilters}
                    className="btn btn-secondary btn-xs font-bold inline-flex items-center gap-1"
                  >
                    <X size={12} /> {DETAILS.clearFiltersAction}
                  </button>
                </div>
              ) : (
                visibleItems.map((item, index) => (
                  <div key={item.id || `item-mob-${index}`} className="p-4 space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-[10px] mono text-slate-400 dark:text-gray-600 tabular-nums shrink-0 pt-0.5">
                        {index + 1}
                      </span>
                      <div className="flex-1 min-w-0">
                        <span className="block font-semibold text-slate-900 dark:text-white leading-snug text-xs">
                          {item.itemName}
                        </span>
                        {item.technicalSpecs?.trim() && (
                          <span className="block mt-0.5 text-[11px] text-slate-500 dark:text-gray-400 leading-snug">
                            <span className="text-slate-400 dark:text-gray-600">{DETAILS.specsInlineLabel}: </span>
                            {item.technicalSpecs}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 text-[10px] font-bold whitespace-nowrap">
                        {item.minorCategory}
                      </span>
                      <span className="text-[10px] text-slate-500 dark:text-gray-500">{item.majorCategory}</span>
                    </div>
                    <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 pt-1 border-t border-slate-100 dark:border-gray-800/70">
                      <CardField label={DETAILS.colQty}>
                        {item.quantity} <span className="font-normal text-slate-400">{item.unit}</span>
                      </CardField>
                      <CardField label={DETAILS.colTargetDate}>
                        <span className="mono">{orUnset(formatIndianDate(item.targetDate))}</span>
                      </CardField>
                      {remarksDisplay.showItemRemarksColumn && (
                        <div className="col-span-2">
                          <CardField label={DETAILS.colRemarks}>
                            <span className="whitespace-pre-line break-words">{item.remarks?.trim() || '—'}</span>
                          </CardField>
                        </div>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </Panel>

      {/* Supporting documents */}
      <Panel
        title={DETAILS.attachmentsHeading}
        count={attachments.length}
        toolbar={<Paperclip size={14} className="text-slate-400" />}
      >
        <div className="px-4 pb-4">
          {attachments.length === 0 ? (
            <p className="text-xs text-slate-500 dark:text-gray-400">{DETAILS.noAttachments}</p>
          ) : (
            <ul className="space-y-2">
              {attachments.map((file) => (
                <li
                  key={file.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-3 p-3 rounded-xl border border-slate-200 dark:border-gray-800 bg-slate-50/60 dark:bg-gray-950/40"
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <FileText size={15} className="text-indigo-600 dark:text-indigo-400 shrink-0" />
                    <span className="min-w-0">
                      <span className="block text-xs font-semibold text-slate-900 dark:text-white truncate">
                        {file.fileName}
                      </span>
                      <span className="block text-[10px] text-slate-400 dark:text-gray-500 mono">
                        {formatFileSize(file.size)}
                        {file.uploadedAt
                          ? ` · ${formatString(DETAILS.attachmentUploadedOn, {
                              date: formatIndianDate(file.uploadedAt),
                            })}`
                          : ''}
                      </span>
                    </span>
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0 self-start sm:self-auto">
                    <button
                      type="button"
                      onClick={() => handleDownloadAttachment(file)}
                      aria-label={`Download ${file.fileName}`}
                      className="btn btn-secondary btn-xs font-bold flex items-center justify-center gap-1"
                    >
                      <Download size={11} /> Download
                    </button>
                    {/* Fetched with the session's Authorization header and opened as a
                        blob URL — a plain <a href> can't carry that header, and this
                        endpoint requires it. The browser still previews a PDF or image
                        inline from the blob exactly as it would from a direct URL. */}
                    <button
                      type="button"
                      onClick={() => handleViewAttachment(file)}
                      disabled={attachmentPreview?.status === 'loading' && attachmentPreview.file.id === file.id}
                      aria-label={formatString(DETAILS.attachmentViewAria, { fileName: file.fileName })}
                      className="btn btn-secondary btn-xs font-bold flex items-center justify-center gap-1 disabled:opacity-60"
                    >
                      <ExternalLink size={11} />{' '}
                      {attachmentPreview?.status === 'loading' && attachmentPreview.file.id === file.id
                        ? DETAILS.attachmentViewingAction
                        : DETAILS.attachmentViewAction}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Panel>

      {/* Assigned & Invited Suppliers. Hidden for vendors always, and for external
          buyers on V0 (where sourcing is email-direct); category managers and
          verified @procucev.com buyers always see invited suppliers with full details. */}
      {!isVendor && (!isV0 || canViewVendorContacts) && (() => {
        // Deduplicate assigned and invited vendors across assignedVendors and followUpData.vendors
        const sourceList: any[] = [
          ...(Array.isArray(activeRfq?.assignedVendors) ? activeRfq.assignedVendors : []),
          ...(Array.isArray(activeRfq?.followUpData?.vendors) ? activeRfq.followUpData.vendors : []),
        ];
        const seenVendorKeys = new Set<string>();
        const rawAssigned: any[] = [];
        for (const item of sourceList) {
          if (!item) continue;
          const key = typeof item === 'string'
            ? (item as string).trim().toLowerCase()
            : String(item.id || item.vendorId || item.email || item.vendorEmail || item.name || item.vendorName || '').trim().toLowerCase();
          if (key && !seenVendorKeys.has(key)) {
            seenVendorKeys.add(key);
            rawAssigned.push(item);
          }
        }

        // Collect all RFQ line items and their categories
        const rfqEntities = [
          ...((activeRfq?.extractedEntities as ExtractedEntity[]) || []),
          ...(((activeRfq as any)?.lineItems as ExtractedEntity[]) || []),
        ];

        const allRfqMinors: string[] = [];
        rfqEntities.forEach((e) => {
          const m = (e.minorCategory || e.category || '').trim();
          if (m && !allRfqMinors.some((x) => x.toLowerCase() === m.toLowerCase())) {
            allRfqMinors.push(m);
          }
        });

        const normalizedAssigned = rawAssigned.map((v: any, idx: number) => {
          if (typeof v === 'string') {
            const found = (buyerVendors || []).find((bv) => bv.id === v || bv.name === v || bv.email === v);
            const isProc = checkIsProcucevVendor(v, found?.name || v, found?.email || null, found);
            const { majorCategory, minorCategory } = resolveVendorCategories(v, found, isProc, activeRfq, idx, rfqEntities);
            return {
              id: v || `vendor-${idx}`,
              name: found?.name || v,
              contactPerson: found?.contactPerson || null,
              email: found?.email || null,
              phone: found?.phone || null,
              isProcucev: isProc,
              majorCategory,
              minorCategory,
              location: found?.location || null,
              pincode: found?.pincode ? String(found.pincode).trim() : null,
              matchScore: null,
            };
          }
          const found = (buyerVendors || []).find(
            (bv) => (v.id && bv.id === v.id) || (v.email && bv.email === v.email) || (v.name && bv.name === v.name)
          );
          const isProc = checkIsProcucevVendor(v.id, v.name, v.email, v);

          // A Procucev card always shows category, location, and score — resolve
          // each from the richest source available, so a backend-populated V3
          // vendor (which carries none of these inline) still renders them.
          const quoteForVendor = quotesSealed
            ? undefined
            : (activeRfq?.quotes || []).find(
                (q: any) =>
                  (v.id && q.vendorId && String(q.vendorId) === String(v.id)) ||
                  (v.name && q.vendorName && String(q.vendorName).trim().toLowerCase() === String(v.name).trim().toLowerCase())
              );
          const { majorCategory, minorCategory } = resolveVendorCategories(v, found, isProc, activeRfq, idx, rfqEntities);
          const resolvedLocation =
            v.location || (v.city ? `${v.city}${v.state ? ', ' + v.state : ''}` : null) || found?.location || found?.city || found?.state || null;
          let resolvedScore: number | null =
            typeof v.matchScore === 'number' ? v.matchScore : null;
          if (resolvedScore === null && typeof (quoteForVendor as any)?.aiMatchScore === 'number') {
            resolvedScore = Math.round((quoteForVendor as any).aiMatchScore);
          }
          if (resolvedScore === null && isProc && typeof found?.rating === 'number' && found.rating > 0) {
            // Rating is 0–5; present it on the same 0–100 scale as a match score.
            resolvedScore = Math.round(Math.min(5, found.rating) * 20);
          }

          return {
            id: v.id || `vendor-${idx}`,
            name: v.name || found?.name || v.contactPerson || v.email || DETAILS.nameNotRecorded,
            contactPerson: v.contactPerson || found?.contactPerson || null,
            email: v.email || found?.email || null,
            phone: v.phone || found?.phone || null,
            isProcucev: isProc,
            majorCategory,
            minorCategory,
            location: resolvedLocation,
            pincode: (v.pincode || found?.pincode) ? String(v.pincode || found?.pincode).trim() : null,
            matchScore: resolvedScore,
          };
        });

        const visibleAssigned = normalizedAssigned;
        const procucevVendors = visibleAssigned.filter((v: any) => v.isProcucev);
        const ownVendors = visibleAssigned.filter((v: any) => !v.isProcucev);

        // For V2 RFQs on external buyer views, hide Procucev network vendor details
        const displayAssigned = (isV2 && !canViewVendorContacts) ? ownVendors : visibleAssigned;

        // Full-detail card (name + contact + email + phone + category). Used for
        // the buyer's own vendors everywhere, and for ALL vendors in the
        // category-manager view (an internal oversight role, no double-blind).
        const renderFullCard = (v: any) => {
          const cleanName = v.name ? v.name.replace(/\s*\([^)]*\)$/, '').trim() : DETAILS.nameNotRecorded;
          return (
            <div
              key={v.id}
              data-testid="assigned-supplier-card"
              className="p-3.5 rounded-2xl border border-slate-200/90 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-xs space-y-2.5"
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="text-xs font-bold text-slate-900 dark:text-white truncate" title={v.name}>
                  {cleanName}
                </span>
                <span
                  className={`px-2 py-0.5 rounded text-[9px] font-bold ${
                    v.isProcucev
                      ? 'bg-indigo-50/70 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200/60 dark:border-indigo-800'
                      : 'bg-emerald-50/70 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200/60 dark:border-emerald-800'
                  }`}
                >
                  {v.isProcucev ? 'Procucev' : 'Invited'}
                </span>
              </div>

              {/* Major & Minor Category Badges */}
              <div className="p-2.5 rounded-xl bg-slate-50/80 dark:bg-gray-950/50 border border-slate-100 dark:border-gray-800/80 flex items-center justify-between gap-2">
                <div className="flex-1 min-w-0">
                  <div className="text-[9px] font-bold uppercase tracking-wider text-slate-400 dark:text-gray-500 mb-1">
                    {DETAILS.colMajor}
                  </div>
                  <span className="inline-block px-2.5 py-0.5 rounded-md text-[10px] font-bold bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 border border-blue-200/60 dark:border-blue-800/60 truncate max-w-full">
                    {v.majorCategory || 'General'}
                  </span>
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-[9px] font-bold uppercase tracking-wider text-slate-400 dark:text-gray-500 mb-1">
                    {DETAILS.colMinor}
                  </div>
                  <span className="inline-block px-2.5 py-0.5 rounded-md text-[10px] font-bold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200/60 dark:border-emerald-800/60 truncate max-w-full">
                    {v.minorCategory || 'General'}
                  </span>
                </div>
              </div>

              {/* Contact Details with Icons */}
              <div className="text-[10px] text-slate-600 dark:text-gray-400 space-y-1">
                {v.contactPerson && (
                  <div className="flex items-center gap-1.5 truncate">
                    <User size={12} className="text-slate-400 shrink-0" />
                    <span className="truncate">Contact: {v.contactPerson}</span>
                  </div>
                )}
                {v.email && (
                  <div className="flex items-center gap-1.5 truncate">
                    <Mail size={12} className="text-slate-400 shrink-0" />
                    <span className="mono truncate">{v.email}</span>
                  </div>
                )}
                {v.phone && (
                  <div className="flex items-center gap-1.5 truncate">
                    <Phone size={12} className="text-slate-400 shrink-0" />
                    <span className="mono">{v.phone}</span>
                  </div>
                )}
                {(v.location || v.pincode) && (
                  <div className="flex items-center gap-1.5 truncate" data-testid="assigned-vendor-location-pincode">
                    <MapPin size={12} className="text-slate-400 shrink-0" />
                    <span className="truncate">
                      {[v.location, v.pincode ? formatString(UI_STRINGS.inviteVendors.pincodeBadge, { pincode: v.pincode }) : ''].filter(Boolean).join(' • ')}
                    </span>
                  </div>
                )}
                {typeof v.matchScore === 'number' && (
                  <p className="font-semibold text-emerald-600 dark:text-emerald-400 pt-0.5">
                    {v.matchScore}% match
                  </p>
                )}
              </div>
            </div>
          );
        };

        // Confidential double-blind card (name + category + location + score, no
        // contact). Used for Procucev vendors in the BUYER view only.
        const renderConfidentialCard = (v: any) => {
          const cleanName = v.name ? v.name.replace(/\s*\([^)]*\)$/, '').trim() : DETAILS.nameNotRecorded;
          return (
            <div
              key={v.id}
              data-testid="assigned-supplier-card"
              className="p-3.5 rounded-2xl border border-slate-200/90 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-xs space-y-2.5"
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="text-xs font-bold text-slate-900 dark:text-white truncate" title={v.name}>
                  {cleanName}
                </span>
                <span className="px-1.5 py-0.5 rounded text-[8px] font-bold bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                  🔒 Double-Blind
                </span>
              </div>

              {/* Major & Minor Category Badges */}
              <div className="p-2.5 rounded-xl bg-slate-50/80 dark:bg-gray-950/50 border border-slate-100 dark:border-gray-800/80 flex items-center justify-between gap-2">
                <div className="flex-1 min-w-0">
                  <div className="text-[9px] font-bold uppercase tracking-wider text-slate-400 dark:text-gray-500 mb-1">
                    {DETAILS.colMajor}
                  </div>
                  <span className="inline-block px-2.5 py-0.5 rounded-md text-[10px] font-bold bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 border border-blue-200/60 dark:border-blue-800/60 truncate max-w-full">
                    {v.majorCategory || 'General Industrial'}
                  </span>
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-[9px] font-bold uppercase tracking-wider text-slate-400 dark:text-gray-500 mb-1">
                    {DETAILS.colMinor}
                  </div>
                  <span className="inline-block px-2.5 py-0.5 rounded-md text-[10px] font-bold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200/60 dark:border-emerald-800/60 truncate max-w-full">
                    {v.minorCategory || 'General'}
                  </span>
                </div>
              </div>

              <div className="text-[10px] text-slate-500 dark:text-gray-400 space-y-0.5">
                <span className="sr-only">Category:</span>
                <p className="truncate">Location: {v.location || 'Procucev Network'}</p>
                {v.pincode && (
                  <p className="truncate font-semibold text-indigo-600 dark:text-indigo-400" data-testid="assigned-vendor-pincode">
                    {formatString(UI_STRINGS.inviteVendors.pincodeBadge, { pincode: v.pincode })}
                  </p>
                )}
                <p className="font-semibold text-emerald-600 dark:text-emerald-400">
                  {typeof v.matchScore === 'number' ? `${v.matchScore}% match` : 'Match: Verified'}
                </p>
              </div>
            </div>
          );
        };

        const emptyState = (
          <div className="p-4 text-center rounded-xl bg-slate-50 dark:bg-gray-950/40 border border-slate-200 dark:border-gray-800 space-y-1">
            <Users size={20} className="mx-auto text-slate-400 opacity-60" />
            <p className="text-xs font-bold text-slate-700 dark:text-gray-300">No Suppliers Assigned Yet</p>
            <p className="text-[11px] text-slate-500 dark:text-gray-400">
              Click &quot;Invite Suppliers&quot; to select and dispatch invitations to approved category suppliers.
            </p>
          </div>
        );

        // Category Manager Division (Major Category) & Minor Category filter toolbar + grid.
        const renderCmFilteredSuppliersGrid = (suppliers: typeof visibleAssigned, gridTestId?: string) => {
          const { majorOptions, minorOptions, effectiveMajor, effectiveMinor, filteredSuppliers } =
            buildSupplierCategoryFilters(suppliers, supplierMajorFilter, supplierMinorFilter);
          const minorScopedTotal = minorOptions.reduce((sum, opt) => sum + opt.count, 0);
          const hasActiveFilter = effectiveMajor !== ALL_SUPPLIER_MAJORS || effectiveMinor !== ALL_MINORS;

          return (
            <div className="space-y-3">
              <div
                data-testid="cm-supplier-filters"
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-2.5 rounded-xl bg-slate-50/90 dark:bg-gray-950/50 border border-slate-200/80 dark:border-gray-800"
              >
                <div className="flex flex-wrap items-center gap-2.5">
                  <div className="flex items-center gap-1.5">
                    <label
                      htmlFor="cm-supplier-major-select"
                      className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400 whitespace-nowrap"
                    >
                      {DETAILS.supplierMajorFilterLabel}
                    </label>
                    <select
                      id="cm-supplier-major-select"
                      data-testid="cm-supplier-major-filter"
                      aria-label={DETAILS.supplierMajorFilterAria}
                      value={effectiveMajor}
                      onChange={(e) => {
                        setSupplierMajorFilter(e.target.value);
                        setSupplierMinorFilter(ALL_MINORS);
                      }}
                      className="text-xs font-semibold rounded-lg border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 !py-1.5 !px-2.5 max-w-[14rem]"
                    >
                      <option value={ALL_SUPPLIER_MAJORS}>
                        {`${DETAILS.allSupplierMajors} (${suppliers.length})`}
                      </option>
                      {majorOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {`${opt.value} (${opt.count})`}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <label
                      htmlFor="cm-supplier-minor-select"
                      className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400 whitespace-nowrap"
                    >
                      {DETAILS.supplierMinorFilterLabel}
                    </label>
                    <select
                      id="cm-supplier-minor-select"
                      data-testid="cm-supplier-minor-filter"
                      aria-label={DETAILS.supplierMinorFilterAria}
                      value={effectiveMinor}
                      onChange={(e) => setSupplierMinorFilter(e.target.value)}
                      className="text-xs font-semibold rounded-lg border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 !py-1.5 !px-2.5 max-w-[14rem]"
                    >
                      <option value={ALL_MINORS}>
                        {`${DETAILS.allSupplierMinors} (${minorScopedTotal})`}
                      </option>
                      {minorOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {`${opt.value} (${opt.count})`}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="flex items-center gap-2 justify-between sm:justify-end">
                  <span
                    data-testid="cm-supplier-filter-count"
                    className="text-[11px] font-semibold text-slate-600 dark:text-gray-300"
                  >
                    {formatString(DETAILS.showingSuppliersCount, {
                      shown: filteredSuppliers.length,
                      total: suppliers.length,
                    })}
                  </span>
                  {hasActiveFilter && (
                    <button
                      type="button"
                      data-testid="cm-supplier-clear-filters"
                      onClick={() => {
                        setSupplierMajorFilter(ALL_SUPPLIER_MAJORS);
                        setSupplierMinorFilter(ALL_MINORS);
                      }}
                      className="btn btn-ghost btn-xs font-bold inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400"
                    >
                      <X size={12} /> {DETAILS.clearSupplierFiltersAction}
                    </button>
                  )}
                </div>
              </div>

              <div
                className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5"
                {...(gridTestId ? { 'data-testid': gridTestId } : {})}
              >
                {filteredSuppliers.map((v) => renderFullCard(v))}
              </div>
            </div>
          );
        };

        return (
          <Panel
            title="Assigned & Invited Suppliers"
            count={isCategoryManager ? visibleAssigned.length : displayAssigned.length}
            toolbar={
              isCategoryManager ? (
                <button
                  onClick={() => setInviteModalOpen(true)}
                  className="btn btn-primary btn-xs font-bold inline-flex items-center gap-1.5"
                >
                  <UserPlus size={12} /> Invite Suppliers
                </button>
              ) : null
            }
          >
            <div className="px-4 pb-4">
              {displayAssigned.length === 0 ? (
                emptyState
              ) : isCategoryManager ? (
                isV0 ? (
                  // ── Category Manager: V0 RFQ flow renders vendor cards directly without tabs ──
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center gap-2 p-2.5 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/40 border border-indigo-200/70 dark:border-indigo-800/60 text-xs font-semibold text-indigo-950 dark:text-indigo-200">
                      <span className="font-bold">V0 Starter Sourcing Breakdown:</span>
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-600 text-white shadow-2xs">
                        {visibleAssigned.length} Distinct Assigned / Invited
                      </span>
                      {typeof activeRfq?.followUpData?.totalInvited === 'number' && activeRfq.followUpData.totalInvited > 0 && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-600 text-white shadow-2xs">
                          {activeRfq.followUpData.totalInvited} Outreach Dispatches
                        </span>
                      )}
                      {(() => {
                        const quotesCount = Math.max(
                          Array.isArray(activeRfq?.quotes) ? activeRfq.quotes.length : 0,
                          activeRfq?.quotesCount || 0
                        );
                        const vendorRespondedCount = Array.isArray(activeRfq?.followUpData?.vendors)
                          ? activeRfq.followUpData.vendors.filter((v: any) => v?.bidStatus === 'Submitted' || v?.overallStatus === 'Responded').length
                          : 0;
                        const responded = Math.max(
                          activeRfq?.followUpData?.respondedCount || 0,
                          quotesCount,
                          vendorRespondedCount
                        );
                        return responded > 0 ? (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-600 text-white shadow-2xs">
                            {responded} Responded
                          </span>
                        ) : null;
                      })()}
                    </div>
                    {renderCmFilteredSuppliersGrid(visibleAssigned, 'v0-cm-vendor-cards')}
                  </div>
                ) : (
                  // ── Category Manager: two tabs, full details for every vendor ──
                  <div className="space-y-3" data-testid="cm-supplier-tabs">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        data-testid="cm-tab-procucev"
                        onClick={() => setSupplierTab('procucev')}
                        className={`px-3 py-1.5 rounded-lg text-[11px] font-bold transition-colors ${
                          supplierTab === 'procucev'
                            ? 'bg-indigo-600 text-white'
                            : 'bg-slate-100 dark:bg-gray-800 text-slate-500 dark:text-gray-400 hover:text-slate-800 dark:hover:text-gray-200'
                        }`}
                      >
                        Procucev Vendors ({procucevVendors.length})
                      </button>
                      <button
                        type="button"
                        data-testid="cm-tab-own"
                        onClick={() => setSupplierTab('own')}
                        className={`px-3 py-1.5 rounded-lg text-[11px] font-bold transition-colors ${
                          supplierTab === 'own'
                            ? 'bg-indigo-600 text-white'
                            : 'bg-slate-100 dark:bg-gray-800 text-slate-500 dark:text-gray-400 hover:text-slate-800 dark:hover:text-gray-200'
                        }`}
                      >
                        Buyer&apos;s Own Vendors ({ownVendors.length})
                      </button>
                    </div>

                    {(() => {
                      const tabVendors = supplierTab === 'procucev' ? procucevVendors : ownVendors;
                      if (tabVendors.length === 0) {
                        return (
                          <div className="p-4 text-center rounded-xl bg-slate-50 dark:bg-gray-950/40 border border-slate-200 dark:border-gray-800">
                            <p className="text-[11px] text-slate-500 dark:text-gray-400">
                              {supplierTab === 'procucev'
                                ? 'No Procucev network vendors on this RFQ.'
                                : "No buyer's own vendors on this RFQ."}
                            </p>
                          </div>
                        );
                      }
                      return renderCmFilteredSuppliersGrid(tabVendors);
                    })()}
                  </div>
                )
              ) : (
                // ── Buyer view: Procucev double-blind for external buyers; full detail for @procucev.com buyers ──
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                  {displayAssigned.map((v: any) =>
                    v.isProcucev && !canViewVendorContacts ? renderConfidentialCard(v) : renderFullCard(v)
                  )}
                </div>
              )}
            </div>
          </Panel>
        );
      })()}

      {/* Vendor quotations (hidden for vendors, preserved for buyers & category managers) */}
      {!isVendor && (
        <Panel
          title={DETAILS.quotesHeading}
          count={quotes.length}
        toolbar={
          quotes.length > 0 && activeRfq && !isBuyerMode0 ? (
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => downloadBidComparisonExcel(activeRfq, quotes)}
                className="btn btn-secondary btn-xs font-bold inline-flex items-center gap-1.5 shadow-sm"
                title="Download quote comparison matrix in standard enterprise format"
              >
                <Download size={12} /> Download Comparison (Excel)
              </button>
              <button
                type="button"
                onClick={() => downloadFullQuotesExcel(activeRfq, quotes)}
                className="btn btn-secondary btn-xs font-bold inline-flex items-center gap-1.5 shadow-sm"
                title="Download complete vendor quotations breakdown in Excel"
              >
                <Download size={12} /> Download Quotes (Excel)
              </button>
              <button
                onClick={() => {
                  const matrixRoute = (currentRole === 'category_manager' || currentRole === 'admin')
                    ? `${oversightBasePath}/quote-matrix?rfq=${encodeURIComponent(activeRfq.rfqNumber)}`
                    : `/buyer/quote-matrix?rfq=${encodeURIComponent(activeRfq.rfqNumber)}`;
                  router.push(matrixRoute);
                }}
                className="btn btn-primary btn-xs font-bold inline-flex items-center gap-1.5"
              >
                <Sparkles size={12} />{' '}
                {activeRfq.status === 'PO Generated' || Boolean((activeRfq as any).poFinalised)
                  ? 'View Finalised Matrix & PO ↗'
                  : 'Compare Quotations in Matrix ↗'}
              </button>
            </div>
          ) : undefined
        }
      >
        {quotesSealed ? (
          isBuyerMode0 ? (
            <div className="px-4 pb-10 pt-4 flex flex-col items-center text-center max-w-xl mx-auto space-y-3">
              <span className="w-16 h-16 rounded-2xl bg-blue-50 dark:bg-blue-950/40 text-blue-600 dark:text-blue-400 flex items-center justify-center shadow-inner">
                <Mail size={26} />
              </span>
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">{DETAILS.mode0EmailQuotesTitle}</h3>
              <p className="text-xs text-slate-600 dark:text-gray-300 max-w-md">
                {DETAILS.mode0EmailQuotesBody}
              </p>
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-blue-800 dark:text-blue-300 bg-blue-100/70 dark:bg-blue-900/40 px-3.5 py-1.5 rounded-full border border-blue-200 dark:border-blue-800 shadow-sm">
                <CheckCircle2 size={13} />
                {DETAILS.mode0EmailQuotesPill}
              </span>
            </div>
          ) : (
            <div className="px-4 pb-10 pt-4 flex flex-col items-center text-center max-w-xl mx-auto space-y-3">
              <span className="w-16 h-16 rounded-2xl bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400 flex items-center justify-center shadow-inner">
                <Lock size={26} />
              </span>
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">Quotes Sealed (48-Hour Bidding Period)</h3>
              <p className="text-xs text-slate-600 dark:text-gray-300 max-w-md">
                {activeRfq.quotesHiddenReason || 'Received quotations remain hidden from the buyer for 48 hours after release to preserve bidding integrity.'}
              </p>
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-amber-800 dark:text-amber-300 bg-amber-100/70 dark:bg-amber-900/40 px-3 py-1 rounded-full border border-amber-200 dark:border-amber-800 shadow-sm">
                <Clock size={12} />
                Unseals: {unsealIso ? new Date(unsealIso).toLocaleString() : 'After 48 hours'} (or when closed)
              </span>
            </div>
          )
        ) : quotes.length === 0 ? (
          <div className="px-4 pb-10 pt-4 flex flex-col items-center text-center max-w-xl mx-auto space-y-3">
            <span className="w-16 h-16 rounded-2xl bg-slate-100 dark:bg-gray-800 flex items-center justify-center">
              <Inbox size={26} className="text-indigo-600 dark:text-indigo-400" />
            </span>
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">{DETAILS.noQuotes}</h3>
            <p className="text-xs text-slate-500 dark:text-gray-400">{DETAILS.noQuotesMessage}</p>
          </div>
        ) : (
          <>
            {/* Desktop / tablet: comparison table. */}
            <div className="hidden md:block overflow-x-auto border-t border-slate-200 dark:border-gray-800">
              <table className="w-full text-left text-xs min-w-[760px]">
                <thead className="bg-slate-50 dark:bg-gray-950/60 text-slate-600 dark:text-gray-400 text-[10px] uppercase tracking-wider font-bold">
                  <tr>
                    <th className="px-4 py-2.5">{DETAILS.colVendor}</th>
                    <th className="px-4 py-2.5">{DETAILS.colVendorEmail}</th>
                    <th className="px-4 py-2.5">{DETAILS.colVendorPhone}</th>
                    <th className="px-4 py-2.5 text-right">{DETAILS.colUnitPrice}</th>
                    <th className="px-4 py-2.5 text-right">{DETAILS.colTotalPrice}</th>
                    <th className="px-4 py-2.5">{DETAILS.colLeadTime}</th>
                    {!isBuyerMode0 && <th className="px-4 py-2.5">{DETAILS.colCompliance}</th>}
                    {!isBuyerMode0 && <th className="px-4 py-2.5 text-center">{DETAILS.colMatchScore}</th>}
                    <th className="px-4 py-2.5">Bid Documents & Terms</th>
                  </tr>
                </thead>
                <tbody>
                  {quotes.map((quote: QuoteComparison, index: number) => {
                    const quoteKey = (quote as QuoteComparison & { id?: string }).id || quote.vendorId || `${quote.vendorName || 'quote'}-${index}`;
                    const pricePts = quote.scoreBreakdown?.price?.weighted ?? Math.round((quote.isBestPrice ? 100 : 80) * 0.45);
                    const leadPts = quote.scoreBreakdown?.leadTime?.weighted ?? Math.round(Math.max(0, Math.min(100, 100 - (quote.leadTimeDays ?? 14) * 2)) * 0.3);
                    const warPts = quote.scoreBreakdown?.warranty?.weighted ?? Math.round((typeof quote.warrantyYears === 'number' && Number.isFinite(quote.warrantyYears) ? Math.min(100, Math.max(0, 50 + quote.warrantyYears * 10)) : 50) * 0.25);
                    const displayScore = quote.aiMatchScore ?? (pricePts + leadPts + warPts);
                    const hasLineItems = Array.isArray(quote.lineItemQuotes) && quote.lineItemQuotes.length > 0;
                    const isExpanded = expandedQuoteIds.has(quote.vendorId || quoteKey);
                    const qCompleteness = computeQuoteCompleteness(quote, activeRfq);

                    return (
                      <React.Fragment key={quoteKey}>
                        <tr
                          className={`border-t border-slate-100 dark:border-gray-800/70 ${
                            qCompleteness.isPartialQuote
                              ? 'bg-amber-50/40 dark:bg-amber-950/15'
                              : index % 2 === 1
                              ? 'bg-slate-50/50 dark:bg-gray-950/30'
                              : ''
                          }`}
                        >
                          <td className="px-4 py-2.5">
                            <div className="font-semibold text-slate-900 dark:text-white flex items-center gap-1.5 flex-wrap">
                              <span>{quote.vendorName}</span>
                              {qCompleteness.isPartialQuote && qCompleteness.warningLabel && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-300 border border-amber-300 dark:border-amber-700">
                                  {qCompleteness.warningLabel}
                                </span>
                              )}
                              {hasLineItems && (
                                <button
                                  type="button"
                                  onClick={() => toggleQuoteExpand(quote.vendorId)}
                                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 hover:bg-blue-100 transition-colors"
                                  title="Toggle itemized line items"
                                >
                                  <span>{quote.lineItemQuotes!.length} items</span>
                                  {isExpanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                                </button>
                              )}
                            </div>
                            {quote.vendorCategory && (
                              <div className="text-[10px] text-slate-400 dark:text-gray-500">{quote.vendorCategory}</div>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-slate-700 dark:text-gray-300">
                            <span className="mono">{quote.vendorEmail || DETAILS.unsetValue}</span>
                          </td>
                          <td className="px-4 py-2.5 text-slate-700 dark:text-gray-300">
                            <span className="mono">{quote.vendorPhone || DETAILS.unsetValue}</span>
                          </td>
                          <td className="px-4 py-2.5 text-right mono">{formatCurrency(quote.unitPrice, activeRfq.currency)}</td>
                          <td className="px-4 py-2.5 text-right mono font-bold">{formatCurrency(quote.totalPrice, activeRfq.currency)}</td>
                          <td className="px-4 py-2.5">{formatString(DETAILS.leadTimeDays, { days: quote.leadTimeDays })}</td>
                          {!isBuyerMode0 && (
                            <td className="px-4 py-2.5 text-slate-500 dark:text-gray-400">{quote.complianceStatus}</td>
                          )}
                          {!isBuyerMode0 && (
                            <td className="px-4 py-2.5 text-center mono font-bold text-emerald-700 dark:text-emerald-400">
                              {displayScore}%
                            </td>
                          )}
                          <td className="px-4 py-2.5 min-w-56">
                            <div className="space-y-1.5">
                              <div className="text-[10px] text-slate-500 dark:text-gray-400">
                                {quote.paymentTerms || 'Payment terms not specified'}
                                {quote.submittedAt ? ` · Submitted ${formatIndianDateTime(quote.submittedAt)}` : ''}
                              </div>
                              {quote.remarks && <p className="text-[10px] text-slate-600 dark:text-gray-300 break-words">{quote.remarks}</p>}
                              {(quote.attachments || []).map((attachment) => (
                                <QuoteAttachmentLink
                                  key={attachment.id}
                                  rfqId={activeRfq?.id || activeRfq?.rfqNumber || ''}
                                  attachment={attachment}
                                />
                              ))}
                              {!isBuyerMode0 && (
                                <div className="pt-0.5">
                                  <button
                                    type="button"
                                    onClick={() => downloadSingleVendorQuoteExcel(activeRfq!, quote)}
                                    className="inline-flex items-center gap-1 text-[10px] font-semibold text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300"
                                    title="Download this vendor quote as Excel"
                                  >
                                    <Download size={11} />
                                    <span>Download Quote (Excel)</span>
                                  </button>
                                </div>
                              )}
                            </div>
                          </td>
                        </tr>
                        {hasLineItems && isExpanded && (
                          <tr className="bg-slate-50/80 dark:bg-gray-950/60 border-t border-slate-100 dark:border-gray-800">
                            <td colSpan={isBuyerMode0 ? 7 : 9} className="px-6 py-3">
                              <div className="rounded-lg border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-3 shadow-inner">
                                <div className="text-[11px] font-bold text-slate-700 dark:text-gray-300 mb-2 flex items-center justify-between">
                                  <div className="flex items-center gap-1.5">
                                    <Package className="w-3.5 h-3.5 text-blue-500" />
                                    <span>Line Item Breakdown ({quote.lineItemQuotes!.length} items)</span>
                                  </div>
                                  {!isBuyerMode0 && (
                                    <button
                                      type="button"
                                      onClick={() => downloadSingleVendorQuoteExcel(activeRfq!, quote)}
                                      className="inline-flex items-center gap-1 text-[10px] font-semibold text-blue-600 dark:text-blue-400 hover:underline"
                                    >
                                      <Download size={11} /> Export Items Excel
                                    </button>
                                  )}
                                </div>
                                <div className="overflow-x-auto">
                                  <table className="w-full text-[11px] text-left">
                                    <thead className="text-[10px] uppercase text-slate-400 dark:text-gray-500 border-b border-slate-100 dark:border-gray-800 font-semibold">
                                      <tr>
                                        <th className="py-1.5 px-2.5">Item Name</th>
                                        <th className="py-1.5 px-2.5 text-right">Quantity</th>
                                        <th className="py-1.5 px-2.5 text-right">{`Unit Price (${getCurrencyHeaderTag(activeRfq.currency, activeRfq.currencyName)})`}</th>
                                        <th className="py-1.5 px-2.5 text-right">{`Total Amount (${getCurrencyHeaderTag(activeRfq.currency, activeRfq.currencyName)})`}</th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100 dark:divide-gray-800/60">
                                      {quote.lineItemQuotes!.map((li, liIdx) => (
                                        <tr key={li.lineItemId || liIdx} className="hover:bg-slate-50/50 dark:hover:bg-gray-800/30">
                                          <td className="py-1.5 px-2.5 font-medium text-slate-800 dark:text-gray-200">{li.itemName}</td>
                                          <td className="py-1.5 px-2.5 text-right text-slate-600 dark:text-gray-400 mono">
                                            {li.quantity.toLocaleString('en-IN')} {li.unit || ''}
                                          </td>
                                          <td className="py-1.5 px-2.5 text-right text-slate-800 dark:text-gray-200 mono font-medium">
                                            {li.unitPrice !== null && li.isQuoted !== false ? formatCurrency(li.unitPrice, activeRfq.currency) : 'NA'}
                                          </td>
                                          <td className="py-1.5 px-2.5 text-right text-slate-900 dark:text-white mono font-bold">
                                            {li.totalPrice !== null && li.isQuoted !== false ? formatCurrency(li.totalPrice, activeRfq.currency) : 'NA'}
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile: one card per vendor. */}
            <div className="md:hidden border-t border-slate-200 dark:border-gray-800 divide-y divide-slate-100 dark:divide-gray-800/70">
              {quotes.map((quote: QuoteComparison, index: number) => {
                const quoteKey = (quote as QuoteComparison & { id?: string }).id || quote.vendorId || `${quote.vendorName || 'quote'}-${index}`;
                const pricePts = quote.scoreBreakdown?.price?.weighted ?? Math.round((quote.isBestPrice ? 100 : 80) * 0.45);
                const leadPts = quote.scoreBreakdown?.leadTime?.weighted ?? Math.round(Math.max(0, Math.min(100, 100 - (quote.leadTimeDays ?? 14) * 2)) * 0.3);
                const warPts = quote.scoreBreakdown?.warranty?.weighted ?? Math.round((typeof quote.warrantyYears === 'number' && Number.isFinite(quote.warrantyYears) ? Math.min(100, Math.max(0, 50 + quote.warrantyYears * 10)) : 50) * 0.25);
                const displayScore = quote.aiMatchScore ?? (pricePts + leadPts + warPts);
                const hasLineItems = Array.isArray(quote.lineItemQuotes) && quote.lineItemQuotes.length > 0;
                const isExpanded = expandedQuoteIds.has(quote.vendorId || quoteKey);
                const qCompleteness = computeQuoteCompleteness(quote, activeRfq);

                return (
                  <div key={quoteKey} className={`p-4 space-y-2.5 ${qCompleteness.isPartialQuote ? 'bg-amber-50/40 dark:bg-amber-950/15' : ''}`}>
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="text-xs font-semibold text-slate-900 dark:text-white">{quote.vendorName}</span>
                      {qCompleteness.isPartialQuote && qCompleteness.warningLabel && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-300 border border-amber-300 dark:border-amber-700">
                          {qCompleteness.warningLabel}
                        </span>
                      )}
                      {!isBuyerMode0 && (
                        <span className="mono font-bold text-emerald-700 dark:text-emerald-400 text-xs shrink-0">
                          {displayScore}% {DETAILS.colMatchScore}
                        </span>
                      )}
                    </div>
                  <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
                    <CardField label={DETAILS.colVendorEmail}>
                      <span className="mono break-all">{quote.vendorEmail || DETAILS.unsetValue}</span>
                    </CardField>
                    <CardField label={DETAILS.colVendorPhone}>
                      <span className="mono">{quote.vendorPhone || DETAILS.unsetValue}</span>
                    </CardField>
                    <CardField label={DETAILS.colUnitPrice}>
                      <span className="mono">{formatCurrency(quote.unitPrice, activeRfq.currency)}</span>
                    </CardField>
                    <CardField label={DETAILS.colTotalPrice}>
                      <span className="mono">{formatCurrency(quote.totalPrice, activeRfq.currency)}</span>
                    </CardField>
                    <CardField label={DETAILS.colLeadTime}>
                      {formatString(DETAILS.leadTimeDays, { days: quote.leadTimeDays })}
                    </CardField>
                    {!isBuyerMode0 && <CardField label={DETAILS.colCompliance}>{quote.complianceStatus}</CardField>}
                    <div className="col-span-2 rounded-lg bg-slate-50 dark:bg-gray-950/50 p-2.5 space-y-1.5">
                      <p className="text-[10px] text-slate-600 dark:text-gray-300">
                        {quote.paymentTerms || 'Payment terms not specified'}
                        {quote.submittedAt ? ` · Submitted ${formatIndianDateTime(quote.submittedAt)}` : ''}
                      </p>
                      {quote.remarks && <p className="text-[10px] text-slate-500 dark:text-gray-400">{quote.remarks}</p>}
                      {(quote.attachments || []).map((attachment) => (
                        <QuoteAttachmentLink
                          key={attachment.id}
                          rfqId={activeRfq?.id || activeRfq?.rfqNumber || ''}
                          attachment={attachment}
                        />
                      ))}
                      {!isBuyerMode0 && (
                        <div className="pt-1 border-t border-slate-200 dark:border-gray-800">
                          <button
                            type="button"
                            onClick={() => downloadSingleVendorQuoteExcel(activeRfq!, quote)}
                            className="inline-flex items-center gap-1 text-[10px] font-semibold text-blue-600 dark:text-blue-400 hover:underline"
                          >
                            <Download size={11} /> Download Vendor Quote (Excel)
                          </button>
                        </div>
                      )}
                    </div>
                    {hasLineItems && (
                      <div className="col-span-2 pt-1">
                        <button
                          type="button"
                          onClick={() => toggleQuoteExpand(quote.vendorId)}
                          className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-gray-800 text-[11px] font-medium text-slate-700 dark:text-gray-300 hover:bg-slate-200 dark:hover:bg-gray-700 transition-colors"
                        >
                          <span className="flex items-center gap-1.5">
                            <Package className="w-3.5 h-3.5 text-blue-500" />
                            <span>Line Item Breakdown ({quote.lineItemQuotes!.length} items)</span>
                          </span>
                          {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                        </button>
                        {isExpanded && (
                          <div className="mt-2 space-y-1.5 border-t border-slate-200 dark:border-gray-800 pt-2">
                            {quote.lineItemQuotes!.map((li, liIdx) => (
                              <div key={li.lineItemId || liIdx} className="p-2 rounded bg-slate-50 dark:bg-gray-950/40 text-[10px] flex items-center justify-between gap-2">
                                <div className="truncate">
                                  <div className="font-semibold text-slate-800 dark:text-gray-200 truncate">{li.itemName}</div>
                                  <div className="text-slate-500 dark:text-gray-400 mono">
                                    {li.quantity.toLocaleString('en-IN')} {li.unit || ''} × {li.unitPrice !== null && li.isQuoted !== false ? formatCurrency(li.unitPrice, activeRfq.currency) : 'NA'}
                                  </div>
                                </div>
                                <div className="font-bold text-slate-900 dark:text-white mono shrink-0">
                                  {li.totalPrice !== null && li.isQuoted !== false ? formatCurrency(li.totalPrice, activeRfq.currency) : 'NA'}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
                );
              })}
            </div>
          </>
        )}
      </Panel>
      )}

      {/* Vendor Inquiries & Clarifications Chat Desk */}
      {!isV0 && !isClosedOrExpired && (
        <div ref={clarificationsRef}>
        <Panel
          title={isVendor ? 'Direct Clarification & Inquiry with Buyer' : 'Vendor Inquiries & Clarifications'}
        count={isVendor ? undefined : vendorChannels.length}
        subtitle={
          isVendor
            ? 'Official Real-Time Technical & Commercial Query Thread'
            : vendorChannels.some((c) => c.status === 'open')
            ? `${vendorChannels.filter((c) => c.status === 'open').length} pending clarification(s)`
            : 'Live Clarification Thread'
        }
        toolbar={
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px] font-bold bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
              Live Chat Active
            </span>
          </div>
        }
      >
        {isVendor ? (
          /* ═══ VENDOR VIEW: DEDICATED FULL-WIDTH DIRECT CHAT (NO LEFT SIDEBAR, NO QUICK REPLY) ═══ */
          <div className="w-full h-[540px] flex flex-col bg-white dark:bg-gray-900 border-t border-slate-200 dark:border-gray-800 overflow-hidden">
            {/* Header: Buyer Info */}
            <div className="p-3.5 border-b border-slate-200 dark:border-gray-800 bg-slate-50/70 dark:bg-gray-950/40 flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-full bg-indigo-600 text-white flex items-center justify-center font-bold text-xs shrink-0">
                  <Building2 size={15} />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h3 className="text-xs font-bold text-slate-900 dark:text-white truncate">
                      {isVendor ? 'Buyer: Procurement Team' : `Buyer: ${activeRfq.buyerAccountName || 'Lead Procurement Manager'}`}
                    </h3>
                    <span className="px-2 py-0.5 rounded-full text-[9px] font-bold bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                      Direct Line Active
                    </span>
                  </div>
                  <div className="text-[10px] text-slate-400 flex items-center gap-2 truncate">
                    <span className="mono font-semibold text-slate-500 dark:text-gray-400">RFQ #{activeRfq.rfqNumber}</span>
                  </div>
                </div>
              </div>

              <div className="shrink-0 flex items-center gap-2">
                <span className="badge badge-neutral text-[9px] mono font-bold">
                  {activeRfq.rfqNumber}
                </span>
              </div>
            </div>

            {/* Message Stream */}
            <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-3 bg-slate-50/30 dark:bg-gray-950/20">
              {(!activeChannel || activeChannel.messages.length === 0) ? (
                <div className="h-full flex flex-col items-center justify-center text-center p-6 space-y-2.5 text-slate-400">
                  <div className="w-12 h-12 rounded-2xl bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center">
                    <MessageSquare size={24} />
                  </div>
                  <h4 className="text-sm font-bold text-slate-800 dark:text-gray-200">
                    Direct Clarification Thread with Buyer
                  </h4>
                  <p className="text-xs text-slate-500 dark:text-gray-400 max-w-md">
                    Have questions regarding technical drawings, delivery milestones, payment terms, or compliance specs? Send your inquiries below for official clarification from the buyer.
                  </p>
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-center my-1">
                    <span className="px-2.5 py-0.5 rounded-full text-[9px] font-bold bg-slate-200/70 dark:bg-gray-800 text-slate-500 dark:text-gray-400 mono">
                      Official RFQ Clarification Log
                    </span>
                  </div>

                  {activeChannel.messages.map((msg, mIdx) => {
                    const isMyMessage = msg.senderRole === 'vendor';

                    return (
                      <div
                        key={msg.id || mIdx}
                        className={`flex flex-col ${isMyMessage ? 'items-end' : 'items-start'} space-y-1`}
                      >
                        <div className="flex items-center gap-1.5 text-[10px] text-slate-400 px-1">
                          <span className="font-bold text-slate-600 dark:text-gray-300 inline-flex items-center gap-1">
                            {isMyMessage
                              ? `${msg.senderName || 'You'} (Supplier)`
                              : `${isVendor ? (msg.senderName && msg.senderName !== DETAILS.nameNotRecorded ? 'Procurement Team' : DETAILS.nameNotRecorded) : (msg.senderName || activeRfq.buyerAccountName || DETAILS.nameNotRecorded)} (Buyer)`}
                            {isMyMessage && activeChannel?.isProcucev && (
                              <span className="px-1.5 py-0.2 rounded-full text-[8px] font-bold bg-emerald-50 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/60 inline-flex items-center gap-0.5 shadow-xs">
                                <ShieldCheck size={9} className="text-emerald-600 dark:text-emerald-400" />
                                Procucev Vendor
                              </span>
                            )}
                          </span>
                          <span>•</span>
                          <span className="mono">
                            {msg.timestamp ? formatIndianDateTime(msg.timestamp) : 'Recently'}
                          </span>
                        </div>

                        <div
                          className={`p-3 rounded-2xl text-xs leading-relaxed max-w-[85%] sm:max-w-[70%] shadow-xs whitespace-pre-wrap break-words ${
                            isMyMessage
                              ? 'bg-indigo-600 text-white rounded-tr-xs'
                              : 'bg-white dark:bg-gray-800 border border-slate-200 dark:border-gray-700 text-slate-900 dark:text-white rounded-tl-xs'
                          }`}
                        >
                          {msg.message}
                        </div>

                        {isMyMessage && (
                          <div className="flex items-center gap-1 text-[9px] text-indigo-500 dark:text-indigo-400 pr-1">
                            <CheckCheck size={11} />
                            <span>Dispatched & Logged</span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                  <div ref={chatBottomRef} />
                </>
              )}
            </div>

            {/* Vendor Composer (No Quick Reply bar) */}
            <div className="p-3 border-t border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 flex items-end gap-2 shrink-0">
              <div className="flex-1 relative">
                <textarea
                  ref={vendorChatInputRef}
                  rows={2}
                  value={chatInputText}
                  onChange={(e) => setChatInputText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      handleSendChatMessage();
                    }
                  }}
                  disabled={isSendingChatMessage}
                  placeholder="Type your clarification or question to the buyer... (Enter to send, Shift+Enter for new line)"
                  className="w-full p-2.5 rounded-xl border border-slate-200 dark:border-gray-700 text-xs bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white resize-none focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
              <button
                type="button"
                onClick={() => handleSendChatMessage()}
                disabled={isSendingChatMessage || !chatInputText.trim()}
                className="btn btn-primary btn-md px-4 font-bold inline-flex items-center gap-1.5 shrink-0 self-stretch disabled:opacity-50"
              >
                <Send size={14} />
                <span>{isSendingChatMessage ? 'Sending...' : 'Send Inquiry'}</span>
              </button>
            </div>
          </div>
        ) : vendorChannels.length === 0 ? (
          /* ═══ BUYER VIEW: EMPTY STATE ═══ */
          <div className="p-8 text-center bg-slate-50 dark:bg-gray-950/40 border-t border-slate-200 dark:border-gray-800 space-y-2">
            <MessageSquare size={32} className="mx-auto text-slate-400 opacity-60" />
            <p className="text-xs font-bold text-slate-700 dark:text-gray-300">No Vendors or Clarifications Active</p>
            <p className="text-[11px] text-slate-500 dark:text-gray-400 max-w-sm mx-auto">
              Assign or invite suppliers to this RFQ to enable instant 2-way real-time technical & commercial clarifications.
            </p>
            {isCategoryManager && (
              <button
                type="button"
                onClick={() => setInviteModalOpen(true)}
                className="btn btn-secondary btn-xs font-bold inline-flex items-center gap-1 mt-2"
              >
                <UserPlus size={12} />
                <span>Invite Suppliers</span>
              </button>
            )}
          </div>
        ) : (
          /* ═══ BUYER VIEW: 2-COLUMN SPLIT DESK (LEFT VENDOR LIST, RIGHT CHAT WORKSPACE) ═══ */
          <div className="flex flex-col md:flex-row h-[560px] border-t border-slate-200 dark:border-gray-800 overflow-hidden">
            {/* Left Roster Column */}
            <div className="w-full md:w-80 lg:w-88 border-r border-slate-200 dark:border-gray-800 bg-slate-50/70 dark:bg-gray-950/40 flex flex-col shrink-0">
              {/* Search & Filter */}
              <div className="p-3 border-b border-slate-200 dark:border-gray-800 space-y-2">
                <div className="relative">
                  <Search size={12} className="absolute left-2.5 top-2.5 text-slate-400" />
                  <input
                    type="search"
                    value={chatSearchText}
                    onChange={(e) => setChatSearchText(e.target.value)}
                    placeholder="Search vendor..."
                    className="w-full text-xs pl-7 pr-2 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-indigo-500"
                  />
                </div>
                <div className="flex items-center gap-1 text-[10px]">
                  <button
                    type="button"
                    onClick={() => setChatFilter('all')}
                    className={`px-2 py-0.5 rounded-md font-bold transition-colors ${
                      chatFilter === 'all'
                        ? 'bg-indigo-600 text-white shadow-xs'
                        : 'text-slate-500 hover:text-slate-800 dark:hover:text-gray-200 bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800'
                    }`}
                  >
                    All ({vendorChannels.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setChatFilter('pending')}
                    className={`px-2 py-0.5 rounded-md font-bold transition-colors ${
                      chatFilter === 'pending'
                        ? 'bg-amber-600 text-white shadow-xs'
                        : 'text-slate-500 hover:text-slate-800 dark:hover:text-gray-200 bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800'
                    }`}
                  >
                    Pending ({vendorChannels.filter((c) => c.status === 'open').length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setChatFilter('answered')}
                    className={`px-2 py-0.5 rounded-md font-bold transition-colors ${
                      chatFilter === 'answered'
                        ? 'bg-emerald-600 text-white shadow-xs'
                        : 'text-slate-500 hover:text-slate-800 dark:hover:text-gray-200 bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800'
                    }`}
                  >
                    Answered ({vendorChannels.filter((c) => c.status === 'answered').length})
                  </button>
                </div>
              </div>

              {/* Vendor Channel Items List */}
              <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-gray-855">
                {filteredChannels.length === 0 ? (
                  <div className="p-4 text-center text-slate-400 text-xs">
                    No vendors found matching filter.
                  </div>
                ) : (
                  filteredChannels.map((channel) => {
                    const isSelected = activeChannel?.key === channel.key;
                    const hasUnanswered = channel.status === 'open';
                    const isOnline = Boolean(
                      (channel.vendorEmail && onlineVendors.has(channel.vendorEmail.toLowerCase())) ||
                      (channel.vendorId && onlineVendors.has(channel.vendorId.toLowerCase())) ||
                      (channel.vendorName && onlineVendors.has(channel.vendorName.toLowerCase()))
                    );

                    return (
                      <div
                        key={channel.key}
                        onClick={() => setSelectedVendorKey(channel.key)}
                        className={`p-3 cursor-pointer transition-all flex items-start gap-2.5 ${
                          isSelected
                            ? 'bg-white dark:bg-gray-900 border-l-4 border-l-indigo-600 dark:border-l-indigo-400 shadow-xs'
                            : 'hover:bg-slate-100/60 dark:hover:bg-gray-900/50'
                        }`}
                      >
                        <div className="relative shrink-0 mt-0.5">
                          <div
                            className={`w-8 h-8 rounded-full flex items-center justify-center font-bold text-xs ${
                              isSelected
                                ? 'bg-indigo-600 text-white'
                                : 'bg-slate-200 dark:bg-gray-800 text-slate-700 dark:text-gray-300'
                            }`}
                          >
                            {(channel.vendorName || 'V').charAt(0).toUpperCase()}
                          </div>
                          {hasUnanswered ? (
                            <span className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 bg-amber-500 rounded-full ring-2 ring-white dark:ring-gray-900 animate-pulse" />
                          ) : isOnline ? (
                            <span className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 bg-emerald-500 rounded-full ring-2 ring-white dark:ring-gray-900" title="Online" />
                          ) : null}
                        </div>

                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center justify-between gap-1">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span
                                className={`text-xs font-bold truncate block ${
                                  isSelected ? 'text-indigo-600 dark:text-indigo-400' : 'text-slate-900 dark:text-white'
                                }`}
                              >
                                {channel.vendorName}
                              </span>
                              {channel.isProcucev && (
                                <span className="shrink-0 px-1.5 py-0.5 rounded-full text-[9px] font-bold bg-emerald-50 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/60 inline-flex items-center gap-0.5 shadow-xs">
                                  <ShieldCheck size={10} className="text-emerald-600 dark:text-emerald-400" />
                                  Procucev Vendor
                                </span>
                              )}
                            </div>
                            {channel.lastMessage && (
                              <span className="text-[9px] text-slate-400 mono shrink-0">
                                {new Date(channel.lastMessage.timestamp).toLocaleTimeString([], {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}
                              </span>
                            )}
                          </div>

                          <p className="text-[11px] text-slate-500 dark:text-gray-400 truncate line-clamp-1">
                            {channel.lastMessage
                              ? `${channel.lastMessage.senderRole === 'buyer' ? 'You: ' : ''}${channel.lastMessage.message}`
                              : 'No messages yet in this thread'}
                          </p>

                          <div className="flex items-center gap-1.5 pt-0.5">
                            {channel.status === 'open' ? (
                              <span className="px-1.5 py-0.2 rounded text-[8px] font-bold bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300 border border-amber-300 dark:border-amber-800">
                                Pending Reply
                              </span>
                            ) : channel.status === 'answered' ? (
                              <span className="px-1.5 py-0.2 rounded text-[8px] font-bold bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800">
                                Answered
                              </span>
                            ) : isOnline ? (
                              <span className="px-1.5 py-0.2 rounded text-[8px] font-bold bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800 inline-flex items-center gap-1">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                                {DETAILS.vendorOnline}
                              </span>
                            ) : (
                              <span className="px-1.5 py-0.2 rounded text-[8px] font-medium bg-slate-100 dark:bg-gray-800 text-slate-500 dark:text-gray-400 inline-flex items-center gap-1">
                                <span className="w-1.5 h-1.5 rounded-full bg-slate-400" />
                                {DETAILS.vendorOffline}
                              </span>
                            )}
                            {channel.messages.length > 0 && (
                              <span className="text-[9px] text-slate-400 mono">
                                {channel.messages.length} msg{channel.messages.length > 1 ? 's' : ''}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            {/* Right Chat Column for Buyer */}
            <div className="flex-1 flex flex-col h-full bg-white dark:bg-gray-900 min-w-0">
              {activeChannel ? (
                <>
                  {/* Active Header */}
                  <div className="p-3.5 border-b border-slate-200 dark:border-gray-800 bg-slate-50/50 dark:bg-gray-950/40 flex items-center justify-between gap-3 shrink-0">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="w-8 h-8 rounded-full bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 flex items-center justify-center font-bold text-xs shrink-0">
                        {(activeChannel.vendorName || 'V').charAt(0).toUpperCase()}
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <h3 className="text-xs font-bold text-slate-900 dark:text-white truncate">
                            {activeChannel.vendorName}
                          </h3>
                          {activeChannel.isProcucev && (
                            <span className="shrink-0 px-2 py-0.5 rounded-full text-[9px] font-bold bg-emerald-50 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/60 inline-flex items-center gap-1 shadow-xs">
                              <ShieldCheck size={10} className="text-emerald-600 dark:text-emerald-400" />
                              Procucev Vendor
                            </span>
                          )}
                          {(() => {
                            const isActiveOnline = Boolean(
                              activeChannel && (
                                (activeChannel.vendorEmail && onlineVendors.has(activeChannel.vendorEmail.toLowerCase())) ||
                                (activeChannel.vendorId && onlineVendors.has(activeChannel.vendorId.toLowerCase())) ||
                                (activeChannel.vendorName && onlineVendors.has(activeChannel.vendorName.toLowerCase()))
                              )
                            );
                            return (
                              <span
                                className={`px-2 py-0.5 rounded-full text-[9px] font-bold inline-flex items-center gap-1 ${
                                  isActiveOnline
                                    ? 'bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                                    : 'bg-slate-100 dark:bg-gray-800 text-slate-500 dark:text-gray-400 border border-slate-200 dark:border-gray-700'
                                }`}
                              >
                                <span className={`w-1.5 h-1.5 rounded-full ${isActiveOnline ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400'}`} />
                                {isActiveOnline ? DETAILS.vendorOnline : DETAILS.vendorOffline}
                              </span>
                            );
                          })()}
                          {activeChannel.status === 'open' ? (
                            <span className="px-2 py-0.5 rounded-full text-[9px] font-bold bg-amber-50 dark:bg-amber-950 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                              Requires Response
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded-full text-[9px] font-bold bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                              All Answered
                            </span>
                          )}
                          {activeChannel.inquiry && (
                            <button
                              type="button"
                              onClick={() => setReplyModalInquiry(activeChannel.inquiry || null)}
                              className="px-2 py-0.5 rounded text-[9px] font-bold bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-950 dark:hover:bg-indigo-900 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 inline-flex items-center gap-1"
                            >
                              <Reply size={10} />
                              <span>Reply</span>
                            </button>
                          )}
                        </div>
                        <div className="text-[10px] text-slate-400 flex items-center gap-2 truncate">
                          {activeChannel.contactPerson && (
                            <span className="flex items-center gap-1">
                              <User size={10} /> {activeChannel.contactPerson}
                            </span>
                          )}
                          {activeChannel.vendorEmail && (
                            <span className="mono truncate">{activeChannel.vendorEmail}</span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="shrink-0 flex items-center gap-2">
                      <span className="badge badge-neutral text-[9px] mono font-bold">
                        {activeRfq.rfqNumber}
                      </span>
                    </div>
                  </div>

                  {/* Messages Feed */}
                  <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-slate-50/30 dark:bg-gray-950/20">
                    {activeChannel.messages.length === 0 ? (
                      <div className="h-full flex flex-col items-center justify-center text-center p-6 space-y-2 text-slate-400">
                        <MessageSquare size={28} className="opacity-40 text-indigo-500" />
                        <h4 className="text-xs font-bold text-slate-700 dark:text-gray-300">
                          Direct Thread with {activeChannel.vendorName}
                        </h4>
                        <p className="text-[11px] max-w-sm">
                          Send specification notes, delivery instructions, or preliminary technical clarifications directly to this vendor.
                        </p>
                      </div>
                    ) : (
                      <>
                        <div className="flex items-center justify-center my-1">
                          <span className="px-2.5 py-0.5 rounded-full text-[9px] font-bold bg-slate-200/70 dark:bg-gray-800 text-slate-500 dark:text-gray-400 mono">
                            Official RFQ Clarification Log
                          </span>
                        </div>

                        {activeChannel.messages.map((msg, mIdx) => {
                          const isBuyer = msg.senderRole === 'buyer';

                          return (
                            <div
                              key={msg.id || mIdx}
                              className={`flex flex-col ${isBuyer ? 'items-end' : 'items-start'} space-y-1`}
                            >
                              <div className="flex items-center gap-1.5 text-[10px] text-slate-400 px-1">
                                <span className="font-bold text-slate-600 dark:text-gray-300 inline-flex items-center gap-1">
                                  {isBuyer ? `${msg.senderName} (You)` : `${msg.senderName} (Supplier)`}
                                  {!isBuyer && activeChannel?.isProcucev && (
                                    <span className="px-1.5 py-0.2 rounded-full text-[8px] font-bold bg-emerald-50 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/60 inline-flex items-center gap-0.5 shadow-xs">
                                      <ShieldCheck size={9} className="text-emerald-600 dark:text-emerald-400" />
                                      Procucev Vendor
                                    </span>
                                  )}
                                </span>
                                <span>•</span>
                                <span className="mono">
                                  {msg.timestamp ? formatIndianDateTime(msg.timestamp) : 'Recently'}
                                </span>
                              </div>

                              <div
                                className={`p-3 rounded-2xl text-xs leading-relaxed max-w-[85%] sm:max-w-[75%] shadow-xs whitespace-pre-wrap break-words ${
                                  isBuyer
                                    ? 'bg-indigo-600 text-white rounded-tr-xs'
                                    : 'bg-white dark:bg-gray-800 border border-slate-200 dark:border-gray-700 text-slate-900 dark:text-white rounded-tl-xs'
                                }`}
                              >
                                {msg.message}
                              </div>

                              {isBuyer && (
                                <div className="flex items-center gap-1 text-[9px] text-indigo-500 dark:text-indigo-400 pr-1">
                                  <CheckCheck size={11} />
                                  <span>Logged & Verified</span>
                                </div>
                              )}
                            </div>
                          );
                        })}
                        <div ref={chatBottomRef} />
                      </>
                    )}
                  </div>

                  {/* Buyer Composer */}
                  <div className="p-3 border-t border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 flex items-end gap-2 shrink-0">
                    <div className="flex-1 relative">
                      <textarea
                        rows={2}
                        value={chatInputText}
                        onChange={(e) => setChatInputText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            handleSendChatMessage();
                          }
                        }}
                        disabled={isSendingChatMessage}
                        placeholder={`Type clarification response to ${activeChannel.vendorName}... (Enter to send, Shift+Enter for new line)`}
                        className="w-full p-2.5 rounded-xl border border-slate-200 dark:border-gray-700 text-xs bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white resize-none focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => handleSendChatMessage()}
                      disabled={isSendingChatMessage || !chatInputText.trim()}
                      className="btn btn-primary btn-md px-4 font-bold inline-flex items-center gap-1.5 shrink-0 self-stretch disabled:opacity-50"
                    >
                      <Send size={14} />
                      <span>{isSendingChatMessage ? 'Sending...' : 'Send'}</span>
                    </button>
                  </div>
                </>
              ) : (
                <div className="flex-1 flex items-center justify-center p-6 text-center text-slate-400">
                  Select a vendor from the left to view the clarification thread.
                </div>
              )}
            </div>
          </div>
        )}
      </Panel>
      </div>
      )}

      {/* ═══ INFORMATION BROADCAST SECTION (Below Vendor Inquiry & Clarification) ═══ */}
      <Panel
        title="Information Broadcast & Bulletins"
        count={(activeRfq.broadcasts || []).length}
        subtitle="Official updates, addenda, and technical notices broadcast to all participating suppliers"
        toolbar={
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px] font-bold bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
              <Megaphone size={12} className="text-indigo-600 dark:text-indigo-400" />
              Broadcast Channel
            </span>
            {!isVendor && (
              <button
                type="button"
                onClick={() => setIsBroadcastComposerExpanded((prev) => !prev)}
                className="btn btn-primary btn-xs font-bold inline-flex items-center gap-1"
                title="Publish an announcement to all invited vendors"
              >
                <Plus size={11} />
                <span>{isBroadcastComposerExpanded ? 'Close Publisher' : 'Publish Broadcast'}</span>
              </button>
            )}
          </div>
        }
      >
        <div className="p-4 sm:p-5 space-y-4 bg-white dark:bg-gray-900 border-t border-slate-200 dark:border-gray-800">
          {/* ─── BUYER / CM COMPOSER ─── */}
          {!isVendor && (
            <div className={`p-4 rounded-xl border transition-all duration-200 ${
              isBroadcastComposerExpanded
                ? 'bg-gradient-to-br from-indigo-50/50 via-purple-50/30 to-indigo-50/20 dark:from-indigo-950/30 dark:via-purple-950/20 dark:to-indigo-950/10 border-indigo-200 dark:border-indigo-800 shadow-sm'
                : 'bg-slate-50/60 dark:bg-gray-950/40 border-slate-200 dark:border-gray-800'
            }`}>
              <div className="flex items-center justify-between gap-2 mb-3">
                <div className="flex items-center gap-2">
                  <div className="w-7 h-7 rounded-lg bg-indigo-600 text-white flex items-center justify-center font-bold shadow-xs">
                    <Megaphone size={14} />
                  </div>
                  <div>
                    <h3 className="text-xs font-bold text-slate-900 dark:text-white">
                      Publish Broadcast Announcement
                    </h3>
                    <p className="text-[10px] text-slate-500 dark:text-gray-400">
                      Instantly shared with all participating suppliers. Vendors cannot reply publicly.
                    </p>
                  </div>
                </div>
                {!isBroadcastComposerExpanded && (
                  <button
                    type="button"
                    onClick={() => setIsBroadcastComposerExpanded(true)}
                    className="btn btn-secondary btn-xs font-bold inline-flex items-center gap-1"
                  >
                    <Plus size={12} /> New Broadcast
                  </button>
                )}
              </div>

              {isBroadcastComposerExpanded && (
                <div className="space-y-3 pt-2">
                  <div>
                    <label className="block text-[11px] font-bold text-slate-700 dark:text-gray-300 mb-1">
                      Announcement Title / Subject (Optional)
                    </label>
                    <input
                      type="text"
                      value={broadcastTitle}
                      onChange={(e) => setBroadcastTitle(e.target.value)}
                      placeholder="e.g. Addendum #1: Revised Technical Specification or Milestone Update"
                      className="w-full p-2.5 rounded-xl border border-slate-200 dark:border-gray-700 text-xs bg-white dark:bg-gray-900 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500 shadow-xs"
                      disabled={isPublishingBroadcast}
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-bold text-slate-700 dark:text-gray-300 mb-1">
                      Broadcast Message Content *
                    </label>
                    <textarea
                      rows={3}
                      value={broadcastMessage}
                      onChange={(e) => setBroadcastMessage(e.target.value)}
                      placeholder="Type the announcement details, clarifications, or revisions to broadcast to all suppliers..."
                      className="w-full p-2.5 rounded-xl border border-slate-200 dark:border-gray-700 text-xs bg-white dark:bg-gray-900 text-slate-900 dark:text-white resize-none focus:outline-none focus:ring-2 focus:ring-indigo-500 shadow-xs"
                      disabled={isPublishingBroadcast}
                    />
                  </div>

                  {/* Attached Documents List */}
                  {broadcastAttachments.length > 0 && (
                    <div className="space-y-1.5">
                      <span className="text-[10px] font-bold text-slate-600 dark:text-gray-300 uppercase tracking-wider block">
                        Attached Supporting Documents ({broadcastAttachments.length})
                      </span>
                      <div className="flex flex-wrap gap-2">
                        {broadcastAttachments.map((att, attIdx) => (
                          <div
                            key={att.id || attIdx}
                            className="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-gray-800 border border-slate-200 dark:border-gray-700 shadow-xs"
                          >
                            <Paperclip size={12} className="text-indigo-600 dark:text-indigo-400 shrink-0" />
                            <span className="font-medium text-slate-800 dark:text-gray-200 truncate max-w-[200px]" title={att.fileName}>
                              {att.fileName}
                            </span>
                            <span className="text-[10px] text-slate-400">
                              ({formatFileSize(att.size)})
                            </span>
                            <button
                              type="button"
                              onClick={() => handleRemoveBroadcastAttachment(attIdx)}
                              className="text-slate-400 hover:text-rose-500 p-0.5 rounded transition-colors"
                              title="Remove attachment"
                            >
                              <X size={12} />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Actions Row */}
                  <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-200/80 dark:border-gray-800 flex-wrap">
                    <div className="flex items-center gap-2">
                      <input
                        type="file"
                        ref={broadcastFileInputRef}
                        onChange={handleBroadcastFileUpload}
                        className="hidden"
                        multiple
                      />
                      <button
                        type="button"
                        onClick={() => broadcastFileInputRef.current?.click()}
                        disabled={isUploadingBroadcastAttachment || isPublishingBroadcast}
                        className="btn btn-secondary btn-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        {isUploadingBroadcastAttachment ? (
                          <Loader2 size={12} className="animate-spin text-indigo-600" />
                        ) : (
                          <Paperclip size={12} />
                        )}
                        <span>{isUploadingBroadcastAttachment ? 'Uploading...' : 'Attach Document'}</span>
                      </button>
                      <span className="text-[10px] text-slate-400 hidden sm:inline">
                        Supports PDF, Excel, Word, Images up to 25MB
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setIsBroadcastComposerExpanded(false);
                          setBroadcastTitle('');
                          setBroadcastMessage('');
                          setBroadcastAttachments([]);
                        }}
                        disabled={isPublishingBroadcast}
                        className="btn btn-secondary btn-xs font-bold"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={handlePublishBroadcast}
                        disabled={isPublishingBroadcast || !broadcastMessage.trim()}
                        className="btn btn-primary btn-xs px-4 font-bold inline-flex items-center gap-1.5 disabled:opacity-50"
                      >
                        {isPublishingBroadcast ? (
                          <Loader2 size={12} className="animate-spin" />
                        ) : (
                          <Send size={12} />
                        )}
                        <span>{isPublishingBroadcast ? 'Publishing...' : 'Publish Broadcast'}</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ─── BROADCAST TIMELINE / ANNOUNCEMENT STREAM ─── */}
          {(!activeRfq.broadcasts || activeRfq.broadcasts.length === 0) ? (
            <div className="p-8 text-center bg-slate-50/60 dark:bg-gray-950/30 rounded-xl border border-dashed border-slate-200 dark:border-gray-800 space-y-2">
              <Megaphone size={28} className="mx-auto text-slate-400 opacity-50" />
              <p className="text-xs font-bold text-slate-700 dark:text-gray-300">No Information Broadcasts Published</p>
              <p className="text-[11px] text-slate-500 dark:text-gray-400 max-w-md mx-auto">
                {isVendor
                  ? 'The buyer has not posted any official addenda or broadcasts for this RFQ yet. All core specifications are listed above.'
                  : 'Share addenda, technical drawings, or delivery updates with all invited vendors at once using the publisher above.'}
              </p>
            </div>
          ) : (
            <div className="space-y-3.5">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-gray-400 px-1">
                <span className="font-bold text-[11px] uppercase tracking-wider text-slate-600 dark:text-gray-300">
                  Published Bulletins & Addenda ({(activeRfq.broadcasts || []).length})
                </span>
                <span className="text-[10px] text-slate-400">
                  Sorted newest first • Shared with all participating suppliers
                </span>
              </div>

              {/* Reverse-chronological timeline */}
              {[...(activeRfq.broadcasts || [])]
                .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime())
                .map((bcast, bIdx) => (
                  <div
                    key={bcast.id || bIdx}
                    className="p-4 sm:p-5 rounded-xl border border-l-4 border-l-indigo-500 border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-950/40 shadow-xs space-y-3 transition-all hover:shadow-sm"
                  >
                    {/* Header */}
                    <div className="flex items-start justify-between gap-3 flex-wrap sm:flex-nowrap">
                      <div className="space-y-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[9px] font-extrabold bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                            <Megaphone size={10} />
                            OFFICIAL BROADCAST
                          </span>
                          <span className="text-[10px] font-bold text-slate-700 dark:text-gray-300">
                            {bcast.authorRole === 'category_manager'
                              ? `Category Manager: ${bcast.authorName || 'Procurement Team'}`
                              : `Buyer: ${bcast.authorName || 'Procurement Team'}`}
                          </span>
                        </div>
                        {bcast.title && (
                          <h4 className="text-sm font-extrabold text-slate-900 dark:text-white leading-snug">
                            {bcast.title}
                          </h4>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 text-[10px] text-slate-400 shrink-0">
                        <Clock size={11} />
                        <span className="mono font-medium">
                          {bcast.createdAt ? formatIndianDateTime(bcast.createdAt) : 'Recently'}
                        </span>
                      </div>
                    </div>

                    {/* Message Body */}
                    <p className="text-xs text-slate-800 dark:text-gray-200 leading-relaxed whitespace-pre-wrap break-words">
                      {bcast.message}
                    </p>

                    {/* Supporting Documents / Attachments */}
                    {Array.isArray(bcast.attachments) && bcast.attachments.length > 0 && (
                      <div className="pt-2 border-t border-slate-100 dark:border-gray-800/80 space-y-2">
                        <span className="text-[10px] font-bold text-slate-500 dark:text-gray-400 uppercase tracking-wider block">
                          Attached Supporting Documents ({bcast.attachments.length})
                        </span>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {bcast.attachments.map((att, aIdx) => (
                            <div
                              key={att.id || aIdx}
                              className="p-2.5 rounded-lg bg-slate-50 dark:bg-gray-900 border border-slate-200 dark:border-gray-800 flex items-center justify-between gap-2 shadow-2xs"
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <div className="w-7 h-7 rounded-md bg-indigo-50 dark:bg-indigo-950 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
                                  <FileText size={14} />
                                </div>
                                <div className="min-w-0">
                                  <p className="text-xs font-bold text-slate-900 dark:text-white truncate" title={att.fileName}>
                                    {att.fileName}
                                  </p>
                                  <p className="text-[10px] text-slate-400">
                                    {formatFileSize(att.size)}
                                  </p>
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={() => handleDownloadBroadcastAttachment(att)}
                                className="btn btn-secondary btn-xs font-bold inline-flex items-center gap-1 shrink-0 hover:text-indigo-600 dark:hover:text-indigo-400"
                                title={`Download ${att.fileName}`}
                              >
                                <Download size={11} />
                                <span>Download</span>
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Footer / Private Clarification Action (Strictly for Vendor) */}
                    <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-gray-800/80 text-[10px] text-slate-500 dark:text-gray-400 flex-wrap">
                      <span className="inline-flex items-center gap-1 font-medium text-slate-500">
                        <ShieldCheck size={11} className="text-emerald-600" />
                        Verified RFQ Communication Log
                      </span>

                      {isVendor ? (
                        <button
                          type="button"
                          onClick={() => handleInitiatePrivateReply(bcast)}
                          className="btn btn-secondary btn-xs font-bold inline-flex items-center gap-1.5 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 border-indigo-200 dark:border-indigo-800"
                          title="Respond to this broadcast via your private 1-on-1 clarification thread with the buyer"
                        >
                          <MessageSquare size={11} />
                          <span>Reply Privately in Clarifications</span>
                        </button>
                      ) : (
                        <span className="text-[10px] text-slate-400 italic">
                          Vendor responses route privately to the Clarifications Desk
                        </span>
                      )}
                    </div>
                  </div>
                ))}
            </div>
          )}
        </div>
      </Panel>

      {/* Vendor Call to Action (when viewing as vendor and has NOT yet submitted quote) */}
      {isVendor && quotes.length === 0 && (
        <div className="p-4 sm:p-5 rounded-xl bg-gradient-to-r from-emerald-50 via-teal-50 to-emerald-50 dark:from-emerald-950/30 dark:via-teal-950/20 dark:to-emerald-950/30 border border-emerald-200 dark:border-emerald-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-100 dark:bg-emerald-900/50 text-emerald-700 dark:text-emerald-300 flex items-center justify-center shrink-0">
              <Send size={18} />
            </div>
            <div>
              <h3 className="font-bold text-sm text-slate-900 dark:text-white">
                Submit Your Quotation for this RFQ
              </h3>
              <p className="text-xs text-slate-600 dark:text-gray-300 mt-0.5">
                Review the line items and technical specifications, then submit your competitive quotation for this requirement.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            {requiresDownload && !isClosedOrExpired && (
              <button
                type="button"
                onClick={handleDownloadRfq}
                disabled={isDownloading || isClosedOrExpired}
                className="btn btn-sm font-bold bg-blue-600 hover:bg-blue-700 text-white rounded-xl px-3.5 py-2 shadow-xs cursor-pointer border-none flex items-center gap-1.5"
                title="Download RFQ specification file to unlock bidding"
                aria-label="Download RFQ to Bid"
              >
                {isDownloading ? (
                  <Loader2 size={14} className="animate-spin text-current" />
                ) : (
                  <Download size={14} />
                )}
                <span>{isDownloading ? 'Downloading...' : 'Download RFQ'}</span>
              </button>
            )}
            <button
              type="button"
              disabled={isSubmitDisabled}
              onClick={() => {
                if (isSubmitDisabled) return;
                if (router) {
                  router.push(`/vendor/quotation-form?rfq=${encodeURIComponent(activeRfq.rfqNumber)}`);
                } else {
                  window.location.href = `/vendor/quotation-form?rfq=${encodeURIComponent(activeRfq.rfqNumber)}`;
                }
              }}
              className="btn btn-sm font-bold bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 dark:disabled:bg-gray-800 disabled:text-slate-500 text-white rounded-xl px-4 py-2 shadow-xs shrink-0 cursor-pointer disabled:cursor-not-allowed border-none flex items-center gap-1.5"
              title={
                activeRfq.status === 'Closed' || activeRfq.status === 'Expired'
                  ? 'Bidding is closed for this RFQ'
                  : requiresDownload
                  ? 'Download RFQ first to enable bidding'
                  : 'Submit quotation for this RFQ'
              }
              aria-label="Submit Quote"
            >
              <Send size={14} />
              <span>Submit Quote</span>
            </button>
          </div>
        </div>
      )}

      {/* Vendor's Own Submitted Quotation View (when viewing as vendor and has submitted quote) */}
      {isVendor && quotes.length > 0 && (() => {
        const myQuote = quotes[0];
        return (
          <Panel
            title="Your Submitted Quotation"
            toolbar={
              <div className="flex items-center gap-2 flex-wrap">
                {(() => {
                  const vendorQComp = computeQuoteCompleteness(myQuote, activeRfq);
                  return (
                    <>
                      {vendorQComp.isPartialQuote ? (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-300 dark:border-amber-700">
                          Partial Quote ({vendorQComp.quotedLineItemCount}/{vendorQComp.totalLineItemCount} quoted) — Did not submit all line items
                        </span>
                      ) : (
                        <span className="badge badge-emerald">Quote Submitted</span>
                      )}
                      {activeRfq.status !== 'Closed' && activeRfq.status !== 'Expired' && (
                        <button
                          type="button"
                          onClick={() => {
                            if (router) {
                              router.push(`/vendor/quotation-form?rfq=${encodeURIComponent(activeRfq.rfqNumber)}`);
                            } else {
                              window.location.href = `/vendor/quotation-form?rfq=${encodeURIComponent(activeRfq.rfqNumber)}`;
                            }
                          }}
                          className={`btn btn-xs ${vendorQComp.isPartialQuote ? 'bg-amber-600 hover:bg-amber-700' : 'bg-indigo-600 hover:bg-indigo-700'} text-white font-bold inline-flex items-center gap-1 rounded-lg px-2.5 py-1 cursor-pointer border-none`}
                          title={vendorQComp.isPartialQuote ? 'Edit and resubmit all line items to qualify for overall L1/L2/L3 ranking' : 'Update or resubmit quotation'}
                        >
                          <Send size={11} />
                          <span>{vendorQComp.isPartialQuote ? 'Edit & Resubmit All Line Items' : 'Edit & Resubmit Quotation'}</span>
                        </button>
                      )}
                    </>
                  );
                })()}
              </div>
            }
          >
            <div className="p-4 sm:p-5 space-y-4">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-gray-800/60 border border-slate-200 dark:border-gray-700">
                  <span className="text-[10px] text-slate-400 block uppercase font-bold">Unit Price</span>
                  <span className="font-mono font-bold text-slate-900 dark:text-white text-sm mt-0.5 block">
                    {formatCurrency(myQuote.unitPrice, activeRfq.currency)}
                  </span>
                </div>
                <div className="p-3 rounded-xl bg-emerald-50/50 dark:bg-emerald-950/20 border border-emerald-200 dark:border-emerald-800/40">
                  <span className="text-[10px] text-emerald-600 dark:text-emerald-400 block uppercase font-bold">Total Quote Price</span>
                  <span className="font-mono font-black text-emerald-700 dark:text-emerald-300 text-base mt-0.5 block">
                    {formatCurrency(myQuote.totalPrice, activeRfq.currency)}
                  </span>
                </div>
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-gray-800/60 border border-slate-200 dark:border-gray-700">
                  <span className="text-[10px] text-slate-400 block uppercase font-bold">Lead Time</span>
                  <span className="font-semibold text-slate-800 dark:text-gray-200 text-sm mt-0.5 block">
                    {myQuote.leadTimeDays != null ? `${myQuote.leadTimeDays} Days` : 'Standard'}
                  </span>
                </div>
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-gray-800/60 border border-slate-200 dark:border-gray-700">
                  <span className="text-[10px] text-slate-400 block uppercase font-bold">Warranty</span>
                  <span className="font-semibold text-slate-800 dark:text-gray-200 text-sm mt-0.5 block">
                    {typeof myQuote.warrantyYears === 'number' && myQuote.warrantyYears > 0
                      ? `${myQuote.warrantyYears} ${myQuote.warrantyYears === 1 ? 'Year' : 'Years'}`
                      : myQuote.warrantyYears === 0
                        ? 'None'
                        : 'Not Specified'}
                  </span>
                </div>
              </div>

              {(myQuote.paymentTerms || myQuote.remarks) && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  {myQuote.paymentTerms && (
                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-gray-800/60 border border-slate-200 dark:border-gray-700">
                      <span className="text-[10px] text-slate-400 block uppercase font-bold mb-1">Commercial & Payment Terms</span>
                      <p className="text-slate-700 dark:text-gray-300 font-medium">{myQuote.paymentTerms}</p>
                    </div>
                  )}
                  {myQuote.remarks && (
                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-gray-800/60 border border-slate-200 dark:border-gray-700">
                      <span className="text-[10px] text-slate-400 block uppercase font-bold mb-1">Submission Remarks</span>
                      <p className="text-slate-700 dark:text-gray-300">{myQuote.remarks}</p>
                    </div>
                  )}
                </div>
              )}

              {Array.isArray(myQuote.lineItemQuotes) && myQuote.lineItemQuotes.length > 0 && (
                <div className="space-y-2">
                  <span className="text-[11px] font-bold text-slate-700 dark:text-gray-300 uppercase tracking-wider block">
                    Line Item Price Breakdown
                  </span>
                  <div className="overflow-x-auto border border-slate-200 dark:border-gray-800 rounded-xl">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-50 dark:bg-gray-950 text-[10px] uppercase text-slate-500 font-bold">
                        <tr>
                          <th className="px-3 py-2">Item Name</th>
                          <th className="px-3 py-2 text-right">{`Unit Price (${getCurrencyHeaderTag(activeRfq.currency, activeRfq.currencyName)})`}</th>
                          <th className="px-3 py-2 text-right">{`Total Amount (${getCurrencyHeaderTag(activeRfq.currency, activeRfq.currencyName)})`}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                        {myQuote.lineItemQuotes.map((li: any, lIdx: number) => (
                          <tr key={li.lineItemId || lIdx}>
                            <td className="px-3 py-2 font-medium text-slate-800 dark:text-gray-200">{li.itemName || `Item ${lIdx + 1}`}</td>
                            <td className="px-3 py-2 text-right font-mono text-slate-900 dark:text-white">{formatCurrency(li.unitPrice, activeRfq.currency)}</td>
                            <td className="px-3 py-2 text-right font-mono font-bold text-slate-900 dark:text-white">{formatCurrency(li.totalPrice || li.unitPrice, activeRfq.currency)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {Array.isArray(myQuote.attachments) && myQuote.attachments.length > 0 && (
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-gray-800/60 border border-slate-200 dark:border-gray-700">
                  <span className="text-[10px] text-slate-400 block uppercase font-bold mb-1.5">
                    {DETAILS.quoteAttachmentSubmittedHeading}
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {myQuote.attachments.map((att: RFQQuoteAttachment, attIdx: number) => (
                      <QuoteAttachmentLink
                        key={att.id || attIdx}
                        rfqId={activeRfq?.id || activeRfq?.rfqNumber || ''}
                        attachment={att}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>
          </Panel>
        );
      })()}

      {/* Buyer Reply Modal */}
      {replyModalInquiry && (
        <div
          onClick={createBackdropClickHandler(setReplyModalInquiry, null)}
          className="modal-overlay !z-[1200] fixed inset-0 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4 animate-fade-in"
        >
          <div className="w-full max-w-lg p-6 bg-white dark:bg-gray-900 text-slate-900 dark:text-white rounded-2xl shadow-2xl border border-slate-200 dark:border-gray-800 space-y-4 animate-scale-up">
            <div className="flex items-start justify-between pb-3 border-b border-slate-100 dark:border-gray-800">
              <div className="flex items-center gap-2">
                <div className="p-2 rounded-xl bg-indigo-50 dark:bg-indigo-950/70 text-indigo-600 dark:text-indigo-400">
                  <Reply size={18} />
                </div>
                <div>
                  <h3 className="font-extrabold text-sm text-slate-900 dark:text-white">Answer Vendor Clarification</h3>
                  <div className="text-[10px] text-slate-400 flex items-center gap-1.5 flex-wrap">
                    <span>
                      Replying to <span className="font-bold text-slate-700 dark:text-gray-300">{replyModalInquiry.vendorName}</span>
                    </span>
                    {checkIsProcucevVendor(replyModalInquiry.vendorId, replyModalInquiry.vendorName, replyModalInquiry.vendorEmail, replyModalInquiry) && (
                      <span className="px-1.5 py-0.2 rounded-full text-[8px] font-bold bg-emerald-50 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/60 inline-flex items-center gap-0.5 shadow-xs">
                        <ShieldCheck size={9} className="text-emerald-600 dark:text-emerald-400" />
                        Procucev Vendor
                      </span>
                    )}
                    <span>on <span className="font-mono">{activeRfq.rfqNumber}</span></span>
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setReplyModalInquiry(null)}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-white"
              >
                <X size={16} />
              </button>
            </div>

            <div className="p-3 bg-slate-50 dark:bg-gray-800/60 rounded-xl border border-slate-200/70 dark:border-gray-700/60 text-xs">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                Vendor Question:
              </span>
              <p className="text-slate-800 dark:text-gray-200 italic">&ldquo;{replyModalInquiry.message}&rdquo;</p>
            </div>

            <div>
              <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                Your Official Clarification / Answer *
              </label>
              <textarea
                rows={4}
                value={replyMessage}
                onChange={(e) => setReplyMessage(e.target.value)}
                placeholder="Provide specific technical, delivery, or commercial clarification..."
                className="w-full p-3 rounded-xl border border-slate-200 dark:border-gray-700 text-xs bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white resize-none focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-gray-800">
              <button
                type="button"
                onClick={() => setReplyModalInquiry(null)}
                disabled={isSubmittingReply}
                className="btn btn-ghost btn-sm"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSendReply}
                disabled={isSubmittingReply || !replyMessage.trim()}
                className="btn btn-primary btn-sm px-4 font-bold inline-flex items-center gap-1.5 disabled:opacity-50"
              >
                <Send size={12} />
                <span>{isSubmittingReply ? 'Sending Response...' : 'Send Clarification'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Category Manager Platform Vendor Assignment Modal */}
      {isCategoryManager && inviteModalOpen && (
        <InviteVendorsModal
          isOpen={inviteModalOpen}
          rfq={activeRfq}
          onClose={() => setInviteModalOpen(false)}
          onInvited={(updatedRfq, count) => {
            setLocalRfq(updatedRfq);
            if (onUpdate) onUpdate(updatedRfq);
            syncRFQRecord?.(updatedRfq);
            if (typeof refreshRFQs === 'function') void refreshRFQs();
            setInviteModalOpen(false);
            showToast('Suppliers Assigned', `${count} supplier(s) have been assigned to RFQ ${updatedRfq.rfqNumber}.`, 'success');
          }}
        />
      )}


      {/* Close RFQ Confirmation Modal */}
      {closeModalOpen && activeRfq && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="close-rfq-modal-title"
          onClick={createBackdropClickHandler(setCloseModalOpen, false, isClosing)}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-in fade-in duration-200"
        >
          <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-2xl shadow-2xl max-w-md w-full overflow-hidden p-6 space-y-5">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-center gap-3">
                <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-rose-800">
                  <Lock size={20} />
                </div>
                <div>
                  <h3 id="close-rfq-modal-title" className="text-base font-bold text-slate-900 dark:text-white">
                    {DETAILS.closeModalTitle}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-gray-400 mt-0.5">
                    {formatString(DETAILS.closeModalSubtitle, { rfqNumber: activeRfq.rfqNumber })}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setCloseModalOpen(false)}
                disabled={isClosing}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-gray-200 hover:bg-slate-100 dark:hover:bg-gray-800"
                aria-label={UI_STRINGS.actions.cancel}
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-gray-800/60 border border-slate-200/80 dark:border-gray-700/60 space-y-2 text-xs">
              <div className="flex justify-between items-center gap-3">
                <span className="text-slate-500 dark:text-gray-400 font-medium">{DETAILS.closeModalRfqNumberLabel}</span>
                <span className="mono font-semibold text-slate-800 dark:text-gray-200">{activeRfq.rfqNumber}</span>
              </div>
              <div className="flex justify-between items-center gap-3 pt-2 border-t border-slate-200 dark:border-gray-700">
                <span className="text-slate-500 dark:text-gray-400 font-medium">{DETAILS.closeModalRequirementLabel}</span>
                <span className="font-semibold text-slate-800 dark:text-gray-200 truncate text-right">{activeRfq.title}</span>
              </div>
            </div>

            <div className="flex items-start gap-2.5 p-3 rounded-xl bg-rose-50/90 dark:bg-rose-950/30 border border-rose-200/80 dark:border-rose-800/60 text-xs text-rose-800 dark:text-rose-300 leading-relaxed">
              <AlertCircle size={16} className="shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
              <div className="space-y-0.5">
                <p className="font-bold">{DETAILS.closeModalWarningTitle}</p>
                <p>{DETAILS.closeModalWarningBody}</p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setCloseModalOpen(false)}
                disabled={isClosing}
                className="btn btn-ghost btn-sm text-xs font-semibold"
              >
                {UI_STRINGS.actions.cancel}
              </button>
              <button
                type="button"
                onClick={handleCloseRFQ}
                disabled={isClosing}
                className="btn btn-sm text-xs font-bold bg-rose-600 hover:bg-rose-700 text-white shadow-xs inline-flex items-center gap-1.5 disabled:opacity-50"
              >
                <Lock size={12} />
                <span>{isClosing ? DETAILS.closeModalConfirmingAction : DETAILS.closeModalConfirmAction}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Extend RFQ Modal */}
      {extendModalOpen && activeRfq && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="extend-rfq-modal-title"
          onClick={createBackdropClickHandler(setExtendModalOpen, false, isExtending)}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-in fade-in duration-200"
        >
          <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-2xl shadow-2xl max-w-md w-full overflow-hidden p-6 space-y-5">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-center gap-3">
                <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400 border border-amber-200 dark:border-amber-800">
                  <Clock size={20} />
                </div>
                <div>
                  <h3 id="extend-rfq-modal-title" className="text-base font-bold text-slate-900 dark:text-white">
                    {DETAILS.extendModalTitle}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-gray-400 mt-0.5">
                    {formatString(DETAILS.extendModalSubtitle, { rfqNumber: activeRfq.rfqNumber })}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setExtendModalOpen(false)}
                disabled={isExtending}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-gray-200 hover:bg-slate-100 dark:hover:bg-gray-800"
                aria-label={UI_STRINGS.actions.cancel}
              >
                <X size={18} />
              </button>
            </div>

            {/* Current & Revised Deadline Summary */}
            <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-gray-800/60 border border-slate-200/80 dark:border-gray-700/60 space-y-2 text-xs">
              <div className="flex justify-between items-center">
                <span className="text-slate-500 dark:text-gray-400 font-medium">{DETAILS.currentDeadlineLabel}</span>
                <span className="mono font-semibold text-slate-700 dark:text-gray-300">
                  {formatIndianDateTime(resolveRfqClosingDeadline(activeRfq) ?? undefined)}
                </span>
              </div>
              <div className="flex justify-between items-center pt-2 border-t border-slate-200 dark:border-gray-700">
                <span className="text-amber-600 dark:text-amber-400 font-semibold">{DETAILS.revisedDeadlineLabel}</span>
                <span className="mono font-bold text-amber-600 dark:text-amber-400">
                  {extensionDays === null
                    ? formatString(DETAILS.revisedDeadlineUnavailable, { min: EXTENSION_MIN_DAYS, max: EXTENSION_MAX_DAYS })
                    : formatIndianDateTime(calculateExtendedDeadline(resolveRfqClosingDeadline(activeRfq), extensionDays))}
                </span>
              </div>
            </div>

            {/* Duration: whole days, chosen by the buyer. The calendar above and the hint below update as it changes. */}
            <div className="space-y-2">
              <label htmlFor="extend-rfq-days" className="block text-xs font-semibold text-slate-700 dark:text-gray-300">
                {DETAILS.extensionDaysLabel}
              </label>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setExtensionDaysInput(String(stepExtensionDays(extensionDaysInput, -1)))}
                  disabled={isExtending || extensionDays === EXTENSION_MIN_DAYS}
                  aria-label={DETAILS.extensionDaysDecreaseAria}
                  className="p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-700 dark:text-gray-300 hover:border-slate-300 disabled:opacity-40"
                >
                  <Minus size={14} />
                </button>
                <input
                  id="extend-rfq-days"
                  type="number"
                  inputMode="numeric"
                  min={EXTENSION_MIN_DAYS}
                  max={EXTENSION_MAX_DAYS}
                  step={1}
                  value={extensionDaysInput}
                  onChange={(event) => setExtensionDaysInput(event.target.value)}
                  disabled={isExtending}
                  aria-invalid={extensionDays === null}
                  aria-describedby="extend-rfq-days-help"
                  className={`w-24 text-center font-bold text-sm rounded-lg border px-2 py-2 bg-white dark:bg-gray-800 ${
                    extensionDays === null
                      ? 'border-rose-400 text-rose-700 dark:text-rose-300'
                      : 'border-amber-500 text-amber-900 dark:text-amber-200 ring-2 ring-amber-500/30'
                  }`}
                />
                <button
                  type="button"
                  onClick={() => setExtensionDaysInput(String(stepExtensionDays(extensionDaysInput, 1)))}
                  disabled={isExtending || extensionDays === EXTENSION_MAX_DAYS}
                  aria-label={DETAILS.extensionDaysIncreaseAria}
                  className="p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-700 dark:text-gray-300 hover:border-slate-300 disabled:opacity-40"
                >
                  <Plus size={14} />
                </button>
              </div>
              <p
                id="extend-rfq-days-help"
                className={`text-[11px] ${
                  extensionDays === null ? 'text-rose-600 dark:text-rose-400 font-semibold' : 'text-slate-500 dark:text-gray-400'
                }`}
              >
                {extensionDays === null
                  ? formatString(DETAILS.extensionDaysInvalid, { min: EXTENSION_MIN_DAYS, max: EXTENSION_MAX_DAYS })
                  : formatString(DETAILS.extensionHoursPreview, { hours: extensionDays * EXTENSION_HOURS_PER_DAY })}
              </p>
            </div>

            {/* One-time Warning Alert */}
            <div className="flex items-start gap-2.5 p-3 rounded-xl bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-800/60 text-[11px] text-amber-800 dark:text-amber-300 leading-relaxed">
              <AlertCircle size={14} className="shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
              <span>{DETAILS.oneTimeNotice}</span>
            </div>

            {/* Actions */}
            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setExtendModalOpen(false)}
                disabled={isExtending}
                className="btn btn-ghost btn-sm text-xs font-semibold"
              >
                {UI_STRINGS.actions.cancel}
              </button>
              <button
                type="button"
                onClick={handleExtendRFQ}
                disabled={isExtending || extensionDays === null}
                className="btn btn-sm text-xs font-bold bg-amber-600 hover:bg-amber-700 text-white shadow-xs inline-flex items-center gap-1.5 disabled:opacity-50"
              >
                <Clock size={12} />
                <span>
                  {isExtending
                    ? DETAILS.extendingAction
                    : extensionDays === null
                      ? DETAILS.confirmExtensionDisabledAction
                      : formatString(DETAILS.confirmExtensionAction, { duration: formatExtensionDayCount(extensionDays) })}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {attachmentPreview && (
        <AttachmentPreviewModal
          key={attachmentPreview.file.id}
          preview={attachmentPreview}
          onClose={handleCloseAttachmentPreview}
          onRetry={handleViewAttachment}
          onDownload={handleDownloadAttachment}
        />
      )}
    </div>
  );
}
