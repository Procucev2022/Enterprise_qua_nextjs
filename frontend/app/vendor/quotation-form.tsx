'use client';

import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { useApp } from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { isRfqAwardedToVendor, isVendorQuoteMatch, resolveVendorBuyerVisibility } from '@/lib/vendorBuyerVisibility';
import {
  createBackdropClickHandler,
  formatCurrency,
  formatCurrencyNumber,
  formatCurrencyValue,
  formatFileSize,
  getCurrencyHeaderTag,
  getCurrencySymbol,
  isMode2ProcucevAssignment,
  isPresetCurrencyCode,
  normalizeCurrencyCode,
  normalizeSourcingMode,
  registerOutsideClickClose,
  RFQ_MODES,
} from '@/lib/constants';
import { submitRFQInquiry } from '@/lib/rfqClient';
import { downloadVendorQuotationExcel } from '@/lib/bidComparisonExport';
import {
  UNQUOTED_DISPLAY_TOKEN,
  computeQuoteCompleteness,
  computeQuotedLineMath,
  isLineItemQuoted,
  isNaToken,
  normalizeItemName,
  parseOptionalNonNegativeToken,
  parseOptionalPercentToken,
  parseUnitPriceToken,
  round2 as pqRound2,
} from '@/lib/partialQuoteHelper';
import { fetchSubscriptionPricing, type SubscriptionPricingResponse } from '@/lib/subscriptionPaymentClient';
import { SubscriptionPaymentModal } from '@/app/components/Modals';
import Pagination from '@/app/components/Pagination';
import QuoteAttachmentLink from '@/app/components/QuoteAttachmentLink';
import DualExcelDownloadMenu from '@/app/components/DualExcelDownloadMenu';
import FloatingCellPopover from '@/app/components/FloatingCellPopover';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import type { LineItemBid, LineItemQuote, QuoteComparison, RFQItem, RFQQuoteAttachment, VendorOpportunity } from '@/lib/types';
import {
  getPaidVendorPlanPrice,
  getPaidVendorPlanRfqQuota,
  paidPlanQuotaCopy,
  pricePlaceholderLabel,
  type PaidVendorPlanId,
} from './vendorPlanPricing';
import * as XLSX from 'xlsx';
import {
  ArrowLeft,
  Mail,
  Building,
  FileText,
  Info,
  ShieldCheck,
  Lock,
  X,
  IndianRupee,
  Send,
  Download,
  Upload,
  AlertCircle,
  MessageSquare,
  HelpCircle,
  Search,
  Paperclip,
  Edit3,
  Calendar,
  Eye,
  Users,
  Globe,
  CheckCircle2,
  RefreshCw,
  Tag,
  Filter,
  MapPin,
  Maximize2,
  Minimize2,
} from 'lucide-react';

/**
 * Sort key for a clarification thread message. A message with no timestamp sorts after every dated
 * message, because it was recorded without a time and is shown as the most recent.
 */
function messageSortTime(timestamp: string | null | undefined): number {
  return timestamp ? new Date(timestamp).getTime() : Number.MAX_SAFE_INTEGER;
}

function extractPin(pinVal?: any, addrVal?: any): string {
  const digits = String(pinVal || '').replace(/\D/g, '');
  if (digits.length === 6) return digits;
  const match = String(addrVal || '').match(/\b\d{6}\b/);
  return match ? match[0] : '';
}

interface RawLineEntity {
  id?: string;
  itemName?: string;
  description?: string;
  quantity?: number;
  unit?: string | null;
  technicalSpecs?: string;
  specifications?: string;
  specification?: string;
  specs?: string;
  make?: string;
  brand?: string;
}

/** Extracts read-only specification & make metadata matching /buyer/rfq-details without duplication. */
function resolveSpecsAndMake(
  li: { id?: string; description?: string; technicalSpecs?: string; make?: string },
  rfqRecord?: RFQItem | null
): { specText: string; makeText: string; previewText: string; secondaryLabel: string } {
  const entities: RawLineEntity[] = Array.isArray(rfqRecord?.extractedEntities)
    ? (rfqRecord.extractedEntities as RawLineEntity[])
    : Array.isArray(rfqRecord?.lineItems)
    ? (rfqRecord.lineItems as RawLineEntity[])
    : [];
  const matched =
    entities.find((ent) => li.id && ent.id && ent.id === li.id) ||
    entities.find((ent) => {
      const a = normalizeItemName(ent.itemName || ent.description || '');
      const b = normalizeItemName(li.description || '');
      return Boolean(a && b && a === b);
    });
  const specText = String(
    li.technicalSpecs ||
      matched?.technicalSpecs ||
      matched?.specifications ||
      matched?.specification ||
      matched?.specs ||
      ''
  ).trim();
  const rawMake = String(li.make || matched?.make || matched?.brand || '').trim();
  const makeAlreadyInSpec =
    Boolean(rawMake && specText) &&
    specText.toLowerCase().includes(rawMake.toLowerCase());
  const makeText = makeAlreadyInSpec ? '' : rawMake;
  const previewText = specText && makeText ? `${specText} • Make: ${makeText}` : specText || (makeText ? `Make: ${makeText}` : '');
  const secondaryLabel = makeText ? `Make: ${makeText}` : '';
  return { specText, makeText, previewText, secondaryLabel };
}

/** Converts extracted RFQ entities into bid line items with empty vendor rates. */
function mapEntitiesToLineItems(entities: RawLineEntity[], fallbackTitle: string): LineItemBid[] {
  return entities.map((ent, idx) => ({
    id: ent.id || `item-${idx}`,
    description: ent.itemName || ent.description || fallbackTitle,
    quantity: typeof ent.quantity === 'number' ? ent.quantity : Number(ent.quantity) || 0,
    unit: ent.unit || undefined,
    technicalSpecs: String(ent.technicalSpecs || ent.specifications || ent.specification || ent.specs || '').trim() || undefined,
    make: String(ent.make || ent.brand || '').trim() || undefined,
    unitPrice: 0,
    leadTimeDays: 0,
    marketBandStatus: 'optimal',
    paymentTerms: '',
  }));
}

