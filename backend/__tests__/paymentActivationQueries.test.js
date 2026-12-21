const pool = require('../src/db/pool');
const d1Bridge = require('../src/db/d1Bridge');
const paymentActivationQueries = require('../src/db/paymentActivationQueries');

const linkFixture = (overrides = {}) => ({
  id: 'payment-link-1',
  payerType: 'vendor',
  vendorId: 'vendor-1',
  planId: 'connect',
  billingDuration: null,
  zohoPaymentLinkId: 'zoho-link-1',
  activated: false,
  status: 'active',
  ...overrides,
});

describe('paymentActivationQueries', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(pool.queryCache, 'invalidate');
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
  });

  afterEach(() => jest.restoreAllMocks());

  test('parses persisted JSON and rejects corrupt stored rows with a typed cause', () => {
    expect(paymentActivationQueries.parseRaw('{"id":"p1"}')).toEqual({ id: 'p1' });
    expect(paymentActivationQueries.parseRaw('[]')).toEqual({});
    expect(paymentActivationQueries.parseRaw([])).toEqual({});
    expect(() => paymentActivationQueries.parseRaw('{bad')).toThrow(expect.objectContaining({
      code: 'INVALID_PERSISTED_RECORD',
      cause: expect.any(Error),
    }));
  });

  test('builds buyer and vendor entitlements without losing plan-specific values', () => {
    expect(paymentActivationQueries.payerConfig(linkFixture({ payerType: 'buyer', buyerAccountId: 'buyer-1' })))
      .toEqual({ table: 'buyer_accounts', id: 'buyer-1', cacheTag: 'buyer_accounts', payerType: 'buyer' });
    expect(paymentActivationQueries.payerConfig(linkFixture({ payerType: 'buyer', buyerAccountId: null })))
      .toMatchObject({ table: 'buyer_accounts', id: null, payerType: 'buyer' });
    expect(paymentActivationQueries.payerConfig(linkFixture()))
      .toEqual({ table: 'vendors', id: 'vendor-1', cacheTag: 'vendors', payerType: 'vendor' });
    expect(paymentActivationQueries.updatedPayer({ id: 'buyer-1', remainingFreeRFQs: 0 }, linkFixture({
      payerType: 'buyer', buyerAccountId: 'buyer-1', planId: 'free_trial', billingDuration: 'monthly',
    }))).toMatchObject({ subscriptionPlan: 'free_trial', mode: 'Mode 0', subscriptionMode: 'mode_0', sourcingMode: 'mode_0', billingDuration: 'monthly', remainingFreeRFQs: 5 });
    expect(paymentActivationQueries.updatedPayer({ id: 'vendor-1', rfqDownloadsUsed: 8 }, linkFixture()))
      .toMatchObject({ subscriptionPlan: 'connect', mode: 'Connect Model', subscriptionMode: 'connect', rfqDownloadsUsed: 0 });
    expect(paymentActivationQueries.updatedPayer({ id: 'buyer-1', billingDuration: 'annual' }, linkFixture({
      payerType: 'buyer', buyerAccountId: 'buyer-1', planId: 'version_1', billingDuration: null,
    }))).toEqual({
      id: 'buyer-1',
      billingDuration: 'annual',
      subscriptionPlan: 'version_1',
      mode: 'Mode 1',
      subscriptionMode: 'mode_1',
      sourcingMode: 'mode_1',
    });
    expect(paymentActivationQueries.updatedPayer({ id: 'buyer-1', mode: 'Mode 2', subscriptionMode: 'mode_2', sourcingMode: 'mode_2' }, linkFixture({
      payerType: 'buyer', buyerAccountId: 'buyer-1', planId: 'version_3', billingDuration: '12_month',
    }))).toEqual({
      id: 'buyer-1',
      subscriptionPlan: 'version_3',
      mode: 'Mode 3',
      subscriptionMode: 'mode_3',
      sourcingMode: 'mode_3',
      billingDuration: '12_month',
    });
    expect(paymentActivationQueries.updatedPayer({ id: 'buyer-1' }, linkFixture({
      payerType: 'buyer', buyerAccountId: 'buyer-1', planId: 'custom_unknown_plan',
    }))).toEqual({ id: 'buyer-1', subscriptionPlan: 'custom_unknown_plan' });
    expect(paymentActivationQueries.updatedLink(linkFixture(), null, true)).toMatchObject({ status: 'PAID', activated: true });
  });

  test('builds D1 statements with scoped ownership and an activation guard', () => {
    const buyerLink = linkFixture({ payerType: 'buyer', buyerAccountId: 'buyer-1', planId: 'free_trial', billingDuration: 'annual' });
    const buyer = paymentActivationQueries.buyerUpdateStatement(buyerLink, paymentActivationQueries.payerConfig(buyerLink));
    const vendorLink = linkFixture();
    const vendor = paymentActivationQueries.vendorUpdateStatement(vendorLink, paymentActivationQueries.payerConfig(vendorLink));
    const payment = paymentActivationQueries.paymentLinkUpdateStatement(vendorLink, paymentActivationQueries.payerConfig(vendorLink), { event: 'paid' });
    const buyerPayment = paymentActivationQueries.paymentLinkUpdateStatement(buyerLink, paymentActivationQueries.payerConfig(buyerLink), null);

    expect(buyer.text).toContain("json_set(raw, '$.subscriptionPlan', $4, '$.billingDuration', $5, '$.remainingFreeRFQs', $6, '$.mode', $7, '$.subscriptionMode', $8, '$.sourcingMode', $9), mode = $7, subscription_mode = $8");
    expect(buyer.params.slice(3)).toEqual(['free_trial', 'annual', 5, 'Mode 0', 'mode_0', 'mode_0']);
    expect(buyer.text).toContain("json_extract(raw, '$.activated')");
    expect(vendor.text).toContain("'$.rfqDownloadsUsed', CASE");
    expect(vendor.text).toContain("mode = $5, subscription_mode = $6");
    expect(vendor.params.slice(3)).toEqual(['connect', 'Connect Model', 'connect']);
    const unknownBuyerLink = linkFixture({ payerType: 'buyer', buyerAccountId: 'buyer-1', planId: 'unknown_plan' });
    const unknownBuyer = paymentActivationQueries.buyerUpdateStatement(unknownBuyerLink, paymentActivationQueries.payerConfig(unknownBuyerLink));
    expect(unknownBuyer.text).not.toContain('subscription_mode =');
    const unknownVendorLink = linkFixture({ planId: 'unknown_plan' });
    const unknownVendor = paymentActivationQueries.vendorUpdateStatement(unknownVendorLink, paymentActivationQueries.payerConfig(unknownVendorLink));
    expect(unknownVendor.text).not.toContain('subscription_mode =');
    expect(paymentActivationQueries.identityModeSyncStatements(unknownBuyerLink, paymentActivationQueries.payerConfig(unknownBuyerLink), {})).toEqual([]);
    const vendorWithUserOnly = paymentActivationQueries.identityModeSyncStatements(
      vendorLink,
      paymentActivationQueries.payerConfig(vendorLink),
      { userId: 'u-vendor-1' }
    );
    expect(vendorWithUserOnly).toHaveLength(1);
    expect(vendorWithUserOnly[0].text).toContain('UPDATE "user"');
    expect(vendorWithUserOnly[0].text).toContain('WHERE uuid = $6');
    expect(payment.text).toContain("json_extract(raw, '$.activated')");
    expect(payment.params[3]).toBe('{"event":"paid"}');
    expect(buyerPayment.text).toContain('buyer_account_id = $2');
    expect(buyerPayment.params[3]).toBe('null');
  });

  test('commits vendor plan, link activation, and quota reset in one PostgreSQL transaction', async () => {
    const link = linkFixture();
    const payer = { id: 'vendor-1', name: 'Vendor One', rfqDownloadsUsed: 5 };
    const savedPayer = { ...payer, subscriptionPlan: 'connect', rfqDownloadsUsed: 0 };
    const savedLink = { ...link, status: 'PAID', activated: true, rawResponse: { event: 'paid' } };
    const client = {
      query: jest.fn()
        .mockResolvedValueOnce({ rows: [{ raw: link }] })
        .mockResolvedValueOnce({ rows: [{ raw: payer }] })
        .mockResolvedValueOnce({ rows: [{ raw: savedPayer }] })
        .mockResolvedValueOnce({ rows: [{ raw: savedLink }] })
        .mockResolvedValueOnce({ rows: [] }),
    };
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback(client));

    const result = await paymentActivationQueries.activatePaymentLinkSubscriptionInDB({
      paymentLinkId: link.id,
      rawResponse: { event: 'paid' },
    });

    expect(result).toMatchObject({ activated: true, replayed: false, payerType: 'vendor', payer: savedPayer, link: savedLink });
    expect(client.query).toHaveBeenCalledTimes(5);
    expect(client.query.mock.calls[0][0]).toContain('FOR UPDATE');
    expect(client.query.mock.calls[1][0]).toContain('FROM vendors');
    expect(client.query.mock.calls[2][0]).toContain('UPDATE vendors');
    expect(client.query.mock.calls[2][0]).toContain('mode = $3, subscription_mode = $4');
    expect(client.query.mock.calls[3][0]).toContain('UPDATE payment_links');
    expect(client.query.mock.calls[4][0]).toContain('INSERT INTO vendor_credit_transactions');
    expect(pool.queryCache.invalidate).toHaveBeenCalledWith('payment_links');
    expect(pool.queryCache.invalidate).toHaveBeenCalledWith('vendors');
    expect(pool.queryCache.invalidate).toHaveBeenCalledWith('user');
    expect(pool.queryCache.invalidate).toHaveBeenCalledWith('organization');
  });

  test('syncs buyer mode columns across buyer_accounts, organization, and user in PostgreSQL', async () => {
    const link = linkFixture({ payerType: 'buyer', buyerAccountId: 'org-buyer-1', vendorId: null, planId: 'version_3', billingDuration: '12_month' });
    const existingBuyer = { id: 'org-buyer-1', organizationId: 'org-buyer-1', userId: 'u-1', subscriptionPlan: 'version_2', mode: 'Mode 2', subscriptionMode: 'mode_2' };
    const savedBuyer = { ...existingBuyer, subscriptionPlan: 'version_3', mode: 'Mode 3', subscriptionMode: 'mode_3', sourcingMode: 'mode_3', billingDuration: '12_month' };
    const savedLink = { ...link, status: 'PAID', activated: true };
    const client = {
      query: jest.fn()
        .mockResolvedValueOnce({ rows: [{ raw: link }] })
        .mockResolvedValueOnce({ rows: [{ raw: existingBuyer }] })
        .mockResolvedValueOnce({ rows: [{ raw: savedBuyer }] })
        .mockResolvedValueOnce({ rows: [{ raw: savedLink }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] }),
    };
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback(client));

    const result = await paymentActivationQueries.activatePaymentLinkSubscriptionInDB({
      paymentLinkId: link.id,
      rawResponse: { event: 'paid' },
    });

    expect(result).toMatchObject({ activated: true, payerType: 'buyer', payer: savedBuyer });
    expect(client.query.mock.calls[2][1].slice(2)).toEqual(['Mode 3', 'mode_3']);
    expect(client.query.mock.calls[4][0]).toContain('UPDATE organization');
    expect(client.query.mock.calls[4][1]).toEqual(['org-buyer-1', 'Mode 3', 'mode_3']);
    expect(client.query.mock.calls[5][0]).toContain('UPDATE "user"');
    expect(client.query.mock.calls[5][1]).toEqual(['org-buyer-1', 'Mode 3', 'mode_3']);

    // Also covers vendor with userId only (no organizationId) and unknown planId in PostgreSQL
    const userOnlyVendorLink = linkFixture({ id: 'pl-user-only', planId: 'connect' });
    const userOnlyVendor = { id: 'vendor-1', userId: 'u-v1', subscriptionPlan: 'premium' };
    client.query
      .mockResolvedValueOnce({ rows: [{ raw: userOnlyVendorLink }] })
      .mockResolvedValueOnce({ rows: [{ raw: userOnlyVendor }] })
      .mockResolvedValueOnce({ rows: [{ raw: { ...userOnlyVendor, subscriptionPlan: 'connect' } }] })
      .mockResolvedValueOnce({ rows: [{ raw: { ...userOnlyVendorLink, status: 'PAID', activated: true } }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    await paymentActivationQueries.activateInPostgres(userOnlyVendorLink.id, { event: 'paid' });
    expect(client.query.mock.calls[10][0]).toContain('WHERE uuid = $1');

    const unknownLink = linkFixture({ id: 'pl-unk', payerType: 'buyer', buyerAccountId: 'b-unk', vendorId: null, planId: 'custom_plan' });
    client.query
      .mockResolvedValueOnce({ rows: [{ raw: unknownLink }] })
      .mockResolvedValueOnce({ rows: [{ raw: { id: 'b-unk' } }] })
      .mockResolvedValueOnce({ rows: [{ raw: { id: 'b-unk', subscriptionPlan: 'custom_plan' } }] })
      .mockResolvedValueOnce({ rows: [{ raw: { ...unknownLink, status: 'PAID', activated: true } }] });
    await paymentActivationQueries.activateInPostgres(unknownLink.id, { event: 'paid' });
    expect(client.query.mock.calls[14][0]).not.toContain('subscription_mode =');
  });

  test('returns the existing subscription for an already activated PostgreSQL payment link', async () => {
    const link = linkFixture({ activated: true, status: 'PAID' });
    const payer = { id: 'vendor-1', subscriptionPlan: 'connect' };
    const client = {
      query: jest.fn()
        .mockResolvedValueOnce({ rows: [{ raw: link }] })
        .mockResolvedValueOnce({ rows: [{ raw: payer }] }),
    };
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback(client));

    await expect(paymentActivationQueries.activateInPostgres(link.id, {})).resolves.toMatchObject({
      activated: false,
      replayed: true,
      link,
      payer,
    });
    expect(client.query).toHaveBeenCalledTimes(2);
  });

  test('does not activate PostgreSQL links without a payer or persisted owner', async () => {
    const noPayerLink = linkFixture({ vendorId: null });
    const missingOwnerLink = linkFixture({ id: 'missing-owner-link' });
    const client = { query: jest.fn() };
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback(client));
    client.query.mockResolvedValueOnce({ rows: [{ raw: noPayerLink }] });
    await expect(paymentActivationQueries.activateInPostgres(noPayerLink.id, {})).rejects.toMatchObject({
      code: 'PAYMENT_ACTIVATION_CONFLICT',
      statusCode: 409,
    });
    client.query.mockResolvedValueOnce({ rows: [{ raw: missingOwnerLink }] }).mockResolvedValueOnce({ rows: [] });
    await expect(paymentActivationQueries.activateInPostgres(missingOwnerLink.id, {})).rejects.toMatchObject({
      code: 'PAYMENT_OWNER_NOT_FOUND',
      statusCode: 409,
    });
    client.query.mockResolvedValueOnce({ rows: [] });
    await expect(paymentActivationQueries.activateInPostgres('unknown-link', {})).resolves.toBeNull();
  });

  test('rolls back PostgreSQL activation when either row does not return its committed state', async () => {
    const link = linkFixture();
    const payer = { id: 'vendor-1', name: 'Vendor One' };
    const client = {
      query: jest.fn()
        .mockResolvedValueOnce({ rows: [{ raw: link }] })
        .mockResolvedValueOnce({ rows: [{ raw: payer }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] }),
    };
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback(client));

    await expect(paymentActivationQueries.activateInPostgres(link.id, {})).rejects.toThrow(
      'Payment activation transaction did not persist both rows.'
    );
    expect(client.query).toHaveBeenCalledTimes(4);
  });

  test('runs D1 activation as one guarded batch and returns persisted rows', async () => {
    const binding = { batch: jest.fn() };
    const link = linkFixture();
    const payer = { id: 'vendor-1', name: 'Vendor One', subscriptionPlan: 'connect', rfqDownloadsUsed: 0 };
    const savedLink = { ...link, status: 'PAID', activated: true, rawResponse: { event: 'paid' } };
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(binding);
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [{ raw: link }] });
    jest.spyOn(d1Bridge, 'batchD1').mockResolvedValue([
      { rows: [{ raw: payer }], rowCount: 1 },
      { rows: [], rowCount: 1 },
      { rows: [{ raw: savedLink }], rowCount: 1 },
      { rows: [{ raw: savedLink }], rowCount: 1 },
      { rows: [{ raw: payer }], rowCount: 1 },
    ]);
    jest.spyOn(pool.queryAuditor, 'auditQuery');

    const result = await paymentActivationQueries.activatePaymentLinkSubscriptionInDB({ paymentLinkId: link.id, rawResponse: { event: 'paid' } });

    expect(result).toMatchObject({ activated: true, replayed: false, payerType: 'vendor', payer, link: savedLink });
    expect(d1Bridge.batchD1).toHaveBeenCalledTimes(1);
    expect(d1Bridge.batchD1.mock.calls[0][1]).toHaveLength(5);
    expect(pool.queryAuditor.auditQuery).toHaveBeenCalled();
    expect(pool.queryCache.invalidate).toHaveBeenCalledWith('payment_links');
  });

  test('activates a buyer in D1, syncs mode across buyer_accounts, organization, and user, and invalidates caches', async () => {
    const binding = {};
    const link = linkFixture({ payerType: 'buyer', buyerAccountId: 'buyer-1', vendorId: null, planId: 'version_3', billingDuration: '12_month' });
    const existingBuyer = { id: 'buyer-1', organizationId: 'org-1', userId: 'u-1', subscriptionPlan: 'version_2', mode: 'Mode 2', subscriptionMode: 'mode_2' };
    const payer = { id: 'buyer-1', organizationId: 'org-1', userId: 'u-1', subscriptionPlan: 'version_3', mode: 'Mode 3', subscriptionMode: 'mode_3', sourcingMode: 'mode_3' };
    const savedLink = { ...link, status: 'PAID', activated: true };
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(binding);
    jest.spyOn(pool, 'query')
      .mockResolvedValueOnce({ rows: [{ raw: link }] })
      .mockResolvedValueOnce({ rows: [{ raw: existingBuyer }] });
    jest.spyOn(d1Bridge, 'batchD1').mockResolvedValue([
      { rows: [{ raw: payer }], rowCount: 1 },
      { rows: [], rowCount: 1 },
      { rows: [], rowCount: 1 },
      { rows: [{ raw: savedLink }], rowCount: 1 },
      { rows: [{ raw: savedLink }], rowCount: 1 },
      { rows: [{ raw: payer }], rowCount: 1 },
    ]);
    jest.spyOn(pool.queryAuditor, 'auditQuery');

    await expect(paymentActivationQueries.activatePaymentLinkSubscriptionInDB({ paymentLinkId: link.id, rawResponse: null }))
      .resolves.toMatchObject({ activated: true, payerType: 'buyer', payer });
    const batch = d1Bridge.batchD1.mock.calls[0][1];
    expect(batch).toHaveLength(6);
    expect(batch[0].text).toContain('UPDATE buyer_accounts');
    expect(batch[0].text).toContain('mode = $6, subscription_mode = $7');
    expect(batch[1].text).toContain('UPDATE organization');
    expect(batch[1].params.slice(3)).toEqual(['Mode 3', 'mode_3', 'org-1']);
    expect(batch[2].text).toContain('UPDATE "user"');
    expect(batch[2].params.slice(3)).toEqual(['Mode 3', 'mode_3', 'org-1']);
    expect(pool.queryCache.invalidate).toHaveBeenCalledWith('buyer_accounts');
    expect(pool.queryCache.invalidate).toHaveBeenCalledWith('user');
    expect(pool.queryCache.invalidate).toHaveBeenCalledWith('organization');
  });

  test('treats activated D1 rows as idempotent replays and returns a non-activated conflict unchanged', async () => {
    const binding = {};
    const link = linkFixture({ activated: true, status: 'PAID' });
    const payer = { id: 'vendor-1', subscriptionPlan: 'connect' };
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(binding);
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [{ raw: link }] });
    jest.spyOn(d1Bridge, 'batchD1').mockResolvedValue([
      { rows: [], rowCount: 0 },
      { rows: [], rowCount: 0 },
      { rows: [], rowCount: 0 },
      { rows: [{ raw: link }], rowCount: 1 },
      { rows: [{ raw: payer }], rowCount: 1 },
    ]);

    await expect(paymentActivationQueries.activateInD1(link.id, {}, binding)).resolves.toMatchObject({ replayed: true, activated: false });
    const notActivatedLink = { ...link, activated: false, status: 'active' };
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [{ raw: notActivatedLink }] });
    jest.spyOn(d1Bridge, 'batchD1').mockResolvedValue([
      { rows: [], rowCount: 0 },
      { rows: [], rowCount: 0 },
      { rows: [], rowCount: 0 },
      { rows: [{ raw: notActivatedLink }], rowCount: 1 },
      { rows: [{ raw: payer }], rowCount: 1 },
    ]);
    await expect(paymentActivationQueries.activateInD1(link.id, {}, binding)).resolves.toMatchObject({ replayed: false, activated: false });
  });

  test('handles missing storage, missing D1 link, and rejects the non-atomic HTTP adapter', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    await expect(paymentActivationQueries.activatePaymentLinkSubscriptionInDB({ paymentLinkId: 'p1' })).resolves.toBeNull();

    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const binding = {};
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(binding);
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [] });
    await expect(paymentActivationQueries.activateInD1('missing', {}, binding)).resolves.toBeNull();

    const link = linkFixture();
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [{ raw: link }] });
    jest.spyOn(d1Bridge, 'batchD1').mockResolvedValue([
      { rows: [], rowCount: 0 },
      { rows: [], rowCount: 0 },
      { rows: [], rowCount: 0 },
      { rows: [], rowCount: 0 },
    ]);
    await expect(paymentActivationQueries.activateInD1(link.id, {}, binding)).resolves.toBeNull();

    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback({
      query: jest.fn().mockResolvedValueOnce({ rows: [] }),
    }));
    await expect(paymentActivationQueries.activatePaymentLinkSubscriptionInDB({ paymentLinkId: 'missing-postgres' })).resolves.toBeNull();

    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue({ _isHttpClient: true });
    await expect(paymentActivationQueries.activatePaymentLinkSubscriptionInDB({ paymentLinkId: 'p1' }))
      .rejects.toMatchObject({ statusCode: 503, code: 'ATOMIC_D1_BATCH_REQUIRED' });
  });

  test('updates payment status with a single activation-guarded D1 and Postgres statement', async () => {
    const updatedLink = linkFixture({ status: 'CANCELED', rawResponse: { event_id: 'evt-cancel' } });
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [{ raw: updatedLink }] });

    await expect(paymentActivationQueries.updatePaymentLinkStatusInDB('payment-link-1', {
      status: 'CANCELED',
      rawResponse: { event_id: 'evt-cancel' },
    })).resolves.toEqual(updatedLink);

    const [postgresSql, params, options] = pool.query.mock.calls[0];
    expect(postgresSql).toContain("COALESCE(raw->>'activated', 'false') <> 'true'");
    expect(postgresSql).toContain('RETURNING raw');
    expect(options).toMatchObject({ d1: true, useCache: false, tag: 'payment_links' });
    expect(options.d1Text).toContain("COALESCE(json_extract(raw, '$.activated'), 0) <> 1");
    expect(params).toEqual(['payment-link-1', 'CANCELED', JSON.stringify({ event_id: 'evt-cancel' }), expect.any(String)]);
    expect(pool.queryCache.invalidate).toHaveBeenCalledWith('payment_links');
  });

  test('returns null without writing when payment status input or storage is unavailable', async () => {
    jest.spyOn(pool, 'query');
    await expect(paymentActivationQueries.updatePaymentLinkStatusInDB('', { status: 'PAID' })).resolves.toBeNull();
    await expect(paymentActivationQueries.updatePaymentLinkStatusInDB('link-1', {})).resolves.toBeNull();
    expect(pool.query).not.toHaveBeenCalled();

    pool.hasStorage.mockReturnValue(false);
    await expect(paymentActivationQueries.updatePaymentLinkStatusInDB('link-1', { status: 'PAID' })).resolves.toBeNull();
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('returns null when the atomic status update is guarded by an existing activation', async () => {
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [] });

    await expect(paymentActivationQueries.updatePaymentLinkStatusInDB('payment-link-1', { status: 'EXPIRED' }))
      .resolves.toBeNull();

    expect(pool.queryCache.invalidate).toHaveBeenCalledWith('payment_links');
  });

  test('adds only the 50-credit plan difference when upgrading from Connect to Select', async () => {
    const updated = paymentActivationQueries.updatedPayer(
      { id: 'v-1', subscriptionPlan: 'connect', rfqDownloadsUsed: 1, bonusRfqCredits: 0 },
      { id: 'pl-1', payerType: 'vendor', planId: 'select' }
    );
    expect(updated.subscriptionPlan).toBe('select');
    expect(updated.rfqDownloadsUsed).toBe(1);
    expect(updated.bonusRfqCredits).toBe(0);

    const noCarryover = paymentActivationQueries.updatedPayer(
      { id: 'v-2', subscriptionPlan: 'premium', rfqDownloadsUsed: 2 },
      { id: 'pl-2', payerType: 'vendor', planId: 'connect' }
    );
    expect(noCarryover.bonusRfqCredits).toBe(0);
    expect(noCarryover.rfqDownloadsUsed).toBe(0);

    // PostgreSQL ledger records +50 (100 - 50) for Connect -> Select upgrade
    const upgradeLink = linkFixture({ id: 'pl-upg', planId: 'select' });
    const connectPayer = { id: 'vendor-1', subscriptionPlan: 'connect', rfqDownloadsUsed: 10, bonusRfqCredits: 0 };
    const savedSelectPayer = { ...connectPayer, subscriptionPlan: 'select', rfqDownloadsUsed: 10, bonusRfqCredits: 0 };
    const savedUpgradeLink = { ...upgradeLink, status: 'PAID', activated: true };
    const client = {
      query: jest.fn()
        .mockResolvedValueOnce({ rows: [{ raw: upgradeLink }] })
        .mockResolvedValueOnce({ rows: [{ raw: connectPayer }] })
        .mockResolvedValueOnce({ rows: [{ raw: savedSelectPayer }] })
        .mockResolvedValueOnce({ rows: [{ raw: savedUpgradeLink }] })
        .mockResolvedValueOnce({ rows: [] }),
    };
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback(client));

    await paymentActivationQueries.activateInPostgres(upgradeLink.id, { event: 'paid' });
    const ledgerCall = client.query.mock.calls[4];
    expect(ledgerCall[0]).toContain('INSERT INTO vendor_credit_transactions');
    expect(ledgerCall[1]).toEqual(['vtx-sub-pl-upg', 'vendor-1', 'SUBSCRIPTION_UPGRADE', 50, 'sub-activate-pl-upg']);

    // D1 ledger records +50 (100 - 50) for Connect -> Select upgrade
    const binding = { batch: jest.fn() };
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(binding);
    jest.spyOn(pool, 'query')
      .mockResolvedValueOnce({ rows: [{ raw: upgradeLink }] })
      .mockResolvedValueOnce({ rows: [{ raw: connectPayer }] });
    jest.spyOn(d1Bridge, 'batchD1').mockResolvedValue([
      { rows: [{ raw: savedSelectPayer }], rowCount: 1 },
      { rows: [], rowCount: 1 },
      { rows: [{ raw: savedUpgradeLink }], rowCount: 1 },
      { rows: [{ raw: savedUpgradeLink }], rowCount: 1 },
      { rows: [{ raw: savedSelectPayer }], rowCount: 1 },
    ]);

    await paymentActivationQueries.activateInD1(upgradeLink.id, { event: 'paid' }, binding);
    const d1Batch = d1Bridge.batchD1.mock.calls[0][1];
    expect(d1Batch[1].params[4]).toBe(50);
  });

  test('executes real SQLite batch isolating shared-email orgs, case-insensitive org names, and idempotent retries', async () => {
    const { createD1SqliteDatabase } = require('./fixtures/d1SqliteDatabase');
    const sqliteDb = createD1SqliteDatabase();
    const bindD1 = (sql, params) => {
      const normalized = sql.replace(/\$(\d+)/g, '?$1');
      return {
        all: async () => ({ results: sqliteDb.prepare(normalized).all(...params), meta: { changes: 0 } }),
        run: async () => {
          const info = sqliteDb.prepare(normalized).run(...params);
          return { results: [], meta: { changes: info.changes } };
        },
      };
    };
    const realBinding = {
      prepare: (sql) => ({ bind: (...params) => bindD1(sql, params) }),
      batch: async (stmts) => {
        const out = [];
        for (const s of stmts) {
          out.push(s.all ? await s.all() : await s.run());
        }
        return out;
      },
    };
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(realBinding);
    jest.spyOn(d1Bridge, 'batchD1').mockImplementation(async (b, statements) => {
      const results = [];
      for (const st of statements) {
        const normalized = st.text.replace(/\$(\d+)/g, '?$1');
        if (/\bRETURNING\b/i.test(normalized) || /^\s*SELECT\b/i.test(normalized)) {
          const rows = sqliteDb.prepare(normalized).all(...st.params);
          results.push({ rows, rowCount: rows.length });
        } else {
          const info = sqliteDb.prepare(normalized).run(...st.params);
          results.push({ rows: [], rowCount: info.changes });
        }
      }
      return results;
    });
    jest.spyOn(pool, 'query').mockImplementation(async (sql, params) => {
      const normalized = sql.replace(/\$(\d+)/g, '?$1');
      const rows = sqliteDb.prepare(normalized).all(...params);
      return { rows, rowCount: rows.length };
    });

    const insertOrg = sqliteDb.prepare('INSERT INTO organization (uuid, organization_name, email, mode, subscription_mode) VALUES (?, ?, ?, ?, ?)');
    const insertUser = sqliteDb.prepare('INSERT INTO "user" (uuid, username, email, password, org_uuid, organization_name, mode, subscription_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const insertBuyer = sqliteDb.prepare('INSERT INTO buyer_accounts (id, corporate_email, status, is_active, mode, subscription_mode, raw) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const insertLink = sqliteDb.prepare('INSERT INTO payment_links (id, zoho_payment_link_id, buyer_account_id, payer_type, status, raw) VALUES (?, ?, ?, ?, ?, ?)');

    // 3 orgs sharing veerababuv2002@gmail.com
    insertOrg.run('org-veera', 'Veera solutions pvt ltd', 'veerababuv2002@gmail.com', 'Mode 2', 'mode_2');
    insertOrg.run('org-chinna', 'chinna solution', 'veerababuv2002@gmail.com', 'Mode 2', 'mode_2');
    insertOrg.run('org-ashok', 'Ashok Industries', 'veerababuv2002@gmail.com', 'Mode 2', 'mode_2');
    insertUser.run('u-veera', 'veerababuv2002@gmail.com', 'veerababuv2002@gmail.com', 'x', 'org-veera', 'Veera solutions pvt ltd', 'Mode 2', 'mode_2');
    insertUser.run('u-chinna', 'veerababuv2002@gmail.com', 'veerababuv2002@gmail.com', 'x', 'org-chinna', 'chinna solution', 'Mode 2', 'mode_2');
    insertUser.run('u-ashok', 'veerababuv2002@gmail.com', 'veerababuv2002@gmail.com', 'x', 'org-ashok', 'Ashok Industries', 'Mode 2', 'mode_2');
    insertBuyer.run('ba-veera', 'veerababuv2002@gmail.com', 'ACTIVE_VERIFIED', 1, 'Mode 2', 'mode_2', JSON.stringify({ id: 'ba-veera', organizationId: 'org-veera', organizationName: 'Veera solutions pvt ltd', subscriptionPlan: 'version_2', sourcingMode: 'mode_2', mode: 'Mode 2', subscriptionMode: 'mode_2' }));
    insertBuyer.run('ba-chinna', 'veerababuv2002@gmail.com', 'ACTIVE_VERIFIED', 1, 'Mode 2', 'mode_2', JSON.stringify({ id: 'ba-chinna', organizationId: 'org-chinna', organizationName: 'chinna solution', subscriptionPlan: 'version_2', sourcingMode: 'mode_2', mode: 'Mode 2', subscriptionMode: 'mode_2' }));
    insertBuyer.run('ba-ashok', 'veerababuv2002@gmail.com', 'ACTIVE_VERIFIED', 1, 'Mode 2', 'mode_2', JSON.stringify({ id: 'ba-ashok', organizationId: 'org-ashok', organizationName: 'Ashok Industries', subscriptionPlan: 'version_2', sourcingMode: 'mode_2', mode: 'Mode 2', subscriptionMode: 'mode_2' }));

    // Case-insensitive org name collision: procucev vs Procucev
    insertOrg.run('org-procucev-lower', 'procucev', 'navin.procucev@gmail.com', 'Mode 1', 'mode_1');
    insertOrg.run('org-procucev-cap', 'Procucev', 'sudheer.kangala@procucev.com', 'Mode 2', 'mode_2');
    insertUser.run('u-navin', 'navin.procucev@gmail.com', 'navin.procucev@gmail.com', 'x', 'org-procucev-lower', 'procucev', 'Mode 1', 'mode_1');
    insertUser.run('u-sudheer', 'sudheer.kangala@procucev.com', 'sudheer.kangala@procucev.com', 'x', 'org-procucev-cap', 'Procucev', 'Mode 2', 'mode_2');
    insertBuyer.run('ba-navin', 'navin.procucev@gmail.com', 'ACTIVE_VERIFIED', 1, 'Mode 1', 'mode_1', JSON.stringify({ id: 'ba-navin', organizationId: 'org-procucev-lower', organizationName: 'procucev', subscriptionPlan: 'version_1', sourcingMode: 'mode_1', mode: 'Mode 1', subscriptionMode: 'mode_1' }));
    insertBuyer.run('ba-sudheer', 'sudheer.kangala@procucev.com', 'ACTIVE_VERIFIED', 1, 'Mode 2', 'mode_2', JSON.stringify({ id: 'ba-sudheer', organizationId: 'org-procucev-cap', organizationName: 'Procucev', subscriptionPlan: 'version_2', sourcingMode: 'mode_2', mode: 'Mode 2', subscriptionMode: 'mode_2' }));

    insertLink.run('pl-veera-v3', 'zoho-veera-1', 'ba-veera', 'buyer', 'active', JSON.stringify({ id: 'pl-veera-v3', zohoPaymentLinkId: 'zoho-veera-1', payerType: 'buyer', buyerAccountId: 'ba-veera', planId: 'version_3', status: 'active', activated: false }));
    insertLink.run('pl-navin-v3', 'zoho-navin-1', 'ba-navin', 'buyer', 'active', JSON.stringify({ id: 'pl-navin-v3', zohoPaymentLinkId: 'zoho-navin-1', payerType: 'buyer', buyerAccountId: 'ba-navin', planId: 'version_3', status: 'active', activated: false }));

    // (a) Upgrade Veera solutions pvt ltd -> Version_3 / Mode 3
    const veeraResult = await paymentActivationQueries.activateInD1('pl-veera-v3', { event: 'paid' }, realBinding);
    expect(veeraResult).toMatchObject({ activated: true, replayed: false });

    const veeraRow = sqliteDb.prepare('SELECT mode, subscription_mode, raw FROM buyer_accounts WHERE id = ?').get('ba-veera');
    expect(veeraRow.mode).toBe('Mode 3');
    expect(veeraRow.subscription_mode).toBe('mode_3');
    expect(JSON.parse(veeraRow.raw)).toMatchObject({ subscriptionPlan: 'version_3', sourcingMode: 'mode_3', mode: 'Mode 3', subscriptionMode: 'mode_3' });
    expect(sqliteDb.prepare('SELECT mode, subscription_mode FROM organization WHERE uuid = ?').get('org-veera')).toEqual({ mode: 'Mode 3', subscription_mode: 'mode_3' });
    expect(sqliteDb.prepare('SELECT mode, subscription_mode FROM "user" WHERE uuid = ?').get('u-veera')).toEqual({ mode: 'Mode 3', subscription_mode: 'mode_3' });

    // Sibling orgs sharing veerababuv2002@gmail.com MUST remain on Version_2 / Mode 2
    for (const [baId, orgId, uId] of [['ba-chinna', 'org-chinna', 'u-chinna'], ['ba-ashok', 'org-ashok', 'u-ashok']]) {
      const siblingBuyer = sqliteDb.prepare('SELECT mode, subscription_mode, raw FROM buyer_accounts WHERE id = ?').get(baId);
      expect(siblingBuyer.mode).toBe('Mode 2');
      expect(siblingBuyer.subscription_mode).toBe('mode_2');
      expect(JSON.parse(siblingBuyer.raw)).toMatchObject({ subscriptionPlan: 'version_2', sourcingMode: 'mode_2', mode: 'Mode 2', subscriptionMode: 'mode_2' });
      expect(sqliteDb.prepare('SELECT mode, subscription_mode FROM organization WHERE uuid = ?').get(orgId)).toEqual({ mode: 'Mode 2', subscription_mode: 'mode_2' });
      expect(sqliteDb.prepare('SELECT mode, subscription_mode FROM "user" WHERE uuid = ?').get(uId)).toEqual({ mode: 'Mode 2', subscription_mode: 'mode_2' });
    }

    // (b) Upgrade procucev (Navin) -> Version_3 / Mode 3; Procucev (Sudheer) MUST remain Mode 2
    await paymentActivationQueries.activateInD1('pl-navin-v3', { event: 'paid' }, realBinding);
    expect(sqliteDb.prepare('SELECT mode, subscription_mode FROM buyer_accounts WHERE id = ?').get('ba-navin')).toEqual({ mode: 'Mode 3', subscription_mode: 'mode_3' });
    expect(sqliteDb.prepare('SELECT mode, subscription_mode FROM buyer_accounts WHERE id = ?').get('ba-sudheer')).toEqual({ mode: 'Mode 2', subscription_mode: 'mode_2' });
    expect(sqliteDb.prepare('SELECT mode, subscription_mode FROM organization WHERE uuid = ?').get('org-procucev-cap')).toEqual({ mode: 'Mode 2', subscription_mode: 'mode_2' });
    expect(sqliteDb.prepare('SELECT mode, subscription_mode FROM "user" WHERE uuid = ?').get('u-sudheer')).toEqual({ mode: 'Mode 2', subscription_mode: 'mode_2' });

    // (c) Idempotent retry with same payment link id
    const replay = await paymentActivationQueries.activateInD1('pl-veera-v3', { event: 'paid_retry' }, realBinding);
    expect(replay).toMatchObject({ activated: false, replayed: true });
    expect(sqliteDb.prepare('SELECT COUNT(*) AS cnt FROM payment_links').get().cnt).toBe(2);
    sqliteDb.close();
  });
});
