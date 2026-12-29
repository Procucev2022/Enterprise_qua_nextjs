const {
  isD1Runtime,
  resolveBuyerScope,
  runParallelStatements,
  buildBuyerVendorsCountStatement,
  buildUnpromotedMasterVendorsCountStatement,
  getBuyerVendorSummaryMetricsFromDB,
  getSuppliersRfqMetricsFromDB,
  getBuyerDashboardOverviewFromDB,
  buildSuppliersRfqMetricsFromRows,
  buildOverviewSnapshotFromRows,
  projectRfqObjectToDashboardRow,
  filterInMemoryRfqsForScope,
  isBuyerOwnedRfqEntry,
  isRfqQuotesSealedForBuyer,
} = require('../src/db/buyerDashboardQueries');
const pool = require('../src/db/pool');
const d1Bridge = require('../src/db/d1Bridge');
const { queryCache } = require('../src/db/queryCache');
const domainQueries = require('../src/db/domainQueries');
const vendorStatSnapshotQueries = require('../src/db/vendorStatSnapshotQueries');
const {
  DatabaseSync,
  createD1SqliteDatabase,
  installD1Binding,
} = require('./fixtures/d1SqliteDatabase');

const describeIfSqlite = DatabaseSync ? describe : describe.skip;

describe('buyerDashboardQueries unit tests', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    queryCache.invalidate();
    delete globalThis.__CF_ENV__;
  });

  test('resolveBuyerScope resolves global scope for admin/CM without buyerId filter', async () => {
    const scope = await resolveBuyerScope({ role: 'category_manager', email: 'cm@procucev.com' }, 'all');
    expect(scope.isGlobal).toBe(true);
    expect(scope.scopeKey).toBe('global');

    const filteredScope = await resolveBuyerScope({ role: 'admin', email: 'admin@procucev.com' }, 'buyer-42');
    expect(filteredScope.isGlobal).toBe(false);
    expect(filteredScope.ownerIds).toEqual(['buyer-42']);
    expect(filteredScope.rfqBuyerIds).toEqual(['buyer-42']);
  });

  test('resolveBuyerScope gathers sibling buyer accounts, orgIds, and orgNames', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(domainQueries, 'getBuyerAccountsByEmailFromDB').mockResolvedValue([
      {
        id: 'buyer-acct-1',
        organizationId: 'org-1',
        organizationName: 'Acme Corp',
        corporateEmail: 'buyer@acme.com',
        mobileNumber: '9999900001',
        userId: 'usr-1',
      },
      {
        id: 'buyer-acct-2',
        organizationId: 'org-1',
        organizationName: 'Acme Corp India',
        corporateEmail: 'buyer2@acme.com',
        mobileNumber: '9999900001',
        userId: 'usr-2',
      },
      {
        id: 'other-org-acct',
        organizationId: 'org-other',
        organizationName: 'Other Corp',
        mobileNumber: '9999900001',
      },
      {
        id: 'other-phone-acct',
        organizationId: 'org-1',
        organizationName: 'Phone Mismatch',
        mobileNumber: '8888800002',
      },
    ]);

    const scope = await resolveBuyerScope(
      {
        role: 'buyer',
        email: 'buyer@acme.com',
        sub: 'usr-1',
        mobile: '+91 9999900001',
        orgId: 'org-1',
      },
      '',
      {
        resolveBuyerAccount: async () => ({
          id: 'buyer-acct-1',
          organizationId: 'org-1',
          organizationName: 'Acme Corp',
          corporateEmail: 'buyer@acme.com',
          userId: 'usr-1',
        }),
      }
    );

    expect(scope.isGlobal).toBe(false);
    expect(scope.ownerIds).toEqual(
      expect.arrayContaining(['buyer-acct-1', 'buyer-acct-2', 'org-1', 'buyer@acme.com', 'buyer2@acme.com'])
    );
    expect(scope.orgIds).toEqual(['org-1']);
    expect(scope.orgNames).toEqual(expect.arrayContaining(['acme corp', 'acme corp india']));
  });

  test('resolveBuyerScope ignores stale JWT orgId when persisted buyerAccount carries a different organizationId', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    const scope = await resolveBuyerScope(
      {
        role: 'buyer',
        email: 'muralinaga826@gmail.com',
        sub: 'user-murali',
        orgId: 'org-sudheer-stale-jwt',
        organizationId: 'org-sudheer-stale-jwt',
      },
      '',
      {
        resolveBuyerAccount: async () => ({
          id: 'user-murali',
          organizationId: 'org-murali-isolated',
          organizationName: 'procucev',
          corporateEmail: 'muralinaga826@gmail.com',
          userId: 'user-murali',
        }),
      }
    );

    expect(scope.orgIds).toEqual(['org-murali-isolated']);
    expect(scope.ownerIds).not.toContain('org-sudheer-stale-jwt');

    // Falls back to JWT orgId when the buyer account carries no organizationId
    const fallbackScope = await resolveBuyerScope(
      {
        role: 'buyer',
        email: 'legacy@acme.com',
        sub: 'user-legacy',
        orgId: 'org-legacy-jwt',
      },
      '',
      {
        resolveBuyerAccount: async () => ({
          id: 'user-legacy',
          organizationId: null,
          organizationName: 'Legacy Co',
          corporateEmail: 'legacy@acme.com',
        }),
      }
    );
    expect(fallbackScope.orgIds).toEqual(['org-legacy-jwt']);
  });

  test('resolveBuyerScope survives sibling buyer account lookup failures', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(domainQueries, 'getBuyerAccountsByEmailFromDB').mockRejectedValue(new Error('lookup timeout'));

    const scope = await resolveBuyerScope({ role: 'buyer', email: 'only@acme.com', sub: 'u-9' });
    expect(scope.ownerIds).toEqual(expect.arrayContaining(['u-9', 'only@acme.com']));
    expect(scope.rfqBuyerIds).toContain('u-9');

    // Email-only buyer (no sub/id) falls back to using email in rfqBuyerIds
    const emailOnlyScope = await resolveBuyerScope({ role: 'buyer', email: 'solobuyer@acme.com' });
    expect(emailOnlyScope.rfqBuyerIds).toEqual(['solobuyer@acme.com']);
  });

  test('runParallelStatements executes via Promise.all against pool.query when not on D1', async () => {
    expect(isD1Runtime()).toBe(false);
    expect(await runParallelStatements([])).toEqual([]);

    const querySpy = jest.spyOn(pool, 'query').mockResolvedValue({ rows: [{ ok: 1 }] });
    const out = await runParallelStatements([
      { pgText: 'SELECT 1', pgParams: [], d1Text: 'SELECT 1', d1Params: [] },
      { pgText: 'SELECT 2', pgParams: ['a'], d1Text: 'SELECT $1', d1Params: ['a'] },
    ]);

    expect(querySpy).toHaveBeenCalledTimes(2);
    expect(out).toHaveLength(2);
  });

  test('isBuyerOwnedRfqEntry and isRfqQuotesSealedForBuyer classify ownership and sealed modes accurately', () => {
    expect(isBuyerOwnedRfqEntry(null, 'mode_1')).toBe(true);
    expect(isBuyerOwnedRfqEntry(null, 'mode_2')).toBe(false);
    expect(isBuyerOwnedRfqEntry({ vendorCategory: 'Client List' })).toBe(true);
    expect(isBuyerOwnedRfqEntry({ vendorCategory: 'Procucev Network' })).toBe(false);
    expect(isBuyerOwnedRfqEntry({ isBuyerUploaded: true })).toBe(true);
    expect(isBuyerOwnedRfqEntry({ isBuyerUploaded: false })).toBe(false);
    expect(isBuyerOwnedRfqEntry({ addedByBuyerCompany: 'Acme' })).toBe(true);
    expect(isBuyerOwnedRfqEntry({ source: 'buyer_excel' })).toBe(true);
    expect(isBuyerOwnedRfqEntry({ source: 'self_onboarded' })).toBe(false);
    expect(isBuyerOwnedRfqEntry({}, 'mode_1')).toBe(true);

    expect(isRfqQuotesSealedForBuyer({ sourcing_mode: 'mode_0' })).toBe(true);
    expect(isRfqQuotesSealedForBuyer({ sourcing_mode: 'mode_0', status: 'Closed' })).toBe(false);
    expect(
      isRfqQuotesSealedForBuyer({
        sourcing_mode: 'mode_2',
        status: 'PO_GENERATED',
        po_finalised: 1,
        quotes_hidden: 1,
      })
    ).toBe(false);
    expect(
      isRfqQuotesSealedForBuyer({
        sourcing_mode: 'mode_2',
        status: 'OPEN',
        closing_deadline: new Date(Date.now() + 86_400_000).toISOString(),
        quotes_hidden: 0,
      })
    ).toBe(true);
  });

  test('PG path getBuyerVendorSummaryMetricsFromDB, getSuppliersRfqMetricsFromDB, and getBuyerDashboardOverviewFromDB aggregate, cache, and recover from master errors', async () => {
    jest.spyOn(vendorStatSnapshotQueries, 'getVendorTotals').mockResolvedValue(null);
    jest.spyOn(vendorStatSnapshotQueries, 'getPublicVendorCategoryCounts').mockResolvedValue(null);

    const querySpy = jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
      if (sql.includes('FROM vendor_master_records')) {
        throw new Error('missing master table');
      }
      if (sql.includes('COUNT(DISTINCT id)::int AS total')) {
        return { rows: [{ total: 71 }] };
      }
      if (sql.includes('GROUP BY lower(TRIM(major_category))')) {
        return { rows: [{ category_key: 'fasteners', cnt: 1200 }] };
      }
      if (sql.includes('COUNT(*)::int AS total FROM vendors')) {
        return { rows: [{ total: 633801 }] };
      }
      if (sql.includes('GROUP BY cat')) {
        return { rows: [{ cat: 'Laptops', cnt: 3 }] };
      }
      if (sql.includes('FROM rfqs')) {
        return {
          rows: [
            {
              id: 'rfq-1',
              rfq_number: 'RFQ-001',
              category: 'Laptops',
              status: 'QUOTED',
              sourcing_mode: 'mode_2',
              created_at: new Date(Date.now() - 10 * 86_400_000).toISOString(),
              budget: '500000',
              title: 'Enterprise Laptops',
              division: '',
              po_finalised: 0,
              po_number: null,
              closing_deadline: new Date(Date.now() - 86_400_000).toISOString(),
              quotes_hidden: 0,
              quotes_count: 2,
              quotes_json: JSON.stringify([
                { vendorId: 'v-own', buyerAccountId: 'buyer-1', totalPrice: 400000, createdAt: new Date().toISOString() },
                { vendorId: 'v-net', source: 'procucev_network', totalPrice: 350000, createdAt: new Date().toISOString() },
              ]),
              assigned_vendors_json: JSON.stringify([
                { id: 'v-own', buyerAccountId: 'buyer-1', vendorCategory: 'Client List' },
                { id: 'v-net', vendorCategory: 'Procucev Network' },
              ]),
              follow_up_total_invited: 2,
              follow_up_vendors_json: '[]',
              invited_vendors_json: null,
              empanelled_vendors_count: null,
              procucev_vendor_count: null,
              vendor_ids_json: '[]',
            },
          ],
        };
      }
      return { rows: [] };
    });

    const scope = {
      isGlobal: false,
      ownerIds: ['buyer-1'],
      rfqBuyerIds: ['buyer-1'],
      orgIds: ['org-1'],
      orgNames: ['acme'],
      scopeKey: 'buyer-1|org-1|acme',
    };

    const vendorSummary = await getBuyerVendorSummaryMetricsFromDB(scope);
    expect(vendorSummary.yourVendorsCount).toBe(71);
    expect(vendorSummary.procucevNetworkVendorsCount).toBe(633801);
    expect(vendorSummary.networkCategoryCounts).toEqual({ fasteners: 1200 });

    // Cached second hit avoids hitting DB again
    const callsAfterFirst = querySpy.mock.calls.length;
    await getBuyerVendorSummaryMetricsFromDB(scope);
    expect(querySpy.mock.calls.length).toBe(callsAfterFirst);

    const rfqMetrics = await getSuppliersRfqMetricsFromDB(scope, { dateRange: '7d', category: 'All categories' });
    expect(rfqMetrics.activeRfqsCount).toBe(1);
    expect(rfqMetrics.yourVendorsInvited).toBe(1);
    expect(rfqMetrics.procucevVendorsInvited).toBe(1);
    expect(rfqMetrics.yourQuotesReceived).toBe(1);
    expect(rfqMetrics.procucevQuotesSourced).toBe(1);

    const overview = await getBuyerDashboardOverviewFromDB(scope, { dateRange: '7d', category: 'Laptops' });
    expect(overview.snapshot.activeRfqs).toBe(1);
    expect(overview.categoryOptions).toEqual(['Laptops']);

    // Empty scope short-circuit
    const emptyScope = { isGlobal: false, ownerIds: [], rfqBuyerIds: [], orgIds: [], orgNames: [], scopeKey: 'empty' };
    expect(buildBuyerVendorsCountStatement(emptyScope)).toBeNull();
    expect(buildUnpromotedMasterVendorsCountStatement([])).toBeNull();
    expect((await getSuppliersRfqMetricsFromDB(emptyScope)).activeRfqsCount).toBe(0);
    expect((await getBuyerDashboardOverviewFromDB(emptyScope)).snapshot.activeRfqs).toBe(0);

    // Global scope fallback when snapshot tables are empty
    const globalSummary = await getBuyerVendorSummaryMetricsFromDB({
      isGlobal: true,
      ownerIds: [],
      rfqBuyerIds: [],
      orgIds: [],
      orgNames: [],
      scopeKey: 'global',
    });
    expect(globalSummary.yourVendorsCount).toBe(633801);
    expect(globalSummary.networkCategoryCounts).toEqual({ fasteners: 1200 });

    // Non-master error should rethrow cleanly
    querySpy.mockRejectedValue(new Error('fatal connection drop'));
    await expect(
      getBuyerVendorSummaryMetricsFromDB({ ...scope, scopeKey: 'rethrow-case' })
    ).rejects.toThrow('fatal connection drop');

    // Global scope with filters + canonical page edge cases (empty scope, status filters, master error recovery)
    const filteredGlobal = await (async () => {
      querySpy.mockResolvedValue({ rows: [{ total: 4, inactive_count: 1 }] });
      return getBuyerVendorSummaryMetricsFromDB(
        { isGlobal: true, ownerIds: [], rfqBuyerIds: [], orgIds: [], orgNames: [], scopeKey: 'global-filtered' },
        { status: 'PREFERRED', category: 'IT', search: 'Acme' }
      );
    })();
    expect(filteredGlobal.yourVendorsCount).toBe(4);
    expect(filteredGlobal.yourVendorsActiveCount).toBe(3);

    const { getCanonicalBuyerUploadedVendorsPageFromDB } = require('../src/db/buyerDashboardQueries');
    expect(await getCanonicalBuyerUploadedVendorsPageFromDB(emptyScope)).toEqual({
      rows: [],
      total: 0,
      activeCount: 0,
      inactiveCount: 0,
    });

    querySpy.mockImplementation(async (sql) => {
      if (String(sql).includes('FROM vendor_master_records')) {
        throw new Error('vendor_master_records unavailable');
      }
      if (String(sql).includes('inactive_count')) {
        return { rows: [{ total: 1, inactive_count: 0 }] };
      }
      return {
        rows: [
          {
            id: 'v-fallback-parse',
            status: 'ACTIVE',
            source: 'buyer_uploaded',
            major_category: 'IT',
            created_at: '2026-12-01T00:00:00.000Z',
            updated_at: '2026-12-01T00:00:00.000Z',
            raw: JSON.stringify({ name: 'Fallback Parsed Vendor', tempPassword: 'secret' }),
          },
        ],
      };
    });
    const canonicalRecovered = await getCanonicalBuyerUploadedVendorsPageFromDB(scope, {
      status: 'CONDITIONAL',
      search: 'Fallback',
    });
    expect(canonicalRecovered.rows).toHaveLength(1);
    expect(canonicalRecovered.rows[0].tempPassword).toBeUndefined();
    const canonicalActive = await getCanonicalBuyerUploadedVendorsPageFromDB(scope, { status: 'ACTIVE', skipCount: true });
    expect(canonicalActive.rows).toHaveLength(1);

    // Master row mapping branches + duplicate own row deduplication + fatal error rethrow + global canonical page
    querySpy.mockImplementation(async (sql) => {
      if (String(sql).includes('FROM vendor_master_records')) {
        return {
          rows: [
            {
              id: 'vmr-inactive-meta',
              organization_id: 'org-1',
              vendor_code: 'VC-001',
              company_name: '',
              email: '',
              rating: '4.2',
              created_at: '2026-12-01T00:00:00.000Z',
              updated_at: '2026-12-02T00:00:00.000Z',
              raw: JSON.stringify({
                majorCategory: 'NA',
                clientMappedCategories: ['Pipes'],
                status: 'INACTIVE',
                previousStatus: 'ACTIVE',
                disabledAt: '2026-12-02T00:00:00.000Z',
                disabledBy: 'buyer@acme.test',
                gstNumber: '29AABCT1234F1Z5',
                country: 'India',
                factoryAddress: 'Plot 12, Peenya',
                website: 'https://vendor.example.com',
                contactDesignation: 'Director',
                products: ['Seamless Pipes'],
                panNumber: 'AABCT1234F',
                msme: 'UDYAM-KA-01-0001234',
                annualTurnover: '₹15 Cr',
                latestRatingRevision: { newRating: 4.4 },
              }),
            },
            {
              id: 'vmr-inactive-bare',
              organization_id: 'org-1',
              vendor_code: 'VC-002',
              company_name: 'Bare Inactive Co',
              email: 'bare@sup.test',
              created_at: '2026-12-02T00:00:00.000Z',
              updated_at: '2026-12-02T00:00:00.000Z',
              raw: JSON.stringify({
                status: 'INACTIVE',
              }),
            },
            {
              id: 'vmr-eval-req',
              organization_id: 'org-1',
              company_name: '',
              email: 'eval@sup.test',
              rating: '',
              created_at: '2026-12-03T00:00:00.000Z',
              updated_at: '2026-12-03T00:00:00.000Z',
              raw: JSON.stringify({
                evaluationRequested: true,
                minorCategories: ['Valves'],
              }),
            },
            {
              id: 'vmr-pref',
              organization_id: 'org-1',
              vendor_code: '',
              company_name: '',
              email: '',
              created_at: '',
              updated_at: '',
              raw: JSON.stringify({
                status: 'PREFERRED ENTERPRISE SUPPLIER',
                minorCategories: ['Motors'],
              }),
            },
          ],
        };
      }
      if (String(sql).includes('inactive_count')) {
        return { rows: [{ total: 2, inactive_count: 1 }] };
      }
      return {
        rows: [
          {
            id: 'v-dup',
            status: 'ACTIVE',
            source: 'buyer_uploaded',
            major_category: 'IT',
            created_at: '2026-12-04T00:00:00.000Z',
            updated_at: '2026-12-04T00:00:00.000Z',
            raw: JSON.stringify({ id: 'v-dup', name: 'Dup Row' }),
          },
          {
            id: 'v-dup',
            raw: JSON.stringify({ id: 'v-dup', name: 'Dup Row Second' }),
          },
        ],
      };
    });
    const fullPage = await getCanonicalBuyerUploadedVendorsPageFromDB(scope, { limit: 10, offset: 0 });
    expect(fullPage.rows.length).toBe(5);
    expect(fullPage.rows.some((r) => r.status === 'PENDING EVALUATION')).toBe(true);
    expect(fullPage.rows.some((r) => r.previousStatus === 'ACTIVE')).toBe(true);
    expect(fullPage.rows.some((r) => r.website === 'https://vendor.example.com' && r.pan === 'AABCT1234F')).toBe(true);

    const globalPage = await getCanonicalBuyerUploadedVendorsPageFromDB(
      { isGlobal: true, ownerIds: [], rfqBuyerIds: [], orgIds: [], orgNames: [], scopeKey: 'global-p' },
      { skipCount: true }
    );
    expect(globalPage.rows).toHaveLength(1);

    querySpy.mockRejectedValueOnce(new Error('core vendors failure'));
    await expect(
      getCanonicalBuyerUploadedVendorsPageFromDB(
        { isGlobal: true, ownerIds: [], rfqBuyerIds: [], orgIds: [], orgNames: [], scopeKey: 'global-err' },
        { skipCount: true }
      )
    ).rejects.toThrow('core vendors failure');

    // Summary error rethrows when no unpromotedMaster statement was skipped (line 694)
    querySpy.mockRejectedValueOnce(new Error('global summary fatal'));
    await expect(
      getBuyerVendorSummaryMetricsFromDB(
        { isGlobal: true, ownerIds: [], rfqBuyerIds: [], orgIds: [], orgNames: [], scopeKey: 'global-sum-err' },
        { status: 'ACTIVE' }
      )
    ).rejects.toThrow('global summary fatal');

    // Fallback JSON parser when domainQueries.parseVendorRaw is temporarily absent (lines 969-972)
    const domainQueries = require('../src/db/domainQueries');
    const origParseVendorRaw = domainQueries.parseVendorRaw;
    domainQueries.parseVendorRaw = null;
    try {
      querySpy.mockResolvedValueOnce({
        rows: [
          { id: 'v-bad-json', raw: 'not-json' },
          { id: 'v-ok-fallback', raw: JSON.stringify({ id: 'v-ok-fallback', name: 'Ok', tempPassword: 'x' }) },
        ],
      });
      const fallbackParsed = await getCanonicalBuyerUploadedVendorsPageFromDB(
        { isGlobal: true, ownerIds: [], rfqBuyerIds: [], orgIds: [], orgNames: [], scopeKey: 'global-parse-fallback' },
        { skipCount: true }
      );
      expect(fallbackParsed.rows).toHaveLength(1);
      expect(fallbackParsed.rows[0].tempPassword).toBeUndefined();
    } finally {
      domainQueries.parseVendorRaw = origParseVendorRaw;
    }
  });

  test('in-memory helpers project and filter RFQ objects consistently', async () => {
    const rfqs = [
      {
        id: 'r1',
        rfqNumber: 'RFQ-101',
        category: 'IT',
        status: 'OPEN',
        sourcingMode: 'mode_2',
        buyerAccountId: 'acct-1',
        createdAt: '2026-12-01T00:00:00.000Z',
        assignedVendors: [{ id: 'v1', buyerId: 'acct-1' }],
        quotes: [],
      },
      {
        id: 'r2',
        rfqNumber: 'RFQ-102',
        category: 'Logistics',
        status: 'CANCELLED',
        buyerId: 'acct-1',
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'r3',
        rfqNumber: 'RFQ-103',
        category: 'IT',
        status: 'OPEN',
        sharedBuyerAccountIds: ['acct-1'],
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    const filtered = filterInMemoryRfqsForScope(
      rfqs,
      { isGlobal: false, rfqBuyerIds: ['acct-1'] },
      { excludeCancelled: true, category: 'IT' }
    );
    expect(filtered.map((r) => r.id)).toEqual(['r1', 'r3']);

    const projected = filtered.map(projectRfqObjectToDashboardRow);
    const metrics = buildSuppliersRfqMetricsFromRows(projected);
    expect(metrics.activeRfqsCount).toBe(2);
    expect(metrics.yourVendorsInvited).toBe(1);

    const overview = buildOverviewSnapshotFromRows(projected, [{ cat: 'IT', cnt: 2 }]);
    expect(overview.snapshot.activeRfqs).toBe(2);
    expect(overview.categoryOptions).toEqual(['IT']);

    // Cover malformed JSON, string invited entries, empanelled counts, vendorIds fallback,
    // PO Generated cycle time, >14d aging, invalid created_at, upcoming 48h deadline, and 5+ categories
    const edgeNow = Date.now();
    const edgeRows = [
      {
        id: 'e1',
        rfq_number: 'RFQ-E1',
        category: 'Valves',
        status: 'PO Generated',
        sourcing_mode: 'mode_1',
        created_at: '2026-01-15',
        updated_at: '2026-01-20',
        target_delivery_date: new Date(edgeNow + 24 * 3600000).toISOString(),
        budget: 200000,
        quotes_json: '{bad-json',
        invited_vendors_json: JSON.stringify(['v-str', 'v-str', { id: 'v2', buyerId: 'b1' }]),
      },
      {
        id: 'e2',
        rfq_number: 'RFQ-E2',
        category: 'Pumps',
        status: 'OPEN',
        sourcing_mode: 'mode_2',
        created_at: new Date(edgeNow - 20 * 86400000).toISOString(),
        target_delivery_date: new Date(edgeNow + 5 * 86400000).toISOString(),
        empanelled_vendors_count: 2,
        procucev_vendor_count: 3,
        quotes_json: [],
      },
      {
        id: 'e3',
        rfq_number: 'RFQ-E3',
        category: 'Pipes',
        status: 'ACTIVE',
        sourcing_mode: 'mode_1',
        created_at: 'invalid-date',
        follow_up_vendors_json: JSON.stringify([{ id: 'v-fu', source: 'buyer_manual' }]),
        quotes_json: [],
      },
      {
        id: 'e4',
        rfq_number: 'RFQ-E4',
        category: 'Cables',
        status: 'ACTIVE',
        sourcing_mode: 'mode_1',
        created_at: new Date(edgeNow - 5 * 86400000).toISOString(),
        vendor_ids_json: JSON.stringify(['va', 'vb']),
        quotes_json: [],
      },
      {
        id: 'e5',
        rfq_number: 'RFQ-E5',
        category: 'Motors',
        status: 'ACTIVE',
        sourcing_mode: 'mode_2',
        created_at: new Date(edgeNow - 10 * 86400000).toISOString(),
        quotes_json: [],
      },
    ];
    const edgeSuppliers = buildSuppliersRfqMetricsFromRows(edgeRows);
    expect(edgeSuppliers.yourVendorsInvited).toBe(7);
    expect(edgeSuppliers.procucevVendorsInvited).toBe(3);

    const edgeOverview = buildOverviewSnapshotFromRows(edgeRows, []);
    expect(edgeOverview.snapshot.deadlinesNext48h).toBe(1);
    expect(edgeOverview.snapshot.avgCycleTimeDays).toBe(5);
    expect(edgeOverview.snapshot.categories.length).toBe(4);
    expect(edgeOverview.snapshot.agingBuckets.find((b) => b.id === 'age-15-plus').count).toBeGreaterThanOrEqual(2);

    // Additional fallback branches: Parsing status, AI Recommended, zero-price / invalid quotes,
    // all-own L1 quotes, and mixed quote amount fields (subtotal / amount)
    const extraOverview = buildOverviewSnapshotFromRows(
      [
        {
          id: 'x1',
          rfq_number: 'RFQ-X1',
          category: '',
          status: 'Parsing',
          sourcing_mode: 'mode_1',
          created_at: new Date(edgeNow - 5 * 86400000).toISOString(),
          quotes_count: 1,
          quotes_json: JSON.stringify([{ vendorId: 'vo', subtotal: 50000 }]),
        },
        {
          id: 'x2',
          rfq_number: 'RFQ-X2',
          category: 'Logistics',
          status: 'AI Recommended',
          sourcing_mode: 'mode_2',
          created_at: new Date(edgeNow - 9 * 86400000).toISOString(),
          updated_at: null,
          quotes_json: JSON.stringify([
            { vendorId: 'vo2', buyerAccountId: 'b1', amount: 100000 },
            { vendorId: 'vo3', buyerAccountId: 'b1', totalPrice: 0 },
          ]),
        },
        {
          id: 'x3',
          rfq_number: 'RFQ-X3',
          category: 'Logistics',
          status: 'Closed',
          sourcing_mode: 'mode_2',
          created_at: new Date(edgeNow - 5 * 86400000).toISOString(),
          updated_at: new Date(edgeNow - 2 * 86400000).toISOString(),
          quotes_json: JSON.stringify([
            { vendorId: 'vn1', source: 'procucev_network', totalPrice: 80000 },
            { vendorId: 'vn2', source: 'procucev_network', totalPrice: 90000 },
            { vendorId: 'vn3', source: 'procucev_network', totalPrice: 120000 },
          ]),
        },
      ],
      [{ cat: '' }, { cat: 'Logistics' }]
    );
    expect(extraOverview.snapshot.readyCount).toBe(1);
    expect(extraOverview.snapshot.singleSourceRfqs).toBe(1);
    expect(extraOverview.categoryOptions).toEqual(['Logistics']);

    // Cover nullish/non-array fallbacks, sealed quotes, quotes_hidden, and mixed sourcing defaults
    const nullishRows = [
      {
        id: 'n1',
        rfq_number: null,
        title: '',
        category: null,
        division: 'Facilities',
        status: null,
        sourcing_mode: null,
        created_at: new Date().toISOString(),
        quotes_hidden: 1,
        quotes_count: 2,
        quotes_json: '{"notAnArray":true}',
        assigned_vendors_json: JSON.stringify([{ email: 'own@corp.com', isOwnVendor: true }, {}]),
        follow_up_total_invited: 0,
        follow_up_responded_count: 1,
      },
      {
        id: 'n2',
        rfq_number: 'RFQ-N2',
        title: null,
        category: 'Facilities',
        status: 'Closed',
        sourcing_mode: 'mode_2',
        created_at: null,
        quotes_hidden: 'true',
        po_finalised: 'true',
        quotes_json: JSON.stringify([null, { vendorName: 'Only Name' }]),
        invited_vendors_json: JSON.stringify([]),
        vendor_ids_json: null,
      },
      {
        id: 'n3',
        rfq_number: 'RFQ-N3',
        category: 'Facilities',
        status: 'OPEN',
        sourcing_mode: 'mode_0',
        created_at: new Date(Date.now() - 86400000).toISOString(),
        quotes_json: JSON.stringify([{ vendorId: 'v1', totalPrice: 5000 }]),
      },
    ];
    const nullishSuppliers = buildSuppliersRfqMetricsFromRows(nullishRows);
    expect(nullishSuppliers.activeRfqsCount).toBe(3);
    const nullishOverview = buildOverviewSnapshotFromRows(nullishRows, null);
    expect(nullishOverview.snapshot.activeRfqs).toBe(3);
    expect(nullishOverview.categoryOptions).toEqual([]);

    // Cached global overview + global suppliers calls
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [] });
    const gScope = { isGlobal: true, ownerIds: [], rfqBuyerIds: [], orgIds: [], orgNames: [], scopeKey: 'global' };
    const g1 = await getBuyerDashboardOverviewFromDB(gScope, { dateRange: 'all', category: 'All' });
    const g2 = await getBuyerDashboardOverviewFromDB(gScope, { dateRange: 'all', category: 'All' });
    expect(g1).toEqual(g2);
    const s1 = await getSuppliersRfqMetricsFromDB(gScope, { dateRange: 'all', category: 'All' });
    const s2 = await getSuppliersRfqMetricsFromDB(gScope, { dateRange: 'all', category: 'All' });
    expect(s1).toEqual(s2);
  });

  test('covers snapshot fallback edge cases, date formatting branches, and in-memory projection defaults', async () => {
    // Empty buyer object -> fallback 'empty' scopeKey & default options
    const bareScope = await resolveBuyerScope({ role: 'buyer' });
    expect(bareScope.scopeKey).toBe('empty');

    // Non-snapshot DB fallback when getVendorTotals returns empty fields
    jest.spyOn(vendorStatSnapshotQueries, 'getVendorTotals').mockResolvedValueOnce({}).mockResolvedValueOnce({ networkSuppliers: 500 });
    jest.spyOn(vendorStatSnapshotQueries, 'getPublicVendorCategoryCounts').mockResolvedValue({ '': 0, bolts: 0, nuts: 4 });
    jest.spyOn(pool, 'query').mockResolvedValue({});
    const snap1 = await getBuyerVendorSummaryMetricsFromDB({ isGlobal: true, ownerIds: [], rfqBuyerIds: [], orgIds: [], orgNames: [], scopeKey: 'snap-edge-1' });
    expect(snap1.procucevNetworkVendorsCount).toBe(0);
    const snap2 = await getBuyerVendorSummaryMetricsFromDB({ isGlobal: true, ownerIds: [], rfqBuyerIds: [], orgIds: [], orgNames: [], scopeKey: 'snap-edge-2' });
    expect(snap2.procucevNetworkVendorsCount).toBe(500);

    // Date formatting branches inside priceSpreadRows (null date, invalid date, date-only string)
    const spreadEdge = buildOverviewSnapshotFromRows([
      { id: 'd1', rfq_number: 'R1', status: 'Closed', created_at: null, quotes_json: JSON.stringify([{ vendorId: 'v1', totalPrice: 100 }]) },
      { id: 'd2', rfq_number: 'R2', status: 'Closed', created_at: 'not-a-date', quotes_json: JSON.stringify([{ vendorId: 'v1', totalPrice: 100 }]) },
      { id: 'd3', rfq_number: 'R3', status: 'Closed', created_at: '2026-12-01', quotes_json: JSON.stringify([{ vendorId: 'v1', totalPrice: 100 }]) },
    ], []);
    expect(spreadEdge.snapshot.priceSpreadRows.map((r) => r.createdDate)).toEqual(['—', '—', '01 Dec 2026']);

    // Default arguments & full branch coverage for filterInMemoryRfqsForScope and projectRfqObjectToDashboardRow
    expect(filterInMemoryRfqsForScope()).toEqual([]);
    const mixedRfqs = [
      null,
      {
        id: 'full-1',
        buyerId: 'b-1',
        estimatedValue: 250000,
        deadline: '2026-12-20',
        division: 'Electrical',
        poFinalised: true,
        poNumber: 'PO-9',
        quotesHidden: true,
        quotesCount: 2,
        followUpData: { totalInvited: 3, vendors: [{ id: 'v1' }] },
        assignedVendors: [{ id: 'v2' }],
        invitedVendors: [{ id: 'v3' }],
        empanelledVendorsCount: 1,
        procucevVendorCount: 2,
        vendorIds: ['v1', 'v2', 'v3'],
      },
      { id: 'miss-1', buyerAccountId: 'other', sharedBuyerAccountIds: ['someone-else'], category: 'Other' },
      { id: 'shared-1', sharedBuyerAccountIds: ['b-1'], category: 'Electrical' },
    ];
    const matched = filterInMemoryRfqsForScope(mixedRfqs, { isGlobal: false, rfqBuyerIds: ['b-1'] }, { category: 'Electrical' });
    expect(matched.map((r) => r.id)).toEqual(['full-1', 'shared-1']);
    const projectedFull = projectRfqObjectToDashboardRow(matched[0]);
    expect(projectedFull.budget).toBe(250000);
    expect(projectedFull.po_finalised).toBe(1);
    expect(projectedFull.quotes_hidden).toBe(1);
    const projectedMin = projectRfqObjectToDashboardRow({ id: 'min-1' });
    expect(projectedMin.rfq_number).toBe('min-1');
  });
});

