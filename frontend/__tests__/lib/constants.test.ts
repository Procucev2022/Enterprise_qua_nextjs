import {
  SOURCING_MODES,
  RFQ_MODES,
  RFQ_MODE_LABELS,
  RFQ_MODE_MAP,
  rfqVersionLabel,
  CURRENCY,
  CUSTOM_CURRENCY_OPTION,
  DEFAULT_CURRENCY,
  SUPPORTED_CURRENCIES,
  SUPPORTED_CURRENCY_CODES,
  isPresetCurrencyCode,
  normalizeCurrencyName,
  normalizeCurrencyCode,
  getCurrencyConfig,
  getCurrencySymbol,
  getCurrencyHeaderTag,
  formatCurrencyNumber,
  formatCurrencyValue,
  formatCurrency,
  formatIndianNumber,
  formatIndianSlashDate,
  formatFileSize,
  STORE_MESSAGES,
  AES_CONFIG,
  FORM_SCHEMAS,
  validateFormData,
  EMAIL_PATTERN,
  GSTIN_PATTERN,
  PHONE_PATTERN,
  DISPLAY_TIMEZONE,
  RFQ_STATUSES,
  formatIndianDate,
  formatIndianDateTime,
  parseRfqTimestamp,
  BUYER_SUBSCRIPTION_TO_SOURCING_MODE,
  resolveBuyerSourcingMode,
  entitledSourcingModes,
  getSourcingModeAccessStatus,
  formatSourcingModeAccessNote,
  resolveActivePaidBuyerPlan,
  isBuyerAccountSubscriptionExpired,
  normalizeTrialBoundaryToIso,
  normalizePoDate,
  EXTENSION_HOURS_PER_DAY,
  DEFAULT_EXTENSION_DAYS,
  EXTENSION_MIN_DAYS,
  EXTENSION_MAX_DAYS,
  isWholeExtensionDays,
  parseExtensionDays,
  stepExtensionDays,
  extensionDaysFromHours,
  formatExtensionDayCount,
  calculateExtendedDeadline,
  resolveRfqClosingDeadline,
  RFQ_AUTO_CLOSE_HOURS,
  VENDOR_UPLOAD_HISTORY_STORAGE_KEY,
  loadVendorUploadHistoryFromStorage,
  reconcileBuyerVendorsWithUploadHistory,
  isRfqOrPoSummaryEntity,
  RFQ_ENTITY_PATTERN,
  RFQ_SUMMARY_KEYWORD_PATTERN,
  PO_SUMMARY_KEYWORD_PATTERN,
  PO_IDENTIFIER_PATTERN,
  PO_STANDALONE_NAME_PATTERN,
  PO_OR_RFQ_PREFIXED_ID_PATTERN,
  isVendorActive,
  isVendorInactive,
  setVendorsActiveStateInStorage,
  normalizeVendorRating,
  parseSearchTokens,
  fitSearchTokensToMaxLength,
} from '@/lib/constants';
import type { BuyerAccount } from '@/lib/types';


describe('lib/constants', () => {
  it('should export valid RFQ_MODES and RFQ_MODE_LABELS', () => {
    expect(RFQ_MODES.MODE_0).toBe('mode_0');
    expect(RFQ_MODES.MODE_1).toBe('mode_1');
    expect(RFQ_MODES.MODE_2).toBe('mode_2');
    expect(RFQ_MODES.MODE_3).toBe('mode_3');
    expect(RFQ_MODE_LABELS[RFQ_MODES.MODE_1]).toBe('Mode 1');
    expect(RFQ_MODE_LABELS[RFQ_MODES.MODE_2]).toBe('Mode 2');
    expect(RFQ_MODE_LABELS[RFQ_MODES.MODE_3]).toBe('Mode 3');
    expect(RFQ_MODE_LABELS[RFQ_MODES.MODE_0]).toBe('Mode 0');

    expect(RFQ_MODE_MAP['v1']).toBe('mode_1');
    expect(RFQ_MODE_MAP['v2']).toBe('mode_2');
    expect(RFQ_MODE_MAP['v3']).toBe('mode_3');
    expect(RFQ_MODE_MAP['mode 1']).toBe('mode_1');

    expect(rfqVersionLabel('mode_1')).toBe('Mode 1');
    expect(rfqVersionLabel('mode_2')).toBe('Mode 2');
    expect(rfqVersionLabel('mode_3')).toBe('Mode 3');
    expect(rfqVersionLabel('mode_0')).toBe('Mode 0');
    expect(rfqVersionLabel(null)).toBe('Mode 0');
  });

  it('should export valid SOURCING_MODES', () => {
    expect(Array.isArray(SOURCING_MODES)).toBe(true);
    expect(SOURCING_MODES.length).toBe(4);

    const mode0 = SOURCING_MODES.find(m => m.id === 'mode_0');
    expect(mode0).toBeDefined();
    expect(mode0?.code).toBe('Mode 0');

    const mode1 = SOURCING_MODES.find(m => m.id === 'mode_1');
    expect(mode1).toBeDefined();
    expect(mode1?.code).toBe('Mode 1');
    expect(mode1?.name).toContain('Client Roster');

    const mode2 = SOURCING_MODES.find(m => m.id === 'mode_2');
    expect(mode2).toBeDefined();
    expect(mode2?.code).toBe('Mode 2');

    const mode3 = SOURCING_MODES.find(m => m.id === 'mode_3');
    expect(mode3).toBeDefined();
    expect(mode3?.code).toBe('Mode 3');
  });

  it('no longer exports seeded plans, placeholder system config, Azure rows, or allow-list bypasses', () => {
    const constantsModule = require('@/lib/constants');
    [
      'INITIAL_SYSTEM_CONFIG',
      'INITIAL_AZURE_HEALTH',
      'BUYER_SUBSCRIPTION_PLANS',
      'VENDOR_SUBSCRIPTION_PLANS',
      'UNLIMITED_ACCESS_EMAILS',
      'hasUnlimitedAccess',
      'DEFAULT_INTERNAL_MEMBERS',
      'DEFAULT_VENDOR_DIRECTORY_PASSKEY',
    ].forEach((name) => {
      expect(constantsModule).not.toHaveProperty(name);
    });
  });

  it('exports STORE_MESSAGES with the notices the store shows when a server call fails or confirms', () => {
    expect(STORE_MESSAGES.chaserNotSentTitle).toBe('Chaser Not Sent');
    expect(STORE_MESSAGES.aiFeedLoadFailed).toContain('AI activity feed');
    expect(STORE_MESSAGES.vendorsRemovedMessage).toContain('{count}');
    expect(STORE_MESSAGES.chaserSentMessage).toContain('{sent} of {total}');
  });

  it('should re-export validation schemas, regex patterns, and validation helpers', () => {
    expect(FORM_SCHEMAS).toBeDefined();
    expect(FORM_SCHEMAS.rfqIngestion).toBeDefined();
    expect(EMAIL_PATTERN).toBeDefined();
    expect(GSTIN_PATTERN).toBeDefined();
    expect(PHONE_PATTERN).toBeDefined();
    expect(typeof validateFormData).toBe('function');

    const result = validateFormData(FORM_SCHEMAS.rfqIngestion, {
      title: 'Valid RFQ Title',
      category: 'Mechanical',
      budget: 20000,
      targetDeliveryDate: '2026-03-30',
      deliveryLocation: 'Navi Mumbai Plant, Gate 3',
      deliveryPincode: '400701',
    });
    expect(result.isValid).toBe(true);
  });

  it('should export valid AES_CONFIG constants', () => {
    expect(AES_CONFIG).toBeDefined();
    expect(AES_CONFIG.ALGORITHM).toBe('AES-GCM');
    expect(AES_CONFIG.KEY_LENGTH_BITS).toBe(256);
    expect(AES_CONFIG.IV_LENGTH_BYTES).toBe(12);
    expect(AES_CONFIG.TAG_LENGTH_BITS).toBe(128);
    expect(AES_CONFIG.PBKDF2_ITERATIONS).toBe(100000);
  });
});

describe('CURRENCY and formatCurrency', () => {
  it('pairs the rupee symbol with Indian grouping', () => {
    expect(CURRENCY.SYMBOL).toBe('₹');
    expect(CURRENCY.CODE).toBe('INR');
    expect(CURRENCY.LOCALE).toBe('en-IN');
  });

  it('groups amounts the Indian way, not in thousands', () => {
    // 1,45,000 rather than 145,000: the symbol and the grouping must agree.
    expect(formatCurrency(145000)).toBe('₹1,45,000');
    expect(formatCurrency(0)).toBe('₹0');
  });

  it('rounds to whole rupees because every figure shown is a total', () => {
    expect(formatCurrency(1500.4)).toBe('₹1,500');
    expect(formatCurrency(1500.6)).toBe('₹1,501');
  });

  // A record written before budget was persisted yields NaN here, and a crash on
  // a missing budget is exactly the defect this guard exists to prevent.
  it('renders a non-finite amount as zero instead of NaN', () => {
    expect(formatCurrency(NaN)).toBe('₹0');
    expect(formatCurrency(Infinity)).toBe('₹0');
    expect(formatCurrency(undefined as unknown as number)).toBe('₹0');
  });
});

describe('formatFileSize', () => {
  test.each([
    [0, '0 B'],
    [512, '512 B'],
    [1023, '1023 B'],
    [1024, '1.0 KB'],
    [2048, '2.0 KB'],
    [1536, '1.5 KB'],
    [1024 * 1024, '1.0 MB'],
    [1024 * 1024 * 1024, '1.0 GB'],
    // Capped at GB rather than rolling on to TB, which no attachment reaches.
    [1024 * 1024 * 1024 * 5, '5.0 GB'],
  ])('renders %i bytes as %s', (bytes, expected) => {
    expect(formatFileSize(bytes)).toBe(expected);
  });

  // A record written before size was captured yields NaN, and "NaN B" in a
  // document list is worse than reporting nothing.
  test.each([NaN, Infinity, -1, undefined as unknown as number])('renders %p as zero bytes', (bytes) => {
    expect(formatFileSize(bytes)).toBe('0 B');
  });
});

// ==============================================================================
// INDIAN DATE AND TIME FORMATTING
// ==============================================================================
// RFQ timestamps are stored in UTC, which is right for storage and wrong for
// display: everyone reading them is in India, so a raised-at of
// "2026-09-04T09:25:21.000Z" reads five and a half hours earlier than the moment
// the buyer actually pressed save.
// ==============================================================================

describe('DISPLAY_TIMEZONE', () => {
  it('presents timestamps in India', () => {
    expect(DISPLAY_TIMEZONE).toBe('Asia/Kolkata');
  });
});

describe('formatIndianDateTime', () => {
  // 09:25 UTC is 14:55 IST, so the shift is what proves the timezone applied.
  it('shifts a UTC instant into IST and names the zone', () => {
    expect(formatIndianDateTime('2026-09-04T09:25:21.000Z')).toBe('04 Sept 2026, 02:55 pm IST');
  });

  // MySQL hands a DATETIME back with no zone designator. It stores UTC, so it has
  // to be read as UTC — parsed as local time it would shift by the viewer's offset.
  it('reads a bare MySQL DATETIME as UTC', () => {
    expect(formatIndianDateTime('2026-09-02 11:07:16')).toBe('02 Sept 2026, 04:37 pm IST');
  });

  it('accepts a MySQL DATETIME without seconds', () => {
    expect(formatIndianDateTime('2026-09-02 11:07')).toBe('02 Sept 2026, 04:37 pm IST');
  });

  it('crosses midnight forward when the UTC time is late enough', () => {
    // 20:00 UTC on the 4th is 01:30 IST on the 5th.
    expect(formatIndianDateTime('2026-09-04T20:00:00.000Z')).toBe('05 Sept 2026, 01:30 am IST');
  });

  it('converts a UTC-stamped string into IST', () => {
    expect(formatIndianDateTime('2026-11-10 03:17 UTC')).toBe('10 Nov 2026, 08:47 am IST');
    expect(formatIndianDateTime('2026-11-10 03:17:00 UTC')).toBe('10 Nov 2026, 08:47 am IST');
  });

  it('preserves an already-formatted IST timestamp string', () => {
    expect(formatIndianDateTime('10 Nov 2026, 08:47 am IST')).toBe('10 Nov 2026, 08:47 am IST');
  });

  it.each([[''], ['   '], [undefined]])('reports nothing for %p', (value) => {
    expect(formatIndianDateTime(value)).toBe('');
  });

  it('formats numeric epoch timestamps and Date objects into IST', () => {
    const epoch = Date.parse('2026-09-04T09:25:21.000Z');
    expect(formatIndianDateTime(epoch)).toBe('04 Sept 2026, 02:55 pm IST');
    expect(formatIndianDateTime(new Date(epoch))).toBe('04 Sept 2026, 02:55 pm IST');
    expect(formatIndianDateTime(NaN)).toBe('');
    expect(formatIndianDateTime(new Date('invalid'))).toBe('');
    expect(formatIndianDateTime({} as any)).toBe('');
  });

  // A legacy record should still show whatever it holds rather than "Invalid Date".
  it('returns an unparseable value unchanged', () => {
    expect(formatIndianDateTime('not a date')).toBe('not a date');
  });
});

