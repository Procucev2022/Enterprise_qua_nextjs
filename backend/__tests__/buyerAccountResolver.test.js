// ==============================================================================
// ACTIVE BUYER ACCOUNT RESOLUTION
// ==============================================================================
// This replaced SEED_BUYER_ACCOUNTS, where `activeBuyerAccount` was simply
// `buyerAccounts[0]` — so whoever signed in, the dashboard attributed their work
// to Tata Motors and showed $4,280,000 of spend that did not exist.
//
// The behaviour these tests protect is that every failure mode reports itself.
// Falling back to a fabricated account is precisely the bug being fixed, so a
// resolver that cannot answer must say so rather than inventing an organisation.
// ==============================================================================

const buyerAccountResolver = require('../src/services/buyerAccountResolver');
const buyerProfileQueries = require('../src/db/buyerProfileQueries');
const dbPool = require('../src/db/pool');
const storeService = require('../src/services/storeService');
const { BUYER_ACCOUNT_RESOLUTION } = require('../src/config/constants');

const { MESSAGES } = BUYER_ACCOUNT_RESOLUTION;

const SESSION = { sub: 'usr-buyer-001', email: 'buyer@procucev.com', orgId: 'org-buyer-01' };

function profile(overrides = {}) {
  return {
    organizationId: 'org-real-01',
    userId: 'usr-buyer-001',
    companyName: 'Real Buyer Pvt Ltd',
    contactEmail: 'buyer@procucev.com',
    contactName: 'A Buyer',
    contactPhone: '+919876543210',
    gstNumber: '27AAACT2727Q1ZW',
    panNumber: 'AAACT2727Q',
    city: 'Navi Mumbai',
    state: 'Maharashtra',
    categories: [],
    ...overrides,
  };
}