function round2(val: number): number {
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

const PERCENT_TWO_DECIMAL_PATTERN = /^\d{0,2}(\.\d{0,2})?$/;

/** Strips non-numeric characters and updates percentage state when within 0–99.99 (2 decimals max). */
function applyBoundedPercentInput(rawValue: string, assign: (next: string) => void): void {
  const cleaned = rawValue.replace(/[^0-9.]/g, '');
  if (cleaned === '' || PERCENT_TWO_DECIMAL_PATTERN.test(cleaned)) {
    assign(cleaned);
  }
}

/** Allows typing a non-negative decimal OR partial/full "NA" / "N/A" tokens. */
function applyPriceOrNaInput(rawValue: string, assign: (next: string) => void): void {
  assign(rawValue);
}

/** Allows typing a percentage (0–99.99, 2 decimals max) OR partial/full "NA" / "N/A" tokens. */
function applyPercentOrNaInput(rawValue: string, assign: (next: string) => void): void {
  const trimmed = rawValue.trim();
  if (trimmed === '' || /^n\/?a?$/i.test(trimmed)) {
    assign(trimmed.toUpperCase());
    return;
  }
  assign(rawValue);
}

function resolveSubmittedQuoteCompleteness(
  existingQuote: QuoteComparison | null | undefined,
  rfqRecord: RFQItem | undefined
) {
  if (!existingQuote || !rfqRecord) {
    return {
      totalLineItemCount: 0,
      quotedLineItemCount: 0,
      unquotedLineItemCount: 0,
      isPartialQuote: false,
      isFullQuote: true,
      warningLabel: null as string | null,
    };
  }
  return computeQuoteCompleteness(existingQuote, rfqRecord);
}

/** Ensures an opportunity carries line items from its backing RFQ record when available. */
function resolveOpportunityForBid(opp: VendorOpportunity, rfqs: RFQItem[]): VendorOpportunity {
  const strippedId = opp.id ? opp.id.replace(/^opp-/, '') : '';
  const rfqRecord = rfqs.find(
    (r) =>
      (Boolean(opp.rfqNumber) && r.rfqNumber === opp.rfqNumber) ||
      (Boolean(opp.id) && (r.id === opp.id || (Boolean(strippedId) && r.id === strippedId)))
  );
  if (!rfqRecord) return opp;
  const mergedOpp: VendorOpportunity = {
    ...opp,
    currency: normalizeCurrencyCode(opp.currency || rfqRecord.currency),
    currencyName: opp.currencyName ?? rfqRecord.currencyName,
  };
  if (Array.isArray(opp.lineItems) && opp.lineItems.length > 0) {
    return mergedOpp;
  }
  const rawEntities: RawLineEntity[] = rfqRecord.extractedEntities?.length
    ? rfqRecord.extractedEntities
    : Array.isArray(rfqRecord.lineItems)
    ? (rfqRecord.lineItems as RawLineEntity[])
    : [];
  return rawEntities.length === 0
    ? mergedOpp
    : { ...mergedOpp, lineItems: mapEntitiesToLineItems(rawEntities, opp.title) };
}

/** Pre-fills per-line-item rates when reopening an existing quotation for resubmission. */
function buildInitialLineItemPrices(
  lineItems: LineItemBid[],
  existingQuote: QuoteComparison | null | undefined
): Record<string, string> {
  const itemPrices: Record<string, string> = {};
  if (!existingQuote) return itemPrices;
  const lineItemQuotes = Array.isArray(existingQuote.lineItemQuotes) ? existingQuote.lineItemQuotes : [];
  lineItemQuotes.forEach((lq) => {
    if (lq.lineItemId && isLineItemQuoted(lq) && lq.unitPrice != null) {
      itemPrices[lq.lineItemId] = String(lq.unitPrice);
    } else if (lq.lineItemId && !isLineItemQuoted(lq)) {
      itemPrices[lq.lineItemId] = UNQUOTED_DISPLAY_TOKEN;
    }
  });
  lineItems.forEach((li) => {
    if (itemPrices[li.id] != null) return;
    const normalizedDesc = normalizeItemName(li.description);
    if (!normalizedDesc) {
      itemPrices[li.id] = UNQUOTED_DISPLAY_TOKEN;
      return;
    }
    const nameMatches = lineItemQuotes.filter((lq) => normalizeItemName(lq.itemName) === normalizedDesc);
    const matchedByName = nameMatches.length === 1 ? nameMatches[0] : undefined;
    if (matchedByName && isLineItemQuoted(matchedByName) && matchedByName.unitPrice != null) {
      itemPrices[li.id] = String(matchedByName.unitPrice);
    } else if (lineItemQuotes.length > 0) {
      itemPrices[li.id] = UNQUOTED_DISPLAY_TOKEN;
    }
  });
  if (
    lineItems.length === 1 &&
    itemPrices[lineItems[0].id] == null &&
    lineItemQuotes.length === 0 &&
    existingQuote.unitPrice != null &&
    Number(existingQuote.unitPrice) > 0
  ) {
    itemPrices[lineItems[0].id] = String(existingQuote.unitPrice);
  }
  return itemPrices;
}

/** Pre-fills per-line-item discounts when reopening an existing quotation for resubmission. */
function buildInitialLineItemDiscounts(
  lineItems: LineItemBid[],
  existingQuote: QuoteComparison | null | undefined
): Record<string, string> {
  const itemDiscounts: Record<string, string> = {};
  if (!existingQuote) return itemDiscounts;
  const lineItemQuotes = Array.isArray(existingQuote.lineItemQuotes) ? existingQuote.lineItemQuotes : [];
  lineItemQuotes.forEach((lq) => {
    if (!lq.lineItemId) return;
    if (!isLineItemQuoted(lq)) {
      itemDiscounts[lq.lineItemId] = UNQUOTED_DISPLAY_TOKEN;
    } else if (lq.discountPercent != null) {
      itemDiscounts[lq.lineItemId] = String(lq.discountPercent);
    }
  });
  if (lineItems.length === 1 && itemDiscounts[lineItems[0].id] == null && existingQuote.discountPercent != null) {
    itemDiscounts[lineItems[0].id] = String(existingQuote.discountPercent);
  }
  return itemDiscounts;
}

/** Pre-fills per-line-item GST rates when reopening an existing quotation for resubmission. */
function buildInitialLineItemGst(
  lineItems: LineItemBid[],
  existingQuote: QuoteComparison | null | undefined
): Record<string, string> {
  const itemGst: Record<string, string> = {};
  if (!existingQuote) return itemGst;
  const lineItemQuotes = Array.isArray(existingQuote.lineItemQuotes) ? existingQuote.lineItemQuotes : [];
  lineItemQuotes.forEach((lq) => {
    if (!lq.lineItemId) return;
    if (!isLineItemQuoted(lq)) {
      itemGst[lq.lineItemId] = UNQUOTED_DISPLAY_TOKEN;
      return;
    }
    const rate = lq.taxRate ?? lq.gstPercent;
    if (rate != null) {
      itemGst[lq.lineItemId] = String(rate);
    }
  });
  const fallbackRate = existingQuote.taxRate ?? existingQuote.gstPercent;
  if (lineItems.length === 1 && itemGst[lineItems[0].id] == null && fallbackRate != null) {
    itemGst[lineItems[0].id] = String(fallbackRate);
  }
  return itemGst;
}

/** Pre-fills per-line-item warranty (years) when reopening an existing quotation for resubmission. */
function buildInitialLineItemWarranties(
  lineItems: LineItemBid[],
  existingQuote: QuoteComparison | null | undefined
): Record<string, string> {
  const itemWarranties: Record<string, string> = {};
  if (!existingQuote) return itemWarranties;
  const lineItemQuotes = Array.isArray(existingQuote.lineItemQuotes) ? existingQuote.lineItemQuotes : [];
  lineItemQuotes.forEach((lq) => {
    const val = lq.warrantyYears ?? lq.warranty;
    if (lq.lineItemId && val != null) {
      itemWarranties[lq.lineItemId] = String(val);
    }
  });
  lineItems.forEach((li) => {
    if (itemWarranties[li.id] != null) return;
    const normalizedDesc = (li.description || '').trim().toLowerCase();
    if (!normalizedDesc) return;
    const matchedByName = lineItemQuotes.find(
      (lq) => (lq.warrantyYears ?? lq.warranty) != null && (lq.itemName || '').trim().toLowerCase() === normalizedDesc
    );
    if (matchedByName) {
      const val = matchedByName.warrantyYears ?? matchedByName.warranty;
      if (val != null) itemWarranties[li.id] = String(val);
    }
  });
  if (existingQuote.warrantyYears != null) {
    lineItems.forEach((li) => {
      if (itemWarranties[li.id] == null) {
        itemWarranties[li.id] = String(existingQuote.warrantyYears);
      }
    });
  }
  return itemWarranties;
}

/** Pre-fills per-line-item lead time (days) when reopening an existing quotation for resubmission. */
function buildInitialLineItemLeadTimes(
  lineItems: LineItemBid[],
  existingQuote: QuoteComparison | null | undefined
): Record<string, string> {
  const itemLeadTimes: Record<string, string> = {};
  if (!existingQuote) return itemLeadTimes;
  const lineItemQuotes = Array.isArray(existingQuote.lineItemQuotes) ? existingQuote.lineItemQuotes : [];
  lineItemQuotes.forEach((lq) => {
    if (lq.lineItemId && lq.leadTimeDays != null) {
      itemLeadTimes[lq.lineItemId] = String(lq.leadTimeDays);
    }
  });
  lineItems.forEach((li) => {
    if (itemLeadTimes[li.id] != null) return;
    const normalizedDesc = (li.description || '').trim().toLowerCase();
    if (!normalizedDesc) return;
    const matchedByName = lineItemQuotes.find(
      (lq) => lq.leadTimeDays != null && (lq.itemName || '').trim().toLowerCase() === normalizedDesc
    );
    if (matchedByName && matchedByName.leadTimeDays != null) {
      itemLeadTimes[li.id] = String(matchedByName.leadTimeDays);
    }
  });
  if (existingQuote.leadTimeDays != null) {
    lineItems.forEach((li) => {
      if (itemLeadTimes[li.id] == null) {
        itemLeadTimes[li.id] = String(existingQuote.leadTimeDays);
      }
    });
  }
  return itemLeadTimes;
}

const ITEM_WISE_EXCEL_COLUMNS = new Set([
  'warranty (years)',
  'warranty (yrs)',
  'warranty',
  'lead time (days)',
  'lead time',
  'leadtime',
]);

/** Detects whether an existing quote carried distinct per-item warranty or lead time terms. */
function shouldEnableItemWiseMode(
  lineItems: LineItemBid[],
  existingQuote: QuoteComparison | null | undefined
): boolean {
  if (!existingQuote) return false;
  const lineItemQuotes = Array.isArray(existingQuote.lineItemQuotes) ? existingQuote.lineItemQuotes : [];
  if (lineItemQuotes.length === 0) return false;

  const warrantyValues = new Set<number>();
  const leadTimeValues = new Set<number>();

  lineItems.forEach((li) => {
    const normalizedDesc = (li.description || '').trim().toLowerCase();
    const matched = lineItemQuotes.find(
      (lq) =>
        (lq.lineItemId && lq.lineItemId === li.id) ||
        (normalizedDesc !== '' && (lq.itemName || '').trim().toLowerCase() === normalizedDesc)
    );
    if (!matched) return;
    const rawW = matched.warrantyYears ?? matched.warranty;
    if (rawW != null && Number.isFinite(Number(rawW))) {
      warrantyValues.add(Number(rawW));
    }
    if (matched.leadTimeDays != null && Number.isFinite(Number(matched.leadTimeDays))) {
      leadTimeValues.add(Number(matched.leadTimeDays));
    }
  });

  return warrantyValues.size > 1 || leadTimeValues.size > 1;
}

interface QuotationFormProps {
  opportunity?: VendorOpportunity;
  onBack: () => void;
  onSubmitSuccess?: () => void;
}

export default function QuotationForm({ opportunity, onBack, onSubmitSuccess }: QuotationFormProps) {
  const router = useRouter();
  const {
    rfqs,
    vendorOpportunities,
    buyerVendors,
    showToast,
    addAuditLog,
    vendorSubscription,
    currentUserSession,
    refreshFromDB,
    refreshRFQs,
    adoptCreatedRFQ,
    vendorFreeCreditsRemaining,
    vendorUnlockedRfqIds,
    refreshVendorCredits,
    unlockRFQForVendor,
    createVendorPaymentLink,
    updateVendorSubscription,
  } = useApp();
  const [opportunitySearch, setOpportunitySearch] = useState('');
  const [opportunityStatusFilter, setOpportunityStatusFilter] = useState<'all' | 'open' | 'submitted' | 'closed' | 'direct'>('all');
  const [selectedCategories, setSelectedCategories] = useState<string[]>([]);
  const [selectedPincodes, setSelectedPincodes] = useState<string[]>([]);
  const [isPincodeDropdownOpen, setIsPincodeDropdownOpen] = useState(false);
  const pincodeDropdownRef = useRef<HTMLDivElement>(null);
  const topScrollRef = useRef<HTMLDivElement | null>(null);
  const verticalScrollRef = useRef<HTMLDivElement | null>(null);
  const tableContainerRef = useRef<HTMLDivElement | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const isSyncingScroll = useRef(false);
  const isSyncingVerticalScroll = useRef(false);
  const scrollSyncRafsRef = useRef<{ left: number | null; top: number | null }>({ left: null, top: null });
  const [tableScrollWidth, setTableScrollWidth] = useState(0);
  const [tableScrollHeight, setTableScrollHeight] = useState(0);
  const [hasVerticalOverflow, setHasVerticalOverflow] = useState(false);

  const syncTableScroll = (
    lockRef: React.MutableRefObject<boolean>,
    rafKey: 'left' | 'top',
    source: HTMLDivElement | null,
    target: HTMLDivElement | null,
    axis: 'scrollLeft' | 'scrollTop'
  ) => {
    if (lockRef.current || !source || !target) return;
    const nextPos = source[axis];
    if (Math.abs(target[axis] - nextPos) < 1) return;
    lockRef.current = true;
    target[axis] = nextPos;
    scrollSyncRafsRef.current[rafKey] = requestAnimationFrame(() => {
      scrollSyncRafsRef.current[rafKey] = null;
      lockRef.current = false;
    });
  };

  useEffect(() => {
    const rafs = scrollSyncRafsRef.current;
    return () => {
      if (rafs.left !== null) cancelAnimationFrame(rafs.left);
      if (rafs.top !== null) cancelAnimationFrame(rafs.top);
    };
  }, []);

  const handleTopScroll = () => {
    syncTableScroll(isSyncingScroll, 'left', topScrollRef.current, tableContainerRef.current, 'scrollLeft');
  };

  const handleVerticalScroll = () => {
    syncTableScroll(isSyncingVerticalScroll, 'top', verticalScrollRef.current, tableContainerRef.current, 'scrollTop');
  };

  const handleTableScroll = () => {
    syncTableScroll(isSyncingScroll, 'left', tableContainerRef.current, topScrollRef.current, 'scrollLeft');
    syncTableScroll(isSyncingVerticalScroll, 'top', tableContainerRef.current, verticalScrollRef.current, 'scrollTop');
  };

  useEffect(
    () => registerOutsideClickClose(isPincodeDropdownOpen, pincodeDropdownRef, setIsPincodeDropdownOpen, false),
    [isPincodeDropdownOpen]
  );
  const [userSelectedTab, setUserSelectedTab] = useState<'all' | 'my_enquiries' | 'public_enquiries' | null>(null);
  const [locallyUnlockedRfqIds, setLocallyUnlockedRfqIds] = useState<string[]>([]);
  const downloadingRfqRef = useRef<Set<string>>(new Set());
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [showUpgradeModal, setShowUpgradeModal] = useState(false);
  const [pendingPayment, setPendingPayment] = useState<{
    planId: 'connect' | 'select';
    planName: string;
    price: string;
    billingDurationLabel?: string;
    breakdown?: {
      basePrice: string;
      gstAmount: string;
    };
  } | null>(null);

  // Plan prices come from the pricing API. They are fetched when the upgrade dialog opens.
  const [planPricing, setPlanPricing] = useState<SubscriptionPricingResponse | null>(null);
  const [planPricingFailed, setPlanPricingFailed] = useState(false);
  useEffect(() => {
    if (!showUpgradeModal || planPricing || planPricingFailed) return;
    let cancelled = false;
    void fetchSubscriptionPricing().then((config) => {
      if (cancelled) return;
      if (config) setPlanPricing(config);
      else setPlanPricingFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [showUpgradeModal, planPricing, planPricingFailed]);
  const connectPrice = getPaidVendorPlanPrice(planPricing, 'connect');
  const selectPrice = getPaidVendorPlanPrice(planPricing, 'select');
  const connectRfqQuota = getPaidVendorPlanRfqQuota(planPricing, 'connect');
  const selectRfqQuota = getPaidVendorPlanRfqQuota(planPricing, 'select');

  const handleUpgradeClick = async (e: React.MouseEvent<HTMLButtonElement>) => {
    const plan = e.currentTarget.getAttribute('data-plan') as 'premium' | 'connect' | 'select' | null;
    if (!plan) return;
    if (plan === 'premium') {
      if (!updateVendorSubscription) return;
      const saved = await updateVendorSubscription('premium');
      if (!saved) return;
      showToast('Switched Plan', 'Switched to Premium tier.', 'success');
      setShowUpgradeModal(false);
      return;
    }
    const paidPlan: PaidVendorPlanId = plan === 'select' ? 'select' : 'connect';
    const price = paidPlan === 'connect' ? connectPrice : selectPrice;
    if (!price) {
      showToast(UI_STRINGS.vendorWorkspace.pricingUnavailableTitle, UI_STRINGS.vendorWorkspace.pricingUnavailableMessage, 'warning');
      return;
    }
    setPendingPayment({
      planId: paidPlan,
      planName: paidPlan === 'connect' ? 'Connect Model (Marketplace Access)' : 'Select Model (Catalogue + Scale)',
      price: price.totalWithGst,
      billingDurationLabel: '12 Months (Recommended)',
      breakdown: { basePrice: price.basePrice, gstAmount: price.gstAmount },
    });
    setShowUpgradeModal(false);
  };

  // This vendor's own backend record id — needed to tell "my submitted quote"
  // apart from any other vendor's quote on the same RFQ, and to submit/download
  // as the real authenticated identity rather than a hardcoded fake vendor.
  const [myVendorId, setMyVendorId] = useState<string | null>(null);
  const [myVendorName, setMyVendorName] = useState<string>('');
  const [myAddedByBuyerCompany, setMyAddedByBuyerCompany] = useState<string | null>(null);
  const [myBuyerId, setMyBuyerId] = useState<string | null>(null);
  const [myPincode, setMyPincode] = useState<string>('');
  const [myMajorCategory, setMyMajorCategory] = useState<string>('');
  const [myMinorCategories, setMyMinorCategories] = useState<string[]>([]);
  const myVendorRecord = buyerVendors?.find(
    (v) => v.email?.toLowerCase() === currentUserSession?.email?.toLowerCase()
  );
  // isOwnBuyerRfq depends on myAddedByBuyerCompany, which only exists once
  // this fetch resolves — the deep-link auto-open effect below waits on this
  // flag so it doesn't judge a real direct-buyer RFQ as locked just because
  // the vendor record hadn't loaded yet.
  const [myVendorRecordLoaded, setMyVendorRecordLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function loadMyVendorRecord() {
      const email = currentUserSession?.email;
      if (!email) {
        setMyVendorRecordLoaded(true);
        return;
      }
      // Session arrived after an earlier no-session pass already flipped this
      // true — reset it so the flag's true->false->true transition still
      // fires the deep-link effect once the real fetch below resolves.
      setMyVendorRecordLoaded(false);
      try {
        // Unauthenticated (no Authorization header) requests to this endpoint
        // only ever resolve vendors with no buyerId/buyerAccountId at all —
        // any buyer-uploaded vendor (this.vendors entries with a buyerId set)
        // requires a resolved scope to be returned. Omitting the token here
        // meant myVendorId never resolved for a buyer-uploaded vendor, so
        // "my submitted quotes" (filtered by q.vendorId === myVendorId)
        // always came back empty for them — a real quote existed server-side
        // under the real vendor id, but the dashboard showed "0 Sent".
        const res = await fetch(`/api/vendors/${encodeURIComponent(email)}`, { headers: authHeaders() });
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled && data.success && data.data) {
          setMyVendorId(data.data.id || '');
          setMyVendorName(data.data.name || '');
          setMyAddedByBuyerCompany(data.data.addedByBuyerCompany || null);
          setMyBuyerId(data.data.buyerId || data.data.buyerAccountId || null);
          setMyPincode(data.data.pincode || '');
          setMyMajorCategory(data.data.majorCategory || '');
          setMyMinorCategories(Array.isArray(data.data.minorCategories) ? data.data.minorCategories : []);
        }
      } catch {
        // Leave myVendorId null — bidding/download actions will surface a
        // clear error rather than silently attributing them to nobody.
      } finally {
        if (!cancelled) setMyVendorRecordLoaded(true);
      }
    }
    loadMyVendorRecord();
    return () => {
      cancelled = true;
    };
  }, [currentUserSession?.email]);

  const authHeaders = (): Record<string, string> => {
    const token = authClient.getToken();
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  };

  // Helper to map RFQs to Parent Companies
  const getParentCompany = (buyerName: string) => buyerName;

  // Helper to determine if a quote was submitted by this vendor
  const isMyQuote = (q: any) =>
    isVendorQuoteMatch(q, {
      email: currentUserSession?.email || null,
      vendorIds: [myVendorId, myVendorRecord?.id ? String(myVendorRecord.id) : ''],
      names: [
        myVendorName,
        myVendorRecord?.name,
        currentUserSession?.name,
        (currentUserSession as any)?.organizationName || currentUserSession?.orgName,
      ],
    });

  // This vendor's real submitted quotes, read back from the actual RFQ
  // records (rfq.quotes[]) instead of a hardcoded 2-row placeholder list.
  const submittedQuotes = rfqs
    .filter((rfq) => (rfq.quotes || []).some(isMyQuote))
    .map((rfq) => {
      const myQuote: any = (rfq.quotes || []).find(isMyQuote);
      return {
        ...myQuote,
        rfqNumber: rfq.rfqNumber,
        title: rfq.title,
        submittedAt: myQuote?.submittedAt || myQuote?.createdAt || null,
        submittedDate: myQuote?.submittedAt ? new Date(myQuote.submittedAt).toLocaleString() : '-',
        status: rfq.status === 'PO Generated' ? 'PO Generated' : 'Quote Submitted',
        submissionMethod: myQuote?.submissionMethod || (myQuote?.source === 'email' ? 'Email Submission' : 'Portal Submission'),
        // Null when the server did not return an amount, so the table shows a dash instead of ₹0.
        totalPrice: typeof myQuote?.totalPrice === 'number' && Number.isFinite(myQuote.totalPrice) ? myQuote.totalPrice : null,
      };
    });

  // Vendor's category pool and pincode for matching
  const vendorCategoryPool = useMemo(() => {
    const pool = new Set<string>();
    const add = (c: any) => {
      if (typeof c === 'string' && c.trim()) {
        pool.add(c.trim().toLowerCase());
      } else if (Array.isArray(c)) {
        c.forEach((item) => add(item));
      }
    };
    add(myMajorCategory);
    add(myMinorCategories);
    add(myVendorRecord?.majorCategory);
    add(myVendorRecord?.minorCategories);
    add((myVendorRecord as any)?.category);
    add((currentUserSession as any)?.category);
    add((currentUserSession as any)?.majorCategory);
    add((currentUserSession as any)?.minorCategories);
    return Array.from(pool);
  }, [myMajorCategory, myMinorCategories, myVendorRecord, currentUserSession]);

  const effectiveVendorPincode = useMemo(() => {
    const raw =
      myPincode ||
      myVendorRecord?.pincode ||
      (currentUserSession as any)?.pincode ||
      (currentUserSession as any)?.postalCode ||
      '';
    return String(raw).replace(/\D/g, '');
  }, [myPincode, myVendorRecord, currentUserSession]);

  const checkCategoryAndPincodeMatch = useCallback((rfqNumber: string) => {
    const rfq = vendorOpportunities.find((o) => o.rfqNumber === rfqNumber);
    const rfqRecord = rfqs.find((r) => r.rfqNumber === rfqNumber);
    if (!rfq && !rfqRecord) return false;

    const rfqMinors = new Set<string>();
    const addMinor = (c: any) => {
      if (typeof c === 'string' && c.trim()) rfqMinors.add(c.trim().toLowerCase());
    };
    if (rfq?.minorCategory) addMinor(rfq.minorCategory);
    if (rfq?.category) addMinor(rfq.category);
    if (rfqRecord?.category) addMinor(rfqRecord.category);
    if ((rfqRecord as any)?.majorCategory) addMinor((rfqRecord as any).majorCategory);
    (rfqRecord?.extractedEntities || []).forEach((e: any) => {
      if (e.minorCategory) addMinor(e.minorCategory);
      if (e.category) addMinor(e.category);
    });
    (rfqRecord?.lineItems || []).forEach((li: any) => {
      if (li.minorCategory) addMinor(li.minorCategory);
      if (li.category) addMinor(li.category);
    });

    const hasCategoryMatch =
      rfqMinors.size > 0 &&
      vendorCategoryPool.length > 0 &&
      Array.from(rfqMinors).some((minor) =>
        vendorCategoryPool.some((vc) => vc === minor || vc.includes(minor) || minor.includes(vc))
      );

    const rfqPin = extractPin(
      rfq?.pincode || rfq?.deliveryPincode || rfqRecord?.deliveryPincode || (rfqRecord as any)?.pincode,
      rfq?.deliveryLocation || rfqRecord?.deliveryLocation
    );

    const vendorPin = extractPin(
      effectiveVendorPincode,
      (currentUserSession as any)?.address || (myVendorRecord as any)?.address
    );

    const hasPincodeMatch =
      Boolean(rfqPin) &&
      Boolean(vendorPin) &&
      rfqPin === vendorPin;

    return Boolean(hasCategoryMatch && hasPincodeMatch);
  }, [vendorOpportunities, rfqs, vendorCategoryPool, effectiveVendorPincode, currentUserSession, myVendorRecord]);

  // Direct-vs-marketplace reflects the real relationship:
  // When a buyer uploads or adds a vendor, the vendor is buyer-mapped and has unlimited quotations for that buyer's direct RFQs (V1).
  // Network and marketplace sourcing modes (V0, V2, V3) require free credits or subscription plan unless specifically invited.
  const isOwnBuyerRfq = useCallback((rfqNumber: string) => {
    const rfq = vendorOpportunities.find((o) => o.rfqNumber === rfqNumber);
    const rfqRecord = rfqs.find((r) => r.rfqNumber === rfqNumber);
    if (!rfq && !rfqRecord) return false;

    const mode = String(rfq?.sourcingMode || rfqRecord?.sourcingMode || '').toLowerCase().trim();
    const isMode2 = normalizeSourcingMode(mode) === RFQ_MODES.MODE_2;
    const isMode3 = normalizeSourcingMode(mode) === RFQ_MODES.MODE_3;

    const assignment = rfqRecord?.viewerAssignment || rfq?.viewerAssignment;
    if ((isMode2 || isMode3) && (isMode2ProcucevAssignment(rfq) || isMode2ProcucevAssignment(rfqRecord) || (assignment as { isDirectClient?: boolean } | undefined)?.isDirectClient === false)) {
      return false;
    }

    // If RFQ's minor category matches vendor's category AND pincode matches, display in My Enquiries
    if (!isMode2 && checkCategoryAndPincodeMatch(rfqNumber)) {
      return true;
    }

    const isV0 = mode === 'mode_0' || mode === 'v0' || mode === 'version_0';
    if (isV0) {
      return false;
    }

    // A vendor's copy of an RFQ lists only its own invite entry, so the server's verdict decides.
    // The list search below is for an RFQ without one.
    if (assignment?.hasAssignedVendors) {
      return Boolean(assignment.isAssigned && (assignment as { isDirectClient?: boolean }).isDirectClient !== false);
    }
    const assignedList = assignment ? undefined : (rfqRecord?.assignedVendors || (rfq as { assignedVendors?: unknown[] })?.assignedVendors || (rfqRecord?.followUpData as { vendors?: unknown[] })?.vendors);
    if (Array.isArray(assignedList) && assignedList.length > 0) {
      // Check if the vendor was explicitly invited/assigned by the buyer
      const isExplicitlyAssigned = (assignedList as Array<Record<string, unknown>>).some((v) => {
        if (!v) return false;
        const vEmail = (typeof v.email === 'string' ? v.email : '').toLowerCase().trim();
        const sEmail = (currentUserSession?.email || '').toLowerCase().trim();
        if (vEmail && sEmail && vEmail === sEmail) return true;
        const vId = String(v.id || v.vendorId || '').toLowerCase().trim();
        if (vId && myVendorId && vId === myVendorId.toLowerCase().trim()) return true;
        const vName = (typeof v.name === 'string' ? v.name : '').toLowerCase().trim();
        if (vName && myVendorName && vName === myVendorName.toLowerCase().trim()) return true;
        return false;
      });
      // When assignedVendors exists, ONLY invited vendors can see this RFQ in My Enquiries
      return isExplicitlyAssigned;
    }

    const buyerName = rfq?.buyer || rfqRecord?.buyerAccountName || (rfqRecord as { buyerCompany?: string })?.buyerCompany;
    const buyerAccountId = (rfq as { buyerAccountId?: string })?.buyerAccountId || rfqRecord?.buyerAccountId;
    if (myAddedByBuyerCompany && buyerName === myAddedByBuyerCompany) return true;
    if (myBuyerId && buyerAccountId === myBuyerId) return true;
    if (myVendorRecord) {
      if (myVendorRecord.addedByBuyerCompany && buyerName === myVendorRecord.addedByBuyerCompany) return true;
      if (myVendorRecord.buyerId && buyerAccountId === myVendorRecord.buyerId) return true;
      if (myVendorRecord.buyerAccountId && buyerAccountId === myVendorRecord.buyerAccountId) return true;
    }
    return false;
  }, [vendorOpportunities, rfqs, checkCategoryAndPincodeMatch, currentUserSession?.email, myVendorId, myVendorName, myAddedByBuyerCompany, myBuyerId, myVendorRecord]);

  const isPublicEnquiryRfq = useCallback((rfqNumber: string) => {
    const rfq = vendorOpportunities.find((o) => o.rfqNumber === rfqNumber);
    const rfqRecord = rfqs.find((r) => r.rfqNumber === rfqNumber);
    const mode = String(rfq?.sourcingMode || rfqRecord?.sourcingMode || '').toLowerCase().trim();
    const isV0 = mode === 'mode_0' || mode === 'v0' || mode === 'version_0';

    // In Mode 0, all RFQs should be visible to all vendors in public enquiries,
    // even if the RFQ category does not match their registered categories
    if (isV0) {
      return true;
    }

    return !isOwnBuyerRfq(rfqNumber);
  }, [vendorOpportunities, rfqs, isOwnBuyerRfq]);

  // Entitlement is decided from store data only: the subscription plan from the backend and
  // the credit balance from refreshVendorCredits. A balance that has not loaded (null) does not
  // lock the vendor here; the server still enforces the quota on submit.
  const isPaidOrUnlimitedVendor =
    vendorSubscription === 'connect' || vendorSubscription === 'select' || vendorSubscription === 'unlimited';
  const isRfqLockedForVendor = (rfqNumber: string) => {
    const norm = String(rfqNumber || '').toLowerCase().trim();
    const rfq = vendorOpportunities.find((o) => o.rfqNumber === rfqNumber);
    const rfqRecord = rfqs.find((r) => r.rfqNumber === rfqNumber);
    const mode = String(rfq?.sourcingMode || rfqRecord?.sourcingMode || '').toLowerCase().trim();
    const isV0 = mode === 'mode_0' || mode === 'v0' || mode === 'version_0';
    const isAlreadyUnlocked =
      (vendorUnlockedRfqIds || []).some((id) => String(id).toLowerCase().trim() === norm) ||
      locallyUnlockedRfqIds.some((id) => String(id).toLowerCase().trim() === norm);
    const isAlreadySubmitted = submittedQuotes.some((q) => String(q.rfqNumber || '').toLowerCase().trim() === norm);
    return (
      !isPaidOrUnlimitedVendor &&
      vendorFreeCreditsRemaining === 0 &&
      (isV0 || !isOwnBuyerRfq(rfqNumber)) &&
      !isAlreadyUnlocked &&
      !isAlreadySubmitted
    );
  };

  const resolveOpportunityCategory = useCallback((opp: VendorOpportunity): string => {
    const rfqRecord = rfqs.find((rfq) => rfq.rfqNumber === opp.rfqNumber);
    return (
      opp.minorCategory ||
      rfqRecord?.extractedEntities?.[0]?.minorCategory ||
      opp.majorCategory ||
      opp.category ||
      rfqRecord?.category ||
      rfqRecord?.extractedEntities?.[0]?.majorCategory ||
      rfqRecord?.extractedEntities?.[0]?.category ||
      ''
    ).trim();
  }, [rfqs]);

  // Compile RFQ Bidding summaries
  const myEnquiries = useMemo(() => {
    return vendorOpportunities.filter((opp) => isOwnBuyerRfq(opp.rfqNumber));
  }, [vendorOpportunities, isOwnBuyerRfq]);

  const publicEnquiries = useMemo(() => {
    return vendorOpportunities.filter((opp) => isPublicEnquiryRfq(opp.rfqNumber));
  }, [vendorOpportunities, isPublicEnquiryRfq]);

  // Combined listing without duplicate RFQs
  const combinedEnquiries = useMemo(() => {
    const seen = new Set<string>();
    const list: VendorOpportunity[] = [];
    for (const opp of [...myEnquiries, ...publicEnquiries]) {
      const key = opp.rfqNumber || opp.id;
      if (!seen.has(key)) {
        seen.add(key);
        list.push(opp);
      }
    }
    return list;
  }, [myEnquiries, publicEnquiries]);

  const effectiveTab: 'all' | 'my_enquiries' | 'public_enquiries' = useMemo(() => {
    if (userSelectedTab) return userSelectedTab;
    if (opportunityStatusFilter === 'direct') return 'my_enquiries';
    return 'all';
  }, [userSelectedTab, opportunityStatusFilter]);

  // Extract distinct categories available across opportunities for the active tab
  const availableCategories = useMemo(() => {
    const pool =
      effectiveTab === 'my_enquiries'
        ? myEnquiries
        : effectiveTab === 'public_enquiries'
        ? publicEnquiries
        : combinedEnquiries;
    const set = new Set<string>();
    pool.forEach((opp) => {
      const cat = resolveOpportunityCategory(opp);
      if (cat) set.add(cat);
      if (opp.minorCategory && opp.minorCategory.trim()) set.add(opp.minorCategory.trim());
      if (opp.majorCategory && opp.majorCategory.trim()) set.add(opp.majorCategory.trim());
      const rfq = rfqs.find((r) => r.rfqNumber === opp.rfqNumber);
      if (rfq) {
        if (rfq.category && rfq.category.trim()) set.add(rfq.category.trim());
        (rfq.extractedEntities || []).forEach((e) => {
          const entCat = (e.minorCategory || (e as any).majorCategory || '').trim();
          if (entCat) set.add(entCat);
        });
        (rfq.lineItems || []).forEach((li: any) => {
          if (li.minorCategory && li.minorCategory.trim()) set.add(li.minorCategory.trim());
        });
      }
    });
    return Array.from(set).sort();
  }, [effectiveTab, myEnquiries, publicEnquiries, combinedEnquiries, rfqs, resolveOpportunityCategory]);

  // Extract distinct pincodes available across opportunities for the active tab
  const availablePincodes = useMemo(() => {
    const pool =
      effectiveTab === 'my_enquiries'
        ? myEnquiries
        : effectiveTab === 'public_enquiries'
        ? publicEnquiries
        : combinedEnquiries;
    const set = new Set<string>();
    pool.forEach((opp) => {
      const rfqRecord = rfqs.find((r) => r.rfqNumber === opp.rfqNumber);
      const rawPin = opp.pincode || opp.deliveryPincode || rfqRecord?.deliveryPincode || (rfqRecord as any)?.pincode || '';
      let pin = String(rawPin).replace(/\D/g, '');
      if (!pin && opp.deliveryLocation) {
        const m = opp.deliveryLocation.match(/\b\d{6}\b/);
        if (m) pin = m[0];
      }
      if (!pin && rfqRecord?.deliveryLocation) {
        const m = rfqRecord.deliveryLocation.match(/\b\d{6}\b/);
        if (m) pin = m[0];
      }
      if (pin) set.add(pin);
    });
    return Array.from(set).sort();
  }, [effectiveTab, myEnquiries, publicEnquiries, combinedEnquiries, rfqs]);

  const totalReceivedCount = vendorOpportunities.length;
  const pendingQuotesCount = useMemo(() => {
    return vendorOpportunities.filter((opp) => {
      const isQuoted = submittedQuotes.some((item) => item.rfqNumber === opp.rfqNumber) || opp.status === 'submitted';
      const isClosed = opp.status === 'Closed' || opp.status === 'Expired';
      return !isQuoted && !isClosed;
    }).length;
  }, [vendorOpportunities, submittedQuotes]);
  const totalSubmittedCount = submittedQuotes.length;

  const filteredOpportunities = useMemo(() => {
    const query = opportunitySearch.trim().toLocaleLowerCase();
    const pool =
      effectiveTab === 'my_enquiries'
        ? myEnquiries
        : effectiveTab === 'public_enquiries'
        ? publicEnquiries
        : combinedEnquiries;
    return pool
      .filter((opp) => {
        const quote = submittedQuotes.some((item) => item.rfqNumber === opp.rfqNumber);
        const isClosed = opp.status === 'Closed' || opp.status === 'Expired';
        if (opportunityStatusFilter === 'submitted' && !quote && opp.status !== 'submitted' && opp.status !== 'under_review') return false;
        if (opportunityStatusFilter === 'closed' && !isClosed) return false;
        if (opportunityStatusFilter === 'open' && (isClosed || quote || opp.status === 'submitted')) return false;
        if (opportunityStatusFilter === 'direct' && !isOwnBuyerRfq(opp.rfqNumber)) return false;

        const rfqRecord = rfqs.find((rfq) => rfq.rfqNumber === opp.rfqNumber);
        const oppCat = resolveOpportunityCategory(opp);

        // Pincode filter check (multi-pincode support):
        if (selectedPincodes.length > 0) {
          const oppPin = String(opp.pincode || opp.deliveryPincode || rfqRecord?.deliveryPincode || (rfqRecord as any)?.pincode || '').replace(/\D/g, '');
          const matchesPincode = selectedPincodes.some(
            (pin) => pin.replace(/\D/g, '') === oppPin
          );
          if (!matchesPincode) return false;
        }

        // Category & minor category filter check (multi-category support):
        if (selectedCategories.length > 0) {
          const rfqCategories = [
            oppCat,
            opp.minorCategory,
            opp.majorCategory,
            opp.category,
            rfqRecord?.category,
            ...(rfqRecord?.extractedEntities || []).map((e) => e.minorCategory),
            ...(rfqRecord?.extractedEntities || []).map((e) => e.majorCategory),
          ]
            .filter((c): c is string => typeof c === 'string' && Boolean(c.trim()))
            .map((c) => c.trim().toLowerCase());

          const matchesCategory = selectedCategories.some((cat) =>
            rfqCategories.includes(cat.trim().toLowerCase())
          );
          if (!matchesCategory) return false;
        }

        if (!query) return true;
        const itemNames = (rfqRecord?.extractedEntities || []).map((item) => item.itemName);
        return [
          opp.rfqNumber,
          opp.title,
          opp.buyer,
          'procucev',
          opp.status,
          opp.majorCategory,
          rfqRecord?.category || '',
          opp.deliveryLocation,
          rfqRecord?.deliveryLocation || '',
          ...itemNames,
        ]
          .filter(Boolean)
          .some((value) => String(value).toLocaleLowerCase().includes(query));
      })
      .sort((a, b) => {
        const aRecord = (rfqs || []).find((r) => r.rfqNumber === a.rfqNumber || r.id === a.id);
        const bRecord = (rfqs || []).find((r) => r.rfqNumber === b.rfqNumber || r.id === b.id);
        const aDate = new Date(a.createdAt || aRecord?.createdAt || 0).getTime();
        const bDate = new Date(b.createdAt || bRecord?.createdAt || 0).getTime();

        if (bDate !== aDate) {
          return bDate - aDate;
        }
        return 0;
      });
  }, [effectiveTab, myEnquiries, publicEnquiries, combinedEnquiries, submittedQuotes, rfqs, opportunitySearch, opportunityStatusFilter, selectedCategories, selectedPincodes, isOwnBuyerRfq, resolveOpportunityCategory]);

  useEffect(() => {
    setCurrentPage(1);
  }, [effectiveTab, opportunitySearch, opportunityStatusFilter, selectedCategories, selectedPincodes, pageSize]);

  const totalFilteredCount = filteredOpportunities.length;
  const safeCurrentPage = Math.min(currentPage, Math.max(1, Math.ceil(totalFilteredCount / pageSize)));
  const startIdx = (safeCurrentPage - 1) * pageSize;
  const endIdx = Math.min(startIdx + pageSize, totalFilteredCount);
  const paginatedOpportunities = useMemo(() => {
    return filteredOpportunities.slice(startIdx, endIdx);
  }, [filteredOpportunities, startIdx, endIdx]);

  useEffect(() => {
    const el = tableContainerRef.current;
    const tbl = tableRef.current;
    const updateScrollMetrics = () => {
      if (!tableContainerRef.current) return;
      const { scrollWidth, scrollHeight, clientHeight } = tableContainerRef.current;
      setTableScrollWidth(scrollWidth);
      setTableScrollHeight(scrollHeight);
      setHasVerticalOverflow(scrollHeight > clientHeight);
    };
    updateScrollMetrics();
    window.addEventListener('resize', updateScrollMetrics);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(updateScrollMetrics);
      if (el) observer.observe(el);
      if (tbl) observer.observe(tbl);
    }
    return () => {
      window.removeEventListener('resize', updateScrollMetrics);
      observer?.disconnect();
    };
  }, [paginatedOpportunities, effectiveTab, opportunitySearch, opportunityStatusFilter, selectedCategories, selectedPincodes]);

  // ─── Real quote/bid submission ─────────────────────────────────────────
  const [biddingOn, setBiddingOn] = useState<VendorOpportunity | null>(null);
  const [bidUnitPrice, setBidUnitPrice] = useState('');
  const [bidDiscountPercent, setBidDiscountPercent] = useState('');
  const [bidGstPercent, setBidGstPercent] = useState('');
  // One unit price per RFQ line item, keyed by line item id — rendered and
  // required whenever the RFQ has one or more line items. Only RFQs without
  // any line item details fall back to bidUnitPrice above.
  const [bidLineItemPrices, setBidLineItemPrices] = useState<Record<string, string>>({});
  const [bidLineItemDiscounts, setBidLineItemDiscounts] = useState<Record<string, string>>({});
  const [bidLineItemGst, setBidLineItemGst] = useState<Record<string, string>>({});
  const [bidLineItemWarranties, setBidLineItemWarranties] = useState<Record<string, string>>({});
  const [bidLineItemLeadTimes, setBidLineItemLeadTimes] = useState<Record<string, string>>({});
  const [itemWiseWarrantyLeadTime, setItemWiseWarrantyLeadTime] = useState(false);
  const [bidLeadTimeDays, setBidLeadTimeDays] = useState('');
  const [bidWarrantyYears, setBidWarrantyYears] = useState('');
  // Blank until the vendor states terms. A default here would be submitted as the vendor's own commercial term.
  const [bidPaymentTerms, setBidPaymentTerms] = useState('');
  const [bidRemarks, setBidRemarks] = useState('');
  const [bidDocuments, setBidDocuments] = useState<File[]>([]);
  const [uploadedBidDocuments, setUploadedBidDocuments] = useState<RFQQuoteAttachment[]>([]);
  const [existingBidAttachments, setExistingBidAttachments] = useState<RFQQuoteAttachment[]>([]);
  const [isSubmittingQuote, setIsSubmittingQuote] = useState(false);
  const [submitModalError, setSubmitModalError] = useState<string | null>(null);
  const [lineItemErrors, setLineItemErrors] = useState<Record<string, string>>({});
  const wasNaOnFocusRef = useRef<Record<string, boolean>>({});
  const [pendingPartialConfirm, setPendingPartialConfirm] = useState<{
    quotedCount: number;
    totalCount: number;
    autoFilledCount: number;
  } | null>(null);
  const [isBidModalMaximized, setIsBidModalMaximized] = useState(false);
  const [submitModalSuccess, setSubmitModalSuccess] = useState<{
    rfqNumber: string;
    totalPrice: number;
    unitPrice: number;
    leadTimeDays: number;
  } | null>(null);

  // ─── Inquiry / Clarification modal ──────────────────────────────────────
  const [inquiryModal, setInquiryModal] = useState<VendorOpportunity | null>(null);
  const [inquiryMessage, setInquiryMessage] = useState('');
  const [isInquiring, setIsInquiring] = useState(false);
  const [inquirySuccess, setInquirySuccess] = useState(false);
  const excelInputRef = useRef<HTMLInputElement | null>(null);

  const handleUploadPricedExcel = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !biddingOn) return;
    const reader = new FileReader();
    reader.onload = (evt) => {
      try {
        const data = new Uint8Array(evt.target?.result as ArrayBuffer);
        const workbook = XLSX.read(data, { type: 'array' });
        const firstSheetName = workbook.SheetNames[0];
        const worksheet = workbook.Sheets[firstSheetName];
        const rawHeaderMatrix = XLSX.utils.sheet_to_json(worksheet, { header: 1 }) as unknown[][];
        const headerCols =
          Array.isArray(rawHeaderMatrix) && Array.isArray(rawHeaderMatrix[0])
            ? rawHeaderMatrix[0].map((cell) => String(cell || '').trim().toLowerCase())
            : [];
        const jsonRows: any[] = XLSX.utils.sheet_to_json(worksheet);

        const hasItemWiseColumns =
          headerCols.some((col) => ITEM_WISE_EXCEL_COLUMNS.has(col)) ||
          jsonRows.some((row) =>
            Object.keys(row || {}).some((key) => ITEM_WISE_EXCEL_COLUMNS.has(key.trim().toLowerCase()))
          );
        setItemWiseWarrantyLeadTime(hasItemWiseColumns);

        const newPrices: Record<string, string> = { ...bidLineItemPrices };
        const newDiscounts: Record<string, string> = { ...bidLineItemDiscounts };
        const newGst: Record<string, string> = { ...bidLineItemGst };
        const newWarranties: Record<string, string> = { ...bidLineItemWarranties };
        const newLeadTimes: Record<string, string> = { ...bidLineItemLeadTimes };
        let matchedCount = 0;
        let importedLeadTimeDays: string | null = null;
        let importedWarrantyYears: string | null = null;

        jsonRows.forEach((row) => {
          const rawItem = String(row['Item'] || row['Item Name'] || row['Description'] || row['Item Description'] || '').trim().toLowerCase();
          if (rawItem.startsWith('overall lead time')) {
            const rawVal = row['Quantity'];
            if (rawVal !== undefined && rawVal !== '' && Number.isFinite(Number(rawVal)) && Number(rawVal) >= 0) {
              importedLeadTimeDays = String(Number(rawVal));
            }
            return;
          }
          if (rawItem.startsWith('overall warranty')) {
            const rawVal = row['Quantity'];
            if (rawVal !== undefined && rawVal !== '' && Number.isFinite(Number(rawVal)) && Number(rawVal) >= 0) {
              importedWarrantyYears = String(Number(rawVal));
            }
            return;
          }
          const dynamicRateKey = Object.keys(row || {}).find((k) => /^(?:rate|unit\s*price|unit\s*rate)(?:\s*\([^)]*\))?$/i.test(k.trim()));
          const rawRate =
            row['Rate (INR)'] ??
            row['Rate (USD)'] ??
            row['Rate (EUR)'] ??
            row['Rate (GBP)'] ??
            row['Rate (AED)'] ??
            row['Rate'] ??
            row['Unit Price (INR)'] ??
            row['Unit Price'] ??
            row['Price'] ??
            (dynamicRateKey ? row[dynamicRateKey] : undefined);
          const rateVal = Number(rawRate);
          const rawDisc = row['Discount (%)'] ?? row['Discount'] ?? row['Discount %'];
          const hasDisc = rawDisc !== undefined && rawDisc !== null && String(rawDisc).trim() !== '';
          const discVal = hasDisc ? Number(rawDisc) : NaN;
          const rawGstRate = row['GST (%)'] ?? row['GST'] ?? row['GST %'] ?? row['Tax (%)'];
          const hasGst = rawGstRate !== undefined && rawGstRate !== null && String(rawGstRate).trim() !== '';
          const gstVal = hasGst ? Number(rawGstRate) : NaN;
          const rawWarranty = row['Warranty (Years)'] ?? row['Warranty (Yrs)'] ?? row['Warranty'];
          const hasWarranty = rawWarranty !== undefined && rawWarranty !== null && String(rawWarranty).trim() !== '';
          const warrantyVal = hasWarranty ? Number(rawWarranty) : NaN;
          const rawLeadTime = row['Lead Time (Days)'] ?? row['Lead Time'] ?? row['LeadTime'];
          const hasLeadTime = rawLeadTime !== undefined && rawLeadTime !== null && String(rawLeadTime).trim() !== '';
          const leadTimeVal = hasLeadTime ? Number(rawLeadTime) : NaN;

          if (rawItem) {
            const lineItems = biddingOn.lineItems || [];
            const rowItemId = String(row['Item ID'] || '').trim();
            const matchedById = rowItemId ? lineItems.find((li) => li.id && li.id === rowItemId) : undefined;
            const nameMatches = lineItems.filter((li) => normalizeItemName(li.description) === rawItem);
            const matched = matchedById || (nameMatches.length === 1 ? nameMatches[0] : undefined);
            if (!matched) return;

            const parsedRate = parseUnitPriceToken(rawRate);
            if (parsedRate.status === 'quoted') {
              newPrices[matched.id] = String(parsedRate.value);
              const parsedDisc = parseOptionalPercentToken(rawDisc, 'Discount (%)');
              if (parsedDisc.status === 'value') {
                newDiscounts[matched.id] = String(parsedDisc.value);
              } else if (parsedDisc.status === 'empty' && parsedDisc.explicitNa) {
                newDiscounts[matched.id] = UNQUOTED_DISPLAY_TOKEN;
              } else {
                newDiscounts[matched.id] = '';
              }
              const parsedGst = parseOptionalPercentToken(rawGstRate, 'GST (%)');
              if (parsedGst.status === 'value') {
                newGst[matched.id] = String(parsedGst.value);
              } else if (parsedGst.status === 'empty' && parsedGst.explicitNa) {
                newGst[matched.id] = UNQUOTED_DISPLAY_TOKEN;
              } else {
                newGst[matched.id] = '';
              }
              if (Number.isFinite(warrantyVal) && warrantyVal >= 0) {
                newWarranties[matched.id] = String(warrantyVal);
              } else if (isNaToken(rawWarranty)) {
                newWarranties[matched.id] = UNQUOTED_DISPLAY_TOKEN;
              }
              if (Number.isFinite(leadTimeVal) && leadTimeVal >= 0) {
                newLeadTimes[matched.id] = String(leadTimeVal);
              } else if (isNaToken(rawLeadTime)) {
                newLeadTimes[matched.id] = UNQUOTED_DISPLAY_TOKEN;
              }
              matchedCount++;
            } else if (parsedRate.status === 'unquoted') {
              if (parsedRate.explicitNa) {
                newPrices[matched.id] = UNQUOTED_DISPLAY_TOKEN;
                newDiscounts[matched.id] = UNQUOTED_DISPLAY_TOKEN;
                newGst[matched.id] = UNQUOTED_DISPLAY_TOKEN;
                if (hasItemWiseColumns) {
                  newWarranties[matched.id] = UNQUOTED_DISPLAY_TOKEN;
                  newLeadTimes[matched.id] = UNQUOTED_DISPLAY_TOKEN;
                }
              } else if (!newPrices[matched.id]) {
                newPrices[matched.id] = '';
                newDiscounts[matched.id] = '';
                newGst[matched.id] = '';
              }
            }
          }
        });

        setBidLineItemPrices(newPrices);
        setBidLineItemDiscounts(newDiscounts);
        setBidLineItemGst(newGst);
        setBidLineItemWarranties(newWarranties);
        setBidLineItemLeadTimes(newLeadTimes);
        setLineItemErrors({});
        setPendingPartialConfirm(null);
        if (importedLeadTimeDays !== null) setBidLeadTimeDays(importedLeadTimeDays);
        if (importedWarrantyYears !== null) setBidWarrantyYears(importedWarrantyYears);
        const totalItems = (biddingOn.lineItems || []).length;
        const remainingCount = Math.max(0, totalItems - matchedCount);
        if (remainingCount > 0) {
          showToast(
            'Excel Imported',
            `Imported pricing for ${matchedCount} of ${totalItems} line item(s). Remaining ${remainingCount} item(s) will be marked NA on submit unless filled.`,
            'success'
          );
        } else {
          showToast('Excel Imported', `Successfully imported pricing for ${matchedCount} item(s).`, 'success');
        }
      } catch (err: unknown) {
        showToast(
          'Import Failed',
          err instanceof Error && err.message ? err.message : 'Could not parse the uploaded Excel file.',
          'warning'
        );
      }
    };
    reader.readAsArrayBuffer(file);
    e.target.value = '';
  };

  // Opens quotation form modal on explicit user action (Submit Quote / Resubmit Bid).
  // Pre-populates previously submitted values when resubmitting a quotation.
  const openBidForm = (opp: VendorOpportunity) => {
    const resolvedOpp = resolveOpportunityForBid(opp, rfqs);
    setBiddingOn(resolvedOpp);
    const existingQuote = submittedQuotes.find((q) => q.rfqNumber === resolvedOpp.rfqNumber) as any;
    if (existingQuote) {
      setBidUnitPrice(existingQuote.unitPrice != null ? String(existingQuote.unitPrice) : (existingQuote.totalPrice != null ? String(existingQuote.totalPrice) : ''));
      setBidDiscountPercent(existingQuote.discountPercent != null ? String(existingQuote.discountPercent) : '');
      setBidGstPercent(existingQuote.taxRate != null ? String(existingQuote.taxRate) : (existingQuote.gstPercent != null ? String(existingQuote.gstPercent) : ''));
      setBidLineItemPrices(buildInitialLineItemPrices(resolvedOpp.lineItems || [], existingQuote));
      setBidLineItemDiscounts(buildInitialLineItemDiscounts(resolvedOpp.lineItems || [], existingQuote));
      setBidLineItemGst(buildInitialLineItemGst(resolvedOpp.lineItems || [], existingQuote));
      setBidLineItemWarranties(buildInitialLineItemWarranties(resolvedOpp.lineItems || [], existingQuote));
      setBidLineItemLeadTimes(buildInitialLineItemLeadTimes(resolvedOpp.lineItems || [], existingQuote));
      setItemWiseWarrantyLeadTime(shouldEnableItemWiseMode(resolvedOpp.lineItems || [], existingQuote));
      setBidLeadTimeDays(existingQuote.leadTimeDays != null ? String(existingQuote.leadTimeDays) : '');
      setBidWarrantyYears(existingQuote.warrantyYears != null ? String(existingQuote.warrantyYears) : '');
      setBidPaymentTerms(existingQuote.paymentTerms || '');
      setBidRemarks(existingQuote.remarks || '');
      setExistingBidAttachments(Array.isArray(existingQuote.attachments) ? existingQuote.attachments : []);
    } else {
      setBidUnitPrice('');
      setBidDiscountPercent('');
      setBidGstPercent('');
      setBidLineItemPrices({});
      setBidLineItemDiscounts({});
      setBidLineItemGst({});
      setBidLineItemWarranties({});
      setBidLineItemLeadTimes({});
      setItemWiseWarrantyLeadTime(false);
      setBidLeadTimeDays('');
      setBidWarrantyYears('');
      setBidPaymentTerms('');
      setBidRemarks('');
      setExistingBidAttachments([]);
    }
    setBidDocuments([]);
    setUploadedBidDocuments([]);
    setLineItemErrors({});
    setPendingPartialConfirm(null);
    setSubmitModalError(null);
    setSubmitModalSuccess(null);
    setIsBidModalMaximized(false);
  };

  // Closes quotation form modal and cleanly resets all form state.
  const closeBidForm = () => {
    if (isSubmittingQuote) return;
    setBiddingOn(null);
    setIsBidModalMaximized(false);
    setBidUnitPrice('');
    setBidDiscountPercent('');
    setBidGstPercent('');
    setBidLineItemPrices({});
    setBidLineItemDiscounts({});
    setBidLineItemGst({});
    setBidLineItemWarranties({});
    setBidLineItemLeadTimes({});
    setItemWiseWarrantyLeadTime(false);
    setBidLeadTimeDays('');
    setBidWarrantyYears('');
    setBidPaymentTerms('');
    setBidRemarks('');
    setBidDocuments([]);
    setUploadedBidDocuments([]);
    setExistingBidAttachments([]);
    setLineItemErrors({});
    setPendingPartialConfirm(null);
    setSubmitModalError(null);
    setSubmitModalSuccess(null);
  };

  const openInquiryModal = (opp: VendorOpportunity) => {
    setInquiryModal(opp);
    setInquiryMessage('');
    setInquirySuccess(false);
  };

  const handleSendInquiry = async () => {
    if (!inquiryModal || !inquiryMessage.trim()) return;
    setIsInquiring(true);
    try {
      const vendorName = myVendorName || currentUserSession?.name || '';
      const vendorEmail = currentUserSession?.email || null;

      const res = await submitRFQInquiry(inquiryModal.id || inquiryModal.rfqNumber, {
        message: inquiryMessage.trim(),
        vendorName,
        vendorEmail,
      });
      if (!res.success) {
        showToast('Inquiry Failed', res.error || 'Could not send your clarification.', 'warning');
        return;
      }

      addAuditLog(
        `Inquiry / Clarification submitted by ${vendorName} on ${inquiryModal.rfqNumber}: "${inquiryMessage.trim().slice(0, 100)}..."`,
        inquiryModal.rfqNumber
      );

      if (res.rfq) {
        adoptCreatedRFQ(res.rfq);
      }

      setInquiryMessage('');
      await refreshFromDB();
      showToast('Clarification Sent', 'Your clarification was saved for the buyer.', 'success');
    } catch (err: unknown) {
      showToast(
        'Inquiry Failed',
        err instanceof Error && err.message ? err.message : 'Could not send your clarification.',
        'warning'
      );
    } finally {
      setIsInquiring(false);
    }
  };

  // RFQ list is shown by default. When an opportunity is deep-linked via prop, auto-open once if unlocked.
  const autoOpenedRef = useRef(false);
  useEffect(() => {
    if (!opportunity || autoOpenedRef.current) return;
    if (!myVendorRecordLoaded) return;
    if (vendorOpportunities.length === 0) return;
    autoOpenedRef.current = true;
    const alreadyQuoted = submittedQuotes.some((q) => q.rfqNumber === opportunity.rfqNumber);
    const locked = isRfqLockedForVendor(opportunity.rfqNumber);
    if (!alreadyQuoted && !locked) {
      openBidForm(opportunity);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [myVendorRecordLoaded, vendorOpportunities.length, opportunity]);

  const handleSubmitQuote = async (skipPartialConfirm: boolean = false) => {
    if (!biddingOn) return;
    setSubmitModalError(null);
    setLineItemErrors({});

    const rfqLineItems = biddingOn.lineItems || [];
    const hasLineItems = rfqLineItems.length > 0;

    let unitPrice: number;
    let totalPrice: number;
    let subtotal: number;
    let discountPercent: number;
    let discountAmount: number;
    let taxableAmount: number;
    let taxRate: number;
    let gstPercent: number;
    let taxAmount: number;
    let gstAmount: number;
    let resolvedLeadTimeDays: number;
    let resolvedWarrantyYears: number | undefined;
    let lineItemQuotes: LineItemQuote[] | undefined;
    let quotedLineItemCount = hasLineItems ? 0 : 1;
    const totalLineItemCount = rfqLineItems.length;

    if (hasLineItems) {
      const nextRowErrors: Record<string, string> = {};
      const nextPrices = { ...bidLineItemPrices };
      const nextDiscounts = { ...bidLineItemDiscounts };
      const nextGst = { ...bidLineItemGst };
      const nextWarranties = { ...bidLineItemWarranties };
      const nextLeadTimes = { ...bidLineItemLeadTimes };
      let autoFilledCount = 0;

      const parsedRows = rfqLineItems.map((li) => {
        const rateParsed = parseUnitPriceToken(bidLineItemPrices[li.id]);
        if (rateParsed.status === 'invalid') {
          nextRowErrors[li.id] = rateParsed.error;
        }
        if (rateParsed.status !== 'quoted') {
          return { li, isQuoted: false as const, rateParsed };
        }
        const discParsed = parseOptionalPercentToken(bidLineItemDiscounts[li.id], 'Discount (%)');
        if (discParsed.status === 'invalid') {
          nextRowErrors[li.id] = discParsed.error;
        }
        const rawGstVal = bidLineItemGst[li.id];
        const gstParsed = parseOptionalPercentToken(rawGstVal, 'GST (%)');
        if (gstParsed.status === 'invalid') {
          nextRowErrors[li.id] = gstParsed.error;
        } else if (gstParsed.status !== 'value') {
          nextRowErrors[li.id] = `GST required (0–99.99) for "${li.description}".`;
        }
        const leadParsed = itemWiseWarrantyLeadTime
          ? parseOptionalNonNegativeToken(bidLineItemLeadTimes[li.id], 'Lead Time (Days)')
          : { status: 'empty' as const, value: null, explicitNa: false };
        if (itemWiseWarrantyLeadTime && leadParsed.status === 'invalid') {
          nextRowErrors[li.id] = leadParsed.error;
        }
        const warrantyParsed = itemWiseWarrantyLeadTime
          ? parseOptionalNonNegativeToken(bidLineItemWarranties[li.id], 'Warranty (Years)')
          : { status: 'empty' as const, value: null, explicitNa: false };
        if (itemWiseWarrantyLeadTime && warrantyParsed.status === 'invalid') {
          nextRowErrors[li.id] = warrantyParsed.error;
        }
        return {
          li,
          isQuoted: true as const,
          rateParsed,
          discParsed,
          gstParsed,
          leadParsed,
          warrantyParsed,
        };
      });

      if (Object.keys(nextRowErrors).length > 0) {
        setLineItemErrors(nextRowErrors);
        const firstErr = Object.values(nextRowErrors)[0];
        setSubmitModalError(firstErr);
        showToast('Validation Error', firstErr, 'warning');
        return;
      }

      const quotedRows = parsedRows.filter((r) => r.isQuoted);
      quotedLineItemCount = quotedRows.length;
      if (quotedLineItemCount === 0) {
        setSubmitModalError('Please enter a valid unit price (greater than 0) for at least one line item.');
        showToast('Validation Error', 'Enter a unit price for at least one line item.', 'warning');
        return;
      }

      // Check item-wise lead time ONLY on quoted rows (unquoted/NA rows bypass lead-time validation)
      if (itemWiseWarrantyLeadTime) {
        const missingLeadRow = quotedRows.find((r) => r.leadParsed.status !== 'value');
        if (missingLeadRow) {
          nextRowErrors[missingLeadRow.li.id] = UI_STRINGS.vendorWorkspace.leadTimeRequiredMessage;
          setLineItemErrors(nextRowErrors);
          setSubmitModalError(UI_STRINGS.vendorWorkspace.leadTimeRequiredMessage);
          showToast('Validation Error', UI_STRINGS.vendorWorkspace.leadTimeRequiredMessage, 'warning');
          return;
        }
      }

      // For partial quotes (1 <= quoted < total), fill "NA" visibly into every unquoted row.
      // Per 1A: pause once on inline Confirm & Submit if any blank/0 row was newly auto-filled.
      const isPartial = quotedLineItemCount < totalLineItemCount;
      if (isPartial) {
        parsedRows.forEach((row) => {
          if (row.isQuoted) return;
          const hadExplicitNa = row.rateParsed.status === 'unquoted' && row.rateParsed.explicitNa;
          if (!hadExplicitNa) {
            autoFilledCount += 1;
          }
          nextPrices[row.li.id] = UNQUOTED_DISPLAY_TOKEN;
          nextDiscounts[row.li.id] = UNQUOTED_DISPLAY_TOKEN;
          nextGst[row.li.id] = UNQUOTED_DISPLAY_TOKEN;
          if (itemWiseWarrantyLeadTime) {
            nextWarranties[row.li.id] = UNQUOTED_DISPLAY_TOKEN;
            nextLeadTimes[row.li.id] = UNQUOTED_DISPLAY_TOKEN;
          }
        });
        setBidLineItemPrices(nextPrices);
        setBidLineItemDiscounts(nextDiscounts);
        setBidLineItemGst(nextGst);
        if (itemWiseWarrantyLeadTime) {
          setBidLineItemWarranties(nextWarranties);
          setBidLineItemLeadTimes(nextLeadTimes);
        }
        if (autoFilledCount > 0 && !skipPartialConfirm) {
          setPendingPartialConfirm({
            quotedCount: quotedLineItemCount,
            totalCount: totalLineItemCount,
            autoFilledCount,
          });
          return;
        }
      }
      setPendingPartialConfirm(null);

      lineItemQuotes = parsedRows.map((row) => {
        if (!row.isQuoted) {
          return {
            lineItemId: row.li.id,
            itemName: row.li.description,
            quantity: row.li.quantity,
            unitPrice: null,
            discountPercent: null,
            gstPercent: null,
            taxRate: null,
            discountAmount: null,
            taxableAmount: null,
            taxAmount: null,
            gstAmount: null,
            totalPrice: null,
            leadTimeDays: null,
            warrantyYears: null,
            isQuoted: false,
          };
        }
        const price = row.rateParsed.value;
        // Discount is optional and defaults to 0% on quoted rows.
        const discOrZero = row.discParsed.status === 'value' ? row.discParsed.value : 0;
        const gstVal = row.gstParsed.status === 'value' ? row.gstParsed.value : 0;
        const math = computeQuotedLineMath(row.li.quantity, price, discOrZero, gstVal);
        const leadDays = itemWiseWarrantyLeadTime && row.leadParsed.status === 'value' ? row.leadParsed.value : undefined;
        const warrantyVal = itemWiseWarrantyLeadTime && row.warrantyParsed.status === 'value' ? row.warrantyParsed.value : undefined;
        return {
          lineItemId: row.li.id,
          itemName: row.li.description,
          quantity: row.li.quantity,
          unitPrice: price,
          totalPrice: math.lineTotal,
          isQuoted: true,
          discountPercent: discOrZero,
          discountAmount: math.lineDiscount,
          taxableAmount: math.taxableBase,
          taxRate: gstVal,
          gstPercent: gstVal,
          taxAmount: math.lineGst,
          gstAmount: math.lineGst,
          ...(leadDays !== undefined ? { leadTimeDays: leadDays } : {}),
          ...(warrantyVal !== undefined ? { warrantyYears: warrantyVal, warranty: warrantyVal } : {}),
        };
      });

      const quotedLineItems = lineItemQuotes.filter((li) => li.isQuoted !== false && li.unitPrice !== null);
      subtotal = pqRound2(quotedLineItems.reduce((sum, li) => sum + ((li.unitPrice ?? 0) * li.quantity), 0));
      discountAmount = pqRound2(quotedLineItems.reduce((sum, li) => sum + (li.discountAmount || 0), 0));
      taxableAmount = pqRound2(quotedLineItems.reduce((sum, li) => sum + (li.taxableAmount || 0), 0));
      taxAmount = pqRound2(quotedLineItems.reduce((sum, li) => sum + (li.taxAmount || 0), 0));
      gstAmount = taxAmount;
      totalPrice = pqRound2(quotedLineItems.reduce((sum, li) => sum + (li.totalPrice || 0), 0));
      discountPercent = subtotal > 0 ? pqRound2((discountAmount / subtotal) * 100) : 0;
      taxRate = taxableAmount > 0 ? pqRound2((taxAmount / taxableAmount) * 100) : 0;
      gstPercent = taxRate;
      const totalQuotedQty = quotedLineItems.reduce((sum, li) => sum + (li.quantity || 0), 0);
      unitPrice = totalQuotedQty > 0 ? pqRound2(totalPrice / totalQuotedQty) : totalPrice;
      if (!Number.isFinite(unitPrice) || !Number.isFinite(totalPrice)) {
        setSubmitModalError('The entered line-item rates produce an invalid quotation total.');
        showToast('Validation Error', 'Check the line-item quantities and rates.', 'warning');
        return;
      }
      if (itemWiseWarrantyLeadTime) {
        resolvedLeadTimeDays = Math.max(...quotedLineItems.map((li) => li.leadTimeDays ?? 0));
        const warrantyValues = quotedLineItems
          .map((li) => li.warrantyYears)
          .filter((w): w is number => typeof w === 'number' && Number.isFinite(w));
        resolvedWarrantyYears = warrantyValues.length > 0 ? Math.max(...warrantyValues) : undefined;
      } else {
        const leadTimeText = bidLeadTimeDays.trim();
        if (!leadTimeText || !Number.isFinite(Number(leadTimeText)) || Number(leadTimeText) < 0) {
          setSubmitModalError(UI_STRINGS.vendorWorkspace.leadTimeRequiredMessage);
          showToast('Validation Error', UI_STRINGS.vendorWorkspace.leadTimeRequiredMessage, 'warning');
          return;
        }
        resolvedLeadTimeDays = Number(leadTimeText);
        const warrantyText = bidWarrantyYears.trim();
        resolvedWarrantyYears =
          warrantyText !== '' && Number.isFinite(Number(warrantyText)) && Number(warrantyText) >= 0
            ? Number(warrantyText)
            : undefined;
      }
    } else {
      const price = Number(bidUnitPrice);
      if (!price || price <= 0) {
        setSubmitModalError('Please enter a valid unit price greater than 0.');
        showToast('Validation Error', 'Enter a valid unit price.', 'warning');
        return;
      }
      const disc = Number(bidDiscountPercent) || 0;
      const gst = Number(bidGstPercent) || 0;
      const quantity = rfqLineItems[0]?.quantity || 1;
      const baseTotal = round2(price * quantity);
      const discAmt = round2(baseTotal * (disc / 100));
      const taxableAmt = round2(baseTotal - discAmt);
      const gstAmt = round2(taxableAmt * (gst / 100));
      totalPrice = round2(taxableAmt + gstAmt);
      unitPrice = price;
      subtotal = baseTotal;
      discountPercent = disc;
      discountAmount = discAmt;
      taxableAmount = taxableAmt;
      taxRate = gst;
      gstPercent = gst;
      taxAmount = gstAmt;
      gstAmount = gstAmt;
      if (!Number.isFinite(totalPrice)) {
        setSubmitModalError('The entered rate produces an invalid quotation total.');
        showToast('Validation Error', 'Check the rate and quantity.', 'warning');
        return;
      }
      // Lead time is a quote term the buyer compares, so a blank value is not submitted as zero days.
      const leadTimeText = bidLeadTimeDays.trim();
      if (!leadTimeText || !Number.isFinite(Number(leadTimeText)) || Number(leadTimeText) < 0) {
        setSubmitModalError(UI_STRINGS.vendorWorkspace.leadTimeRequiredMessage);
        showToast('Validation Error', UI_STRINGS.vendorWorkspace.leadTimeRequiredMessage, 'warning');
        return;
      }
      resolvedLeadTimeDays = Number(leadTimeText);
      resolvedWarrantyYears = bidWarrantyYears.trim() ? Number(bidWarrantyYears) : undefined;
    }

    setIsSubmittingQuote(true);
    try {
      const uploadedAttachments = [...uploadedBidDocuments];
      const missingMimeType = bidDocuments.find((file) => !file.type);
      if (missingMimeType) throw new Error(`${missingMimeType.name} has an unsupported file type.`);
      for (const file of bidDocuments.slice(uploadedAttachments.length)) {
        const content = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => {
            const result = String(reader.result || '');
            const encoded = result.split(',')[1];
            if (!encoded) reject(new Error(`Could not read ${file.name}.`));
            else resolve(encoded);
          };
          reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
          reader.readAsDataURL(file);
        });
        const uploadResponse = await fetch(
          `/api/rfqs/${encodeURIComponent(biddingOn.rfqNumber)}/quote-attachments`,
          {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify({ fileName: file.name, mimeType: file.type, content }),
          }
        );
        const uploadData = await uploadResponse.json();
        if (!uploadResponse.ok || !uploadData.success || !uploadData.data) {
          throw new Error(uploadData.error || `Could not upload ${file.name}.`);
        }
        uploadedAttachments.push(uploadData.data as RFQQuoteAttachment);
        setUploadedBidDocuments([...uploadedAttachments]);
      }
      const attachments = [
        ...existingBidAttachments,
        ...uploadedAttachments.filter(
          (uploaded) => !existingBidAttachments.some((existing) => existing.id && existing.id === uploaded.id)
        ),
      ];

      const res = await fetch(`/api/rfqs/${encodeURIComponent(biddingOn.rfqNumber)}/quotes`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          currency: normalizeCurrencyCode(biddingOn.currency),
          submissionChannel: 'portal',
          isPartialQuote: hasLineItems && quotedLineItemCount < totalLineItemCount,
          isFullQuote: hasLineItems ? quotedLineItemCount === totalLineItemCount : true,
          quotedLineItemCount,
          totalLineItemCount,
          unquotedLineItemCount: Math.max(0, totalLineItemCount - quotedLineItemCount),
          unitPrice,
          totalPrice,
          ...(subtotal !== undefined && subtotal > 0 && (discountPercent > 0 || taxRate > 0) ? { subtotal } : {}),
          ...(discountPercent > 0 ? { discountPercent, discountAmount } : {}),
          ...(taxableAmount !== undefined && taxableAmount > 0 && taxableAmount !== subtotal ? { taxableAmount } : {}),
          ...(taxRate >= 0 && Number.isFinite(taxRate) ? { taxRate, gstPercent, taxAmount: taxAmount ?? 0, gstAmount: taxAmount ?? 0, taxes: taxAmount ?? 0 } : {}),
          ...(lineItemQuotes ? { lineItemQuotes } : {}),
          leadTimeDays: resolvedLeadTimeDays,
          // Omitted when the vendor leaves warranty blank, rather than sent as zero years.
          ...(resolvedWarrantyYears !== undefined ? { warrantyYears: resolvedWarrantyYears } : {}),
          paymentTerms: bidPaymentTerms,
          remarks: bidRemarks,
          ...(attachments.length ? { attachments } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        const errorMsg = data.error || (data.upgradeRequired
          ? UI_STRINGS.vendorSubscriptionModal.creditsExhaustedToastDesc
          : 'Failed to submit quotation.');
        setSubmitModalError(errorMsg);
        if (data.upgradeRequired || res.status === 403) {
          showToast(UI_STRINGS.vendorSubscriptionModal.creditsExhaustedToastTitle, errorMsg, 'warning');
          setShowUpgradeModal(true);
        } else {
          showToast('Submission Failed', errorMsg, 'warning');
        }
        return;
      }

      // The remaining balance is reloaded from the server below; nothing is decremented locally.
      if (data.data && typeof adoptCreatedRFQ === 'function') {
        adoptCreatedRFQ(data.data);
      }

      addAuditLog(
        `${myVendorName || currentUserSession?.name || 'Vendor'} submitted a quotation for ${biddingOn.rfqNumber} (Unit Price: ${unitPrice})`,
        biddingOn.rfqNumber
      );
      showToast('Quote Submitted', `Your quotation for ${biddingOn.rfqNumber} was submitted successfully. Buyer contact details are now unlocked for 50 hours.`, 'success');
      
      setBiddingOn(null);
      setBidDocuments([]);
      setUploadedBidDocuments([]);
      setExistingBidAttachments([]);
      if (typeof refreshVendorCredits === 'function') await refreshVendorCredits();
      if (typeof refreshRFQs === 'function') await refreshRFQs();
      await refreshFromDB();
      if (onSubmitSuccess) onSubmitSuccess();
    } catch (err: unknown) {
      const msg = err instanceof Error && err.message ? err.message : 'Could not submit the quote. Please check your network and try again.';
      setSubmitModalError(msg);
      showToast('Submission Failed', msg, 'warning');
    } finally {
      setIsSubmittingQuote(false);
    }
  };

  // ─── Real RFQ document download ────────────────────────────────────────
  /** Saves a blob to disk via a throwaway object URL and anchor click. */
  const triggerBlobDownload = (blob: Blob, fileName: string) => {
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(objectUrl);
  };

  const isRfqUnlocked = useCallback((rfqNumber: string) => {
    const rfq = vendorOpportunities.find((o) => o.rfqNumber === rfqNumber);
    const rfqRecord = rfqs.find((r) => r.rfqNumber === rfqNumber);
    const mode = String(rfq?.sourcingMode || rfqRecord?.sourcingMode || '').toLowerCase().trim();
    const isV0 = mode === 'mode_0' || mode === 'v0' || mode === 'version_0';

    // Mode 0 RFQs always require download/credit even for own vendors.
    // Own buyer-uploaded vendors in Mode 1/2/3 are always unlocked at 0 credits.
    if (!isV0 && isOwnBuyerRfq(rfqNumber)) return true;

    const norm = String(rfqNumber).toLowerCase();
    return (
      vendorUnlockedRfqIds.some((id) => String(id).toLowerCase() === norm) ||
      locallyUnlockedRfqIds.some((id) => String(id).toLowerCase() === norm)
    );
  }, [vendorOpportunities, rfqs, isOwnBuyerRfq, vendorUnlockedRfqIds, locallyUnlockedRfqIds]);

  const handleDownloadRfq = async (opp: VendorOpportunity) => {
    if (opp.status === 'Closed' || opp.status === 'Expired') {
      showToast('RFQ Closed', 'Closed RFQs cannot be downloaded.', 'warning');
      return;
    }
    const rfqKey = String(opp.rfqNumber || opp.id || '').toLowerCase().trim();
    if (downloadingRfqRef.current.has(rfqKey)) return;
    downloadingRfqRef.current.add(rfqKey);
    try {
      const oppMode = String(opp.sourcingMode || '').toLowerCase().trim();
      const isV0 = oppMode === 'mode_0' || oppMode === 'v0' || oppMode === 'version_0';
      const isDirect = !isV0 && isOwnBuyerRfq(opp.rfqNumber);
      const wasUnlocked = isRfqUnlocked(opp.rfqNumber);

      // G-86: Use POST /download (authoritative unlock + credit deduction); GET /email-preview is strictly read-only.
      const res = await fetch(`/api/rfqs/${encodeURIComponent(opp.rfqNumber)}/download`, {
        method: 'POST',
        headers: authHeaders(),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        const isCreditExhausted = Boolean(
          data.exhausted ||
          data.creditsExhausted ||
          (typeof data.error === 'string' &&
            /credit|allowance|quota|subscription required|upgrade required/i.test(data.error) &&
            !/permission|unauthorized|forbidden|not allowed/i.test(data.error))
        );
        if (isCreditExhausted) {
          showToast(
            'Free Credits Exhausted',
            data.error || UI_STRINGS.vendorSubscriptionModal.subscriptionRequiredToastDesc,
            'warning'
          );
          return;
        }
        if (res.status === 403 || data.unauthorized) {
          showToast(
            'Access Restricted',
            data.error || 'You do not have permission to access this RFQ.',
            'warning'
          );
          return;
        }
        throw new Error(data.error || 'Could not generate the RFQ specification.');
      }

      // The RFQ text info (BOQ, deadline, budget etc.) as a real single file per click
      const htmlBody: string = data.data?.htmlBody || '';
      triggerBlobDownload(new Blob([htmlBody], { type: 'text/html' }), `${opp.rfqNumber}-specification.html`);

      setLocallyUnlockedRfqIds((prev) => (prev.includes(opp.rfqNumber) ? prev : [...prev, opp.rfqNumber]));
      if (typeof refreshVendorCredits === 'function') await refreshVendorCredits();
      if (typeof refreshFromDB === 'function') await refreshFromDB();

      addAuditLog(
        `${myVendorName || currentUserSession?.name || 'Vendor'} downloaded RFQ specification for ${opp.rfqNumber}`,
        opp.rfqNumber
      );

      if (isDirect) {
        showToast('RFQ Downloaded', `Direct buyer invite specification for ${opp.rfqNumber} downloaded (0 credits deducted).`, 'success');
      } else if (wasUnlocked) {
        showToast('RFQ Downloaded', `RFQ specification for ${opp.rfqNumber} downloaded. Already unlocked (0 credits deducted).`, 'success');
      } else {
        showToast('RFQ Unlocked', `1 credit deducted. Quote submission is now unlocked for ${opp.rfqNumber}.`, 'success');
      }
    } catch (err: unknown) {
      showToast(
        'Download Failed',
        err instanceof Error && err.message ? err.message : 'Could not download the RFQ specification.',
        'warning'
      );
    } finally {
      downloadingRfqRef.current.delete(rfqKey);
    }
  };

  return (
    <div className="vendor-quotation-page w-full min-w-0 space-y-3 pb-10">
      {/* ═══════════════════════════════════════════════════════════════ */}
      {/* BACK BAR & QUOTATION CREDITS PILL */}
      {/* ═══════════════════════════════════════════════════════════════ */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex min-h-9 items-center gap-2 rounded-lg px-2 text-xs font-semibold text-slate-600 transition hover:bg-white/80 hover:text-blue-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-600 dark:text-gray-300 dark:hover:bg-white/5 dark:hover:text-white"
        >
          <ArrowLeft size={15} /> Back to Dashboard
        </button>

        <div className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-1.5 shadow-2xs dark:border-slate-800 dark:bg-gray-900">
          <ShieldCheck size={16} className="text-orange-600 dark:text-orange-400" />
          <span className="text-xs font-bold text-slate-500 dark:text-gray-400">Quotation Credits:</span>
          <span className="font-mono text-xs font-black text-orange-600 dark:text-orange-400">
            {typeof vendorFreeCreditsRemaining !== 'number'
              ? UI_STRINGS.vendorWorkspace.notAvailable
              : vendorSubscription === 'connect' || vendorSubscription === 'select'
              ? `${vendorFreeCreditsRemaining} Credits Left`
              : `${vendorFreeCreditsRemaining} Free Left`}
          </span>
        </div>
      </div>

      {/* ═══════════════════════════════════════════════════════════════ */}
      {/* UNIFIED 5-ITEM FILTER & METRICS ROW */}
      {/* ═══════════════════════════════════════════════════════════════ */}
      <div className="grid grid-flow-col auto-cols-[minmax(145px,1fr)] gap-2.5 overflow-x-auto pb-0.5">
        <button
          type="button"
          onClick={() => {
            setUserSelectedTab('all');
            setOpportunityStatusFilter('all');
          }}
          className={`flex h-full min-h-[46px] items-center justify-center gap-2 rounded-xl px-3 py-2.5 text-xs sm:text-[13px] font-bold whitespace-nowrap transition-all shadow-sm cursor-pointer ${
            effectiveTab === 'all' && opportunityStatusFilter !== 'open' && opportunityStatusFilter !== 'submitted'
              ? 'bg-[#1a3a8f] text-white shadow-blue-900/20 border border-[#1a3a8f]'
              : 'bg-white text-slate-700 hover:bg-slate-50 border border-slate-200 dark:bg-gray-900 dark:text-gray-300 dark:border-slate-800'
          }`}
          aria-label="All RFQs tab"
        >
          <FileText size={15} className="shrink-0" />
          <span>All RFQs</span>
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
            effectiveTab === 'all' && opportunityStatusFilter !== 'open' && opportunityStatusFilter !== 'submitted'
              ? 'bg-white/20 text-white'
              : 'bg-slate-100 text-slate-600 dark:bg-gray-800 dark:text-gray-400'
          }`}>
            {combinedEnquiries.length}
          </span>
        </button>

        <button
          type="button"
          onClick={() => {
            setUserSelectedTab('my_enquiries');
            setOpportunityStatusFilter('all');
          }}
          className={`flex h-full min-h-[46px] items-center justify-center gap-2 rounded-xl px-3 py-2.5 text-xs sm:text-[13px] font-bold whitespace-nowrap transition-all shadow-sm cursor-pointer ${
            effectiveTab === 'my_enquiries' && opportunityStatusFilter !== 'open' && opportunityStatusFilter !== 'submitted'
              ? 'bg-[#1a3a8f] text-white shadow-blue-900/20 border border-[#1a3a8f]'
              : 'bg-white text-slate-700 hover:bg-slate-50 border border-slate-200 dark:bg-gray-900 dark:text-gray-300 dark:border-slate-800'
          }`}
          aria-label="My Enquiries tab"
        >
          <Users size={15} className="shrink-0" />
          <span>My Enquiries</span>
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
            effectiveTab === 'my_enquiries' && opportunityStatusFilter !== 'open' && opportunityStatusFilter !== 'submitted'
              ? 'bg-white/20 text-white'
              : 'bg-slate-100 text-slate-600 dark:bg-gray-800 dark:text-gray-400'
          }`}>
            {myEnquiries.length}
          </span>
        </button>

        <button
          type="button"
          onClick={() => {
            setUserSelectedTab('public_enquiries');
            setOpportunityStatusFilter('all');
          }}
          className={`flex h-full min-h-[46px] items-center justify-center gap-2 rounded-xl px-3 py-2.5 text-xs sm:text-[13px] font-bold whitespace-nowrap transition-all shadow-sm cursor-pointer ${
            effectiveTab === 'public_enquiries' && opportunityStatusFilter !== 'open' && opportunityStatusFilter !== 'submitted'
              ? 'bg-[#1a3a8f] text-white shadow-blue-900/20 border border-[#1a3a8f]'
              : 'bg-white text-slate-700 hover:bg-slate-50 border border-slate-200 dark:bg-gray-900 dark:text-gray-300 dark:border-slate-800'
          }`}
          aria-label="Public Enquiries tab"
        >
          <Globe size={15} className="shrink-0" />
          <span>Public Enquiries</span>
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
            effectiveTab === 'public_enquiries' && opportunityStatusFilter !== 'open' && opportunityStatusFilter !== 'submitted'
              ? 'bg-white/20 text-white'
              : 'bg-slate-100 text-slate-600 dark:bg-gray-800 dark:text-gray-400'
          }`}>
            {publicEnquiries.length}
          </span>
        </button>

        <button
          type="button"
          onClick={() => {
            setUserSelectedTab('all');
            setOpportunityStatusFilter('open');
          }}
          className={`flex h-full min-h-[46px] items-center justify-center gap-2 rounded-xl px-3 py-2.5 text-xs sm:text-[13px] font-bold whitespace-nowrap transition-all shadow-sm cursor-pointer ${
            opportunityStatusFilter === 'open'
              ? 'bg-emerald-600 text-white shadow-emerald-900/20 border border-emerald-600'
              : 'bg-white text-emerald-700 hover:bg-emerald-50/60 border border-slate-200 dark:bg-gray-900 dark:text-emerald-400 dark:border-slate-800'
          }`}
          aria-label="Pending Quotes tab"
        >
          <Send size={15} className="shrink-0" />
          <span>Pending Quotes</span>
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
            opportunityStatusFilter === 'open'
              ? 'bg-white/20 text-white'
              : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
          }`}>
            {pendingQuotesCount}
          </span>
        </button>

        <button
          type="button"
          onClick={() => {
            setUserSelectedTab('all');
            setOpportunityStatusFilter('submitted');
          }}
          className={`flex h-full min-h-[46px] items-center justify-center gap-2 rounded-xl px-3 py-2.5 text-xs sm:text-[13px] font-bold whitespace-nowrap transition-all shadow-sm cursor-pointer ${
            opportunityStatusFilter === 'submitted'
              ? 'bg-purple-600 text-white shadow-purple-900/20 border border-purple-600'
              : 'bg-white text-purple-700 hover:bg-purple-50/60 border border-slate-200 dark:bg-gray-900 dark:text-purple-400 dark:border-slate-800'
          }`}
          aria-label="Submitted Quotes tab"
        >
          <CheckCircle2 size={15} className="shrink-0" />
          <span>Submitted Quotes</span>
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
            opportunityStatusFilter === 'submitted'
              ? 'bg-white/20 text-white'
              : 'bg-purple-50 text-purple-700 dark:bg-purple-950/60 dark:text-purple-300'
          }`}>
            {totalSubmittedCount}
          </span>
        </button>
      </div>

      {/* ═══════════════════════════════════════════════════════════════ */}
      {/* SOURCING ENQUIRIES TABLE & FILTERS CONTAINER */}
      {/* ═══════════════════════════════════════════════════════════════ */}
      <section className="rounded-2xl border border-slate-200 bg-white shadow-sm dark:border-slate-800 dark:bg-gray-900/80">
        <div className="space-y-2.5 border-b border-slate-100 p-3.5 sm:px-4 sm:py-3.5 dark:border-slate-800">
          {/* Search, Categories, Pincodes, and Status Filters */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(160px,210px)_minmax(160px,210px)_180px]">
            <label className="relative block min-w-0">
              <span className="sr-only">Search enquiries</span>
              <Search size={16} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="search"
                value={opportunitySearch}
                onChange={(event) => setOpportunitySearch(event.target.value)}
                placeholder="Search by RFQ Number, Title, or Item..."
                className="has-leading-icon h-11 w-full rounded-xl border border-slate-200 bg-slate-50 pl-10 pr-3 text-sm focus:border-blue-500 focus:bg-white dark:border-slate-700 dark:bg-gray-950 dark:focus:bg-gray-900"
                aria-label="Search enquiries"
              />
            </label>

            <label className="relative block min-w-0">
              <span className="sr-only">Filter enquiries by category</span>
              <Tag size={15} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <select
                value={selectedCategories.length === 0 ? 'all' : selectedCategories.length === 1 ? selectedCategories[0] : 'multiple'}
                onChange={(event) => {
                  const val = event.target.value;
                  if (val === 'all') {
                    setSelectedCategories([]);
                  } else {
                    setSelectedCategories([val]);
                  }
                }}
                className="h-11 w-full rounded-xl border border-slate-200 bg-slate-50 pl-9 pr-3 text-sm font-semibold text-slate-700 dark:border-slate-700 dark:bg-gray-950 dark:text-gray-200"
                aria-label="Filter enquiries by category"
              >
                <option value="all">All Categories ({availableCategories.length})</option>
                {availableCategories.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            </label>

            {/* Multi-Select Pincode Filter */}
            <div ref={pincodeDropdownRef} className="relative block min-w-0">
              <span className="sr-only">Filter enquiries by pincode</span>
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setIsPincodeDropdownOpen((prev) => !prev)}
                  className="flex h-11 w-full items-center justify-between rounded-xl border border-slate-200 bg-slate-50 pl-9 pr-3 text-sm font-semibold text-slate-700 dark:border-slate-700 dark:bg-gray-950 dark:text-gray-200"
                  aria-label="Filter enquiries by pincode"
                  aria-expanded={isPincodeDropdownOpen}
                >
                  <MapPin size={15} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                  <span className="truncate">
                    {selectedPincodes.length === 0
                      ? `All Pincodes (${availablePincodes.length})`
                      : `${selectedPincodes.length} Pincode${selectedPincodes.length === 1 ? '' : 's'}`}
                  </span>
                  <span className="text-xs text-slate-400">▾</span>
                </button>

                {/* Backwards-compatible select for programmatic testing */}
                <select
                  aria-label="Filter enquiries by pincode select"
                  value={selectedPincodes.length === 0 ? 'all' : selectedPincodes[0]}
                  onChange={(event) => {
                    const val = event.target.value;
                    if (val === 'all') {
                      setSelectedPincodes([]);
                    } else {
                      setSelectedPincodes([val]);
                    }
                  }}
                  className="sr-only"
                  tabIndex={-1}
                >
                  <option value="all">All Pincodes</option>
                  {availablePincodes.map((pin) => (
                    <option key={pin} value={pin}>
                      {pin}
                    </option>
                  ))}
                </select>
              </div>

              {isPincodeDropdownOpen && (
                <div className="absolute right-0 top-full z-40 mt-1 max-h-60 w-56 overflow-y-auto rounded-xl border border-slate-200 bg-white p-2.5 shadow-xl dark:border-slate-700 dark:bg-gray-900">
                  <div className="mb-2 flex items-center justify-between border-b border-slate-100 pb-1.5 text-xs dark:border-slate-800">
                    <span className="font-bold text-slate-700 dark:text-gray-300">Select Pincodes</span>
                    {selectedPincodes.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setSelectedPincodes([])}
                        className="text-[11px] font-bold text-blue-600 hover:underline dark:text-cyan-400"
                      >
                        Clear All
                      </button>
                    )}
                  </div>
                  {availablePincodes.length === 0 ? (
                    <p className="py-2 text-center text-xs text-slate-400">No pincodes found</p>
                  ) : (
                    <div className="space-y-1">
                      {availablePincodes.map((pin) => {
                        const isChecked = selectedPincodes.includes(pin);
                        return (
                          <label
                            key={pin}
                            className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:text-gray-300 dark:hover:bg-gray-800"
                          >
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setSelectedPincodes((prev) => [...prev, pin]);
                                } else {
                                  setSelectedPincodes((prev) => prev.filter((p) => p !== pin));
                                }
                              }}
                              className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                            />
                            <span>{pin}</span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>

            <label className="relative block min-w-0">
              <span className="sr-only">Filter enquiries by status</span>
              <Filter size={15} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <select
                value={opportunityStatusFilter}
                onChange={(event) => setOpportunityStatusFilter(event.target.value as typeof opportunityStatusFilter)}
                className="h-11 w-full rounded-xl border border-slate-200 bg-slate-50 pl-9 pr-3 text-sm font-semibold text-slate-700 dark:border-slate-700 dark:bg-gray-950 dark:text-gray-200"
                aria-label="Filter enquiries by status"
              >
                <option value="all">{UI_STRINGS.vendorQuotationPage?.allEnquiries || 'All Status'}</option>
                <option value="direct">{UI_STRINGS.vendorQuotationPage?.directClientEnquiries || 'Direct Client'}</option>
                <option value="open">{UI_STRINGS.vendorQuotationPage?.awaitingYourQuote || 'Open'}</option>
                <option value="submitted">{UI_STRINGS.vendorQuotationPage?.quoteSubmitted || 'Submitted'}</option>
                <option value="closed">{UI_STRINGS.vendorQuotationPage?.closedEnquiries || 'Closed'}</option>
              </select>
            </label>
          </div>

          {selectedPincodes.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <span className="text-[11px] font-bold text-slate-500 dark:text-gray-400">Selected Pincodes:</span>
              {selectedPincodes.map((pin) => (
                <span
                  key={pin}
                  className="inline-flex items-center gap-1 rounded-md bg-indigo-50 px-2 py-0.5 text-xs font-semibold text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300"
                >
                  PIN: {pin}
                  <button
                    type="button"
                    onClick={() => setSelectedPincodes((prev) => prev.filter((p) => p !== pin))}
                    className="hover:text-indigo-900 dark:hover:text-white"
                    aria-label={`Remove filter for pincode ${pin}`}
                  >
                    ×
                  </button>
                </span>
              ))}
              <button
                type="button"
                onClick={() => setSelectedPincodes([])}
                className="ml-1 text-xs font-bold text-blue-600 hover:underline dark:text-cyan-400"
              >
                Clear Pincodes
              </button>
            </div>
          )}

          <p aria-live="polite" className="text-xs font-medium text-slate-500 dark:text-gray-400">
            Showing <span className="font-bold text-slate-700 dark:text-gray-200">{filteredOpportunities.length}</span> of {totalReceivedCount} enquiries
            {selectedCategories.length > 0 && (
              <span className="ml-1 text-blue-600 dark:text-blue-400 font-semibold">
                (Filtered by {selectedCategories.length} categor{selectedCategories.length === 1 ? 'y' : 'ies'})
              </span>
            )}
            {selectedPincodes.length > 0 && (
              <span className="ml-1 text-indigo-600 dark:text-indigo-400 font-semibold">
                (Filtered by {selectedPincodes.length} pincode{selectedPincodes.length === 1 ? '' : 's'})
              </span>
            )}
          </p>
        </div>

        {filteredOpportunities.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-5 py-12 text-center">
            <div className="rounded-full bg-slate-100 p-3 text-slate-500 dark:bg-slate-800 dark:text-gray-400"><Search size={20} /></div>
            <p className="text-sm font-bold text-slate-700 dark:text-gray-200">
              {vendorOpportunities.length === 0 ? 'No enquiries yet' : 'No matching enquiries'}
            </p>
            <p className="max-w-sm text-xs leading-relaxed text-slate-500 dark:text-gray-400">
              {vendorOpportunities.length === 0
                ? 'New sourcing requests from buyers will appear here.'
                : selectedCategories.length > 0
                ? 'No RFQs match the selected category filter. Try clearing or selecting different categories.'
                : 'Try another search term or choose a different status filter.'}
            </p>
            {vendorOpportunities.length > 0 && (opportunitySearch || opportunityStatusFilter !== 'all' || selectedCategories.length > 0 || selectedPincodes.length > 0) && (
              <button
                type="button"
                onClick={() => { setOpportunitySearch(''); setOpportunityStatusFilter('all'); setSelectedCategories([]); setSelectedPincodes([]); setUserSelectedTab('all'); }}
                className="mt-1 text-xs font-bold text-blue-700 hover:underline dark:text-cyan-300"
              >
                Clear search and filters
              </button>
            )}
          </div>
        ) : (
          <div>
            {/* Top Horizontal Scrollbar directly above the table header row */}
            <div className="flex items-stretch w-full border-b border-slate-200 dark:border-gray-800 bg-slate-50/70 dark:bg-gray-800/50">
              <div
                ref={topScrollRef}
                data-testid="bid-quotes-top-scroller"
                onScroll={handleTopScroll}
                className="w-full flex-1 min-w-0 overflow-x-scroll overflow-y-hidden vendor-directory-table-scroll focus:outline-none"
                style={{ height: '14px', overflowX: 'scroll' }}
                tabIndex={-1}
                aria-hidden="true"
              >
                <div style={{ width: `${Math.max(tableScrollWidth, 0)}px`, minWidth: '100%', height: '1px' }} />
              </div>
              {hasVerticalOverflow && (
                <div
                  className="w-[14px] shrink-0 border-l border-slate-200 dark:border-gray-800 vendor-directory-firefox-corner"
                  style={{ height: '14px' }}
                  aria-hidden="true"
                />
              )}
            </div>

            <div className="flex items-stretch w-full">
            <div
              ref={tableContainerRef}
              onScroll={handleTableScroll}
              data-testid="bid-quotes-table-container"
              className="flex-1 min-w-0 max-h-[calc(100vh-280px)] overflow-x-auto overflow-y-auto vendor-directory-main-scroll"
            >
              <table ref={tableRef} className="w-max min-w-full text-left text-xs border-collapse">
                <thead className="sticky top-0 z-20 bg-slate-50 dark:bg-gray-950">
                  <tr className="border-b border-slate-200 bg-slate-50 dark:border-gray-800 dark:bg-gray-950 text-slate-600 dark:text-gray-300 uppercase tracking-wider text-[10px] font-extrabold">
                    <th className="py-3 px-3 text-center min-w-12 whitespace-nowrap">S.No</th>
                    <th className="py-3 px-3 min-w-36 whitespace-nowrap">RFQ Number</th>
                    <th className="py-3 px-3 min-w-72 whitespace-nowrap">Requirement / Title</th>
                    <th className="py-3 px-3 min-w-28 whitespace-nowrap">Buyer</th>
                    <th className="py-3 px-3 min-w-32 whitespace-nowrap">Category</th>
                    <th className="py-3 px-3 text-center min-w-32 whitespace-nowrap">Deadline</th>
                    <th className="py-3 px-3 min-w-28 whitespace-nowrap">Your Bid</th>
                    <th className="py-3 px-3 text-center min-w-36 whitespace-nowrap">Clarifications</th>
                    <th className="py-3 px-3 text-center min-w-24 whitespace-nowrap">Status</th>
                    <th className="py-3 px-3 text-center min-w-24 whitespace-nowrap">View</th>
                    <th className="py-3 px-3 text-center min-w-28 whitespace-nowrap">Download RFQ</th>
                    <th className="sticky right-0 top-0 z-30 py-3 px-3 text-right min-w-36 whitespace-nowrap bg-slate-50 dark:bg-gray-950 border-l border-slate-200/80 dark:border-gray-800">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-gray-800 text-[11px]">
                  {paginatedOpportunities.map((opp, idx) => {
                    const quote = submittedQuotes.find((q) => q.rfqNumber === opp.rfqNumber);
                    const rfqRecord = rfqs.find((rfq) => rfq.rfqNumber === opp.rfqNumber);
                    const allItemDetails = rfqRecord?.extractedEntities?.length
                      ? rfqRecord.extractedEntities
                      : opp.lineItems.map((item) => ({
                        id: item.id,
                        itemName: item.description,
                        quantity: item.quantity,
                        unit: '',
                      }));
                    const itemDetails = allItemDetails.slice(0, 1);
                    const additionalItemCount = Math.max(0, allItemDetails.length - itemDetails.length);
                    const firstItem = allItemDetails[0];
                    const ownInquiries = (rfqRecord?.inquiries || []).filter((inquiry) =>
                      (!!myVendorId && inquiry.vendorId === myVendorId) ||
                      (!!currentUserSession?.email && inquiry.vendorEmail?.toLowerCase() === currentUserSession.email.toLowerCase()) ||
                      (!!myVendorName && inquiry.vendorName?.toLowerCase().trim() === myVendorName.toLowerCase().trim())
                    );
                    const latestInquiry = ownInquiries.reduce<(typeof ownInquiries)[number] | null>(
                      (latest, inquiry) => !latest || new Date(inquiry.createdAt).getTime() > new Date(latest.createdAt).getTime() ? inquiry : latest,
                      null
                    );
                    const parentCompany = getParentCompany(opp.buyer);
                    const oppMode = String(opp.sourcingMode || rfqRecord?.sourcingMode || '').toLowerCase().trim();
                    const isOppPublic = oppMode === 'mode_0' || oppMode === 'v0' || oppMode === 'version_0' || oppMode === 'mode_3' || oppMode === 'v3' || oppMode === 'version_3' || Boolean((opp as any)?.isPublic || (rfqRecord as any)?.isPublic);
                    const isDirectBuyer = !isOppPublic && isOwnBuyerRfq(opp.rfqNumber);
                    const isLocked = isRfqLockedForVendor(opp.rfqNumber);
                    
                    const isQuoteSubmitted = !!quote || opp.status === 'submitted';
                    const quoteSubmittedAt = quote?.submittedAt || null;
                    const isAwardedToViewer = isRfqAwardedToVendor({
                      awardedVendorId: (rfqRecord as any)?.awardedVendorId,
                      awardedVendor: (rfqRecord as any)?.awardedVendor,
                      quotes: quote ? [quote as any] : [],
                      vendorId: myVendorId,
                      email: currentUserSession?.email,
                      vendorName: myVendorName,
                    });
                    const explicitBuyerHidden =
                      opp.buyerDetailsHidden === true ||
                      (rfqRecord as { buyerDetailsHidden?: boolean } | undefined)?.buyerDetailsHidden === true
                        ? true
                        : opp.buyerDetailsHidden === false ||
                          (rfqRecord as { buyerDetailsHidden?: boolean } | undefined)?.buyerDetailsHidden === false
                        ? false
                        : undefined;
                    const buyerVisibility = resolveVendorBuyerVisibility({
                      buyerDetailsHidden: explicitBuyerHidden,
                      quotes: quote ? [quote] : [],
                      isDirectBuyer,
                      sourcingMode: opp.sourcingMode ?? rfqRecord?.sourcingMode,
                      isAwarded: isAwardedToViewer,
                      isSubmittedOverride: isQuoteSubmitted,
                      submittedAtOverride: quoteSubmittedAt,
                    });
                    const isBuyerProtected =
                      explicitBuyerHidden === true || buyerVisibility.hasElapsed50h || buyerVisibility.isBuyerHidden;
                    const canViewBuyerDetails = buyerVisibility.canViewBuyerDetails;

                    const buyerCompanyName = (rfqRecord as any)?.buyerCompany || (rfqRecord as any)?.buyerAccountName || (opp.buyer && opp.buyer !== 'Procucev' ? opp.buyer : '') || opp.buyer || parentCompany || 'Inviting Buyer';
                    const buyerCompanyLogo = (rfqRecord as any)?.buyerLogo || (rfqRecord as any)?.buyerCompanyLogo || null;
                    const isConcluded = opp.status === 'Closed' || opp.status === 'Expired' || quote?.status === 'PO Generated' || (rfqRecord as any)?.poFinalised;
                    const isUnlocked = isRfqUnlocked(opp.rfqNumber);

                    return (
                      <tr
                        key={opp.rfqNumber}
                        className={`transition-colors hover:bg-slate-50/80 dark:hover:bg-gray-850/40 ${
                          isDirectBuyer ? 'bg-blue-50/20 dark:bg-blue-950/10' : ''
                        }`}
                      >
                        {/* 1. S.No */}
                        <td data-label="S.No" className="py-3 px-3 min-w-12 text-center font-bold text-slate-500">
                          {startIdx + idx + 1}
                        </td>

                        {/* 2. RFQ Number */}
                        <td data-label="RFQ Number" className="py-3 px-3 min-w-36 font-mono font-bold text-slate-900 dark:text-white">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <button
                              type="button"
                              onClick={() => router.push(`/vendor/rfq-details?rfq=${encodeURIComponent(opp.rfqNumber)}`)}
                              className="font-mono font-bold text-blue-600 hover:text-blue-800 hover:underline dark:text-blue-400"
                              title="View RFQ Specification"
                            >
                              {opp.rfqNumber}
                            </button>
                            {isDirectBuyer && (
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-bold bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                                {UI_STRINGS.vendorQuotationPage?.directClientBadge || 'Direct Client'}
                              </span>
                            )}
                          </div>
                        </td>

                        {/* 3. Requirement / Title */}
                        <td data-label="Requirement / Title" className="py-3 px-3 min-w-72 max-w-[320px]">
                          <div
                            className="font-bold text-slate-900 dark:text-gray-100 truncate whitespace-nowrap"
                            title={(opp.title || '').replace(/\bV[0-3]\b\s*·?\s*/gi, '')}
                          >
                            {(opp.title || '').replace(/\bV[0-3]\b\s*·?\s*/gi, '')}
                          </div>
                          {Boolean(opp.deliveryLocation || rfqRecord?.deliveryLocation) && (() => {
                            const locationText = (opp.deliveryLocation || rfqRecord?.deliveryLocation || '').split('/')[0];
                            return (
                              <div
                                className="text-[10px] text-slate-400 mt-0.5 truncate whitespace-nowrap"
                                title={locationText}
                              >
                                📍 {locationText}
                              </div>
                            );
                          })()}
                          {itemDetails.length > 0 && (
                            <ul className="mt-1 space-y-0.5 text-[10px] text-slate-600 dark:text-gray-300">
                              {itemDetails.map((item) => {
                                const itemLineText = `${item.itemName}${item.quantity > 0 ? ` · ${item.quantity}${item.unit ? ` ${item.unit}` : ''}` : ''}`;
                                return (
                                  <li
                                    key={item.id}
                                    className="truncate whitespace-nowrap"
                                    title={itemLineText}
                                  >
                                    {itemLineText}
                                  </li>
                                );
                              })}
                              {additionalItemCount > 0 && (
                                <li className="truncate whitespace-nowrap">
                                  +{additionalItemCount} more item{additionalItemCount === 1 ? '' : 's'}
                                </li>
                              )}
                            </ul>
                          )}
                        </td>

                        {/* 4. Buyer */}
                        <td data-label="Buyer" className="py-3 px-3 min-w-28">
                          {canViewBuyerDetails ? (
                            <div className="flex items-center gap-2">
                              {buyerCompanyLogo ? (
                                <img
                                  src={buyerCompanyLogo}
                                  alt={buyerCompanyName}
                                  className="w-6 h-6 rounded object-contain bg-slate-50 dark:bg-gray-800 border border-slate-200 dark:border-gray-700 shrink-0"
                                  onError={(e) => { (e.currentTarget as HTMLElement).style.display = 'none'; }}
                                />
                              ) : (
                                <div className="w-6 h-6 rounded bg-indigo-100 dark:bg-indigo-900/50 text-indigo-700 dark:text-indigo-300 flex items-center justify-center text-[10px] font-bold shrink-0">
                                  {buyerCompanyName ? buyerCompanyName.charAt(0).toUpperCase() : <Building size={12} />}
                                </div>
                              )}
                              <span className="font-semibold text-slate-800 dark:text-gray-200 truncate max-w-[120px]" title={buyerCompanyName}>
                                {buyerCompanyName}
                              </span>
                            </div>
                          ) : isBuyerProtected ? (
                            <div className="flex items-center gap-1.5 text-amber-600 dark:text-amber-400">
                              <span className="font-semibold text-xs text-slate-500 dark:text-gray-400 italic">
                                Protected
                              </span>
                              <span
                                className="p-1 rounded-md bg-amber-50 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400 cursor-help inline-flex items-center"
                                title={
                                  buyerVisibility.hasElapsed50h
                                    ? 'The 50-hour post-submission buyer visibility window has elapsed.'
                                    : 'Buyer details are protected until you submit a quotation.'
                                }
                              >
                                <Lock size={11} />
                              </span>
                            </div>
                          ) : (
                            <div className="flex items-center gap-2">
                              <div className="w-6 h-6 rounded bg-[#1a3a8f] text-white flex items-center justify-center text-[10px] font-bold shrink-0">
                                P
                              </div>
                              <span className="font-semibold text-slate-700 dark:text-gray-300">
                                Procucev
                              </span>
                            </div>
                          )}
                        </td>

                        {/* 5. Category */}
                        <td data-label="Category" className="py-3 px-3 min-w-32">
                          <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-100 text-slate-700 dark:bg-gray-800 dark:text-gray-300">
                            {resolveOpportunityCategory(opp) || 'General'}
                          </span>
                        </td>

                        {/* 6. Deadline */}
                        <td data-label="Deadline" className="py-3 px-3 min-w-32 text-center whitespace-nowrap">
                          <div className="inline-flex items-center gap-1 text-slate-700 dark:text-gray-300 font-mono text-[11px]">
                            <Calendar size={12} className="text-amber-600" />
                            <span>{opp.deadline ? opp.deadline.split('T')[0] : '—'}</span>
                          </div>
                        </td>

                        {/* 7. Your Bid */}
                        <td data-label="Your Bid" className="py-3 px-3 min-w-28">
                          {quote ? (
                            <div className="space-y-1">
                              <span className="font-bold text-slate-800 dark:text-gray-200">
                                {quote.totalPrice !== null ? formatCurrency(quote.totalPrice, rfqRecord?.currency || quote.currency) : '—'}
                              </span>
                              <span className="mt-0.5 block text-[10px] text-slate-500 dark:text-gray-400">
                                {quote.submissionMethod} · {quote.submittedDate}
                              </span>
                              {Array.isArray(quote.attachments) && quote.attachments.length > 0 && (
                                <div className="flex flex-wrap gap-1 pt-0.5">
                                  {quote.attachments.map((att: RFQQuoteAttachment, attIdx: number) => (
                                    <QuoteAttachmentLink
                                      key={att.id || attIdx}
                                      rfqId={rfqRecord?.id || opp.rfqNumber}
                                      attachment={att}
                                    />
                                  ))}
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="text-slate-400">No bid submitted</span>
                          )}
                        </td>

                        {/* 9. Clarifications */}
                        <td data-label="Clarifications" className="py-3 px-3 min-w-36 text-center">
                          <div className="flex flex-col items-center gap-1">
                            {ownInquiries.length > 0 ? (
                              <span className="text-[10px] font-semibold text-slate-700 dark:text-gray-200">
                                {ownInquiries.length} sent · {latestInquiry?.status === 'answered' ? 'Buyer replied' : 'Awaiting reply'}
                              </span>
                            ) : (
                              <span className="text-[10px] text-slate-400">None sent</span>
                            )}
                            {latestInquiry?.reply && (
                              <span className="max-w-[180px] truncate text-[10px] text-slate-500 dark:text-gray-400" title={latestInquiry.reply}>
                                Latest reply: {latestInquiry.reply}
                              </span>
                            )}
                            {opp.status !== 'Closed' && opp.status !== 'Expired' && (
                              <button
                                type="button"
                                onClick={() => openInquiryModal(opp)}
                                className="btn btn-secondary btn-xs py-0.5 px-2 inline-flex items-center gap-1 text-[10px] font-semibold border border-slate-200 hover:bg-slate-50 dark:border-slate-700 text-slate-700 dark:text-gray-300"
                                title="Ask Clarification / View Thread"
                                aria-label="Clarify"
                              >
                                <MessageSquare size={11} className="text-slate-500" />
                                <span>Clarify</span>
                              </button>
                            )}
                          </div>
                        </td>

                        {/* 10. Status */}
                        <td data-label="Status" className="py-3 px-3 min-w-24 text-center whitespace-nowrap">
                          {opp.status === 'Closed' || opp.status === 'Expired' ? (
                            <span className="inline-flex items-center gap-1 text-slate-500 font-semibold text-[11px]">
                              <span className="h-2 w-2 rounded-full bg-slate-400"></span> Closed
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 font-semibold text-[11px]">
                              <span className="h-2 w-2 rounded-full bg-blue-600"></span> Open
                            </span>
                          )}
                        </td>

                        {/* 10. View */}
                        <td data-label="View" className="py-3 px-3 min-w-24 text-center whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => router.push(`/vendor/rfq-details?rfq=${encodeURIComponent(opp.rfqNumber)}`)}
                            className="btn btn-secondary btn-xs py-1 px-2.5 inline-flex items-center gap-1 text-[11px] font-bold border border-slate-200 hover:bg-slate-50 dark:border-slate-700"
                            title="View Full RFQ Details"
                            aria-label="View Details"
                          >
                            <Eye size={12} className="text-blue-600" />
                            <span>View</span>
                          </button>
                        </td>

                        {/* 12. Download RFQ */}
                        <td data-label="Download RFQ" className="py-3 px-3 min-w-28 text-center whitespace-nowrap">
                          <button
                            type="button"
                            disabled={opp.status === 'Closed' || opp.status === 'Expired'}
                            onClick={() => {
                              if (opp.status === 'Closed' || opp.status === 'Expired') return;
                              if (isLocked) {
                                setShowUpgradeModal(true);
                                showToast(
                                  UI_STRINGS.vendorSubscriptionModal.subscriptionRequiredToastTitle,
                                  UI_STRINGS.vendorSubscriptionModal.subscriptionRequiredToastDesc,
                                  'warning'
                                );
                              } else {
                                handleDownloadRfq(opp);
                              }
                            }}
                            className={`btn btn-secondary btn-xs py-1 px-2.5 inline-flex items-center gap-1 text-[11px] font-bold whitespace-nowrap shrink-0 border border-slate-200 dark:border-slate-700 ${
                              opp.status === 'Closed' || opp.status === 'Expired'
                                ? 'opacity-40 cursor-not-allowed'
                                : 'hover:bg-slate-50'
                            }`}
                            title={
                              opp.status === 'Closed' || opp.status === 'Expired'
                                ? 'Closed RFQs cannot be downloaded'
                                : 'Download RFQ Specification'
                            }
                            aria-label="Download RFQ"
                          >
                            <Download size={12} className="text-blue-600 shrink-0" />
                            <span>Download</span>
                          </button>
                        </td>

                        {/* 13. Action */}
                        <td data-label="Action" className="sticky right-0 z-10 py-3 px-3 min-w-36 text-right whitespace-nowrap bg-white dark:bg-gray-900 border-l border-slate-200/80 dark:border-gray-800">
                          {(opp.status === 'Closed' || opp.status === 'Expired') ? (
                            <span className="px-2 py-0.5 rounded text-[9px] font-bold bg-slate-100 dark:bg-gray-800 text-slate-500 border border-slate-200 dark:border-gray-700">
                              🔒 RFQ Closed
                            </span>
                          ) : isQuoteSubmitted ? (
                            <div className="flex items-center justify-end gap-1.5">
                              {quote?.status === 'PO Generated' || (rfqRecord as any)?.poFinalised ? (
                                <span className="px-2 py-0.5 rounded text-[10px] font-black uppercase tracking-wide bg-purple-50 dark:bg-purple-950/40 text-purple-700 dark:text-purple-300 border border-purple-200">
                                  PO Generated
                                </span>
                              ) : isConcluded ? (
                                <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300 border border-emerald-250">
                                  Bid Submitted
                                </span>
                              ) : (() => {
                                const completeness = resolveSubmittedQuoteCompleteness(quote, rfqRecord);
                                const isPartial = completeness.isPartialQuote;
                                const quotedCount = completeness.quotedLineItemCount;
                                const totalCount = completeness.totalLineItemCount;
                                return (
                                  <div className="flex flex-col items-stretch sm:items-center gap-1 whitespace-nowrap">
                                    {isPartial ? (
                                      <span className="px-2 py-0.5 rounded text-[10px] leading-tight font-bold bg-amber-50 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300 border border-amber-300 dark:border-amber-700 text-center">
                                        Partial Quote ({quotedCount}/{totalCount} quoted) — Did not submit all line items
                                      </span>
                                    ) : (
                                      <span className="px-2 py-0.5 rounded text-[10px] leading-tight font-bold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300 border border-emerald-250 text-center">
                                        {totalCount > 0 ? `All ${quotedCount}/${totalCount} line items quoted` : 'Quote Submitted'}
                                      </span>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => openBidForm(opp)}
                                      className={`btn btn-primary ${isPartial ? 'bg-amber-600 hover:bg-amber-700' : 'bg-indigo-600 hover:bg-indigo-700'} text-white text-xs font-bold py-1 px-2.5 rounded-xl inline-flex items-center justify-center gap-1.5 shadow-sm whitespace-nowrap`}
                                      title={isPartial ? 'Edit and resubmit all line items to qualify for overall L1/L2/L3 ranking' : 'Edit and resubmit your quotation'}
                                      aria-label={isPartial ? 'Edit & Resubmit All Line Items' : 'Edit & Resubmit Quotation'}
                                    >
                                      <RefreshCw size={11} />
                                      <span>{isPartial ? 'Edit & Resubmit All Line Items' : 'Edit & Resubmit Quotation'}</span>
                                    </button>
                                    {isPartial && (
                                      <span className="text-[9px] text-amber-700 dark:text-amber-400 text-center">
                                        Edit and resubmit all line items to qualify for overall L1/L2/L3 ranking.
                                      </span>
                                    )}
                                  </div>
                                );
                              })()}
                            </div>
                          ) : isLocked ? (
                            <div className="flex items-center justify-end gap-1.5">
                              <span className="text-amber-500 font-bold text-[10px]">🔒 Premium Locked</span>
                              <button
                                type="button"
                                onClick={() => setShowUpgradeModal(true)}
                                className="btn btn-amber btn-xs min-h-8 py-1 px-2 inline-flex items-center gap-1 text-[10px] font-bold"
                                title="Upgrade subscription to quote"
                              >
                                {UI_STRINGS.vendorSubscriptionModal?.upgradeAction || 'Upgrade'}
                              </button>
                            </div>
                          ) : !isDirectBuyer && !isUnlocked ? (
                            <div className="flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                disabled
                                className="btn btn-emerald text-white text-xs font-bold py-1.5 px-3 rounded-xl inline-flex items-center gap-1.5 opacity-50 cursor-not-allowed shadow-none"
                                title="Download RFQ specification first to unlock quote submission"
                                aria-label="Submit Quote"
                              >
                                <Send size={11} />
                                <span>Submit Quote</span>
                              </button>
                            </div>
                          ) : (
                            <div className="flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => openBidForm(opp)}
                                className="btn btn-emerald bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold py-1.5 px-3 rounded-xl inline-flex items-center gap-1.5 shadow-sm transition hover:shadow-md"
                                title="Available to Bid: Click to submit your quotation"
                                aria-label="Submit Quote"
                              >
                                <Send size={11} />
                                <span>Submit Quote</span>
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {hasVerticalOverflow && (
              <div
                ref={verticalScrollRef}
                data-testid="bid-quotes-vertical-scroller"
                onScroll={handleVerticalScroll}
                className="w-[14px] shrink-0 max-h-[calc(100vh-280px)] border-l border-slate-200 dark:border-gray-800 bg-slate-50/50 dark:bg-gray-800/50 vendor-directory-table-scroll vendor-directory-firefox-vscroll focus:outline-none"
                tabIndex={-1}
                aria-hidden="true"
              >
                <div style={{ width: '1px', height: `${tableScrollHeight}px` }} />
              </div>
            )}
            </div>

            {/* ═══════════════════════════════════════════════════════════════ */}
            {/* TABLE PAGINATION BAR */}
            {/* ═══════════════════════════════════════════════════════════════ */}
            <Pagination
              currentPage={safeCurrentPage}
              totalItems={totalFilteredCount}
              pageSize={pageSize}
              onPageChange={setCurrentPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setCurrentPage(1);
              }}
              itemLabel="items"
            />
          </div>
        )}
      </section>

      {/* ═══════════════════════════════════════════════════════════════ */}
      {/* INQUIRY / CLARIFICATION MODAL */}
      {/* ═══════════════════════════════════════════════════════════════ */}
      {inquiryModal && (
        <div
          onClick={createBackdropClickHandler(setInquiryModal, null)}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in"
        >
          <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-2xl p-6 max-w-md w-full shadow-2xl space-y-4 text-xs text-slate-800 dark:text-gray-200 animate-scale-up">
            <div className="flex items-start justify-between pb-3 border-b border-slate-100 dark:border-gray-800">
              <div className="flex items-center gap-2">
                <div className="p-2 rounded-xl bg-blue-50 dark:bg-blue-950/70 text-blue-600 dark:text-blue-400">
                  <MessageSquare size={18} />
                </div>
                <div>
                  <h3 className="font-extrabold text-sm text-slate-900 dark:text-white">Raise Issue / Clarification</h3>
                  <span className="text-[10px] text-slate-400 mono">{inquiryModal.rfqNumber}</span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setInquiryModal(null)}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-white"
              >
                <X size={16} />
              </button>
            </div>

            <div className="space-y-3">
              {(() => {
                const strippedModalId = inquiryModal.id ? inquiryModal.id.replace(/^opp-/, '') : '';
                const rfqRecord = rfqs.find(
                  (r) =>
                    r.rfqNumber === inquiryModal.rfqNumber ||
                    r.id === inquiryModal.id ||
                    (Boolean(strippedModalId) && r.id === strippedModalId)
                );
                const rawInquiries = rfqRecord?.inquiries || [];
                const myInquiries = rawInquiries.filter(
                  (inq: any) =>
                    !inq.vendorEmail ||
                    !currentUserSession?.email ||
                    inq.vendorEmail.toLowerCase() === currentUserSession?.email.toLowerCase() ||
                    inq.vendorName === (myVendorName || currentUserSession?.name)
                );

                const messages = (myInquiries.length > 0 ? myInquiries : rawInquiries).flatMap((inq: any) => {
                  if (Array.isArray(inq.messages) && inq.messages.length > 0) {
                    return inq.messages;
                  }
                  return [
                    ...(inq.message
                      ? [
                          {
                            id: `msg-${inq.id}-vendor`,
                            senderRole: 'vendor' as const,
                            senderName: inq.vendorName || 'You',
                            message: inq.message,
                            timestamp: inq.createdAt || null,
                          },
                        ]
                      : []),
                    ...(inq.reply
                      ? [
                          {
                            id: `msg-${inq.id}-buyer`,
                            senderRole: 'buyer' as const,
                            senderName: inq.repliedBy || '',
                            message: inq.reply,
                            timestamp: inq.repliedAt || inq.createdAt || null,
                          },
                        ]
                      : []),
                  ];
                }).sort((a: any, b: any) => messageSortTime(a.timestamp) - messageSortTime(b.timestamp));

                return (
                  <div className="space-y-3">
                    <div className="space-y-2.5 max-h-64 overflow-y-auto p-3 rounded-xl bg-slate-50 dark:bg-gray-950/60 border border-slate-200 dark:border-gray-800">
                      {messages.length === 0 ? (
                        <div className="text-center py-4 space-y-1 text-slate-400">
                          <MessageSquare size={20} className="mx-auto opacity-50 text-blue-500" />
                          <p className="text-xs font-semibold text-slate-700 dark:text-gray-300">No questions asked yet</p>
                          <p className="text-[10px]">Submit your first clarification below to start the direct thread with the buyer.</p>
                        </div>
                      ) : (
                        messages.map((msg: any, idx: number) => {
                          const isVendorMsg = msg.senderRole === 'vendor';
                          return (
                            <div
                              key={msg.id || idx}
                              className={`flex flex-col ${isVendorMsg ? 'items-end' : 'items-start'} space-y-1`}
                            >
                              <div className="flex items-center gap-1 text-[9px] text-slate-400 px-1">
                                <span className="font-bold text-slate-600 dark:text-gray-300">
                                  {isVendorMsg
                                    ? (msg.senderName ? `${msg.senderName} (You)` : 'You')
                                    : (msg.senderName ? `${msg.senderName} (Buyer)` : 'Buyer')}
                                </span>
                                <span>•</span>
                                <span className="mono">
                                  {msg.timestamp ? new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—'}
                                </span>
                              </div>
                              <div
                                className={`p-2.5 rounded-xl text-xs leading-relaxed max-w-[85%] whitespace-pre-wrap break-words shadow-xs ${
                                  isVendorMsg
                                    ? 'bg-blue-600 text-white rounded-tr-xs'
                                    : 'bg-white dark:bg-gray-850 border border-slate-200 dark:border-gray-700 text-slate-900 dark:text-white rounded-tl-xs'
                                }`}
                              >
                                {msg.message}
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>

                    <div>
                      <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                        Ask Question / Technical Clarification
                      </label>
                      <textarea
                        rows={2}
                        value={inquiryMessage}
                        onChange={(e) => setInquiryMessage(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            handleSendInquiry();
                          }
                        }}
                        disabled={isInquiring}
                        placeholder="Type your question regarding specs, drawings, delivery, or terms... (Enter to send)"
                        className="w-full p-2.5 rounded-xl border border-slate-200 dark:border-gray-700 text-xs bg-white dark:bg-gray-950 text-slate-900 dark:text-white resize-none focus:outline-none focus:ring-1 focus:ring-blue-500"
                      />
                    </div>
                  </div>
                );
              })()}

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-gray-800">
                <button type="button" onClick={() => setInquiryModal(null)} className="btn btn-ghost btn-sm">
                  Close
                </button>
                <button
                  type="button"
                  onClick={handleSendInquiry}
                  disabled={isInquiring || !inquiryMessage.trim()}
                  className="btn btn-primary btn-sm px-4 font-bold inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  <Send size={12} />
                  <span>{isInquiring ? 'Sending...' : 'Send Clarification'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}



      {/* ═══════════════════════════════════════════════════════════════ */}
      {/* BID / QUOTE SUBMISSION MODAL */}
      {/* ═══════════════════════════════════════════════════════════════ */}
      {biddingOn && (
        <div
          onClick={createBackdropClickHandler(closeBidForm)}
          className={`fixed inset-0 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm animate-fade-in ${
            isBidModalMaximized ? 'z-[100] p-0' : 'z-50 p-4'
          }`}
        >
          <div
            data-testid="submit-quotation-modal"
            data-maximized={isBidModalMaximized ? 'true' : 'false'}
            className={`bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 w-full shadow-2xl text-xs text-slate-800 dark:text-gray-200 animate-scale-up flex flex-col transition-all duration-150 ${
              isBidModalMaximized
                ? 'w-screen h-screen max-w-none max-h-none rounded-none border-0'
                : 'rounded-2xl max-w-6xl max-h-[92vh]'
            }`}
          >
            <div className="shrink-0 flex items-start justify-between px-4 sm:px-6 pt-4 sm:pt-5 pb-3 border-b border-slate-100 dark:border-gray-800 bg-white dark:bg-gray-900 rounded-t-2xl">
              <div className="flex items-center gap-2 min-w-0">
                <div className="p-2 rounded-xl bg-emerald-50 dark:bg-emerald-950/70 text-emerald-600 dark:text-emerald-400 shrink-0">
                  <Send size={20} />
                </div>
                <div className="min-w-0">
                  <h3 className="font-extrabold text-sm text-slate-900 dark:text-white">Submit Quotation</h3>
                  <span className="text-[10px] text-slate-400 mono block truncate">{biddingOn.rfqNumber} — {biddingOn.title}</span>
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => setIsBidModalMaximized((prev) => !prev)}
                  title={isBidModalMaximized ? UI_STRINGS.vendorQuotationPage.modalRestore : UI_STRINGS.vendorQuotationPage.modalMaximize}
                  aria-label={isBidModalMaximized ? UI_STRINGS.vendorQuotationPage.modalRestore : UI_STRINGS.vendorQuotationPage.modalMaximize}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-gray-800"
                >
                  {isBidModalMaximized ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
                </button>
                <button
                  type="button"
                  onClick={closeBidForm}
                  title="Close"
                  aria-label="Close"
                  className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-gray-800"
                >
                  <X size={16} />
                </button>
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-4 sm:px-6 py-4 space-y-4">

            {/* Closed RFQ Check */}
            {(biddingOn.status === 'Closed' || biddingOn.status === 'Expired') && (
              <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-300 flex items-start gap-2">
                <AlertCircle size={15} className="mt-0.5 shrink-0" />
                <div>
                  <strong className="block text-xs font-bold">RFQ Bidding Concluded</strong>
                  <span className="text-[11px]">This RFQ has been closed or expired by the buyer. Quotations can no longer be submitted.</span>
                </div>
              </div>
            )}

                {/* Error Banner */}
                {submitModalError && (
                  <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-rose-800 dark:text-rose-300 space-y-2">
                    <div className="flex items-start gap-2">
                      <AlertCircle size={15} className="mt-0.5 shrink-0 text-rose-600 dark:text-rose-400" />
                      <span className="text-[11px] font-medium leading-relaxed">{submitModalError}</span>
                    </div>
                    {(submitModalError.toLowerCase().includes('credit') || submitModalError.toLowerCase().includes('upgrade')) && (
                      <div className="pt-1">
                        <a
                          href="/vendor/vendor-subscription"
                          className="btn btn-primary btn-xs font-bold inline-flex items-center gap-1 text-[10px]"
                        >
                          Upgrade Plan to Continue Quoting
                        </a>
                      </div>
                    )}
                  </div>
                )}

                {/* Reopened Partial Quote Banner */}
                {(() => {
                  const existingQuote = submittedQuotes.find((q) => q.rfqNumber === biddingOn.rfqNumber);
                  const rfqRecord = rfqs.find((r) => r.rfqNumber === biddingOn.rfqNumber);
                  const completeness = resolveSubmittedQuoteCompleteness(existingQuote, rfqRecord);
                  if (!existingQuote || !completeness.isPartialQuote || pendingPartialConfirm) return null;
                  return (
                    <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200 flex items-start gap-2">
                      <AlertCircle size={15} className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
                      <span className="text-[11px] font-medium leading-relaxed">
                        Partial Quote ({completeness.quotedLineItemCount}/{completeness.totalLineItemCount} quoted): {completeness.unquotedLineItemCount} item{completeness.unquotedLineItemCount === 1 ? '' : 's'} marked NA. Edit and resubmit all line items to qualify for overall L1/L2/L3 ranking, or save an updated partial quote.
                      </span>
                    </div>
                  );
                })()}

                <div className="space-y-3">
                  {(biddingOn.lineItems?.length || 0) > 0 ? (
                    <div>
                      {(biddingOn.lineItems?.length || 0) > 10 && (
                        <div className="mb-2 p-2.5 rounded-xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800/60 text-blue-800 dark:text-blue-300 text-[11px] flex items-center justify-between gap-2 flex-wrap">
                          <span className="font-semibold flex items-center gap-1.5">
                            <Info size={14} className="text-blue-600 dark:text-blue-400 shrink-0" />
                            RFQ has {biddingOn.lineItems.length} items: email bids are not accepted. Submit through this portal; download the Excel sheet, enter your rates, and upload it with your supporting documents.
                          </span>
                        </div>
                      )}
                      <div className="flex items-center justify-between mb-1.5 flex-wrap gap-2">
                        <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                          {formatString(
                            biddingOn.lineItems.length === 1
                              ? UI_STRINGS.vendorQuotationPage.lineItemPricingHeadingSingular
                              : UI_STRINGS.vendorQuotationPage.lineItemPricingHeadingPlural,
                            { count: biddingOn.lineItems.length }
                          )}
                        </label>
                        <div className="flex items-center gap-2.5 flex-wrap">
                          <label className="inline-flex items-center gap-2 cursor-pointer select-none text-[11px] font-medium text-slate-600 dark:text-gray-300">
                            <span>{UI_STRINGS.vendorQuotationPage.itemWiseToggleLabel}</span>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={itemWiseWarrantyLeadTime}
                              aria-label={UI_STRINGS.vendorQuotationPage.itemWiseToggleLabel}
                              disabled={isSubmittingQuote || biddingOn.status === 'Closed' || biddingOn.status === 'Expired'}
                              onClick={() => setItemWiseWarrantyLeadTime((prev) => !prev)}
                              className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-emerald-500/40 ${
                                itemWiseWarrantyLeadTime
                                  ? 'bg-emerald-600 dark:bg-emerald-500'
                                  : 'bg-slate-300 dark:bg-gray-600'
                              }`}
                            >
                              <span
                                className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                                  itemWiseWarrantyLeadTime ? 'translate-x-5' : 'translate-x-0.5'
                                }`}
                              />
                            </button>
                          </label>
                          <input
                            type="file"
                            ref={excelInputRef}
                            onChange={handleUploadPricedExcel}
                            accept=".xlsx,.xls,.csv"
                            className="hidden"
                          />
                          <button
                            type="button"
                            onClick={() => excelInputRef.current?.click()}
                            className="text-[10px] font-bold text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/50 hover:bg-emerald-100 px-2 py-1 rounded border border-emerald-200 dark:border-emerald-800 flex items-center gap-1 transition-colors"
                            title="Upload filled Excel sheet with item rates"
                          >
                            <Upload size={11} /> Upload Priced Excel
                          </button>
                          <DualExcelDownloadMenu
                            buttonLabel="Export as Excel (Download RFQ)"
                            buttonTitle="Download pre-filled RFQ Excel sheet (Item-wise or Entire-RFQ)"
                            buttonClassName="text-[10px] font-bold text-indigo-700 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-950/50 hover:bg-indigo-100 px-2 py-1 rounded border border-indigo-200 dark:border-indigo-800 flex items-center gap-1 transition-colors"
                            iconSize={11}
                            itemWiseLabel={UI_STRINGS.vendorQuotationPage.exportExcelItemWise}
                            rfqLevelLabel={UI_STRINGS.vendorQuotationPage.exportExcelRfqLevel}
                            onSelectItemWise={() =>
                              downloadVendorQuotationExcel(
                                biddingOn.rfqNumber,
                                biddingOn.lineItems || [],
                                bidLineItemPrices,
                                bidLineItemDiscounts,
                                bidLineItemGst,
                                bidLineItemWarranties,
                                bidLineItemLeadTimes,
                                true,
                                biddingOn.currency,
                                biddingOn.currencyName,
                                bidLeadTimeDays,
                                bidWarrantyYears
                              )
                            }
                            onSelectRfqLevel={() =>
                              downloadVendorQuotationExcel(
                                biddingOn.rfqNumber,
                                biddingOn.lineItems || [],
                                bidLineItemPrices,
                                bidLineItemDiscounts,
                                bidLineItemGst,
                                bidLineItemWarranties,
                                bidLineItemLeadTimes,
                                false,
                                biddingOn.currency,
                                biddingOn.currencyName,
                                bidLeadTimeDays,
                                bidWarrantyYears
                              )
                            }
                          />
                        </div>
                      </div>
                      <div className="w-full overflow-x-auto rounded-xl border border-slate-200 dark:border-gray-800">
                        <table
                          className={`w-full ${
                            itemWiseWarrantyLeadTime ? 'min-w-[1080px]' : 'min-w-[900px]'
                          } text-left text-[11px] border-collapse`}
                        >
                          <thead>
                            <tr className="bg-slate-50 dark:bg-gray-950/60 text-slate-500 dark:text-gray-400 border-b border-slate-200 dark:border-gray-800">
                              <th className={`px-2 py-2 text-[10px] uppercase font-bold ${isBidModalMaximized ? 'min-w-[180px] w-[18%]' : 'min-w-[150px] max-w-[190px]'}`}>
                                {UI_STRINGS.vendorQuotationPage.colItem}
                              </th>
                              <th className={`px-2 py-2 text-[10px] uppercase font-bold ${isBidModalMaximized ? 'min-w-[300px] w-[32%]' : 'min-w-[230px] w-[28%]'}`}>
                                {UI_STRINGS.vendorQuotationPage.colSpecsMake}
                              </th>
                              <th className="px-2 py-2 text-[10px] uppercase font-bold text-right w-[56px] whitespace-nowrap">
                                {UI_STRINGS.vendorQuotationPage.colQty}
                              </th>
                              <th className="px-2 py-2 text-[10px] uppercase font-bold w-[56px] whitespace-nowrap">
                                {UI_STRINGS.vendorQuotationPage.colUom}
                              </th>
                              <th className="px-2 py-2 text-[10px] uppercase font-bold w-[125px] whitespace-nowrap">
                                {formatString(UI_STRINGS.vendorQuotationPage.colRate, {
                                  tag: getCurrencyHeaderTag(biddingOn.currency, biddingOn.currencyName),
                                })}
                              </th>
                              <th className="px-2 py-2 text-[10px] uppercase font-bold w-[90px] whitespace-nowrap">
                                {UI_STRINGS.vendorQuotationPage.colDiscount}
                              </th>
                              <th className="px-2 py-2 text-[10px] uppercase font-bold w-[92px] whitespace-nowrap">
                                {UI_STRINGS.vendorQuotationPage.colGst}
                              </th>
                              {itemWiseWarrantyLeadTime && (
                                <>
                                  <th className="px-2 py-2 text-[10px] uppercase font-bold min-w-[5.25rem]">
                                    {UI_STRINGS.vendorQuotationPage.colWarrantyYrs}
                                  </th>
                                  <th className="px-2 py-2 text-[10px] uppercase font-bold min-w-[5.75rem]">
                                    {UI_STRINGS.vendorQuotationPage.colLeadTimeDays}
                                  </th>
                                </>
                              )}
                              <th className="px-2 py-2 text-[10px] uppercase font-bold text-right min-w-[9.5rem] whitespace-nowrap">
                                {formatString(UI_STRINGS.vendorQuotationPage.colAmount, {
                                  tag: getCurrencyHeaderTag(biddingOn.currency, biddingOn.currencyName),
                                })}
                              </th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                            {(biddingOn.lineItems || []).map((li) => {
                              const rawRate = bidLineItemPrices[li.id] || '';
                              const rateParsed = parseUnitPriceToken(rawRate);
                              const isQuotedRow = rateParsed.status === 'quoted';
                              const rate = isQuotedRow ? rateParsed.value : 0;
                              const rawDisc = bidLineItemDiscounts[li.id] || '';
                              const rawGst = bidLineItemGst[li.id] || '';
                              const discParsed = parseOptionalPercentToken(rawDisc);
                              const gstParsed = parseOptionalPercentToken(rawGst);
                              const disc = isQuotedRow && discParsed.status === 'value' ? discParsed.value : 0;
                              const hasValidGst = gstParsed.status === 'value';
                              const gst = isQuotedRow && hasValidGst ? gstParsed.value : 0;
                              const math = isQuotedRow && hasValidGst ? computeQuotedLineMath(li.quantity, rate, disc, gst) : null;
                              const lineTotal = math ? math.lineTotal : 0;
                              const isExplicitUnquoted = rateParsed.status === 'unquoted' && rateParsed.explicitNa;
                              const rowError = lineItemErrors[li.id];
                              const isGstError = Boolean(isQuotedRow && rowError && /gst/i.test(rowError));
                              const activeRfqRecord = rfqs.find((r) => r.rfqNumber === biddingOn.rfqNumber);
                              const { specText, previewText, secondaryLabel } = resolveSpecsAndMake(li, activeRfqRecord);
                              return (
                                <tr key={li.id} className={isExplicitUnquoted ? 'bg-amber-50/30 dark:bg-amber-950/10' : ''}>
                                  <td className={`px-2 py-1.5 text-slate-700 dark:text-gray-300 ${isBidModalMaximized ? 'max-w-[280px]' : 'max-w-[190px]'}`}>
                                    <FloatingCellPopover fullText={li.description} ariaLabel={`Full item name for ${li.description}`}>
                                      <div className="truncate font-medium">{li.description}</div>
                                    </FloatingCellPopover>
                                    {rowError && (
                                      <div className="text-[10px] font-medium text-rose-600 dark:text-rose-400 mt-0.5">{rowError}</div>
                                    )}
                                  </td>
                                  <td className={`px-2 py-1.5 text-slate-500 dark:text-gray-400 ${isBidModalMaximized ? 'min-w-[300px] max-w-[440px]' : 'min-w-[230px] max-w-[320px]'}`}>
                                    {previewText ? (
                                      <FloatingCellPopover
                                        fullText={specText}
                                        secondaryLabel={secondaryLabel}
                                        ariaLabel={`Specifications for ${li.description}`}
                                      >
                                        <div className="line-clamp-2 text-[10.5px] leading-snug break-words">
                                          {previewText}
                                        </div>
                                      </FloatingCellPopover>
                                    ) : (
                                      <span className="text-slate-400 dark:text-gray-600">—</span>
                                    )}
                                  </td>
                                  <td className="px-2 py-1.5 text-right mono text-slate-600 dark:text-gray-300">{li.quantity}</td>
                                  <td className="px-2 py-1.5 text-slate-500 dark:text-gray-400">{li.unit || '—'}</td>
                                  <td className="px-2 py-1.5">
                                    <input
                                      type="text"
                                      inputMode="decimal"
                                      aria-label={`Rate for ${li.description}`}
                                      value={rawRate}
                                      onFocus={() => {
                                        if (isNaToken(bidLineItemPrices[li.id])) {
                                          wasNaOnFocusRef.current[`price:${li.id}`] = true;
                                          setBidLineItemPrices((prev) => ({ ...prev, [li.id]: '' }));
                                        }
                                      }}
                                      onBlur={() => {
                                        if (wasNaOnFocusRef.current[`price:${li.id}`] && !(bidLineItemPrices[li.id] || '').trim()) {
                                          setBidLineItemPrices((prev) => ({ ...prev, [li.id]: UNQUOTED_DISPLAY_TOKEN }));
                                        }
                                        delete wasNaOnFocusRef.current[`price:${li.id}`];
                                      }}
                                      onChange={(e) => {
                                        applyPriceOrNaInput(e.target.value, (val) => {
                                          setBidLineItemPrices((prev) => ({ ...prev, [li.id]: val }));
                                          setLineItemErrors((prev) => {
                                            if (!prev[li.id]) return prev;
                                            const copy = { ...prev };
                                            delete copy[li.id];
                                            return copy;
                                          });
                                          setPendingPartialConfirm(null);
                                        });
                                      }}
                                      disabled={isSubmittingQuote || biddingOn.status === 'Closed' || biddingOn.status === 'Expired'}
                                      placeholder=""
                                      className={`w-[115px] px-2 py-1.5 rounded-lg border ${rowError && !isGstError ? 'border-rose-400 dark:border-rose-600' : 'border-slate-200 dark:border-gray-800'} text-[12px] font-mono font-bold bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white`}
                                    />
                                  </td>
                                  <td className="px-2 py-1.5">
                                    <input
                                      type="text"
                                      inputMode="decimal"
                                      aria-label={`Discount for ${li.description}`}
                                      value={rawDisc}
                                      onFocus={() => {
                                        if (isNaToken(bidLineItemDiscounts[li.id])) {
                                          wasNaOnFocusRef.current[`disc:${li.id}`] = true;
                                          setBidLineItemDiscounts((prev) => ({ ...prev, [li.id]: '' }));
                                        }
                                      }}
                                      onBlur={() => {
                                        if (wasNaOnFocusRef.current[`disc:${li.id}`] && !(bidLineItemDiscounts[li.id] || '').trim()) {
                                          setBidLineItemDiscounts((prev) => ({ ...prev, [li.id]: UNQUOTED_DISPLAY_TOKEN }));
                                        }
                                        delete wasNaOnFocusRef.current[`disc:${li.id}`];
                                      }}
                                      onChange={(e) =>
                                        applyPercentOrNaInput(e.target.value, (val) =>
                                          setBidLineItemDiscounts((prev) => ({ ...prev, [li.id]: val }))
                                        )
                                      }
                                      onPaste={(e) => {
                                        e.preventDefault();
                                        applyPercentOrNaInput(e.clipboardData.getData('text'), (val) =>
                                          setBidLineItemDiscounts((prev) => ({ ...prev, [li.id]: val }))
                                        );
                                      }}
                                      disabled={isSubmittingQuote || biddingOn.status === 'Closed' || biddingOn.status === 'Expired'}
                                      placeholder={isQuotedRow ? '0' : ''}
                                      className="w-[80px] px-2 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-[12px] font-mono bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white"
                                    />
                                  </td>
                                  <td className="px-2 py-1.5">
                                    <input
                                      type="text"
                                      inputMode="decimal"
                                      min={0}
                                      max={99.99}
                                      step="0.01"
                                      aria-label={`GST for ${li.description}`}
                                      aria-invalid={isGstError || undefined}
                                      value={rawGst}
                                      onFocus={() => {
                                        if (isNaToken(bidLineItemGst[li.id])) {
                                          wasNaOnFocusRef.current[`gst:${li.id}`] = true;
                                          setBidLineItemGst((prev) => ({ ...prev, [li.id]: '' }));
                                        }
                                      }}
                                      onBlur={() => {
                                        if (wasNaOnFocusRef.current[`gst:${li.id}`] && !(bidLineItemGst[li.id] || '').trim()) {
                                          setBidLineItemGst((prev) => ({ ...prev, [li.id]: UNQUOTED_DISPLAY_TOKEN }));
                                        }
                                        delete wasNaOnFocusRef.current[`gst:${li.id}`];
                                      }}
                                      onChange={(e) =>
                                        applyPercentOrNaInput(e.target.value, (val) => {
                                          setBidLineItemGst((prev) => ({ ...prev, [li.id]: val }));
                                          const parsedNext = parseOptionalPercentToken(val, 'GST (%)');
                                          if (parsedNext.status === 'value') {
                                            setLineItemErrors((prev) => {
                                              if (!prev[li.id] || !/gst/i.test(prev[li.id])) return prev;
                                              const copy = { ...prev };
                                              delete copy[li.id];
                                              return copy;
                                            });
                                          }
                                        })
                                      }
                                      onPaste={(e) => {
                                        e.preventDefault();
                                        applyPercentOrNaInput(e.clipboardData.getData('text'), (val) => {
                                          setBidLineItemGst((prev) => ({ ...prev, [li.id]: val }));
                                          const parsedNext = parseOptionalPercentToken(val, 'GST (%)');
                                          if (parsedNext.status === 'value') {
                                            setLineItemErrors((prev) => {
                                              if (!prev[li.id] || !/gst/i.test(prev[li.id])) return prev;
                                              const copy = { ...prev };
                                              delete copy[li.id];
                                              return copy;
                                            });
                                          }
                                        });
                                      }}
                                      disabled={isSubmittingQuote || biddingOn.status === 'Closed' || biddingOn.status === 'Expired'}
                                      placeholder={isQuotedRow ? '18' : ''}
                                      className={`w-[80px] px-2 py-1.5 rounded-lg border ${
                                        isGstError ? 'border-rose-500 dark:border-rose-500 ring-1 ring-rose-400/40' : 'border-slate-200 dark:border-gray-800'
                                      } text-[12px] font-mono bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white`}
                                    />
                                  </td>
                                  {itemWiseWarrantyLeadTime && (
                                    <>
                                      <td className="px-2 py-1.5">
                                        <input
                                          type="text"
                                          inputMode="decimal"
                                          aria-label={`Warranty for ${li.description}`}
                                          value={bidLineItemWarranties[li.id] || ''}
                                          onFocus={() => {
                                            if (isNaToken(bidLineItemWarranties[li.id])) {
                                              setBidLineItemWarranties((prev) => ({ ...prev, [li.id]: '' }));
                                            }
                                          }}
                                          onChange={(e) =>
                                            setBidLineItemWarranties((prev) => ({ ...prev, [li.id]: e.target.value }))
                                          }
                                          disabled={isSubmittingQuote || biddingOn.status === 'Closed' || biddingOn.status === 'Expired'}
                                          placeholder=""
                                          className="w-16 px-2 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-[12px] font-mono bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white"
                                        />
                                      </td>
                                      <td className="px-2 py-1.5">
                                        <input
                                          type="text"
                                          inputMode="numeric"
                                          aria-label={`Lead time for ${li.description}`}
                                          value={bidLineItemLeadTimes[li.id] || ''}
                                          onFocus={() => {
                                            if (isNaToken(bidLineItemLeadTimes[li.id])) {
                                              setBidLineItemLeadTimes((prev) => ({ ...prev, [li.id]: '' }));
                                            }
                                          }}
                                          onChange={(e) =>
                                            setBidLineItemLeadTimes((prev) => ({ ...prev, [li.id]: e.target.value }))
                                          }
                                          disabled={isSubmittingQuote || biddingOn.status === 'Closed' || biddingOn.status === 'Expired'}
                                          placeholder=""
                                          className="w-16 px-2 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-[12px] font-mono bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white"
                                        />
                                      </td>
                                    </>
                                  )}
                                  <td className="px-2 py-1.5 text-right mono font-bold text-slate-900 dark:text-white">
                                    {isQuotedRow && !hasValidGst ? (
                                      <span className="text-slate-400 dark:text-gray-500">—</span>
                                    ) : isQuotedRow && lineTotal > 0 ? (
                                      <div>
                                        <div>{formatCurrencyNumber(lineTotal, biddingOn.currency, { maximumFractionDigits: 2 })}</div>
                                        {(disc > 0 || gst > 0) && (
                                          <div className="text-[9px] text-slate-400 font-normal">
                                            {disc > 0 && <span className="text-amber-600 dark:text-amber-400">-{disc}%</span>}
                                            {disc > 0 && gst > 0 && <span> </span>}
                                            {gst > 0 && <span className="text-indigo-600 dark:text-indigo-400">+{gst}% GST</span>}
                                          </div>
                                        )}
                                      </div>
                                    ) : isExplicitUnquoted ? (
                                      <span className="font-semibold text-amber-700 dark:text-amber-400">{UNQUOTED_DISPLAY_TOKEN}</span>
                                    ) : (
                                      '-'
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                          <tfoot>
                            {(() => {
                              const lineItems = biddingOn.lineItems || [];
                              const summaryColSpan = itemWiseWarrantyLeadTime ? 9 : 7;
                              const subtotal = lineItems.reduce((sum, li) => sum + (Number(bidLineItemPrices[li.id]) || 0) * li.quantity, 0);
                              const totalDisc = lineItems.reduce((sum, li) => {
                                const rate = Number(bidLineItemPrices[li.id]) || 0;
                                const disc = Number(bidLineItemDiscounts[li.id]) || 0;
                                return sum + (rate * li.quantity * (disc / 100));
                              }, 0);
                              const taxable = subtotal - totalDisc;
                              const totalGst = lineItems.reduce((sum, li) => {
                                const rate = Number(bidLineItemPrices[li.id]) || 0;
                                const disc = Number(bidLineItemDiscounts[li.id]) || 0;
                                const gst = Number(bidLineItemGst[li.id]) || 0;
                                const lineTaxable = (rate * li.quantity) * (1 - disc / 100);
                                return sum + (lineTaxable * (gst / 100));
                              }, 0);
                              const grandTotal = taxable + totalGst;
                              const hasDiscOrGst = totalDisc > 0 || totalGst > 0;

                              return (
                                <>
                                  {hasDiscOrGst && (
                                    <>
                                      <tr className="border-t border-slate-200 dark:border-gray-800 bg-slate-50/50 dark:bg-gray-950/40 text-slate-600 dark:text-gray-400">
                                        <td colSpan={summaryColSpan} className="px-2.5 py-1 text-right font-medium text-[10px]">
                                          Subtotal (Base):
                                        </td>
                                        <td className="px-2.5 py-1 text-right mono font-semibold text-slate-800 dark:text-gray-200">
                                          {formatCurrencyValue(subtotal, biddingOn.currency, { maximumFractionDigits: 2 })}
                                        </td>
                                      </tr>
                                      {totalDisc > 0 && (
                                        <tr className="bg-slate-50/50 dark:bg-gray-950/40 text-amber-600 dark:text-amber-400">
                                          <td colSpan={summaryColSpan} className="px-2.5 py-1 text-right font-medium text-[10px]">
                                            Discount:
                                          </td>
                                          <td className="px-2.5 py-1 text-right mono font-semibold">
                                            -{formatCurrencyValue(totalDisc, biddingOn.currency, { maximumFractionDigits: 2 })}
                                          </td>
                                        </tr>
                                      )}
                                      <tr className="bg-slate-50/50 dark:bg-gray-950/40 text-slate-600 dark:text-gray-400">
                                        <td colSpan={summaryColSpan} className="px-2.5 py-1 text-right font-medium text-[10px]">
                                          Final Quote Price (Taxable Base):
                                        </td>
                                        <td className="px-2.5 py-1 text-right mono font-semibold text-slate-800 dark:text-gray-200">
                                          {formatCurrencyValue(taxable, biddingOn.currency, { maximumFractionDigits: 2 })}
                                        </td>
                                      </tr>
                                      {totalGst > 0 && (
                                        <tr className="bg-slate-50/50 dark:bg-gray-950/40 text-indigo-600 dark:text-indigo-400">
                                          <td colSpan={summaryColSpan} className="px-2.5 py-1 text-right font-medium text-[10px]">
                                            GST Amount:
                                          </td>
                                          <td className="px-2.5 py-1 text-right mono font-semibold">
                                            +{formatCurrencyValue(totalGst, biddingOn.currency, { maximumFractionDigits: 2 })}
                                          </td>
                                        </tr>
                                      )}
                                    </>
                                  )}
                                  <tr className="border-t-2 border-slate-200 dark:border-gray-800 bg-slate-50 dark:bg-gray-950/60">
                                    <td colSpan={summaryColSpan} className="px-2.5 py-2 text-right font-bold text-slate-700 dark:text-gray-300">
                                      Total:
                                      {totalGst === 0 && lineItems.some((li) => String(bidLineItemGst[li.id] || '').trim() === '' && String(bidLineItemPrices[li.id] || '').trim() !== '') && (
                                        <span className="ml-1 text-[10px] font-medium text-slate-400">(Excl. GST)</span>
                                      )}
                                    </td>
                                    <td className="px-2.5 py-2 text-right mono font-black text-slate-900 dark:text-white whitespace-nowrap">
                                      {formatCurrencyValue(grandTotal, biddingOn.currency, { maximumFractionDigits: 2 })}
                                    </td>
                                  </tr>
                                </>
                              );
                            })()}
                          </tfoot>
                        </table>
                      </div>
                      {!itemWiseWarrantyLeadTime && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3">
                          <div>
                            <label
                              htmlFor="quote-level-lead-time"
                              className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1"
                            >
                              {UI_STRINGS.vendorQuotationPage.fieldLeadTimeDays}
                            </label>
                            <input
                              id="quote-level-lead-time"
                              type="number"
                              min={0}
                              value={bidLeadTimeDays}
                              onChange={(e) => setBidLeadTimeDays(e.target.value)}
                              disabled={isSubmittingQuote || biddingOn.status === 'Closed' || biddingOn.status === 'Expired'}
                              placeholder="e.g. 14"
                              className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 text-xs font-mono font-medium bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white"
                            />
                          </div>
                          <div>
                            <label
                              htmlFor="quote-level-warranty"
                              className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1"
                            >
                              {UI_STRINGS.vendorQuotationPage.fieldWarrantyYears}
                            </label>
                            <input
                              id="quote-level-warranty"
                              type="number"
                              min={0}
                              step="any"
                              value={bidWarrantyYears}
                              onChange={(e) => setBidWarrantyYears(e.target.value)}
                              disabled={isSubmittingQuote || biddingOn.status === 'Closed' || biddingOn.status === 'Expired'}
                              placeholder="e.g. 1"
                              className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 text-xs font-mono font-medium bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white"
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div>
                          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                            {`Unit Price (${getCurrencyHeaderTag(biddingOn.currency, biddingOn.currencyName)}) *`}
                          </label>
                          <div className="relative">
                            {normalizeCurrencyCode(biddingOn.currency) === 'INR' ? (
                              <IndianRupee size={12} className="absolute left-3 top-2.5 text-slate-400" />
                            ) : (
                              <span className="absolute left-2.5 top-2 text-[11px] font-bold text-slate-400">
                                {getCurrencySymbol(biddingOn.currency)}
                              </span>
                            )}
                            <input
                              type="number"
                              min={0}
                              value={bidUnitPrice}
                              onChange={(e) => setBidUnitPrice(e.target.value)}
                              disabled={isSubmittingQuote || biddingOn.status === 'Closed' || biddingOn.status === 'Expired'}
                              placeholder="e.g. 25000"
                              className={`w-full ${!isPresetCurrencyCode(biddingOn.currency) || normalizeCurrencyCode(biddingOn.currency) === 'AED' ? 'pl-14' : 'pl-8'} pr-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 text-xs font-mono font-bold bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white`}
                            />
                          </div>
                        </div>
                        <div>
                          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">Discount (%)</label>
                          <input
                            type="text"
                            inputMode="numeric"
                            value={bidDiscountPercent}
                            onChange={(e) => applyBoundedPercentInput(e.target.value, setBidDiscountPercent)}
                            onPaste={(e) => {
                              e.preventDefault();
                              applyBoundedPercentInput(e.clipboardData.getData('text'), setBidDiscountPercent);
                            }}
                            disabled={isSubmittingQuote || biddingOn.status === 'Closed' || biddingOn.status === 'Expired'}
                            placeholder="0"
                            className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 text-xs font-mono font-bold bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white"
                          />
                        </div>
                        <div>
                          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">GST (%)</label>
                          <input
                            type="text"
                            inputMode="numeric"
                            value={bidGstPercent}
                            onChange={(e) => applyBoundedPercentInput(e.target.value, setBidGstPercent)}
                            onPaste={(e) => {
                              e.preventDefault();
                              applyBoundedPercentInput(e.clipboardData.getData('text'), setBidGstPercent);
                            }}
                            disabled={isSubmittingQuote || biddingOn.status === 'Closed' || biddingOn.status === 'Expired'}
                            placeholder="18"
                            className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 text-xs font-mono font-bold bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white"
                          />
                        </div>
                      </div>
                      {Number(bidUnitPrice) > 0 && (Number(bidDiscountPercent) > 0 || Number(bidGstPercent) > 0) && (
                        <div className="mt-3 p-3 rounded-xl bg-slate-50 dark:bg-gray-950/60 border border-slate-200 dark:border-gray-800 text-xs space-y-1">
                          <div className="flex justify-between text-slate-500 dark:text-gray-400">
                            <span>Quote Price:</span>
                            <span className="mono font-semibold">{formatCurrencyValue(Number(bidUnitPrice), biddingOn.currency, { maximumFractionDigits: 2 })}</span>
                          </div>
                          {Number(bidDiscountPercent) > 0 && (
                            <div className="flex justify-between text-amber-600 dark:text-amber-400">
                              <span>Discount ({bidDiscountPercent}%):</span>
                              <span className="mono font-semibold">-{formatCurrencyValue((Number(bidUnitPrice) * Number(bidDiscountPercent)) / 100, biddingOn.currency, { maximumFractionDigits: 2 })}</span>
                            </div>
                          )}
                          <div className="flex justify-between text-slate-600 dark:text-gray-300">
                            <span>Final Quote Price (Taxable):</span>
                            <span className="mono font-semibold">
                              {formatCurrencyValue(Number(bidUnitPrice) * (1 - (Number(bidDiscountPercent) || 0) / 100), biddingOn.currency, { maximumFractionDigits: 2 })}
                            </span>
                          </div>
                          {Number(bidGstPercent) > 0 && (
                            <div className="flex justify-between text-slate-600 dark:text-gray-300">
                              <span>GST ({bidGstPercent}%):</span>
                              <span className="mono font-semibold">
                                +{formatCurrencyValue(
                                  Number(bidUnitPrice) *
                                    (1 - (Number(bidDiscountPercent) || 0) / 100) *
                                    ((Number(bidGstPercent) || 0) / 100),
                                  biddingOn.currency,
                                  { maximumFractionDigits: 2 }
                                )}
                              </span>
                            </div>
                          )}
                          <div className="flex justify-between font-bold text-indigo-700 dark:text-indigo-300 pt-1 border-t border-slate-200 dark:border-gray-800">
                            <span>Total Price:</span>
                            <span className="mono text-sm">
                              {formatCurrencyValue(
                                Number(bidUnitPrice) *
                                  (1 - (Number(bidDiscountPercent) || 0) / 100) *
                                  (1 + (Number(bidGstPercent) || 0) / 100),
                                biddingOn.currency,
                                { maximumFractionDigits: 2 }
                              )}
                            </span>
                          </div>
                        </div>
                      )}
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">Lead Time (Days)</label>
                          <input
                            type="number"
                            min={0}
                            value={bidLeadTimeDays}
                            onChange={(e) => setBidLeadTimeDays(e.target.value)}
                            disabled={isSubmittingQuote || biddingOn.status === 'Closed' || biddingOn.status === 'Expired'}
                            placeholder="e.g. 14"
                            className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 text-xs font-mono font-medium bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white"
                          />
                        </div>
                        <div>
                          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">Warranty (Years)</label>
                          <input
                            type="number"
                            min={0}
                            value={bidWarrantyYears}
                            onChange={(e) => setBidWarrantyYears(e.target.value)}
                            disabled={isSubmittingQuote || biddingOn.status === 'Closed' || biddingOn.status === 'Expired'}
                            placeholder="e.g. 1"
                            className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 text-xs font-mono font-medium bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white"
                          />
                        </div>
                      </div>
                    </div>
                  )}
                  <div>
                    <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">Payment Terms</label>
                    <input
                      type="text"
                      value={bidPaymentTerms}
                      onChange={(e) => setBidPaymentTerms(e.target.value)}
                      disabled={isSubmittingQuote || biddingOn.status === 'Closed' || biddingOn.status === 'Expired'}
                      placeholder="e.g. 45 Days Net, 100% Against Dispatch"
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 text-xs font-medium bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">Remarks</label>
                    <textarea
                      value={bidRemarks}
                      onChange={(e) => setBidRemarks(e.target.value)}
                      disabled={isSubmittingQuote || biddingOn.status === 'Closed' || biddingOn.status === 'Expired'}
                      rows={2}
                      placeholder="Special notes, inclusions, exclusions, or freight details..."
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 text-xs font-medium bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white resize-none"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                      Bid Documents (up to 5 files, 10 MB each)
                    </label>
                    {existingBidAttachments.length > 0 && (
                      <div className="mb-2 rounded-xl border border-slate-200 dark:border-gray-800 bg-slate-50/70 dark:bg-gray-950/50 p-2.5 space-y-1.5">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400 block">
                          {UI_STRINGS.rfqDetails.quoteAttachmentPreviousHeading}
                        </span>
                        <ul className="space-y-1.5">
                          {existingBidAttachments.map((att, index) => (
                            <li key={att.id || index} className="flex items-center justify-between gap-2 text-[11px]">
                              <QuoteAttachmentLink
                                rfqId={biddingOn.id || biddingOn.rfqNumber}
                                attachment={att}
                              />
                              <button
                                type="button"
                                disabled={isSubmittingQuote}
                                onClick={() =>
                                  setExistingBidAttachments((previous) => previous.filter((_, fileIndex) => fileIndex !== index))
                                }
                                className="text-rose-600 hover:underline shrink-0"
                              >
                                {UI_STRINGS.rfqDetails.quoteAttachmentRemoveAction}
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    <input
                      type="file"
                      multiple
                      accept=".pdf,.xls,.xlsx,.doc,.docx,.txt,.csv,.png,.jpg,.jpeg"
                      disabled={isSubmittingQuote || biddingOn.status === 'Closed' || biddingOn.status === 'Expired'}
                      onChange={(event) => {
                        const files = Array.from(event.target.files || []);
                        if (existingBidAttachments.length + files.length > 5) {
                          showToast('Too Many Documents', 'Attach no more than five documents.', 'warning');
                          event.target.value = '';
                          return;
                        }
                        const emptyFile = files.find((file) => file.size === 0);
                        if (emptyFile) {
                          showToast('Empty Document', `${emptyFile.name} is empty. Choose a file with content.`, 'warning');
                          event.target.value = '';
                          return;
                        }
                        const oversized = files.find((file) => file.size > 10 * 1024 * 1024);
                        if (oversized) {
                          showToast('Document Too Large', `${oversized.name} exceeds the 10 MB limit.`, 'warning');
                          event.target.value = '';
                          return;
                        }
                        setBidDocuments(files);
                        setUploadedBidDocuments([]);
                      }}
                      className="block w-full rounded-xl border border-slate-200 dark:border-gray-800 bg-slate-50 dark:bg-gray-950 px-3 py-2 text-xs"
                    />
                    {bidDocuments.length > 0 && (
                      <ul className="mt-2 space-y-1">
                        {bidDocuments.map((file, index) => (
                          <li key={`${file.name}-${file.lastModified}`} className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-slate-600 dark:text-gray-300">
                              <Paperclip size={12} className="shrink-0" /> {file.name}
                              <span className="text-slate-400">({formatFileSize(file.size)})</span>
                            </span>
                            <button
                              type="button"
                              disabled={isSubmittingQuote}
                              onClick={() => {
                                setBidDocuments((previous) => previous.filter((_, fileIndex) => fileIndex !== index));
                                setUploadedBidDocuments([]);
                              }}
                              className="text-rose-600 hover:underline"
                            >
                              Remove
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>

                {/* Inline Partial Quote Confirmation Banner (1A) — shown right at Submit button */}
                {pendingPartialConfirm ? (
                  <div
                    role="alert"
                    className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/50 border-2 border-amber-400 dark:border-amber-700 text-amber-950 dark:text-amber-100 space-y-2.5"
                  >
                    <div className="flex items-start gap-2">
                      <AlertCircle size={16} className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
                      <p className="text-[11px] font-semibold leading-relaxed">
                        Partial Quotation ({pendingPartialConfirm.quotedCount} of {pendingPartialConfirm.totalCount} line items quoted). {pendingPartialConfirm.autoFilledCount} unquoted row(s) have been filled with NA. This quote will NOT receive an overall L1/L2/L3 rank until all line items are quoted.
                      </p>
                    </div>
                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setPendingPartialConfirm(null)}
                        disabled={isSubmittingQuote}
                        className="btn btn-secondary btn-xs font-bold px-3 py-1.5"
                      >
                        Keep Editing
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleSubmitQuote(true)}
                        disabled={isSubmittingQuote}
                        className="btn btn-primary bg-amber-600 hover:bg-amber-700 text-white btn-xs font-bold px-3 py-1.5"
                      >
                        Confirm & Submit
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="pt-2 flex justify-end gap-2 border-t border-slate-100 dark:border-gray-800">
                    <button type="button" onClick={closeBidForm} disabled={isSubmittingQuote} className="btn btn-ghost btn-sm">
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSubmitQuote(false)}
                      disabled={isSubmittingQuote || biddingOn.status === 'Closed' || biddingOn.status === 'Expired'}
                      className="btn btn-primary btn-sm px-4 text-xs font-bold disabled:opacity-50"
                    >
                      <Send size={13} /> {isSubmittingQuote ? 'Submitting...' : 'Submit Quotation'}
                    </button>
                  </div>
                )}
            </div>
          </div>
        </div>
        )}

        {/* Upgrade Subscription Modal */}
        {showUpgradeModal && (
          <div className="modal-backdrop">
            <div className="glass-panel p-6 rounded-3xl max-w-lg w-full space-y-4 border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-2xl">
              <div className="flex justify-between items-center border-b border-slate-100 dark:border-gray-800 pb-3">
                <h3 className="font-black text-sm uppercase tracking-wider text-slate-800 dark:text-gray-100 flex items-center gap-2">
                  {UI_STRINGS.vendorSubscriptionModal?.upgradeTitle || '🔒 Upgrade Plan to Submit Quotations'}
                </h3>
                <button
                  type="button"
                  onClick={() => setShowUpgradeModal(false)}
                  className="text-slate-400 hover:text-slate-600 dark:hover:text-white font-extrabold text-sm border-none bg-transparent cursor-pointer"
                >
                  ✕
                </button>
              </div>

              {vendorFreeCreditsRemaining === 0 && (
                <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200/40 text-xs leading-relaxed">
                  {UI_STRINGS.vendorSubscriptionModal.creditsExhaustedWarning}
                </div>
              )}

              {planPricingFailed && (
                <div role="alert" className="p-3 rounded-xl border border-amber-200 bg-amber-50 text-[11px] font-semibold text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <span>{UI_STRINGS.vendorWorkspace.pricesUnavailableNotice}</span>
                  <button
                    type="button"
                    onClick={() => setPlanPricingFailed(false)}
                    className="btn btn-secondary btn-xs font-bold shrink-0"
                  >
                    {UI_STRINGS.vendorWorkspace.pricesRetryAction}
                  </button>
                </div>
              )}

              <div className="space-y-3">
                {/* Option: Connect */}
                <div className={`p-3 rounded-2xl border-2 flex justify-between items-center relative ${
                  vendorSubscription === 'connect' ? 'border-indigo-500 bg-indigo-50/10' : 'border-indigo-200 dark:border-indigo-900/60'
                }`}>
                  <div>
                    <h4 className="font-extrabold text-slate-900 dark:text-white text-xs flex items-center gap-1">
                      Connect Model ({connectPrice ? `${connectPrice.basePrice} + ${connectPrice.gstLabel} GST / yr` : pricePlaceholderLabel(planPricingFailed)})
                    </h4>
                    <p className="text-[10px] text-slate-400 mt-0.5">
                      {paidPlanQuotaCopy('connect', connectRfqQuota)}
                    </p>
                  </div>
                  {vendorSubscription === 'connect' ? (
                    <span className="text-[10px] font-bold text-indigo-600 bg-indigo-100 dark:bg-indigo-950 px-2 py-0.5 rounded">
                      {UI_STRINGS.vendorSubscriptionModal?.activeBadge || 'Active'}
                    </span>
                  ) : (
                    <button
                      type="button"
                      data-plan="connect"
                      onClick={handleUpgradeClick}
                      className="btn btn-primary text-[10px] font-bold py-1 px-2.5 bg-indigo-600 hover:bg-indigo-700"
                    >
                      {UI_STRINGS.vendorSubscriptionModal?.upgradeAction || 'Upgrade'}
                    </button>
                  )}
                </div>

                {/* Option: Select */}
                <div className={`p-3 rounded-2xl border-2 flex justify-between items-center relative ${
                  vendorSubscription === 'select' ? 'border-purple-500 bg-purple-50/10' : 'border-purple-200 dark:border-purple-900/60'
                }`}>
                  <div>
                    <h4 className="font-extrabold text-slate-900 dark:text-white text-xs flex items-center gap-1">
                      Select Model ({selectPrice ? `${selectPrice.basePrice} + ${selectPrice.gstLabel} GST / yr` : pricePlaceholderLabel(planPricingFailed)})
                    </h4>
                    <p className="text-[10px] text-slate-400 mt-0.5">
                      {paidPlanQuotaCopy('select', selectRfqQuota)}
                    </p>
                  </div>
                  {vendorSubscription === 'select' ? (
                    <span className="text-[10px] font-bold text-purple-600 bg-purple-100 dark:bg-purple-950 px-2 py-0.5 rounded">
                      {UI_STRINGS.vendorSubscriptionModal?.activeBadge || 'Active'}
                    </span>
                  ) : (
                    <button
                      type="button"
                      data-plan="select"
                      onClick={handleUpgradeClick}
                      className="btn btn-primary text-[10px] font-bold py-1 px-2.5 bg-purple-600 hover:bg-purple-700"
                    >
                      {UI_STRINGS.vendorSubscriptionModal?.upgradeAction || 'Upgrade'}
                    </button>
                  )}
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-gray-800">
                <button
                  type="button"
                  onClick={() => setShowUpgradeModal(false)}
                  className="btn btn-secondary btn-sm"
                >
                  {UI_STRINGS.vendorSubscriptionModal?.closeAction || 'Close'}
                </button>
              </div>
            </div>
          </div>
        )}

        <SubscriptionPaymentModal
          isOpen={!!pendingPayment}
          onClose={() => setPendingPayment(null)}
          planId={pendingPayment?.planId || 'connect'}
          planName={pendingPayment?.planName || ''}
          price={pendingPayment?.price || ''}
          billingDurationLabel={pendingPayment?.billingDurationLabel || '12 Months (Recommended)'}
          breakdown={pendingPayment?.breakdown}
          createPaymentLink={createVendorPaymentLink}
        />
      </div>
    );
  }
