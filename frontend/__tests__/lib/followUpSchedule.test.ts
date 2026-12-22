import {
  addBusinessMinutes,
  computeRFQFollowUpMetrics,
  computeRFQFollowUpTimes,
  getRfqVendorBreakdown,
  isFollowUpVendorQuoted,
  normalizeFollowUpVendors,
  resolveOutreachTotalInvited,
} from '@/lib/followUpSchedule';
import type { RFQFollowUpBreakdown, RFQItem, VendorFollowUpRecord } from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';

/** The ISO instant for a wall-clock time in India, e.g. istInstant('2026-11-11T12:40'). */
const istInstant = (local: string): string => new Date(Date.parse(`${local}:00+05:30`)).toISOString();

describe('computeRFQFollowUpTimes', () => {
  it('counts SMS and email from the creation time, with no business-hours limit', () => {
    const times = computeRFQFollowUpTimes(istInstant('2026-11-11T19:30'));
    expect(times.sms).toBe(istInstant('2026-11-11T19:35'));
    expect(times.email).toBe(istInstant('2026-11-12T19:30'));
  });

  it('counts the AI call and WhatsApp inside 9 AM - 9 PM IST when the RFQ is created inside them', () => {
    const times = computeRFQFollowUpTimes(istInstant('2026-11-11T12:40'));
    // 8h20m remain before 21:00, so the 6-hour call finishes same day at 18:40 IST.
    expect(times.call).toBe(istInstant('2026-11-11T18:40'));
    // 8h20m remain on the 11th, so 3h40m of the 12-hour WhatsApp countdown falls on the 12th from 09:00 -> 12:40 IST.
    expect(times.whatsapp).toBe(istInstant('2026-11-12T12:40'));
  });

  it('starts the countdown at 09:00 the same day when the RFQ is created at 07:00 IST (before 9 AM)', () => {
    const times = computeRFQFollowUpTimes(istInstant('2026-11-11T07:00'));
    expect(times.sms).toBe(istInstant('2026-11-11T07:05'));
    expect(times.call).toBe(istInstant('2026-11-11T15:00'));
    expect(times.whatsapp).toBe(istInstant('2026-11-11T21:00'));
    expect(times.email).toBe(istInstant('2026-11-12T07:00'));
  });

  it('starts the countdown at 09:00 the same day when the RFQ is created exactly at 09:00 IST', () => {
    const times = computeRFQFollowUpTimes(istInstant('2026-11-11T09:00'));
    expect(times.call).toBe(istInstant('2026-11-11T15:00'));
    expect(times.whatsapp).toBe(istInstant('2026-11-11T21:00'));
  });

  it('carries the countdown into the next day when created at 18:00 IST (crosses 9 PM)', () => {
    const times = computeRFQFollowUpTimes(istInstant('2026-11-11T18:00'));
    // 3 hours fit before 21:00, so the 6-hour call has 3 hours left: 12:00 PM next day.
    expect(times.sms).toBe(istInstant('2026-11-11T18:05'));
    expect(times.call).toBe(istInstant('2026-11-12T12:00'));
    // 3 hours fit before 21:00 and 9 hours remain from 09:00 next day: 18:00 (6:00 PM) next day.
    expect(times.whatsapp).toBe(istInstant('2026-11-12T18:00'));
    expect(times.email).toBe(istInstant('2026-11-12T18:00'));
  });

  it('starts the countdown at 09:00 the next day when the RFQ is created at 22:30 IST (after 9 PM)', () => {
    const times = computeRFQFollowUpTimes(istInstant('2026-11-11T22:30'));
    expect(times.sms).toBe(istInstant('2026-11-11T22:35'));
    expect(times.call).toBe(istInstant('2026-11-12T15:00'));
    expect(times.whatsapp).toBe(istInstant('2026-11-12T21:00'));
    expect(times.email).toBe(istInstant('2026-11-12T22:30'));
  });

  it('treats exactly 21:00 IST as after the window closes', () => {
    const times = computeRFQFollowUpTimes(istInstant('2026-11-11T21:00'));
    expect(times.call).toBe(istInstant('2026-11-12T15:00'));
    expect(times.whatsapp).toBe(istInstant('2026-11-12T21:00'));
  });

  it('keeps counting across days when little of the window is left', () => {
    // One minute of business time remains on the 11th, so the 6-hour call needs 359 more minutes on the 12th.
    const times = computeRFQFollowUpTimes(istInstant('2026-11-11T20:59'));
    expect(times.call).toBe(istInstant('2026-11-12T14:59'));
    // The 12-hour WhatsApp countdown needs 719 more minutes from 09:00 on the 12th -> 20:59 on the 12th.
    expect(times.whatsapp).toBe(istInstant('2026-11-12T20:59'));
  });

  it('counts Saturday and Sunday as business days, since the window applies every day', () => {
    // 14 Nov 2026 is a Saturday and 15 Nov 2026 is a Sunday.
    const times = computeRFQFollowUpTimes(istInstant('2026-11-14T11:00'));
    expect(times.call).toBe(istInstant('2026-11-14T17:00'));
    // 10 hours fit on the 14th (11:00 to 21:00). The remaining 2 hours fall on the 15th, from 09:00 to 11:00.
    expect(times.whatsapp).toBe(istInstant('2026-11-15T11:00'));
  });

  it('reads a zone-less MySQL timestamp as UTC', () => {
    // 07:10 UTC is 12:40 IST, the same moment as the creation time in the first business-hours case.
    expect(computeRFQFollowUpTimes('2026-11-11 07:10:00').call).toBe(istInstant('2026-11-11T18:40'));
  });

  it('reads a date-only creation date as midnight UTC, which is 05:30 IST', () => {
    const times = computeRFQFollowUpTimes('2026-08-29');
    // 05:30 IST is before the window opens, so the countdown starts at 09:00 that day.
    expect(times.call).toBe(istInstant('2026-08-29T15:00'));
    expect(times.whatsapp).toBe(istInstant('2026-08-29T21:00'));
    expect(times.sms).toBe(istInstant('2026-08-29T05:35'));
    expect(times.email).toBe(istInstant('2026-08-30T05:30'));
  });

  it.each([[undefined], [null], [''], ['not a date']])('returns no time for an unreadable creation value %p', (createdAt) => {
    expect(computeRFQFollowUpTimes(createdAt)).toEqual({ call: null, whatsapp: null, sms: null, email: null });
  });
});