describe('mapProfileToBuyerAccount', () => {
  test('maps the organisation onto the account shape the dashboard reads', async () => {
    const account = await buyerAccountResolver.mapProfileToBuyerAccount(profile());

    expect(account.id).toBe('org-real-01');
    expect(account.organizationId).toBe('org-real-01');
    expect(account.userId).toBe('usr-buyer-001');
    expect(account.organizationName).toBe('Real Buyer Pvt Ltd');
    expect(account.corporateEmail).toBe('buyer@procucev.com');
    expect(account.gstin).toBe('27AAACT2727Q1ZW');
    expect(account.accountSource).toBe(BUYER_ACCOUNT_RESOLUTION.SOURCE_IDENTITY_DB);
    expect(account.status).toBe(BUYER_ACCOUNT_RESOLUTION.STATUS_ACTIVE);
  });

  // The seed carried '$4,280,000' as a hardcoded string. These are counted from
  // real rows or left at zero, never invented.
  test('reports spend and RFQ counts as zero rather than inventing them', async () => {
    const account = await buyerAccountResolver.mapProfileToBuyerAccount(profile());
    expect(account.totalSpend).toBe(0);
    expect(account.totalRFQsCreated).toBe(0);
  });

  test('accepts counted totals from the caller', async () => {
    const account = await buyerAccountResolver.mapProfileToBuyerAccount(profile(), {
      totalRFQsCreated: 4,
      totalSpend: 125000,
    });
    expect(account.totalRFQsCreated).toBe(4);
    expect(account.totalSpend).toBe(125000);
  });

  test('joins the plant location from city and state', async () => {
    expect((await buyerAccountResolver.mapProfileToBuyerAccount(profile())).primaryPlantLocation).toBe(
      'Navi Mumbai, Maharashtra'
    );
  });

  test.each([
    [{ city: '', state: 'Maharashtra' }, 'Maharashtra'],
    [{ city: 'Pune', state: '' }, 'Pune'],
    [{ city: '', state: '' }, ''],
  ])('tolerates a partial address %j', async (address, expected) => {
    expect((await buyerAccountResolver.mapProfileToBuyerAccount(profile(address))).primaryPlantLocation).toBe(
      expected
    );
  });

  // `profile.categories` is a flat list of { major, minor } pairs — one per
  // selected minor category — which is the shape org_division_category stores and
  // the shape loadCategories returns. This used to be asserted against the
  // taxonomy endpoint's grouped { majorCategory, minorCategories } shape, which
  // the resolver also read; both arrays therefore came out empty on every real
  // account and a buyer appeared to have no procurement scope at all.
  test('de-duplicates majors and minors from the flat pair list', async () => {
    const account = await buyerAccountResolver.mapProfileToBuyerAccount(
      profile({
        categories: [
          { major: 'Mechanical', minor: 'Pumps' },
          { major: 'Mechanical', minor: 'Valves' },
          { major: 'Mechanical', minor: 'Bearings' },
          // A repeated pair is collapsed rather than counted twice.
          { major: 'Mechanical', minor: 'Pumps' },
          { major: 'Electrical', minor: 'Panels' },
        ],
      })
    );

    expect(account.supportedMajorCategories).toEqual(['Mechanical', 'Electrical']);
    expect(account.supportedMinorCategories).toEqual(['Pumps', 'Valves', 'Bearings', 'Panels']);
  });

  test.each([[undefined], [null], [[]]])('tolerates categories of %p', async (categories) => {
    const account = await buyerAccountResolver.mapProfileToBuyerAccount(profile({ categories }));
    expect(account.supportedMajorCategories).toEqual([]);
    expect(account.supportedMinorCategories).toEqual([]);
  });

  test('skips a pair missing either half rather than emitting a blank entry', async () => {
    const account = await buyerAccountResolver.mapProfileToBuyerAccount(
      profile({ categories: [{ major: 'Mechanical' }, { minor: 'Pumps' }, {}] })
    );
    expect(account.supportedMajorCategories).toEqual(['Mechanical']);
    expect(account.supportedMinorCategories).toEqual(['Pumps']);
  });

  test('resolves sourcingMode from subscriptionPlan, unlimited access, and legacy sourcingMode', async () => {
    const defaultAccount = await buyerAccountResolver.mapProfileToBuyerAccount(profile());
    expect(defaultAccount.sourcingMode).toBe('mode_0');

    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValueOnce({
      subscriptionPlan: 'version_2',
      remainingFreeRFQs: 0,
    });
    const v2Account = await buyerAccountResolver.mapProfileToBuyerAccount(profile());
    expect(v2Account.sourcingMode).toBe('mode_2');

    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValueOnce({
      unlimitedRfqAccess: true,
      sourcingMode: 'mode_1',
    });
    const unlimitedAccount = await buyerAccountResolver.mapProfileToBuyerAccount(profile());
    expect(unlimitedAccount.sourcingMode).toBe('mode_1');
    expect(unlimitedAccount.subscriptionPlan).toBe('unlimited');
  });
});

