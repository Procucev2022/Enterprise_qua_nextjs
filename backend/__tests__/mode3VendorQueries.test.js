const { createD1SqliteDatabase } = require('./fixtures/d1SqliteDatabase');
const pool = require('../src/db/pool');
const mode3VendorQueries = require('../src/db/mode3VendorQueries');
const storeService = require('../src/services/storeService');
const { PAID_VENDOR_SQL_D1 } = require('../src/db/vendorKpiSql');

describe('mode3VendorQueries: flat 4-tier Top-50 ranking and D1 query plans', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('normalizeEvaluationScore preserves 0% and rejects null/blank/boolean/negative', () => {
    expect(mode3VendorQueries.normalizeEvaluationScore(0)).toBe(0);
    expect(mode3VendorQueries.normalizeEvaluationScore('0')).toBe(0);
    expect(mode3VendorQueries.normalizeEvaluationScore(87.6)).toBe(88);
    expect(mode3VendorQueries.normalizeEvaluationScore(null)).toBeNull();
    expect(mode3VendorQueries.normalizeEvaluationScore(undefined)).toBeNull();
    expect(mode3VendorQueries.normalizeEvaluationScore('')).toBeNull();
    expect(mode3VendorQueries.normalizeEvaluationScore('   ')).toBeNull();
    expect(mode3VendorQueries.normalizeEvaluationScore(true)).toBeNull();
    expect(mode3VendorQueries.normalizeEvaluationScore(-5)).toBeNull();
    expect(mode3VendorQueries.normalizeEvaluationScore('abc')).toBeNull();
  });

  test('isVendorSubscribedForMode3 matches paid plans and excludes free tiers', () => {
    expect(mode3VendorQueries.isVendorSubscribedForMode3({ subscriptionPlan: 'connect' })).toBe(true);
    expect(mode3VendorQueries.isVendorSubscribedForMode3({ subscriptionPlan: 'select' })).toBe(true);
    expect(mode3VendorQueries.isVendorSubscribedForMode3({ isSubscribed: true })).toBe(true);
    expect(mode3VendorQueries.isVendorSubscribedForMode3({ raw: { plan: 'unlimited' } })).toBe(true);
    expect(mode3VendorQueries.isVendorSubscribedForMode3({ subscriptionPlan: 'free_trial' })).toBe(false);
    expect(mode3VendorQueries.isVendorSubscribedForMode3({ subscriptionPlan: 'premium' })).toBe(false);
    expect(mode3VendorQueries.isVendorSubscribedForMode3({ subscriptionPlan: 'none' })).toBe(false);
    expect(mode3VendorQueries.isVendorSubscribedForMode3(null)).toBe(false);
  });

  test('computeLocationTier ranks 6-pin > 3-pin > 2-pin > 1-pin > city > state > nationwide', () => {
    const dest = { pincode: '500032', city: 'Hyderabad', state: 'Telangana', location: 'Hyderabad, Telangana' };
    expect(mode3VendorQueries.computeLocationTier({ pincode: '500032' }, dest).tier).toBe(6);
    expect(mode3VendorQueries.computeLocationTier({ pincode: '500081' }, dest).tier).toBe(5);
    expect(mode3VendorQueries.computeLocationTier({ pincode: '501234' }, dest).tier).toBe(4);
    expect(mode3VendorQueries.computeLocationTier({ pincode: '560001' }, dest).tier).toBe(3);
    expect(mode3VendorQueries.computeLocationTier({ city: 'Hyderabad' }, dest).tier).toBe(2);
    expect(mode3VendorQueries.computeLocationTier({ state: 'Telangana' }, dest).tier).toBe(1);
    expect(mode3VendorQueries.computeLocationTier({ city: 'Mumbai', state: 'Maharashtra', pincode: '400001' }, dest).tier).toBe(0);
  });

  test('annotateAndRankMode3Vendors enforces strict 4-tier ordering including 0% evaluation score', () => {
    const evalMap = new Map([['v-eval-table', 0]]);
    const vendors = [
      { id: 'v-inactive', name: 'Inactive', status: 'INACTIVE', subscriptionPlan: 'select', evaluationScore: 99 },
      { id: 'v-nation', name: 'Nationwide Pending', status: 'PENDING EVALUATION', rating: 4.0, createdAt: '2026-01-01T00:00:00Z' },
      { id: 'v-nearby', name: 'Nearby Pending', status: 'PENDING EVALUATION', pincode: '500032', rating: 4.0, createdAt: '2026-01-02T00:00:00Z' },
      { id: 'v-active-old', name: 'Active Old', status: 'ACTIVE', rating: 3.0, createdAt: '2025-01-01T00:00:00Z' },
      { id: 'v-active-new', name: 'Active New', status: 'ACTIVE', rating: 3.0, createdAt: '2026-06-01T00:00:00Z' },
      { id: 'v-active-rated', name: 'Active High Rating', status: 'ACTIVE', rating: 5.0, createdAt: '2025-01-01T00:00:00Z' },
      { id: 'v-eval-table', name: 'Eval 0% from table', status: 'PENDING EVALUATION', createdAt: '2024-01-01T00:00:00Z' },
      { id: 'v-eval-zero', name: 'Eval 0% on vendor', status: 'ACTIVE', evaluationScore: 0, createdAt: '2024-01-01T00:00:00Z' },
      { id: 'v-eval-high', name: 'Eval 92%', status: 'PENDING EVALUATION', evaluationScore: 92, createdAt: '2024-01-01T00:00:00Z' },
      { id: 'v-sub-old', name: 'Subscribed Old', status: 'ACTIVE', subscriptionPlan: 'connect', createdAt: '2023-01-01T00:00:00Z' },
      { id: 'v-sub-old', name: 'Duplicate Subscribed', status: 'ACTIVE', subscriptionPlan: 'connect' },
    ];

    const ranked = mode3VendorQueries.annotateAndRankMode3Vendors(vendors, {
      evaluationScoresByVendorId: evalMap,
      matchType: 'minor',
      destination: { pincode: '500032' },
      limit: 50,
    });

    expect(ranked.map((v) => v.id)).toEqual([
      'v-sub-old',
      'v-eval-high',
      'v-eval-zero',
      'v-eval-table',
      'v-active-rated',
      'v-active-new',
      'v-active-old',
      'v-nearby',
      'v-nation',
    ]);
    expect(ranked[0]).toMatchObject({ isSubscribed: true, isActiveAccount: true, matchType: 'minor' });
    expect(ranked[2].evaluationScore).toBe(0);
    expect(ranked[3].evaluationScore).toBe(0);
    expect(ranked[7]).toMatchObject({ isActiveAccount: false });
    expect(ranked[7].isActive).not.toBe(false);
    expect(ranked[8].evaluationScore).toBeNull();
  });

  test('D1 EXPLAIN QUERY PLAN verifies subscribed & evaluations queries never SCAN vendors', async () => {
    const db = createD1SqliteDatabase();
    try {
      const subPlan = db.prepare(`EXPLAIN QUERY PLAN SELECT id, created_at, updated_at, raw FROM vendors
        WHERE ${PAID_VENDOR_SQL_D1}
          AND major_category COLLATE NOCASE IN (?)
          AND (source IS NULL OR source NOT IN ('buyer_manual', 'buyer_uploaded', 'buyer_excel', 'historical_purchase_dump'))
          AND json_extract(raw, '$.buyerId') IS NULL
          AND json_extract(raw, '$.buyerAccountId') IS NULL
          AND (status IS NULL OR upper(status) != 'INACTIVE')
        ORDER BY created_at DESC
        LIMIT ?`).all('Engineering Spares - Mechanical', 50);

      const subDetail = subPlan.map((r) => r.detail).join(' | ');
      expect(subDetail).toMatch(/USING INDEX/i);
      expect(subDetail).not.toMatch(/\bSCAN vendors\b/i);

      const evalPlan = db.prepare(
        `EXPLAIN QUERY PLAN SELECT vendor_id, raw FROM evaluations WHERE vendor_id IS NOT NULL AND trim(vendor_id) <> '' ORDER BY created_at DESC LIMIT ?`
      ).all(500);
      const evalDetail = evalPlan.map((r) => r.detail).join(' | ');
      expect(evalDetail).toMatch(/evaluations/i);
      expect(evalDetail).not.toMatch(/\bSCAN vendors\b/i);
    } finally {
      db.close();
    }
  });

  test('getMode3RankedPublicVendorsFromDB surfaces older subscribed/evaluated vendors and tops up from major to 50', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
      if (sql.includes('FROM evaluations')) {
        return {
          rows: [
            { vendor_id: 'v-eval-old', raw: JSON.stringify({ overallScore: 85 }) },
            { vendor_id: 'v-eval-bad', raw: 'not-json' },
          ],
        };
      }
      if (sql.includes('FROM vendors') && !sql.includes('ORDER BY CASE WHEN')) {
        return {
          rows: [
            {
              id: 'v-sub-old',
              created_at: '2022-01-01T00:00:00Z',
              raw: JSON.stringify({
                id: 'v-sub-old',
                name: 'Ancient Subscribed Vendor',
                majorCategory: 'Engineering Spares - Mechanical',
                minorCategories: ['Pumps'],
                subscriptionPlan: 'select',
                status: 'ACTIVE',
              }),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const mockDomainQueries = {
      getVendorsByIdsFromDB: jest.fn(async () => [
        {
          id: 'v-eval-old',
          name: 'Ancient Evaluated Vendor',
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategories: ['Pumps'],
          status: 'ACTIVE',
          createdAt: '2022-02-01T00:00:00Z',
        },
        {
          id: 'v-other-major',
          name: 'Wrong Division Vendor',
          majorCategory: 'Office Supplies',
          status: 'ACTIVE',
        },
      ]),
      getPublicVendorsByMinorCategoryFromDB: jest.fn(async () =>
        Array.from({ length: 12 }, (_, idx) => ({
          id: `v-minor-${idx}`,
          name: `Minor Vendor ${idx}`,
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategories: ['Pumps'],
          status: 'ACTIVE',
        }))
      ),
      getPublicVendorsByMajorCategoryFromDB: jest.fn(async () =>
        Array.from({ length: 50 }, (_, idx) => ({
          id: `v-major-${idx}`,
          name: `Major Vendor ${idx}`,
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategories: ['Valves'],
          status: 'ACTIVE',
        }))
      ),
    };

    const mockStore = {
      _majorCategoriesForMinors: () => ['Engineering Spares - Mechanical'],
      minorSearchTerms: (m) => m,
      vendorCoversMinorCategory: (v) => Array.isArray(v.minorCategories) && v.minorCategories.includes('Pumps'),
      isProcucevVendor: () => true,
    };

    const result = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
      minors: ['Pumps'],
      majors: ['Engineering Spares - Mechanical'],
      pincode: '500032',
      limit: 50,
      domainQueries: mockDomainQueries,
      storeService: mockStore,
    });

    // Exact 'Pumps' matches (14) stay first, and remaining slots up to limit (50)
    // are topped up from the parent major category ('Engineering Spares - Mechanical').
    expect(result.length).toBeGreaterThan(14);
    expect(result.length).toBeLessThanOrEqual(50);
    expect(result[0].id).toBe('v-sub-old');
    expect(result[0].matchType).toBe('exact');
    expect(result[1].id).toBe('v-eval-old');
    expect(result[1].evaluationScore).toBe(85);
    expect(result[1].matchType).toBe('exact');
    expect(result.some((v) => v.id === 'v-other-major')).toBe(false);
    expect(result.slice(0, 14).every((v) => v.matchType === 'exact')).toBe(true);
    expect(result.slice(14).every((v) => v.matchType === 'major_fallback')).toBe(true);
    expect(mockDomainQueries.getPublicVendorsByMajorCategoryFromDB).toHaveBeenCalled();
  });

  test('getMode3RankedPublicVendorsFromDB handles lookup errors gracefully', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(pool, 'query').mockRejectedValue(new Error('D1 transient'));

    const res = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
      minors: [],
      majors: ['IT'],
      limit: 50,
      domainQueries: {
        getVendorsByIdsFromDB: jest.fn(async () => []),
        getPublicVendorsByMajorCategoryFromDB: jest.fn(async () => []),
      },
      storeService: { isProcucevVendor: () => true },
    });
    expect(res).toEqual([]);
  });

  test('covers helper edge cases (no storage, empty majors, dedupe fallback keys, minor >= limit)', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    expect(await mode3VendorQueries.fetchEvaluatedVendorScoresFromDB()).toBeInstanceOf(Map);
    expect(await mode3VendorQueries.fetchSubscribedPublicVendorsByMajorsFromDB(['IT'])).toEqual([]);
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    expect(await mode3VendorQueries.fetchSubscribedPublicVendorsByMajorsFromDB([])).toEqual([]);

    const rankedNoId = mode3VendorQueries.annotateAndRankMode3Vendors([
      { email: 'a@x.com', name: 'Email Key Vendor', status: 'ACTIVE' },
      { name: 'Name Key Vendor', status: 'ACTIVE' },
      { name: '', email: '', id: '' },
      null,
    ]);
    expect(rankedNoId).toHaveLength(2);

    const evalMap = new Map([['v-1', 90], ['v-2', 50]]);
    const nonProcucevFiltered = await mode3VendorQueries.fetchEvaluatedPublicVendorsByMajorsFromDB(
      evalMap,
      ['IT'],
      {
        getVendorsByIdsFromDB: jest.fn(async () => [
          { id: 'v-1', status: 'INACTIVE', majorCategory: 'IT' },
          { id: 'v-2', status: 'ACTIVE', majorCategory: 'IT', source: 'buyer_uploaded' },
        ]),
      },
      { isProcucevVendor: (v) => v.source !== 'buyer_uploaded' }
    );
    expect(nonProcucevFiltered).toEqual([]);

    // Minor pool already satisfies limit -> skips major top-up query
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [] });
    const getMajorSpy = jest.fn(async () => []);
    const fullMinor = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
      minors: ['Pumps'],
      majors: ['Mechanical'],
      limit: 5,
      domainQueries: {
        getVendorsByIdsFromDB: jest.fn(async () => []),
        getPublicVendorsByMinorCategoryFromDB: jest.fn(async () =>
          Array.from({ length: 6 }, (_, i) => ({
            id: `m-${i}`,
            name: `Minor ${i}`,
            majorCategory: 'Mechanical',
            minorCategories: ['Pumps'],
            status: 'ACTIVE',
          }))
        ),
        getPublicVendorsByMajorCategoryFromDB: getMajorSpy,
      },
      storeService: {
        _majorCategoriesForMinors: () => ['Mechanical'],
        minorSearchTerms: (m) => m,
        vendorCoversMinorCategory: () => true,
        isProcucevVendor: () => true,
      },
    });
    expect(fullMinor).toHaveLength(5);
    expect(getMajorSpy).not.toHaveBeenCalled();
  });

  test('covers remaining error, null-field, and default-argument branches', async () => {
    // Non-object / string raw handling and missing location/date fields
    expect(mode3VendorQueries.computeLocationTier(null, {}).tier).toBe(0);
    expect(mode3VendorQueries.computeLocationTier({ city: 'Pune' }, { location: 'Pune, Maharashtra' }).tier).toBe(2);
    expect(mode3VendorQueries.computeLocationTier({ state: 'Maharashtra' }, { location: 'Nagpur, Maharashtra' }).tier).toBe(1);
    expect(mode3VendorQueries.isVendorSubscribedForMode3({ isSubscribed: 'true' })).toBe(true);
    expect(mode3VendorQueries.isVendorSubscribedForMode3({ isSubscribed: 1 })).toBe(true);

    const tie = mode3VendorQueries.annotateAndRankMode3Vendors([
      { id: 't1', name: 'T1', status: 'ACTIVE', createdAt: 'not-a-date' },
      { id: 't2', name: 'T2', status: 'ACTIVE', createdAt: 'not-a-date' },
    ]);
    expect(tie).toHaveLength(2);
    expect(mode3VendorQueries.annotateAndRankMode3Vendors(null)).toEqual([]);

    // Empty scoreMap and missing domainQueries
    expect(await mode3VendorQueries.fetchEvaluatedPublicVendorsByMajorsFromDB(new Map(), ['IT'], null, null)).toEqual([]);

    // Evaluated PK lookup rejection & non-Procucev filter inside majorCandidates
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
      if (sql.includes('FROM evaluations')) {
        return { rows: [{ vendor_id: 'v-eval-err', raw: JSON.stringify({ overallScore: 40 }) }] };
      }
      if (sql.includes('subscriptionPlan') && !sql.includes('ORDER BY CASE WHEN')) {
        return {
          rows: [
            {
              id: 'v-priv',
              raw: JSON.stringify({ id: 'v-priv', name: 'Private', source: 'buyer_uploaded', status: 'ACTIVE' }),
            },
          ],
        };
      }
      return { rows: [] };
    });

    // Major-only lookup (minors empty) still filters out inactive & non-Procucev vendors
    const errRes = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
      minors: [],
      majors: ['Mechanical'],
      limit: 10,
      domainQueries: {
        getVendorsByIdsFromDB: jest.fn(async () => {
          throw new Error('PK lookup failed');
        }),
        getPublicVendorsByMinorCategoryFromDB: jest.fn(async () => []),
        getPublicVendorsByMajorCategoryFromDB: jest.fn(async () => [
          { id: 'v-inact', name: 'Inactive', status: 'INACTIVE', majorCategory: 'Mechanical' },
          { id: 'v-buyer', name: 'Buyer', status: 'ACTIVE', source: 'buyer_uploaded', majorCategory: 'Mechanical' },
          { id: 'v-ok', name: 'OK', status: 'ACTIVE', majorCategory: 'Mechanical' },
        ]),
      },
      storeService: {
        isProcucevVendor: (v) => v.source !== 'buyer_uploaded',
      },
    });
    expect(errRes.map((v) => v.id)).toEqual(['v-ok']);

    // Default arguments & empty options
    expect(await mode3VendorQueries.getMode3RankedPublicVendorsFromDB()).toEqual([]);
  });

  test('storeService.autoAssignVendorsFromDB honors explicit Mode 3 selection capped at 50', async () => {
    const persistSpy = jest.spyOn(storeService, 'persistRFQDurably').mockResolvedValue(null);
    const manySelected = Array.from({ length: 60 }, (_, idx) => ({
      id: `proc-sel-${idx}`,
      name: `Selected Procucev ${idx}`,
      source: 'procucev_network',
    }));
    const rfq = {
      id: 'rfq-m3-cap',
      rfqNumber: 'RFQ-M3-CAP',
      sourcingMode: 'mode_3',
      category: 'IT',
      extractedEntities: [{ majorCategory: 'IT', minorCategory: 'Laptop' }],
      assignedVendors: manySelected,
    };

    const updated = await storeService.autoAssignVendorsFromDB(rfq);
    expect(updated.assignedVendors).toHaveLength(50);
    expect(updated.procucevVendorCount).toBe(50);
    expect(persistSpy).toHaveBeenCalled();

    // Also cover: private vendor mixed in, blank key, email/name fallback, duplicate key, and unchanged count (<50)
    persistSpy.mockClear();
    const unchangedRfq = {
      id: 'rfq-m3-unchanged',
      rfqNumber: 'RFQ-M3-UNCH',
      sourcingMode: 'version_3',
      category: 'IT',
      assignedVendors: [
        { id: 'priv-1', name: 'Private Roster', source: 'buyer_uploaded' },
        { email: 'only-email@net.test', source: 'procucev_network' },
        { name: 'Only Name Net', source: 'procucev_network' },
      ],
    };
    const unchangedRes = await storeService.autoAssignVendorsFromDB(unchangedRfq);
    expect(unchangedRes.assignedVendors).toHaveLength(3);
    expect(unchangedRes.procucevVendorCount).toBe(2);
    expect(persistSpy).not.toHaveBeenCalled();

    const dedupeRfq = {
      id: 'rfq-m3-dedupe',
      rfqNumber: 'RFQ-M3-DED',
      sourcingMode: 'v3',
      category: 'IT',
      assignedVendors: [
        { source: 'procucev_network' },
        { id: 'dup-1', name: 'Dup 1', source: 'procucev_network' },
        { id: 'dup-1', name: 'Dup 1 Again', source: 'procucev_network' },
      ],
    };
    const dedupeRes = await storeService.autoAssignVendorsFromDB(dedupeRfq);
    expect(dedupeRes.assignedVendors).toHaveLength(1);
    expect(dedupeRes.procucevVendorCount).toBe(1);
  });

  test('storeService.autoAssignVendorsFromDB handles Mode 3 major-only, no-storage, and evaluation edge branches', async () => {
    const origHasStorage = pool.hasStorage;
    const origEvaluations = storeService.evaluations;
    const origVendors = storeService.vendors;
    pool.hasStorage = () => false;
    storeService.evaluations = [
      { vendorId: '', overallScore: 50 },
      { vendorId: 'v-mem-maj', overallScore: null },
      { vendorId: 'v-mem-maj', overallScore: 72 },
      { vendorId: 'v-mem-maj', overallScore: 99 },
    ];
    storeService.vendors = [
      {
        id: 'v-mem-maj',
        name: 'Memory Major Vendor',
        source: 'procucev_network',
        status: 'ACTIVE',
        majorCategory: 'Engineering Spares - Mechanical',
      },
    ];
    jest.spyOn(storeService, '_appendRFQAssignmentsDurably').mockImplementation(async (r, additions) => ({
      updatedRFQ: { ...r, assignedVendors: additions },
      committedAdditions: additions,
    }));
    jest.spyOn(storeService, '_persistRFQ').mockReturnValue(true);

    try {
      const rfqMajor = {
        id: 'rfq-m3-major-only',
        rfqNumber: 'RFQ-M3-MAJ',
        sourcingMode: 'mode_3',
        category: 'Engineering Spares - Mechanical',
        assignedVendors: [],
      };
      const majRes = await storeService.autoAssignVendorsFromDB(rfqMajor, { deferChasers: true });
      expect(majRes.assignedVendors.some((v) => v.id === 'v-mem-maj')).toBe(true);

      storeService.evaluations = null;
      const rfqNoEvals = {
        id: 'rfq-m3-no-evals',
        rfqNumber: 'RFQ-M3-NE',
        sourcingMode: 'mode_3',
        category: 'Engineering Spares - Mechanical',
        assignedVendors: [],
      };
      const noEvalRes = await storeService.autoAssignVendorsFromDB(rfqNoEvals, { deferChasers: true });
      expect(noEvalRes.assignedVendors.some((v) => v.id === 'v-mem-maj')).toBe(true);
    } finally {
      pool.hasStorage = origHasStorage;
      storeService.evaluations = origEvaluations;
      storeService.vendors = origVendors;
    }
  });

  test('storeService.autoAssignVendorsFromDB handles Mode 3 DB ranking and in-memory fallback', async () => {
    const domainQueries = require('../src/db/domainQueries');
    const origHasStorage = pool.hasStorage;
    const origEvaluations = storeService.evaluations;
    const origVendors = storeService.vendors;
    pool.hasStorage = () => true;
    storeService.evaluations = [
      { vendorId: 'v-mem-m3', overallScore: 0 },
    ];
    storeService.vendors = [
      {
        id: 'v-mem-m3',
        name: 'Memory Mode3 Vendor',
        source: 'procucev_network',
        status: 'ACTIVE',
        majorCategory: 'IT',
        minorCategories: ['Laptop'],
      },
    ];
    const rankSpy = jest.spyOn(mode3VendorQueries, 'getMode3RankedPublicVendorsFromDB')
      .mockRejectedValueOnce(new Error('D1 temporary failure'))
      .mockResolvedValueOnce([
        {
          id: 'v-db-m3',
          name: 'DB Mode3 Vendor',
          source: 'procucev_network',
          status: 'ACTIVE',
          majorCategory: 'IT',
          minorCategories: ['Laptop'],
          isSubscribed: true,
          evaluationScore: 88,
          isActiveAccount: true,
          locationTier: 5,
        },
      ]);
    jest.spyOn(domainQueries, 'getRFQSnapshotByIdFromDB').mockResolvedValue(null);
    jest.spyOn(storeService, '_appendRFQAssignmentsDurably').mockImplementation(async (r, additions) => ({
      updatedRFQ: { ...r, assignedVendors: additions },
      committedAdditions: additions,
    }));
    jest.spyOn(storeService, '_persistRFQ').mockReturnValue(true);

    try {
      const rfqFallback = {
        id: 'rfq-m3-fallback',
        rfqNumber: 'RFQ-M3-FB',
        sourcingMode: 'mode_3',
        category: 'IT',
        extractedEntities: [{ majorCategory: 'IT', minorCategory: 'Laptop' }],
        assignedVendors: [],
      };
      const fallbackRes = await storeService.autoAssignVendorsFromDB(rfqFallback, { deferChasers: true });
      expect(fallbackRes.assignedVendors.some((v) => v.id === 'v-mem-m3')).toBe(true);

      const rfqDb = {
        id: 'rfq-m3-db',
        rfqNumber: 'RFQ-M3-DB',
        sourcingMode: 'mode_3',
        category: 'IT',
        extractedEntities: [{ majorCategory: 'IT', minorCategory: 'Laptop' }],
        assignedVendors: [],
      };
      const dbRes = await storeService.autoAssignVendorsFromDB(rfqDb, { deferChasers: true });
      expect(dbRes.assignedVendors.some((v) => v.id === 'v-db-m3')).toBe(true);
      expect(rankSpy).toHaveBeenCalledTimes(2);
    } finally {
      pool.hasStorage = origHasStorage;
      storeService.evaluations = origEvaluations;
      storeService.vendors = origVendors;
    }
  });

  test('vendorController.getVendors routes publicOnly+mode3 category queries to 4-tier Top-50 ranking', async () => {
    const vendorController = require('../src/controllers/vendorController');
    const origHasStorage = pool.hasStorage;
    pool.hasStorage = () => true;
    const rankSpy = jest.spyOn(mode3VendorQueries, 'getMode3RankedPublicVendorsFromDB').mockResolvedValue([
      {
        id: 'v-m3-ctrl',
        name: 'Controller Mode3 Vendor',
        email: 'sales@m3.example',
        phone: '9876543210',
        source: 'procucev_network',
        status: 'PENDING EVALUATION',
        majorCategory: 'IT',
        isSubscribed: true,
        evaluationScore: 0,
        isActiveAccount: false,
        locationTier: 2,
      },
    ]);
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();

    try {
      await vendorController.getVendors(
        {
          user: { role: 'buyer', email: 'buyer@external.test' },
          query: {
            page: '1',
            pageSize: '50',
            publicOnly: 'true',
            mode3: 'true',
            majors: 'IT',
            minors: 'Laptop',
            preferredPincode: '500032',
            preferredLocation: 'Hyderabad',
          },
        },
        res,
        next
      );
      expect(next).not.toHaveBeenCalled();
      expect(rankSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          majors: ['IT'],
          minors: ['Laptop'],
          pincode: '500032',
          location: 'Hyderabad',
          limit: 50,
        })
      );
      const body = res.json.mock.calls[0][0];
      expect(body.success).toBe(true);
      expect(body.data).toHaveLength(1);
      expect(body.data[0].isActiveAccount).toBe(false);
      expect(body.data[0].isActive).not.toBe(false);
      // Contact masked for external buyer
      expect(body.data[0].email).not.toBe('sales@m3.example');
    } finally {
      pool.hasStorage = origHasStorage;
    }
  });

  test('supports 49+ distinct categories (>1000 char minors query) and falls back if minor lookup throws', async () => {
    const vendorController = require('../src/controllers/vendorController');
    const origHasStorage = pool.hasStorage;
    pool.hasStorage = () => true;
    const manyMinors = Array.from({ length: 49 }, (_, i) => `Custom Industrial Category Item ${i + 1}`);
    expect(manyMinors.join(',').length).toBeGreaterThan(1000);

    const rankSpy = jest.spyOn(mode3VendorQueries, 'getMode3RankedPublicVendorsFromDB').mockResolvedValue([
      { id: 'v-many-cat', name: 'Multi Cat Supplier', source: 'procucev_network', majorCategory: 'IT' },
    ]);
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();

    try {
      await vendorController.getVendors(
        {
          user: { role: 'buyer', email: 'buyer@external.test' },
          query: {
            page: '1',
            pageSize: '50',
            publicOnly: 'true',
            mode3: 'true',
            majors: 'IT,Engineering Spares - Mechanical,Raw Material',
            minors: manyMinors.join(','),
          },
        },
        res,
        next
      );
      expect(next).not.toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalledWith(400);
      expect(rankSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          minors: expect.arrayContaining([manyMinors[0], manyMinors[48]]),
        })
      );

      rankSpy.mockRestore();
      const querySpy = jest.spyOn(pool, 'query').mockResolvedValue({ rows: [] });
      const minorChunkSpy = jest.fn(async () => {
        throw new Error('too many SQL variables');
      });
      const majorFallbackSpy = jest.fn(async () => [
        { id: 'v-maj-fb', name: 'Major Fallback', status: 'ACTIVE', majorCategory: 'Engineering Spares - Mechanical' },
      ]);
      const fallbackRes = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
        minors: Array.from({ length: 310 }, (_, i) => `Minor Cat ${i + 1}`),
        majors: ['Engineering Spares - Mechanical'],
        limit: 50,
        domainQueries: {
          getPublicVendorsByMinorCategoryFromDB: minorChunkSpy,
          getPublicVendorsByMajorCategoryFromDB: majorFallbackSpy,
        },
        storeService: {
          isProcucevVendor: () => true,
        },
      });
      // All 310 minor categories are chunked across 35-term calls (ceil(310/35) = 9)
      expect(minorChunkSpy).toHaveBeenCalledTimes(9);
      // Sparse minor lookup falls back to parent major so buyer does not see an empty screen
      expect(majorFallbackSpy).toHaveBeenCalled();
      expect(fallbackRes.map((v) => v.id)).toEqual(['v-maj-fb']);
      querySpy.mockRestore();
    } finally {
      pool.hasStorage = origHasStorage;
    }
  });

  test('round-robin interleaves 11 categories (prevents TMT BARS flooding), 5 categories (2 each in top 10), and 1 category (50 ranked)', () => {
    const categories11 = [
      'Laptop', 'Hardware', 'Networking Equipment', 'TMT BARS', 'Cables',
      'Panels', 'Circuit Breakers', 'Pumps & Accessories', 'Bearings & Accessories', 'Motors', 'Stationery',
    ];
    const buckets11 = categories11.map((cat) => {
      const count = cat === 'TMT BARS' ? 60 : 3;
      const vendors = Array.from({ length: count }, (_, idx) => ({
        id: `${cat}-${idx + 1}`,
        name: `${cat} Vendor ${idx + 1}`,
        isSubscribed: false,
        evaluationScore: null,
        isActiveAccount: false,
        locationTier: cat === 'TMT BARS' ? 6 : 0,
        rating: 4.0,
      }));
      return { category: cat, vendors };
    });

    const top50 = mode3VendorQueries.interleaveMode3CategoryBuckets(buckets11, { limit: 50 });
    expect(top50).toHaveLength(50);
    // Top 10 has 10 distinct categories; Top 11 covers ALL 11 categories before Round 2 starts
    expect(new Set(top50.slice(0, 10).map((v) => v.matchedCategoryBucket)).size).toBe(10);
    expect(new Set(top50.slice(0, 11).map((v) => v.matchedCategoryBucket)).size).toBe(11);
    // Remaining 39 slots after #11 are balanced (10 others only have 2 more each = 20, TMT BARS fills rest)
    expect(top50.slice(0, 31).filter((v) => v.matchedCategoryBucket === 'TMT BARS').length).toBeLessThanOrEqual(4);

    // 5-category RFQ -> Top 10 has 2 vendors per category
    const buckets5 = ['CatA', 'CatB', 'CatC', 'CatD', 'CatE'].map((cat) => ({
      category: cat,
      vendors: Array.from({ length: 10 }, (_, idx) => ({
        id: `${cat}-${idx + 1}`,
        name: `${cat} ${idx + 1}`,
        isSubscribed: false,
        evaluationScore: null,
        isActiveAccount: true,
        locationTier: 0,
        rating: 4.5,
      })),
    }));
    const top10From5 = mode3VendorQueries.interleaveMode3CategoryBuckets(buckets5, { limit: 10 });
    for (const cat of ['CatA', 'CatB', 'CatC', 'CatD', 'CatE']) {
      expect(top10From5.filter((v) => v.matchedCategoryBucket === cat)).toHaveLength(2);
    }

    // 1-category RFQ with 60 vendors -> returns 50 vendors (5 batches of 10)
    expect(mode3VendorQueries.computePerCategoryLimit(1, 50)).toBe(50);
    const singleBucket = [{
      category: 'Pumps & Accessories',
      vendors: Array.from({ length: 60 }, (_, idx) => ({
        id: `pump-${idx + 1}`,
        name: `Pump ${idx + 1}`,
        isSubscribed: false,
        evaluationScore: null,
        isActiveAccount: true,
        locationTier: 0,
        rating: 4.0,
      })),
    }];
    expect(mode3VendorQueries.interleaveMode3CategoryBuckets(singleBucket, { limit: 50 })).toHaveLength(50);
  });

  test('fetchMinorCategoryBucketsViaD1Batch and fetchMajorFallbackBucketsViaD1Batch use batchD1 instead of UNION ALL', async () => {
    const d1Bridge = require('../src/db/d1Bridge');
    const batchSpy = jest.spyOn(d1Bridge, 'batchD1').mockImplementation(async (_db, stmts) =>
      stmts.map((_s, idx) => ({
        results: [
          {
            id: `batch-v-${idx}`,
            created_at: '2026-01-01T00:00:00Z',
            raw: JSON.stringify({ id: `batch-v-${idx}`, name: `Batch Vendor ${idx}`, majorCategory: 'IT', status: 'ACTIVE' }),
          },
        ],
      }))
    );

    const minors = Array.from({ length: 25 }, (_, i) => `Minor ${i + 1}`);
    const minorMap = await mode3VendorQueries.fetchMinorCategoryBucketsViaD1Batch({}, minors, ['IT'], 10, { pincode: '560048' });
    // 25 statements chunked at 20 -> 2 batch calls, zero UNION ALL
    expect(batchSpy).toHaveBeenCalledTimes(2);
    expect(minorMap.size).toBe(25);
    const firstStmt = batchSpy.mock.calls[0][1][0].text;
    expect(firstStmt).not.toMatch(/UNION\s+ALL/i);

    batchSpy.mockClear();
    const majorMap = await mode3VendorQueries.fetchMajorFallbackBucketsViaD1Batch({}, ['IT', 'Civil Works'], 15);
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(majorMap.size).toBe(2);

    // Edge cases: empty inputs, blank category names, missing results, missing raw fields, no pincode
    expect(mode3VendorQueries.computePerCategoryLimit(0, 50)).toBe(50);
    expect((await mode3VendorQueries.fetchMinorCategoryBucketsViaD1Batch(null, ['A'], ['IT'], 10)).size).toBe(0);
    expect((await mode3VendorQueries.fetchMinorCategoryBucketsViaD1Batch({}, ['A'], [], 10)).size).toBe(0);
    expect((await mode3VendorQueries.fetchMajorFallbackBucketsViaD1Batch(null, ['IT'], 10)).size).toBe(0);
    batchSpy.mockResolvedValueOnce([{}]);
    const blankRes = await mode3VendorQueries.fetchMinorCategoryBucketsViaD1Batch({}, ['', 'OnlyOne'], ['IT'], 10);
    expect(blankRes.get('OnlyOne')).toEqual([]);
    batchSpy.mockResolvedValueOnce([
      { results: [{ id: 'no-raw-id', created_at: '2026-02-01T00:00:00Z', raw: '{}' }] },
    ]);
    const noPinMinor = await mode3VendorQueries.fetchMinorCategoryBucketsViaD1Batch({}, ['OnlyOne'], ['IT'], 10, { pincode: '' });
    expect(noPinMinor.get('OnlyOne')[0]).toMatchObject({ id: 'no-raw-id', createdAt: '2026-02-01T00:00:00Z', created_at: '2026-02-01T00:00:00Z' });
    batchSpy.mockResolvedValueOnce([{}]);
    const blankMajRes = await mode3VendorQueries.fetchMajorFallbackBucketsViaD1Batch({}, ['', 'OnlyMaj'], 10);
    expect(blankMajRes.get('OnlyMaj')).toEqual([]);
    batchSpy.mockResolvedValueOnce([
      { results: [{ id: 'maj-no-raw-id', created_at: '2026-02-02T00:00:00Z', raw: '{}' }] },
    ]);
    const majNoRaw = await mode3VendorQueries.fetchMajorFallbackBucketsViaD1Batch({}, ['OnlyMaj'], 10);
    expect(majNoRaw.get('OnlyMaj')[0]).toMatchObject({ id: 'maj-no-raw-id', createdAt: '2026-02-02T00:00:00Z', created_at: '2026-02-02T00:00:00Z' });

    // Interleave edge cases: zero limit, empty/null buckets, blank category, duplicate vendor IDs across buckets, tier ordering
    expect(mode3VendorQueries.interleaveMode3CategoryBuckets([], { limit: 10 })).toEqual([]);
    expect(mode3VendorQueries.interleaveMode3CategoryBuckets([null, { category: 'A', vendors: [] }], { limit: 10 })).toEqual([]);
    expect(mode3VendorQueries.interleaveMode3CategoryBuckets([{ category: 'A', vendors: [{ id: 'x' }] }], { limit: 0 })).toEqual([]);
    expect(mode3VendorQueries.interleaveMode3CategoryBuckets([{ category: '', vendors: [{ id: 'no-cat' }] }], { limit: 5 })[0].matchedCategoryBucket).toBeNull();
    expect(mode3VendorQueries.interleaveMode3CategoryBuckets([{ category: '', vendors: [{ id: 'keep-cat', matchedCategoryBucket: 'Kept' }] }], { limit: 5 })[0].matchedCategoryBucket).toBe('Kept');
    const dupInterleaved = mode3VendorQueries.interleaveMode3CategoryBuckets([
      {
        category: 'Cat1',
        vendors: [
          { id: 'shared', name: 'Shared', isSubscribed: true, evaluationScore: 90, isActiveAccount: true, locationTier: 0, rating: 5 },
          { id: 'c1-2', name: 'C1-2', isSubscribed: false, evaluationScore: null, isActiveAccount: false, locationTier: 0, rating: 3 },
        ],
      },
      {
        category: 'Cat2',
        vendors: [
          { id: 'shared', name: 'Shared', isSubscribed: true, evaluationScore: 90, isActiveAccount: true, locationTier: 0, rating: 5 },
          { id: 'c2-2', name: 'C2-2', isSubscribed: false, evaluationScore: null, isActiveAccount: false, locationTier: 0, rating: 4 },
        ],
      },
    ], { limit: 10 });
    expect(dupInterleaved.map((v) => v.id)).toEqual(['shared', 'c2-2', 'c1-2']);

    // Full D1 batch path through getMode3RankedPublicVendorsFromDB (including error fallback)
    const origGetD1 = d1Bridge.getD1Binding;
    const origHasStorage = pool.hasStorage;
    d1Bridge.getD1Binding = () => ({});
    pool.hasStorage = () => true;
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [] });
    batchSpy
      .mockRejectedValueOnce(new Error('D1 batch minor failed'));
    try {
      const fb = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
        minors: ['Pumps'],
        majors: ['Mechanical'],
        limit: 10,
        domainQueries: {
          getPublicVendorsByMinorCategoryFromDB: jest.fn(async () => [
            { id: 'd-m1', name: 'M1', majorCategory: 'Mechanical', minorCategories: ['Pumps'], status: 'ACTIVE' },
          ]),
          getPublicVendorsByMajorCategoryFromDB: jest.fn(async () => [
            { id: 'd-maj1', name: 'Maj1', majorCategory: 'Mechanical', status: 'ACTIVE' },
          ]),
        },
        storeService: null,
      });
      // Exact match 'd-m1' exists for 'Pumps', so sibling major-only 'd-maj1' is excluded
      expect(fb.map((v) => v.id)).toEqual(['d-m1']);

      // When a category has 0 exact matches, parent-major fallback triggers cleanly (including D1 batch error fallback)
      batchSpy
        .mockResolvedValueOnce([{ results: [] }])
        .mockRejectedValueOnce(new Error('D1 batch major failed'));
      const zeroExactFb = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
        minors: ['EmptyMinor'],
        majors: ['Mechanical'],
        limit: 10,
        domainQueries: {
          getPublicVendorsByMinorCategoryFromDB: jest.fn(async () => []),
          getPublicVendorsByMajorCategoryFromDB: jest.fn(async () => [
            { id: 'd-maj1', name: 'Maj1', majorCategory: 'Mechanical', status: 'ACTIVE' },
            { id: 'd-other', name: 'Other', majorCategory: 'IT', status: 'ACTIVE' },
          ]),
        },
        storeService: null,
      });
      expect(zeroExactFb.map((v) => v.id)).toEqual(['d-maj1']);
      expect(zeroExactFb[0].matchType).toBe('major_fallback');
      expect(zeroExactFb[0].matchedRfqCategories).toEqual([]);

      // Successful D1 batch minor + zero-exact-match major fallback for second category
      batchSpy
        .mockResolvedValueOnce([
          { results: [{ id: 'b-m1', created_at: '2026-01-01T00:00:00Z', raw: JSON.stringify({ id: 'b-m1', name: 'BM1', majorCategory: 'Mechanical', minorCategories: ['Pumps'], status: 'ACTIVE' }) }] },
          { results: [] },
        ])
        .mockResolvedValueOnce([
          { results: [{ id: 'b-maj1', created_at: '2026-01-01T00:00:00Z', raw: JSON.stringify({ id: 'b-maj1', name: 'BMaj1', majorCategory: 'Mechanical', status: 'ACTIVE' }) }] },
        ]);
      const okBatch = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
        minors: ['Pumps', 'RarePump'],
        majors: ['Mechanical', 'Unmatched Major'],
        limit: 10,
        storeService: {
          _majorCategoriesForMinors: () => ['Mechanical'],
          vendorCoversMinorCategory: (v, minor) =>
            (Array.isArray(v.minorCategories) && v.minorCategories.includes(minor))
            || (v.id === 'b-m1' && minor === 'Pumps'),
          isProcucevVendor: () => true,
        },
      });
      expect(okBatch.map((v) => v.id)).toEqual(['b-m1', 'b-maj1']);
      expect(okBatch[1].matchType).toBe('major_fallback');

      // Covers storeService.vendorCoversMinorCategory when direct alias arrays don't contain the minor
      batchSpy.mockResolvedValueOnce([
        { results: [{ id: 'b-alias', created_at: '2026-01-01T00:00:00Z', raw: JSON.stringify({ id: 'b-alias', name: 'BAlias', majorCategory: 'Mechanical', minorCategories: [], status: 'ACTIVE' }) }] },
      ]);
      const coverViaHook = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
        minors: ['CustomValve'],
        majors: ['Mechanical'],
        limit: 10,
        storeService: {
          vendorCoversMinorCategory: (v, minor) => v.id === 'b-alias' && minor === 'CustomValve',
          isProcucevVendor: () => true,
        },
      });
      expect(coverViaHook.map((v) => v.id)).toEqual(['b-alias']);

      // Minor-only D1 batch with storeService = null (hits built-in vendorMatchesMinor fallback)
      batchSpy.mockResolvedValueOnce([
        { results: [{ id: 'b-no-ss', created_at: '2026-01-01T00:00:00Z', raw: JSON.stringify({ id: 'b-no-ss', name: 'NoSS', majorCategory: 'Mechanical', minorCategories: ['Pumps'], status: 'ACTIVE' }) }] },
      ]);
      const noSsBatch = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
        minors: ['Pumps'],
        majors: ['Mechanical'],
        limit: 1,
        storeService: null,
      });
      expect(noSsBatch.map((v) => v.id)).toEqual(['b-no-ss']);

      // Covers D1 batch missing results/id/created_at and major_fallback with category alias + duplicate skip
      batchSpy
        .mockResolvedValueOnce([{ results: undefined }, { results: [] }])
        .mockResolvedValueOnce([
          { results: [
            { raw: JSON.stringify({ name: 'NoId', category: 'Mechanical', status: 'ACTIVE' }) },
            { id: 'b-cat-only', raw: JSON.stringify({ id: 'b-cat-only', name: 'CatOnly', category: 'Mechanical', status: 'ACTIVE' }) },
            { id: 'b-no-maj', raw: JSON.stringify({ id: 'b-no-maj', name: 'NoMaj', status: 'ACTIVE' }) },
          ] },
        ]);
      const sparseBatch = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
        minors: ['EmptyA', 'EmptyB'],
        majors: ['Mechanical'],
        limit: 1,
        storeService: null,
      });
      expect(sparseBatch).toHaveLength(1);
      expect(sparseBatch[0].matchType).toBe('major_fallback');

      // Covers empty minors + empty majors + fallback count logging
      const emptyBoth = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
        minors: [],
        majors: [],
        limit: 5,
        storeService: null,
      });
      expect(emptyBoth).toEqual([]);
    } finally {
      d1Bridge.getD1Binding = origGetD1;
      pool.hasStorage = origHasStorage;
      batchSpy.mockRestore();
    }
  });

  test('storeService.autoAssignVendorsFromDB round-robins across multiple categories in memory fallback', async () => {
    const origHasStorage = pool.hasStorage;
    const origEvaluations = storeService.evaluations;
    const origVendors = storeService.vendors;
    pool.hasStorage = () => false;
    storeService.evaluations = [];
    storeService.vendors = [
      { id: 'v-lat-1', name: 'Lap 1', source: 'procucev_network', status: 'ACTIVE', majorCategory: 'IT', minorCategories: ['Laptop'] },
      { id: 'v-lat-2', name: 'Lap 2', source: 'procucev_network', status: 'ACTIVE', majorCategory: 'IT', minorCategories: ['Laptop'] },
      { id: 'v-tmt-1', name: 'TMT 1', source: 'procucev_network', status: 'ACTIVE', majorCategory: 'Civil Works', minorCategories: ['TMT BARS'], pincode: '560048' },
      { id: 'v-tmt-2', name: 'TMT 2', source: 'procucev_network', status: 'ACTIVE', majorCategory: 'Civil Works', minorCategories: ['TMT BARS'], pincode: '560048' },
    ];
    jest.spyOn(storeService, '_appendRFQAssignmentsDurably').mockImplementation(async (r, additions) => ({
      updatedRFQ: { ...r, assignedVendors: additions },
      committedAdditions: additions,
    }));
    jest.spyOn(storeService, '_persistRFQ').mockReturnValue(true);

    try {
      const rfq = {
        id: 'rfq-m3-rr-mem',
        rfqNumber: 'RFQ-M3-RR',
        sourcingMode: 'mode_3',
        extractedEntities: [
          { majorCategory: 'IT', minorCategory: 'Laptop' },
          { majorCategory: 'Civil Works', minorCategory: 'TMT BARS' },
        ],
        assignedVendors: [],
      };
      const res = await storeService.autoAssignVendorsFromDB(rfq, { deferChasers: true });
      const ids = res.assignedVendors.map((v) => v.id);
      expect(ids).toContain('v-lat-1');
      expect(ids).toContain('v-tmt-1');
    } finally {
      pool.hasStorage = origHasStorage;
      storeService.evaluations = origEvaluations;
      storeService.vendors = origVendors;
    }
  });

  test('Mode 3 email_gateway RFQs cap Procucev vendors at 25 (1 cat), 50 (2 cats), and 50 (3+ cats)', async () => {
    const origHasStorage = pool.hasStorage;
    pool.hasStorage = () => true;
    const rankSpy = jest.spyOn(mode3VendorQueries, 'getMode3RankedPublicVendorsFromDB').mockImplementation(async ({ limit }) =>
      Array.from({ length: limit }, (_, idx) => ({
        id: `em-v-${idx + 1}`,
        name: `Email Net ${idx + 1}`,
        source: 'procucev_network',
        status: 'ACTIVE',
      }))
    );
    jest.spyOn(storeService, '_appendRFQAssignmentsDurably').mockImplementation(async (r, additions) => ({
      updatedRFQ: { ...r, assignedVendors: additions },
      committedAdditions: additions,
    }));
    jest.spyOn(storeService, '_persistRFQ').mockReturnValue(true);

    try {
      const oneCat = await storeService.autoAssignVendorsFromDB({
        id: 'rfq-em-1cat',
        rfqNumber: 'RFQ-EM-1',
        source: 'email_gateway',
        sourcingMode: 'mode_3',
        extractedEntities: [{ majorCategory: 'IT', minorCategory: 'Laptop' }],
        assignedVendors: [],
      }, { deferChasers: true });
      expect(rankSpy).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 25 }));
      expect(oneCat.assignedVendors).toHaveLength(25);

      const twoCats = await storeService.autoAssignVendorsFromDB({
        id: 'rfq-em-2cat',
        rfqNumber: 'RFQ-EM-2',
        source: 'email_gateway',
        sourcingMode: 'mode_3',
        extractedEntities: [
          { majorCategory: 'IT', minorCategory: 'Laptop' },
          { majorCategory: 'Civil Works', minorCategory: 'TMT BARS' },
        ],
        assignedVendors: [],
      }, { deferChasers: true });
      expect(rankSpy).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 50 }));
      expect(twoCats.assignedVendors).toHaveLength(50);

      const threeCats = await storeService.autoAssignVendorsFromDB({
        id: 'rfq-em-3cat',
        rfqNumber: 'RFQ-EM-3',
        source: 'email_gateway',
        sourcingMode: 'mode_3',
        extractedEntities: [
          { majorCategory: 'IT', minorCategory: 'Laptop' },
          { majorCategory: 'Civil Works', minorCategory: 'TMT BARS' },
          { majorCategory: 'Engineering Spares - Electrical', minorCategory: 'Motors' },
        ],
        assignedVendors: [],
      }, { deferChasers: true });
      expect(rankSpy).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 50 }));
      expect(threeCats.assignedVendors).toHaveLength(50);
    } finally {
      pool.hasStorage = origHasStorage;
      rankSpy.mockRestore();
    }
  });

  test('Phase 3 regression: verified synonyms, IT/Hardware vs Mechanical/Hardwares separation, dynamic quotas K=1..5, SQL order, and 4-cat scenario', async () => {
    // 1. Shared normalizer: NBSP -> space, collapse spaces, trim, lowercase
    expect(mode3VendorQueries.normalizeMode3Label('  Engineering\u00A0\u00A0Spares – Mechanical  ')).toBe('engineering spares - mechanical');

    // Verified typos/synonyms ONLY
    expect(mode3VendorQueries.canonicalizeMinorCategory('switchs')).toBe('switches');
    expect(mode3VendorQueries.canonicalizeMinorCategory('road\u00A0trasnport')).toBe('road transport');
    expect(mode3VendorQueries.canonicalizeMinorCategory('blower')).toBe('blowers');
    expect(mode3VendorQueries.canonicalizeMinorCategory('industrial fan')).toBe('industrial fans');
    expect(mode3VendorQueries.canonicalizeMinorCategory('adhesives')).toBe('adhesives & sealants');
    expect(mode3VendorQueries.canonicalizeMinorCategory('moulding machine')).toBe('plastic moulding machine');
    expect(mode3VendorQueries.canonicalizeMinorCategory('ferrous material')).toBe('ferrous material & metals');
    expect(mode3VendorQueries.expandMinorAliasVariants('switches')).toEqual(
      expect.arrayContaining(['switches', 'switchs'])
    );

    // NEVER alias Hardware (IT) with Hardwares (Engineering Spares - Mechanical)
    expect(mode3VendorQueries.canonicalizeMinorCategory('Hardware')).toBe('hardware');
    expect(mode3VendorQueries.canonicalizeMinorCategory('Hardwares')).toBe('hardwares');
    expect(mode3VendorQueries.buildMode3BucketKey('IT', 'Hardware')).not.toBe(
      mode3VendorQueries.buildMode3BucketKey('Engineering Spares - Mechanical', 'Hardwares')
    );

    // 2. Dynamic quotas for K = 1..5 under cap 50
    expect(mode3VendorQueries.computeDynamicCategoryQuotas(1, 50)).toEqual([50]);
    expect(mode3VendorQueries.computeDynamicCategoryQuotas(2, 50)).toEqual([25, 25]);
    expect(mode3VendorQueries.computeDynamicCategoryQuotas(3, 50)).toEqual([17, 17, 16]);
    expect(mode3VendorQueries.computeDynamicCategoryQuotas(4, 50)).toEqual([13, 13, 12, 12]);
    expect(mode3VendorQueries.computeDynamicCategoryQuotas(5, 50)).toEqual([10, 10, 10, 10, 10]);

    // 3. SQL ordering covers (1) Subscribed -> (2) Evaluated >= 0 -> (3) Active -> (4) Nearby -> rating/created_at/id
    const sqlOrder = mode3VendorQueries.buildMode3SqlOrderBy({ pincode: '560066', city: 'Bengaluru', state: 'Karnataka' });
    expect(sqlOrder).toMatch(/evaluationScore/);
    expect(sqlOrder).toMatch(/ACTIVE/);
    expect(sqlOrder).toMatch(/560066%/);
    expect(sqlOrder).toMatch(/560%/);
    expect(sqlOrder).toMatch(/bengaluru/i);
    expect(sqlOrder).toMatch(/karnataka/i);
    expect(sqlOrder).toMatch(/rating/);
    expect(sqlOrder).toMatch(/created_at DESC, id ASC/);
    expect(mode3VendorQueries.buildMode3SqlOrderBy()).not.toMatch(/\b6 ASC\b/);
    expect(mode3VendorQueries.buildMode3SqlOrderBy()).toMatch(/created_at DESC, id ASC/);
    expect(mode3VendorQueries.buildMode3PgOrderBy()).not.toMatch(/\b6 ASC\b/);
    expect(mode3VendorQueries.buildMode3PgOrderBy({ pincode: '560066', city: 'Bengaluru', state: 'Karnataka' })).toMatch(/560066%/);
    expect(mode3VendorQueries.buildMode3PgOrderBy({ pincode: '56' })).toMatch(/56%/);
    expect(mode3VendorQueries.buildMode3PgOrderBy({ pincode: '5' })).toMatch(/5%/);
    expect(mode3VendorQueries.buildMode3SqlOrderBy({ pincode: '56' })).toMatch(/56%/);
    expect(mode3VendorQueries.buildMode3SqlOrderBy({ pincode: '5' })).toMatch(/5%/);

    // 4. Exact regression scenario mirroring the 4-category pincode 560066 screenshot:
    //    IT/Hardware, IT/Laptop, Electrical/Panels, Mechanical/Pipes & Pipe Fittings
    //    plus a separate Mechanical/Hardwares vendor that must NOT leak into IT/Hardware.
    const d1Bridge = require('../src/db/d1Bridge');
    const origGetD1 = d1Bridge.getD1Binding;
    const origHasStorage = pool.hasStorage;
    d1Bridge.getD1Binding = () => ({});
    pool.hasStorage = () => true;
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [] });

    const mkVendor = (id, major, minors, extra = {}) => ({
      id,
      name: id,
      majorCategory: major,
      minorCategories: minors,
      source: 'procucev_network',
      status: 'PENDING EVALUATION',
      rating: 4.0,
      ...extra,
    });

    const panelsVendors = Array.from({ length: 18 }, (_, i) => mkVendor(`panel-${i + 1}`, 'Engineering Spares - Electrical', ['Panels'], { pincode: '560066' }));
    const hardwareVendors = [
      mkVendor('procucev', 'IT', ['Flooring Material', 'Hardware'], { subscriptionPlan: 'select', isSubscribed: true, evaluationScore: 11 }),
      ...Array.from({ length: 14 }, (_, i) => mkVendor(`hw-${i + 1}`, 'IT', ['Hardware'], { pincode: '560066' })),
    ];
    const mechHardwaresVendors = [
      mkVendor('mech-hw-1', 'Engineering Spares - Mechanical', ['Hardwares'], { pincode: '560066', rating: 5.0 }),
    ];
    const laptopVendors = [
      mkVendor('cyz', 'IT', ['Batteries', 'Laptop'], { subscriptionPlan: 'connect', isSubscribed: true }),
      ...Array.from({ length: 14 }, (_, i) => mkVendor(`lap-${i + 1}`, 'IT', ['Laptop'], { pincode: '560066' })),
    ];
    const pipesVendors = Array.from({ length: 14 }, (_, i) => mkVendor(`pipe-${i + 1}`, 'Engineering Spares - Mechanical', ['Pipes & Pipe Fittings'], { pincode: '560066' }));
    const noiseVendors = ['Burners', 'Ceramic Items', 'Consumables', 'Transmissions', 'Software', 'Connectors'].map((cat, i) =>
      mkVendor(`noise-${i + 1}`, 'IT', [cat], { pincode: '560066', rating: 5.0 })
    );

    const batchSpy = jest.spyOn(d1Bridge, 'batchD1').mockImplementation(async (_db, stmts) =>
      stmts.map((s) => {
        let rows = [];
        if (s.params.some((p) => String(p).includes('%hardware%'))) rows = [...hardwareVendors, ...mechHardwaresVendors, ...noiseVendors];
        else if (s.params.some((p) => String(p).includes('%hardwares%'))) rows = [...mechHardwaresVendors, ...hardwareVendors];
        else if (s.params.some((p) => String(p).includes('%laptop%'))) rows = [...laptopVendors, ...noiseVendors];
        else if (s.params.some((p) => String(p).includes('%panels%'))) rows = [...panelsVendors, ...noiseVendors];
        else if (s.params.some((p) => String(p).includes('pipes & pipe fittings'))) rows = [...pipesVendors, ...noiseVendors];
        return {
          results: rows.map((v) => ({ id: v.id, created_at: '2026-01-01T00:00:00Z', raw: JSON.stringify(v) })),
        };
      })
    );

    try {
      const ranked = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
        buckets: [
          { division: 'IT', category: 'Hardware' },
          { division: 'IT', category: 'Hardware' }, // duplicate key deduped
          { division: 'IT', category: 'Laptop' },
          { division: 'Engineering Spares - Electrical', category: 'Panels' },
          { division: 'Engineering Spares - Mechanical', category: 'Pipes & Pipe Fittings' },
          { division: '', category: '' }, // blank skipped
        ],
        pincode: '560066',
        limit: 50,
        storeService: {
          _majorCategoriesForMinors: () => ['IT', 'Engineering Spares - Electrical', 'Engineering Spares - Mechanical'],
          isProcucevVendor: () => true,
        },
      });

      // Exact 50 unique vendors (no silent drop to 49)
      expect(ranked).toHaveLength(50);
      expect(new Set(ranked.map((v) => v.id)).size).toBe(50);

      // Print #1-#12 verification table
      console.log(
        ranked.slice(0, 12).map((v, idx) =>
          `[#${idx + 1} | ${v.id} | ${v.matchedBucketCategory} | ${v.matchedExactCount}/4 | ${v.locationReason} | ${v.matchType}]`
        ).join('\n')
      );

      // Slots #1-#4 contain ALL 4 canonical categories in order before Round 2 starts at #5
      expect(ranked.slice(0, 4).map((v) => v.matchedBucketCategory)).toEqual([
        'Hardware',
        'Laptop',
        'Panels',
        'Pipes & Pipe Fittings',
      ]);

      // Subscribed exact-match vendors lead their category's turn (#1 Hardware = procucev, #2 Laptop = cyz)
      expect(ranked[0].id).toBe('procucev');
      expect(ranked[0].matchedBucketCategory).toBe('Hardware');
      expect(ranked[0].matchedExactCount).toBe(1);
      expect(ranked[0].matchedRfqCategories).toEqual(['Hardware']);
      expect(ranked[1].id).toBe('cyz');
      expect(ranked[1].matchedBucketCategory).toBe('Laptop');
      expect(ranked[1].matchedExactCount).toBe(1);
      expect(ranked[1].matchedRfqCategories).toEqual(['Laptop']);

      // Mechanical/Hardwares must NOT leak into IT/Hardware bucket
      expect(ranked.some((v) => v.id === 'mech-hw-1')).toBe(false);
      // Sibling-major Same PIN noise vendors are completely excluded
      expect(ranked.some((v) => String(v.id).startsWith('noise-'))).toBe(false);
      // Every entry is an exact match (zero major_fallback)
      expect(ranked.every((v) => v.matchType === 'exact')).toBe(true);
      expect(ranked.every((v) => v.matchedExactCount >= 1 && v.matchedExactCount <= 4)).toBe(true);

      // 5. Verify IT/Hardware and Mechanical/Hardwares coexist as distinct buckets when both requested
      const dualHw = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
        buckets: [
          { division: 'IT', category: 'Hardware' },
          { division: 'Engineering Spares - Mechanical', category: 'Hardwares' },
        ],
        pincode: '560066',
        limit: 50,
        storeService: { isProcucevVendor: () => true },
      });
      expect(dualHw.find((v) => v.id === 'procucev')?.matchedBucketCategory).toBe('Hardware');
      expect(dualHw.find((v) => v.id === 'mech-hw-1')?.matchedBucketCategory).toBe('Hardwares');

      // 5b. Verify minors-based division resolution (single caller match & single global match)
      const resolvedSingle = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
        minors: ['Hardware', 'Laptop', ''],
        majors: ['IT'],
        pincode: '560066',
        limit: 10,
        storeService: {
          _majorCategoriesForMinors: (arr) => (arr[0] === 'Hardware' ? ['IT', 'Engineering Spares - Mechanical'] : ['IT']),
          isProcucevVendor: () => true,
        },
      });
      expect(resolvedSingle[0].id).toBe('procucev');

      const resolvedNoCaller = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
        minors: ['Laptop'],
        majors: ['UnrelatedMajor'],
        pincode: '560066',
        limit: 5,
        storeService: {
          _majorCategoriesForMinors: () => ['IT'],
          isProcucevVendor: () => true,
        },
      });
      expect(resolvedNoCaller[0].id).toBe('cyz');

      // Real node:sqlite execution test for buildMode3SqlOrderBy() against actual D1 vendors schema
      const sqliteDb = createD1SqliteDatabase();
      try {
        const orderClause = mode3VendorQueries.buildMode3SqlOrderBy({
          pincode: '560066',
          city: 'Bengaluru',
          state: 'Karnataka',
        });
        const realSql = `SELECT id, created_at, updated_at, raw FROM vendors
          WHERE major_category COLLATE NOCASE IN (?)
            AND (raw LIKE ?)
            AND (source IS NULL OR source NOT IN ('buyer_manual', 'buyer_uploaded', 'buyer_excel', 'historical_purchase_dump'))
            AND json_extract(raw, '$.buyerId') IS NULL
            AND json_extract(raw, '$.buyerAccountId') IS NULL
            AND (status IS NULL OR upper(status) != 'INACTIVE')
          ORDER BY ${orderClause}
          LIMIT ?`;
        const rows = sqliteDb.prepare(realSql).all('IT', '%"hardware%', 10);
        expect(Array.isArray(rows)).toBe(true);
      } finally {
        sqliteDb.close();
      }

      // 5c. Verify zero-exact-match bucket with explicit division uses emptyBucketDivisions fallback
      batchSpy
        .mockResolvedValueOnce([{ results: [] }])
        .mockResolvedValueOnce([{ results: [{ id: 'div-fb-1', created_at: '2026-01-01T00:00:00Z', raw: JSON.stringify(mkVendor('div-fb-1', 'IT', ['Other'])) }] }]);
      const divFallback = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
        buckets: [{ division: 'IT', category: 'NonExistentMinor' }],
        pincode: '560066',
        limit: 5,
        storeService: { isProcucevVendor: () => true },
      });
      expect(divFallback[0]).toMatchObject({ id: 'div-fb-1', matchType: 'major_fallback', matchedExactCount: 0 });

      // 6. Shortfall redistribution: 1 sparse category (3 vendors) + 2 rich categories (30 each) still reaches 50
      const sparse = [
        { category: 'SparseCat', vendors: Array.from({ length: 3 }, (_, i) => ({ id: `sp-${i}`, name: `SP ${i}` })) },
        { category: 'RichA', vendors: Array.from({ length: 30 }, (_, i) => ({ id: `ra-${i}`, name: `RA ${i}` })) },
        { category: 'RichB', vendors: Array.from({ length: 30 }, (_, i) => ({ id: `rb-${i}`, name: `RB ${i}` })) },
      ];
      const filled = mode3VendorQueries.interleaveMode3CategoryBuckets(sparse, { limit: 50, preserveBucketOrder: true });
      expect(filled).toHaveLength(50);
      expect(new Set(filled.map((v) => v.id)).size).toBe(50);
      expect(filled.filter((v) => v.matchedBucketCategory === 'SparseCat')).toHaveLength(3);
    } finally {
      d1Bridge.getD1Binding = origGetD1;
      pool.hasStorage = origHasStorage;
      batchSpy.mockRestore();
    }
  });

  test('covers vendorController buckets JSON parsing and storeService mode3Buckets derivation branches', async () => {
    const vendorController = require('../src/controllers/vendorController');
    const origHasStorage = pool.hasStorage;
    pool.hasStorage = () => true;
    const rankSpy = jest.spyOn(mode3VendorQueries, 'getMode3RankedPublicVendorsFromDB').mockResolvedValue([]);
    const makeRes = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() });
    const next = jest.fn();

    try {
      // 1. Valid buckets JSON array (includes blank category filtered out + missing division)
      await vendorController.getVendors(
        {
          user: { role: 'buyer', email: 'b@x.test' },
          query: {
            page: '1',
            pageSize: '50',
            publicOnly: 'true',
            mode3: 'true',
            majors: 'IT',
            minors: 'Hardware',
            buckets: JSON.stringify([
              { division: 'IT', category: 'Hardware' },
              { category: 'Laptop' },
              { division: 'IT', category: '   ' },
              null,
            ]),
          },
        },
        makeRes(),
        next
      );
      expect(rankSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          buckets: [
            { division: 'IT', category: 'Hardware' },
            { division: '', category: 'Laptop' },
          ],
        })
      );

      // 2. Non-array JSON buckets -> ignored cleanly
      await vendorController.getVendors(
        {
          user: { role: 'buyer', email: 'b@x.test' },
          query: {
            page: '1',
            pageSize: '50',
            publicOnly: 'true',
            mode3: 'true',
            majors: 'IT',
            buckets: JSON.stringify({ division: 'IT', category: 'Hardware' }),
          },
        },
        makeRes(),
        next
      );
      expect(rankSpy).toHaveBeenLastCalledWith(expect.not.objectContaining({ buckets: expect.anything() }));

      // 3. Malformed JSON buckets -> caught safely without 500
      const malformedRes = makeRes();
      await vendorController.getVendors(
        {
          user: { role: 'buyer', email: 'b@x.test' },
          query: {
            page: '1',
            pageSize: '50',
            publicOnly: 'true',
            mode3: 'true',
            majors: 'IT',
            buckets: '{not-valid-json',
          },
        },
        malformedRes,
        next
      );
      expect(malformedRes.status).not.toHaveBeenCalledWith(500);
      expect(next).not.toHaveBeenCalled();

      // 4. Empty buckets JSON array -> ignored cleanly
      await vendorController.getVendors(
        {
          user: { role: 'buyer', email: 'b@x.test' },
          query: {
            page: '1',
            pageSize: '50',
            publicOnly: 'true',
            mode3: 'true',
            majors: 'IT',
            buckets: '   ',
          },
        },
        makeRes(),
        next
      );

      // 5. storeService.autoAssignVendorsFromDB mode3Buckets derivation (majorCategory/minorCategory, category/minor, 'all', blank, duplicate)
      jest.spyOn(storeService, '_appendRFQAssignmentsDurably').mockImplementation(async (r, additions) => ({
        updatedRFQ: { ...r, assignedVendors: additions },
        committedAdditions: additions,
      }));
      jest.spyOn(storeService, '_persistRFQ').mockReturnValue(true);

      await storeService.autoAssignVendorsFromDB(
        {
          id: 'rfq-m3-buckets-cov',
          rfqNumber: 'RFQ-M3-BC',
          sourcingMode: 'mode_3',
          category: 'IT',
          extractedEntities: [
            { majorCategory: 'IT', minorCategory: 'Hardware' },
            { majorCategory: 'IT', minorCategory: 'Hardware' }, // duplicate
            { category: 'Engineering Spares - Mechanical', minor: 'Hardwares' }, // alias field names
            { majorCategory: 'IT', minorCategory: 'all' }, // skipped
            { majorCategory: 'IT', minorCategory: '' }, // skipped
            {}, // blank skipped
          ],
          assignedVendors: [],
        },
        { deferChasers: true }
      );
      expect(rankSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          buckets: [
            { division: 'IT', category: 'Hardware' },
            { division: 'Engineering Spares - Mechanical', category: 'Hardwares' },
          ],
        })
      );

      // 6. storeService.autoAssignVendorsFromDB with non-array extractedEntities
      await storeService.autoAssignVendorsFromDB(
        {
          id: 'rfq-m3-no-ent',
          rfqNumber: 'RFQ-M3-NE2',
          sourcingMode: 'mode_3',
          category: 'IT',
          extractedEntities: null,
          assignedVendors: [],
        },
        { deferChasers: true }
      );
    } finally {
      pool.hasStorage = origHasStorage;
      rankSpy.mockRestore();
    }
  });

  test('SQL json_each pre-LIMIT filter returns all 3 exact IT/Laptop rows regardless of pincode (real node:sqlite)', () => {
    const sqliteDb = createD1SqliteDatabase();
    try {
      const insert = sqliteDb.prepare(
        `INSERT INTO vendors (id, major_category, source, status, created_at, updated_at, raw) VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      // Seed 57 Software rows that only mention "laptop" in name/email/description
      for (let i = 1; i <= 57; i += 1) {
        const raw = JSON.stringify({
          id: `sw-${i}`,
          name: `"Laptop" Software House ${i}`,
          email: `"laptop${i}@soft.test`,
          majorCategory: 'IT',
          minorCategories: ['Software'],
          pincode: '560066',
          status: 'ACTIVE',
          source: 'category_manager_upload',
        });
        insert.run(`sw-${i}`, 'IT', 'category_manager_upload', 'ACTIVE', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', raw);
      }
      // Seed 3 real exact IT/Laptop rows (older timestamps + non-matching pincodes)
      for (let i = 1; i <= 3; i += 1) {
        const raw = JSON.stringify({
          id: `lap-real-${i}`,
          name: `Real Laptop Supplier ${i}`,
          majorCategory: 'IT',
          minorCategories: i === 2 ? ['  Laptop\u00A0'] : ['Laptop'],
          pincode: i === 1 ? '110001' : '400001',
          status: 'ACTIVE',
          source: 'procucev_network',
        });
        insert.run(`lap-real-${i}`, 'IT', 'procucev_network', 'ACTIVE', `2024-01-0${i}T00:00:00Z`, `2024-01-0${i}T00:00:00Z`, raw);
      }

      expect(mode3VendorQueries.escapeLikePattern('50%_off\\deal')).toBe('50\\%\\_off\\\\deal');
      const exactClause = mode3VendorQueries.buildD1ExactCategoryArrayClause('?');
      for (const pin of ['', '560066']) {
        const orderClause = mode3VendorQueries.buildMode3SqlOrderBy({ pincode: pin });
        const sql = `SELECT id, created_at, updated_at, raw FROM vendors
          WHERE major_category COLLATE NOCASE IN (?)
            AND (raw LIKE ? ESCAPE '\\')
            AND ${exactClause}
            AND (source IS NULL OR source NOT IN ('buyer_manual', 'buyer_uploaded', 'buyer_excel', 'historical_purchase_dump'))
            AND json_extract(raw, '$.buyerId') IS NULL
            AND json_extract(raw, '$.buyerAccountId') IS NULL
            AND (status IS NULL OR upper(status) != 'INACTIVE')
          ORDER BY ${orderClause}
          LIMIT 50`;
        const rows = sqliteDb.prepare(sql).all('IT', '%laptop%', 'laptop');
        expect(rows.map((r) => r.id).sort()).toEqual(['lap-real-1', 'lap-real-2', 'lap-real-3']);
      }
    } finally {
      sqliteDb.close();
    }
  });

  test('covers sequential per-bucket pool queries (HTTP D1 / PG parity), K=0/K=60 quotas, and rfq_02 50-exact shortfall fill', async () => {
    expect(mode3VendorQueries.computeDynamicCategoryQuotas(0, 50)).toEqual([]);
    const q60 = mode3VendorQueries.computeDynamicCategoryQuotas(60, 50);
    expect(q60).toHaveLength(60);
    expect(q60.slice(0, 50).every((v) => v === 1)).toBe(true);
    expect(q60.slice(50).every((v) => v === 0)).toBe(true);

    expect(mode3VendorQueries.computePerCategoryLimit(2, 50)).toBe(50);
    expect(mode3VendorQueries.computePerCategoryLimit(10, 50)).toBe(50);
    expect(mode3VendorQueries.computePerCategoryLimit(12, 50)).toBe(25);

    const origHasStorage = pool.hasStorage;
    pool.hasStorage = () => false;
    try {
      expect((await mode3VendorQueries.fetchMinorCategoryBucketsViaPoolSequential(['A'], ['IT'], 10)).size).toBe(0);
      expect((await mode3VendorQueries.fetchMajorFallbackBucketsViaPoolSequential(['IT'], 10)).size).toBe(0);
    } finally {
      pool.hasStorage = origHasStorage;
    }

    pool.hasStorage = () => true;
    const errors = [];
    const querySpy = jest.spyOn(pool, 'query').mockImplementation(async (_sql, _params, opts) => {
      const txt = String(opts?.d1Text || _sql);
      const d1Params = Array.isArray(opts?.d1Params) ? opts.d1Params.map((p) => String(p).toLowerCase()) : [];
      if (d1Params.some((p) => p.includes('cables'))) return { rows: [] };
      if (d1Params.some((p) => p.includes('tmt bars'))) {
        return {
          rows: Array.from({ length: 55 }, (_, i) => ({
            id: `tmt-${i + 1}`,
            created_at: '2026-01-01T00:00:00Z',
            raw: JSON.stringify({
              id: `tmt-${i + 1}`,
              name: `TMT ${i + 1}`,
              majorCategory: 'Civil Works',
              minorCategories: ['TMT BARS'],
              source: 'procucev_network',
              status: 'ACTIVE',
              pincode: '560066',
            }),
          })),
        };
      }
      if (txt.includes('FROM evaluations')) return { rows: [] };
      if (txt.includes('FROM vendors')) return { rows: [] };
      throw new Error('simulated bucket failure');
    });

    try {
      const rfq02 = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
        buckets: [
          { division: 'Engineering Spares - Electrical', category: 'Cables' },
          { division: 'Civil Works', category: 'TMT BARS' },
        ],
        pincode: '560066',
        limit: 50,
        storeService: { isProcucevVendor: () => true },
      });
      expect(rfq02).toHaveLength(50);
      expect(rfq02.every((v) => v.matchType === 'exact')).toBe(true);
      expect(rfq02.every((v) => v.matchedBucketCategory === 'TMT BARS')).toBe(true);

      expect((await mode3VendorQueries.fetchMinorCategoryBucketsViaPoolSequential(['A'], [], 10)).size).toBe(0);
      querySpy.mockResolvedValueOnce({
        rows: [
          { id: 'mf-1', created_at: '2026-03-01T00:00:00Z', raw: '{}' },
          { raw: JSON.stringify({ id: 'mf-2', createdAt: '2026-03-02T00:00:00Z', created_at: '2026-03-02T00:00:00Z' }) },
        ],
      });
      const mfOk = await mode3VendorQueries.fetchMajorFallbackBucketsViaPoolSequential(['', 'IT'], 10, {
        pincode: '560066',
        city: 'Bengaluru',
        state: 'Karnataka',
        bucketErrors: errors,
      });
      expect(mfOk.get('IT')).toHaveLength(2);
      expect(mfOk.get('IT')[0]).toMatchObject({ id: 'mf-1', createdAt: '2026-03-01T00:00:00Z' });

      querySpy.mockResolvedValueOnce({ rows: null });
      expect((await mode3VendorQueries.fetchMajorFallbackBucketsViaPoolSequential(['IT'], 10, { bucketErrors: errors })).get('IT')).toEqual([]);

      querySpy.mockRejectedValueOnce(new Error('major fallback timeout'));
      expect((await mode3VendorQueries.fetchMajorFallbackBucketsViaPoolSequential(['IT'], 10, { bucketErrors: errors })).get('IT')).toEqual([]);

      querySpy.mockResolvedValueOnce({
        rows: [
          { id: 'mi-1', created_at: '2026-03-01T00:00:00Z', raw: '{}' },
          { raw: JSON.stringify({ id: 'mi-2', createdAt: '2026-03-02T00:00:00Z', created_at: '2026-03-02T00:00:00Z' }) },
        ],
      });
      const miOk = await mode3VendorQueries.fetchMinorCategoryBucketsViaPoolSequential(
        [{ key: 'it::ok', division: 'IT', category: 'Laptop', majorFilters: ['IT'] }],
        ['IT'],
        10,
        { pincode: '560066', city: 'Bengaluru', state: 'Karnataka', bucketErrors: errors }
      );
      expect(miOk.get('it::ok')).toHaveLength(2);

      querySpy.mockRejectedValueOnce(new Error('D1 timeout'));
      const errMap = await mode3VendorQueries.fetchMinorCategoryBucketsViaPoolSequential(
        [{ key: 'it::fail', division: 'IT', category: 'FailCat', majorFilters: ['IT'] }, ''],
        ['IT'],
        10,
        { bucketErrors: errors }
      );
      expect(errMap.get('it::fail')).toEqual([]);
      expect(errors.length).toBeGreaterThanOrEqual(2);
    } finally {
      pool.hasStorage = origHasStorage;
      querySpy.mockRestore();
    }
  });

  test('Worker d1Db !== null reads normalized batchD1 { rows } shape and never falls back to merged LIMIT 100 query', async () => {
    const d1Bridge = require('../src/db/d1Bridge');
    const origGetD1 = d1Bridge.getD1Binding;
    const origHasStorage = pool.hasStorage;
    d1Bridge.getD1Binding = () => ({});
    pool.hasStorage = () => true;
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [] });

    const legacyMinorSpy = jest.fn(async () => [
      { id: 'legacy-noise', name: 'Merged Noise', majorCategory: 'Engineering Spares - Electrical', minorCategories: ['Panels'], status: 'ACTIVE' },
    ]);
    const batchSpy = jest.spyOn(d1Bridge, 'batchD1').mockImplementation(async (_db, stmts) =>
      stmts.map((s) => {
        const p = s.params.map((x) => String(x).toLowerCase());
        let rows = [];
        if (p.some((x) => x.includes('hardware'))) {
          rows = [{ id: 'hw-w1', created_at: '2026-01-01T00:00:00Z', raw: JSON.stringify({ id: 'hw-w1', name: 'HW Worker', majorCategory: 'IT', minorCategories: ['Hardware'], status: 'ACTIVE', pincode: '560066' }) }];
        } else if (p.some((x) => x.includes('laptop'))) {
          rows = [{ id: 'lap-w1', created_at: '2026-01-01T00:00:00Z', raw: JSON.stringify({ id: 'lap-w1', name: 'Lap Worker', majorCategory: 'IT', minorCategories: ['Laptop'], status: 'ACTIVE', pincode: '560066' }) }];
        } else if (p.some((x) => x.includes('panels'))) {
          rows = [{ id: 'pan-w1', created_at: '2026-01-01T00:00:00Z', raw: JSON.stringify({ id: 'pan-w1', name: 'Pan Worker', majorCategory: 'Engineering Spares - Electrical', minorCategories: ['Panels'], status: 'ACTIVE', pincode: '560066' }) }];
        } else if (p.some((x) => x.includes('pipes'))) {
          rows = [{ id: 'pip-w1', created_at: '2026-01-01T00:00:00Z', raw: JSON.stringify({ id: 'pip-w1', name: 'Pip Worker', majorCategory: 'Engineering Spares - Mechanical', minorCategories: ['Pipes & Pipe Fittings'], status: 'ACTIVE', pincode: '560066' }) }];
        }
        // Return normalized d1Bridge.batchD1 shape: { rows, rowCount } (NO .results property!)
        return { rows, rowCount: rows.length };
      })
    );

    try {
      const ranked = await mode3VendorQueries.getMode3RankedPublicVendorsFromDB({
        buckets: [
          { division: 'IT', category: 'Hardware' },
          { division: 'IT', category: 'Laptop' },
          { division: 'Engineering Spares - Electrical', category: 'Panels' },
          { division: 'Engineering Spares - Mechanical', category: 'Pipes & Pipe Fittings' },
        ],
        pincode: '560066',
        limit: 50,
        domainQueries: { getPublicVendorsByMinorCategoryFromDB: legacyMinorSpy },
        storeService: { isProcucevVendor: () => true },
      });

      expect(ranked.map((v) => v.id)).toEqual(['hw-w1', 'lap-w1', 'pan-w1', 'pip-w1']);
      expect(ranked.map((v) => v.matchedBucketCategory)).toEqual([
        'Hardware',
        'Laptop',
        'Panels',
        'Pipes & Pipe Fittings',
      ]);
      expect(legacyMinorSpy).not.toHaveBeenCalled();
    } finally {
      d1Bridge.getD1Binding = origGetD1;
      pool.hasStorage = origHasStorage;
      batchSpy.mockRestore();
    }
  });
});