describe('addBusinessMinutes', () => {
  it('returns the same instant for zero minutes inside the window', () => {
    const start = Date.parse('2026-11-11T12:40:00+05:30');
    expect(addBusinessMinutes(start, 0)).toBe(start);
  });

  it('moves a zero-minute start before the window up to 09:00 that day', () => {
    expect(addBusinessMinutes(Date.parse('2026-11-11T08:00:00+05:30'), 0)).toBe(Date.parse('2026-11-11T09:00:00+05:30'));
  });

  it('moves a zero-minute start after the window up to 09:00 the next day', () => {
    expect(addBusinessMinutes(Date.parse('2026-11-11T21:30:00+05:30'), 0)).toBe(Date.parse('2026-11-12T09:00:00+05:30'));
  });
});

describe('normalizeFollowUpVendors', () => {
  it('falls back to assignedVendors when followUpData.vendors is omitted', () => {
    const rows = normalizeFollowUpVendors({
      assignedVendors: [
        { id: 'v-a1', name: 'Assigned Vendor A', contactPerson: 'Ravi', phone: '9876543210' },
        { id: '', name: '' },
      ],
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      vendorId: 'v-a1',
      vendorName: 'Assigned Vendor A',
      contactPerson: 'Ravi',
      phone: '9876543210',
      overallStatus: 'Pending',
      bidStatus: 'Pending',
      call: { status: 'not_dispatched' },
      whatsapp: { status: 'not_dispatched' },
      sms: { status: 'not_dispatched' },
    });
    expect(rows[1]).toMatchObject({
      vendorId: 'v-2',
      vendorName: UI_STRINGS.recordPlaceholders.notRecorded,
      contactPerson: '',
      phone: '',
    });
  });

  it('returns an empty list when neither followUpData.vendors nor assignedVendors exist', () => {
    expect(normalizeFollowUpVendors({})).toEqual([]);
  });

  it('normalizes legacy id/name keys, derived overallStatus, and nested email channel objects', () => {
    const emailObj = { status: 'sent' as const, is24hReminderSent: true, lastAttempt: '2026-11-17T10:00:00Z' };
    const rows = normalizeFollowUpVendors({
      followUpData: {
        rfqNumber: 'RFQ-LEGACY-1',
        totalInvited: 3,
        respondedCount: 1,
        autoChasingEnabled: true,
        callStats: { total: 0, connected: 0, avgDuration: '0s' },
        whatsappStats: { total: 3, delivered: 0, read: 0, replied: 0 },
        smsStats: { total: 3, delivered: 0, clicked: 0 },
        emailStats: { total: 3, sent24h: 0, opened: 0 },
        vendors: [
          {
            id: 'legacy-v1',
            name: 'Legacy Name Co',
            bidStatus: 'Submitted',
            email: emailObj,
            lastInteraction: '2026-11-17T10:05:00Z',
          } as unknown as VendorFollowUpRecord,
          {
            vendorId: '',
            vendorName: '',
            email: 'plain@vendor.test',
            lastInteraction: '',
          } as unknown as VendorFollowUpRecord,
          {
            vendorId: 'v-full',
            vendorName: 'Full Record Co',
            phone: '',
            contactPerson: '',
            overallStatus: 'Escalated',
            lastInteraction: '2026-11-17T11:00:00Z',
            bidStatus: 'Pending',
            call: { status: 'connected', lastAttempt: '2026-11-17T11:00:00Z' },
            whatsapp: { status: 'read', lastAttempt: '2026-11-17T11:00:00Z' },
            sms: { status: 'sent', lastAttempt: '2026-11-17T11:00:00Z' },
            email24h: { is24hReminderSent: true, status: 'delivered', lastAttempt: '2026-11-17T11:00:00Z' },
          },
        ],
      },
    });

    expect(rows[0]).toMatchObject({
      vendorId: 'legacy-v1',
      vendorName: 'Legacy Name Co',
      bidStatus: 'Submitted',
      overallStatus: 'Responded',
      email24h: emailObj,
      call: { status: 'not_dispatched' },
      whatsapp: { status: 'not_dispatched' },
      sms: { status: 'not_dispatched' },
    });
    expect(rows[1]).toMatchObject({
      vendorId: 'v-2',
      vendorName: UI_STRINGS.recordPlaceholders.notRecorded,
      bidStatus: 'Pending',
      overallStatus: 'Pending',
      email24h: undefined,
    });
    expect(rows[2]).toMatchObject({
      vendorId: 'v-full',
      vendorName: 'Full Record Co',
      overallStatus: 'Escalated',
      email24h: { is24hReminderSent: true, status: 'delivered' },
    });
  });
});