describe('formatIndianDate', () => {
  // A date-only value must not slip to the previous day for a viewer behind UTC.
  it('formats a plain date without shifting the day', () => {
    expect(formatIndianDate('2026-09-15')).toBe('15 Sept 2026');
  });

  it('formats the date part of a full instant', () => {
    expect(formatIndianDate('2026-09-02T11:07:16.000Z')).toBe('02 Sept 2026');
  });

  it('formats numeric epoch timestamps and Date objects', () => {
    const epoch = Date.parse('2026-09-15T00:00:00.000Z');
    expect(formatIndianDate(epoch)).toBe('15 Sept 2026');
    expect(formatIndianDate(new Date(epoch))).toBe('15 Sept 2026');
    expect(formatIndianDate(NaN)).toBe('');
    expect(formatIndianDate(new Date('invalid'))).toBe('');
    expect(formatIndianDate({} as any)).toBe('');
  });

  it.each([[''], ['  '], [undefined]])('reports nothing for %p', (value) => {
    expect(formatIndianDate(value)).toBe('');
  });

  it('returns an unparseable value unchanged', () => {
    expect(formatIndianDate('nope')).toBe('nope');
  });
});

describe('RFQ_STATUSES', () => {
  // The edit dialog builds its status dropdown from this list, so it has to match
  // the RFQItem['status'] union exactly or the dialog offers a status the type
  // does not allow.
  it('lists every RFQ state in pipeline order', () => {
    expect(RFQ_STATUSES).toEqual([
      'Parsing',
      'Quotes Pending',
      'In Evaluation',
      'AI Recommended',
      'PO Generated',
    ]);
  });
});

describe('resolveBuyerSourcingMode & BUYER_SUBSCRIPTION_TO_SOURCING_MODE', () => {
  it('maps subscription plan IDs to corresponding sourcing modes', () => {
    expect(BUYER_SUBSCRIPTION_TO_SOURCING_MODE.version_1).toBe('mode_1');
    expect(BUYER_SUBSCRIPTION_TO_SOURCING_MODE.version_2).toBe('mode_2');
    expect(BUYER_SUBSCRIPTION_TO_SOURCING_MODE.version_3).toBe('mode_3');
  });

  it('resolves version_1 plan to mode_1', () => {
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'version_1' })).toBe('mode_1');
    expect(resolveBuyerSourcingMode('version_1')).toBe('mode_1');
    expect(resolveBuyerSourcingMode('v1')).toBe('mode_1');
    expect(resolveBuyerSourcingMode('mode_1')).toBe('mode_1');
  });

  it('resolves version_2 plan to mode_2', () => {
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'version_2' })).toBe('mode_2');
    expect(resolveBuyerSourcingMode('version_2')).toBe('mode_2');
    expect(resolveBuyerSourcingMode('v2')).toBe('mode_2');
    expect(resolveBuyerSourcingMode('mode_2')).toBe('mode_2');
  });

  it('resolves version_3 plan to mode_3', () => {
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'version_3' })).toBe('mode_3');
    expect(resolveBuyerSourcingMode('version_3')).toBe('mode_3');
    expect(resolveBuyerSourcingMode('v3')).toBe('mode_3');
    expect(resolveBuyerSourcingMode('mode_3')).toBe('mode_3');
  });

  it('defaults to mode_0 for free_trial, unknown plan, empty object or null', () => {
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'free_trial' })).toBe('mode_0');
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'starter_plan' })).toBe('mode_0');
    expect(resolveBuyerSourcingMode({})).toBe('mode_0');
    expect(resolveBuyerSourcingMode(null)).toBe('mode_0');
    expect(resolveBuyerSourcingMode(undefined)).toBe('mode_0');
  });

  it('prioritizes active subscription over remaining free RFQ credits', () => {
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'version_1', remainingFreeRFQs: 0 })).toBe('mode_1');
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'version_2', remainingFreeRFQs: 0 })).toBe('mode_2');
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'version_3', remainingFreeRFQs: 0 })).toBe('mode_3');
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'unlimited' })).toBe('mode_3');
  });

  it('for buyers without active V1/V2/V3 subscription, automatically assigns mode_0 by default regardless of free credits', () => {
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'free_trial', remainingFreeRFQs: 5 })).toBe('mode_0');
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'free_trial', remainingFreeRFQs: 1 })).toBe('mode_0');
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'free_trial', remainingFreeRFQs: 0 })).toBe('mode_0');
    expect(resolveBuyerSourcingMode({ remainingFreeRFQs: 5 })).toBe('mode_0');
    expect(resolveBuyerSourcingMode({ remainingFreeRFQs: 0 })).toBe('mode_0');
  });

  it('handles multiple active subscriptions by selecting the highest active tier (V3 > V2 > V1)', () => {
    expect(resolveBuyerSourcingMode({
      subscriptions: [
        { plan: 'version_1', status: 'active' },
        { plan: 'version_2', status: 'active' },
      ],
    })).toBe('mode_2');

    expect(resolveBuyerSourcingMode({
      subscriptions: [
        { plan: 'version_1', status: 'active' },
        { plan: 'version_3', status: 'active' },
      ],
    })).toBe('mode_3');
  });

  it('disregards expired or inactive subscriptions and falls back to mode_0', () => {
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'version_2', subscriptionStatus: 'expired' })).toBe('mode_0');
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'version_3', subscriptionStatus: 'inactive' })).toBe('mode_0');
    expect(resolveBuyerSourcingMode({
      subscriptionPlan: 'version_1',
      subscriptionExpiry: new Date(Date.now() - 100000).toISOString(),
    })).toBe('mode_0');
    expect(resolveBuyerSourcingMode({
      subscriptions: [{ plan: 'version_3', status: 'expired' }],
    })).toBe('mode_0');
  });
});

describe('entitledSourcingModes', () => {
  it('mirrors the backend SUBSCRIPTION_MODE_ENTITLEMENTS tiers exactly', () => {
    expect(entitledSourcingModes('free_trial')).toEqual(['mode_0']);
    expect(entitledSourcingModes('version_1')).toEqual(['mode_0', 'mode_1']);
    expect(entitledSourcingModes('version_2')).toEqual(['mode_0', 'mode_1', 'mode_2']);
    expect(entitledSourcingModes('version_3')).toEqual(['mode_0', 'mode_1', 'mode_2', 'mode_3']);
    expect(entitledSourcingModes('unlimited')).toEqual(['mode_0', 'mode_1', 'mode_2', 'mode_3']);
  });

  it('entitles all sourcing modes when unlimitedRfqAccess is true regardless of credits or plan', () => {
    expect(entitledSourcingModes('free_trial', 0, true)).toEqual(['mode_0', 'mode_1', 'mode_2', 'mode_3']);
    expect(entitledSourcingModes(null, 0, true)).toEqual(['mode_0', 'mode_1', 'mode_2', 'mode_3']);
    expect(entitledSourcingModes('version_1', 0, true)).toEqual(['mode_0', 'mode_1', 'mode_2', 'mode_3']);
  });

  it('falls back to the most restrictive tier for an unrecognised plan string, not to allowing everything', () => {
    expect(entitledSourcingModes('some_unknown_plan')).toEqual(['mode_0', 'mode_1']);
  });

  it('is case-insensitive and trims whitespace', () => {
    expect(entitledSourcingModes(' Version_2 ')).toEqual(['mode_0', 'mode_1', 'mode_2']);
    expect(entitledSourcingModes(' Unlimited ')).toEqual(['mode_0', 'mode_1', 'mode_2', 'mode_3']);
  });

  it('defaults to the most restrictive tier when the plan is unresolved (null/undefined), not to allowing everything', () => {
    expect(entitledSourcingModes(null)).toEqual(['mode_0', 'mode_1']);
    expect(entitledSourcingModes(undefined)).toEqual(['mode_0', 'mode_1']);
  });

  it('grants scoped trial override modes without mutating base plan and reverts on expiry or trialActive=0', () => {
    const future = new Date(Date.now() + 86400000).toISOString();
    const past = new Date(Date.now() - 86400000).toISOString();
    const futureStart = new Date(Date.now() + 3600000).toISOString();

    expect(entitledSourcingModes('version_1', 0, false, { trialActive: true, trialMode: 'mode_2', trialEndDate: future })).toEqual(['mode_0', 'mode_1', 'mode_2']);
    expect(entitledSourcingModes('version_1', 0, false, { trialActive: true, trialMode: 'mode_2', trialEndDate: past })).toEqual(['mode_0', 'mode_1']);
    expect(entitledSourcingModes('version_1', 0, false, { trialActive: 0, trialMode: 'mode_2', trialEndDate: future })).toEqual(['mode_0', 'mode_1']);
    expect(entitledSourcingModes('version_1', 0, false, { trialActive: true, trialMode: 'mode_2', trialStartDate: futureStart, trialEndDate: future })).toEqual(['mode_0', 'mode_1']);
    expect(entitledSourcingModes('free_trial', 0, false, { trialActive: true, trialMode: 'mode_2', trialEndDate: future })).toEqual(['mode_0', 'mode_2']);
    expect(normalizeTrialBoundaryToIso('2026-12-24T14:30', false)).toBe('2026-12-24T09:00:00.000Z');
    expect(normalizeTrialBoundaryToIso('2026-12-24', false)).toBe('2026-12-23T18:30:00.000Z');
    expect(normalizeTrialBoundaryToIso('2026-12-24', true)).toBe('2026-12-24T18:29:59.999Z');
  });

  it('unlocks all modes for free_trial/unpaid/expired buyers with remainingFreeRFQs > 0 without altering display mode', () => {
    const future = new Date(Date.now() + 86400000).toISOString();
    expect(entitledSourcingModes('free_trial', 5)).toEqual(['mode_0', 'mode_1', 'mode_2', 'mode_3']);
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'free_trial', remainingFreeRFQs: 5 })).toBe('mode_0');
    expect(entitledSourcingModes('free_trial', 0)).toEqual(['mode_0']);

    // Expired paid plan behaves as free_trial for creation credits
    expect(
      entitledSourcingModes('version_1', 5, false, {
        subscriptionPlan: 'version_1',
        subscriptionStatus: 'expired',
        remainingFreeRFQs: 5,
      })
    ).toEqual(['mode_0', 'mode_1', 'mode_2', 'mode_3']);
    expect(
      entitledSourcingModes(null, 5, false, {
        subscriptionPlan: 'version_1',
        subscriptionStatus: 'expired',
        remainingFreeRFQs: 5,
      })
    ).toEqual(['mode_0', 'mode_1', 'mode_2', 'mode_3']);
    expect(
      entitledSourcingModes(null, 0, false, {
        subscriptionPlan: 'version_1',
        subscriptionStatus: 'expired',
        remainingFreeRFQs: 0,
      })
    ).toEqual(['mode_0']);

    // Leftover free credits on an active paid plan do NOT unlock higher modes
    expect(
      entitledSourcingModes('version_1', 5, false, {
        subscriptionPlan: 'version_1',
        subscriptionStatus: 'active',
        remainingFreeRFQs: 5,
      })
    ).toEqual(['mode_0', 'mode_1']);

    // Free credit subtext is intentionally suppressed; trial notes remain visible
    const creditNote = formatSourcingModeAccessNote(
      getSourcingModeAccessStatus('mode_2', {
        subscriptionPlan: 'free_trial',
        remainingFreeRFQs: 5,
        account: { subscriptionPlan: 'free_trial', remainingFreeRFQs: 5 },
      })
    );
    expect(creditNote).toBeNull();

    const trialStatus = getSourcingModeAccessStatus('mode_2', {
      subscriptionPlan: 'free_trial',
      remainingFreeRFQs: 5,
      account: { subscriptionPlan: 'free_trial', remainingFreeRFQs: 5, trialActive: true, trialMode: 'mode_2', trialEndDate: future },
    });
    expect(trialStatus.reason).toBe('trial');
    expect(formatSourcingModeAccessNote(trialStatus)).toMatch(/^Free during trial/);
    expect(
      formatSourcingModeAccessNote(
        getSourcingModeAccessStatus('mode_0', { subscriptionPlan: 'free_trial', remainingFreeRFQs: 0 })
      )
    ).toBeNull();
    expect(
      getSourcingModeAccessStatus('mode_3', {
        subscriptionPlan: 'version_1',
        remainingFreeRFQs: 5,
        account: { subscriptionPlan: 'version_1', subscriptionStatus: 'active', remainingFreeRFQs: 5 },
      })
    ).toMatchObject({ isEntitled: false, reason: 'locked' });
    expect(
      getSourcingModeAccessStatus('mode_2', {
        subscriptionPlan: 'free_trial',
        remainingFreeRFQs: 0,
        account: { subscriptionPlan: 'free_trial', remainingFreeRFQs: 0 },
      })
    ).toMatchObject({ isEntitled: false, reason: 'locked' });
    expect(
      isBuyerAccountSubscriptionExpired({ subscriptionExpiry: new Date(Date.now() - 60_000).toISOString() })
    ).toBe(true);
    expect(resolveActivePaidBuyerPlan({ subscriptionPlan: 'version_2', subscriptionStatus: 'active' })).toBe('version_2');
    expect(resolveActivePaidBuyerPlan({ subscriptionPlan: 'version_3', subscriptionStatus: 'active' })).toBe('version_3');
    expect(resolveActivePaidBuyerPlan({ subscriptionPlan: 'unlimited', subscriptionStatus: 'active' })).toBe('unlimited');
    expect(
      getSourcingModeAccessStatus('mode_1', {
        subscriptionPlan: 'version_1',
        remainingFreeRFQs: 5,
        account: { subscriptionPlan: 'version_1', subscriptionStatus: 'active', remainingFreeRFQs: 5 },
      })
    ).toMatchObject({ isEntitled: true, reason: 'paid_plan' });
    expect(
      getSourcingModeAccessStatus('mode_2', {
        subscriptionPlan: 'free_trial',
        remainingFreeRFQs: 0,
        unlimitedRfqAccess: true,
      })
    ).toMatchObject({ isEntitled: true, reason: 'paid_plan' });
    expect(
      formatSourcingModeAccessNote({ isEntitled: true, reason: 'trial', endIst: null, remainingCredits: null })
    ).toBe('Free during trial');
  });
});

