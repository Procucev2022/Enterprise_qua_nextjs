import {
  BUYER_DASHBOARD_DATE_RANGES,
  BUYER_DASHBOARD_SAMPLE_SNAPSHOT,
} from '@/lib/constants';
import type {
  AIBotFeedItem,
  BuyerDashboardAnalyticsSnapshot,
  BuyerDashboardCategoryPieSlice,
  BuyerDashboardDateRange,
  BuyerDashboardSupplierRfqBreakdownRow,
  BuyerDashboardSuppliersMetrics,
  BuyerDashboardVendorSummaryResponse,
  RFQItem,
} from '@/lib/types';

/**
 * Formats an integer INR amount using Indian numbering grouping (e.g. ₹4,82,000).
 */
export function formatInrAmount(amount: number): string {
  const safe = Number.isFinite(amount) ? Math.round(amount) : 0;
  return `₹${safe.toLocaleString('en-IN')}`;
}

/**
 * Formats a date string into a compact display date (e.g. "29 Aug 2026").
 */
export function formatDashboardDate(dateStr?: string | null): string {
  if (!dateStr) return '—';
  const parsed = new Date(dateStr);
  if (Number.isNaN(parsed.getTime())) return '—';
  const datePart = parsed.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
  if (dateStr.includes('T') || dateStr.includes(':')) {
    const timePart = parsed.toLocaleTimeString('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    return `${datePart}, ${timePart}`;
  }
  return datePart;
}

/**
 * Resolves the canonical outreach channel for an AI feed item.
 */
function resolveFeedChannel(item: AIBotFeedItem): string {
  return String(item.channel || item.type || '').trim().toLowerCase();
}

/**
 * Merges `/api/ai-feed` events with SMS, Email, WhatsApp, and Call follow-up
 * records stored in `rfq.followUpData.vendors` so database-backed outreach
 * entries are never missing from the AI Activity tab.
 */
export function buildMergedAiOutreachFeed(
  aiFeed: AIBotFeedItem[] = [],
  rfqs: RFQItem[] = []
): AIBotFeedItem[] {
  const safeFeed = Array.isArray(aiFeed) ? aiFeed : [];
  const safeRfqs = Array.isArray(rfqs) ? rfqs : [];
  const normalizedFeed = safeFeed.map((item) => {
    const ch = resolveFeedChannel(item);
    return ch && ch !== item.channel
      ? { ...item, channel: ch as AIBotFeedItem['channel'] }
      : item;
  });

  const seenKeys = new Set<string>(
    normalizedFeed.map(
      (item) =>
        `${String(item.rfqNumber || '').trim()}|${resolveFeedChannel(item)}|${String(item.recipient || '').trim().toLowerCase()}`
    )
  );

  const synthesized: AIBotFeedItem[] = [];
  safeRfqs.forEach((rfq) => {
    const vendors = rfq.followUpData?.vendors;
    if (!Array.isArray(vendors) || vendors.length === 0) return;

    vendors.forEach((v, idx) => {
      const emailObj = typeof v.email === 'object' && v.email !== null ? v.email : null;
      const emailStr = typeof v.email === 'string' ? v.email : '';
      const recipient = String(v.vendorName || emailStr || `Vendor ${idx + 1}`);
      const recipientKey = recipient.trim().toLowerCase();
      const rfqNum = rfq.rfqNumber;
      const rfqLabel = rfq.title || rfqNum;

      const pushIfMissing = (
        channel: 'sms' | 'email' | 'whatsapp' | 'call',
        title: string,
        message: string,
        timestamp?: string
      ) => {
        const key = `${rfqNum}|${channel}|${recipientKey}`;
        if (seenKeys.has(key)) return;
        seenKeys.add(key);
        const effectiveTs = timestamp || rfq.createdAt;
        synthesized.push({
          id: `fup-${rfq.id}-${channel}-${v.vendorId || idx}`,
          timestamp: effectiveTs,
          timeAgo: formatDashboardDate(effectiveTs),
          type: channel,
          channel,
          title,
          message,
          recipient,
          rfqNumber: rfqNum,
          buyerAccountId: rfq.buyerAccountId || undefined,
          status: 'delivered',
        });
      };

      if (v.sms && (v.sms.lastAttempt || v.sms.status !== 'pending')) {
        pushIfMissing('sms', `SMS Follow-Up (${v.sms.status})`, `SMS reminder sent for ${rfqLabel}`, v.sms.lastAttempt);
      }

      const emailStatus = v.email24h?.status || emailObj?.status;
      const emailTs = v.email24h?.lastAttempt || emailObj?.lastAttempt;
      if (v.emailSent || v.email24h?.is24hReminderSent || emailTs || (emailStatus && emailStatus !== 'pending')) {
        pushIfMissing(
          'email',
          `Email Follow-Up (${emailStatus || 'sent'})`,
          `Email reminder sent for ${rfqLabel}`,
          emailTs
        );
      }

      if (v.whatsapp && (v.whatsapp.lastAttempt || v.whatsapp.status !== 'pending')) {
        pushIfMissing(
          'whatsapp',
          `WhatsApp Follow-Up (${v.whatsapp.status})`,
          `WhatsApp reminder sent for ${rfqLabel}`,
          v.whatsapp.lastAttempt
        );
      }

      if (v.call && (v.call.lastAttempt || (v.call.status !== 'not_dispatched' && v.call.status !== 'scheduled'))) {
        pushIfMissing(
          'call',
          `AI Call Follow-Up (${v.call.status})`,
          `Voice follow-up recorded for ${rfqLabel}`,
          v.call.lastAttempt
        );
      }
    });
  });

  return [...normalizedFeed, ...synthesized];
}

/**
 * Scales a positive integer by a date-range factor while preserving at least 1 when input > 0.
 */
function scaleCount(value: number, factor: number): number {
  if (value <= 0) return 0;
  return Math.max(1, Math.round(value * factor));
}

/**
 * Builds the analytical dashboard snapshot from either curated sample data or live workspace RFQs.
 */
export function buildBuyerDashboardSnapshot(params: {
  rfqs: RFQItem[];
  aiFeed: AIBotFeedItem[];
  dateRange: BuyerDashboardDateRange;
  selectedCategory: string;
  useLiveData: boolean;
}): BuyerDashboardAnalyticsSnapshot {
  const { rfqs, aiFeed, dateRange, selectedCategory, useLiveData } = params;
  const rangeMeta =
    BUYER_DASHBOARD_DATE_RANGES.find((r) => r.id === dateRange) || BUYER_DASHBOARD_DATE_RANGES[0];
  const factor = rangeMeta.scaleFactor;
  const isAllCategories = selectedCategory === 'All categories';

  if (!useLiveData) {
    const base = BUYER_DASHBOARD_SAMPLE_SNAPSHOT;
    const categoryRow = isAllCategories
      ? null
      : base.categories.find((c) => c.name === selectedCategory);
    const catFactor = categoryRow ? categoryRow.count / base.activeRfqs : 1;
    const combinedFactor = factor * catFactor;

    const activeRfqs = scaleCount(base.activeRfqs, combinedFactor);
    const awaitingCount = scaleCount(base.awaitingCount, combinedFactor);
    const quotedCount = scaleCount(base.quotedCount, combinedFactor);
    const readyCount = Math.max(1, activeRfqs - awaitingCount - quotedCount);
    const needsActionCount = scaleCount(base.needsActionCount, combinedFactor);
    const funnelCreatedTotal = scaleCount(base.funnelCreatedTotal, combinedFactor);

    const filteredSpreadRows = isAllCategories
      ? base.priceSpreadRows
      : base.priceSpreadRows.filter((row) => row.category === selectedCategory);

    const filteredCategories = isAllCategories
      ? base.categories
      : base.categories.filter((c) => c.name === selectedCategory);

    return {
      ...base,
      activeRfqs,
      awaitingCount,
      quotedCount,
      readyCount,
      needsActionCount,
      funnelCreatedTotal,
      funnelStages: base.funnelStages.map((stage) => ({
        ...stage,
        count: scaleCount(stage.count, combinedFactor),
      })),
      noResponseYetCount: scaleCount(base.noResponseYetCount, combinedFactor),
      actionQueue: base.actionQueue.map((item) => ({
        ...item,
        count: scaleCount(item.count, combinedFactor),
      })),
      totalSpreadLakhs: Number((base.totalSpreadLakhs * combinedFactor).toFixed(1)),
      spreadAcrossRfqsCount: scaleCount(base.spreadAcrossRfqsCount, combinedFactor),
      priceSpreadRows: filteredSpreadRows,
      categories: filteredCategories.map((c) => ({
        ...c,
        count: scaleCount(c.count, factor),
        quotedValueLakhs: Math.max(1, Math.round(c.quotedValueLakhs * factor)),
      })),
      agingBuckets: base.agingBuckets.map((b) => ({
        ...b,
        count: scaleCount(b.count, combinedFactor),
      })),
      deadlinesNext48h: scaleCount(base.deadlinesNext48h, combinedFactor),
      singleSourceRfqs: scaleCount(base.singleSourceRfqs, combinedFactor),
      aiContactedVendors: scaleCount(base.aiContactedVendors, combinedFactor),
      aiSavedHours: scaleCount(base.aiSavedHours, combinedFactor),
    };
  }

  // Live workspace derivation from real RFQs (mirrors backend aggregateBuyerRfqRows rules)
  const getEffectiveQuoteCount = (r: RFQItem): number => {
    const arrLen = Array.isArray(r.quotes) ? r.quotes.length : 0;
    const stored = Math.max(0, Number(r.quotesCount) || 0);
    return Math.max(arrLen, stored);
  };

  const filteredRfqs = rfqs.filter((r) => {
    const st = String(r.status || '').toUpperCase();
    if (st === 'CANCELLED' || st === 'DELETED') return false;
    if (isAllCategories) return true;
    const cat = String((r as { division?: string }).division || r.category || '').trim().toLowerCase();
    return cat === selectedCategory.toLowerCase();
  });

  const activeRfqs = filteredRfqs.length;
  const readyCount = filteredRfqs.filter(
    (r) => getEffectiveQuoteCount(r) >= 3
  ).length;
  const quotedCount = filteredRfqs.filter((r) => {
    const q = getEffectiveQuoteCount(r);
    return q > 0 && q < 3;
  }).length;
  const multipleQuotesCount = filteredRfqs.filter(
    (r) => getEffectiveQuoteCount(r) >= 2
  ).length;
  const awaitingCount = Math.max(0, activeRfqs - readyCount - quotedCount);
  const totalQuotes = filteredRfqs.reduce(
    (acc, r) => acc + getEffectiveQuoteCount(r),
    0
  );
  const avgQuotesPerRfq = activeRfqs > 0 ? Number((totalQuotes / activeRfqs).toFixed(1)) : 0;
  const totalInvited = filteredRfqs.reduce(
    (acc, r) => acc + (r.followUpData?.totalInvited || 0),
    0
  );
  const totalResponded = filteredRfqs.reduce(
    (acc, r) => acc + (r.followUpData?.respondedCount || getEffectiveQuoteCount(r)),
    0
  );
  const supplierResponseRate =
    totalInvited > 0
      ? Math.min(100, Math.round((totalResponded / totalInvited) * 100))
      : activeRfqs > 0
        ? Math.min(100, Math.round(((readyCount + quotedCount) / activeRfqs) * 100))
        : 0;

  const sentCount = filteredRfqs.filter((r) => r.status !== 'Parsing').length;
  const firstQuoteCount = readyCount + quotedCount;
  const poCount = filteredRfqs.filter(
    (r) => r.status === 'PO Generated' || r.status === 'AI Recommended'
  ).length;

  const categoryBuckets = new Map<string, { count: number; budgetSum: number }>();
  filteredRfqs.forEach((r) => {
    const key = r.category || 'General';
    const current = categoryBuckets.get(key) || { count: 0, budgetSum: 0 };
    current.count += 1;
    current.budgetSum += Number(r.budget || 0);
    categoryBuckets.set(key, current);
  });

  const categories = Array.from(categoryBuckets.entries())
    .map(([name, info], idx) => ({
      id: `live-cat-${idx}`,
      name,
      count: info.count,
      quotedValueLakhs: Math.max(1, Math.round(info.budgetSum / 100000)),
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 4);

  const singleSourceRfqs = filteredRfqs.filter(
    (r) => getEffectiveQuoteCount(r) === 1
  ).length;
  const needsActionCount = readyCount + awaitingCount + singleSourceRfqs;

  const livePriceSpreadRows = filteredRfqs
    .map((r) => {
      const amounts = (Array.isArray(r.quotes) ? r.quotes : [])
        .map((q) =>
          Number(
            q.totalPrice ??
              q.subtotal ??
              (q as { amount?: number }).amount ??
              0
          )
        )
        .filter((amt) => Number.isFinite(amt) && amt > 0);
      if (amounts.length === 0) return null;
      const l1Quote = Math.min(...amounts);
      const highestQuote = Math.max(...amounts);
      const spreadAmount = Math.max(0, highestQuote - l1Quote);
      const spreadPercent =
        highestQuote > 0 ? Math.round((spreadAmount / highestQuote) * 100) : 0;
      return {
        id: r.id,
        rfqTitle: r.title,
        rfqNumber: r.rfqNumber,
        createdDate: formatDashboardDate(r.createdAt),
        quotesCount: amounts.length,
        l1Quote,
        highestQuote,
        spreadAmount,
        spreadPercent,
        category: r.category || 'General',
      };
    })
    .filter((row): row is NonNullable<typeof row> => row !== null)
    .sort((a, b) => b.spreadAmount - a.spreadAmount);

  const totalSpreadAmount = livePriceSpreadRows.reduce((acc, row) => acc + row.spreadAmount, 0);
  const totalSpreadLakhs = Number((totalSpreadAmount / 100000).toFixed(1));

  const nowMs = Date.now();
  const dayMs = 86400000;
  let age0to3 = 0;
  let age4to7 = 0;
  let age8to14 = 0;
  let age15Plus = 0;
  let deadlinesNext48h = 0;
  let expiringThisWeekCount = 0;
  let firstQuoteHoursSum = 0;
  let firstQuoteSamples = 0;
  let cycleDaysSum = 0;
  let cycleSamples = 0;

  filteredRfqs.forEach((r) => {
    const createdMs = r.createdAt ? new Date(r.createdAt).getTime() : Number.NaN;
    if (!Number.isNaN(createdMs)) {
      const ageDays = Math.max(0, Math.floor((nowMs - createdMs) / dayMs));
      if (ageDays <= 3) age0to3 += 1;
      else if (ageDays <= 7) age4to7 += 1;
      else if (ageDays <= 14) age8to14 += 1;
      else age15Plus += 1;

      const firstQuoteRaw = Array.isArray(r.quotes) ? (r.quotes[0] as { createdAt?: string; submittedAt?: string } | undefined) : undefined;
      const firstQuoteTs = firstQuoteRaw?.createdAt || firstQuoteRaw?.submittedAt;
      const firstQuoteAt = firstQuoteTs ? new Date(firstQuoteTs).getTime() : Number.NaN;
      if (!Number.isNaN(firstQuoteAt) && firstQuoteAt >= createdMs) {
        firstQuoteHoursSum += (firstQuoteAt - createdMs) / 3600000;
        firstQuoteSamples += 1;
      }

      if (r.status === 'PO Generated' || r.status === 'Closed') {
        const endMs = r.updatedAt ? new Date(r.updatedAt).getTime() : nowMs;
        if (!Number.isNaN(endMs) && endMs >= createdMs) {
          cycleDaysSum += (endMs - createdMs) / dayMs;
          cycleSamples += 1;
        }
      }
    } else {
      age0to3 += 1;
    }

    const deadlineMs = r.targetDeliveryDate ? new Date(r.targetDeliveryDate).getTime() : Number.NaN;
    if (!Number.isNaN(deadlineMs) && deadlineMs >= nowMs) {
      if (deadlineMs - nowMs <= 2 * dayMs) deadlinesNext48h += 1;
      if (deadlineMs - nowMs <= 7 * dayMs) expiringThisWeekCount += 1;
    }
  });

  const timeToFirstQuoteHours =
    firstQuoteSamples > 0 ? Math.round(firstQuoteHoursSum / firstQuoteSamples) : 0;
  const avgCycleTimeDays =
    cycleSamples > 0 ? Number((cycleDaysSum / cycleSamples).toFixed(1)) : 0;

  const l1ByRfqId = new Map<string, number>();
  livePriceSpreadRows.forEach((row) => l1ByRfqId.set(row.id, row.l1Quote));
  const totalSpendAmount = filteredRfqs.reduce((acc, r) => {
    const l1 = l1ByRfqId.get(r.id);
    return acc + (l1 !== undefined ? l1 : Number(r.budget || 0));
  }, 0);
  const totalSpendLakhs = Number((totalSpendAmount / 100000).toFixed(1));

  const mergedFeed = buildMergedAiOutreachFeed(aiFeed, filteredRfqs);
  const aiContactedVendors = Math.max(mergedFeed.length, totalInvited);
  const aiSavedHours = aiContactedVendors > 0 ? Math.max(1, Math.round(aiContactedVendors * 0.15)) : 0;

  return {
    activeRfqs,
    awaitingCount,
    quotedCount,
    readyCount,
    totalSpendLakhs,
    totalQuotations: totalQuotes,
    supplierResponseRate,
    responseRateDeltaPts: 0,
    avgQuotesPerRfq,
    timeToFirstQuoteHours,
    timeToFirstQuoteFasterHours: 0,
    avgCycleTimeDays,
    needsActionCount,
    funnelCreatedTotal: activeRfqs,
    funnelStages: [
      { id: 'created', label: 'Created', count: activeRfqs, barClassName: 'bg-[#1E3A8A] dark:bg-blue-700' },
      { id: 'sent', label: 'Sent to vendors', count: sentCount, barClassName: 'bg-[#1D4ED8] dark:bg-blue-600' },
      { id: 'first_quote', label: 'First quote received', count: firstQuoteCount, barClassName: 'bg-[#3B82F6] dark:bg-blue-500' },
      { id: 'three_plus', label: 'Multiple quotes received', count: multipleQuotesCount, barClassName: 'bg-[#60A5FA] dark:bg-blue-400' },
      { id: 'downloaded', label: 'Comparison downloaded', count: poCount, barClassName: 'bg-[#0F766E] dark:bg-teal-500' },
    ],
    biggestDropLabel: 'Sent → First quote',
    biggestDropPercent:
      sentCount > 0 ? Math.max(0, Math.round(((sentCount - firstQuoteCount) / sentCount) * 100)) : 0,
    noResponseYetCount: awaitingCount,
    totalSpreadLakhs,
    spreadAcrossRfqsCount: livePriceSpreadRows.length,
    priceSpreadRows: livePriceSpreadRows,
    vendorComparison: {
      yourVendorsResponseRate: supplierResponseRate,
      procucevNetworkResponseRate: 0,
      quotesReceivedOwn: totalQuotes,
      quotesReceivedNetwork: 0,
      timesL1Own: livePriceSpreadRows.length,
      timesL1Network: 0,
      newVendorsDiscovered: 0,
      networkLowestSharePercent: 0,
    },
    actionQueue: [
      {
        id: 'act-compare',
        badge: 'COMPARE',
        title: `${readyCount} RFQs ready to compare`,
        subtitle: '3+ quotes in, report not downloaded',
        count: readyCount,
        targetTab: 'quote_intelligence',
      },
      {
        id: 'act-escalate',
        badge: 'STEP IN',
        title: `${awaitingCount} RFQs with zero responses`,
        subtitle: 'Older than 5 days • add Procucev vendors',
        count: awaitingCount,
        targetTab: 'rfqs',
      },
      {
        id: 'act-weak',
        badge: 'FOLLOWUP',
        title: `${singleSourceRfqs} single-quote RFQs`,
        subtitle: 'Only one vendor quoted, little competition',
        count: singleSourceRfqs,
        targetTab: 'rfqs',
      },
      {
        id: 'act-expiring',
        badge: 'EXPIRING',
        title: `${expiringThisWeekCount} quotes expire this week`,
        subtitle: 'Quote validity ends within 7 days',
        count: expiringThisWeekCount,
        targetTab: 'quote_intelligence',
      },
    ],
    categories,
    agingBuckets: [
      { id: 'age-0-3', label: '0-3 days', count: age0to3, tone: 'emerald' as const },
      { id: 'age-4-7', label: '4-7 days', count: age4to7, tone: 'slate' as const },
      { id: 'age-8-14', label: '8-14 days', count: age8to14, tone: 'amber' as const },
      { id: 'age-15-plus', label: '15+ days', count: age15Plus, tone: 'rose' as const },
    ],
    deadlinesNext48h,
    singleSourceRfqs,
    sameVendorL1Count: 0,
    aiContactedVendors,
    aiSavedHours,
  };
}

const SUPPLIER_PIE_COLORS = ['#1D6FF2', '#10B981', '#F59E0B', '#8B5CF6', '#EC4899', '#64748B'];

function formatCategoryLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'Others';
  return trimmed.replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

function buildPieSlices(entries: Array<[string, number]>): BuyerDashboardCategoryPieSlice[] {
  const positive = entries
    .filter(([, count]) => Number.isFinite(count) && count > 0)
    .sort((a, b) => b[1] - a[1]);

  if (positive.length === 0) return [];

  const grouped: Array<[string, number]> = positive.slice(0, 5);
  if (positive.length > 5) {
    const othersSum = positive.slice(5).reduce((sum, [, count]) => sum + count, 0);
    if (othersSum > 0) {
      const existingOthersIdx = grouped.findIndex(([name]) => name.toLowerCase() === 'others');
      if (existingOthersIdx >= 0) {
        grouped[existingOthersIdx] = [grouped[existingOthersIdx][0], grouped[existingOthersIdx][1] + othersSum];
      } else {
        grouped.push(['Others', othersSum]);
      }
    }
  }

  const total = grouped.reduce((sum, [, count]) => sum + count, 0);
  return grouped.map(([name, count], idx) => ({
    id: `slice-${idx}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    name,
    count,
    percent: total > 0 ? Math.round((count / total) * 1000) / 10 : 0,
    color: SUPPLIER_PIE_COLORS[idx % SUPPLIER_PIE_COLORS.length],
  }));
}

function isBuyerOwnedEntry(entry: {
  buyerId?: string;
  buyerAccountId?: string;
  addedByBuyerCompany?: string;
  source?: string;
  vendorCategory?: string;
  isOwnVendor?: boolean;
  isBuyerUploaded?: boolean;
  isProcucevNetwork?: boolean;
}): boolean {
  const cat = String(entry.vendorCategory || '').trim().toLowerCase();
  if (cat === 'client list') return true;
  if (cat === 'procucev network' || cat === 'procucev - ai rec') return false;
  if (entry.isOwnVendor || entry.isBuyerUploaded) return true;
  if (entry.isProcucevNetwork || entry.isBuyerUploaded === false) return false;
  if (entry.buyerId || entry.buyerAccountId || entry.addedByBuyerCompany) return true;
  const src = String(entry.source || '').trim().toLowerCase();
  return (
    src === 'buyer_vendor' ||
    src === 'private_roster' ||
    src === 'buyer_uploaded' ||
    src === 'buyer_manual' ||
    src === 'buyer_excel' ||
    src === 'vendor_master_ingestion' ||
    src === 'historical_purchase_dump'
  );
}

interface SupplierVendorEntry {
  buyerId?: string;
  buyerAccountId?: string;
  addedByBuyerCompany?: string;
  source?: string;
  vendorCategory?: string;
  isOwnVendor?: boolean;
  isBuyerUploaded?: boolean;
  isProcucevNetwork?: boolean;
}

interface SupplierExtendedRfq {
  division?: string;
  invitedVendors?: SupplierVendorEntry[];
  assignedVendors?: SupplierVendorEntry[];
  followUpData?: { vendors?: SupplierVendorEntry[] };
  empanelledVendorsCount?: number;
  vendorIds?: string[];
}

/**
 * Builds live database-backed metrics for the Buyer Dashboard Suppliers tab.
 */
export function buildBuyerSuppliersDashboardMetrics(params: {
  rfqs: RFQItem[];
  vendorSummary: BuyerDashboardVendorSummaryResponse | null;
  categoryFilter?: string;
}): BuyerDashboardSuppliersMetrics {
  const { rfqs, vendorSummary, categoryFilter = 'all' } = params;
  const networkCategoryEntries: Array<[string, number]> = Object.entries(
    vendorSummary?.networkCategoryCounts || {}
  ).map(([key, count]) => [formatCategoryLabel(key), Number(count) || 0]);

  const dbMetrics = vendorSummary?.suppliersRfqMetrics;
  if (dbMetrics) {
    return {
      yourVendorsCount: Number(vendorSummary?.yourVendorsCount) || 0,
      procucevNetworkVendorsCount: Number(vendorSummary?.procucevNetworkVendorsCount) || 0,
      yourQuotesReceived: Number(dbMetrics.yourQuotesReceived) || 0,
      procucevQuotesSourced: Number(dbMetrics.procucevQuotesSourced) || 0,
      yourVendorsInvited: Number(dbMetrics.yourVendorsInvited) || 0,
      procucevVendorsInvited: Number(dbMetrics.procucevVendorsInvited) || 0,
      activeRfqsCount: Number(dbMetrics.activeRfqsCount) || 0,
      rfqInvitedBreakdown: Array.isArray(dbMetrics.rfqInvitedBreakdown) ? dbMetrics.rfqInvitedBreakdown : [],
      rfqCategoryBreakdown: buildPieSlices(
        Object.entries(dbMetrics.rfqCategoryCounts || {}).map(([k, v]) => [k, Number(v) || 0])
      ),
      availableVendorCategories: buildPieSlices(networkCategoryEntries),
      invitedVendorCategories: buildPieSlices(
        Object.entries(dbMetrics.invitedCategoryCounts || {}).map(([k, v]) => [k, Number(v) || 0])
      ),
    };
  }

  const normalizedCategory = categoryFilter.trim().toLowerCase();

  const filteredRfqs = rfqs.filter((rfq) => {
    const st = String(rfq.status || '').toUpperCase();
    if (st === 'CANCELLED' || st === 'DELETED') return false;
    if (normalizedCategory === 'all' || !normalizedCategory) return true;
    const ext = rfq as RFQItem & SupplierExtendedRfq;
    const cat = String(ext.division || rfq.category || '').trim().toLowerCase();
    return cat === normalizedCategory;
  });

  let yourQuotesReceived = 0;
  let procucevQuotesSourced = 0;
  let yourVendorsInvited = 0;
  let procucevVendorsInvited = 0;

  const rfqCategoryCounts = new Map<string, number>();
  const invitedCategoryCounts = new Map<string, number>();
  const rfqInvitedBreakdown: BuyerDashboardSupplierRfqBreakdownRow[] = [];

  for (const rfq of filteredRfqs) {
    const ext = rfq as RFQItem & SupplierExtendedRfq;
    const rfqCat = String(ext.division || rfq.category || 'Others').trim() || 'Others';
    rfqCategoryCounts.set(rfqCat, (rfqCategoryCounts.get(rfqCat) || 0) + 1);

    const quotes = Array.isArray(rfq.quotes) ? rfq.quotes : [];
    const effectiveQuotes = Math.max(quotes.length, Math.max(0, Number(rfq.quotesCount) || 0));
    for (const q of quotes) {
      const qRec = q as unknown as SupplierVendorEntry;
      if (isBuyerOwnedEntry(qRec) || rfq.sourcingMode === 'mode_1') {
        yourQuotesReceived += 1;
      } else {
        procucevQuotesSourced += 1;
      }
    }
    const quoteRemainder = effectiveQuotes - quotes.length;
    if (quoteRemainder > 0) {
      if (rfq.sourcingMode === 'mode_1') {
        yourQuotesReceived += quoteRemainder;
      } else {
        procucevQuotesSourced += quoteRemainder;
      }
    }

    const invitedList =
      (Array.isArray(ext.invitedVendors) && ext.invitedVendors.length > 0 && ext.invitedVendors) ||
      (Array.isArray(ext.assignedVendors) && ext.assignedVendors.length > 0 && ext.assignedVendors) ||
      (Array.isArray(ext.followUpData?.vendors) && ext.followUpData.vendors.length > 0 && ext.followUpData.vendors) ||
      [];
    let rfqOwnInvited = 0;
    let rfqNetworkInvited = 0;

    if (invitedList.length > 0) {
      for (const inv of invitedList) {
        if (isBuyerOwnedEntry(inv)) {
          rfqOwnInvited += 1;
        } else {
          rfqNetworkInvited += 1;
        }
      }
    } else {
      const fallbackTotal =
        Number(ext.empanelledVendorsCount) ||
        (Array.isArray(ext.vendorIds) ? ext.vendorIds.length : 0) ||
        quotes.length;
      if (rfq.sourcingMode === 'mode_1') {
        rfqOwnInvited = fallbackTotal;
      } else {
        rfqNetworkInvited = fallbackTotal;
      }
    }

    yourVendorsInvited += rfqOwnInvited;
    procucevVendorsInvited += rfqNetworkInvited;

    const totalRfqInvited = rfqOwnInvited + rfqNetworkInvited;
    if (totalRfqInvited > 0) {
      invitedCategoryCounts.set(rfqCat, (invitedCategoryCounts.get(rfqCat) || 0) + totalRfqInvited);
    }

    rfqInvitedBreakdown.push({
      rfqId: rfq.id,
      rfqNumber: rfq.rfqNumber || rfq.id,
      title: rfq.title || rfq.rfqNumber || rfq.id,
      category: rfqCat,
      yourVendorsInvited: rfqOwnInvited,
      procucevVendorsInvited: rfqNetworkInvited,
    });
  }

  rfqInvitedBreakdown.sort(
    (a, b) => (b.yourVendorsInvited + b.procucevVendorsInvited) - (a.yourVendorsInvited + a.procucevVendorsInvited)
  );

  return {
    yourVendorsCount: Number(vendorSummary?.yourVendorsCount) || 0,
    procucevNetworkVendorsCount: Number(vendorSummary?.procucevNetworkVendorsCount) || 0,
    yourQuotesReceived,
    procucevQuotesSourced,
    yourVendorsInvited,
    procucevVendorsInvited,
    activeRfqsCount: filteredRfqs.length,
    rfqInvitedBreakdown,
    rfqCategoryBreakdown: buildPieSlices(Array.from(rfqCategoryCounts.entries())),
    availableVendorCategories: buildPieSlices(networkCategoryEntries),
    invitedVendorCategories: buildPieSlices(Array.from(invitedCategoryCounts.entries())),
  };
}