describe('computeRFQFollowUpMetrics', () => {
  it('returns undefined channel telemetry when followUpData is absent', () => {
    const metrics = computeRFQFollowUpMetrics({
      procucevVendorCount: 4,
      quotesCount: 1,
      quotes: [],
    });
    expect(metrics).toEqual({
      hasFollowUp: false,
      totalVendors: 4,
      totalInvited: 0,
      responded: 1,
      callConnected: undefined,
      callTotal: undefined,
      waRead: undefined,
      waDelivered: undefined,
      waReplied: undefined,
      waTotal: undefined,
      smsDelivered: undefined,
      smsTotal: undefined,
      emailEscalationsSent: undefined,
      emailDelivered: undefined,
      emailTotal: undefined,
    });
  });

  it('reconciles summary sent/replied/delivered counts with per-vendor channel statuses and quotes', () => {
    const metrics = computeRFQFollowUpMetrics({
      assignedVendors: [{ id: 'a1', name: 'A1' }],
      quotesCount: 1,
      quotes: [{ id: 'q1' } as unknown as RFQItem['quotes'][number]],
      followUpData: {
        rfqNumber: 'RFQ-METRICS-1',
        totalInvited: 4,
        respondedCount: 0,
        autoChasingEnabled: true,
        callStats: { connected: 0, total: 3, avgDuration: '0s' },
        whatsappStats: { sent: 2, delivered: 1, read: 0, replied: 0, total: 5 },
        smsStats: { sent: 4, delivered: 0, clicked: 0, total: 5 },
        emailStats: { sent24h: 2, delivered: 0, opened: 0, total: 5 },
        vendors: [
          {
            vendorId: 'v1',
            vendorName: 'Vendor 1',
            phone: '',
            contactPerson: '',
            overallStatus: 'Pending',
            lastInteraction: '',
            bidStatus: 'Pending',
            call: { status: 'connected', lastAttempt: '' },
            whatsapp: { status: 'read', lastAttempt: '' },
            sms: { status: 'sent', lastAttempt: '' },
            email24h: { is24hReminderSent: false, status: 'sent', lastAttempt: '' },
          },
          {
            vendorId: 'v2',
            vendorName: 'Vendor 2',
            phone: '',
            contactPerson: '',
            overallStatus: 'Responded',
            lastInteraction: '',
            bidStatus: 'Submitted',
            call: { status: 'completed', lastAttempt: '' },
            whatsapp: { status: 'replied', lastAttempt: '' },
            sms: { status: 'delivered', lastAttempt: '' },
            email: { status: 'delivered', is24hReminderSent: true, lastAttempt: '' },
          },
          {
            vendorId: 'v3',
            vendorName: 'Vendor 3',
            phone: '',
            contactPerson: '',
            overallStatus: 'Pending',
            lastInteraction: '',
            bidStatus: 'Pending',
            call: { status: 'in_progress', lastAttempt: '' },
            whatsapp: { status: 'delivered', lastAttempt: '' },
            sms: { status: 'clicked', lastAttempt: '' },
            emailSent: true,
          },
          {
            vendorId: 'v4',
            vendorName: 'Vendor 4',
            phone: '',
            contactPerson: '',
            overallStatus: 'Pending',
            lastInteraction: '',
            bidStatus: 'Pending',
            whatsapp: { status: 'pending', lastAttempt: '' },
            email24h: { is24hReminderSent: true, status: 'reminded_24h', lastAttempt: '' },
          } as unknown as VendorFollowUpRecord,
        ],
      },
    });

    expect(metrics).toMatchObject({
      hasFollowUp: true,
      totalVendors: 5,
      totalInvited: 4,
      responded: 1,
      callConnected: 2,
      callTotal: 3,
      waRead: 2,
      waDelivered: 3,
      waReplied: 1,
      waTotal: 5,
      smsDelivered: 4,
      smsTotal: 5,
      emailEscalationsSent: 3,
      emailDelivered: 4,
      emailTotal: 5,
    });
  });

  it('handles sparse followUpData with empty stats, non-array vendors, and connected vendors without callStats', () => {
    const withEmptyStats = computeRFQFollowUpMetrics({
      assignedVendors: [{ id: 'a1', name: 'A1' }, { id: 'a2', name: 'A2' }],
      quotesCount: 0,
      quotes: [],
      followUpData: {
        vendors: undefined as unknown as VendorFollowUpRecord[],
      } as unknown as RFQFollowUpBreakdown,
    });
    expect(withEmptyStats).toMatchObject({
      hasFollowUp: true,
      totalVendors: 2,
      totalInvited: 2,
      responded: 0,
      callConnected: undefined,
      waRead: undefined,
      waDelivered: 0,
      waReplied: 0,
      waTotal: 0,
      smsDelivered: 0,
      smsTotal: 0,
      emailEscalationsSent: 0,
      emailDelivered: 0,
      emailTotal: 0,
    });

    const withVendorFallbackOnly = computeRFQFollowUpMetrics({
      quotesCount: 0,
      quotes: [],
      followUpData: {
        totalInvited: 3,
        vendors: [
          {
            vendorId: 'v1',
            vendorName: 'One',
            phone: '',
            contactPerson: '',
            overallStatus: 'Pending',
            lastInteraction: '',
            bidStatus: 'Pending',
            call: { status: 'connected', lastAttempt: '' },
            whatsapp: { status: 'read', lastAttempt: '' },
            sms: { status: 'pending', lastAttempt: '' },
            email: { status: 'sent', is24hReminderSent: false, lastAttempt: '' },
          },
        ],
      } as unknown as RFQFollowUpBreakdown,
    });
    expect(withVendorFallbackOnly).toMatchObject({
      callConnected: 1,
      waRead: 1,
      waDelivered: 1,
      waTotal: 3,
      smsDelivered: 0,
      smsTotal: 3,
      emailEscalationsSent: 1,
      emailDelivered: 1,
      emailTotal: 3,
    });
  });
});

