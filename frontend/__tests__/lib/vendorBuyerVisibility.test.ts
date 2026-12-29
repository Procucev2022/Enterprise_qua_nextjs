import {
  VENDOR_BUYER_VISIBILITY_WINDOW_MS,
  isBlindSourcingMode,
  isNonDraftSubmittedQuote,
  isRfqAwardedToVendor,
  isVendorQuoteMatch,
  resolveVendorBuyerVisibility,
} from '@/lib/vendorBuyerVisibility';

describe('vendorBuyerVisibility', () => {
  const BASE_NOW = new Date('2026-12-21T12:00:00.000Z').getTime();

  test('exposes a 50-hour visibility window matching backend constants', () => {
    expect(VENDOR_BUYER_VISIBILITY_WINDOW_MS).toBe(50 * 60 * 60 * 1000);
  });

  describe('isNonDraftSubmittedQuote', () => {
    test('rejects null, undefined, draft flag, and draft status', () => {
      expect(isNonDraftSubmittedQuote(null)).toBe(false);
      expect(isNonDraftSubmittedQuote(undefined)).toBe(false);
      expect(isNonDraftSubmittedQuote({ isDraft: true, status: 'submitted' })).toBe(false);
      expect(isNonDraftSubmittedQuote({ status: ' Draft ' })).toBe(false);
    });

    test('accepts portal and email submitted quotes', () => {
      expect(isNonDraftSubmittedQuote({ source: 'portal', status: 'submitted' })).toBe(true);
      expect(
        isNonDraftSubmittedQuote({
          source: 'email',
          submissionMethod: 'Email Submission',
          submittedAt: '2026-12-21T11:15:35.000Z',
        })
      ).toBe(true);
    });
  });

  describe('isVendorQuoteMatch', () => {
    test('returns false for null quote', () => {
      expect(isVendorQuoteMatch(null, { email: 'vendor@test.com' })).toBe(false);
    });

    test('matches email-submitted quote by submittedByEmail', () => {
      expect(
        isVendorQuoteMatch(
          {
            vendorId: 'other-id',
            submittedByEmail: 'Seller@Example.com',
            source: 'email',
            submissionMethod: 'Email Submission',
          },
          { email: 'seller@example.com' }
        )
      ).toBe(true);
    });

    test('matches portal quote by vendorEmail, vendorId/vendorIds, or vendorName', () => {
      expect(isVendorQuoteMatch({ vendorEmail: 'a@test.com' }, { email: 'A@test.com' })).toBe(true);
      expect(isVendorQuoteMatch({ vendorId: 'v-100' }, { vendorId: 'V-100' })).toBe(true);
      expect(isVendorQuoteMatch({ vendorId: 'v-200' }, { vendorIds: ['v-100', 'v-200'] })).toBe(true);
      expect(
        isVendorQuoteMatch({ vendorName: 'Acme Supplies' }, { names: ['acme supplies'] })
      ).toBe(true);
      expect(
        isVendorQuoteMatch({ vendorId: 'v-other', vendorName: 'Other Co' }, { vendorId: 'v-1', email: 'me@test.com', names: ['My Co'] })
      ).toBe(false);
    });
  });

  describe('resolveVendorBuyerVisibility', () => {
    test('reveals buyer details for 50 hours after email quotation submission', () => {
      const twoHoursAgo = new Date(BASE_NOW - 2 * 60 * 60 * 1000).toISOString();
      const result = resolveVendorBuyerVisibility({
        quotes: [
          {
            vendorId: 'v-1',
            submittedByEmail: 'vendor@test.com',
            source: 'email',
            submissionMethod: 'Email Submission',
            submittedAt: twoHoursAgo,
          },
        ],
        nowMs: BASE_NOW,
      });

      expect(result.isSubmittedQuote).toBe(true);
      expect(result.isWithin50h).toBe(true);
      expect(result.hasElapsed50h).toBe(false);
      expect(result.canViewBuyerDetails).toBe(true);
      expect(result.isBuyerHidden).toBe(false);
    });

    test('hides buyer details after 50 hours have elapsed for non-direct RFQs', () => {
      const fiftyOneHoursAgo = new Date(BASE_NOW - 51 * 60 * 60 * 1000).toISOString();
      const result = resolveVendorBuyerVisibility({
        quotes: [
          {
            vendorId: 'v-1',
            source: 'email',
            submissionMethod: 'Email Submission',
            submittedAt: fiftyOneHoursAgo,
          },
        ],
        nowMs: BASE_NOW,
      });

      expect(result.isSubmittedQuote).toBe(true);
      expect(result.hasElapsed50h).toBe(true);
      expect(result.isWithin50h).toBe(false);
      expect(result.canViewBuyerDetails).toBe(false);
      expect(result.isBuyerHidden).toBe(true);
    });

    test('uses earliest non-draft quote timestamp across createdAt/timestamp and override', () => {
      const result = resolveVendorBuyerVisibility({
        quotes: [
          { createdAt: new Date(BASE_NOW - 1 * 60 * 60 * 1000).toISOString() },
          { timestamp: new Date(BASE_NOW - 50 * 60 * 60 * 1000).toISOString() },
          { isDraft: true, submittedAt: new Date(BASE_NOW - 90 * 60 * 60 * 1000).toISOString() },
        ],
        nowMs: BASE_NOW,
      });
      expect(result.hasElapsed50h).toBe(true);
      expect(result.canViewBuyerDetails).toBe(false);

      const overrideResult = resolveVendorBuyerVisibility({
        isSubmittedOverride: true,
        submittedAtOverride: new Date(BASE_NOW - 5 * 60 * 60 * 1000).toISOString(),
        nowMs: BASE_NOW,
      });
      expect(overrideResult.isWithin50h).toBe(true);
      expect(overrideResult.canViewBuyerDetails).toBe(true);
    });

    test('hides buyer details when no quote is submitted or only draft exists', () => {
      const result = resolveVendorBuyerVisibility({
        quotes: [{ isDraft: true, submittedAt: new Date(BASE_NOW).toISOString() }],
        nowMs: BASE_NOW,
      });
      expect(result.isSubmittedQuote).toBe(false);
      expect(result.canViewBuyerDetails).toBe(false);
      expect(result.isBuyerHidden).toBe(true);
    });

    test('always respects explicit buyerDetailsHidden=true, and exposes direct or backend-revealed RFQs', () => {
      expect(
        resolveVendorBuyerVisibility({
          buyerDetailsHidden: true,
          isDirectBuyer: true,
          isSubmittedOverride: true,
          nowMs: BASE_NOW,
        }).canViewBuyerDetails
      ).toBe(false);

      expect(
        resolveVendorBuyerVisibility({
          isDirectBuyer: true,
          nowMs: BASE_NOW,
        }).canViewBuyerDetails
      ).toBe(true);

      expect(
        resolveVendorBuyerVisibility({
          buyerDetailsHidden: false,
          nowMs: BASE_NOW,
        }).canViewBuyerDetails
      ).toBe(true);
    });

    test('ignores invalid timestamps and keeps submitted quote visible without timestamp', () => {
      const result = resolveVendorBuyerVisibility({
        quotes: [{ submittedAt: 'invalid-date' }],
        nowMs: BASE_NOW,
      });
      expect(result.isSubmittedQuote).toBe(true);
      expect(result.firstSubmittedAtMs).toBe(0);
      expect(result.hasElapsed50h).toBe(false);
      expect(result.canViewBuyerDetails).toBe(true);
    });

    test('enforces Decision 1A: masks mode_2 and mode_3 pre-award across Open & Bid Submitted, exposes on award, preserves mode_0/mode_1', () => {
      expect(isBlindSourcingMode('mode_2')).toBe(true);
      expect(isBlindSourcingMode('mode_3')).toBe(true);
      expect(isBlindSourcingMode('mode_0')).toBe(false);
      expect(isBlindSourcingMode('mode_1')).toBe(false);

      for (const blindMode of ['mode_2', 'mode_3']) {
        const preAwardSubmitted = resolveVendorBuyerVisibility({
          sourcingMode: blindMode,
          isDirectBuyer: true,
          isSubmittedOverride: true,
          quotes: [{ submittedAt: new Date(BASE_NOW).toISOString() }],
          nowMs: BASE_NOW,
        });
        expect(preAwardSubmitted.canViewBuyerDetails).toBe(false);
        expect(preAwardSubmitted.isBuyerHidden).toBe(true);

        const postAward = resolveVendorBuyerVisibility({
          sourcingMode: blindMode,
          isAwarded: true,
          isSubmittedOverride: true,
          nowMs: BASE_NOW,
        });
        expect(postAward.canViewBuyerDetails).toBe(true);
        expect(postAward.isBuyerHidden).toBe(false);
      }

      expect(
        resolveVendorBuyerVisibility({
          sourcingMode: 'mode_1',
          isDirectBuyer: true,
          nowMs: BASE_NOW,
        }).canViewBuyerDetails
      ).toBe(true);

      expect(
        resolveVendorBuyerVisibility({
          sourcingMode: 'mode_0',
          isSubmittedOverride: true,
          submittedAtOverride: new Date(BASE_NOW).toISOString(),
          nowMs: BASE_NOW,
        }).canViewBuyerDetails
      ).toBe(true);
    });
  });

  describe('isRfqAwardedToVendor', () => {
    test('returns true when awardedVendorId matches vendorId or email', () => {
      expect(isRfqAwardedToVendor({ awardedVendorId: 'V-1', vendorId: 'v-1' })).toBe(true);
      expect(isRfqAwardedToVendor({ awardedVendorId: 'Me@Vendor.com', email: 'me@vendor.com' })).toBe(true);
      expect(isRfqAwardedToVendor({ awardedVendorId: 'v-other', vendorId: 'v-1', email: 'me@vendor.com' })).toBe(false);
    });

    test('returns true when awardedVendor matches vendorName or quote.awarded is true', () => {
      expect(isRfqAwardedToVendor({ awardedVendor: 'Acme Co', vendorName: 'acme co' })).toBe(true);
      expect(isRfqAwardedToVendor({ quotes: [{ awarded: false }, { awarded: true }] })).toBe(true);
      expect(isRfqAwardedToVendor({ awardedVendor: 'Other Co', vendorName: 'Acme Co', quotes: [{}] })).toBe(false);
      expect(isRfqAwardedToVendor({})).toBe(false);
    });
  });
});