describe('resolveActiveBuyerAccount', () => {
  const originalPool = dbPool.pool;

  afterEach(() => {
    dbPool.pool = originalPool;
    jest.restoreAllMocks();
  });

  test('returns the caller\'s own organisation', async () => {
    dbPool.pool = { stub: true, query: jest.fn().mockResolvedValue({ rows: [] }) };
    jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockResolvedValue({ profile: profile() });

    const resolved = await buyerAccountResolver.resolveActiveBuyerAccount(SESSION);

    expect(resolved.ok).toBe(true);
    expect(resolved.account.organizationName).toBe('Real Buyer Pvt Ltd');
  });

  // Looked up by the session's own user id, so one session cannot resolve
  // another organisation's account.
  test('looks the account up by the session user id', async () => {
    dbPool.pool = { stub: true, query: jest.fn().mockResolvedValue({ rows: [] }) };
    const spy = jest
      .spyOn(buyerProfileQueries, 'findProfileByUserId')
      .mockResolvedValue({ profile: profile() });

    await buyerAccountResolver.resolveActiveBuyerAccount(SESSION);

    expect(spy).toHaveBeenCalledWith('usr-buyer-001');
  });

  test.each([[undefined], [null], [{}], [{ email: 'a@b.com' }]])(
    'reports 401 for a session of %p',
    async (session) => {
      const resolved = await buyerAccountResolver.resolveActiveBuyerAccount(session);
      expect(resolved.ok).toBe(false);
      expect(resolved.status).toBe(401);
      expect(resolved.error).toBe(MESSAGES.NO_SESSION);
    }
  );

  // Fails closed. Returning a fabricated account here is exactly what made the
  // dashboard show another company's data.
  test('reports 503 when the identity database is not configured', async () => {
    dbPool.pool = null;
    const resolved = await buyerAccountResolver.resolveActiveBuyerAccount(SESSION);

    expect(resolved.ok).toBe(false);
    expect(resolved.status).toBe(503);
    expect(resolved.error).toBe(MESSAGES.IDENTITY_UNAVAILABLE);
    expect(resolved.account).toBeUndefined();
  });

  test('reports 503 when the lookup throws', async () => {
    dbPool.pool = { stub: true, query: jest.fn().mockResolvedValue({ rows: [] }) };
    jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockRejectedValue(new Error('timeout'));

    const resolved = await buyerAccountResolver.resolveActiveBuyerAccount(SESSION);

    expect(resolved.status).toBe(503);
    expect(resolved.error).toBe(MESSAGES.LOOKUP_FAILED);
  });

  test('reports 404 when no account matches the session', async () => {
    dbPool.pool = { stub: true, query: jest.fn().mockResolvedValue({ rows: [] }) };
    jest
      .spyOn(buyerProfileQueries, 'findProfileByUserId')
      .mockResolvedValue({ reason: 'USER_NOT_FOUND' });

    const resolved = await buyerAccountResolver.resolveActiveBuyerAccount(SESSION);

    expect(resolved.status).toBe(404);
    expect(resolved.error).toBe(MESSAGES.USER_NOT_FOUND);
  });

  // A real state in the shared schema: a user row can exist with no organisation.
  test('reports 409 when the account has no linked organisation', async () => {
    dbPool.pool = { stub: true, query: jest.fn().mockResolvedValue({ rows: [] }) };
    jest
      .spyOn(buyerProfileQueries, 'findProfileByUserId')
      .mockResolvedValue({ reason: 'ORG_NOT_LINKED' });

    const resolved = await buyerAccountResolver.resolveActiveBuyerAccount(SESSION);

    expect(resolved.status).toBe(409);
    expect(resolved.error).toBe(MESSAGES.ORG_NOT_LINKED);
  });

  test.each([[null], [{}], [{ profile: null }]])(
    'treats a lookup result of %p as not found',
    async (result) => {
      dbPool.pool = { stub: true, query: jest.fn().mockResolvedValue({ rows: [] }) };
      jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockResolvedValue(result);

      const resolved = await buyerAccountResolver.resolveActiveBuyerAccount(SESSION);
      expect(resolved.ok).toBe(false);
      expect(resolved.status).toBe(404);
    }
  );

  test('hydrates legacy gstNumber/gst, address, and zipCode fallbacks onto resolved account', async () => {
    dbPool.pool = { stub: true, query: jest.fn().mockResolvedValue({ rows: [{ total_rfqs: 0, total_spend: 0 }] }) };
    jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockResolvedValue({
      found: true,
      profile: profile({ gstNumber: '', panNumber: '', street: '', pincode: '' }),
    });
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValueOnce({
      gstNumber: '29ABCDE1234F1Z5',
      panNumber: 'ABCDE1234F',
      address: '2nd Stage, Indiranagar',
      zipCode: '560038',
      unlimitedRfqAccess: true,
    });

    const resolved = await buyerAccountResolver.resolveActiveBuyerAccount(SESSION);
    expect(resolved.ok).toBe(true);
    expect(resolved.account.gstin).toBe('29ABCDE1234F1Z5');
    expect(resolved.account.street).toBe('2nd Stage, Indiranagar');
    expect(resolved.account.pincode).toBe('560038');
    expect(resolved.account.unlimitedRfqAccess).toBe(true);

    jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockResolvedValue({
      found: true,
      profile: profile({ gstNumber: '' }),
    });
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValueOnce({
      gst: '27AAAAA0000A1Z5',
    });
    const resolvedGst = await buyerAccountResolver.resolveActiveBuyerAccount(SESSION);
    expect(resolvedGst.account.gstin).toBe('27AAAAA0000A1Z5');
  });

  test('hydrates address from legacy primaryPlantLocation and derives genuine PAN from GSTIN', async () => {
    dbPool.pool = { stub: true, query: jest.fn().mockResolvedValue({ rows: [{ total_rfqs: 0, total_spend: 0 }] }) };
    jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockResolvedValue({
      found: true,
      profile: profile({
        gstNumber: '',
        panNumber: '',
        street: '',
        city: '',
        state: '',
        pincode: '',
      }),
    });
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValueOnce({
      gstin: '27AAACK3921P1Z9',
      primaryPlantLocation: 'Bengaluru, Karnataka (560037)',
      brandName: 'Veera Brands',
    });

    const resolved = await buyerAccountResolver.resolveActiveBuyerAccount(SESSION);
    expect(resolved.ok).toBe(true);
    expect(resolved.account.gstin).toBe('27AAACK3921P1Z9');
    expect(resolved.account.panNumber).toBe('AAACK3921P');
    expect(resolved.account.city).toBe('Bengaluru');
    expect(resolved.account.state).toBe('Karnataka');
    expect(resolved.account.pincode).toBe('560037');
    expect(resolved.account.street).toBe('Bengaluru, Karnataka');
    expect(resolved.account.brandName).toBe('Veera Brands');
  });

  test('does not upgrade free_trial to paid plan from legacy mode_2 fields and forwards trial metadata', async () => {
    dbPool.pool = { stub: true, query: jest.fn().mockResolvedValue({ rows: [{ total_rfqs: 0, total_spend: 0 }] }) };
    jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockResolvedValue({
      found: true,
      profile: profile(),
    });
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValueOnce({
      subscriptionPlan: 'free_trial',
      sourcingMode: 'mode_2',
      subscriptionMode: 'mode_2',
      mode: 'Mode 2',
      remainingFreeRFQs: 5,
    });

    const resolvedFree = await buyerAccountResolver.resolveActiveBuyerAccount(SESSION);
    expect(resolvedFree.ok).toBe(true);
    expect(resolvedFree.account.subscriptionPlan).toBe('free_trial');
    expect(resolvedFree.account.sourcingMode).toBe('mode_0');
    expect(resolvedFree.account.subscriptionMode).toBe('mode_0');
    expect(resolvedFree.account.mode).toBe('Mode 0');
    expect(resolvedFree.account.remainingFreeRFQs).toBe(5);

    const futureEnd = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const pastStart = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockResolvedValue({
      found: true,
      profile: profile(),
    });
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValueOnce({
      subscriptionPlan: 'free_trial',
      subscriptionStatus: 'active',
      subscriptionExpiry: futureEnd,
      expiresAt: futureEnd,
      sourcingMode: 'mode_0',
      trialActive: true,
      trialStartDate: pastStart,
      trialEndDate: futureEnd,
      trialMode: 'mode_2',
      trialModes: ['mode_2'],
      trialTier: 'mode_2',
      remainingFreeRFQs: 5,
    });

    const resolvedTrial = await buyerAccountResolver.resolveActiveBuyerAccount(SESSION);
    expect(resolvedTrial.ok).toBe(true);
    expect(resolvedTrial.account.subscriptionPlan).toBe('free_trial');
    expect(resolvedTrial.account.sourcingMode).toBe('mode_2');
    expect(resolvedTrial.account.trialActive).toBe(true);
    expect(resolvedTrial.account.trialMode).toBe('mode_2');
    expect(resolvedTrial.account.trialEndDate).toBe(futureEnd);
    expect(resolvedTrial.account.subscriptionStatus).toBe('active');
    expect(resolvedTrial.account.trialModes).toEqual(['mode_2']);
  });

  test('preserves remainingFreeRFQs=0, keeps missing/empty subscriptionPlan on free_trial mode_0, and handles expired vs upgraded paid plans', async () => {
    dbPool.pool = { stub: true, query: jest.fn().mockResolvedValue({ rows: [{ total_rfqs: 0, total_spend: 0 }] }) };
    jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockResolvedValue({
      found: true,
      profile: profile(),
    });
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValueOnce({
      subscriptionPlan: '',
      sourcingMode: 'mode_2',
      subscriptionMode: 'mode_2',
      remainingFreeRFQs: 0,
    });

    const resolvedZero = await buyerAccountResolver.resolveActiveBuyerAccount(SESSION);
    expect(resolvedZero.ok).toBe(true);
    expect(resolvedZero.account.subscriptionPlan).toBe('free_trial');
    expect(resolvedZero.account.sourcingMode).toBe('mode_0');
    expect(resolvedZero.account.remainingFreeRFQs).toBe(0);

    // Expired paid plan with stale mode_2 must resolve to mode_0
    jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockResolvedValue({
      found: true,
      profile: profile(),
    });
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValueOnce({
      subscriptionPlan: 'version_2',
      subscriptionStatus: 'expired',
      subscriptionExpiry: '2020-01-01T00:00:00.000Z',
      sourcingMode: 'mode_2',
      subscriptionMode: 'mode_2',
      remainingFreeRFQs: 2,
    });
    const resolvedExpired = await buyerAccountResolver.resolveActiveBuyerAccount(SESSION);
    expect(resolvedExpired.account.sourcingMode).toBe('mode_0');
    expect(resolvedExpired.account.remainingFreeRFQs).toBe(2);

    // Active paid version_1 upgraded via offline payment to mode_3 keeps mode_3
    const futureExpiry = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockResolvedValue({
      found: true,
      profile: profile({ mode: 'Mode 3', subscriptionMode: 'mode_3' }),
    });
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValueOnce({
      subscriptionPlan: 'version_1',
      subscriptionStatus: 'active',
      subscriptionExpiry: futureExpiry,
      sourcingMode: 'mode_3',
      subscriptionMode: 'mode_3',
      remainingFreeRFQs: 0,
    });
    const resolvedUpgraded = await buyerAccountResolver.resolveActiveBuyerAccount(SESSION);
    expect(resolvedUpgraded.account.sourcingMode).toBe('mode_3');
    expect(resolvedUpgraded.account.subscriptionMode).toBe('mode_3');
    expect(resolvedUpgraded.account.mode).toBe('Mode 3');
  });

  test('keeps exact production D1 free_trial row shapes (hpigks@outlook.com with mode_2 and sample with mode_1) on free_trial mode_0', async () => {
    dbPool.pool = { stub: true, query: jest.fn().mockResolvedValue({ rows: [{ total_rfqs: 0, total_spend: 0 }] }) };
    for (const sample of [
      { id: '7489e900-1ff3-4064-91cf-d08618a89846', sourcingMode: 'mode_2', remainingFreeRFQs: 5 },
      { id: '06a13d14-0950-4609-aca7-607c075d2c55', sourcingMode: 'mode_1', remainingFreeRFQs: 4 },
    ]) {
      jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockResolvedValueOnce({
        found: true,
        profile: profile({ mode: null, subscriptionMode: null }),
      });
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValueOnce({
        id: sample.id,
        subscriptionPlan: 'free_trial',
        sourcingMode: sample.sourcingMode,
        subscriptionMode: null,
        mode: null,
        subscriptionStatus: null,
        subscriptionExpiry: null,
        billingCycle: null,
        trialActive: null,
        remainingFreeRFQs: sample.remainingFreeRFQs,
      });

      const res = await buyerAccountResolver.resolveActiveBuyerAccount(SESSION);
      expect(res.ok).toBe(true);
      expect(res.account.subscriptionPlan).toBe('free_trial');
      expect(res.account.sourcingMode).toBe('mode_0');
      expect(res.account.subscriptionMode).toBe('mode_0');
      expect(res.account.mode).toBe('Mode 0');
      expect(res.account.remainingFreeRFQs).toBe(sample.remainingFreeRFQs);
    }
  });
});