describe('normalizePoDate', () => {
  it('returns empty string for null, undefined, or empty values', () => {
    expect(normalizePoDate(null)).toBe('');
    expect(normalizePoDate(undefined)).toBe('');
    expect(normalizePoDate('')).toBe('');
    expect(normalizePoDate('   ')).toBe('');
  });

  it('handles Date instances correctly', () => {
    expect(normalizePoDate(new Date('2025-12-04T00:00:00Z'))).toBe('2025-12-04');
    expect(normalizePoDate(new Date('invalid'))).toBe('');
  });

  it('converts Excel date serial numbers and decimal strings to ISO dates', () => {
    expect(normalizePoDate(45995)).toBe('2025-12-04');
    expect(normalizePoDate(45995.00011574074)).toBe('2025-12-04');
    expect(normalizePoDate('45995.00011574074')).toBe('2025-12-04');
    expect(normalizePoDate('45995')).toBe('2025-12-04');
    expect(normalizePoDate(25569)).toBe('1970-01-01');
    expect(normalizePoDate(0)).toBe('');
  });

  it('preserves and normalizes ISO format dates', () => {
    expect(normalizePoDate('2025-12-04')).toBe('2025-12-04');
    expect(normalizePoDate('2025/12/04')).toBe('2025-12-04');
    expect(normalizePoDate('2025.12.04')).toBe('2025-12-04');
  });

  it('normalizes DD-MM-YYYY and DD/MM/YYYY dates', () => {
    expect(normalizePoDate('12-04-2025')).toBe('2025-04-12');
    expect(normalizePoDate('25-12-2025')).toBe('2025-12-25');
    expect(normalizePoDate('05/12/2025')).toBe('2025-12-05');
    expect(normalizePoDate('12/25/2025')).toBe('2025-12-25');
  });

  it('handles generic date strings via Date.parse', () => {
    expect(normalizePoDate('Dec 4, 2025')).toBe('2025-12-04');
  });

  it('falls back to raw string when not parseable', () => {
    expect(normalizePoDate('not-a-valid-date')).toBe('not-a-valid-date');
  });

  describe('RFQ Extension Constants & Helper', () => {
    it('exports the extension day range, the default, and the hours in a day', () => {
      expect(EXTENSION_HOURS_PER_DAY).toBe(24);
      expect(EXTENSION_MIN_DAYS).toBe(1);
      expect(EXTENSION_MAX_DAYS).toBe(30);
      expect(DEFAULT_EXTENSION_DAYS).toBe(1);
    });

    it('calculates deadline extension with valid existing deadline', () => {
      const futureDeadline = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
      const extendedOneDay = calculateExtendedDeadline(futureDeadline, 1);
      expect(new Date(extendedOneDay).getTime()).toBe(new Date(futureDeadline).getTime() + 24 * 60 * 60 * 1000);

      const extendedThreeDays = calculateExtendedDeadline(futureDeadline, 3);
      expect(new Date(extendedThreeDays).getTime()).toBe(new Date(futureDeadline).getTime() + 72 * 60 * 60 * 1000);
    });

    it('extends by one day when no day count is passed', () => {
      const futureDeadline = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
      const extended = calculateExtendedDeadline(futureDeadline);
      expect(new Date(extended).getTime()).toBe(new Date(futureDeadline).getTime() + 24 * 60 * 60 * 1000);
    });

    it('extends from now when the closing time has already passed', () => {
      const before = Date.now();
      const extended = calculateExtendedDeadline('2020-01-01T00:00:00.000Z', 2);
      const extendedMs = new Date(extended).getTime();
      expect(extendedMs).toBeGreaterThanOrEqual(before + 2 * 24 * 60 * 60 * 1000);
      expect(extendedMs).toBeLessThanOrEqual(Date.now() + 2 * 24 * 60 * 60 * 1000);
    });

    it('extends from now when there is no closing time', () => {
      const before = Date.now();
      const extended = calculateExtendedDeadline(undefined, 1);
      const extendedMs = new Date(extended).getTime();
      expect(extendedMs).toBeGreaterThanOrEqual(before + 24 * 60 * 60 * 1000);
      expect(extendedMs).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60 * 1000);
    });

    it('uses the stored closing time when there is one', () => {
      expect(resolveRfqClosingDeadline({
        closingDeadline: '2026-11-16T02:19:00.000Z',
        createdAt: '2026-11-14 02:19 UTC',
      })).toBe('2026-11-16T02:19:00.000Z');
    });

    it('closes 48 hours after creation when no closing time is stored, whatever the target date is', () => {
      // A record raised 14 Nov 2026 at 07:49 am IST with a target delivery date of 09 Dec 2026.
      const rfq = { createdAt: '2026-11-14 02:19 UTC', deadline: '2026-12-09' };
      const closing = resolveRfqClosingDeadline(rfq);

      expect(RFQ_AUTO_CLOSE_HOURS).toBe(48);
      expect(closing).toBe(new Date(Date.parse('2026-11-14T02:19:00Z') + 48 * 60 * 60 * 1000).toISOString());
      expect(closing).toBe('2026-11-16T02:19:00.000Z');
    });

    it('returns null when neither a closing time nor a creation time can be read', () => {
      expect(resolveRfqClosingDeadline({})).toBeNull();
      expect(resolveRfqClosingDeadline({ createdAt: 'not-a-date', closingDeadline: 'not-a-date' })).toBeNull();
    });

    it('accepts only whole days inside the range', () => {
      expect(isWholeExtensionDays(1)).toBe(true);
      expect(isWholeExtensionDays(30)).toBe(true);
      expect(isWholeExtensionDays('7')).toBe(true);
      expect(isWholeExtensionDays(0)).toBe(false);
      expect(isWholeExtensionDays(31)).toBe(false);
      expect(isWholeExtensionDays(2.5)).toBe(false);
      expect(isWholeExtensionDays('')).toBe(false);
      expect(isWholeExtensionDays(null)).toBe(false);
      expect(isWholeExtensionDays(undefined)).toBe(false);
    });

    it('parses a typed day count and returns null for anything that is not a valid whole-day count', () => {
      expect(parseExtensionDays(' 3 ')).toBe(3);
      expect(parseExtensionDays('30')).toBe(30);
      expect(parseExtensionDays('')).toBeNull();
      expect(parseExtensionDays('0')).toBeNull();
      expect(parseExtensionDays('31')).toBeNull();
      expect(parseExtensionDays('1.5')).toBeNull();
      expect(parseExtensionDays('abc')).toBeNull();
    });

    it('steps the day count by one and keeps the result inside the range', () => {
      expect(stepExtensionDays('3', 1)).toBe(4);
      expect(stepExtensionDays('3', -1)).toBe(2);
      expect(stepExtensionDays('1', -1)).toBe(1);
      expect(stepExtensionDays('30', 1)).toBe(30);
      expect(stepExtensionDays('45', 1)).toBe(30);
      expect(stepExtensionDays('0', -1)).toBe(1);
      expect(stepExtensionDays('2.7', 1)).toBe(3);
      expect(stepExtensionDays('', 1)).toBe(2);
      expect(stepExtensionDays('abc', -1)).toBe(1);
    });

    it('reads a stored extension in hours back as whole days', () => {
      expect(extensionDaysFromHours(24)).toBe(1);
      expect(extensionDaysFromHours(72)).toBe(3);
      expect(extensionDaysFromHours(720)).toBe(30);
      expect(extensionDaysFromHours(undefined)).toBe(1);
      expect(extensionDaysFromHours(0)).toBe(1);
    });

    it('labels a day count in the singular for one day and the plural otherwise', () => {
      expect(formatExtensionDayCount(1)).toBe('1 day');
      expect(formatExtensionDayCount(3)).toBe('3 days');
    });
  });

  describe('VENDOR_ASSIGNMENT_LIMITS & resolveBuyerSourcingMode branch boosts', () => {
    it('evaluates VENDOR_ASSIGNMENT_LIMITS getters with and without environment overrides', () => {
      const { VENDOR_ASSIGNMENT_LIMITS } = require('@/lib/constants');
      // Defaults
      delete process.env.NEXT_PUBLIC_MAX_CLIENT_VENDORS_PER_CATEGORY;
      delete process.env.NEXT_PUBLIC_MAX_PROCUCEV_VENDORS_PER_CATEGORY;
      expect(VENDOR_ASSIGNMENT_LIMITS.MAX_CLIENT_PER_CATEGORY).toBe(25);
      expect(VENDOR_ASSIGNMENT_LIMITS.MAX_PROCUCEV_PER_CATEGORY).toBe(25);

      // With overrides
      process.env.NEXT_PUBLIC_MAX_CLIENT_VENDORS_PER_CATEGORY = '12';
      process.env.NEXT_PUBLIC_MAX_PROCUCEV_VENDORS_PER_CATEGORY = '8';
      expect(VENDOR_ASSIGNMENT_LIMITS.MAX_CLIENT_PER_CATEGORY).toBe(12);
      expect(VENDOR_ASSIGNMENT_LIMITS.MAX_PROCUCEV_PER_CATEGORY).toBe(8);

      delete process.env.NEXT_PUBLIC_MAX_CLIENT_VENDORS_PER_CATEGORY;
      delete process.env.NEXT_PUBLIC_MAX_PROCUCEV_VENDORS_PER_CATEGORY;
    });

    it('resolves unlimitedRfqAccess and unlimitedAccess with various requested modes', () => {
      const { resolveBuyerSourcingMode, RFQ_MODES } = require('@/lib/constants');
      expect(resolveBuyerSourcingMode({ unlimitedRfqAccess: true, sourcingMode: 'mode_0' })).toBe(RFQ_MODES.MODE_0);
      expect(resolveBuyerSourcingMode({ unlimitedAccess: true, sourcing_mode: 'mode_1' })).toBe(RFQ_MODES.MODE_1);
      expect(resolveBuyerSourcingMode({ unlimitedRfqAccess: true, sourcingMode: 'v2' })).toBe(RFQ_MODES.MODE_2);
      expect(resolveBuyerSourcingMode({ unlimitedRfqAccess: true }, 'v3')).toBe(RFQ_MODES.MODE_3);
      expect(resolveBuyerSourcingMode({ unlimitedRfqAccess: true }, 'unknown_mode')).toBe(RFQ_MODES.MODE_3);
    });

    it('resolves subscriptions array and single plan variations', () => {
      const { resolveBuyerSourcingMode, RFQ_MODES } = require('@/lib/constants');
      // Subscriptions array with version_1 and version_0
      expect(resolveBuyerSourcingMode({ subscriptions: [{ plan: 'version_1', status: 'active' }] })).toBe(RFQ_MODES.MODE_1);
      expect(resolveBuyerSourcingMode({ subscriptions: [{ plan: 'version_0', status: 'active' }] })).toBe(RFQ_MODES.MODE_0);

      // Subscriptions with active === false or past expiry
      const expiredSub = { plan: 'version_3', status: 'active', expiresAt: new Date(Date.now() - 100000).toISOString() };
      const inactiveSub = { plan: 'version_3', status: 'active', active: false };
      expect(resolveBuyerSourcingMode({ subscriptions: [expiredSub, inactiveSub] })).toBe(RFQ_MODES.MODE_0);

      // Single plan version_0
      expect(resolveBuyerSourcingMode('version_0')).toBe(RFQ_MODES.MODE_0);
    });

    it('normalizePoDate handles number out of range and templates constants exist', () => {
      const { normalizePoDate, QUA_AI_TRANSACTIONAL_EMAIL_TEMPLATES, QUA_AI_EMAIL_SUPPORT, PRESENCE_ONLINE_THRESHOLD_MS } = require('@/lib/constants');
      expect(normalizePoDate('200000')).toBe('');
      expect(QUA_AI_TRANSACTIONAL_EMAIL_TEMPLATES.EMAIL_1_RFQ_CREATED_ACCOUNT_AUTO_CREATED).toBeDefined();
      expect(QUA_AI_EMAIL_SUPPORT.PHONE).toBe('+91 8247722944');
      expect(PRESENCE_ONLINE_THRESHOLD_MS).toBe(600000);
    });

    it('parseSearchTokens handles single terms, comma-separated lists, and multi-email search', () => {
      const { parseSearchTokens } = require('@/lib/constants');
      expect(parseSearchTokens(null)).toEqual([]);
      expect(parseSearchTokens('')).toEqual([]);
      expect(parseSearchTokens('   ')).toEqual([]);

      // Single phrase
      expect(parseSearchTokens('Sudheer Solutions pvt LTD')).toEqual(['Sudheer Solutions pvt LTD']);

      // Comma separated emails
      const multiEmail = 'govardhan.kilari@procucev.com, veerababu.v@procucev.com, nilesh.murme@procucev.com';
      expect(parseSearchTokens(multiEmail)).toEqual([
        'govardhan.kilari@procucev.com',
        'veerababu.v@procucev.com',
        'nilesh.murme@procucev.com',
      ]);

      // Semicolon and newlines
      expect(parseSearchTokens('a@b.com; c@d.com\ne@f.com')).toEqual(['a@b.com', 'c@d.com', 'e@f.com']);

      // Space separated emails
      expect(parseSearchTokens('user1@x.com user2@y.com')).toEqual(['user1@x.com', 'user2@y.com']);

      // Excel copy-paste with tabs and newlines
      expect(parseSearchTokens('Vendor One\tVendor Two\r\nVendor Three\nvendor4@example.com')).toEqual([
        'Vendor One',
        'Vendor Two',
        'Vendor Three',
        'vendor4@example.com',
      ]);
    });
  });
});