describe('getRfqVendorBreakdown & resolveOutreachTotalInvited', () => {
  it('assigns all invited vendors to Procucev for mode_0 and version_0', () => {
    const mode0 = getRfqVendorBreakdown({
      sourcingMode: 'mode_0',
      quotesCount: 0,
      quotes: [],
      assignedVendors: [{ id: 'v1', name: 'Buyer Co', isBuyerUploaded: true }],
      followUpData: {
        rfqNumber: 'RFQ-M0',
        totalInvited: 12,
        respondedCount: 0,
        autoChasingEnabled: true,
        callStats: { total: 0, connected: 0, avgDuration: '0s' },
        whatsappStats: { total: 12, delivered: 0, read: 0, replied: 0 },
        smsStats: { total: 12, delivered: 0, clicked: 0 },
        vendors: [],
      },
    });
    expect(mode0).toEqual({ totalInvited: 12, buyerVendors: 0, procucevVendors: 12 });

    const version0 = getRfqVendorBreakdown({
      sourcingMode: 'version_0' as RFQItem['sourcingMode'],
      procucevVendorCount: 7,
      quotesCount: 0,
      quotes: [],
    });
    expect(version0).toEqual({ totalInvited: 7, buyerVendors: 0, procucevVendors: 7 });
  });

  it('assigns all invited vendors to Buyer Vendors for mode_1 and version_1', () => {
    const mode1 = getRfqVendorBreakdown({
      sourcingMode: 'mode_1',
      quotesCount: 0,
      quotes: [],
      followUpData: {
        rfqNumber: 'RFQ-M1',
        totalInvited: 5,
        respondedCount: 1,
        autoChasingEnabled: true,
        callStats: { total: 0, connected: 0, avgDuration: '0s' },
        whatsappStats: { total: 5, delivered: 4, read: 2, replied: 1 },
        smsStats: { total: 5, delivered: 5, clicked: 0 },
        vendors: [],
      },
    });
    expect(mode1).toEqual({ totalInvited: 5, buyerVendors: 5, procucevVendors: 0 });

    const version1 = getRfqVendorBreakdown({
      sourcingMode: 'version_1' as RFQItem['sourcingMode'],
      quotesCount: 0,
      quotes: [],
      assignedVendors: [
        { id: 'b1', name: 'Roster One' },
        { id: 'b2', name: 'Roster Two' },
      ],
    });
    expect(version1).toEqual({ totalInvited: 2, buyerVendors: 2, procucevVendors: 0 });
  });

  it('counts buyer-uploaded vendors and reconciles Procucev remainder in mode_2, version_2, mode_3, and version_3', () => {
    const mode2WithAssigned = getRfqVendorBreakdown({
      sourcingMode: 'mode_2',
      quotesCount: 0,
      quotes: [],
      assignedVendors: [
        { id: 'b1', name: 'Buyer Vendor 1', isBuyerUploaded: true },
        { id: 'b2', name: 'Buyer Vendor 2', vendorCategory: 'Client List' },
        { id: 'p1', name: 'Network Vendor 1', isBuyerUploaded: false, source: 'buyer_uploaded' },
        { id: 'p2', name: 'Network Vendor 2', isProcucevNetwork: true, source: 'procucev_network' },
      ],
      followUpData: {
        rfqNumber: 'RFQ-M2',
        totalInvited: 10,
        respondedCount: 0,
        autoChasingEnabled: true,
        callStats: { total: 0, connected: 0, avgDuration: '0s' },
        whatsappStats: { total: 10, delivered: 0, read: 0, replied: 0 },
        smsStats: { total: 10, delivered: 0, clicked: 0 },
        vendors: [],
      },
    });
    expect(mode2WithAssigned).toEqual({ totalInvited: 10, buyerVendors: 2, procucevVendors: 8 });

    const version3WithFollowUpVendors = getRfqVendorBreakdown({
      sourcingMode: 'version_3' as RFQItem['sourcingMode'],
      quotesCount: 0,
      quotes: [],
      followUpData: {
        rfqNumber: 'RFQ-V3',
        totalInvited: 6,
        respondedCount: 0,
        autoChasingEnabled: true,
        callStats: { total: 0, connected: 0, avgDuration: '0s' },
        whatsappStats: { total: 6, delivered: 0, read: 0, replied: 0 },
        smsStats: { total: 6, delivered: 0, clicked: 0 },
        vendors: [
          {
            vendorId: 'b1',
            vendorName: 'Client Vendor',
            phone: '',
            contactPerson: '',
            isBuyerUploaded: true,
            overallStatus: 'Pending',
            lastInteraction: '',
            bidStatus: 'Pending',
            call: { status: 'not_dispatched', lastAttempt: '' },
            whatsapp: { status: 'not_dispatched', lastAttempt: '' },
            sms: { status: 'not_dispatched', lastAttempt: '' },
          },
          {
            vendorId: 'p1',
            vendorName: 'Procucev Vendor',
            phone: '',
            contactPerson: '',
            vendorCategory: 'Procucev Network',
            overallStatus: 'Pending',
            lastInteraction: '',
            bidStatus: 'Pending',
            call: { status: 'not_dispatched', lastAttempt: '' },
            whatsapp: { status: 'not_dispatched', lastAttempt: '' },
            sms: { status: 'not_dispatched', lastAttempt: '' },
          },
        ],
      },
    });
    expect(version3WithFollowUpVendors).toEqual({ totalInvited: 6, buyerVendors: 1, procucevVendors: 5 });

    // Cross-references secondary followUpData.vendors when assignedVendors only carries id/name or string
    const splitMetadata = getRfqVendorBreakdown({
      sourcingMode: 'mode_3',
      quotesCount: 0,
      quotes: [],
      assignedVendors: [
        { id: 'v-match-id', name: 'Alias' },
        'Name Matched Buyer' as unknown as NonNullable<RFQItem['assignedVendors']>[number],
      ],
      followUpData: {
        rfqNumber: 'RFQ-SPLIT',
        totalInvited: 4,
        respondedCount: 0,
        autoChasingEnabled: true,
        callStats: { total: 0, connected: 0, avgDuration: '0s' },
        whatsappStats: { total: 4, delivered: 0, read: 0, replied: 0 },
        smsStats: { total: 4, delivered: 0, clicked: 0 },
        vendors: [
          {
            vendorId: 'v-match-id',
            vendorName: 'First Buyer',
            phone: '',
            contactPerson: '',
            isBuyerUploaded: true,
            overallStatus: 'Pending',
            lastInteraction: '',
            bidStatus: 'Pending',
            call: { status: 'not_dispatched', lastAttempt: '' },
            whatsapp: { status: 'not_dispatched', lastAttempt: '' },
            sms: { status: 'not_dispatched', lastAttempt: '' },
          },
          {
            vendorId: 'v-match-name',
            vendorName: 'Name Matched Buyer',
            phone: '',
            contactPerson: '',
            source: 'buyer_uploaded',
            overallStatus: 'Pending',
            lastInteraction: '',
            bidStatus: 'Pending',
            call: { status: 'not_dispatched', lastAttempt: '' },
            whatsapp: { status: 'not_dispatched', lastAttempt: '' },
            sms: { status: 'not_dispatched', lastAttempt: '' },
          },
        ],
      },
    });
    expect(splitMetadata).toEqual({ totalInvited: 4, buyerVendors: 2, procucevVendors: 2 });

    // Legacy summary-only payload without vendor rows defaults buyerVendors to 0 and keeps invariant
    const legacyAggregated = getRfqVendorBreakdown({
      sourcingMode: 'version_2' as RFQItem['sourcingMode'],
      quotesCount: 0,
      quotes: [],
      followUpData: {
        rfqNumber: 'RFQ-LEGACY',
        totalInvited: 9,
        respondedCount: 0,
        autoChasingEnabled: true,
        callStats: { total: 0, connected: 0, avgDuration: '0s' },
        whatsappStats: { total: 9, delivered: 0, read: 0, replied: 0 },
        smsStats: { total: 9, delivered: 0, clicked: 0 },
        vendors: [],
      },
    });
    expect(legacyAggregated).toEqual({ totalInvited: 9, buyerVendors: 0, procucevVendors: 9 });
  });

  it('reuses precomputed metrics in resolveOutreachTotalInvited and clamps buyer counts', () => {
    const metrics = computeRFQFollowUpMetrics({
      quotesCount: 0,
      quotes: [],
      assignedVendors: [
        { id: 'b1', name: 'B1', isBuyerUploaded: true },
        { id: 'b2', name: 'B2', isBuyerUploaded: true },
        { id: 'b3', name: 'B3', isBuyerUploaded: true },
      ],
    });
    expect(resolveOutreachTotalInvited(metrics)).toBe(3);

    const clamped = getRfqVendorBreakdown(
      {
        sourcingMode: 'mode_2',
        quotesCount: 0,
        quotes: [],
        assignedVendors: [
          { id: 'b1', name: 'B1', isBuyerUploaded: true },
          { id: 'b2', name: 'B2', isBuyerUploaded: true },
          { id: 'b3', name: 'B3', isBuyerUploaded: true },
        ],
      },
      { ...metrics, totalVendors: 2, totalInvited: 2 }
    );
    expect(clamped).toEqual({ totalInvited: 2, buyerVendors: 2, procucevVendors: 0 });
  });

  it('prefers serverScheduledTimes in computeRFQFollowUpTimes and falls back per-channel when partial', () => {
    const serverFull = {
      sms: '2026-12-09T01:35:00.000Z',
      call: '2026-12-09T09:30:00.000Z',
      whatsapp: '2026-12-09T15:30:00.000Z',
      email: '2026-12-10T01:30:00.000Z',
    };
    expect(computeRFQFollowUpTimes('2026-12-09T01:30:00.000Z', serverFull)).toEqual(serverFull);
    const partial = computeRFQFollowUpTimes('2026-12-09T01:30:00.000Z', { sms: '2026-12-09T01:35:00.000Z' });
    expect(partial.sms).toBe('2026-12-09T01:35:00.000Z');
    expect(partial.call).toBe(istInstant('2026-12-09T15:00'));
    const partialNoCreated = computeRFQFollowUpTimes(null, { sms: '2026-12-09T01:35:00.000Z' });
    expect(partialNoCreated).toEqual({ sms: '2026-12-09T01:35:00.000Z', call: null, whatsapp: null, email: null });
  });

  it('identifies quoted vendors across Submitted, Quote Submitted, Responded, and null', () => {
    expect(isFollowUpVendorQuoted(null)).toBe(false);
    expect(isFollowUpVendorQuoted({ bidStatus: 'Submitted', overallStatus: 'Pending' })).toBe(true);
    expect(isFollowUpVendorQuoted({ bidStatus: 'Quote Submitted', overallStatus: 'Pending' })).toBe(true);
    expect(isFollowUpVendorQuoted({ bidStatus: 'Not Quoted', overallStatus: 'Responded' })).toBe(true);
    expect(isFollowUpVendorQuoted({ bidStatus: 'Not Quoted', overallStatus: 'Pending' })).toBe(false);
  });

  it('merges missing assignedVendors into followUpData.vendors (e.g. 40 SMS + 17 private = 57) and caps stale inflated totalInvited', () => {
    const smsVendors = Array.from({ length: 40 }, (_, i) => ({
      vendorId: `proc-${i + 1}`,
      vendorName: `Procucev Supplier ${i + 1}`,
      companyName: `Procucev Supplier ${i + 1}`,
      phone: `9800000${String(i).padStart(3, '0')}`,
      contactPerson: '',
      source: 'procucev_network',
      vendorCategory: 'Procucev Network',
      overallStatus: 'Pending' as const,
      lastInteraction: '',
      bidStatus: 'Pending' as const,
      call: { status: 'not_dispatched' as const, lastAttempt: '' },
      whatsapp: { status: 'pending' as const, lastAttempt: '' },
      sms: { status: 'sent' as const, lastAttempt: '' },
    }));
    const privateAssigned = Array.from({ length: 17 }, (_, i) => ({
      id: `priv-${i + 1}`,
      name: `Private Vendor ${i + 1}`,
      companyName: `Private Vendor ${i + 1}`,
      email: `p${i + 1}@private.test`,
      phone: `9900000${String(i).padStart(3, '0')}`,
      source: 'buyer_uploaded',
      isBuyerUploaded: true,
    }));
    const subsetRfq = {
      assignedVendors: [
        ...smsVendors.map((v) => ({ id: v.vendorId, name: v.vendorName, companyName: v.companyName })),
        ...privateAssigned,
        'Legacy String Vendor' as unknown as NonNullable<RFQItem['assignedVendors']>[number],
      ],
      followUpData: {
        rfqNumber: 'RFQ-SUBSET-58',
        totalInvited: 40,
        respondedCount: 0,
        autoChasingEnabled: true,
        callStats: { total: 0, connected: 0, avgDuration: '0s' },
        whatsappStats: { total: 40, delivered: 0, read: 0, replied: 0 },
        smsStats: { total: 40, sent: 40, delivered: 0, clicked: 0 },
        emailStats: { total: 40, delivered: 0, sent24h: 0, opened: 0 },
        vendors: smsVendors,
      },
    };
    const merged = normalizeFollowUpVendors(subsetRfq);
    expect(merged).toHaveLength(58);
    expect(merged.some((v) => v.vendorId === 'priv-1' && v.isBuyerUploaded === true)).toBe(true);
    const subsetMetrics = computeRFQFollowUpMetrics({ ...subsetRfq, quotesCount: 0, quotes: [] });
    expect(subsetMetrics.totalVendors).toBe(58);
    expect(subsetMetrics.totalInvited).toBe(58);
    expect(subsetMetrics.smsTotal).toBe(58);
    expect(subsetMetrics.waTotal).toBe(58);
    expect(subsetMetrics.emailTotal).toBe(58);

    // Stale inflated totalInvited=57 when actual roster is 40 caps to 40
    const staleRfq = {
      assignedVendors: smsVendors.map((v) => ({ id: v.vendorId, name: v.vendorName, companyName: v.companyName })),
      procucevVendorCount: 38,
      quotesCount: 0,
      quotes: [],
      followUpData: {
        rfqNumber: 'RFQ262212868607',
        totalInvited: 57,
        respondedCount: 0,
        autoChasingEnabled: true,
        callStats: { total: 0, connected: 0, avgDuration: '0s' },
        whatsappStats: { total: 57, delivered: 0, read: 0, replied: 0 },
        smsStats: { total: 57, sent: 40, delivered: 0, clicked: 0 },
        emailStats: { total: 57, delivered: 0, sent24h: 0, opened: 0 },
        vendors: smsVendors,
      },
    };
    const staleMetrics = computeRFQFollowUpMetrics(staleRfq);
    expect(staleMetrics.totalVendors).toBe(40);
    expect(staleMetrics.totalInvited).toBe(40);
    expect(staleMetrics.smsTotal).toBe(40);
    expect(staleMetrics.waTotal).toBe(40);
    expect(staleMetrics.emailTotal).toBe(40);
    expect(staleMetrics.smsDelivered).toBe(40);
  });
});
