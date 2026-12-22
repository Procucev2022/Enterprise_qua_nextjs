/**
 * Next follow-up times shown in the RFQ vendor follow-up modal.
 *
 * Every time counts from the RFQ creation time. SMS and email count elapsed time. AI calls and
 * WhatsApp count only the business window, 10:00 to 18:00 IST, on every day of the week.
 *
 * These are display values. The backend chaser scheduler (backend/src/services/rfqChaserScheduler.js)
 * sets its own timers and does not read this module.
 */
import {
  FOLLOW_UP_BUSINESS_HOURS,
  IST_UTC_OFFSET_MINUTES,
  MILLISECONDS_PER_DAY,
  MILLISECONDS_PER_MINUTE,
  RFQ_FOLLOW_UP_DELAY_MINUTES,
  RFQ_MODES,
  isBuyerUploadedVendor,
  normalizeSourcingMode,
  parseRfqTimestamp,
} from './constants';
import type {
  RFQAssignedVendor,
  RFQFollowUpMetrics,
  RFQItem,
  RFQNextFollowUpTimes,
  RfqVendorBreakdown,
  VendorChannelEmail,
  VendorFollowUpRecord,
  VendorOwnershipShape,
} from './types';
import { UI_STRINGS } from './uiStrings';

const IST_OFFSET_MS = IST_UTC_OFFSET_MINUTES * MILLISECONDS_PER_MINUTE;
const BUSINESS_OPEN_MS = FOLLOW_UP_BUSINESS_HOURS.OPEN_MINUTE_OF_DAY * MILLISECONDS_PER_MINUTE;
const BUSINESS_CLOSE_MS = FOLLOW_UP_BUSINESS_HOURS.CLOSE_MINUTE_OF_DAY * MILLISECONDS_PER_MINUTE;
const BUSINESS_WINDOW_MS = BUSINESS_CLOSE_MS - BUSINESS_OPEN_MS;

// The business arithmetic runs on IST wall-clock time, meaning an instant shifted by the IST offset.
// In that form each IST day starts at a multiple of MILLISECONDS_PER_DAY, so no time zone library is needed.

/** Midnight at the start of the IST day that contains `istMs`. */
function istDayStart(istMs: number): number {
  return Math.floor(istMs / MILLISECONDS_PER_DAY) * MILLISECONDS_PER_DAY;
}

/** The first moment at or after `istMs` that falls inside the business window. */
function businessWindowStart(istMs: number): number {
  const dayStart = istDayStart(istMs);
  if (istMs < dayStart + BUSINESS_OPEN_MS) return dayStart + BUSINESS_OPEN_MS;
  if (istMs >= dayStart + BUSINESS_CLOSE_MS) return dayStart + MILLISECONDS_PER_DAY + BUSINESS_OPEN_MS;
  return istMs;
}

/**
 * The instant that comes `minutes` of business time after `startMs`.
 *
 * Time outside 10:00 to 18:00 IST does not count. A start before 10:00 IST counts from 10:00 that day,
 * and a start at or after 18:00 IST counts from 10:00 the next day. A countdown that reaches 18:00
 * before it is used up resumes at 10:00 the next day.
 */
export function addBusinessMinutes(startMs: number, minutes: number): number {
  let cursor = businessWindowStart(startMs + IST_OFFSET_MS);
  let remaining = minutes * MILLISECONDS_PER_MINUTE;
  let available = istDayStart(cursor) + BUSINESS_CLOSE_MS - cursor;
  while (remaining > available) {
    remaining -= available;
    cursor = istDayStart(cursor) + MILLISECONDS_PER_DAY + BUSINESS_OPEN_MS;
    available = BUSINESS_WINDOW_MS;
  }
  return cursor + remaining - IST_OFFSET_MS;
}