describe('getVendorCreditBalance', () => {
  const { getVendorCreditBalance, VENDOR_PLAN_RFQ_QUOTA } = require('@/lib/constants');

  it('returns plan quota less downloads used for Select and Connect subscribers', () => {
    expect(VENDOR_PLAN_RFQ_QUOTA).toEqual({ connect: 50, select: 100 });
    expect(getVendorCreditBalance({ subscriptionPlan: 'select', rfqDownloadsUsed: 9, freeQuotationCredits: 0 })).toBe(91);
    expect(getVendorCreditBalance({ subscriptionPlan: 'connect', rfqDownloadsUsed: 10 })).toBe(40);
    expect(getVendorCreditBalance({ subscriptionPlan: 'select', rfqDownloadsUsed: 0 })).toBe(100);
    expect(getVendorCreditBalance({ subscriptionPlan: 'select', rfqDownloadsUsed: 150 })).toBe(0);
    // Without the downloads count the balance is unknown, so no full quota is shown in its place.
    expect(getVendorCreditBalance({ subscriptionPlan: 'select' })).toBeNull();
    expect(getVendorCreditBalance({ subscriptionPlan: 'connect', rfqDownloadsUsed: Number.NaN })).toBeNull();
  });

  it('uses the stored free-tier balance for vendors without a subscription, and null when none is stored', () => {
    expect(getVendorCreditBalance({ subscriptionPlan: 'premium', freeQuotationCredits: 3 })).toBe(3);
    expect(getVendorCreditBalance({ freeQuotationCredits: -2 })).toBe(0);
    expect(getVendorCreditBalance({ freeQuotationCredits: 0 })).toBe(0);
    expect(getVendorCreditBalance({})).toBeNull();
    expect(getVendorCreditBalance({ subscriptionPlan: 'premium' })).toBeNull();
  });
});

describe('parseRfqTimestamp', () => {
  it('reads an ISO instant and a zone-less MySQL DATETIME as the same UTC moment', () => {
    expect(parseRfqTimestamp('2026-09-02T11:07:16.000Z')).toBe(parseRfqTimestamp('2026-09-02 11:07:16'));
  });

  it('reads a UTC-tagged string as UTC', () => {
    expect(parseRfqTimestamp('2026-11-10 03:17 UTC')).toBe(Date.parse('2026-11-10T03:17:00.000Z'));
  });

  it('reads a date-only value as midnight UTC', () => {
    expect(parseRfqTimestamp('2026-08-29')).toBe(Date.parse('2026-08-29T00:00:00.000Z'));
  });

  it.each([[undefined], [null], [''], ['   '], ['not a date']])('returns null for %p', (value) => {
    expect(parseRfqTimestamp(value)).toBeNull();
  });

  it('handles numeric timestamps, Date instances, and invalid inputs', () => {
    const epoch = 1756977921000;
    expect(parseRfqTimestamp(epoch)).toBe(epoch);
    expect(parseRfqTimestamp(new Date(epoch))).toBe(epoch);
    expect(parseRfqTimestamp(NaN)).toBeNull();
    expect(parseRfqTimestamp(new Date('invalid'))).toBeNull();
    expect(parseRfqTimestamp({} as any)).toBeNull();
  });
});