describeIfSqlite('D1 SQLite real schema EXPLAIN QUERY PLAN & truth verification', () => {
  test('dashboard SQL queries hit indexes (no SCAN vendors/rfqs) and count all 71 buyer vendors', async () => {
    const db = createD1SqliteDatabase();
    const statements = installD1Binding(db);

    try {
      expect(isD1Runtime()).toBe(true);

      const insertVendor = db.prepare(
        `INSERT INTO vendors (id, major_category, status, source, email, created_at, raw)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );

      // 69 active + 2 inactive buyer vendors across buyerId, buyerAccountId, buyerEmail, addedByBuyerCompany (70)
      // plus 1 unpromoted vendor_master_record = 71 total!
      for (let i = 1; i <= 70; i += 1) {
        const status = i > 68 ? 'INACTIVE' : 'ACTIVE';
        const raw = {
          id: `bv-${i}`,
          name: `Buyer Vendor ${i}`,
          status,
          category: 'Laptops',
          source: 'buyer_uploaded',
          ...(i <= 25 ? { buyerId: 'buyer-acct-71' } : {}),
          ...(i > 25 && i <= 50 ? { buyerAccountId: 'buyer-acct-71' } : {}),
          ...(i > 50 && i <= 60 ? { buyerEmail: 'sudheer@procucev.com' } : {}),
          ...(i > 60 ? { addedByBuyerCompany: 'Procucev Tech', organizationId: 'org-71' } : {}),
        };
        insertVendor.run(
          `bv-${i}`,
          'Laptops',
          status,
          'buyer_uploaded',
          `bv${i}@example.com`,
          '2026-12-01T00:00:00.000Z',
          JSON.stringify(raw)
        );
      }

      // Public network vendors
      for (let i = 1; i <= 5; i += 1) {
        const raw = {
          id: `pub-${i}`,
          name: `Network Vendor ${i}`,
          status: 'ACTIVE',
          majorCategory: 'Packaging',
          source: 'procucev_network',
        };
        insertVendor.run(
          `pub-${i}`,
          'Packaging',
          'ACTIVE',
          'procucev_network',
          `pub${i}@network.com`,
          '2026-12-01T00:00:00.000Z',
          JSON.stringify(raw)
        );
      }

      db.prepare(
        `INSERT INTO vendor_ingestion_sessions (id, organization_id, status, vendor_master_row_count)
         VALUES (?, ?, ?, ?)`
      ).run('sess-1', 'org-71', 'CONFIRMED', 1);

      db.prepare(
        `INSERT INTO vendor_master_records (id, session_id, organization_id, company_name, email)
         VALUES (?, ?, ?, ?, ?)`
      ).run('vmr-71', 'sess-1', 'org-71', 'Unpromoted Supplier 71', 'vmr71@example.com');

      // Seed RFQs for buyer-acct-71
      const insertRfq = db.prepare(
        `INSERT INTO rfqs (id, rfq_number, category, status, sourcing_mode, created_at, raw)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      insertRfq.run(
        'rfq-sql-1',
        'RFQ-901',
        'Laptops',
        'OPEN',
        'mode_2',
        '2026-12-10T00:00:00.000Z',
        JSON.stringify({
          id: 'rfq-sql-1',
          rfqNumber: 'RFQ-901',
          title: 'Corporate Laptops',
          category: 'Laptops',
          status: 'OPEN',
          sourcingMode: 'mode_2',
          buyerAccountId: 'buyer-acct-71',
          budget: 1200000,
          createdAt: '2026-12-10T00:00:00.000Z',
          closingDeadline: '2026-12-01T00:00:00.000Z',
          assignedVendors: [
            { id: 'bv-1', buyerId: 'buyer-acct-71', vendorCategory: 'Client List' },
            { id: 'pub-1', vendorCategory: 'Procucev Network' },
            { id: 'pub-2', vendorCategory: 'Procucev Network' },
          ],
          quotes: [
            { vendorId: 'bv-1', buyerId: 'buyer-acct-71', totalPrice: 950000, createdAt: '2026-12-10T05:00:00.000Z' },
            { vendorId: 'pub-1', source: 'procucev_network', totalPrice: 880000, createdAt: '2026-12-10T07:00:00.000Z' },
          ],
        })
      );

      jest.spyOn(vendorStatSnapshotQueries, 'getVendorTotals').mockResolvedValue({
        publicActive: 633801,
        buyerUploaded: 71,
        cutoffDate: '2026-12-15',
      });
      jest.spyOn(vendorStatSnapshotQueries, 'getPublicVendorCategoryCounts').mockResolvedValue({
        packaging: 633801,
      });

      const scope = {
        isGlobal: false,
        ownerIds: ['buyer-acct-71', 'sudheer@procucev.com', 'org-71'],
        rfqBuyerIds: ['buyer-acct-71', 'org-71'],
        orgIds: ['org-71'],
        orgNames: ['procucev tech'],
        scopeKey: 'buyer-acct-71|org-71|procucev tech',
      };

      const vendorSummary = await getBuyerVendorSummaryMetricsFromDB(scope);
      expect(vendorSummary.yourVendorsCount).toBe(71);
      expect(vendorSummary.procucevNetworkVendorsCount).toBe(633801);

      const suppliersRfqs = await getSuppliersRfqMetricsFromDB(scope, { dateRange: '7d', category: 'All categories' });
      expect(suppliersRfqs.activeRfqsCount).toBe(1);
      expect(suppliersRfqs.yourVendorsInvited).toBe(1);
      expect(suppliersRfqs.procucevVendorsInvited).toBe(2);
      expect(suppliersRfqs.yourQuotesReceived).toBe(1);
      expect(suppliersRfqs.procucevQuotesSourced).toBe(1);

      const overview = await getBuyerDashboardOverviewFromDB(scope, { dateRange: '7d', category: 'All categories' });
      expect(overview.snapshot.activeRfqs).toBe(1);
      expect(overview.categoryOptions).toEqual(['Laptops']);

      // Audit every executed EXPLAIN QUERY PLAN for zero unindexed table scans on vendors / rfqs
      expect(statements.length).toBeGreaterThanOrEqual(4);
      for (const stmt of statements) {
        const joinedPlan = stmt.plan.join(' | ');
        expect(joinedPlan).not.toMatch(/\bSCAN vendors\b/i);
        expect(joinedPlan).not.toMatch(/\bSCAN rfqs\b/i);
        expect(joinedPlan).toMatch(/USING.*INDEX/i);
      }
    } finally {
      delete globalThis.__CF_ENV__;
      d1Bridge.getD1Binding();
      db.close();
    }
  });

  test('D1 SQLite: deduplicates duplicate unpromoted vendor_master_records by email and isolates colliding company name signups', async () => {
    const { getCanonicalBuyerUploadedVendorsPageFromDB } = require('../src/db/buyerDashboardQueries');
    const { listUploadHistory } = require('../src/db/vendorUploadHistoryQueries');
    const db = createD1SqliteDatabase();
    const statements = installD1Binding(db);

    try {
      const now = '2026-11-14 13:36:11';
      db.prepare(`INSERT INTO organization (uuid, organization_name, email, created_ts, last_modified_ts) VALUES (?, ?, ?, ?, ?)`).run(
        'org-sudheer', 'Procucev', 'sudheer.kangala@procucev.com', now, now
      );
      db.prepare(`INSERT INTO organization (uuid, organization_name, email, created_ts, last_modified_ts) VALUES (?, ?, ?, ?, ?)`).run(
        'org-murali-isolated', 'procucev', 'muralinaga826@gmail.com', '2026-12-28T05:42:05.885Z', '2026-12-28T05:42:05.885Z'
      );
      db.prepare(
        `INSERT INTO vendor_ingestion_sessions
           (id, organization_id, created_by_email, status, vendor_master_file_name, vendor_master_row_count, po_file_name, po_row_count, matched_vendor_count, unmatched_vendor_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run('vis-procucev-1', 'org-sudheer', 'sudheer.kangala@procucev.com', 'AI_COMPLETED', 'Vendor List - Copy.csv', 30, 'PO tested data.csv', 17, 9, 21, now, now);

      // 1 promoted vendor in `vendors` (should be excluded from unpromoted master query)
      db.prepare(`INSERT INTO vendors (id, email, status, source, created_at, updated_at, raw) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
        'v-promoted-1', 'promoted@procucev.com', 'ACTIVE', 'vendor_master_ingestion', now, now,
        JSON.stringify({ id: 'v-promoted-1', name: 'Promoted Co', email: 'promoted@procucev.com', buyerId: 'ba-sudheer', buyerAccountId: 'ba-sudheer', organizationId: 'org-sudheer' })
      );
      // 1 promoted row + 9 duplicate email pairs (18 rows) in vendor_master_records
      db.prepare(
        `INSERT INTO vendor_master_records (id, session_id, organization_id, vendor_code, company_name, email, source_row_number, created_at, updated_at, raw)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run('vmr-prom', 'vis-procucev-1', 'org-sudheer', '1', 'Promoted Co', 'promoted@procucev.com', 1, now, now, JSON.stringify({}));

      const names = ['yyy', 'zzz', 'abc', 'cde', 'efg', 'hij', 'klm', 'nop', 'qrs'];
      names.forEach((n, idx) => {
        db.prepare(
          `INSERT INTO vendor_master_records (id, session_id, organization_id, vendor_code, company_name, email, source_row_number, created_at, updated_at, raw)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(`vmr-${n}-a`, 'vis-procucev-1', 'org-sudheer', String(idx + 4), n, `${n}@procucev.com`, idx * 2 + 2, now, now, JSON.stringify({}));
        db.prepare(
          `INSERT INTO vendor_master_records (id, session_id, organization_id, vendor_code, company_name, email, source_row_number, created_at, updated_at, raw)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(`vmr-${n}-b`, 'vis-procucev-1', 'org-sudheer', `${n}@procucev.com`, n, `${n}@procucev.com`, idx * 2 + 3, now, now, JSON.stringify({}));
      });

      // Sudheer sees 1 promoted + 9 deduplicated unpromoted = 10 total (not 19!)
      const sudheerScope = {
        isGlobal: false,
        ownerIds: ['ba-sudheer', 'org-sudheer', 'sudheer.kangala@procucev.com'],
        rfqBuyerIds: ['ba-sudheer', 'org-sudheer'],
        orgIds: ['org-sudheer'],
        orgNames: ['procucev'],
        scopeKey: 'ba-sudheer|org-sudheer|procucev',
      };
      const sudheerPage = await getCanonicalBuyerUploadedVendorsPageFromDB(sudheerScope, { limit: 50, offset: 0 });
      expect(sudheerPage.total).toBe(10);
      expect(sudheerPage.rows).toHaveLength(10);

      const sudheerHistory = await listUploadHistory({
        ownerKeys: ['ba-sudheer', 'sudheer.kangala@procucev.com'],
        buyerIds: ['ba-sudheer'],
        orgIds: ['org-sudheer'],
      });
      expect(sudheerHistory.map((h) => h.fileName)).toEqual(['Vendor List - Copy.csv', 'PO tested data.csv']);

      // Isolated new signup entering "Procucev" gets 0 vendors & 0 upload history rows
      const isolatedScope = {
        isGlobal: false,
        ownerIds: ['user-murali', 'org-murali-isolated', 'muralinaga826@gmail.com'],
        rfqBuyerIds: ['user-murali', 'org-murali-isolated'],
        orgIds: ['org-murali-isolated'],
        orgNames: ['procucev'],
        scopeKey: 'user-murali|org-murali-isolated|procucev',
      };
      const isolatedPage = await getCanonicalBuyerUploadedVendorsPageFromDB(isolatedScope, { limit: 50, offset: 0 });
      expect(isolatedPage.total).toBe(0);
      expect(isolatedPage.rows).toHaveLength(0);

      const isolatedHistory = await listUploadHistory({
        ownerKeys: ['user-murali', 'muralinaga826@gmail.com'],
        buyerIds: ['user-murali'],
        orgIds: ['org-murali-isolated'],
      });
      expect(isolatedHistory).toEqual([]);

      for (const stmt of statements) {
        const joinedPlan = stmt.plan.join(' | ');
        expect(joinedPlan).not.toMatch(/\bSCAN vendors\b/i);
      }
    } finally {
      delete globalThis.__CF_ENV__;
      d1Bridge.getD1Binding();
      db.close();
    }
  });

  test('E2E D1 + PG parity: brand-new buyers registering via authService.registerUser with "Procucev" or "v0 deep coverage buyer" get isolated orgs, 0 vendors, and 0 upload history', async () => {
    const authService = require('../src/services/authService');
    const vendorController = require('../src/controllers/vendorController');
    const vendorUploadHistoryController = require('../src/controllers/vendorUploadHistoryController');
    const { buildBuyerVendorsFilterParts, buildUnpromotedMasterVendorsFilterParts } = require('../src/db/buyerDashboardQueries');
    const db = createD1SqliteDatabase();
    installD1Binding(db);

    try {
      const now = '2026-11-14 13:36:11';
      const roleBuyerUuid = db.prepare(`SELECT uuid FROM role WHERE role_name = 'ClientInitiator' LIMIT 1`).get()?.uuid || 'role-buyer';
      const orgTypeBuyerUuid = db.prepare(`SELECT uuid FROM org_types WHERE type_name = 'CLIENT' LIMIT 1`).get()?.uuid || 'orgtype-buyer';
      const statusActiveUuid = db.prepare(`SELECT uuid FROM master_status WHERE status = 'ACTIVE' LIMIT 1`).get()?.uuid || 'status-active';
      expect(roleBuyerUuid).toBeTruthy();
      expect(orgTypeBuyerUuid).toBeTruthy();
      expect(statusActiveUuid).toBeTruthy();

      // Seed existing "Procucev" org + Sudheer buyer + vendors + duplicated unpromoted master records + upload session
      db.prepare(`INSERT INTO organization (uuid, organization_name, email, org_type_uuid, created_ts, last_modified_ts) VALUES (?, ?, ?, ?, ?, ?)`).run(
        'org-sudheer-e2e', 'Procucev', 'sudheer.kangala@procucev.com', orgTypeBuyerUuid, now, now
      );
      db.prepare(`INSERT INTO buyer_accounts (id, corporate_email, status, is_active, created_at, updated_at, raw) VALUES (?, ?, 'ACTIVE', 1, ?, ?, ?)`).run(
        'ba-sudheer-e2e', 'sudheer.kangala@procucev.com', now, now,
        JSON.stringify({ id: 'ba-sudheer-e2e', corporateEmail: 'sudheer.kangala@procucev.com', organizationId: 'org-sudheer-e2e', organizationName: 'Procucev' })
      );
      db.prepare(`INSERT INTO vendors (id, email, status, source, created_at, updated_at, raw) VALUES (?, ?, 'ACTIVE', 'buyer_manual', ?, ?, ?)`).run(
        'v-sudheer-own', 'own@procucev.com', now, now,
        JSON.stringify({ id: 'v-sudheer-own', name: 'Own Co', email: 'own@procucev.com', buyerId: 'ba-sudheer-e2e', buyerAccountId: 'ba-sudheer-e2e', organizationId: 'org-sudheer-e2e', source: 'buyer_manual' })
      );
      // Legacy unowned "v0 deep coverage buyer" rows (buyerId=NULL, buyerAccountId=NULL, organizationId=NULL)
      db.prepare(`INSERT INTO vendors (id, email, status, source, created_at, updated_at, raw) VALUES (?, ?, 'ACTIVE', 'buyer_uploaded', ?, ?, ?)`).run(
        'v-legacy-null-org', 'legacy@v0.test', now, now,
        JSON.stringify({ id: 'v-legacy-null-org', name: 'Legacy Unowned Co', email: 'legacy@v0.test', addedByBuyerCompany: 'v0 deep coverage buyer', source: 'buyer_uploaded' })
      );
      db.prepare(
        `INSERT INTO vendor_ingestion_sessions
           (id, organization_id, created_by_email, status, vendor_master_file_name, vendor_master_row_count, po_file_name, po_row_count, matched_vendor_count, unmatched_vendor_count, created_at, updated_at)
         VALUES (?, ?, ?, 'AI_COMPLETED', ?, 30, ?, 17, 9, 21, ?, ?)`
      ).run('vis-e2e-1', 'org-sudheer-e2e', 'sudheer.kangala@procucev.com', 'Vendor List - Copy.csv', 'PO tested data.csv', now, now);

      const names = ['yyy', 'zzz', 'abc', 'cde', 'efg', 'hij', 'klm', 'nop', 'qrs'];
      names.forEach((n, idx) => {
        db.prepare(`INSERT INTO vendor_master_records (id, session_id, organization_id, vendor_code, company_name, email, source_row_number, created_at, updated_at, raw) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          `vmr-e2e-${n}-1`, 'vis-e2e-1', 'org-sudheer-e2e', String(idx + 4), n, `${n}@procucev.com`, idx * 2 + 1, now, now, '{}'
        );
        db.prepare(`INSERT INTO vendor_master_records (id, session_id, organization_id, vendor_code, company_name, email, source_row_number, created_at, updated_at, raw) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          `vmr-e2e-${n}-2`, 'vis-e2e-1', 'org-sudheer-e2e', `${n}@procucev.com`, n, `${n}@procucev.com`, idx * 2 + 2, now, now, '{}'
        );
      });

      // Register two brand-new buyers via authService.registerUser using colliding company names
      const regProcucev = await authService.registerUser({
        name: 'New Procucev Signup',
        email: 'newbuyer.procucev@gmail.com',
        password: 'Password@123',
        mobile: '9876500001',
        role: 'buyer',
        orgName: 'Procucev',
      }, '127.0.0.1');
      const regLegacy = await authService.registerUser({
        name: 'New V0 Signup',
        email: 'newbuyer.v0@gmail.com',
        password: 'Password@123',
        mobile: '9876500002',
        role: 'buyer',
        orgName: 'v0 deep coverage buyer',
      }, '127.0.0.1');

      expect(regProcucev.success).toBe(true);
      expect(regLegacy.success).toBe(true);
      expect(regProcucev.user.orgId).not.toBe('org-sudheer-e2e');
      expect(regLegacy.user.orgId).not.toBe('org-sudheer-e2e');
      expect(regProcucev.user.orgId).not.toBe(regLegacy.user.orgId);

      // Original Sudheer org remains untouched
      const sudheerOrg = db.prepare(`SELECT email FROM organization WHERE uuid = 'org-sudheer-e2e'`).get();
      expect(sudheerOrg.email).toBe('sudheer.kangala@procucev.com');

      const runController = async (handler, req) => {
        const res = {
          statusCode: 200,
          headers: {},
          body: null,
          set(k, v) { this.headers[k] = v; },
          status(code) { this.statusCode = code; return this; },
          json(payload) { this.body = payload; return this; },
        };
        await handler(req, res, (err) => { if (err) throw err; });
        return res;
      };

      // Both new buyers see 0 vendors and 0 upload history entries
      for (const newUser of [regProcucev.user, regLegacy.user]) {
        const vendorRes = await runController(vendorController.getVendors, {
          user: { sub: newUser.id, id: newUser.id, email: newUser.email, role: 'buyer', orgId: newUser.orgId, orgName: newUser.orgName },
          query: { page: '1', pageSize: '50', buyerUploadedOnly: 'true' },
        });
        expect(vendorRes.body.success).toBe(true);
        expect(vendorRes.body.data).toEqual([]);
        expect(vendorRes.body.counts.total).toBe(0);

        const histRes = await runController(vendorUploadHistoryController.getUploadHistory, {
          user: { sub: newUser.id, id: newUser.id, email: newUser.email, role: 'buyer', orgId: newUser.orgId, orgName: newUser.orgName },
          query: {},
        });
        expect(histRes.body.success).toBe(true);
        expect(histRes.body.data).toEqual([]);
      }

      // Existing Sudheer buyer still sees 1 own + 9 deduplicated master = 10 vendors and both CSV uploads
      const sudheerVendorRes = await runController(vendorController.getVendors, {
        user: { sub: 'ba-sudheer-e2e', id: 'ba-sudheer-e2e', email: 'sudheer.kangala@procucev.com', role: 'buyer', orgId: 'org-sudheer-e2e', orgName: 'Procucev' },
        query: { page: '1', pageSize: '50', buyerUploadedOnly: 'true' },
      });
      expect(sudheerVendorRes.body.counts.total).toBe(10);
      expect(sudheerVendorRes.body.data).toHaveLength(10);

      const sudheerHistRes = await runController(vendorUploadHistoryController.getUploadHistory, {
        user: { sub: 'ba-sudheer-e2e', id: 'ba-sudheer-e2e', email: 'sudheer.kangala@procucev.com', role: 'buyer', orgId: 'org-sudheer-e2e', orgName: 'Procucev' },
        query: {},
      });
      expect(sudheerHistRes.body.data.map((b) => b.fileName)).toEqual(['Vendor List - Copy.csv', 'PO tested data.csv']);

      // PG SQL parity check: addedByBuyerCompany requires organizationId IN (...) and never allows NULL organizationId
      const pgParts = buildBuyerVendorsFilterParts({
        isGlobal: false,
        ownerIds: [regProcucev.user.id],
        orgIds: [regProcucev.user.orgId],
        orgNames: ['procucev'],
      });
      expect(pgParts.pgWhere).toContain("raw->>'organizationId' IN");
      expect(pgParts.pgWhere).not.toContain("raw->>'organizationId' IS NULL");
      const pgMasterParts = buildUnpromotedMasterVendorsFilterParts([regProcucev.user.orgId]);
      expect(pgMasterParts.pgWhere).toContain('NULLS LAST');
    } finally {
      delete globalThis.__CF_ENV__;
      d1Bridge.getD1Binding();
      db.close();
    }
  });
});