function toIsoInstant(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * The next follow-up time for each channel, counted from the RFQ creation time.
 * Prefers server-computed `scheduledTimes` when available so UI and scheduler stay 100% synchronized.
 * Each value is null when `createdAt` cannot be read.
 */
export function computeRFQFollowUpTimes(
  createdAt?: string | null,
  serverScheduledTimes?: Partial<RFQNextFollowUpTimes> | null
): RFQNextFollowUpTimes {
  if (
    serverScheduledTimes &&
    (serverScheduledTimes.sms || serverScheduledTimes.call || serverScheduledTimes.whatsapp || serverScheduledTimes.email)
  ) {
    const createdMs = parseRfqTimestamp(createdAt);
    return {
      call: serverScheduledTimes.call ?? (createdMs !== null ? toIsoInstant(addBusinessMinutes(createdMs, RFQ_FOLLOW_UP_DELAY_MINUTES.CALL)) : null),
      whatsapp: serverScheduledTimes.whatsapp ?? (createdMs !== null ? toIsoInstant(addBusinessMinutes(createdMs, RFQ_FOLLOW_UP_DELAY_MINUTES.WHATSAPP)) : null),
      sms: serverScheduledTimes.sms ?? (createdMs !== null ? toIsoInstant(createdMs + RFQ_FOLLOW_UP_DELAY_MINUTES.SMS * MILLISECONDS_PER_MINUTE) : null),
      email: serverScheduledTimes.email ?? (createdMs !== null ? toIsoInstant(createdMs + RFQ_FOLLOW_UP_DELAY_MINUTES.EMAIL * MILLISECONDS_PER_MINUTE) : null),
    };
  }
  const createdMs = parseRfqTimestamp(createdAt);
  if (createdMs === null) return { call: null, whatsapp: null, sms: null, email: null };
  return {
    call: toIsoInstant(addBusinessMinutes(createdMs, RFQ_FOLLOW_UP_DELAY_MINUTES.CALL)),
    whatsapp: toIsoInstant(addBusinessMinutes(createdMs, RFQ_FOLLOW_UP_DELAY_MINUTES.WHATSAPP)),
    sms: toIsoInstant(createdMs + RFQ_FOLLOW_UP_DELAY_MINUTES.SMS * MILLISECONDS_PER_MINUTE),
    email: toIsoInstant(createdMs + RFQ_FOLLOW_UP_DELAY_MINUTES.EMAIL * MILLISECONDS_PER_MINUTE),
  };
}

export function isFollowUpVendorQuoted(
  vendor?: Pick<VendorFollowUpRecord, 'bidStatus' | 'overallStatus'> | null
): boolean {
  if (!vendor) return false;
  return (
    vendor.bidStatus === 'Submitted' ||
    vendor.bidStatus === 'Quote Submitted' ||
    vendor.overallStatus === 'Responded'
  );
}

const NOT_DISPATCHED_CHANNEL = { status: 'not_dispatched' as const, lastAttempt: '' };

function readEmailChannelStatus(vendor: VendorFollowUpRecord): string {
  const rec = vendor as VendorFollowUpRecord & { email?: string | VendorChannelEmail };
  if (rec.email && typeof rec.email === 'object' && rec.email.status) {
    return rec.email.status;
  }
  return '';
}

function isEmailEscalationDispatched(vendor: VendorFollowUpRecord): boolean {
  const email24hStatus = vendor.email24h?.status || '';
  const rawEmailStatus = readEmailChannelStatus(vendor);
  return Boolean(
    vendor.email24h?.is24hReminderSent ||
    email24hStatus === 'sent' ||
    email24hStatus === 'delivered' ||
    email24hStatus === 'reminded_24h' ||
    rawEmailStatus === 'sent' ||
    rawEmailStatus === 'delivered'
  );
}

function mapAssignedVendorToFollowUp(
  av: NonNullable<RFQItem['assignedVendors']>[number],
  idx: number,
  notRecordedLabel: string
): VendorFollowUpRecord {
  const isStr = typeof av === 'string';
  const name = isStr ? av : av.name || notRecordedLabel;
  const id = isStr ? `v-${idx + 1}` : av.id || `v-${idx + 1}`;
  const contact = isStr ? '' : av.contactPerson || '';
  const avRecord = av as {
    phone?: string;
    mobile?: string;
    mobileNumber?: string;
    email?: string;
    corporateEmail?: string;
    contactEmail?: string;
    source?: string;
    vendorCategory?: string;
    isBuyerUploaded?: boolean;
    isProcucevNetwork?: boolean;
    isOwnVendor?: boolean;
  };
  const phone = isStr ? '' : avRecord.phone || avRecord.mobile || avRecord.mobileNumber || '';
  const email = isStr
    ? undefined
    : avRecord.email || avRecord.corporateEmail || avRecord.contactEmail || undefined;
  const companyName = isStr ? av : av.companyName || av.name || notRecordedLabel;
  return {
    vendorId: id,
    vendorName: name,
    companyName,
    contactPerson: contact,
    phone,
    vendorPhone: phone || null,
    ...(email ? { email, vendorEmail: email } : {}),
    ...(!isStr && avRecord.source ? { source: avRecord.source } : {}),
    ...(!isStr && avRecord.vendorCategory ? { vendorCategory: avRecord.vendorCategory } : {}),
    ...(!isStr && avRecord.isBuyerUploaded !== undefined ? { isBuyerUploaded: avRecord.isBuyerUploaded } : {}),
    ...(!isStr && avRecord.isProcucevNetwork !== undefined ? { isProcucevNetwork: avRecord.isProcucevNetwork } : {}),
    ...(!isStr && avRecord.isOwnVendor !== undefined ? { isOwnVendor: avRecord.isOwnVendor } : {}),
    overallStatus: 'Pending' as const,
    lastInteraction: '',
    bidStatus: 'Pending' as const,
    call: NOT_DISPATCHED_CHANNEL,
    whatsapp: NOT_DISPATCHED_CHANNEL,
    sms: NOT_DISPATCHED_CHANNEL,
  };
}

/**
 * Normalizes `rfq.followUpData.vendors` (merging any `rfq.assignedVendors` missing from the
 * follow-up array, or falling back to `rfq.assignedVendors` when no telemetry array exists)
 * so rows always carry vendorId, vendorName, and status fields.
 */
export function normalizeFollowUpVendors(
  rfq: Pick<RFQItem, 'followUpData' | 'assignedVendors'>,
  notRecordedLabel: string = UI_STRINGS.recordPlaceholders.notRecorded
): VendorFollowUpRecord[] {
  const followUp = rfq.followUpData;
  const assignedList = (rfq.assignedVendors || []).filter(
    (av): av is NonNullable<typeof av> => Boolean(av)
  );
  let rawVendors: VendorFollowUpRecord[];
  if (Array.isArray(followUp?.vendors)) {
    const existingIds = new Set<string>();
    const existingNames = new Set<string>();
    for (const v of followUp.vendors) {
      if (!v) continue;
      const vid = String(v.vendorId || v.id || '').trim().toLowerCase();
      const vname = String(v.vendorName || v.name || v.companyName || '').trim().toLowerCase();
      if (vid) existingIds.add(vid);
      if (vname) existingNames.add(vname);
    }
    const missingAssigned = assignedList
      .filter((av) => {
        if (typeof (av as unknown) === 'string') {
          const key = String(av).trim().toLowerCase();
          return Boolean(key && !existingIds.has(key) && !existingNames.has(key));
        }
        const avId = String(av.id || '').trim().toLowerCase();
        const avName = String(av.companyName || av.name || '').trim().toLowerCase();
        if (avId && existingIds.has(avId)) return false;
        if (avName && existingNames.has(avName)) return false;
        return Boolean(avId || avName);
      })
      .map((av, idx) => mapAssignedVendorToFollowUp(av, followUp.vendors.length + idx, notRecordedLabel));
    rawVendors = missingAssigned.length > 0 ? [...followUp.vendors, ...missingAssigned] : followUp.vendors;
  } else {
    rawVendors = assignedList.map((av, idx) => mapAssignedVendorToFollowUp(av, idx, notRecordedLabel));
  }

  return rawVendors.map((v, idx) => {
    const bidStatus = v.bidStatus || 'Pending';
    const overallStatus = v.overallStatus || (isFollowUpVendorQuoted({ bidStatus, overallStatus: 'Pending' }) ? 'Responded' : 'Pending');
    const resolvedName = v.vendorName || v.name || notRecordedLabel;
    const resolvedId = v.vendorId || v.id || `v-${idx + 1}`;
    const fallbackEmailChannel =
      !v.email24h && v.email && typeof v.email === 'object' ? v.email : v.email24h;
    const vRecord = v as VendorFollowUpRecord & {
      corporateEmail?: string;
      contactEmail?: string;
      mobile?: string;
      mobileNumber?: string;
    };
    const resolvedEmail =
      typeof v.vendorEmail === 'string' && v.vendorEmail
        ? v.vendorEmail
        : typeof v.email === 'string' && v.email
          ? v.email
          : typeof vRecord.corporateEmail === 'string' && vRecord.corporateEmail
            ? vRecord.corporateEmail
            : typeof vRecord.contactEmail === 'string' && vRecord.contactEmail
              ? vRecord.contactEmail
              : null;
    const resolvedPhone = v.phone || v.vendorPhone || vRecord.mobile || vRecord.mobileNumber || '';
    return {
      ...v,
      vendorId: resolvedId,
      vendorName: resolvedName,
      companyName: v.companyName || resolvedName,
      phone: resolvedPhone,
      vendorPhone: resolvedPhone || null,
      ...(resolvedEmail ? { vendorEmail: resolvedEmail } : {}),
      bidStatus,
      overallStatus,
      call: v.call || NOT_DISPATCHED_CHANNEL,
      whatsapp: v.whatsapp || NOT_DISPATCHED_CHANNEL,
      sms: v.sms || NOT_DISPATCHED_CHANNEL,
      email24h: fallbackEmailChannel,
    };
  });
}

/**
 * Computes consistent follow-up counts for an RFQ by reconciling summary counters with
 * per-vendor dispatch telemetry and submitted quotes (preserving undefined when followUpData is absent).
 */
export function computeRFQFollowUpMetrics(
  rfq: Pick<RFQItem, 'followUpData' | 'assignedVendors' | 'procucevVendorCount' | 'quotesCount' | 'quotes'>
): RFQFollowUpMetrics {
  const followUp = rfq.followUpData;
  const hasFollowUp = Boolean(followUp);
  const vendors = Array.isArray(followUp?.vendors) ? followUp.vendors : [];

  const vendorCallConnected = vendors.filter(
    (v) => v?.call?.status === 'connected' || v?.call?.status === 'completed'
  ).length;
  const vendorWaRead = vendors.filter(
    (v) => v?.whatsapp?.status === 'read' || v?.whatsapp?.status === 'replied'
  ).length;
  const vendorWaDelivered = vendors.filter((v) =>
    ['sent', 'delivered', 'read', 'replied'].includes(v?.whatsapp?.status || '')
  ).length;
  const vendorWaReplied = vendors.filter((v) => v?.whatsapp?.status === 'replied').length;
  const vendorSmsDelivered = vendors.filter((v) =>
    ['sent', 'delivered', 'clicked'].includes(v?.sms?.status || '')
  ).length;
  const vendorEmailEscalated = vendors.filter((v) => v && isEmailEscalationDispatched(v)).length;
  const vendorEmailDelivered = vendors.filter(
    (v) => v && (Boolean(v.emailSent) || isEmailEscalationDispatched(v))
  ).length;

  const quotesCount = Math.max(Array.isArray(rfq.quotes) ? rfq.quotes.length : 0, rfq.quotesCount || 0);
  const vendorResponded = vendors.filter(
    (v) => isFollowUpVendorQuoted(v)
  ).length;

  const hasFullRoster =
    Array.isArray(rfq.assignedVendors) && rfq.assignedVendors.length > 0 && vendors.length > 0;
  const mergedRosterCount = hasFullRoster ? normalizeFollowUpVendors(rfq).length : 0;
  const hasStaleInflatedTotal =
    hasFullRoster &&
    typeof rfq.procucevVendorCount === 'number' &&
    rfq.procucevVendorCount > 0 &&
    rfq.procucevVendorCount <= mergedRosterCount &&
    (followUp?.totalInvited || 0) > mergedRosterCount;
  const totalVendors = hasStaleInflatedTotal
    ? mergedRosterCount
    : Math.max(
        rfq.assignedVendors?.length || 0,
        rfq.procucevVendorCount || 0,
        followUp?.totalInvited || 0,
        followUp?.whatsappStats?.total || 0,
        followUp?.smsStats?.total || 0,
        followUp?.emailStats?.total || 0,
        mergedRosterCount || vendors.length
      );

  const rawTotalInvited =
    followUp?.totalInvited ?? (mergedRosterCount || vendors.length || rfq.assignedVendors?.length || 0);
  const totalInvited = hasStaleInflatedTotal
    ? mergedRosterCount
    : hasFullRoster && mergedRosterCount > rawTotalInvited && rfq.assignedVendors && rfq.assignedVendors.length > vendors.length
      ? mergedRosterCount
      : rawTotalInvited;

  const computeChannelTotal = (statTotal?: number) =>
    hasStaleInflatedTotal
      ? mergedRosterCount
      : Math.max(statTotal ?? 0, followUp?.totalInvited ?? 0, mergedRosterCount || vendors.length);

  return {
    hasFollowUp,
    totalVendors,
    totalInvited,
    responded: Math.max(followUp?.respondedCount || 0, quotesCount, vendorResponded),
    callConnected:
      hasFollowUp && (followUp?.callStats?.connected !== undefined || vendorCallConnected > 0)
        ? Math.max(followUp?.callStats?.connected || 0, vendorCallConnected)
        : undefined,
    callTotal: followUp?.callStats?.total,
    waRead:
      hasFollowUp && (followUp?.whatsappStats?.read !== undefined || vendorWaRead > 0)
        ? Math.max(followUp?.whatsappStats?.read || 0, vendorWaRead)
        : undefined,
    waDelivered: hasFollowUp
      ? Math.max(
          followUp?.whatsappStats?.sent || 0,
          followUp?.whatsappStats?.read || 0,
          followUp?.whatsappStats?.delivered || 0,
          vendorWaDelivered
        )
      : undefined,
    waReplied: hasFollowUp
      ? Math.max(
          followUp?.whatsappStats?.replied || 0,
          vendorWaReplied,
          vendorResponded,
          quotesCount
        )
      : undefined,
    waTotal: hasFollowUp ? computeChannelTotal(followUp?.whatsappStats?.total) : undefined,
    smsDelivered: hasFollowUp
      ? Math.max(
          followUp?.smsStats?.sent || 0,
          followUp?.smsStats?.delivered || 0,
          vendorSmsDelivered
        )
      : undefined,
    smsTotal: hasFollowUp ? computeChannelTotal(followUp?.smsStats?.total) : undefined,
    emailEscalationsSent: hasFollowUp
      ? Math.max(
          followUp?.emailStats?.sent24h || 0,
          followUp?.emailStats?.delivered || 0,
          vendorEmailEscalated
        )
      : undefined,
    emailDelivered: hasFollowUp
      ? Math.max(
          followUp?.emailStats?.delivered || 0,
          followUp?.emailStats?.sent24h || 0,
          vendorEmailDelivered
        )
      : undefined,
    emailTotal: hasFollowUp ? computeChannelTotal(followUp?.emailStats?.total) : undefined,
  };
}

type InvitedVendorEntry = RFQAssignedVendor | VendorFollowUpRecord | string;

function toOwnershipShape(entry: InvitedVendorEntry): VendorOwnershipShape | null {
  return typeof entry === 'string' ? null : (entry as VendorOwnershipShape);
}

function findMatchingOwnershipRecord(
  entry: InvitedVendorEntry,
  secondary: InvitedVendorEntry[]
): VendorOwnershipShape | null {
  if (secondary.length === 0) return null;
  const entryObj = typeof entry === 'string' ? null : (entry as RFQAssignedVendor & VendorFollowUpRecord);
  const entryId = String(entryObj?.id || entryObj?.vendorId || '').trim().toLowerCase();
  const entryName = String(
    typeof entry === 'string' ? entry : (entryObj?.name || entryObj?.vendorName || '')
  ).trim().toLowerCase();

  for (const candidate of secondary) {
    if (!candidate || typeof candidate === 'string') continue;
    const candObj = candidate as RFQAssignedVendor & VendorFollowUpRecord;
    const candId = String(candObj.id || candObj.vendorId || '').trim().toLowerCase();
    const candName = String(candObj.name || candObj.vendorName || '').trim().toLowerCase();
    if ((entryId && candId && entryId === candId) || (entryName && candName && entryName === candName)) {
      return candObj as VendorOwnershipShape;
    }
  }
  return null;
}

function countBuyerUploadedInvitedVendors(
  rfq: Pick<RFQItem, 'assignedVendors' | 'followUpData'>
): number {
  const assigned = Array.isArray(rfq.assignedVendors) ? rfq.assignedVendors.filter(Boolean) : [];
  const followUpVendors = Array.isArray(rfq.followUpData?.vendors) ? rfq.followUpData.vendors.filter(Boolean) : [];
  const primary = assigned.length >= followUpVendors.length ? assigned : followUpVendors;
  const secondary = primary === assigned ? followUpVendors : assigned;

  return primary.reduce((count, entry) => {
    const shape = toOwnershipShape(entry);
    if (isBuyerUploadedVendor(shape)) return count + 1;
    if (shape && (shape.isBuyerUploaded === false || shape.isProcucevNetwork)) return count;
    const matched = findMatchingOwnershipRecord(entry, secondary);
    return isBuyerUploadedVendor(matched) ? count + 1 : count;
  }, 0);
}

/**
 * Resolves the exact total invited vendor denominator (`N`) displayed in the
 * Buyer Dashboard's `WA x/N`, `SMS x/N`, `Email x/N`, and `responded/N` pills.
 */
export function resolveOutreachTotalInvited(metrics: RFQFollowUpMetrics): number {
  return Math.max(
    metrics.totalInvited ?? 0,
    metrics.totalVendors,
    metrics.waTotal ?? 0,
    metrics.smsTotal ?? 0,
    metrics.emailTotal ?? 0
  );
}

/**
 * Computes the Buyer vs. Procucev vendor breakdown for an RFQ row while enforcing
 * the invariant `buyerVendors + procucevVendors === totalInvited`.
 */
export function getRfqVendorBreakdown(
  rfq: Pick<
    RFQItem,
    'sourcingMode' | 'followUpData' | 'assignedVendors' | 'procucevVendorCount' | 'quotesCount' | 'quotes'
  >,
  precomputedMetrics?: RFQFollowUpMetrics
): RfqVendorBreakdown {
  const metrics = precomputedMetrics ?? computeRFQFollowUpMetrics(rfq);
  const totalInvited = resolveOutreachTotalInvited(metrics);
  const mode = normalizeSourcingMode(rfq.sourcingMode);

  if (mode === RFQ_MODES.MODE_0) {
    return {
      totalInvited,
      buyerVendors: 0,
      procucevVendors: totalInvited,
    };
  }

  if (mode === RFQ_MODES.MODE_1) {
    return {
      totalInvited,
      buyerVendors: totalInvited,
      procucevVendors: 0,
    };
  }

  const rawBuyerCount = countBuyerUploadedInvitedVendors(rfq);
  const buyerVendors = Math.min(totalInvited, Math.max(0, rawBuyerCount));
  const procucevVendors = Math.max(0, totalInvited - buyerVendors);
  return {
    totalInvited,
    buyerVendors,
    procucevVendors,
  };
}