describe('Indian address location extraction helpers', () => {
  const {
    looksLikeCombinedAddress,
    extractIndianAddressLocation,
    resolveVendorLocationFields,
  } = require('@/lib/constants');

  it('detects combined address strings vs plain city names', () => {
    expect(looksLikeCombinedAddress('')).toBe(false);
    expect(looksLikeCombinedAddress(null)).toBe(false);
    expect(looksLikeCombinedAddress('Bengaluru')).toBe(false);
    expect(looksLikeCombinedAddress('Kolkata, WB')).toBe(true);
    expect(looksLikeCombinedAddress('Bengaluru 560037')).toBe(true);
    expect(looksLikeCombinedAddress('12 MG Road')).toBe(true);
    expect(looksLikeCombinedAddress('Navi Mumbai')).toBe(false);
    expect(looksLikeCombinedAddress('AECS Layout')).toBe(true);
  });

  it('extracts city, state, and pincode from full Indian street addresses and aliases', () => {
    expect(extractIndianAddressLocation(null)).toEqual({ city: '', state: '', pincode: '' });
    expect(
      extractIndianAddressLocation('302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037')
    ).toEqual({
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560037',
    });
    expect(
      extractIndianAddressLocation('Plot 18, Chakan MIDC, Pune, Maharashtra - 410501, India')
    ).toEqual({
      city: 'Pune',
      state: 'Maharashtra',
      pincode: '410501',
    });
    expect(extractIndianAddressLocation('Bangalore - 560038')).toEqual({
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560038',
    });
    expect(extractIndianAddressLocation('Sector 17, Chandigarh - 160017')).toEqual({
      city: 'Chandigarh',
      state: 'Chandigarh',
      pincode: '160017',
    });
    expect(extractIndianAddressLocation('New Delhi - 110001')).toEqual({
      city: 'New Delhi',
      state: 'Delhi',
      pincode: '110001',
    });
    expect(extractIndianAddressLocation('Kundalahalli Bengaluru 560037')).toEqual({
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560037',
    });
    expect(extractIndianAddressLocation('Gujarat')).toEqual({
      city: '',
      state: 'Gujarat',
      pincode: '',
    });
    expect(extractIndianAddressLocation('12345, CustomTown, MH')).toEqual({
      city: 'CustomTown',
      state: 'Maharashtra',
      pincode: '',
    });
    expect(extractIndianAddressLocation('302, Sharada, AECS Layout')).toEqual({
      city: '',
      state: '',
      pincode: '',
    });
  });

  it('reconciles stuffed city values and explicit address/city/state/pincode inputs', () => {
    expect(resolveVendorLocationFields(null)).toEqual({
      location: '',
      address: '',
      city: '',
      state: '',
      pincode: '',
    });
    expect(
      resolveVendorLocationFields({
        city: '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037',
      })
    ).toEqual({
      location: '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037',
      address: '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037',
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560037',
    });
    expect(
      resolveVendorLocationFields({
        address: 'Plot 5, Whitefield',
        city: 'Bengaluru',
        state: 'ka',
        pincode: '560 066',
      })
    ).toEqual({
      location: 'Plot 5, Whitefield',
      address: 'Plot 5, Whitefield',
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560066',
    });
    expect(resolveVendorLocationFields({ city: 'Nagpur' })).toEqual({
      location: 'Nagpur, Maharashtra',
      address: '',
      city: 'Nagpur',
      state: 'Maharashtra',
      pincode: '',
    });
    expect(resolveVendorLocationFields({ state: 'Texas', pincode: '78701' })).toEqual({
      location: 'Texas',
      address: '',
      city: '',
      state: 'Texas',
      pincode: '78701',
    });
  });

  it('defines PO_DUMP_TEMPLATE_HEADERS matching the Step 3 upload screen fields without legacy PO columns', () => {
    const { PO_DUMP_TEMPLATE_HEADERS } = require('@/lib/constants');
    const { UI_STRINGS } = require('@/lib/uiStrings');
    expect(PO_DUMP_TEMPLATE_HEADERS).toEqual([
      UI_STRINGS.vendorPoIngestion.poDump.fieldVendor,
      UI_STRINGS.vendorPoIngestion.poDump.fieldDescription,
      UI_STRINGS.vendorPoIngestion.poDump.fieldSpecsOptional,
    ]);
    expect(PO_DUMP_TEMPLATE_HEADERS).not.toContain('PO Number');
    expect(PO_DUMP_TEMPLATE_HEADERS).not.toContain('PO Date');
    expect(PO_DUMP_TEMPLATE_HEADERS).not.toContain('Quantity');
    expect(PO_DUMP_TEMPLATE_HEADERS).not.toContain('Unit Price (INR)');
    expect(PO_DUMP_TEMPLATE_HEADERS).not.toContain('Total Spend (INR)');
  });

  it('reconciles buyer vendors from local upload history with deduplication and storage guards', () => {
    const {
      VENDOR_UPLOAD_HISTORY_STORAGE_KEY,
      isBuyerUploadedVendor,
      isProcucevNetworkVendor,
      canBuyerManageVendor,
      loadVendorUploadHistoryFromStorage,
      reconcileBuyerVendorsWithUploadHistory,
    } = require('@/lib/constants');

    expect(isBuyerUploadedVendor(null)).toBe(false);
    expect(isBuyerUploadedVendor({ isProcucevNetwork: true, source: 'buyer_uploaded' })).toBe(false);
    expect(isBuyerUploadedVendor({ isBuyerUploaded: false, source: 'buyer_uploaded' })).toBe(false);
    expect(isBuyerUploadedVendor({ isBuyerUploaded: true })).toBe(true);
    expect(isBuyerUploadedVendor({ vendorCategory: 'Procucev Network', source: 'buyer_uploaded' })).toBe(false);
    expect(isBuyerUploadedVendor({ vendorCategory: 'Client List' })).toBe(true);
    expect(isBuyerUploadedVendor({ source: 'buyer_uploaded' })).toBe(true);
    expect(isProcucevNetworkVendor({ source: 'procucev_network' })).toBe(true);

    expect(canBuyerManageVendor(null)).toBe(false);
    expect(canBuyerManageVendor({ isProcucevNetwork: true })).toBe(false);
    expect(canBuyerManageVendor({ source: 'procucev_network' })).toBe(false);
    expect(canBuyerManageVendor({ source: 'buyer_uploaded' })).toBe(false);
    expect(canBuyerManageVendor({ source: 'buyer_uploaded' }, null)).toBe(false);
    expect(canBuyerManageVendor({ source: 'buyer_uploaded', canManage: true } as Record<string, unknown>)).toBe(true);
    expect(canBuyerManageVendor({ source: 'buyer_uploaded', canManage: false } as Record<string, unknown>)).toBe(false);
    expect(canBuyerManageVendor({ source: 'buyer_uploaded', buyerId: 'b-1' }, { organizationName: 'My Co' })).toBe(false);
    expect(canBuyerManageVendor({ source: 'buyer_uploaded', buyerId: 'b-1' }, { id: 'b-1' })).toBe(true);
    expect(canBuyerManageVendor({ source: 'buyer_uploaded', buyerId: 'b-2' }, { id: 'b-1' })).toBe(false);
    expect(canBuyerManageVendor({ source: 'buyer_uploaded', buyerEmail: 'other@co.test' }, { corporateEmail: 'me@co.test' })).toBe(false);
    expect(canBuyerManageVendor({ source: 'buyer_uploaded', addedByBuyerCompany: 'Other Co' }, { organizationName: 'My Co' })).toBe(false);
    expect(canBuyerManageVendor(
      { source: 'buyer_uploaded', buyerAccountId: 'b-1', buyerEmail: 'me@co.test', addedByBuyerCompany: 'My Co' },
      { id: 'b-1', corporateEmail: 'me@co.test', organizationName: 'My Co' }
    )).toBe(true);
    expect(canBuyerManageVendor(
      { source: 'buyer_uploaded', buyerEmail: 'buyer@corp.com' },
      null,
      { email: 'buyer@corp.com' }
    )).toBe(true);
    expect(canBuyerManageVendor(
      { source: 'vendor_master_ingestion', organizationId: 'org-abc' },
      { id: 'ba-123', organizationId: 'org-abc' }
    )).toBe(true);
    expect(canBuyerManageVendor(
      {
        source: 'historical_purchase_dump',
        buyerId: 'user-veerababuv2002-001',
        buyerEmail: 'veerababuv2002@gmail.com',
        addedByBuyerCompany: 'Veera solutions pvt ltd',
      },
      {
        id: '9c255580-f0ae-43db-9bd5-f9f78fbab9c8',
        corporateEmail: 'veerababuv2002@gmail.com',
        organizationName: 'Veera solutions pvt ltd',
        organizationId: 'a4749f35-84ba-4699-b618-a84b19fd97d9',
      }
    )).toBe(false);
    expect(canBuyerManageVendor(
      {
        source: 'historical_purchase_dump',
        buyerId: '9c255580-f0ae-43db-9bd5-f9f78fbab9c8',
        organizationId: 'a4749f35-84ba-4699-b618-a84b19fd97d9',
        buyerEmail: 'veerababuv2002@gmail.com',
        addedByBuyerCompany: 'Veera solutions pvt ltd',
      },
      {
        id: '96cf8f9b-f1bc-4a4d-9829-0efa014d9a1b',
        corporateEmail: 'veerababuv2002@gmail.com',
        organizationName: 'Veera&Chandan Solutions',
        organizationId: 'cee15d12-dc9e-415a-b399-3af3be284658',
      }
    )).toBe(false);
    expect(canBuyerManageVendor(
      { source: 'buyer_uploaded', addedByBuyerCompany: 'Veera solutions pvt ltd' },
      { organizationName: 'Veera' }
    )).toBe(false);

    localStorage.setItem(
      VENDOR_UPLOAD_HISTORY_STORAGE_KEY,
      JSON.stringify([{ id: 'b-1', records: [{ vendorName: 'Uploaded Co', email: 'up@co.test' }] }])
    );
    // Vendor upload history is no longer read from localStorage; calling loader clears the legacy key and returns [].
    expect(loadVendorUploadHistoryFromStorage()).toEqual([]);
    expect(localStorage.getItem(VENDOR_UPLOAD_HISTORY_STORAGE_KEY)).toBeNull();

    const existing = [
      {
        id: 'v-existing',
        name: 'Existing Vendor',
        contactPerson: 'Owner',
        phone: '9999999999',
        email: 'existing@co.test',
        majorCategory: 'Mechanical',
        minorCategories: [],
        location: 'Pune',
        rating: 4,
        source: 'buyer_manual',
      },
    ];
    expect(reconcileBuyerVendorsWithUploadHistory(existing, [])).toEqual(existing);

    const merged = reconcileBuyerVendorsWithUploadHistory(
      existing,
      [
        {
          id: 'batch-1',
          records: [
            { name: 'Dup Email', email: 'EXISTING@CO.TEST' },
            { name: 'Failed Row', email: 'fail@co.test', status: 'FAILED' },
            { name: '', email: '' },
            {
              vendorName: 'Veera Solutions Pvt LTD',
              email: 'veerababu@procucev.com',
              contactPerson: 'Veera',
              phone: '9381877013',
              city: '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037',
              majorCategory: 'Vendor Master',
              minorCategories: ['Valves'],
              gstin: '27AAACK3921P1Z9',
              rating: 85,
            },
            {
              email: 'emailonly@co.test',
              status: 'IMPORTED',
            },
          ],
        },
        { records: null },
      ],
      { id: 'ba-1', organizationName: 'Buyer Org' }
    );

    expect(merged).toHaveLength(3);
    expect(merged[1]).toMatchObject({
      name: 'Veera Solutions Pvt LTD',
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560037',
      source: 'buyer_uploaded',
      addedByBuyerCompany: 'Buyer Org',
      buyerId: 'ba-1',
      rating: 85,
    });
    expect(merged[2]).toMatchObject({
      name: 'emailonly@co.test',
      rating: 0,
    });
  });

  it('does not subscribe to or read vendor upload history from localStorage', () => {
    const {
      VENDOR_UPLOAD_HISTORY_STORAGE_KEY,
      subscribeVendorUploadHistory,
    } = require('@/lib/constants');

    localStorage.setItem(
      VENDOR_UPLOAD_HISTORY_STORAGE_KEY,
      JSON.stringify([{ id: 'batch-sub-1', records: [{ vendorName: 'Subscribed Co', email: 'sub@co.test' }] }])
    );

    const updates: unknown[] = [];
    const unsubscribe = subscribeVendorUploadHistory((batches: unknown[]) => {
      updates.push(batches);
    });

    window.dispatchEvent(new StorageEvent('storage', { key: VENDOR_UPLOAD_HISTORY_STORAGE_KEY }));
    expect(updates).toHaveLength(0);
    unsubscribe();
    localStorage.removeItem(VENDOR_UPLOAD_HISTORY_STORAGE_KEY);
  });

  it('removes deleted vendors from local storage upload batches and dispatches update event', () => {
    const {
      VENDOR_UPLOAD_HISTORY_STORAGE_KEY,
      removeVendorsFromUploadHistoryInStorage,
      loadVendorUploadHistoryFromStorage,
    } = require('@/lib/constants');

    localStorage.setItem(
      VENDOR_UPLOAD_HISTORY_STORAGE_KEY,
      JSON.stringify([
        {
          id: 'batch-del-1',
          records: [
            { id: 'v-keep-1', vendorName: 'Keep Vendor', email: 'keep@test.com' },
            { id: 'v-del-1', vendorName: 'Delete By ID', email: 'del1@test.com' },
            { id: 'v-del-2', vendorName: 'Delete By Email', email: 'delete-me@test.com' },
            { id: 'v-del-3', vendorName: 'Delete By Name', email: 'del3@test.com' },
          ],
        },
        {
          id: 'batch-del-2',
          records: [
            { id: 'v-del-4', vendorName: 'Only Vendor To Delete', email: 'del4@test.com' },
          ],
        },
      ])
    );

    // Legacy localStorage upload history is cleared and never read/written
    expect(removeVendorsFromUploadHistoryInStorage([])).toEqual([]);
    expect(removeVendorsFromUploadHistoryInStorage(['v-del-1'])).toEqual([]);
    expect(localStorage.getItem(VENDOR_UPLOAD_HISTORY_STORAGE_KEY)).toBeNull();
  });

  it('normalizes vendor categories, strips placeholders, and updates stored upload history batches', () => {
    const {
      VENDOR_UPLOAD_HISTORY_STORAGE_KEY,
      isPlaceholderVendorCategory,
      normalizeVendorCategoryList,
      reconcileBuyerVendorsWithUploadHistory,
      updateVendorInUploadHistoryStorage,
      loadVendorUploadHistoryFromStorage,
    } = require('@/lib/constants');

    expect(isPlaceholderVendorCategory('')).toBe(true);
    expect(isPlaceholderVendorCategory(null)).toBe(true);
    expect(isPlaceholderVendorCategory('Vendor Master')).toBe(true);
    expect(isPlaceholderVendorCategory('Uncategorized (No Past POs)')).toBe(true);
    expect(isPlaceholderVendorCategory('Mechanical')).toBe(false);

    expect(
      normalizeVendorCategoryList(['Valves', 'Vendor Master', 'valves', 'Pumps', '', null, 'None'])
    ).toEqual(['Valves', 'Pumps']);
    expect(normalizeVendorCategoryList(null)).toEqual([]);

    const reconciled = reconcileBuyerVendorsWithUploadHistory(
      [],
      [
        {
          id: 'batch-placeholder',
          majorCategory: 'Vendor Master',
          records: [
            {
              name: 'Placeholder Vendor Co',
              email: 'placeholder@vendor.test',
              category: 'Uncategorised',
              minorCategories: ['Vendor Master', 'Bearings'],
            },
          ],
        },
      ]
    );
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0].majorCategory).toBe('');
    expect(reconciled[0].minorCategories).toEqual(['Bearings']);

    localStorage.setItem(
      VENDOR_UPLOAD_HISTORY_STORAGE_KEY,
      JSON.stringify([
        {
          id: 'batch-upd-1',
          records: [
            { id: 'v-master-1', vendorName: 'Govardhan Co', email: 'gov@co.test', category: 'Vendor Master' },
            { id: 'v-other', vendorName: 'Other Co', email: 'other@co.test', category: 'Electrical' },
          ],
        },
      ])
    );

    expect(updateVendorInUploadHistoryStorage(['v-master-1'], { id: 'v-promoted-1' })).toEqual([]);
    expect(localStorage.getItem(VENDOR_UPLOAD_HISTORY_STORAGE_KEY)).toBeNull();
  });

  it('tracks active/inactive vendor states via isVendorInactive, isVendorActive, setVendorsActiveStateInStorage, and reconciliation', () => {
    expect(isVendorInactive(null)).toBe(false);
    expect(isVendorActive(null)).toBe(false);
    expect(isVendorActive({ id: 'v-1', status: 'REGISTERED / NOT EVALUATED' })).toBe(true);
    expect(isVendorInactive({ id: 'v-2', isActive: false })).toBe(true);
    expect(isVendorInactive({ id: 'v-3', disabled: true })).toBe(true);
    expect(isVendorInactive({ id: 'v-4', status: 'INACTIVE' })).toBe(true);
    expect(isVendorActive({ id: 'v-4', status: 'INACTIVE' })).toBe(false);

    localStorage.setItem(
      VENDOR_UPLOAD_HISTORY_STORAGE_KEY,
      JSON.stringify([
        {
          id: 'batch-status-sync',
          records: [
            { id: 'rec-a', vendorName: 'Inactive Master Co', email: 'inactive@master.test', category: 'Mechanical' },
            { id: 'rec-b', vendorName: 'Active Master Co', email: 'active@master.test', category: 'Mechanical' },
          ],
        },
      ])
    );

    setVendorsActiveStateInStorage(['inactive@master.test'], false);
    expect(loadVendorUploadHistoryFromStorage()).toEqual([]);
    expect(localStorage.getItem(VENDOR_UPLOAD_HISTORY_STORAGE_KEY)).toBeNull();

    // Requires Division * when submitting vendor categories even if a minor category tag is present
    const { resolveVendorSubmittedCategories } = require('@/lib/constants');
    const missingDivision = resolveVendorSubmittedCategories({
      minorInput: '',
      minorCategories: ['Laptop'],
      majorCategory: '',
      majorCategories: [],
      categoryTaxonomy: [{ majorCategory: 'IT & Electronics', minorCategories: ['Laptop'] }],
    });
    expect(missingDivision.ok).toBe(false);

    const validSubmission = resolveVendorSubmittedCategories({
      minorInput: '',
      minorCategories: ['Laptop'],
      majorCategory: 'IT & Electronics',
      majorCategories: ['IT & Electronics'],
      categoryTaxonomy: [{ majorCategory: 'IT & Electronics', minorCategories: ['Laptop'] }],
    });
    expect(validSubmission).toEqual({
      ok: true,
      majorCategory: 'IT & Electronics',
      minorCategories: ['Laptop'],
      majorCategories: ['IT & Electronics'],
    });
  });

  it('scopes upload history reconciliation to matching buyer identity and excludes other buyers batches', () => {
    const activeBuyer = {
      id: 'buyer-owner-a',
      organizationName: 'Owner A Corp',
      corporateEmail: 'a@ownera.com',
    } as unknown as BuyerAccount;

    const batches = [
      {
        id: 'batch-other-buyer',
        buyerId: 'buyer-owner-b',
        buyerEmail: 'b@ownerb.com',
        records: [{ vendorName: 'Other Buyer Vendor', email: 'other@vendor.test', category: 'Mechanical' }],
      },
      {
        id: 'batch-same-buyer',
        buyerId: 'buyer-owner-a',
        records: [{ vendorName: 'Same Buyer Vendor', email: 'same@vendor.test', category: 'Mechanical' }],
      },
      {
        id: 'batch-discarded',
        buyerId: 'buyer-owner-a',
        status: 'DISCARDED',
        records: [{ vendorName: 'Discarded Vendor', email: 'discarded@vendor.test', category: 'Mechanical' }],
      },
      {
        id: 'batch-org-match',
        organizationId: 'org-matching',
        records: [{ vendorName: 'Org Matching Vendor', email: 'orgmatch@vendor.test', category: 'Mechanical' }],
      },
    ];

    const activeBuyerWithOrg = {
      ...activeBuyer,
      organizationId: 'org-matching',
    } as unknown as BuyerAccount;

    const reconciled = reconcileBuyerVendorsWithUploadHistory([], batches, activeBuyerWithOrg);
    expect(reconciled.map((v) => v.name)).toEqual(['Same Buyer Vendor', 'Org Matching Vendor']);
  });

  it('enforces comparison confidentiality helpers isRfqConcluded, resolveQuotesUnsealIso, and isBuyerQuotesSealed', () => {
    const {
      isRfqConcluded,
      resolveQuotesUnsealIso,
      isBuyerQuotesSealed,
    } = require('@/lib/constants');

    expect(isRfqConcluded(null)).toBe(false);
    expect(isBuyerQuotesSealed(null, 'buyer')).toBe(false);
    expect(resolveQuotesUnsealIso(null)).toBeNull();
    expect(resolveQuotesUnsealIso({ quotesHiddenUntil: '2026-12-01T00:00:00.000Z' })).toBe('2026-12-01T00:00:00.000Z');
    expect(resolveQuotesUnsealIso({ createdAt: 'not-a-date' })).toBeNull();

    const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    const fiftyHoursAgo = new Date(Date.now() - 50 * 3600 * 1000).toISOString();
    const futureClosing = new Date(Date.now() + 24 * 3600 * 1000).toISOString();

    expect(isBuyerQuotesSealed({ status: 'In Evaluation', sourcingMode: 'mode_1', createdAt: twoHoursAgo }, 'buyer')).toBe(true);
    expect(isBuyerQuotesSealed({ status: 'In Evaluation', sourcingMode: 'mode_1', createdAt: twoHoursAgo }, 'admin')).toBe(false);
    expect(isBuyerQuotesSealed({ status: 'In Evaluation', sourcingMode: 'mode_0', createdAt: twoHoursAgo }, 'buyer')).toBe(true);
    expect(isBuyerQuotesSealed({ status: 'In Evaluation', sourcingMode: 'mode_0', createdAt: fiftyHoursAgo }, 'buyer')).toBe(true);
    expect(isBuyerQuotesSealed({ status: 'Closed', sourcingMode: 'mode_0', createdAt: twoHoursAgo }, 'buyer')).toBe(false);
    expect(isBuyerQuotesSealed({ status: 'In Evaluation', sourcingMode: 'mode_0', createdAt: twoHoursAgo }, 'category_manager')).toBe(false);
    expect(isBuyerQuotesSealed({ status: 'In Evaluation', sourcingMode: 'mode_2', createdAt: fiftyHoursAgo, closingDeadline: futureClosing }, 'buyer')).toBe(true);
    expect(isBuyerQuotesSealed({ status: 'Closed', sourcingMode: 'mode_1', createdAt: twoHoursAgo }, 'buyer')).toBe(false);
    expect(isBuyerQuotesSealed({ status: 'PO Generated', sourcingMode: 'mode_1', createdAt: twoHoursAgo }, 'buyer')).toBe(false);
    expect(isBuyerQuotesSealed({ poFinalised: true, sourcingMode: 'mode_1', createdAt: twoHoursAgo }, 'buyer')).toBe(false);
    expect(isBuyerQuotesSealed({ poNumber: 'PO-9', sourcingMode: 'mode_1', createdAt: twoHoursAgo }, 'buyer')).toBe(false);
    expect(isBuyerQuotesSealed({ status: 'Expired', sourcingMode: 'mode_1', createdAt: twoHoursAgo }, 'buyer')).toBe(false);
    expect(resolveQuotesUnsealIso({ createdAt: fiftyHoursAgo, closingDeadline: futureClosing })).toBe(futureClosing);
  });

  it('handles createBackdropClickHandler and registerOutsideClickClose for modal backdrops and popovers', () => {
    const {
      createBackdropClickHandler,
      registerOutsideClickClose,
    } = require('@/lib/constants');

    const backdrop = document.createElement('div');
    const child = document.createElement('span');
    backdrop.appendChild(child);

    // 1. No-arg close callback
    const onClose = jest.fn();
    const handleBackdrop = createBackdropClickHandler(onClose);
    handleBackdrop({ target: child, currentTarget: backdrop });
    expect(onClose).not.toHaveBeenCalled();
    handleBackdrop({ target: backdrop, currentTarget: backdrop });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 2. Setter callback with explicit closeValue
    const setOpen = jest.fn();
    const handleSetterBackdrop = createBackdropClickHandler(setOpen, false);
    handleSetterBackdrop({ target: backdrop, currentTarget: backdrop });
    expect(setOpen).toHaveBeenCalledWith(false);

    // 3. Blocked or null callback
    const blockedClose = jest.fn();
    createBackdropClickHandler(blockedClose, false, true)({ target: backdrop, currentTarget: backdrop });
    expect(blockedClose).not.toHaveBeenCalled();
    expect(() => createBackdropClickHandler(null)({ target: backdrop, currentTarget: backdrop })).not.toThrow();

    // 4. registerOutsideClickClose when closed vs open
    expect(registerOutsideClickClose(false, { current: backdrop }, onClose)).toBeUndefined();

    const closeDropdown = jest.fn();
    const cleanup = registerOutsideClickClose(true, { current: backdrop }, closeDropdown, false);
    expect(typeof cleanup).toBe('function');

    // Click inside container does not close
    child.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(closeDropdown).not.toHaveBeenCalled();

    // Click outside container closes with closeValue
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(closeDropdown).toHaveBeenCalledWith(false);
    cleanup?.();

    // Zero-arg close callback on outside click
    const zeroArgClose = jest.fn();
    const cleanupZeroArg = registerOutsideClickClose(true, { current: backdrop }, zeroArgClose);
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(zeroArgClose).toHaveBeenCalledTimes(1);
    cleanupZeroArg?.();

    const { collectExistingBuyerVendorCodes } = require('@/lib/constants');
    expect(Array.from(collectExistingBuyerVendorCodes(null))).toEqual([]);
    expect(
      Array.from(
        collectExistingBuyerVendorCodes([
          { source: 'buyer_uploaded', vendorCode: ' VC-01 ' },
          { source: 'procucev_network', vendorCode: 'NET-1' },
          { source: 'buyer_uploaded', vendorCode: '   ' },
        ])
      )
    ).toEqual(['vc-01']);
  });

  it('covers table sorting, column visibility classes, sort indicators, and column reset helpers', () => {
    const {
      BUYER_VENDOR_DIRECTORY_COLUMNS,
      BUYER_RFQ_SUMMARY_COLUMNS,
      BUYER_EVALUATION_SUMMARY_COLUMNS,
      BUYER_ACCOUNTS_TABLE_COLUMNS,
      CM_ALL_RFQS_TABLE_COLUMNS,
      nextTableSortState,
      createColumnSortClickHandler,
      createColumnResetHandler,
      createBooleanSetterHandler,
      getTableColumnClass,
      getTableAriaSort,
      getSortIndicatorSymbol,
      resolveSortableCellValue,
      sortTableRows,
    } = require('@/lib/constants');

    expect(BUYER_VENDOR_DIRECTORY_COLUMNS.length).toBeGreaterThan(10);
    expect(BUYER_RFQ_SUMMARY_COLUMNS.length).toBeGreaterThan(8);
    expect(BUYER_EVALUATION_SUMMARY_COLUMNS.length).toBe(3);
    expect(BUYER_EVALUATION_SUMMARY_COLUMNS.map((c: { key: string }) => c.key)).toEqual([
      'vendorName',
      'status',
      'overallScore',
    ]);
    expect(BUYER_ACCOUNTS_TABLE_COLUMNS.length).toBeGreaterThan(10);
    expect(CM_ALL_RFQS_TABLE_COLUMNS.length).toBeGreaterThan(10);

    // Sort state cycling
    let sortState = { key: null as string | null, dir: 'asc' as 'asc' | 'desc' };
    sortState = nextTableSortState(sortState, 'name');
    expect(sortState).toEqual({ key: 'name', dir: 'asc' });
    sortState = nextTableSortState(sortState, 'name');
    expect(sortState).toEqual({ key: 'name', dir: 'desc' });
    sortState = nextTableSortState(sortState, 'name');
    expect(sortState).toEqual({ key: 'name', dir: 'asc' });
    sortState = nextTableSortState(sortState, 'email');
    expect(sortState).toEqual({ key: 'email', dir: 'asc' });

    const setSort = jest.fn((updater) => {
      sortState = updater(sortState);
    });
    const clickSort = createColumnSortClickHandler('email', setSort);
    clickSort();
    expect(sortState).toEqual({ key: 'email', dir: 'desc' });

    const setColumns = jest.fn();
    createColumnResetHandler(BUYER_RFQ_SUMMARY_COLUMNS, setColumns)();
    expect(setColumns).toHaveBeenCalledWith(BUYER_RFQ_SUMMARY_COLUMNS);

    const setBool = jest.fn();
    createBooleanSetterHandler(setBool, true)();
    expect(setBool).toHaveBeenCalledWith(true);

    // Column display class
    const cols = [
      { key: 'name', label: 'Name', visible: true },
      { key: 'email', label: 'Email', visible: false },
    ];
    expect(getTableColumnClass(null, 'name', 'px-2')).toBe('px-2');
    expect(getTableColumnClass(cols, 'name', 'px-2')).toBe('px-2');
    expect(getTableColumnClass(cols, 'email', 'px-2')).toBe('px-2 hidden');
    expect(getTableColumnClass(cols, 'email')).toBe('hidden');
    expect(getTableColumnClass(cols, 'unknown', 'px-2')).toBe('px-2');

    // Aria sort & indicator symbol
    expect(getTableAriaSort(null, 'name')).toBe('none');
    expect(getTableAriaSort({ key: 'other', dir: 'asc' }, 'name')).toBe('none');
    expect(getTableAriaSort({ key: 'name', dir: 'asc' }, 'name')).toBe('ascending');
    expect(getTableAriaSort({ key: 'name', dir: 'desc' }, 'name')).toBe('descending');
    expect(getSortIndicatorSymbol(null, 'name')).toBe('↕');
    expect(getSortIndicatorSymbol({ key: 'name', dir: 'asc' }, 'name')).toBe('↑');
    expect(getSortIndicatorSymbol({ key: 'name', dir: 'desc' }, 'name')).toBe('↓');

    // Cell value resolution
    expect(resolveSortableCellValue(null, 'name')).toBe('');
    expect(resolveSortableCellValue({ extractedEntities: [1, 2, 3] }, 'items')).toBe(3);
    expect(resolveSortableCellValue({ lineItems: [1, 2] }, 'items')).toBe(2);
    expect(resolveSortableCellValue({ items: 'fallback' }, 'items')).toBe('fallback');
    expect(resolveSortableCellValue({ quotesCount: 4 }, 'quotes')).toBe(4);
    expect(resolveSortableCellValue({ quotesCount: '7' }, 'quotes')).toBe(7);
    expect(resolveSortableCellValue({}, 'quotes')).toBe(0);
    expect(resolveSortableCellValue({ targetDeliveryDate: '2026-12-01' }, 'delivery')).toBe('2026-12-01');
    expect(resolveSortableCellValue({ deadline: '2026-11-30' }, 'delivery')).toBe('2026-11-30');
    expect(resolveSortableCellValue({}, 'delivery')).toBe('');
    expect(resolveSortableCellValue({ minorCategories: ['Valves', 'Pumps'] }, 'minorCategories')).toBe('Valves, Pumps');
    expect(resolveSortableCellValue({ minorCategories: null }, 'minorCategories')).toBe('');
    expect(resolveSortableCellValue({ city: 'Pune' }, 'location')).toBe('Pune');
    expect(resolveSortableCellValue({}, 'location')).toBe('');
    expect(resolveSortableCellValue({ totalSpend: '₹1,25,000' }, 'totalSpend')).toBe(125000);
    expect(resolveSortableCellValue({ totalSpend: 'abc' }, 'totalSpend')).toBe(0);
    expect(resolveSortableCellValue({ score: 88 }, 'score')).toBe(88);
    expect(resolveSortableCellValue({ vendorCode: '42' }, 'vendorCode')).toBe(42);
    expect(resolveSortableCellValue({ name: ' Apex ' }, 'name')).toBe('apex');
    expect(resolveSortableCellValue({ tags: ['a', 'b'] }, 'tags')).toBe(2);
    expect(resolveSortableCellValue({ flag: true }, 'flag')).toBe('');

    // Row sorting
    expect(sortTableRows(null as unknown as unknown[], { key: 'name', dir: 'asc' })).toEqual([]);
    const sampleRows = [
      { name: 'Beta', score: 90 },
      { name: 'Alpha', score: 75 },
    ];
    expect(sortTableRows(sampleRows, { key: null, dir: 'asc' })).toEqual(sampleRows);
    expect(sortTableRows(sampleRows, { key: 'name', dir: 'asc' }).map((r: { name: string }) => r.name)).toEqual(['Alpha', 'Beta']);
    expect(sortTableRows(sampleRows, { key: 'name', dir: 'desc' }).map((r: { name: string }) => r.name)).toEqual(['Beta', 'Alpha']);
    expect(sortTableRows(sampleRows, { key: 'score', dir: 'asc' }).map((r: { score: number }) => r.score)).toEqual([75, 90]);
    expect(sortTableRows(sampleRows, { key: 'score', dir: 'desc' }).map((r: { score: number }) => r.score)).toEqual([90, 75]);
  });

  describe('isRfqOrPoSummaryEntity and associated patterns', () => {
    it('exports all expected regex patterns for RFQ and PO summary filtering', () => {
      expect(RFQ_ENTITY_PATTERN).toBeInstanceOf(RegExp);
      expect(RFQ_SUMMARY_KEYWORD_PATTERN).toBeInstanceOf(RegExp);
      expect(PO_SUMMARY_KEYWORD_PATTERN).toBeInstanceOf(RegExp);
      expect(PO_IDENTIFIER_PATTERN).toBeInstanceOf(RegExp);
      expect(PO_STANDALONE_NAME_PATTERN).toBeInstanceOf(RegExp);
      expect(PO_OR_RFQ_PREFIXED_ID_PATTERN).toBeInstanceOf(RegExp);
    });

    it('identifies RFQs, PO summaries, dumps, and order IDs across all candidate fields', () => {
      expect(isRfqOrPoSummaryEntity(null)).toBe(false);
      expect(isRfqOrPoSummaryEntity(undefined)).toBe(false);
      expect(isRfqOrPoSummaryEntity({})).toBe(false);

      // ID matching
      expect(isRfqOrPoSummaryEntity({ id: 'rfq-001' })).toBe(true);
      expect(isRfqOrPoSummaryEntity({ id: 'po-001' })).toBe(true);
      expect(isRfqOrPoSummaryEntity({ id: 'po_summary_1' })).toBe(true);
      expect(isRfqOrPoSummaryEntity({ id: 'rfq_batch' })).toBe(true);

      // Name / VendorName matching
      expect(isRfqOrPoSummaryEntity({ name: 'RFQ-2024-001' })).toBe(true);
      expect(isRfqOrPoSummaryEntity({ vendorName: 'PO Summary' })).toBe(true);
      expect(isRfqOrPoSummaryEntity({ name: 'PO' })).toBe(true);
      expect(isRfqOrPoSummaryEntity({ name: 'Purchase Order' })).toBe(true);
      expect(isRfqOrPoSummaryEntity({ name: 'Purchase Orders' })).toBe(true);
      expect(isRfqOrPoSummaryEntity({ name: 'Historical PO Dump' })).toBe(true);
      expect(isRfqOrPoSummaryEntity({ name: 'PO Purchase Dump' })).toBe(true);
      expect(isRfqOrPoSummaryEntity({ name: 'PO-9872' })).toBe(true);
      expect(isRfqOrPoSummaryEntity({ name: 'PO #1234' })).toBe(true);
      expect(isRfqOrPoSummaryEntity({ name: 'RFQ Summary' })).toBe(true);

      // Category / MajorCategory matching
      expect(isRfqOrPoSummaryEntity({ category: 'PO Summary' })).toBe(true);
      expect(isRfqOrPoSummaryEntity({ majorCategory: 'RFQ' })).toBe(true);
      expect(isRfqOrPoSummaryEntity({ category: 'Purchase Order Dump' })).toBe(true);
      expect(isRfqOrPoSummaryEntity({ category: 'PO' })).toBe(true);

      // Genuine vendors
      expect(isRfqOrPoSummaryEntity({ id: 'v-1', name: 'Polycab India Limited', category: 'Electrical' })).toBe(false);
      expect(isRfqOrPoSummaryEntity({ id: 'v-2', name: 'Polymer Technologies', category: 'Chemical' })).toBe(false);
      expect(isRfqOrPoSummaryEntity({ id: 'v-3', name: 'Posco Steel', category: 'Metals' })).toBe(false);
      expect(isRfqOrPoSummaryEntity({ id: 'v-4', name: 'Power Grid Corp', category: 'Energy' })).toBe(false);
      expect(isRfqOrPoSummaryEntity({ id: 'v-5', name: 'Veera Solutions Pvt LTD', category: 'Valves' })).toBe(false);
    });

    it('skips RFQ and PO summary records when reconciling upload history batches', () => {
      const existingVendors = [
        {
          id: 'v-clean-1',
          name: 'Clean Supplier Ltd',
          contactPerson: 'Clean Contact',
          phone: '9876543210',
          email: 'clean@supplier.test',
          majorCategory: 'Mechanical',
          minorCategories: [],
          location: 'Mumbai',
          rating: 4,
          source: 'buyer_manual',
        },
      ];

      const batchWithSummaries = [
        {
          id: 'batch-po-dump',
          records: [
            { name: 'PO Summary', email: 'posummary@test.local', category: 'PO Summary' },
            { name: 'Historical PO Dump', email: 'podump@test.local' },
            { name: 'RFQ-2024-001', email: 'rfq@test.local' },
            { name: 'Valid Uploaded Co', email: 'valid@uploaded.test', category: 'Electrical' },
          ],
        },
      ];

      const result = reconcileBuyerVendorsWithUploadHistory(existingVendors, batchWithSummaries);
      expect(result.some((v) => v.name === 'PO Summary')).toBe(false);
      expect(result.some((v) => v.name === 'Historical PO Dump')).toBe(false);
      expect(result.some((v) => v.name === 'RFQ-2024-001')).toBe(false);
      expect(result.some((v) => v.name === 'Valid Uploaded Co')).toBe(true);
    });
  });

  describe('normalizeVendorRating', () => {
    it('normalizes standard 1.0 - 5.0 scale ratings correctly', () => {
      expect(normalizeVendorRating(4.5)).toBe(4.5);
      expect(normalizeVendorRating(4.8)).toBe(4.8);
      expect(normalizeVendorRating(1.0)).toBe(1.0);
      expect(normalizeVendorRating(5.0)).toBe(5.0);
      expect(normalizeVendorRating('4.5')).toBe(4.5);
    });

    it('converts normalized ratio (< 1.0) ratings to 5.0 scale', () => {
      // 0.9 ratio represents 90% -> 4.5 / 5.0
      expect(normalizeVendorRating(0.9)).toBe(4.5);
      expect(normalizeVendorRating('0.9')).toBe(4.5);
      expect(normalizeVendorRating(0.8)).toBe(4.0);
    });

    it('converts 100-point scale scores (> 5.0) to 5.0 scale', () => {
      expect(normalizeVendorRating(90)).toBe(4.5);
      expect(normalizeVendorRating(85)).toBe(4.3);
      expect(normalizeVendorRating('90')).toBe(4.5);
      expect(normalizeVendorRating(100)).toBe(5.0);
    });

    it('falls back to score when rating is absent', () => {
      expect(normalizeVendorRating(null, 90)).toBe(4.5);
      expect(normalizeVendorRating(undefined, 85)).toBe(4.3);
      expect(normalizeVendorRating(null, 4.5)).toBe(4.5);
      expect(normalizeVendorRating(null, '90')).toBe(4.5);
    });

    it('handles 0 and invalid inputs gracefully', () => {
      expect(normalizeVendorRating(0)).toBe(0);
      expect(normalizeVendorRating(null, 0)).toBe(0);
      expect(normalizeVendorRating(null)).toBeNull();
      expect(normalizeVendorRating(undefined)).toBeNull();
      expect(normalizeVendorRating('')).toBeNull();
      expect(normalizeVendorRating('abc')).toBeNull();
      expect(normalizeVendorRating(NaN)).toBeNull();
    });
  });

  describe('formatIndianNumber and formatIndianSlashDate', () => {
    it('formats numbers in Indian locale without symbol and handles non-finite inputs', () => {
      expect(formatIndianNumber(160000)).toBe('1,60,000');
      expect(formatIndianNumber(NaN)).toBe('0');
    });

    it('formats ISO timestamps into DD/MM/YYYY in IST and returns empty string for invalid inputs', () => {
      expect(formatIndianSlashDate('2026-11-30T10:00:00.000Z')).toBe('30/11/2026');
      expect(formatIndianSlashDate(null)).toBe('');
      expect(formatIndianSlashDate('not-a-date')).toBe('');
    });
  });

  describe('parseSearchTokens and fitSearchTokensToMaxLength', () => {
    it('parses delimited, space-separated email, and mixed segments cleanly', () => {
      expect(parseSearchTokens(null)).toEqual([]);
      expect(parseSearchTokens('  ')).toEqual([]);
      expect(parseSearchTokens('a@b.com c@d.com, e@f.com')).toEqual(['a@b.com', 'c@d.com', 'e@f.com']);
      expect(parseSearchTokens('u1@x.com u2@y.com')).toEqual(['u1@x.com', 'u2@y.com']);
      expect(parseSearchTokens('Single Supplier Name')).toEqual(['Single Supplier Name']);
    });

    it('fits whole tokens within maxLength without cutting a token in half', () => {
      expect(fitSearchTokensToMaxLength(['a@x.com', '  ', 'b@y.com', 'c@z.com'], 16)).toEqual(['a@x.com', 'b@y.com']);
      expect(fitSearchTokensToMaxLength(['toolong@example.com'], 10)).toEqual([]);
    });
  });

  describe('normalizeSourcingMode and isDirectVendorAddSupportedRfqMode', () => {
    it('normalizes canonical and version aliases and returns null for empty or unknown values', () => {
      const { normalizeSourcingMode, isDirectVendorAddSupportedRfqMode } = require('@/lib/constants');
      expect(normalizeSourcingMode(null)).toBeNull();
      expect(normalizeSourcingMode('')).toBeNull();
      expect(normalizeSourcingMode('0')).toBe('mode_0');
      expect(normalizeSourcingMode('1')).toBe('mode_1');
      expect(normalizeSourcingMode('2')).toBe('mode_2');
      expect(normalizeSourcingMode('3')).toBe('mode_3');
      expect(normalizeSourcingMode('mode_0')).toBe('mode_0');
      expect(normalizeSourcingMode('version_1')).toBe('mode_1');
      expect(normalizeSourcingMode('V2')).toBe('mode_2');
      expect(normalizeSourcingMode('mode 3')).toBe('mode_3');
      expect(normalizeSourcingMode('unknown_mode')).toBeNull();

      expect(isDirectVendorAddSupportedRfqMode(null)).toBe(false);
      expect(isDirectVendorAddSupportedRfqMode('')).toBe(false);
      expect(isDirectVendorAddSupportedRfqMode('mode_0')).toBe(false);
      expect(isDirectVendorAddSupportedRfqMode('0')).toBe(false);
      expect(isDirectVendorAddSupportedRfqMode(0)).toBe(false);
      expect(isDirectVendorAddSupportedRfqMode('mode_1')).toBe(true);
      expect(isDirectVendorAddSupportedRfqMode('mode_2')).toBe(true);
      expect(isDirectVendorAddSupportedRfqMode('mode_3')).toBe(true);
      expect(isDirectVendorAddSupportedRfqMode(2)).toBe(true);
    });

    it('enforces @procucev.com corporate email domain and resolves follow-up vendor contacts safely', () => {
      const {
        PROCUCEV_CORPORATE_EMAIL_DOMAIN,
        MASKED_CONFIDENTIAL_VENDOR_PREFIX,
        isProcucevCorporateEmail,
        isMode3SourcingMode,
        hasActiveMode3Subscription,
        canViewUnmaskedVendorContacts,
        resolveFollowUpVendorEmail,
        resolveFollowUpVendorPhone,
      } = require('@/lib/constants');

      expect(PROCUCEV_CORPORATE_EMAIL_DOMAIN).toBe('@procucev.com');
      expect(MASKED_CONFIDENTIAL_VENDOR_PREFIX).toBe('Procucev Verified Vendor #');

      expect(isProcucevCorporateEmail('buyer@procucev.com')).toBe(true);
      expect(isProcucevCorporateEmail('  BUYER@PROCUCEV.COM ')).toBe(true);
      expect(isProcucevCorporateEmail('buyer@gmail.com')).toBe(false);
      expect(isProcucevCorporateEmail(null)).toBe(false);
      expect(isProcucevCorporateEmail(undefined)).toBe(false);

      expect(canViewUnmaskedVendorContacts(null, 'vendor')).toBe(false);
      expect(canViewUnmaskedVendorContacts({ role: 'vendor', email: 'v@procucev.com' })).toBe(false);
      expect(canViewUnmaskedVendorContacts(null, 'category_manager')).toBe(true);
      expect(canViewUnmaskedVendorContacts({ role: 'admin' })).toBe(true);
      expect(canViewUnmaskedVendorContacts({ role: 'buyer', email: 'b@procucev.com', emailVerified: true })).toBe(true);
      expect(canViewUnmaskedVendorContacts({ role: 'buyer', email: 'b@procucev.com', emailVerified: false })).toBe(false);
      expect(canViewUnmaskedVendorContacts({ role: 'buyer', email: 'b@procucev.com', verificationStatus: 'PENDING_ONBOARDING' })).toBe(false);
      expect(canViewUnmaskedVendorContacts({ role: 'buyer', email: 'b@procucev.com', verificationStatus: 'PENDING_EMAIL_VERIFICATION' })).toBe(false);
      expect(canViewUnmaskedVendorContacts({ role: 'buyer', email: 'b@procucev.com', verificationStatus: 'UNVERIFIED' })).toBe(false);
      expect(canViewUnmaskedVendorContacts({ role: 'buyer', email: 'b@procucev.com', verificationStatus: 'REJECTED' })).toBe(false);
      expect(canViewUnmaskedVendorContacts({ role: 'buyer', email: 'b@procucev.com', verificationStatus: 'VERIFIED' })).toBe(true);
      expect(canViewUnmaskedVendorContacts({ role: 'buyer', email: 'b@external.com', emailVerified: true })).toBe(false);
      expect(canViewUnmaskedVendorContacts(undefined, undefined)).toBe(false);

      expect(isMode3SourcingMode('mode_3')).toBe(true);
      expect(isMode3SourcingMode('v3')).toBe(true);
      expect(isMode3SourcingMode({ sourcingMode: 'version_3' })).toBe(true);
      expect(isMode3SourcingMode({ sourcingMode: 'mode_2' })).toBe(false);
      expect(isMode3SourcingMode('mode_0')).toBe(false);
      expect(isMode3SourcingMode(null)).toBe(false);

      expect(hasActiveMode3Subscription(null)).toBe(false);
      expect(hasActiveMode3Subscription({ unlimitedRfqAccess: true })).toBe(true);
      expect(hasActiveMode3Subscription({ isUnlimited: true })).toBe(true);
      expect(hasActiveMode3Subscription({ subscriptionPlan: 'version_3', subscriptionStatus: 'active' })).toBe(true);
      expect(hasActiveMode3Subscription({ subscriptionPlan: 'version_3', subscriptionStatus: 'expired' })).toBe(false);
      expect(hasActiveMode3Subscription({ subscriptionPlan: 'version_2', subscriptionStatus: 'active' })).toBe(false);
      expect(hasActiveMode3Subscription({ subscriptionPlan: 'free_trial' })).toBe(false);

      const extBuyer = { role: 'buyer', email: 'b@external.com', emailVerified: true };
      const mode3Sub = { subscriptionPlan: 'version_3', subscriptionStatus: 'active' };
      expect(canViewUnmaskedVendorContacts(extBuyer, 'buyer', { rfq: { sourcingMode: 'mode_3' }, buyerAccount: mode3Sub })).toBe(true);
      expect(canViewUnmaskedVendorContacts(extBuyer, 'buyer', { rfq: { sourcingMode: 'mode_2' }, buyerAccount: mode3Sub })).toBe(false);
      expect(canViewUnmaskedVendorContacts(extBuyer, 'buyer', { rfq: { sourcingMode: 'mode_1' }, buyerAccount: mode3Sub })).toBe(false);
      expect(canViewUnmaskedVendorContacts(extBuyer, 'buyer', { rfq: { sourcingMode: 'mode_0' }, buyerAccount: mode3Sub })).toBe(false);
      expect(canViewUnmaskedVendorContacts(extBuyer, 'buyer', { rfq: { sourcingMode: 'mode_3' }, buyerAccount: { subscriptionPlan: 'free_trial' } })).toBe(false);
      expect(canViewUnmaskedVendorContacts({ role: 'buyer', email: 'u@procucev.com', emailVerified: false }, 'buyer', { rfq: { sourcingMode: 'mode_3' }, buyerAccount: mode3Sub })).toBe(false);

      expect(resolveFollowUpVendorEmail(null)).toBeNull();
      expect(resolveFollowUpVendorEmail({ vendorEmail: '  primary@v.com ' })).toBe('primary@v.com');
      expect(resolveFollowUpVendorEmail({ email: ' direct@v.com ' })).toBe('direct@v.com');
      expect(resolveFollowUpVendorEmail({ email: 'Not recorded', corporateEmail: ' corp@v.com ' })).toBe('corp@v.com');
      expect(resolveFollowUpVendorEmail({ contactEmail: ' contact@v.com ' })).toBe('contact@v.com');
      expect(resolveFollowUpVendorEmail({ email: { address: ' obj@v.com ', status: 'sent' } })).toBe('obj@v.com');
      expect(resolveFollowUpVendorEmail({ email: { email: ' alt-obj@v.com ' } })).toBe('alt-obj@v.com');
      expect(resolveFollowUpVendorEmail({ email: { address: '   ' }, email24h: { address: ' 24h@v.com ' } })).toBe('24h@v.com');
      expect(resolveFollowUpVendorEmail({ email: null, email24h: { email: ' 24h-alt@v.com ' } })).toBe('24h-alt@v.com');
      expect(resolveFollowUpVendorEmail({ email: { status: 'sent' }, email24h: { address: 'Not recorded' } })).toBeNull();
      expect(resolveFollowUpVendorEmail({ email: 123 as any, email24h: 'not-object' })).toBeNull();

      expect(resolveFollowUpVendorPhone(null)).toBeNull();
      expect(resolveFollowUpVendorPhone({ phone: ' +91 98200 11223 ' })).toBe('+91 98200 11223');
      expect(resolveFollowUpVendorPhone({ vendorPhone: ' +91 98111 22334 ' })).toBe('+91 98111 22334');
      expect(resolveFollowUpVendorPhone({ mobile: ' 9800011111 ' })).toBe('9800011111');
      expect(resolveFollowUpVendorPhone({ mobileNumber: ' 9800022222 ' })).toBe('9800022222');
      expect(resolveFollowUpVendorPhone({ phone: 'Not recorded', vendorPhone: '   ' })).toBeNull();
    });
  });

  describe('5-currency registry and helpers', () => {
    it('supports INR default plus USD, EUR, GBP, and AED with symbols and locale formatting', () => {
      expect(DEFAULT_CURRENCY).toBe('INR');
      expect(SUPPORTED_CURRENCY_CODES).toEqual(['INR', 'USD', 'EUR', 'GBP', 'AED']);
      expect(SUPPORTED_CURRENCIES).toHaveLength(5);

      expect(getCurrencySymbol('INR')).toBe('₹');
      expect(getCurrencySymbol('USD')).toBe('$');
      expect(getCurrencySymbol('EUR')).toBe('€');
      expect(getCurrencySymbol('GBP')).toBe('£');
      expect(getCurrencySymbol('AED')).toBe('AED');
      expect(getCurrencyConfig('USD').locale).toBe('en-US');

      expect(normalizeCurrencyCode(undefined)).toBe('INR');
      expect(normalizeCurrencyCode(null)).toBe('INR');
      expect(normalizeCurrencyCode('')).toBe('INR');
      expect(normalizeCurrencyCode('UNKNOWN')).toBe('INR');
      expect(normalizeCurrencyCode('eur')).toBe('EUR');
      expect(normalizeCurrencyCode('$')).toBe('USD');
      expect(normalizeCurrencyCode('£')).toBe('GBP');
      expect(normalizeCurrencyCode(' aed ')).toBe('AED');

      expect(formatCurrencyValue('NA', 'USD')).toBe('NA');
      expect(formatCurrencyValue('—', 'EUR')).toBe('—');
      expect(formatCurrencyValue('', 'INR')).toBe('—');
      expect(formatCurrencyValue('not-num', 'GBP')).toBe('not-num');
      expect(formatCurrencyValue(null, 'USD')).toBe('—');
      expect(formatCurrencyValue('1,500', 'USD')).toBe('$1,500');
      expect(formatCurrencyValue(-250, 'GBP')).toBe('-£250');
      expect(formatCurrencyValue(3000, 'AED')).toBe('AED 3,000');
      expect(formatCurrencyNumber(1234.5, 'USD', { minimumFractionDigits: 2 })).toBe('1,234.50');
      expect(formatCurrencyNumber(Number.NaN, 'USD')).toBe('0');
      expect(formatCurrency(Number.NaN, 'USD')).toBe('$0');

      expect(CUSTOM_CURRENCY_OPTION).toBe('OTHERS');
      expect(isPresetCurrencyCode('INR')).toBe(true);
      expect(isPresetCurrencyCode('usd')).toBe(true);
      expect(isPresetCurrencyCode(null)).toBe(false);
      expect(isPresetCurrencyCode('JPY')).toBe(false);
      expect(normalizeCurrencyName('  Japanese   Yen  ')).toBe('Japanese Yen');
      expect(normalizeCurrencyName(null)).toBe('');
      expect(normalizeCurrencyCode('jpy')).toBe('JPY');
      expect(normalizeCurrencyCode('OTHERS')).toBe('INR');
      expect(getCurrencyConfig('JPY', 'Japanese Yen')).toMatchObject({
        code: 'JPY',
        name: 'Japanese Yen',
        label: 'Japanese Yen (JPY)',
        isCustom: true,
      });
      expect(getCurrencyConfig('JPY')).toMatchObject({ code: 'JPY', label: 'JPY', isCustom: true });
      expect(getCurrencyHeaderTag('INR')).toBe('INR, ₹');
      expect(getCurrencyHeaderTag('USD')).toBe('USD, $');
      expect(getCurrencyHeaderTag('EUR')).toBe('EUR, €');
      expect(getCurrencyHeaderTag('GBP')).toBe('GBP, £');
      expect(getCurrencyHeaderTag('AED')).toBe('AED');
      expect(getCurrencyHeaderTag('JPY', 'Japanese Yen')).toBe('Japanese Yen, JPY');
      expect(getCurrencyHeaderTag('JPY', 'JPY')).toBe('JPY');
      expect(getCurrencyHeaderTag('JPY')).toBe('JPY');
      expect(formatCurrencyValue(10000, 'JPY')).toBe('JPY 10,000');

      const {
        isValidCustomCurrencyCode,
        resolveAttachmentMimeType,
        getAvailableVendorDivisions,
        findMajorCategoryForMinor,
        parseVendorPhoneInput,
        resolveVendorSubmittedCategories,
        canPlaceManualCalls,
        isRfqClosedForCalls,
      } = require('@/lib/constants');

      expect(isValidCustomCurrencyCode(null)).toBe(false);
      expect(isValidCustomCurrencyCode('JPY')).toBe(true);
      expect(isValidCustomCurrencyCode('UNKNOWN')).toBe(false);

      expect(resolveAttachmentMimeType('spec.pdf', 'application/octet-stream')).toBe('application/pdf');
      expect(resolveAttachmentMimeType('spec.unknown', '')).toBe('application/octet-stream');
      expect(resolveAttachmentMimeType('data.csv', 'text/csv; charset=utf-8')).toBe('text/csv');
      expect(resolveAttachmentMimeType(null, null)).toBe('application/octet-stream');

      const tax = [{ majorCategory: 'IT', minorCategories: ['Laptops', 'Monitors'] }, { majorCategory: 'NA', minorCategories: [] }];
      expect(getAvailableVendorDivisions(tax)).toEqual(['IT']);
      expect(getAvailableVendorDivisions(null)).toEqual([]);
      expect(findMajorCategoryForMinor('laptops', tax)).toBe('IT');
      expect(findMajorCategoryForMinor('', tax)).toBe('');
      expect(findMajorCategoryForMinor('unknown', tax)).toBe('');
      expect(parseVendorPhoneInput('+91 9876543210').isInvalid).toBe(false);
      expect(parseVendorPhoneInput('abc12345').isInvalid).toBe(true);
      expect(resolveVendorSubmittedCategories({ minorInput: 'NA', minorCategories: [], majorCategory: 'IT', majorCategories: [] }).ok).toBe(false);
      expect(resolveVendorSubmittedCategories({ minorInput: 'Valves', minorCategories: [], majorCategory: 'NA', majorCategories: [] }).ok).toBe(false);
      expect(resolveVendorSubmittedCategories({ minorInput: 'Valves', minorCategories: [], majorCategory: '', majorCategories: ['Mechanical'] }).ok).toBe(true);
      expect(canPlaceManualCalls('buyer')).toBe(true);
      expect(canPlaceManualCalls(null)).toBe(false);
      expect(isRfqClosedForCalls(null)).toBe(false);
      expect(isRfqClosedForCalls({ isDeleted: true })).toBe(true);
      expect(isRfqClosedForCalls({ status: 'Closed' })).toBe(true);
      expect(isRfqClosedForCalls({ status: 'Quotes Pending' })).toBe(false);

      const { isBuyerUploadedVendor, getBuyerTrialDisplayInfo } = require('@/lib/constants');
      expect(isBuyerUploadedVendor({ id: 'v-master-123' })).toBe(true);
      expect(isBuyerUploadedVendor({ isOwnVendor: true })).toBe(true);
      expect(isBuyerUploadedVendor({ source: 'vendor_master_ingestion' })).toBe(true);
      expect(isBuyerUploadedVendor({ id: 'v-master-123', isProcucevNetwork: true })).toBe(false);

      const baseNow = Date.parse('2026-12-28T12:00:00.000+05:30');
      expect(getBuyerTrialDisplayInfo(null, baseNow)).toBeNull();
      expect(
        getBuyerTrialDisplayInfo(
          {
            subscriptionPlan: 'free_trial',
            trialActive: true,
            trialMode: 'mode_2',
            trialStartDate: '2026-12-28T10:00:00.000+05:30',
            trialEndDate: '2026-12-29T10:49:00.000+05:30',
          },
          baseNow
        )
      ).toMatchObject({
        modes: ['mode_2'],
        modesLabel: 'Mode 2',
        daysRemaining: 1,
        daysLabel: '1 day left',
        label: 'Trial Period: Mode 2 · 1 day left',
      });
      expect(
        getBuyerTrialDisplayInfo(
          {
            subscriptionPlan: 'free_trial',
            trialActive: true,
            trialModes: ['mode_3', 'mode_1', 'mode_2'],
            trialEndDate: new Date(baseNow + 7 * 86_400_000).toISOString(),
          },
          baseNow
        )?.label
      ).toBe('Trial Period: Mode 1, 2, 3 · 7 days left');
      expect(
        getBuyerTrialDisplayInfo(
          {
            subscriptionPlan: 'version_1',
            subscriptionStatus: 'active',
            trialActive: true,
            trialModes: ['mode_1', 'mode_2'],
            trialEndDate: new Date(baseNow + 3 * 86_400_000).toISOString(),
          },
          baseNow
        )?.label
      ).toBe('Trial Period: Mode 2 · 3 days left');
      expect(
        getBuyerTrialDisplayInfo(
          {
            subscriptionPlan: 'version_2',
            subscriptionStatus: 'active',
            trialActive: true,
            trialMode: 'mode_2',
            trialEndDate: new Date(baseNow + 3 * 86_400_000).toISOString(),
          },
          baseNow
        )
      ).toBeNull();
      expect(
        getBuyerTrialDisplayInfo(
          {
            subscriptionPlan: 'free_trial',
            trialActive: true,
            trialMode: 'mode_0',
            trialEndDate: new Date(baseNow + 3 * 86_400_000).toISOString(),
          },
          baseNow
        )
      ).toBeNull();
      expect(
        getBuyerTrialDisplayInfo(
          {
            subscriptionPlan: 'free_trial',
            trialActive: true,
            trialMode: 'mode_2',
            trialEndDate: '2026-12-28',
          },
          Date.parse('2026-12-28T23:30:00.000+05:30')
        )
      ).toMatchObject({
        daysRemaining: 1,
        label: 'Trial Period: Mode 2 · 1 day left',
      });
      const shortTooltip = getBuyerTrialDisplayInfo(
        {
          subscriptionPlan: 'free_trial',
          trialActive: 1,
          trialMode: 'mode_2',
          trialEndDate: new Date(baseNow + 5 * 3_600_000).toISOString(),
        },
        baseNow
      )?.tooltip;
      expect(shortTooltip).toContain('5 hours left');
      expect(shortTooltip).toContain('IST');
    });
  });
});
