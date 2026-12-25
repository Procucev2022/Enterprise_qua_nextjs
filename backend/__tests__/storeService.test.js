const storeService = require('../src/services/storeService');
const domainPool = require('../src/db/pool');
const domainQueries = require('../src/db/domainQueries');
const mailerService = require('../src/services/mailerService');
const identityQueries = require('../src/db/identityQueries');
const cryptoService = require('../src/services/cryptoService');
const rfqChaserScheduler = require('../src/services/rfqChaserScheduler');
const eventOutboxService = require('../src/services/eventOutboxService');
const { EVENT_OUTBOX_TYPES } = require('../src/config/constants');

describe('Store Service & Business Operations', () => {
  test('initializes with no records at all', async () => {
    // Nothing is seeded. Every collection is filled from PostgreSQL by
    // hydrateFromDB, and an empty one means there are no rows — it is not a cue
    // to substitute fabricated vendors, evaluations or catalogue products, which
    // is what the constructor used to do.
    expect(await storeService.getVendors()).toEqual([]);
    expect(storeService.getEvaluations()).toEqual([]);
    expect(storeService.getVendorCatalogue()).toEqual([]);
    // Buyer accounts are not seeded either: the signed-in buyer's account is
    // resolved from their own account record, so no fabricated company is
    // attributed to anyone.
    expect(storeService.getBuyerAccounts()).toEqual([]);
    expect(storeService.getActiveBuyerAccount()).toBeNull();
    expect(storeService.getRFQs()).toEqual([]);
    expect(storeService.getAuditLogs()).toEqual([]);
    expect(await storeService.getBootstrapData()).not.toHaveProperty('rfqs');
    // The infrastructure list holds only the database row, which reads CHECKING until
    // the first probe. System config is read-only and lists values the backend uses.
    expect(storeService.getAzureHealth()).toEqual([expect.objectContaining({ status: 'CHECKING' })]);
    expect(storeService.getSystemConfig()).toEqual({ aiModel: expect.any(String), aiTemperature: expect.any(Number) });
  });

  describe('Buyer Accounts Management', () => {
    let testAccId;

    test('addBuyerAccount & alignActiveBuyerAccount', () => {
      const acc = storeService.addBuyerAccount({
        organizationName: 'BHEL Power Equipment',
        corporateEmail: 'procure@bhel.in',
        contactPerson: 'S. K. Roy',
      });

      expect(acc.id).toBeDefined();
      testAccId = acc.id;
      expect(storeService.getBuyerAccounts()[0].organizationName).toBe('BHEL Power Equipment');

      const aligned = storeService.alignActiveBuyerAccount(acc.id);
      expect(aligned.id).toBe(acc.id);
      expect(storeService.getActiveBuyerAccount().id).toBe(acc.id);

      const invalidAlign = storeService.alignActiveBuyerAccount('nonexistent');
      expect(invalidAlign).toBeNull();
    });

    test('updateBuyerAccount updates existing or returns null on missing', () => {
      const updated = storeService.updateBuyerAccount(testAccId, { contactPerson: 'Arun Roy' });
      expect(updated.contactPerson).toBe('Arun Roy');

      const failUpdate = storeService.updateBuyerAccount('nonexistent', {});
      expect(failUpdate).toBeNull();
    });

    test('deleteBuyerAccount removes account and resets active if current', () => {
      const res = storeService.deleteBuyerAccount(testAccId);
      expect(res).toBe(true);

      const failDelete = storeService.deleteBuyerAccount('nonexistent');
      expect(failDelete).toBe(false);
    });
  });

  describe('consumeRFQCreditIfApplicable (shared sourcing-credit rule for all RFQ creation methods)', () => {
    function freeTrialBuyer(overrides = {}) {
      return storeService.addBuyerAccount({
        organizationName: 'Credit Rule Co',
        corporateEmail: `credit-${Math.random().toString(36).slice(2)}@ex.com`,
        subscriptionPlan: 'free_trial',
        remainingFreeRFQs: 5,
        ...overrides,
      });
    }

    test('isV0SourcingMode recognises every V0 alias and nothing else', () => {
      expect(storeService.isV0SourcingMode('mode_0')).toBe(true);
      expect(storeService.isV0SourcingMode('v0')).toBe(true);
      expect(storeService.isV0SourcingMode('version_0')).toBe(true);
      expect(storeService.isV0SourcingMode('mode_1')).toBe(false);
      expect(storeService.isV0SourcingMode('mode_3')).toBe(false);
    });

    test('consumes one credit for a V1/V2/V3 RFQ on a free_trial plan', () => {
      const buyer = freeTrialBuyer();
      const result = storeService.consumeRFQCreditIfApplicable(buyer, 'mode_1');
      expect(result.consumed).toBe(true);
      expect(result.remaining).toBe(4);
      expect(storeService.getBuyerAccounts().find((a) => a.id === buyer.id).remainingFreeRFQs).toBe(4);
    });

    test('consumes no credit for a V0 RFQ even on a free_trial plan', () => {
      const buyer = freeTrialBuyer();
      const result = storeService.consumeRFQCreditIfApplicable(buyer, 'mode_0');
      expect(result.consumed).toBe(false);
      expect(storeService.getBuyerAccounts().find((a) => a.id === buyer.id).remainingFreeRFQs).toBe(5);
    });

    test('consumes no credit on a paid plan (quota is by sourcing mode, not count)', () => {
      const buyer = freeTrialBuyer({ subscriptionPlan: 'version_2', remainingFreeRFQs: 5 });
      const result = storeService.consumeRFQCreditIfApplicable(buyer, 'mode_2');
      expect(result.consumed).toBe(false);
      expect(storeService.getBuyerAccounts().find((a) => a.id === buyer.id).remainingFreeRFQs).toBe(5);
    });

    test('reports no consumption and does not throw when there is no buyer account', () => {
      expect(storeService.consumeRFQCreditIfApplicable(null, 'mode_1')).toEqual({ consumed: false, remaining: null });
      expect(storeService.consumeRFQCreditIfApplicable({}, 'mode_1')).toEqual({ consumed: false, remaining: null });
    });

    test('reports not-consumed once a free_trial buyer is out of credits', () => {
      const buyer = freeTrialBuyer({ remainingFreeRFQs: 0 });
      const result = storeService.consumeRFQCreditIfApplicable(buyer, 'mode_1');
      expect(result.consumed).toBe(false);
    });
  });

  describe('Vendors Management', () => {
    let testVendorId;

    test('addVendor & getVendorById', () => {
      const v = storeService.addVendor({
        name: 'Schneider Electric Industrial',
        contactPerson: 'Deepak',
        email: 'deepak@schneider.com',
        majorCategory: 'Engineering Spares - Electrical',
      });

      expect(v.id).toBeDefined();
      testVendorId = v.id;
      expect(storeService.getVendorById(v.id).name).toBe('Schneider Electric Industrial');
    });

    test('updateVendor updates fields or returns null', () => {
      const updated = storeService.updateVendor(testVendorId, { phone: '+91 99999 88888' });
      expect(updated.phone).toBe('+91 99999 88888');

      const nullUpdate = storeService.updateVendor('nonexistent', {});
      expect(nullUpdate).toBeNull();
    });

    test('reviseVendorRating updates scores and history', () => {
      const res = storeService.reviseVendorRating(testVendorId, {
        qualityScore: 92,
        costScore: 90,
        deliveryScore: 94,
        remarks: 'Consistent high delivery quality',
      });

      expect(res).toBeDefined();
      expect(res.updatedVendor.latestRatingRevision).toBeDefined();

      const nullRevise = storeService.reviseVendorRating('nonexistent', { qualityScore: 90, costScore: 90, deliveryScore: 90 });
      expect(nullRevise).toBeNull();
    });

    test('requestVendorEvaluation sends request and updates status', async () => {
      const res = storeService.requestVendorEvaluation(testVendorId, {
        buyerId: 'buyer-req-01',
        buyerCompany: 'Test Buyer Corp',
        buyerName: 'Buyer Lead',
        buyerEmail: 'lead@buyer.test',
        notes: 'Please submit evaluation form',
      });
      expect(res).toBeDefined();
      expect(res.evaluationRequested).toBe(true);
      expect(res.evaluationRequestedBy).toBe('Test Buyer Corp');
      expect(storeService.getVendorById(testVendorId)).toMatchObject({
        evaluationRequestedById: 'buyer-req-01',
        evaluationRequestedByName: 'Buyer Lead',
        evaluationRequestedByEmail: 'lead@buyer.test',
        evaluationRequestNotes: 'Please submit evaluation form',
      });

      const nullReq = storeService.requestVendorEvaluation('nonexistent', {});
      expect(nullReq).toBeNull();

      const durableRes = await storeService.requestVendorEvaluationDurably(testVendorId, {
        buyerCompany: 'Durable Buyer Corp',
      });
      expect(durableRes).toBeDefined();
      expect(durableRes.evaluationRequested).toBe(true);

      const fallbackVendor = storeService.addVendor({
        name: 'Fallback Buyer Account Vendor',
        email: 'fallback-eval@example.com',
        majorCategory: 'Fasteners',
        buyerAccountId: 'acct-fallback-99',
      });
      storeService.requestVendorEvaluation(fallbackVendor.id, {}, 'acct-fallback-99');
      expect(storeService.getVendorById(fallbackVendor.id, 'acct-fallback-99')).toMatchObject({
        evaluationRequestedById: 'acct-fallback-99',
      });

      const nullDurable = await storeService.requestVendorEvaluationDurably('nonexistent', {});
      expect(nullDurable).toBeNull();
    });

    // addVendor no longer auto-fires onboarding provisioning itself (see
    // provisionVendorOnboarding's comment) — its only caller, createVendor's
    // controller, now awaits provisionVendorOnboarding explicitly after
    // addVendor returns. These tests call it the same way.
    test('addVendor starts onboardingEmailStatus pending; provisionVendorOnboarding sends a real invite', async () => {
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({ created: true });
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockResolvedValue({ sent: true });

      try {
        const v = storeService.addVendor(
          { name: 'Invited By Buyer Co', contactPerson: 'Priya', email: 'invited-by-buyer@example.com', majorCategory: 'Fasteners', tempPassword: 'client-supplied-secret' },
          'buyer@example.com'
        );

        // Starts pending — addVendor itself never provisions anymore.
        expect(v.onboardingEmailStatus).toBe('pending');
        expect(v).not.toHaveProperty('tempPassword');

        await storeService.provisionVendorOnboarding(v, 'buyer@example.com');

        expect(identitySpy).toHaveBeenCalledWith(expect.objectContaining({
          email: 'invited-by-buyer@example.com',
          fullName: 'Priya',
          organizationName: 'Invited By Buyer Co',
          createdBy: 'buyer@example.com',
          resetExisting: false,
          resetPasswordRequired: true,
        }));
        const issuedPassword = identitySpy.mock.calls[0][0].password;
        expect(sendSpy.mock.calls[0][0].html).toContain(issuedPassword);
        expect(sendSpy).toHaveBeenCalled();
        const savedVendor = storeService.getVendorById(v.id);
        expect(savedVendor.onboardingEmailStatus).toBe('sent');
        expect(savedVendor).not.toHaveProperty('tempPassword');
      } finally {
        findSpy.mockRestore();
        identitySpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    test('durable onboarding stores only encrypted credentials in the identity transaction and leaves email pending', async () => {
      const originalEncryptionKey = process.env.AES_ENCRYPTION_KEY;
      const originalSecretKey = process.env.AES_SECRET_KEY;
      process.env.AES_ENCRYPTION_KEY = 'a'.repeat(64);
      delete process.env.AES_SECRET_KEY;
      const hasStorageSpy = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({ created: true });
      const encryptSpy = jest.spyOn(cryptoService, 'encrypt').mockReturnValue({ encoded: 'enc:v1:opaque-temp-password' });
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockResolvedValue({ sent: true });
      const vendor = {
        id: 'vendor-onboarding-outbox-1',
        name: 'Durable Invite Co',
        contactPerson: 'Asha',
        email: 'durable-invite@example.com',
        phone: '+919999999999',
        onboardingEmailStatus: 'pending',
      };

      try {
        const result = await storeService.provisionVendorOnboarding(vendor, 'buyer@example.com');
        const insertedAccount = identitySpy.mock.calls[0][0];

        expect(result).toEqual({ status: 'pending', error: null });
        expect(encryptSpy).toHaveBeenCalledWith(insertedAccount.password, {
          additionalData: `vendor-onboarding-email:${vendor.id}`,
        });
        expect(insertedAccount.onboardingEvent).toMatchObject({
          eventType: 'vendor_onboarding_email',
          payload: {
            vendorId: vendor.id,
            encryptedTempPassword: 'enc:v1:opaque-temp-password',
          },
        });
        expect(JSON.stringify(insertedAccount.onboardingEvent)).not.toContain(insertedAccount.password);
        expect(sendSpy).not.toHaveBeenCalled();
      } finally {
        process.env.AES_ENCRYPTION_KEY = originalEncryptionKey;
        if (originalSecretKey === undefined) delete process.env.AES_SECRET_KEY;
        else process.env.AES_SECRET_KEY = originalSecretKey;
        hasStorageSpy.mockRestore();
        findSpy.mockRestore();
        identitySpy.mockRestore();
        encryptSpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    test('durable onboarding refuses to persist credentials without an encryption key', async () => {
      const originalEncryptionKey = process.env.AES_ENCRYPTION_KEY;
      const originalSecretKey = process.env.AES_SECRET_KEY;
      delete process.env.AES_ENCRYPTION_KEY;
      delete process.env.AES_SECRET_KEY;
      const hasStorageSpy = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({ created: true });
      const statusSpy = jest.spyOn(storeService, '_persistVendorOnboardingStatus').mockResolvedValue({ warning: null });
      const vendor = {
        id: 'vendor-onboarding-no-key',
        name: 'No Encryption Key Co',
        email: 'no-key@example.com',
        onboardingEmailStatus: 'pending',
      };

      try {
        const result = await storeService.provisionVendorOnboarding(vendor);
        expect(result.status).toBe('failed');
        expect(result.error).toContain('AES_ENCRYPTION_KEY or AES_SECRET_KEY');
        expect(identitySpy).not.toHaveBeenCalled();
        expect(statusSpy).toHaveBeenCalledWith(vendor, 'failed');
      } finally {
        process.env.AES_ENCRYPTION_KEY = originalEncryptionKey;
        if (originalSecretKey === undefined) delete process.env.AES_SECRET_KEY;
        else process.env.AES_SECRET_KEY = originalSecretKey;
        hasStorageSpy.mockRestore();
        findSpy.mockRestore();
        identitySpy.mockRestore();
        statusSpy.mockRestore();
      }
    });

    test('durable onboarding reports encryption failures before creating the identity', async () => {
      const originalEncryptionKey = process.env.AES_ENCRYPTION_KEY;
      const originalSecretKey = process.env.AES_SECRET_KEY;
      process.env.AES_ENCRYPTION_KEY = 'a'.repeat(64);
      delete process.env.AES_SECRET_KEY;
      const hasStorageSpy = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({ created: true });
      const encryptSpy = jest.spyOn(cryptoService, 'encrypt').mockImplementation(() => {
        throw new Error('encryption unavailable');
      });
      const statusSpy = jest.spyOn(storeService, '_persistVendorOnboardingStatus').mockResolvedValue({ warning: null });
      const vendor = {
        id: 'vendor-onboarding-encrypt-failure',
        name: 'Encryption Failure Co',
        email: 'encrypt-failure@example.com',
        onboardingEmailStatus: 'pending',
      };

      try {
        const result = await storeService.provisionVendorOnboarding(vendor);
        expect(result.status).toBe('failed');
        expect(result.error).toContain('credentials could not be secured');
        expect(identitySpy).not.toHaveBeenCalled();
        expect(statusSpy).toHaveBeenCalledWith(vendor, 'failed');
      } finally {
        process.env.AES_ENCRYPTION_KEY = originalEncryptionKey;
        if (originalSecretKey === undefined) delete process.env.AES_SECRET_KEY;
        else process.env.AES_SECRET_KEY = originalSecretKey;
        hasStorageSpy.mockRestore();
        findSpy.mockRestore();
        identitySpy.mockRestore();
        encryptSpy.mockRestore();
        statusSpy.mockRestore();
      }
    });

    test('durable onboarding honors intentional email skips without requiring encryption', async () => {
      const originalEncryptionKey = process.env.AES_ENCRYPTION_KEY;
      const originalSecretKey = process.env.AES_SECRET_KEY;
      delete process.env.AES_ENCRYPTION_KEY;
      delete process.env.AES_SECRET_KEY;
      const hasStorageSpy = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({ created: true });
      const encryptSpy = jest.spyOn(cryptoService, 'encrypt');
      const statusSpy = jest.spyOn(storeService, '_persistVendorOnboardingStatus').mockResolvedValue({ warning: null });
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail');
      const vendor = {
        id: 'vendor-onboarding-skip-email',
        name: 'Skip Email Co',
        email: 'skip-email@example.com',
        onboardingEmailStatus: 'pending',
      };

      try {
        const result = await storeService.provisionVendorOnboarding(vendor, 'bulk-import', { skipEmail: true });
        expect(result.status).toBe('skipped');
        expect(identitySpy).toHaveBeenCalled();
        expect(identitySpy.mock.calls[0][0]).not.toHaveProperty('onboardingEvent');
        expect(encryptSpy).not.toHaveBeenCalled();
        expect(sendSpy).not.toHaveBeenCalled();
        expect(statusSpy).toHaveBeenCalledWith(vendor, 'skipped');
      } finally {
        process.env.AES_ENCRYPTION_KEY = originalEncryptionKey;
        if (originalSecretKey === undefined) delete process.env.AES_SECRET_KEY;
        else process.env.AES_SECRET_KEY = originalSecretKey;
        hasStorageSpy.mockRestore();
        findSpy.mockRestore();
        identitySpy.mockRestore();
        encryptSpy.mockRestore();
        statusSpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    // Found live: identityQueries.insertVendorAccount resets password+phone
    // on an *existing* identity account (correct for the CLI provisioning
    // script it also serves, wrong here) — provisioning for an email that
    // already has a real login would silently clobber that login's real
    // password with a random one the vendor was never told. Confirmed
    // reproducing exactly this against a real deployed account.
    test('provisionVendorOnboarding never touches identity when an account already exists for the email', async () => {
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue({ id: 'existing-user-uuid' });
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({});
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockResolvedValue({ sent: true });

      try {
        const v = storeService.addVendor({ name: 'Already Has Login Co', email: 'already-has-login@example.com', majorCategory: 'Fasteners' });
        await storeService.provisionVendorOnboarding(v);

        expect(findSpy).toHaveBeenCalledWith('already-has-login@example.com');
        expect(identitySpy).not.toHaveBeenCalled();
        expect(sendSpy).not.toHaveBeenCalled();
        expect(storeService.getVendorById(v.id).onboardingEmailStatus).toBe('account_exists');
      } finally {
        findSpy.mockRestore();
        identitySpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    test('provisionVendorOnboarding waits for durable status persistence before returning', async () => {
      const originalVendors = storeService.vendors;
      const vendor = { id: 'v-onboarding-durable', email: 'durable-status@example.com', name: 'Durable Status Co', onboardingEmailStatus: 'pending' };
      storeService.vendors = [vendor];
      const hasStorageSpy = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const findVendorSpy = jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValue(vendor);
      const snapshotSpy = jest.spyOn(domainQueries, 'getVendorSnapshotByIdFromDB').mockResolvedValue({
        id: vendor.id,
        vendor,
        raw: JSON.stringify(vendor),
      });
      const findIdentitySpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue({ id: 'existing-user-uuid' });
      let finishWrite;
      const writeSpy = jest.spyOn(domainQueries, 'updateVendorIfUnchangedInDB').mockImplementation((_snapshot, candidate) => new Promise((resolve) => {
        finishWrite = () => resolve(candidate);
      }));

      try {
        let settled = false;
        const onboarding = storeService.provisionVendorOnboarding(vendor).then((result) => {
          settled = true;
          return result;
        });
        await new Promise((resolve) => setImmediate(resolve));

        expect(writeSpy).toHaveBeenCalledWith(
          expect.objectContaining({ id: vendor.id }),
          expect.objectContaining({ id: vendor.id, onboardingEmailStatus: 'account_exists' })
        );
        expect(settled).toBe(false);
        expect(vendor.onboardingEmailStatus).toBe('pending');

        finishWrite();
        await expect(onboarding).resolves.toMatchObject({ status: 'account_exists' });
        expect(storeService.getVendorById(vendor.id, 'all').onboardingEmailStatus).toBe('account_exists');
      } finally {
        storeService.vendors = originalVendors;
        hasStorageSpy.mockRestore();
        findVendorSpy.mockRestore();
        snapshotSpy.mockRestore();
        findIdentitySpy.mockRestore();
        writeSpy.mockRestore();
      }
    });

    test('onboarding reports status persistence failures and keeps the prior cache value', async () => {
      const originalVendors = storeService.vendors;
      const vendor = { id: 'v-onboarding-status-failure', email: 'failed-status@example.com', name: 'Failed Status Co', onboardingEmailStatus: 'pending' };
      storeService.vendors = [vendor];
      const hasStorageSpy = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const findVendorSpy = jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValue(vendor);
      const snapshotSpy = jest.spyOn(domainQueries, 'getVendorSnapshotByIdFromDB').mockResolvedValue({
        id: vendor.id,
        vendor,
        raw: JSON.stringify(vendor),
      });
      const findIdentitySpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue({ id: 'existing-user-uuid' });
      const writeSpy = jest.spyOn(domainQueries, 'updateVendorIfUnchangedInDB').mockRejectedValue(new Error('database unavailable'));

      try {
        const result = await storeService.provisionVendorOnboarding(vendor);
        expect(result).toMatchObject({ status: 'account_exists' });
        expect(result.error).toContain('onboarding status could not be saved');
        expect(vendor.onboardingEmailStatus).toBe('pending');
        expect(writeSpy).toHaveBeenCalledTimes(1);
      } finally {
        storeService.vendors = originalVendors;
        hasStorageSpy.mockRestore();
        findVendorSpy.mockRestore();
        snapshotSpy.mockRestore();
        findIdentitySpy.mockRestore();
        writeSpy.mockRestore();
      }
    });

    test('provisionVendorOnboarding marks the invite failed (not silently pending) when the onboarding email fails to send', async () => {
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({ created: true });
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockResolvedValue({ sent: false, reason: 'SMTP down' });

      try {
        const v = storeService.addVendor({ name: 'Failed Send Co', email: 'failed-send@example.com', majorCategory: 'Fasteners' });
        await storeService.provisionVendorOnboarding(v);

        expect(storeService.getVendorById(v.id).onboardingEmailStatus).toBe('failed');
      } finally {
        findSpy.mockRestore();
        identitySpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    test('provisionVendorOnboarding never sends the onboarding email if the identity account could not be created after retrying (no broken credentials mailed out)', async () => {
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount').mockRejectedValue(new Error('ETIMEDOUT'));
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockResolvedValue({ sent: true });

      try {
        const v = storeService.addVendor({ name: 'Identity Down Co', email: 'identity-down@example.com', majorCategory: 'Fasteners' });
        await storeService.provisionVendorOnboarding(v);

        expect(identitySpy).toHaveBeenCalledTimes(2); // one retry
        expect(sendSpy).not.toHaveBeenCalled();
        expect(storeService.getVendorById(v.id).onboardingEmailStatus).toBe('failed');
      } finally {
        findSpy.mockRestore();
        identitySpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    test('addVendor with no email never attempts an onboarding invite and records it as skipped, not sent', async () => {
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({});
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockResolvedValue({ sent: true });

      try {
        const v = storeService.addVendor({ name: 'No Email Co', majorCategory: 'Fasteners' });
        await new Promise((resolve) => setImmediate(resolve));

        expect(v.onboardingEmailStatus).toBe('skipped');
        expect(identitySpy).not.toHaveBeenCalled();
        expect(sendSpy).not.toHaveBeenCalled();
      } finally {
        identitySpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    test('deleteVendor removes vendor', () => {
      const res = storeService.deleteVendor(testVendorId);
      expect(res).toBe(true);

      const failDelete = storeService.deleteVendor('nonexistent');
      expect(failDelete).toBe(false);
    });
  });

  describe('confirmVendorPersisted (surfaces a Postgres write failure that addVendor itself does not)', () => {
    test('addVendor can skip its background upsert when the caller will confirm the write', () => {
      const persistSpy = jest.spyOn(storeService, '_persistVendor');

      const vendor = storeService.addVendor(
        { name: 'Single Upsert Vendor', email: 'single-upsert@example.com', majorCategory: 'Fasteners' },
        'admin@example.com',
        null,
        { deferPersistence: true }
      );

      expect(vendor.email).toBe('single-upsert@example.com');
      expect(persistSpy).not.toHaveBeenCalled();
    });

    test('no-ops when no DB pool is configured', async () => {
      const vendor = storeService.addVendor({ name: 'No Pool Vendor', email: 'no-pool-confirm@example.com', majorCategory: 'Fasteners' });
      await expect(storeService.confirmVendorPersisted(vendor)).resolves.toEqual({ persisted: null });
    });

    test('rolls back the in-memory vendor and throws a 409 on a real duplicate-email conflict', async () => {
      const vendor = storeService.addVendor({ name: 'Conflict Vendor', email: 'conflict-confirm@example.com', majorCategory: 'Fasteners' });
      const originalPool = domainPool.pool;
      domainPool.pool = { query: jest.fn() };
      const conflictErr = new Error('duplicate key value violates unique constraint "vendors_email_key"');
      conflictErr.code = '23505';
      const spy = jest.spyOn(domainQueries, 'upsertVendorInDB').mockRejectedValue(conflictErr);

      try {
        await expect(storeService.confirmVendorPersisted(vendor)).rejects.toMatchObject({ statusCode: 409 });
        expect(storeService.getVendorById(vendor.id, 'all')).toBeUndefined();
      } finally {
        domainPool.pool = originalPool;
        spy.mockRestore();
      }
    });

    test('leaves the in-memory vendor in place and throws a 500 on an unrelated DB failure', async () => {
      const vendor = storeService.addVendor({ name: 'DB Down Vendor', email: 'db-down-confirm@example.com', majorCategory: 'Fasteners' });
      const originalPool = domainPool.pool;
      domainPool.pool = { query: jest.fn() };
      const spy = jest.spyOn(domainQueries, 'upsertVendorInDB').mockRejectedValue(new Error('ECONNREFUSED'));

      try {
        await expect(storeService.confirmVendorPersisted(vendor)).rejects.toMatchObject({ statusCode: 500 });
        expect(storeService.getVendorById(vendor.id, 'all')).toBeDefined();
      } finally {
        domainPool.pool = originalPool;
        spy.mockRestore();
      }
    });

    test('resolves persisted:true when the write actually succeeds', async () => {
      const vendor = storeService.addVendor({ name: 'Real Write Vendor', email: 'real-write-confirm@example.com', majorCategory: 'Fasteners' });
      const originalPool = domainPool.pool;
      domainPool.pool = { query: jest.fn() };
      const spy = jest.spyOn(domainQueries, 'upsertVendorInDB').mockResolvedValue(vendor);

      try {
        await expect(storeService.confirmVendorPersisted(vendor)).resolves.toEqual({ persisted: true });
      } finally {
        domainPool.pool = originalPool;
        spy.mockRestore();
      }
    });
  });

  describe('Bulk Vendor Import', () => {
    function row(overrides = {}) {
      return {
        rowNumber: 1,
        name: 'Hydrocare Fluid Power Systems',
        contactPerson: 'Hydrocare',
        email: 'hydrocare@example.com',
        phone: '9243047807',
        majorCategory: 'Hoses, Valves & Fittings',
        city: 'Bengaluru',
        state: 'Karnataka',
        gstin: '29AAAPL5929R1ZX',
        pincode: '560047',
        products: 'Hydraulic Pumps, Valves',
        ...overrides,
      };
    }

    // Neon is the single source of truth for vendors — bulkAddVendors now
    // refuses to run at all without a configured DB pool (throws a 500
    // rather than silently keeping the import in memory only), so every
    // test below simulates a real, connected pool and a successful insert.
    let originalPool;
    beforeEach(() => {
      originalPool = domainPool.pool;
      domainPool.pool = { query: jest.fn() }; // truthy sentinel: "a pool is configured"
      jest.spyOn(domainQueries, 'bulkInsertVendorsInDB').mockImplementation(async (vendors) =>
        vendors.map((v) => v.email)
      );
      jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockImplementation(async (id) =>
        storeService.vendors.find((vendor) => vendor.id === id) || null
      );
      jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockImplementation(async (email) =>
        storeService.vendors.find((vendor) => vendor.email?.toLowerCase() === String(email).toLowerCase()) || null
      );
      jest.spyOn(domainQueries, 'getVendorSnapshotByIdFromDB').mockImplementation(async (id) => {
        const vendor = storeService.vendors.find((entry) => entry.id === id);
        return vendor ? { id, vendor, raw: JSON.stringify(vendor) } : null;
      });
      jest.spyOn(domainQueries, 'updateVendorIfUnchangedInDB').mockImplementation(async (_snapshot, vendor) => vendor);
      jest.spyOn(domainQueries, 'upsertVendorInDB').mockImplementation(async (vendor) => vendor);
      // getVendors() re-syncs from Neon whenever a pool is configured; mocked
      // to resolve empty so it's a no-op against the in-memory store these
      // tests are actually exercising.
      jest.spyOn(domainQueries, 'getVendorsFromDB').mockResolvedValue([]);
    });
    afterEach(() => {
      domainPool.pool = originalPool;
      jest.restoreAllMocks();
    });

    test('throws a 500 error instead of importing in memory when no DB pool is configured', async () => {
      domainPool.pool = null;
      await expect(storeService.bulkAddVendors([row({ rowNumber: 1, email: 'no-db@example.com' })])).rejects.toMatchObject({
        statusCode: 500,
      });
      expect((await storeService.getVendors()).some((v) => v.email === 'no-db@example.com')).toBe(false);
    });

    test('imports valid, distinct rows and reflects them in getVendors', async () => {
      const before = (await storeService.getVendors()).length;
      const { results, importedCount, duplicateCount } = await storeService.bulkAddVendors([
        row({ rowNumber: 1, email: 'bulk-a@example.com' }),
        row({ rowNumber: 2, email: 'bulk-b@example.com', name: '3S Industries' }),
      ]);

      expect(importedCount).toBe(2);
      expect(duplicateCount).toBe(0);
      expect(results.every((r) => r.status === 'imported')).toBe(true);
      expect((await storeService.getVendors()).length).toBe(before + 2);
      expect((await storeService.getVendors()).some((v) => v.email === 'bulk-a@example.com')).toBe(true);
    });

    test('flags a row whose email already exists in the store as a duplicate, without re-importing it', async () => {
      const existing = storeService.addVendor({ name: 'Existing Co', email: 'already-here@example.com', majorCategory: 'Mechanical' });

      const { results, importedCount, duplicateCount } = await storeService.bulkAddVendors([
        row({ rowNumber: 5, email: existing.email }),
      ]);

      expect(importedCount).toBe(0);
      expect(duplicateCount).toBe(1);
      expect(results[0]).toMatchObject({ rowNumber: 5, status: 'duplicate' });
      // Not a second vendor row for the same email.
      expect((await storeService.getVendors()).filter((v) => v.email === existing.email)).toHaveLength(1);
    });

    test('flags the second occurrence of the same email within one upload as a duplicate, keeping only the first', async () => {
      const { results, importedCount, duplicateCount } = await storeService.bulkAddVendors([
        row({ rowNumber: 1, email: 'repeat@example.com', name: 'First Occurrence' }),
        row({ rowNumber: 2, email: 'repeat@example.com', name: 'Second Occurrence' }),
      ]);

      expect(importedCount).toBe(1);
      expect(duplicateCount).toBe(1);
      expect(results.find((r) => r.rowNumber === 1).status).toBe('imported');
      expect(results.find((r) => r.rowNumber === 2)).toMatchObject({ status: 'duplicate', reason: expect.stringContaining('within the uploaded file') });
    });

    test('all four selected vendors upload successfully in buyer flow even when pre-existing or in network', async () => {
      // Vendor 1 & 2 are pre-existing network/directory vendors
      const v1 = storeService.addVendor({ name: 'Existing Network Vendor 1', email: 'v1-exist@example.com', majorCategory: 'Mechanical', source: 'procucev_network' });
      const v2 = storeService.addVendor({ name: 'Existing Network Vendor 2', email: 'v2-exist@example.com', majorCategory: 'Electrical', source: 'procucev_network' });

      // Buyer uploads 4 vendors with complete details (v1, v2 pre-existing, v3, v4 brand new)
      const buyerId = 'buyer-upload-org-123';
      const addedByBuyerCompany = 'Apex Enterprises';

      const uploadRows = [
        row({ rowNumber: 1, email: v1.email, name: 'Existing Network Vendor 1 Updated', buyerId, addedByBuyerCompany }),
        row({ rowNumber: 2, email: v2.email, name: 'Existing Network Vendor 2 Updated', buyerId, addedByBuyerCompany }),
        row({ rowNumber: 3, email: 'v3-new@example.com', name: 'Brand New Vendor 3', buyerId, addedByBuyerCompany }),
        row({ rowNumber: 4, email: 'v4-new@example.com', name: 'Brand New Vendor 4', buyerId, addedByBuyerCompany }),
      ];

      const { results, importedCount, duplicateCount } = await storeService.bulkAddVendors(uploadRows);

      expect(importedCount).toBe(4);
      expect(duplicateCount).toBe(0);
      expect(results).toHaveLength(4);
      expect(results.every((r) => r.status === 'imported')).toBe(true);

      const allVendors = await storeService.getVendors(buyerId);
      const importedV1 = allVendors.find((v) => v.email === v1.email);
      expect(importedV1).toBeDefined();
      expect(importedV1.buyerId).toBe(buyerId);
      expect(importedV1.addedByBuyerCompany).toBe(addedByBuyerCompany);
    });

    test('reports clear error message and failed status when vendor is private to another buyer organization', async () => {
      const otherBuyerId = 'other-buyer-999';
      const existingOther = storeService.addVendor({
        name: 'Other Buyer Vendor',
        email: 'other-buyer-vendor@example.com',
        majorCategory: 'Civil Works',
        buyerId: otherBuyerId,
        buyerAccountId: otherBuyerId,
        addedByBuyerCompany: 'Other Corp',
      });

      const currentBuyerId = 'current-buyer-111';
      const { results, importedCount } = await storeService.bulkAddVendors([
        row({ rowNumber: 1, email: existingOther.email, name: 'Attempted Claim', buyerId: currentBuyerId }),
      ]);

      expect(importedCount).toBe(0);
      expect(results[0].status).toBe('failed');
      expect(results[0].reason).toContain('already registered to another buyer organization');
      expect(results[0].errors).toBeDefined();
      expect(results[0].errors[0]).toContain('already registered to another buyer organization');
    });

    test('an empty batch imports nothing without touching the store', async () => {
      const before = (await storeService.getVendors()).length;
      const { results, importedCount, duplicateCount } = await storeService.bulkAddVendors([]);
      expect(results).toEqual([]);
      expect(importedCount).toBe(0);
      expect(duplicateCount).toBe(0);
      expect((await storeService.getVendors()).length).toBe(before);
    });

    test('when a DB pool is configured, a row the bulk INSERT silently skipped (a race-condition duplicate) is reported as duplicate, not imported', async () => {
      const originalPool = domainPool.pool;
      const spy = jest.spyOn(domainQueries, 'bulkInsertVendorsInDB').mockResolvedValue([]);
      domainPool.pool = { query: jest.fn() }; // truthy sentinel: "a pool is configured"

      try {
        const { results, importedCount, duplicateCount } = await storeService.bulkAddVendors([
          row({ rowNumber: 9, email: 'raced-out@example.com' }),
        ]);

        expect(importedCount).toBe(0);
        expect(duplicateCount).toBe(1);
        expect(results[0]).toMatchObject({ rowNumber: 9, status: 'duplicate', email: 'raced-out@example.com' });
        expect((await storeService.getVendors()).some((v) => v.email === 'raced-out@example.com')).toBe(false);
      } finally {
        domainPool.pool = originalPool;
        spy.mockRestore();
      }
    });

    test('imports rows with no email at all, tagging them missingEmail and never counting them as duplicates of each other', async () => {
      const { results, importedCount, duplicateCount, missingEmailCount } = await storeService.bulkAddVendors([
        row({ rowNumber: 1, email: undefined, name: 'No Email Co One' }),
        row({ rowNumber: 2, email: undefined, name: 'No Email Co Two' }),
      ]);

      expect(importedCount).toBe(2);
      expect(duplicateCount).toBe(0);
      expect(missingEmailCount).toBe(2);
      expect(results.every((r) => r.status === 'imported' && r.missingEmail === true)).toBe(true);

      const imported = await storeService.getVendors();
      expect(imported.find((v) => v.name === 'No Email Co One').email).toBeNull();
      expect(imported.find((v) => v.name === 'No Email Co Two').email).toBeNull();
    });

    // Same real bug as addVendor's — bulkAddVendors shares insertVendorAccount's
    // password-reset-on-existing-account behavior via its own onboarding call.
    test('bulk-imported row never touches identity when an account already exists for the email', async () => {
      const findSpy = jest
        .spyOn(identityQueries, 'findExistingUsernames')
        .mockResolvedValue(new Set(['bulk-already-has-login@example.com']));
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({});
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockResolvedValue({ sent: true });

      try {
        await storeService.bulkAddVendors([row({ rowNumber: 1, email: 'bulk-already-has-login@example.com' })]);
        await new Promise((resolve) => setImmediate(resolve));

        expect(findSpy).toHaveBeenCalledWith(['bulk-already-has-login@example.com']);
        expect(identitySpy).not.toHaveBeenCalled();
        expect(sendSpy).not.toHaveBeenCalled();
      } finally {
        findSpy.mockRestore();
        identitySpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    test('bulk-imported (CM upload) vendor gets a login identity but never a credentials email', async () => {
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      const identitySpy = jest
        .spyOn(identityQueries, 'insertVendorAccount')
        .mockResolvedValue({ created: true });
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockResolvedValue({ sent: true });

      try {
        await storeService.bulkAddVendors([row({ rowNumber: 1, email: 'cm-upload-no-email@example.com' })]);

        expect(identitySpy).toHaveBeenCalled();
        expect(sendSpy).not.toHaveBeenCalled();
        const created = (await storeService.getVendors()).find((v) => v.email === 'cm-upload-no-email@example.com');
        expect(created.onboardingEmailStatus).toBe('skipped');
      } finally {
        findSpy.mockRestore();
        identitySpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    test('imported vendors carry the source-tracking and default fields a bulk-Excel import implies', async () => {
      await storeService.bulkAddVendors([row({ rowNumber: 1, email: 'tagged@example.com' })]);
      const created = (await storeService.getVendors()).find((v) => v.email === 'tagged@example.com');
      expect(created).toMatchObject({
        source: 'excel',
        status: 'REGISTERED / NOT EVALUATED',
        evaluated: false,
        gstin: '29AAAPL5929R1ZX',
        city: 'Bengaluru',
        state: 'Karnataka',
        pincode: '560047',
      });
    });
  });

  describe('RFQ Lifecycle', () => {
    let rfqId;

    test('createRFQ dispatches chaser logs', () => {
      const prevFeedCount = storeService.getAIFeed().length;
      const rfq = storeService.createRFQ({
        title: 'Structural Steel Beams',
        category: 'Raw Material',
        assignedVendors: [
          { name: 'Steel Corp', contactPerson: 'Arun', phone: '+91 99999 11111' },
        ],
      });

      expect(rfq.rfqNumber).toBeDefined();
      rfqId = rfq.id;
      expect(storeService.getAIFeed().length).toBeGreaterThan(prevFeedCount);
      expect(storeService.getRFQById(rfq.id)).toBeDefined();
      expect(storeService.getRFQById('invalid-id')).toBeUndefined();
    });

    test('createRFQ attributes the RFQ to the requesting buyer account, not the global active one', () => {
      const requestingBuyerAccount = storeService.addBuyerAccount({
        organizationName: 'Attribution Test Co',
        corporateEmail: 'attribution-test@example.com',
      });

      const rfq = storeService.createRFQ(
        { title: 'Attribution Test RFQ', category: 'Raw Material' },
        requestingBuyerAccount
      );

      expect(rfq.buyerAccountId).toBe(requestingBuyerAccount.id);
      expect(rfq.buyerAccountName).toBe('Attribution Test Co');
      expect(rfq.buyerAccountId).not.toBe(
        storeService.getActiveBuyerAccount() && storeService.getActiveBuyerAccount().id
      );
    });

    test('createRFQ falls back to the global active buyer account when no requesting account is given', () => {
      const rfq = storeService.createRFQ({ title: 'No Requester RFQ', category: 'Raw Material' });
      const active = storeService.getActiveBuyerAccount();
      expect(rfq.buyerAccountId).toBe(active ? active.id : null);
    });

    test('createRFQ preserves real extractedEntities instead of silently dropping them into the legacy lineItems shape', () => {
      const entities = [{ id: 'e1', itemName: 'Steel Beam', quantity: 5, unit: 'Units', confidence: 90 }];
      const rfq = storeService.createRFQ({
        title: 'Line Item Preservation RFQ',
        category: 'Raw Material',
        extractedEntities: entities,
      });
      expect(rfq.extractedEntities).toEqual(entities);
    });

    // ── Attachments and provenance ────────────────────────────────────────────
    // These four fields were absent from the object createRFQ builds, so they were
    // silently dropped on every save: the stored RFQ came back with a null
    // `source` and a null `sourceFileName`, which left the details screen unable
    // to say where a record came from, and made the ingestion wizard's documented
    // fallback for the uploaded document impossible.
    test('createRFQ persists the attachment metadata it is given', () => {
      const attachment = {
        id: 'att-1',
        fileName: 'boq-pumps.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        size: 2048,
        uploadedAt: '2026-09-05T06:00:00.000Z',
      };

      const rfq = storeService.createRFQ({
        title: 'Attachment RFQ',
        category: 'Raw Material',
        attachments: [attachment],
      });

      expect(rfq.attachments).toEqual([attachment]);
    });

    test('createRFQ defaults attachments to an empty list when none are supplied', () => {
      const rfq = storeService.createRFQ({ title: 'No Attachment RFQ', category: 'Raw Material' });
      expect(rfq.attachments).toEqual([]);
    });

    test('createRFQ ignores a non-array attachments value rather than storing it', () => {
      const rfq = storeService.createRFQ({
        title: 'Bad Attachment RFQ',
        category: 'Raw Material',
        attachments: 'not-an-array',
      });
      expect(rfq.attachments).toEqual([]);
    });

    test('createRFQ retains the document provenance fields', () => {
      const rfq = storeService.createRFQ({
        title: 'Provenance RFQ',
        category: 'Raw Material',
        source: 'web_portal',
        sourceFileName: 'boq-pumps.xlsx',
        sourceEmail: 'project.procurement@example.com',
      });

      expect(rfq.source).toBe('web_portal');
      expect(rfq.sourceFileName).toBe('boq-pumps.xlsx');
      expect(rfq.sourceEmail).toBe('project.procurement@example.com');
    });

    test('createRFQ reports absent provenance as null rather than undefined', () => {
      // Persisted as JSONB, where an undefined key vanishes entirely and an
      // explicit null round-trips — so the details screen can distinguish
      // "not recorded" from "field does not exist on this record".
      const rfq = storeService.createRFQ({ title: 'Bare RFQ', category: 'Raw Material' });

      expect(rfq.source).toBeNull();
      expect(rfq.sourceFileName).toBeNull();
      expect(rfq.sourceEmail).toBeNull();
    });

    test('createRFQ stamps raisedByEmail from the requesting buyer account', () => {
      const account = { id: 'buyer-acc-raised', organizationName: 'Raised Co', corporateEmail: 'raiser@co.com' };
      const rfq = storeService.createRFQ({ title: 'Raised RFQ', category: 'Raw Material' }, account);

      expect(rfq.raisedByEmail).toBe('raiser@co.com');
    });

    test('createRFQ defaults an unset status to a real, valid RFQ status', () => {
      const rfq = storeService.createRFQ({ title: 'Default Status RFQ', category: 'Raw Material' });
      expect(rfq.status).toBe('Quotes Pending');
    });

    test('getBuyerAccountByEmail resolves case-insensitively, and returns null when unmatched or unset', async () => {
      const acc = storeService.addBuyerAccount({
        organizationName: 'Lookup Test Co',
        corporateEmail: 'Lookup-Test@Example.com',
      });
      expect(await storeService.getBuyerAccountByEmail('lookup-test@example.com')).toEqual(acc);
      expect(await storeService.getBuyerAccountByEmail('nobody@example.com')).toBeNull();
      expect(await storeService.getBuyerAccountByEmail(undefined)).toBeNull();
    });

    test('processHistoricalPurchaseData attributes its audit log to the requesting buyer account, not the global active one', async () => {
      const requestingBuyerAccount = storeService.addBuyerAccount({
        organizationName: 'Historical Ingest Test Co',
        corporateEmail: 'historical-ingest@example.com',
      });

      await storeService.processHistoricalPurchaseData(
        '1_year',
        [{ companyName: 'Some Vendor', email: 'vendor@some.co' }],
        requestingBuyerAccount
      );

      const lastLog = storeService.getAuditLogs()[0];
      expect(lastLog.userEmail).toBe('historical-ingest@example.com');
    });

    // Same real bug as addVendor's/bulkAddVendors' — this path had its own,
    // slightly different copy of the vulnerable code (it already checked
    // insertVendorAccount's `result.created` afterward and logged a warning,
    // but the password reset had already happened by then; that check was
    // too late to prevent it).
    test('a historical vendor row never touches identity when an account already exists for the email', async () => {
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue({ id: 'existing-user-uuid' });
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({ created: true });
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockResolvedValue({ sent: true });

      try {
        await storeService.processHistoricalPurchaseData(
          '1_year',
          [{ companyName: 'Historical Already-Login Co', email: 'historical-already-login@example.com' }]
        );
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));

        expect(findSpy).toHaveBeenCalledWith('historical-already-login@example.com');
        expect(identitySpy).not.toHaveBeenCalled();
        expect(sendSpy).not.toHaveBeenCalled();
      } finally {
        findSpy.mockRestore();
        identitySpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    test('historical onboarding fails closed when identity lookup is unavailable', async () => {
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockRejectedValue(new Error('identity database unavailable'));
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount');
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail');

      const result = await storeService.processHistoricalPurchaseData(
        '1_year',
        [{ companyName: 'Identity Outage Vendor', email: 'identity-outage@example.com' }]
      );

      expect(result.overallStatus).toBe('FAILED');
      expect(result.failedEmailCount).toBe(1);
      expect(result.failedEmails[0].reason).toContain('identity database unavailable');
      expect(identitySpy).not.toHaveBeenCalled();
      expect(sendSpy).not.toHaveBeenCalled();
      expect(findSpy).toHaveBeenCalledWith('identity-outage@example.com');
    });

    test('historical import does not create a duplicate when the authoritative vendor lookup fails', async () => {
      const hasStorageSpy = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const lookupSpy = jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockRejectedValue(new Error('D1 read unavailable'));
      const upsertSpy = jest.spyOn(domainQueries, 'upsertVendorInDB');
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail');

      try {
        const result = await storeService.processHistoricalPurchaseData(
          '1_year',
          [{ companyName: 'Lookup Outage Vendor', email: 'lookup-outage-vendor@example.com' }]
        );

        expect(lookupSpy).toHaveBeenCalledWith('lookup-outage-vendor@example.com', { fresh: true });
        expect(result.importedCount).toBe(0);
        expect(result.skipped).toEqual([expect.objectContaining({
          row: 1,
          reason: expect.stringContaining('Could not verify whether this vendor already exists'),
        })]);
        expect(storeService.vendors.some((vendor) => vendor.email === 'lookup-outage-vendor@example.com')).toBe(false);
        expect(upsertSpy).not.toHaveBeenCalled();
        expect(sendSpy).not.toHaveBeenCalled();
      } finally {
        sendSpy.mockRestore();
        upsertSpy.mockRestore();
        lookupSpy.mockRestore();
        hasStorageSpy.mockRestore();
      }
    });

    test('historical import preserves cached vendor state when its durable update fails', async () => {
      const existing = {
        id: 'vendor-history-update-outage',
        name: 'Original Vendor Name',
        email: 'history-update-outage@example.com',
        majorCategory: 'Original Category',
        minorCategories: ['Original Subcategory'],
      };
      storeService.vendors.push(existing);
      const hasStorageSpy = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const upsertSpy = jest.spyOn(domainQueries, 'upsertVendorInDB').mockRejectedValue(new Error('D1 write unavailable'));
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail');

      try {
        const result = await storeService.processHistoricalPurchaseData(
          '1_year',
          [{
            companyName: 'Uncommitted Vendor Name',
            email: existing.email,
            majorCategory: 'Uncommitted Category',
            minorCategories: ['Uncommitted Subcategory'],
          }]
        );

        expect(result.importedCount).toBe(0);
        expect(result.skippedCount).toBe(1);
        expect(existing).toMatchObject({
          name: 'Original Vendor Name',
          majorCategory: 'Original Category',
          minorCategories: ['Original Subcategory'],
        });
        expect(sendSpy).not.toHaveBeenCalled();
      } finally {
        storeService.vendors = storeService.vendors.filter((vendor) => vendor !== existing);
        sendSpy.mockRestore();
        upsertSpy.mockRestore();
        hasStorageSpy.mockRestore();
      }
    });

    test('historical onboarding keeps an existing password during a creation race and sends no temporary password', async () => {
      const originalVendors = storeService.vendors;
      const originalBuyerAccounts = storeService.buyerAccounts;
      const originalActiveBuyerAccount = storeService.activeBuyerAccount;
      const buyer = storeService.addBuyerAccount({
        organizationName: 'Historical Race Buyer',
        corporateEmail: 'historical-race-buyer@example.com',
      });
      const existingVendor = {
        id: 'vendor-history-race',
        name: 'Historical Race Vendor',
        email: 'historical-race-vendor@example.com',
        buyerId: buyer.id,
        buyerAccountId: buyer.id,
        buyerEmail: buyer.corporateEmail,
        onboardingEmailStatus: 'pending',
      };
      storeService.vendors = [existingVendor];
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      const insertSpy = jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({
        created: false,
        reason: 'ALREADY_EXISTS',
      });
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockResolvedValue({ sent: true });

      try {
        const result = await storeService.processHistoricalPurchaseData(
          '1_year',
          [{ companyName: existingVendor.name, email: existingVendor.email }],
          buyer
        );

        expect(result.mappedEmailsSent + result.unmappedEmailsSent).toBe(1);
        expect(insertSpy).toHaveBeenCalledWith(expect.objectContaining({ resetExisting: false }));
        expect(sendSpy).toHaveBeenCalledTimes(1);
        expect(sendSpy.mock.calls[0][0].html).not.toContain('Temporary Password');
      } finally {
        storeService.vendors = originalVendors;
        storeService.buyerAccounts = originalBuyerAccounts;
        storeService.activeBuyerAccount = originalActiveBuyerAccount;
        findSpy.mockRestore();
        insertSpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    test('historical onboarding atomically queues an encrypted custom email with a newly created identity', async () => {
      const originalEncryptionKey = process.env.AES_ENCRYPTION_KEY;
      const originalSecretKey = process.env.AES_SECRET_KEY;
      const originalVendors = storeService.vendors;
      process.env.AES_ENCRYPTION_KEY = 'b'.repeat(64);
      delete process.env.AES_SECRET_KEY;
      const buyer = { id: 'buyer-historical-durable', corporateEmail: null, organizationName: 'Durable Buyer' };
      const vendor = {
        id: 'vendor-historical-durable',
        name: 'Historical Durable Vendor',
        email: 'historical-durable@example.com',
        buyerId: null,
        buyerAccountId: buyer.id,
        buyerEmail: null,
        onboardingEmailStatus: 'pending',
        majorCategory: null,
        minorCategories: [],
      };
      storeService.vendors = [vendor];
      const hasStorageSpy = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const upsertSpy = jest.spyOn(domainQueries, 'upsertVendorInDB').mockResolvedValue(vendor);
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({ created: true });
      const buildSpy = jest.spyOn(mailerService, 'buildVendorCategoryMappingEmail').mockReturnValue({
        to: vendor.email,
        subject: 'Historical template A',
        html: '<p>Secure Temporary Password: DurableTemp123!</p>',
      });
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail');
      const enqueueSpy = jest.spyOn(eventOutboxService, 'enqueueEventOutbox');

      try {
        const result = await storeService.processHistoricalPurchaseData(
          '1_year',
          [{
            companyName: vendor.name,
            email: vendor.email,
            contactPerson: 'Mapped Contact',
            phone: '+919999999991',
            location: 'Pune',
            majorCategory: 'Mechanical',
            minorCategories: ['Valves'],
            rating: 4.2,
            score: 84,
            categoriesMappedByBuyer: true,
          }],
          buyer
        );
        expect(domainPool.hasStorage()).toBe(true);
        const identityInput = identitySpy.mock.calls.at(-1)[0];
        expect(identitySpy).toHaveBeenCalled();
        expect(identityInput).toHaveProperty('onboardingEvent');
        const event = identityInput.onboardingEvent;
        const decryptedPayload = cryptoService.decrypt(event.payload.encryptedEmailPayload, {
          additionalData: `vendor-historical-onboarding-email:${vendor.id}`,
        });

        expect(result).toMatchObject({
          mappedEmailsSent: 0,
          mappedEmailsQueued: 1,
          unmappedEmailsSent: 0,
          unmappedEmailsQueued: 0,
          failedEmailCount: 0,
          overallStatus: 'COMPLETED',
        });
        expect(event.eventType).toBe(EVENT_OUTBOX_TYPES.HISTORICAL_VENDOR_ONBOARDING_EMAIL);
        expect(JSON.parse(decryptedPayload)).toEqual(buildSpy.mock.results.at(-1).value);
        expect(JSON.stringify(event)).not.toContain('DurableTemp123!');
        expect(upsertSpy).toHaveBeenCalled();
        expect(sendSpy).not.toHaveBeenCalled();
        expect(enqueueSpy).not.toHaveBeenCalled();
      } finally {
        process.env.AES_ENCRYPTION_KEY = originalEncryptionKey;
        if (originalSecretKey === undefined) delete process.env.AES_SECRET_KEY;
        else process.env.AES_SECRET_KEY = originalSecretKey;
        storeService.vendors = originalVendors;
        hasStorageSpy.mockRestore();
        upsertSpy.mockRestore();
        findSpy.mockRestore();
        identitySpy.mockRestore();
        buildSpy.mockRestore();
        sendSpy.mockRestore();
        enqueueSpy.mockRestore();
      }
    });

    test('historical onboarding queues an encrypted reminder for an existing scoped identity', async () => {
      const originalEncryptionKey = process.env.AES_ENCRYPTION_KEY;
      const originalSecretKey = process.env.AES_SECRET_KEY;
      const originalVendors = storeService.vendors;
      process.env.AES_ENCRYPTION_KEY = 'c'.repeat(64);
      delete process.env.AES_SECRET_KEY;
      const buyer = { id: 'buyer-historical-existing', corporateEmail: 'existing-buyer@example.com', organizationName: 'Existing Buyer' };
      const vendor = {
        id: 'vendor-historical-existing',
        name: 'Historical Existing Vendor',
        email: 'historical-existing@example.com',
        buyerId: null,
        buyerAccountId: null,
        buyerEmail: 'existing-buyer@example.com',
        onboardingEmailStatus: 'failed',
        majorCategory: null,
        minorCategories: [],
      };
      storeService.vendors = [vendor];
      const hasStorageSpy = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const upsertSpy = jest.spyOn(domainQueries, 'upsertVendorInDB').mockResolvedValue(vendor);
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail')
        .mockResolvedValueOnce({ id: 'buyer-identity', orgId: null })
        .mockResolvedValueOnce({ id: 'existing-identity' });
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount');
      const statusSpy = jest.spyOn(storeService, '_persistVendorOnboardingStatus').mockResolvedValue({
        updated: { ...vendor, onboardingEmailStatus: 'pending' },
        warning: null,
      });
      const enqueueSpy = jest.spyOn(eventOutboxService, 'enqueueEventOutbox').mockResolvedValue({ id: 'outbox-historical-existing', status: 'pending' });
      const buildSpy = jest.spyOn(mailerService, 'buildVendorSelfMappingEmail').mockReturnValue({
        to: vendor.email,
        subject: 'Historical reminder',
        html: '<p>Please map your categories.</p>',
      });
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail');

      try {
        const result = await storeService.processHistoricalPurchaseData(
          '1_year',
          [{
            companyName: vendor.name,
            email: vendor.email,
            contactPerson: 'Existing Vendor Contact',
            phone: '+919999999992',
            location: 'Nagpur',
            majorCategory: 'Electrical',
            minorCategories: ['Switchgear'],
            rating: 4.5,
            score: 90,
            categoriesMappedByBuyer: false,
          }],
          buyer
        );

        expect(result.unmappedEmailsQueued).toBe(1);
        expect(result.unmappedEmailsSent).toBe(0);
        expect(identitySpy).not.toHaveBeenCalled();
        expect(statusSpy).toHaveBeenCalledWith(vendor, 'pending');
        expect(enqueueSpy).toHaveBeenCalledWith(EVENT_OUTBOX_TYPES.HISTORICAL_VENDOR_ONBOARDING_EMAIL, vendor.id, expect.objectContaining({
          vendorId: vendor.id,
          encryptedEmailPayload: expect.any(String),
        }));
        expect(sendSpy).not.toHaveBeenCalled();
      } finally {
        process.env.AES_ENCRYPTION_KEY = originalEncryptionKey;
        if (originalSecretKey === undefined) delete process.env.AES_SECRET_KEY;
        else process.env.AES_SECRET_KEY = originalSecretKey;
        storeService.vendors = originalVendors;
        hasStorageSpy.mockRestore();
        upsertSpy.mockRestore();
        findSpy.mockRestore();
        identitySpy.mockRestore();
        statusSpy.mockRestore();
        enqueueSpy.mockRestore();
        buildSpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    test.each([
      ['completed', 1, 0, 0],
      ['processing', 0, 1, 0],
      ['dead', 0, 0, 1],
      ['missing', 0, 0, 1],
    ])('historical mapped email reports the %s outbox state accurately', async (outboxStatus, sent, queued, failed) => {
      const originalEncryptionKey = process.env.AES_ENCRYPTION_KEY;
      const originalSecretKey = process.env.AES_SECRET_KEY;
      const originalVendors = storeService.vendors;
      process.env.AES_ENCRYPTION_KEY = 'd'.repeat(64);
      delete process.env.AES_SECRET_KEY;
      const buyer = { id: `buyer-historical-${outboxStatus}`, corporateEmail: null, organizationName: 'Outbox State Buyer' };
      const vendor = {
        id: `vendor-historical-${outboxStatus}`,
        name: 'Historical Outbox State Vendor',
        email: `historical-${outboxStatus}@example.com`,
        buyerId: buyer.id,
        buyerAccountId: buyer.id,
        buyerEmail: null,
        onboardingEmailStatus: 'pending',
        majorCategory: null,
        minorCategories: [],
      };
      storeService.vendors = [vendor];
      const hasStorageSpy = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const upsertSpy = jest.spyOn(domainQueries, 'upsertVendorInDB').mockResolvedValue(vendor);
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue({ id: 'existing-identity' });
      const statusSpy = jest.spyOn(storeService, '_persistVendorOnboardingStatus').mockResolvedValue({
        updated: { ...vendor, onboardingEmailStatus: outboxStatus === 'dead' ? 'failed' : 'sent' },
        warning: null,
      });
      const enqueueSpy = jest.spyOn(eventOutboxService, 'enqueueEventOutbox').mockResolvedValue(
        outboxStatus === 'missing' ? null : { id: `outbox-${vendor.id}`, status: outboxStatus }
      );
      const buildSpy = jest.spyOn(mailerService, 'buildVendorCategoryMappingEmail').mockReturnValue({
        to: vendor.email,
        subject: 'Historical mapped invite',
        html: '<p>Mapped category invitation</p>',
      });
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail');

      try {
        const result = await storeService.processHistoricalPurchaseData(
          '1_year',
          [{ companyName: vendor.name, email: vendor.email, categoriesMappedByBuyer: true }],
          buyer
        );

        expect(result.mappedEmailsSent).toBe(sent);
        expect(result.mappedEmailsQueued).toBe(queued);
        expect(result.failedEmailCount).toBe(failed);
        expect(result.overallStatus).toBe(failed ? 'FAILED' : 'COMPLETED');
        if (outboxStatus === 'completed') {
          expect(statusSpy).toHaveBeenCalledWith(vendor, 'sent');
        } else if (outboxStatus === 'dead') {
          expect(statusSpy).toHaveBeenCalledWith(vendor, 'failed');
        }
        expect(buildSpy).toHaveBeenCalled();
        expect(sendSpy).not.toHaveBeenCalled();
      } finally {
        process.env.AES_ENCRYPTION_KEY = originalEncryptionKey;
        if (originalSecretKey === undefined) delete process.env.AES_SECRET_KEY;
        else process.env.AES_SECRET_KEY = originalSecretKey;
        storeService.vendors = originalVendors;
        hasStorageSpy.mockRestore();
        upsertSpy.mockRestore();
        findSpy.mockRestore();
        statusSpy.mockRestore();
        enqueueSpy.mockRestore();
        buildSpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    test('historical onboarding fails closed when a stale vendor status cannot be restored to pending', async () => {
      const originalEncryptionKey = process.env.AES_ENCRYPTION_KEY;
      const originalSecretKey = process.env.AES_SECRET_KEY;
      const originalVendors = storeService.vendors;
      process.env.AES_ENCRYPTION_KEY = 'e'.repeat(64);
      delete process.env.AES_SECRET_KEY;
      const buyer = { id: 'buyer-historical-status-write', corporateEmail: null, organizationName: 'Status Write Buyer' };
      const vendor = {
        id: 'vendor-historical-status-write',
        name: 'Historical Status Write Vendor',
        email: 'historical-status-write@example.com',
        buyerId: buyer.id,
        buyerAccountId: buyer.id,
        buyerEmail: null,
        onboardingEmailStatus: 'failed',
        majorCategory: null,
        minorCategories: [],
      };
      storeService.vendors = [vendor];
      const hasStorageSpy = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const upsertSpy = jest.spyOn(domainQueries, 'upsertVendorInDB').mockResolvedValue(vendor);
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue({ id: 'existing-identity' });
      const statusSpy = jest.spyOn(storeService, '_persistVendorOnboardingStatus')
        .mockResolvedValueOnce({ updated: null, warning: '' })
        .mockResolvedValue({ updated: { ...vendor, onboardingEmailStatus: 'failed' }, warning: null });
      const enqueueSpy = jest.spyOn(eventOutboxService, 'enqueueEventOutbox');

      try {
        const result = await storeService.processHistoricalPurchaseData(
          '1_year',
          [{ companyName: vendor.name, email: vendor.email, categoriesMappedByBuyer: false }],
          buyer
        );

        expect(result.failedEmailCount).toBe(1);
        expect(result.failedEmails[0].reason).toContain('Vendor onboarding status could not be saved');
        expect(statusSpy).toHaveBeenCalledWith(vendor, 'pending');
        expect(enqueueSpy).not.toHaveBeenCalled();
      } finally {
        process.env.AES_ENCRYPTION_KEY = originalEncryptionKey;
        if (originalSecretKey === undefined) delete process.env.AES_SECRET_KEY;
        else process.env.AES_SECRET_KEY = originalSecretKey;
        storeService.vendors = originalVendors;
        hasStorageSpy.mockRestore();
        upsertSpy.mockRestore();
        findSpy.mockRestore();
        statusSpy.mockRestore();
        enqueueSpy.mockRestore();
      }
    });

    test('historical onboarding does not create credentials when durable encryption is unconfigured', async () => {
      const originalEncryptionKey = process.env.AES_ENCRYPTION_KEY;
      const originalSecretKey = process.env.AES_SECRET_KEY;
      const originalVendors = storeService.vendors;
      delete process.env.AES_ENCRYPTION_KEY;
      delete process.env.AES_SECRET_KEY;
      const buyer = { id: 'buyer-historical-no-key', corporateEmail: null, organizationName: 'Encryption Required Buyer' };
      const vendor = {
        id: 'vendor-historical-no-key',
        name: 'Historical No Key Vendor',
        email: 'historical-no-key@example.com',
        buyerId: buyer.id,
        buyerAccountId: buyer.id,
        buyerEmail: null,
        onboardingEmailStatus: 'pending',
        majorCategory: null,
        minorCategories: [],
      };
      storeService.vendors = [vendor];
      const hasStorageSpy = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const upsertSpy = jest.spyOn(domainQueries, 'upsertVendorInDB').mockResolvedValue(vendor);
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount');
      const statusSpy = jest.spyOn(storeService, '_persistVendorOnboardingStatus').mockResolvedValue({
        updated: { ...vendor, onboardingEmailStatus: 'failed' },
        warning: null,
      });
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail');

      try {
        const result = await storeService.processHistoricalPurchaseData(
          '1_year',
          [{ companyName: vendor.name, email: vendor.email, categoriesMappedByBuyer: false }],
          buyer
        );

        expect(result.failedEmailCount).toBe(1);
        expect(result.failedEmails[0].reason).toContain('AES_ENCRYPTION_KEY or AES_SECRET_KEY');
        expect(identitySpy).not.toHaveBeenCalled();
        expect(statusSpy).toHaveBeenCalledWith(vendor, 'failed');
        expect(sendSpy).not.toHaveBeenCalled();
      } finally {
        process.env.AES_ENCRYPTION_KEY = originalEncryptionKey;
        if (originalSecretKey === undefined) delete process.env.AES_SECRET_KEY;
        else process.env.AES_SECRET_KEY = originalSecretKey;
        storeService.vendors = originalVendors;
        hasStorageSpy.mockRestore();
        upsertSpy.mockRestore();
        findSpy.mockRestore();
        identitySpy.mockRestore();
        statusSpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    test('processHistoricalPurchaseData rolls back a row whose Postgres write collides with an existing email (409) and reports it as skipped', async () => {
      const requestingBuyerAccount = storeService.addBuyerAccount({
        organizationName: 'Rollback Ingest Test Co',
        corporateEmail: 'rollback-ingest@example.com',
      });
      const originalPool = domainPool.pool;
      domainPool.pool = { query: jest.fn() };
      const conflictErr = new Error('duplicate key value violates unique constraint "vendors_email_key"');
      conflictErr.code = '23505';
      const spy = jest.spyOn(domainQueries, 'upsertVendorInDB').mockRejectedValue(conflictErr);
      const lookupSpy = jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValue(null);

      try {
        const res = await storeService.processHistoricalPurchaseData(
          '1_year',
          [{ companyName: 'Colliding Hist Co', email: 'colliding-hist@example.com' }],
          requestingBuyerAccount
        );
        expect(res.importedCount).toBe(0);
        expect(res.skippedCount).toBe(1);
        expect(res.skipped[0].reason).toBe('A vendor with the email colliding-hist@example.com already exists.');
        expect(storeService.vendors.some((v) => v.email === 'colliding-hist@example.com')).toBe(false);
      } finally {
        domainPool.pool = originalPool;
        spy.mockRestore();
        lookupSpy.mockRestore();
      }
    });

    test('processHistoricalPurchaseData links existing DB vendor on 409 conflict without ReferenceError and updates vendorCode/gstin', async () => {
      const requestingBuyerAccount = storeService.addBuyerAccount({
        organizationName: 'Conflict Link Org',
        corporateEmail: 'conflict-link-buyer@example.com',
      });
      const existingSameBuyer = await storeService.addVendor({
        name: 'Preexisting Buyer Vendor',
        email: 'preexisting-update@example.com',
        buyerId: requestingBuyerAccount.id,
        buyerAccountId: requestingBuyerAccount.id,
        buyerEmail: requestingBuyerAccount.corporateEmail,
        majorCategory: 'Mechanical',
      });
      const originalPool = domainPool.pool;
      domainPool.pool = { query: jest.fn() };
      const conflictErr = new Error('duplicate key value violates unique constraint "vendors_email_key"');
      conflictErr.code = '23505';

      const existingDbVendor = {
        id: 'v-db-existing-409',
        name: 'Existing DB Supplier',
        email: 'link-409@example.com',
        buyerId: null,
        buyerAccountId: null,
        buyerEmail: null,
        addedByBuyerCompany: null,
        vendorCode: null,
        gstin: null,
        majorCategory: 'Electrical',
        minorCategories: ['Cables'],
      };

      const upsertSpy = jest.spyOn(domainQueries, 'upsertVendorInDB').mockImplementation(async (v) => {
        if (String(v.id || '').startsWith('v-hist-')) {
          throw conflictErr;
        }
        return v;
      });
      const lookupSpy = jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValue(existingDbVendor);

      try {
        const res = await storeService.processHistoricalPurchaseData(
          '1_year',
          [
            {
              companyName: 'Preexisting Buyer Vendor Updated',
              email: 'preexisting-update@example.com',
              vendorCode: 'VC-UPD-1',
              gstNumber: '27aaaca1928k1z4',
            },
            {
              companyName: 'Link Conflict Supplier',
              email: 'link-409@example.com',
              vendorCode: 'VC-409',
              gstin: '29bbbbb0000b1z6',
              majorCategory: 'Mechanical',
              minorCategories: ['Pumps'],
            },
          ],
          requestingBuyerAccount
        );
        expect(res.skippedCount).toBe(0);
        const linked = storeService.vendors.find((v) => v.id === 'v-db-existing-409');
        expect(linked).toMatchObject({
          buyerId: requestingBuyerAccount.id,
          buyerAccountId: requestingBuyerAccount.id,
          buyerEmail: 'conflict-link-buyer@example.com',
          addedByBuyerCompany: 'Conflict Link Org',
          vendorCode: 'VC-409',
          gstin: '29BBBBB0000B1Z6',
          majorCategory: 'Mechanical',
          minorCategories: ['Pumps'],
        });
        expect(existingSameBuyer.vendorCode).toBe('VC-UPD-1');
        expect(existingSameBuyer.gstin).toBe('27AAACA1928K1Z4');

        // Also cover linkErr catch when upsertVendorInDB rejects while linking existingInDB
        upsertSpy.mockRejectedValue(conflictErr);
        const failRes = await storeService.processHistoricalPurchaseData(
          '1_year',
          [{ companyName: 'Link Fail Supplier', email: 'link-fail-409@example.com' }],
          requestingBuyerAccount
        );
        expect(failRes.skippedCount).toBe(1);
      } finally {
        domainPool.pool = originalPool;
        upsertSpy.mockRestore();
        lookupSpy.mockRestore();
      }
    });

    test('processHistoricalPurchaseData rolls back a row on an unrelated DB failure (500) and reports it as skipped', async () => {
      const requestingBuyerAccount = storeService.addBuyerAccount({
        organizationName: 'DB Down Ingest Test Co',
        corporateEmail: 'db-down-ingest@example.com',
      });
      const originalPool = domainPool.pool;
      domainPool.pool = { query: jest.fn() };
      const spy = jest.spyOn(domainQueries, 'upsertVendorInDB').mockRejectedValue(new Error('ECONNREFUSED'));
      const lookupSpy = jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValue(null);

      try {
        const res = await storeService.processHistoricalPurchaseData(
          '1_year',
          [{ companyName: 'DB Down Hist Co', email: 'db-down-hist@example.com' }],
          requestingBuyerAccount
        );
        expect(res.importedCount).toBe(0);
        expect(res.skippedCount).toBe(1);
        expect(res.skipped[0].reason).toBe('Could not be saved — try again.');
        expect(storeService.vendors.some((v) => v.email === 'db-down-hist@example.com')).toBe(false);
      } finally {
        domainPool.pool = originalPool;
        spy.mockRestore();
        lookupSpy.mockRestore();
      }
    });

    test('processHistoricalPurchaseData sends an onboarding reminder for a row that already exists within the same buyer scope', async () => {
      const requestingBuyerAccount = storeService.addBuyerAccount({
        organizationName: 'Repeat Ingest Test Co',
        corporateEmail: 'repeat-ingest@example.com',
      });
      jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({ created: true });
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockResolvedValue({ sent: true });

      try {
        const first = await storeService.processHistoricalPurchaseData(
          '1_year',
          [{ companyName: 'Repeat Vendor Co', email: 'repeat-vendor@example.com' }],
          requestingBuyerAccount
        );
        expect(first.importedCount).toBe(1);

        const second = await storeService.processHistoricalPurchaseData(
          '1_year',
          [{ companyName: 'Repeat Vendor Co', email: 'repeat-vendor@example.com' }],
          requestingBuyerAccount
        );
        expect(second.importedCount).toBe(0);
        expect(second.skippedCount).toBe(0);
        await new Promise((resolve) => setImmediate(resolve));
        expect(sendSpy).toHaveBeenCalled();
      } finally {
        sendSpy.mockRestore();
      }
    });

    // Step 5 of the buyer setup wizard previews "Template A" (PO-history
    // match) / "Template B" (no match) per vendor — these pin that the real
    // send actually honors what was previewed, instead of always sending the
    // generic onboarding email regardless of categoriesMappedByBuyer.
    test('processHistoricalPurchaseData sends Template A to a vendor the buyer mapped from PO history', async () => {
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({ created: true });
      const categoryMappedSpy = jest
        .spyOn(mailerService, 'buildVendorCategoryMappingEmail')
        .mockReturnValue({ to: 'mapped-hist@example.com', subject: 'Template A', html: '<p>A</p>' });
      const selfMapSpy = jest.spyOn(mailerService, 'buildVendorSelfMappingEmail');
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockResolvedValue({ sent: true });

      try {
        await storeService.processHistoricalPurchaseData('1_year', [
          {
            companyName: 'Mapped Hist Co',
            email: 'mapped-hist@example.com',
            phone: '+91 98765 43210',
            categoriesMappedByBuyer: true,
            majorCategory: 'Industrial Valves',
            minorCategories: ['Ball Valves'],
          },
        ]);
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));

        expect(categoryMappedSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            majorCategory: 'Industrial Valves',
            minorCategories: ['Ball Valves'],
            contactPhone: '+91 98765 43210',
          })
        );
        expect(selfMapSpy).not.toHaveBeenCalled();
      } finally {
        findSpy.mockRestore();
        identitySpy.mockRestore();
        categoryMappedSpy.mockRestore();
        selfMapSpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    test('processHistoricalPurchaseData sends Template B to a vendor with no PO history match', async () => {
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({ created: true });
      const categoryMappedSpy = jest.spyOn(mailerService, 'buildVendorCategoryMappingEmail');
      const selfMapSpy = jest
        .spyOn(mailerService, 'buildVendorSelfMappingEmail')
        .mockReturnValue({ to: 'unmapped-hist@example.com', subject: 'Template B', html: '<p>B</p>' });
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockResolvedValue({ sent: true });

      try {
        await storeService.processHistoricalPurchaseData('1_year', [
          {
            companyName: 'Unmapped Hist Co',
            email: 'unmapped-hist@example.com',
            phone: '+91 98765 43210',
            categoriesMappedByBuyer: false,
          },
        ]);
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));

        expect(selfMapSpy).toHaveBeenCalledWith(expect.objectContaining({ contactPhone: '+91 98765 43210' }));
        expect(categoryMappedSpy).not.toHaveBeenCalled();
      } finally {
        findSpy.mockRestore();
        identitySpy.mockRestore();
        categoryMappedSpy.mockRestore();
        selfMapSpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    test('processHistoricalPurchaseData dispatches both Template A and B in a single action and tracks failures and deduplication on retry', async () => {
      const findSpy = jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      const identitySpy = jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({ created: true });
      const categoryMappedSpy = jest
        .spyOn(mailerService, 'buildVendorCategoryMappingEmail')
        .mockImplementation(({ to }) => ({ to, subject: 'Template A', html: '<p>A</p>' }));
      const selfMapSpy = jest
        .spyOn(mailerService, 'buildVendorSelfMappingEmail')
        .mockImplementation(({ to }) => ({ to, subject: 'Template B', html: '<p>B</p>' }));
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockImplementation(async (payload) => {
        if (payload.to === 'failing-vendor@example.com') {
          return { sent: false, reason: 'Mailbox full' };
        }
        return { sent: true };
      });

      try {
        const result = await storeService.processHistoricalPurchaseData('2_years', [
          {
            companyName: 'Mapped Supplier Co',
            email: 'mapped-both@example.com',
            categoriesMappedByBuyer: true,
            majorCategory: 'Mechanical',
            minorCategories: ['Valves'],
          },
          {
            companyName: 'Unmapped Supplier Co',
            email: 'unmapped-both@example.com',
            categoriesMappedByBuyer: false,
          },
          {
            companyName: 'Failing Email Supplier Co',
            email: 'failing-vendor@example.com',
            categoriesMappedByBuyer: false,
          },
          {
            companyName: 'Invalid Email Supplier Co',
            email: 'invalid-email-address',
            categoriesMappedByBuyer: true,
          },
        ]);

        expect(result.success).toBe(true);
        expect(result.totalProcessed).toBe(4);
        expect(result.mappedCount).toBe(2);
        expect(result.unmappedCount).toBe(2);
        expect(result.mappedEmailsSent).toBe(1);
        expect(result.unmappedEmailsSent).toBe(1);
        expect(result.failedEmailCount).toBe(2);
        expect(result.overallStatus).toBe('COMPLETED_WITH_FAILURES');
        expect(categoryMappedSpy).toHaveBeenCalled();
        expect(selfMapSpy).toHaveBeenCalled();

        // Safe retry: previously sent vendors must not be emailed again
        const retryResult = await storeService.processHistoricalPurchaseData('2_years', [
          {
            companyName: 'Mapped Supplier Co',
            email: 'mapped-both@example.com',
            categoriesMappedByBuyer: true,
            majorCategory: 'Mechanical',
            minorCategories: ['Valves'],
          },
        ]);
        expect(retryResult.mappedEmailsSent).toBe(1);
      } finally {
        findSpy.mockRestore();
        identitySpy.mockRestore();
        categoryMappedSpy.mockRestore();
        selfMapSpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    test('updateRFQ & addQuoteToRFQ', () => {
      const updated = storeService.updateRFQ(rfqId, { targetSavings: '20%' });
      expect(updated.targetSavings).toBe('20%');

      const nullUpdate = storeService.updateRFQ('invalid-id', {});
      expect(nullUpdate).toBeNull();

      const quoteRes = storeService.addQuoteToRFQ(rfqId, {
        vendorName: 'Steel Corp',
        unitPrice: 2500,
        totalPrice: 25000,
      });
      expect(quoteRes.quotes.length).toBeGreaterThan(0);

      const failQuote = storeService.addQuoteToRFQ('invalid-id', {});
      expect(failQuote).toBeNull();
    });
  });

  describe('Notifications', () => {
    test('createRFQ raises no notification for a category-only match — an invite is required first', async () => {
      const covering = storeService.addVendor({
        name: 'Pumps R Us',
        email: 'pumps@example.com',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: [],
      });
      const minorMatch = storeService.addVendor({
        name: 'Minor Match Co',
        email: 'minor@example.com',
        majorCategory: 'Something Else',
        minorCategories: ['pumps & accessories'], // casing deliberately different
      });

      const rfq = storeService.createRFQ({ title: 'Centrifugal Pumps', category: 'Pumps & Accessories', sourcingMode: 'mode_3' });
      expect(storeService.getNotificationsFor('vendor', covering.id)).toHaveLength(0);
      expect(storeService.getNotificationsFor('vendor', minorMatch.id)).toHaveLength(0);

      // Only the vendor carrying the RFQ's minor is a candidate. The vendor whose
      // major category alone matches is not. A Category Manager can still invite it
      // by hand, and that fires exactly one 'rfq_category_match' notification.
      const candidates = storeService.candidateVendorsForRFQ(rfq).map((c) => c.id);
      expect(candidates).toContain(minorMatch.id);
      expect(candidates).not.toContain(covering.id);

      await storeService.inviteVendorsToRFQ(rfq.id, [covering.id], 'cm@ex.com');
      const forCovering = storeService.getNotificationsFor('vendor', covering.id);
      expect(forCovering).toHaveLength(1);
      expect(forCovering[0]).toMatchObject({ recipientType: 'vendor', kind: 'rfq_category_match', rfqNumber: rfq.rfqNumber, read: false });
      expect(storeService.getNotificationsFor('vendor', minorMatch.id)).toHaveLength(0);
      expect(storeService.getUnreadNotificationCountFor('vendor', covering.id)).toBe(1);
    });

    test('createRFQ raises nothing when the RFQ has no category', () => {
      const vendor = storeService.addVendor({
        name: 'No Category Vendor',
        email: 'nocat@example.com',
        majorCategory: 'Raw Material',
        minorCategories: [],
      });
      storeService.createRFQ({ title: 'Uncategorised', category: null });
      expect(storeService.getNotificationsFor('vendor', vendor.id)).toHaveLength(0);
    });

    test('addQuoteToRFQ notifies the RFQ owning buyer, resolved from buyerAccountId', () => {
      const buyer = storeService.addBuyerAccount({
        organizationName: 'Quote Notify Co',
        corporateEmail: 'quote-notify@example.com',
      });
      const rfq = storeService.createRFQ({ title: 'Steel', category: 'Raw Material' }, buyer);

      storeService.addQuoteToRFQ(rfq.id, { vendorId: 'v-x', vendorName: 'Bidder Co', unitPrice: 100, totalPrice: 1000 });

      const forBuyer = storeService
        .getNotificationsFor('buyer', buyer.id)
        .filter((n) => n.kind === 'quote_received');
      expect(forBuyer).toHaveLength(1);
      expect(forBuyer[0]).toMatchObject({
        rfqNumber: rfq.rfqNumber,
        meta: { vendorName: 'Bidder Co', totalPrice: 1000 },
      });
    });

    test('addQuoteToRFQ notifies nothing for an RFQ with no owning buyer', () => {
      const before = storeService.notifications.length;
      // createRFQ with no requesting account and no active account resolves
      // buyerAccountId to null.
      const rfq = storeService.createRFQ({ title: 'Ownerless', category: 'Raw Material' });
      if (rfq.buyerAccountId) return; // environment has an active account; skip
      storeService.addQuoteToRFQ(rfq.id, { vendorId: 'v-y', vendorName: 'X', unitPrice: 1 });
      const quoteNotifs = storeService.notifications
        .slice(0, storeService.notifications.length - before)
        .filter((n) => n.kind === 'quote_received');
      expect(quoteNotifs).toHaveLength(0);
    });

    test('markNotificationRead only flips the caller’s own notification', async () => {
      const vendor = storeService.addVendor({
        name: 'Read Test Vendor',
        email: 'readtest@example.com',
        majorCategory: 'Valves',
        minorCategories: [],
      });
      const rfq = storeService.createRFQ({ title: 'Valves RFQ', category: 'Valves' });
      await storeService.inviteVendorsToRFQ(rfq.id, [vendor.id], 'cm@ex.com');
      const [notification] = storeService.getNotificationsFor('vendor', vendor.id);

      // Wrong recipient id → treated as not found, nothing changes.
      expect(storeService.markNotificationRead(notification.id, 'vendor', 'someone-else')).toBeNull();
      expect(storeService.getNotificationsFor('vendor', vendor.id)[0].read).toBe(false);

      const updated = storeService.markNotificationRead(notification.id, 'vendor', vendor.id);
      expect(updated.read).toBe(true);
      // Idempotent: a second call is a no-op that still returns the row.
      expect(storeService.markNotificationRead(notification.id, 'vendor', vendor.id).read).toBe(true);
    });

    test('markAllNotificationsRead clears every unread notification for one recipient', async () => {
      const vendor = storeService.addVendor({
        name: 'Bulk Read Vendor',
        email: 'bulkread@example.com',
        majorCategory: 'Compressors & Accessories',
        minorCategories: [],
      });
      const rfqA = storeService.createRFQ({ id: 'rfq-bulk-read-a', title: 'Compressor A', category: 'Compressors & Accessories' });
      const rfqB = storeService.createRFQ({ id: 'rfq-bulk-read-b', title: 'Compressor B', category: 'Compressors & Accessories' });
      await storeService.inviteVendorsToRFQ(rfqA.id, [vendor.id], 'cm@ex.com');
      await storeService.inviteVendorsToRFQ(rfqB.id, [vendor.id], 'cm@ex.com');

      expect(storeService.getUnreadNotificationCountFor('vendor', vendor.id)).toBe(2);
      expect(storeService.markAllNotificationsRead('vendor', vendor.id)).toBe(2);
      expect(storeService.getUnreadNotificationCountFor('vendor', vendor.id)).toBe(0);
      // Nothing left to change on a second sweep.
      expect(storeService.markAllNotificationsRead('vendor', vendor.id)).toBe(0);
    });

    test('durable mark-read persists before changing the cached notification', async () => {
      const notification = {
        id: 'ntf-durable-read-success',
        recipientType: 'vendor',
        recipientId: 'vendor-durable-read',
        read: false,
      };
      storeService.notifications.unshift(notification);
      const hasStorage = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const persist = jest.spyOn(domainQueries, 'markNotificationReadInDB').mockResolvedValue(true);

      try {
        const updated = await storeService.markNotificationReadDurably(
          notification.id,
          notification.recipientType,
          notification.recipientId
        );

        expect(persist).toHaveBeenCalledWith(notification.id, 'vendor', 'vendor-durable-read');
        expect(updated).toMatchObject({ id: notification.id, read: true });
        expect(notification.read).toBe(true);
      } finally {
        storeService.notifications = storeService.notifications.filter((item) => item.id !== notification.id);
        persist.mockRestore();
        hasStorage.mockRestore();
      }
    });

    test('durable mark-read removes a stale cached notification when the persisted row is absent', async () => {
      const notification = {
        id: 'ntf-durable-read-missing',
        recipientType: 'vendor',
        recipientId: 'vendor-durable-read',
        read: false,
      };
      storeService.notifications.unshift(notification);
      const hasStorage = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const persist = jest.spyOn(domainQueries, 'markNotificationReadInDB').mockResolvedValue(false);

      try {
        await expect(storeService.markNotificationReadDurably(
          notification.id,
          notification.recipientType,
          notification.recipientId
        )).resolves.toBeNull();
        expect(storeService.notifications).not.toContain(notification);
      } finally {
        storeService.notifications = storeService.notifications.filter((item) => item.id !== notification.id);
        persist.mockRestore();
        hasStorage.mockRestore();
      }
    });

    test('durable mark-read preserves cached state and returns retryable failure when persistence rejects', async () => {
      const notification = {
        id: 'ntf-durable-read-failure',
        recipientType: 'vendor',
        recipientId: 'vendor-durable-read',
        read: false,
      };
      storeService.notifications.unshift(notification);
      const hasStorage = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const persist = jest.spyOn(domainQueries, 'markNotificationReadInDB').mockRejectedValue(new Error('D1 unavailable'));

      try {
        await expect(storeService.markNotificationReadDurably(
          notification.id,
          notification.recipientType,
          notification.recipientId
        )).rejects.toMatchObject({ statusCode: 503, code: 'PERSISTENCE_UNAVAILABLE', retryable: true });
        expect(notification.read).toBe(false);
      } finally {
        storeService.notifications = storeService.notifications.filter((item) => item.id !== notification.id);
        persist.mockRestore();
        hasStorage.mockRestore();
      }
    });

    test('durable mark-read uses the in-memory path only when storage is unconfigured', async () => {
      const notification = {
        id: 'ntf-durable-read-local',
        recipientType: 'vendor',
        recipientId: 'vendor-local-read',
        read: false,
      };
      storeService.notifications.unshift(notification);
      const hasStorage = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(false);

      try {
        await expect(storeService.markNotificationReadDurably(
          notification.id,
          notification.recipientType,
          notification.recipientId
        )).resolves.toMatchObject({ read: true });
        expect(notification.read).toBe(true);
      } finally {
        storeService.notifications = storeService.notifications.filter((item) => item.id !== notification.id);
        hasStorage.mockRestore();
      }
    });

    test('durable mark-all updates scoped cache only after the database confirms success', async () => {
      const notifications = [
        { id: 'ntf-durable-all-a', recipientType: 'buyer', recipientId: 'buyer-durable-all', read: false },
        { id: 'ntf-durable-all-b', recipientType: 'buyer', recipientId: 'buyer-durable-all', read: true },
        { id: 'ntf-durable-all-other', recipientType: 'buyer', recipientId: 'buyer-other', read: false },
      ];
      storeService.notifications.unshift(...notifications);
      const hasStorage = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const persist = jest.spyOn(domainQueries, 'markAllNotificationsReadInDB').mockResolvedValue(1);

      try {
        await expect(storeService.markAllNotificationsReadDurably('buyer', 'buyer-durable-all')).resolves.toBe(1);
        expect(persist).toHaveBeenCalledWith('buyer', 'buyer-durable-all');
        expect(notifications.map((item) => item.read)).toEqual([true, true, false]);
      } finally {
        storeService.notifications = storeService.notifications.filter((item) => !item.id.startsWith('ntf-durable-all-'));
        persist.mockRestore();
        hasStorage.mockRestore();
      }
    });

    test('durable mark-all preserves cached unread flags when persistence rejects', async () => {
      const notification = {
        id: 'ntf-durable-all-failure',
        recipientType: 'buyer',
        recipientId: 'buyer-durable-all',
        read: false,
      };
      storeService.notifications.unshift(notification);
      const hasStorage = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const persist = jest.spyOn(domainQueries, 'markAllNotificationsReadInDB').mockRejectedValue(new Error('D1 unavailable'));

      try {
        await expect(storeService.markAllNotificationsReadDurably('buyer', 'buyer-durable-all'))
          .rejects.toMatchObject({ statusCode: 503, code: 'PERSISTENCE_UNAVAILABLE', retryable: true });
        expect(notification.read).toBe(false);
      } finally {
        storeService.notifications = storeService.notifications.filter((item) => item.id !== notification.id);
        persist.mockRestore();
        hasStorage.mockRestore();
      }
    });

    test('durable mark-all uses memory when no database is configured', async () => {
      const notification = {
        id: 'ntf-durable-all-local',
        recipientType: 'buyer',
        recipientId: 'buyer-local-all',
        read: false,
      };
      storeService.notifications.unshift(notification);
      const hasStorage = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(false);

      try {
        await expect(storeService.markAllNotificationsReadDurably('buyer', 'buyer-local-all')).resolves.toBe(1);
        expect(notification.read).toBe(true);
      } finally {
        storeService.notifications = storeService.notifications.filter((item) => item.id !== notification.id);
        hasStorage.mockRestore();
      }
    });

    test('getNotificationsFor returns an empty list when no recipient id is given', () => {
      expect(storeService.getNotificationsFor('vendor', null)).toEqual([]);
    });

    test('vendorCoversCategory handles a null category, a whitespace category and a vendor with no category arrays', () => {
      const bareVendor = storeService.addVendor({ name: 'Bare Vendor', email: 'bare@example.com', majorCategory: 'Bearings' });
      expect(storeService.vendorCoversCategory(bareVendor, null)).toBe(false);
      expect(storeService.vendorCoversCategory(bareVendor, '   ')).toBe(false);
      expect(storeService.vendorCoversCategory(bareVendor, 'Bearings')).toBe(true);
      // A whitespace-only category on a real RFQ matches nobody.
      storeService.createRFQ({ title: 'Whitespace Category RFQ', category: '   ' });
      expect(storeService.getNotificationsFor('vendor', bareVendor.id)).toHaveLength(0);
    });

    test('addQuoteToRFQ still notifies the buyer for a quote with no vendorId', () => {
      const buyer = storeService.addBuyerAccount({
        organizationName: 'No VendorId Co',
        corporateEmail: 'no-vendorid@example.com',
      });
      const rfq = storeService.createRFQ({ title: 'No VendorId RFQ', category: 'Raw Material' }, buyer);
      storeService.addQuoteToRFQ(rfq.id, { unitPrice: 9, totalPrice: 9 });
      const forBuyer = storeService
        .getNotificationsFor('buyer', buyer.id)
        .filter((n) => n.kind === 'quote_received' && n.rfqNumber === rfq.rfqNumber);
      expect(forBuyer).toHaveLength(1);
    });
  });

  describe('Vendor RFQ visibility (vendorCoversRFQ / candidateVendorsForRFQ / getRFQsForVendor)', () => {
    test('category match alone no longer grants vendorCoversRFQ — only produces a candidate pool', () => {
      const v = storeService.addVendor({ name: 'Signal Vendor', email: 'signal@ex.com', majorCategory: 'Pumps & Accessories' });

      // Not invited, not added by the buyer — category alone is not enough.
      expect(storeService.vendorCoversRFQ(v, { category: 'pumps & accessories' })).toBe(false);
      expect(
        storeService.vendorCoversRFQ(v, {
          category: null,
          extractedEntities: [{ minorCategory: 'Pumps & Accessories' }],
        })
      ).toBe(false);
    });

    test('candidateVendorsForRFQ lists every category-matched vendor, flagging who is already invited', async () => {
      const matched = storeService.addVendor({ name: 'Candidate Vendor', email: 'candidate@ex.com', majorCategory: 'Candidate-Cat' });
      storeService.addVendor({ name: 'Unmatched Vendor', email: 'unmatched@ex.com', majorCategory: 'Some-Other-Cat' });
      const rfq = storeService.createRFQ({ title: 'Candidate pool RFQ', category: 'Candidate-Cat', sourcingMode: 'mode_3' });

      const candidates = storeService.candidateVendorsForRFQ(rfq);
      expect(candidates.map((c) => c.id)).toContain(matched.id);
      expect(candidates.map((c) => c.id)).not.toContain('unmatched');
      expect(candidates.find((c) => c.id === matched.id).alreadyInvited).toBe(false);

      await storeService.inviteVendorsToRFQ(rfq.id, [matched.id], 'cm@ex.com');
      const afterInvite = storeService.candidateVendorsForRFQ(storeService.getRFQById(rfq.id));
      expect(afterInvite.find((c) => c.id === matched.id).alreadyInvited).toBe(true);
    });

    test('a vendor the buyer added sees that buyer’s RFQ only when their own category also covers it', () => {
      const v = storeService.addVendor({
        name: 'Rostered Vendor',
        email: 'rostered@ex.com',
        majorCategory: 'Bearings',
        addedByBuyerCompany: 'Acme Buyer Co',
      });
      // Same buyer, but the RFQ's category has nothing to do with this
      // vendor's own category — a private-roster relationship grants
      // eligibility, it never bypasses relevance (BUGS: Version 1 RFQs were
      // reaching every vendor the buyer had ever uploaded, not just the
      // ones actually relevant to the RFQ).
      expect(storeService.vendorCoversRFQ(v, { category: 'Cables', buyerAccountName: 'Acme Buyer Co' })).toBe(false);
      expect(storeService.vendorCoversRFQ(v, { category: 'Bearings', buyerAccountName: 'Acme Buyer Co' })).toBe(true);
      expect(storeService.vendorCoversRFQ(v, { category: 'Bearings', buyerAccountName: 'Other Co' })).toBe(false);
    });

    test('an explicitly invited vendor (assignedVendors) sees the RFQ regardless of category', () => {
      const v = storeService.addVendor({ name: 'Invited Vendor', email: 'invited@ex.com', majorCategory: 'Bearings' });
      expect(
        storeService.vendorCoversRFQ(v, { category: 'Cables', assignedVendors: [{ email: 'INVITED@ex.com' }] })
      ).toBe(true);
      expect(storeService.vendorCoversRFQ(v, { category: 'Cables', assignedVendors: [{ id: v.id }] })).toBe(true);
    });

    test('a vendor with no category profile at all matches nothing (not even as a candidate)', () => {
      const v = storeService.addVendor({ name: 'No Cat Vendor', email: 'nocat2@ex.com' });
      v.majorCategory = '';
      expect(storeService.vendorCoversRFQ(v, { category: 'Anything' })).toBe(false);
      expect(storeService.candidateVendorsForRFQ({ category: 'Anything' }).map((c) => c.id)).not.toContain(v.id);
    });

    test('getRFQsForVendor only returns invited/added RFQs — category match alone is not enough; an unknown vendor gets []', async () => {
      const v = storeService.addVendor({ name: 'Scope Vendor', email: 'scope@ex.com', majorCategory: 'Valves-Scope-Test' });
      // Explicit distinct ids: createRFQ's default id is `rfq-${Date.now()}`,
      // so two calls in the same millisecond can otherwise collide.
      const notInvited = storeService.createRFQ({ id: 'rfq-scope-test-1', title: 'Valves enquiry, not invited', category: 'Valves-Scope-Test', sourcingMode: 'mode_3' });
      storeService.createRFQ({ id: 'rfq-scope-test-2', title: 'Cables enquiry', category: 'Cables-Scope-Test', sourcingMode: 'mode_3' });

      let visible = storeService.getRFQsForVendor('scope@ex.com');
      expect(visible.map((r) => r.rfqNumber)).not.toContain(notInvited.rfqNumber);

      await storeService.inviteVendorsToRFQ(notInvited.id, [v.id], 'cm@ex.com');
      visible = storeService.getRFQsForVendor('scope@ex.com');
      expect(visible.map((r) => r.rfqNumber)).toContain(notInvited.rfqNumber);
      expect(visible.every((r) => storeService.vendorCoversRFQ(v, r))).toBe(true);
      expect(visible.some((r) => r.title === 'Cables enquiry')).toBe(false);

      expect(storeService.getRFQsForVendor('ghost@nowhere.test')).toEqual([]);
    });

    // Regression coverage for a real production bug: createRFQ's network-wide
    // category-matched auto-invite used to run for BOTH mode_1 and mode_2,
    // even though mode_1 is explicitly advertised to buyers as "🔒 Private
    // Roster Only" / "strictly dispatched to your private, pre-approved
    // supplier network" (ingestion-wizard.tsx) — a vendor never added to a
    // buyer's own roster was silently assigned a mode_1 RFQ anyway. Only
    // mode_2 ("Hybrid Sourcing Pool: Private Roster + AI Routing") is meant
    // to reach out beyond the buyer's own roster.
    test('createRFQ auto-invites category-matched network vendors for mode_2 but never for mode_1', () => {
      const networkVendor = storeService.addVendor({
        name: 'Network Only Vendor',
        email: 'network-only@ex.com',
        majorCategory: 'Mode-Scope-Cat',
      });

      const mode1RFQ = storeService.createRFQ({
        id: 'rfq-mode1-scope-test',
        title: 'Mode 1 enquiry',
        category: 'Mode-Scope-Cat',
        sourcingMode: 'mode_1',
      });
      const mode2RFQ = storeService.createRFQ({
        id: 'rfq-mode2-scope-test',
        title: 'Mode 2 enquiry',
        category: 'Mode-Scope-Cat',
        sourcingMode: 'mode_2',
      });

      expect((mode1RFQ.assignedVendors || []).map((v) => v.id)).not.toContain(networkVendor.id);
      expect((mode2RFQ.assignedVendors || []).map((v) => v.id)).toContain(networkVendor.id);
    });

    test('createRFQ dynamically calculates and sets procucevVendorCount for Version 0, Version 2, and Version 3 based on category matches', () => {
      const vA = storeService.addVendor({
        name: 'Dynamic Procucev Vendor Alpha',
        email: 'dyn-alpha@ex.com',
        majorCategory: 'Dyn-Vendor-Cat-1',
        rating: 4.8,
      });
      const vB = storeService.addVendor({
        name: 'Dynamic Procucev Vendor Beta',
        email: 'dyn-beta@ex.com',
        majorCategory: 'Dyn-Vendor-Cat-1',
        rating: 4.5,
      });
      const vC = storeService.addVendor({
        name: 'Dynamic Procucev Vendor Gamma',
        email: 'dyn-gamma@ex.com',
        majorCategory: 'Dyn-Vendor-Cat-1',
        rating: 4.2,
      });

      // Version 0: Procucev network vendors auto-populated
      const rfqV0 = storeService.createRFQ({
        id: 'rfq-dyn-v0-test',
        title: 'Dynamic V0 RFQ',
        category: 'Dyn-Vendor-Cat-1',
        sourcingMode: 'mode_0',
      });
      expect(rfqV0.procucevVendorCount).toBe(3);
      expect(storeService.getProcucevVendorCount(rfqV0)).toBe(3);

      // Version 2: Hybrid sourcing auto-populates network vendors
      const rfqV2 = storeService.createRFQ({
        id: 'rfq-dyn-v2-test',
        title: 'Dynamic V2 RFQ',
        category: 'Dyn-Vendor-Cat-1',
        sourcingMode: 'mode_2',
      });
      expect(rfqV2.procucevVendorCount).toBe(3);
      expect(storeService.getProcucevVendorCount(rfqV2)).toBe(3);

      // Version 3: AI Autonomous Sourcing dynamically evaluates Procucev candidate network vendors
      const rfqV3 = storeService.createRFQ({
        id: 'rfq-dyn-v3-test',
        title: 'Dynamic V3 RFQ',
        category: 'Dyn-Vendor-Cat-1',
        sourcingMode: 'mode_3',
      });
      expect(rfqV3.procucevVendorCount).toBe(3);
      expect(storeService.getProcucevVendorCount(rfqV3)).toBe(3);

      // Version 1: Private roster only -> procucevVendorCount is 0
      const rfqV1 = storeService.createRFQ({
        id: 'rfq-dyn-v1-test',
        title: 'Dynamic V1 RFQ',
        category: 'Dyn-Vendor-Cat-1',
        sourcingMode: 'mode_1',
      });
      expect(rfqV1.procucevVendorCount).toBe(0);

      // Different RFQ category with only 1 matching vendor updates dynamically
      storeService.addVendor({
        name: 'Single Cat Vendor',
        email: 'single-cat@ex.com',
        majorCategory: 'Dyn-Single-Cat',
      });
      const rfqSingle = storeService.createRFQ({
        id: 'rfq-dyn-single-test',
        title: 'Single Category RFQ',
        category: 'Dyn-Single-Cat',
        sourcingMode: 'mode_3',
      });
      expect(rfqSingle.procucevVendorCount).toBe(1);

      // Unmatched category has 0 procucevVendorCount
      const rfqEmpty = storeService.createRFQ({
        id: 'rfq-dyn-empty-test',
        title: 'Unmatched Category RFQ',
        category: 'Non-Existent-Category-XYZ',
        sourcingMode: 'mode_0',
      });
      expect(rfqEmpty.procucevVendorCount).toBe(0);

      // getProcucevVendorCount handles null/empty/legacy objects
      expect(storeService.getProcucevVendorCount(null)).toBe(0);
      expect(storeService.getProcucevVendorCount({ sourcingMode: 'mode_0', assignedVendors: [{ id: vA.id }] })).toBe(1);
    });

    describe('resolveProcucevVendorCountFromDB (DB-backed count for the V2/V3 success popup)', () => {
      afterEach(() => {
        jest.restoreAllMocks();
      });

      test('counts category-matched public Procucev vendors from the database, not the capped in-memory subset', async () => {
        // The real directory lives in Postgres; the in-memory subset here has no
        // matching vendor (count 0 — the exact bug). The DB total must win, and
        // the match must include the minor-category signal, not just the header.
        const originalPool = domainPool.pool;
        domainPool.pool = { query: jest.fn() }; // truthy sentinel: a pool is configured
        const countSpy = jest
          .spyOn(domainQueries, 'countPublicVendorsMatchingCategories')
          .mockResolvedValue(20);

        try {
          const rfqV2 = {
            sourcingMode: 'mode_2',
            category: null,
            extractedEntities: [{ majorCategory: 'Raw Material', minorCategory: 'Steels' }],
            assignedVendors: [],
          };
          const count = await storeService.resolveProcucevVendorCountFromDB(rfqV2);

          expect(count).toBe(20);
          // An RFQ that names a minor is counted by that minor only (lower-case, with its
          // singular/plural stem), not by its major.
          const passedSignals = countSpy.mock.calls[0][0];
          expect(passedSignals).toEqual(['steels', 'steel']);
        } finally {
          domainPool.pool = originalPool;
        }
      });

      test('an explicit Procucev assignment wins over any DB count', async () => {
        const originalPool = domainPool.pool;
        domainPool.pool = { query: jest.fn() };
        const countSpy = jest.spyOn(domainQueries, 'countPublicVendorsMatchingCategories');

        try {
          const rfqV2 = {
            sourcingMode: 'mode_2',
            category: 'Lighting',
            extractedEntities: [],
            assignedVendors: [{ name: 'Procucev Assigned', source: 'procucev_network' }],
          };
          const count = await storeService.resolveProcucevVendorCountFromDB(rfqV2);
          expect(count).toBe(1);
          expect(countSpy).not.toHaveBeenCalled();
        } finally {
          domainPool.pool = originalPool;
        }
      });

      test('falls back to the in-memory count when no DB pool is configured', async () => {
        const originalPool = domainPool.pool;
        domainPool.pool = null; // no storage
        try {
          const rfqV2 = { sourcingMode: 'mode_2', category: 'Lighting', extractedEntities: [], assignedVendors: [] };
          const count = await storeService.resolveProcucevVendorCountFromDB(rfqV2);
          expect(typeof count).toBe('number');
          expect(count).toBeGreaterThanOrEqual(0);
        } finally {
          domainPool.pool = originalPool;
        }
      });

      test('returns 0 for non-network versions (V1) and for a null RFQ', async () => {
        expect(await storeService.resolveProcucevVendorCountFromDB(null)).toBe(0);
        expect(
          await storeService.resolveProcucevVendorCountFromDB({ sourcingMode: 'mode_1', category: 'Lighting' })
        ).toBe(0);
      });

      test('when the category match is 0, falls back to the public Procucev network total (never a misleading 0)', async () => {
        // The real-world failure: an email/BOQ RFQ whose category labels do not
        // line up with how vendors were tagged, so category matching yields 0.
        // The popup must still show how large the reachable network is.
        const originalPool = domainPool.pool;
        domainPool.pool = { query: jest.fn() };
        jest.spyOn(domainQueries, 'countPublicVendorsMatchingCategories').mockResolvedValue(0);
        const pageSpy = jest
          .spyOn(domainQueries, 'getVendorsPageFromDB')
          .mockResolvedValue({ rows: [], total: 985 });

        try {
          const rfqV2 = {
            sourcingMode: 'mode_2',
            category: null,
            extractedEntities: [{ majorCategory: 'Raw Material', minorCategory: 'Steels' }],
            assignedVendors: [],
          };
          const count = await storeService.resolveProcucevVendorCountFromDB(rfqV2);
          expect(count).toBe(985);
          expect(pageSpy).toHaveBeenCalledWith(expect.objectContaining({ publicOnly: true }));
        } finally {
          domainPool.pool = originalPool;
        }
      });

      test('falls back to the network total even when the RFQ carries no category signals at all', async () => {
        const originalPool = domainPool.pool;
        domainPool.pool = { query: jest.fn() };
        const countSpy = jest.spyOn(domainQueries, 'countPublicVendorsMatchingCategories');
        jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValue({ rows: [], total: 42 });
        try {
          const rfqV3 = { sourcingMode: 'mode_3', category: '', extractedEntities: [], assignedVendors: [] };
          const count = await storeService.resolveProcucevVendorCountFromDB(rfqV3);
          expect(count).toBe(42);
          // No signals -> the category-match query is skipped entirely.
          expect(countSpy).not.toHaveBeenCalled();
        } finally {
          domainPool.pool = originalPool;
        }
      });

      test('prefers the category-matched count over the network total when it is non-zero', async () => {
        const originalPool = domainPool.pool;
        domainPool.pool = { query: jest.fn() };
        jest.spyOn(domainQueries, 'countPublicVendorsMatchingCategories').mockResolvedValue(7);
        const pageSpy = jest.spyOn(domainQueries, 'getVendorsPageFromDB');
        try {
          const rfqV2 = { sourcingMode: 'mode_2', category: 'Lighting', extractedEntities: [], assignedVendors: [] };
          const count = await storeService.resolveProcucevVendorCountFromDB(rfqV2);
          expect(count).toBe(7);
          // Category match succeeded, so the network-total fallback is not queried.
          expect(pageSpy).not.toHaveBeenCalled();
        } finally {
          domainPool.pool = originalPool;
        }
      });

      test('swallows a DB query failure and still returns a number', async () => {
        const originalPool = domainPool.pool;
        domainPool.pool = { query: jest.fn() };
        jest.spyOn(domainQueries, 'countPublicVendorsMatchingCategories').mockRejectedValue(new Error('ECONNREFUSED'));
        jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockRejectedValue(new Error('ECONNREFUSED'));
        try {
          const rfqV3 = { sourcingMode: 'mode_3', category: 'Lighting', extractedEntities: [], assignedVendors: [] };
          const count = await storeService.resolveProcucevVendorCountFromDB(rfqV3);
          expect(typeof count).toBe('number');
        } finally {
          domainPool.pool = originalPool;
        }
      });
    });

    describe('augmentV0AssignmentsFromDB (DB-backed V0 vendor assignment)', () => {
      afterEach(() => {
        jest.restoreAllMocks();
      });

      function v0Rfq(overrides = {}) {
        jest.spyOn(domainQueries, 'upsertRFQInDB').mockImplementation(async (rfq) => rfq);
        const rfq = storeService.createRFQ({
          id: `rfq-v0-aug-${Math.random().toString(36).slice(2)}`,
          title: 'V0 Augment RFQ',
          category: 'Lighting',
          sourcingMode: 'mode_0',
          ...overrides,
        });
        jest.spyOn(domainQueries, 'getRFQSnapshotByIdFromDB').mockResolvedValue({
          id: rfq.id,
          rfq: { ...rfq },
          raw: JSON.stringify(rfq),
        });
        jest.spyOn(domainQueries, 'updateRFQIfUnchangedInDB').mockImplementation(async (_snapshot, candidate) => candidate);
        return rfq;
      }

      test('assigns category-matched public vendors from the DB and sets the real count', async () => {
        const originalPool = domainPool.pool;
        domainPool.pool = { query: jest.fn() };
        jest.spyOn(domainQueries, 'getPublicVendorsByMajorCategoryFromDB').mockResolvedValue([
          { id: 'pv-1', name: 'Mamta Electrics', email: 'm@n.in', source: 'procucev_network', majorCategory: 'Lighting', rating: 4 },
          { id: 'pv-2', name: 'Raja Electricals', email: 'r@n.in', source: 'procucev_network', majorCategory: 'Lighting', rating: 5 },
        ]);
        try {
          const rfq = v0Rfq();
          const updated = await storeService.augmentV0AssignmentsFromDB(rfq);
          expect(updated.assignedVendors.map((v) => v.id)).toEqual(expect.arrayContaining(['pv-1', 'pv-2']));
          expect(updated.procucevVendorCount).toBe(updated.assignedVendors.length);
          expect(updated.procucevVendorCount).toBeGreaterThanOrEqual(2);
        } finally {
          domainPool.pool = originalPool;
        }
      });

      test('ranks a delivery-pincode match ahead of a non-match', async () => {
        const originalPool = domainPool.pool;
        domainPool.pool = { query: jest.fn() };
        jest.spyOn(domainQueries, 'getPublicVendorsByMajorCategoryFromDB').mockResolvedValue([
          { id: 'far', name: 'Far Co', source: 'procucev_network', majorCategory: 'Lighting', rating: 5, pincode: '110001' },
          { id: 'near', name: 'Near Co', source: 'procucev_network', majorCategory: 'Lighting', rating: 3, pincode: '385310' },
        ]);
        try {
          const rfq = v0Rfq({ deliveryPincode: '385310' });
          const updated = await storeService.augmentV0AssignmentsFromDB(rfq);
          const ids = updated.assignedVendors.map((v) => v.id);
          // The pincode match sorts ahead of the higher-rated non-match.
          expect(ids.indexOf('near')).toBeLessThan(ids.indexOf('far'));
        } finally {
          domainPool.pool = originalPool;
        }
      });

      test('no-ops for a non-V0 RFQ', async () => {
        const originalPool = domainPool.pool;
        domainPool.pool = { query: jest.fn() };
        const spy = jest.spyOn(domainQueries, 'getPublicVendorsByMajorCategoryFromDB');
        try {
          const rfq = { id: 'r', sourcingMode: 'mode_2', category: 'Lighting' };
          const result = await storeService.augmentV0AssignmentsFromDB(rfq);
          expect(result).toBe(rfq);
          expect(spy).not.toHaveBeenCalled();
        } finally {
          domainPool.pool = originalPool;
        }
      });

      test('no-ops when no DB pool is configured', async () => {
        const originalPool = domainPool.pool;
        domainPool.pool = null;
        const spy = jest.spyOn(domainQueries, 'getPublicVendorsByMajorCategoryFromDB');
        try {
          const rfq = v0Rfq();
          const result = await storeService.augmentV0AssignmentsFromDB(rfq);
          expect(spy).not.toHaveBeenCalled();
          expect(result).toMatchObject({ id: rfq.id, needsCategoryManagerAssignment: true });
        } finally {
          domainPool.pool = originalPool;
        }
      });

      test('a V0 RFQ with no category signal skips category matching and network fallback, routing to Category Manager', async () => {
        const originalPool = domainPool.pool;
        domainPool.pool = { query: jest.fn() };
        const catSpy = jest.spyOn(domainQueries, 'getPublicVendorsByMajorCategoryFromDB');
        const pageSpy = jest.spyOn(domainQueries, 'getVendorsPageFromDB');
        try {
          const rfq = { id: 'r2', sourcingMode: 'mode_0', category: '', extractedEntities: [], assignedVendors: [] };
          jest.spyOn(domainQueries, 'getRFQSnapshotByIdFromDB').mockResolvedValue({
            id: rfq.id,
            rfq: { ...rfq, quotes: [] },
            raw: JSON.stringify({ ...rfq, quotes: [] }),
          });
          jest.spyOn(domainQueries, 'updateRFQIfUnchangedInDB').mockImplementation(async (_snapshot, candidate) => candidate);
          const result = await storeService.augmentV0AssignmentsFromDB(rfq);
          expect(catSpy).not.toHaveBeenCalled();
          expect(pageSpy).not.toHaveBeenCalled();
          expect(result.assignedVendors).toEqual([]);
          expect(result.needsCategoryManagerAssignment).toBe(true);
        } finally {
          domainPool.pool = originalPool;
        }
      });

      test('falls back to the top public Procucev network when category matching finds nothing', async () => {
        const originalPool = domainPool.pool;
        domainPool.pool = { query: jest.fn() };
        // The RFQ carries a category, but no vendor's tags match it (the real
        // label-mismatch case that previously left assignedVendors empty).
        jest.spyOn(domainQueries, 'getPublicVendorsByMajorCategoryFromDB').mockResolvedValue([]);
        const pageSpy = jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValue({
          rows: [
            { id: 'net-a', name: 'Net A', source: 'procucev_network', rating: 5 },
            { id: 'net-b', name: 'Net B', source: 'procucev_network', rating: 3 },
          ],
          total: 2,
        });
        try {
          const rfq = v0Rfq({ category: 'Totally-Unmatched-Category' });
          const result = await storeService.augmentV0AssignmentsFromDB(rfq);
          expect(pageSpy).toHaveBeenCalledWith(expect.objectContaining({ publicOnly: true }));
          expect(result.assignedVendors.map((v) => v.id)).toEqual(expect.arrayContaining(['net-a', 'net-b']));
          expect(result.procucevVendorCount).toBe(result.assignedVendors.length);
        } finally {
          domainPool.pool = originalPool;
        }
      });

      test('swallows a DB query failure and returns the RFQ unchanged', async () => {
        const originalPool = domainPool.pool;
        domainPool.pool = { query: jest.fn() };
        jest.spyOn(domainQueries, 'getPublicVendorsByMajorCategoryFromDB').mockRejectedValue(new Error('ECONNREFUSED'));
        jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockRejectedValue(new Error('ECONNREFUSED'));
        try {
          const rfq = v0Rfq();
          const result = await storeService.augmentV0AssignmentsFromDB(rfq);
          expect(result).toMatchObject({ id: rfq.id, needsCategoryManagerAssignment: true });
        } finally {
          domainPool.pool = originalPool;
        }
      });

      test('keeps the prior assignment state and does not schedule when assignment persistence fails', async () => {
        const originalPool = domainPool.pool;
        domainPool.pool = { query: jest.fn() };
        const schedulerSpy = jest.spyOn(rfqChaserScheduler, 'scheduleRFQChasers').mockImplementation(() => {});
        try {
          const rfq = v0Rfq();
          domainQueries.updateRFQIfUnchangedInDB.mockRejectedValueOnce(new Error('D1 write failed'));

          await expect(storeService.augmentV0AssignmentsFromDB(rfq)).rejects.toMatchObject({
            statusCode: 503,
            code: 'PERSISTENCE_UNAVAILABLE',
          });

          expect(storeService.getRFQById(rfq.id)).toMatchObject({ id: rfq.id, assignedVendors: [] });
          expect(storeService.getRFQById(rfq.id)).not.toHaveProperty('vendorInvitationTargets');
          expect(schedulerSpy).not.toHaveBeenCalled();
        } finally {
          domainPool.pool = originalPool;
        }
      });
    });

    test('createRFQ auto-invites category and sub-category matched vendors for an email-sourced RFQ in any sourcing mode', () => {
      const subCatVendor = storeService.addVendor({
        name: 'Email Sub-Category Vendor',
        email: 'email-subcat@ex.com',
        majorCategory: 'Email-Scope-Major',
        minorCategories: ['Email-Scope-Minor'],
      });
      const emailRFQ = storeService.createRFQ({
        id: 'rfq-email-autoinvite-test',
        title: 'Emailed sub-category enquiry',
        category: 'Email-Scope-Major',
        sourcingMode: 'mode_1',
        source: 'email_gateway',
        status: 'Parsing',
        extractedEntities: [{ majorCategory: 'Email-Scope-Major', minorCategory: 'Email-Scope-Minor' }],
      });

      expect((emailRFQ.assignedVendors || []).map((v) => v.id)).toContain(subCatVendor.id);
    });

    test('emailRFQToMatchedVendors still emails vendors on a Parsing RFQ, but not on a Draft one', () => {
      const vendor = storeService.addVendor({
        name: 'Parsing Email Vendor',
        email: 'parsing-email@ex.com',
        majorCategory: 'Parsing-Email-Cat',
      });
      const base = { category: 'Parsing-Email-Cat', extractedEntities: [], rfqNumber: 'RFQ-P', title: 'T', assignedVendors: [{ id: vendor.id, email: vendor.email }] };

      expect(storeService.emailRFQToMatchedVendors({ ...base, status: 'Parsing' })).toBeGreaterThan(0);
      expect(storeService.emailRFQToMatchedVendors({ ...base, status: 'Draft' })).toBe(0);
    });

    test('notifyVendorsOfNewRFQ only fires for a rostered vendor whose own category also matches the RFQ', () => {
      const rostered = storeService.addVendor({
        name: 'Notify Rostered',
        email: 'notifyrostered@ex.com',
        majorCategory: 'Bearings',
        addedByBuyerCompany: 'Notify Roster Buyer',
      });
      const buyer = storeService.addBuyerAccount({
        organizationName: 'Notify Roster Buyer',
        corporateEmail: 'notify-roster@ex.com',
      });
      storeService.createRFQ({ title: 'Off-category but rostered', category: 'Totally-Different-Cat' }, buyer);
      expect(storeService.getNotificationsFor('vendor', rostered.id)).toHaveLength(0);

      storeService.createRFQ({ title: 'On-category and rostered', category: 'Bearings' }, buyer);
      expect(storeService.getNotificationsFor('vendor', rostered.id)).toHaveLength(1);
    });

    test('mode_0 (Version 0) RFQ assigns Procucev platform vendors and is visible to category-matched and buyer-mapped vendors', () => {
      const procucevVendor = storeService.addVendor({
        name: 'Procucev Network Vendor',
        email: 'procucev-net@ex.com',
        majorCategory: 'Industrial Fasteners',
        source: 'procucev_network',
      });

      const privateVendor = storeService.addVendor({
        name: 'Private Buyer Vendor',
        email: 'private-vendor@ex.com',
        majorCategory: 'Industrial Fasteners',
        addedByBuyerCompany: 'V0 Test Buyer Org',
        source: 'buyer_uploaded',
      });

      const buyer = storeService.addBuyerAccount({
        organizationName: 'V0 Test Buyer Org',
        corporateEmail: 'v0-test-buyer@ex.com',
        subscriptionPlan: 'free_trial',
      });

      const rfq = storeService.createRFQ({
        title: 'V0 Fasteners Requisition',
        category: 'Industrial Fasteners',
        sourcingMode: 'mode_0',
      }, buyer);

      // Verify vendorCoversRFQ for mode_0: category-matched Procucev vendor covers it,
      // and buyer-uploaded vendor mapped to buyer behaves as normal vendor and covers it
      expect(storeService.vendorCoversRFQ(procucevVendor, rfq)).toBe(true);
      expect(storeService.vendorCoversRFQ(privateVendor, rfq)).toBe(true);

      // Verify assignedVendors contains Procucev vendors
      const assignedIds = (rfq.assignedVendors || []).map((v) => v.id);
      expect(assignedIds).toContain(procucevVendor.id);
    });

    test('mode_2 excludes another buyer private vendors while preserving own and network vendors', () => {
      const buyer = storeService.addBuyerAccount({
        organizationName: 'Mode 2 Buyer',
        corporateEmail: 'mode2-buyer@ex.com',
      });
      const ownVendor = storeService.addVendor({
        name: 'Own Private Vendor',
        majorCategory: 'Mode 2 Category',
        buyerId: buyer.id,
        source: 'buyer_uploaded',
      });
      const otherBuyerVendor = storeService.addVendor({
        name: 'Other Private Vendor',
        majorCategory: 'Mode 2 Category',
        buyerId: 'different-buyer',
        source: 'buyer_uploaded',
      });
      const networkVendor = storeService.addVendor({
        name: 'Network Vendor',
        majorCategory: 'Mode 2 Category',
        source: 'procucev_network',
      });

      const rfq = storeService.createRFQ({
        title: 'Buyer-private sourcing',
        category: 'Mode 2 Category',
        sourcingMode: 'mode_2',
      }, buyer);
      const assignedIds = rfq.assignedVendors.map((vendor) => vendor.id);

      expect(assignedIds).toContain(ownVendor.id);
      expect(assignedIds).toContain(networkVendor.id);
      expect(assignedIds).not.toContain(otherBuyerVendor.id);
      expect(storeService.candidateVendorsForRFQ(rfq).map((vendor) => vendor.id))
        .not.toContain(otherBuyerVendor.id);
    });
  });

  describe('inviteVendorsToRFQ (category manager invite flow)', () => {
    let inviteEmailSpy;

    beforeEach(() => {
      storeService.reset();
      storeService.aiFeed = [];
      inviteEmailSpy = jest
        .spyOn(mailerService, 'sendRfqInviteEmail')
        .mockResolvedValue({ sent: false, reason: 'test environment' });
      // getVendors() re-syncs from Neon whenever a pool is configured; guard
      // against any pool.pool state leaked from another test in this file.
      jest.spyOn(domainQueries, 'getVendorsFromDB').mockResolvedValue([]);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('returns null for an unknown RFQ', async () => {
      expect(await storeService.inviteVendorsToRFQ('does-not-exist', ['v-1'], 'cm@ex.com')).toBeNull();
    });

    test('does not dispatch invite side effects when the durable update reports a missing RFQ', async () => {
      jest.spyOn(domainPool, 'hasStorage').mockReturnValue(false);
      const vendor = storeService.addVendor({ name: 'Missing Durable Invite Vendor', email: 'missing-invite@ex.com', majorCategory: 'Missing-Invite-Cat' });
      const rfq = storeService.createRFQ({ title: 'Missing Durable Update RFQ', category: 'Missing-Invite-Cat', sourcingMode: 'mode_3' });
      jest.spyOn(storeService, 'updateRFQDurably').mockResolvedValue(null);

      await expect(storeService.inviteVendorsToRFQ(rfq.id, [vendor.id], 'cm@ex.com')).resolves.toBeNull();
      expect(inviteEmailSpy).not.toHaveBeenCalled();
      expect(storeService.getNotificationsFor('vendor', vendor.id)).toHaveLength(0);
    });

    test('skips invite side effects when another writer already committed the vendor assignment', async () => {
      const vendor = storeService.addVendor({ name: 'Concurrent Invite Vendor', email: 'concurrent-invite@ex.com', majorCategory: 'Concurrent-Invite-Cat' });
      const rfq = storeService.createRFQ({ title: 'Concurrent Invite RFQ', category: 'Concurrent-Invite-Cat', sourcingMode: 'mode_3' });
      const schedulerSpy = jest.spyOn(rfqChaserScheduler, 'scheduleRFQChasers').mockImplementation(() => {});
      jest.spyOn(storeService, '_appendRFQAssignmentsDurably').mockResolvedValue({
        updatedRFQ: { ...rfq, assignedVendors: [{ id: vendor.id, name: vendor.name }] },
        committedAdditions: [],
      });

      const result = await storeService.inviteVendorsToRFQ(rfq.id, [vendor.id], 'cm@ex.com');

      expect(result).toMatchObject({ invitedCount: 0, overrideCount: 0 });
      expect(inviteEmailSpy).not.toHaveBeenCalled();
      expect(schedulerSpy).not.toHaveBeenCalled();
      expect(storeService.getNotificationsFor('vendor', vendor.id)).toHaveLength(0);
    });

    test('waits for the durable RFQ assignment before starting invite side effects', async () => {
      const vendor = storeService.addVendor({ name: 'Durable Invite Vendor', email: 'durable-invite@ex.com', majorCategory: 'Durable-Invite-Cat' });
      const rfq = storeService.createRFQ({ title: 'Durable Invite RFQ', category: 'Durable-Invite-Cat', sourcingMode: 'mode_3' });
      const hasStorageSpy = jest.spyOn(domainPool, 'hasStorage').mockReturnValue(false);
      const getRFQSpy = jest.spyOn(domainQueries, 'getRFQByIdFromDB').mockResolvedValue(rfq);
      let persistedRFQ;
      let signalUpdateStarted;
      const updateStarted = new Promise((resolve) => { signalUpdateStarted = resolve; });
      let releaseUpdate;
      const updateGate = new Promise((resolve) => { releaseUpdate = resolve; });
      const snapshotSpy = jest.spyOn(domainQueries, 'getRFQSnapshotByIdFromDB').mockResolvedValue({
        id: rfq.id,
        rfq: { ...rfq },
        raw: JSON.stringify(rfq),
      });
      const updateSpy = jest.spyOn(domainQueries, 'updateRFQIfUnchangedInDB').mockImplementation(async (_snapshot, updatedRFQ) => {
        persistedRFQ = updatedRFQ;
        signalUpdateStarted();
        await updateGate;
        return updatedRFQ;
      });
      const outboxDispatchSpy = jest.spyOn(eventOutboxService, 'dispatchDueEventOutboxJobs').mockResolvedValue({
        claimed: 0,
        sent: 0,
        failed: 0,
      });
      hasStorageSpy.mockReturnValue(true);

      const invitePromise = storeService.inviteVendorsToRFQ(rfq.id, [vendor.id], 'cm@ex.com');
      await updateStarted;

      expect(getRFQSpy).toHaveBeenCalledWith(rfq.id);
      expect(snapshotSpy).toHaveBeenCalledWith(rfq.id);
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(persistedRFQ.assignedVendors).toEqual(expect.arrayContaining([expect.objectContaining({ id: vendor.id })]));
      expect(inviteEmailSpy).not.toHaveBeenCalled();
      expect(storeService.getNotificationsFor('vendor', vendor.id)).toHaveLength(0);

      releaseUpdate();
      const result = await invitePromise;
      expect(result.invitedCount).toBe(1);
      expect(inviteEmailSpy).not.toHaveBeenCalled();
      expect(outboxDispatchSpy).toHaveBeenCalledTimes(1);
    });

    test('does not send invitations when durable RFQ assignment persistence fails', async () => {
      const vendor = storeService.addVendor({ name: 'Failed Durable Invite Vendor', email: 'failed-invite@ex.com', majorCategory: 'Failed-Invite-Cat' });
      const rfq = storeService.createRFQ({ title: 'Failed Durable Invite RFQ', category: 'Failed-Invite-Cat', sourcingMode: 'mode_3' });
      jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(domainQueries, 'getRFQByIdFromDB').mockResolvedValue(rfq);
      jest.spyOn(domainQueries, 'getRFQSnapshotByIdFromDB').mockResolvedValue({
        id: rfq.id,
        rfq: { ...rfq },
        raw: JSON.stringify(rfq),
      });
      jest.spyOn(domainQueries, 'updateRFQIfUnchangedInDB').mockRejectedValue(new Error('database unavailable'));
      const logger = require('../src/services/loggerService').logger;
      const loggerSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});

      await expect(storeService.inviteVendorsToRFQ(rfq.id, [vendor.id], 'cm@ex.com'))
        .rejects.toMatchObject({ statusCode: 503, code: 'PERSISTENCE_UNAVAILABLE' });

      expect(storeService.getRFQById(rfq.id).assignedVendors).toEqual([]);
      expect(inviteEmailSpy).not.toHaveBeenCalled();
      expect(storeService.getNotificationsFor('vendor', vendor.id)).toHaveLength(0);
      expect(loggerSpy).toHaveBeenCalledWith('Failed to persist RFQ mutation', expect.objectContaining({
        error: expect.any(Error),
        rfqId: rfq.id,
        operation: 'update-rfq-compare-and-swap',
      }), 'STORE_SERVICE');
    });

    test('skips unknown vendor ids and returns invitedCount 0 when nothing new was added', async () => {
      const rfq = storeService.createRFQ({ title: 'Invite Skip RFQ', category: 'Invite-Skip-Cat' , sourcingMode: 'mode_3' });
      const result = await storeService.inviteVendorsToRFQ(rfq.id, ['ghost-vendor-id'], 'cm@ex.com');
      expect(result).toMatchObject({ updatedRFQ: expect.objectContaining({ id: rfq.id }), invitedCount: 0 });
    });

    // this.vendors is a capped in-memory subset (real vendor tables run to
    // 600k+ rows) — a vendor an id came from (e.g. the CM's D1-backed "All
    // Vendors" search) can be entirely absent from it. Confirmed live: this
    // exact gap made a real invite silently no-op (invitedCount: 0) for a
    // vendor the search had just returned.
    test('falls back to D1 when the vendor id is not in the in-memory cache, and caches it', async () => {
      const domainQueries = require('../src/db/domainQueries');
      const dbVendor = { id: 'db-only-vendor', name: 'DB Only Vendor', email: 'dbonly@ex.com', majorCategory: 'Invite-Skip-Cat' };
      const spy = jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValue(dbVendor);

      const rfq = storeService.createRFQ({ title: 'Invite DB Fallback RFQ', category: 'Invite-Skip-Cat', sourcingMode: 'mode_3' });
      const result = await storeService.inviteVendorsToRFQ(rfq.id, ['db-only-vendor'], 'cm@ex.com');

      expect(spy).toHaveBeenCalledWith('db-only-vendor');
      expect(result.invitedCount).toBe(1);
      expect(result.updatedRFQ.assignedVendors).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 'db-only-vendor', name: 'DB Only Vendor' })])
      );
      // Cached for next time — getVendorById (in-memory only) now finds it
      // without another D1 round trip.
      expect(storeService.getVendorById('db-only-vendor', 'all')).toEqual(dbVendor);
    });

    test('does not invite when the vendor id is unknown to both the cache and D1', async () => {
      const domainQueries = require('../src/db/domainQueries');
      jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValue(null);

      const rfq = storeService.createRFQ({ title: 'Invite Nowhere RFQ', category: 'Invite-Skip-Cat', sourcingMode: 'mode_3' });
      const result = await storeService.inviteVendorsToRFQ(rfq.id, ['truly-unknown'], 'cm@ex.com');

      expect(result.invitedCount).toBe(0);
    });

    test('rejects invitations to another buyer private vendor but permits this buyer private vendor', async () => {
      const buyer = storeService.addBuyerAccount({
        organizationName: 'Invite Owner Buyer',
        corporateEmail: 'invite-owner@ex.com',
      });
      const rfq = storeService.createRFQ({
        title: 'Private roster invite',
        category: 'Private Invite Category',
        sourcingMode: 'mode_3',
      }, buyer);
      const ownVendor = storeService.addVendor({
        name: 'Owned Private Vendor',
        email: 'owned-private@ex.com',
        majorCategory: 'Private Invite Category',
        buyerId: buyer.id,
        source: 'buyer_uploaded',
      });
      const otherBuyerVendor = storeService.addVendor({
        name: 'Foreign Private Vendor',
        email: 'foreign-private@ex.com',
        majorCategory: 'Private Invite Category',
        buyerId: 'different-buyer',
        source: 'buyer_uploaded',
      });

      const result = await storeService.inviteVendorsToRFQ(
        rfq.id,
        [ownVendor.id, otherBuyerVendor.id],
        'invite-owner@ex.com',
        { actorRole: 'buyer' }
      );

      expect(result.invitedCount).toBe(1);
      expect(result.excludedCount).toBe(1);
      expect(result.excludedVendors).toEqual([
        expect.objectContaining({ id: otherBuyerVendor.id }),
      ]);
      expect(result.updatedRFQ.assignedVendors.map((vendor) => vendor.id)).toContain(ownVendor.id);
      expect(result.updatedRFQ.assignedVendors.map((vendor) => vendor.id)).not.toContain(otherBuyerVendor.id);
      expect(inviteEmailSpy).toHaveBeenCalledTimes(1);
      expect(inviteEmailSpy).toHaveBeenCalledWith(ownVendor.email, expect.any(Object));
    });

    test('permits Category Manager and Admin to invite Buyer A private vendor to Buyer B / unowned RFQs across Modes 0-3 and categories with gmtrfqprocucev@gmail.com', async () => {
      const prevDirect = process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS;
      process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS = 'gmtrfqprocucev@gmail.com';
      try {
        const rfqController = require('../src/controllers/rfqController');
        const buyerA = storeService.addBuyerAccount({
          organizationName: 'Buyer A Corp',
          corporateEmail: 'buyer-a@corp.test',
        });
        const buyerB = storeService.addBuyerAccount({
          organizationName: 'Buyer B Corp',
          corporateEmail: 'buyer-b@corp.test',
        });
        const buyerAPrivateVendor = storeService.addVendor({
          name: 'Buyer A Private Packaging Supplier',
          email: 'vendor-a-private@supplier.test',
          majorCategory: 'Packaging',
          buyerId: buyerA.id,
          buyerAccountId: buyerA.id,
          addedByBuyerCompany: buyerA.organizationName,
          buyerEmail: buyerA.corporateEmail,
          source: 'buyer_uploaded',
        });

        jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue({
          id: 'u-vendor-a-existing',
          email: buyerAPrivateVendor.email,
        });
        const provSpy = jest.spyOn(storeService, '_provisionVendorOnboarding');

        for (const mode of ['mode_0', 'mode_1', 'mode_2', 'mode_3']) {
          inviteEmailSpy.mockClear();
          provSpy.mockClear();
          const rfqB = storeService.createRFQ(
            {
              title: `Buyer B ${mode} Cross-Category RFQ`,
              category: 'IT',
              sourcingMode: mode,
            },
            buyerB
          );

          // Category Manager invites Buyer A private vendor to Buyer B RFQ in a different category
          const result = await storeService.inviteVendorsToRFQ(
            rfqB.id,
            [buyerAPrivateVendor.id],
            'cm@procucev.test',
            { actorRole: 'category_manager' }
          );

          expect(result.invitedCount).toBe(1);
          expect(result.overrideCount).toBe(1);
          expect(result.excludedCount).toBe(0);
          expect(result.provisionedCount).toBe(0);
          expect(provSpy).not.toHaveBeenCalled();

          expect(storeService._isInvitedVendor(buyerAPrivateVendor, result.updatedRFQ)).toBe(true);
          expect(storeService.vendorCoversRFQ(buyerAPrivateVendor, result.updatedRFQ)).toBe(true);
          expect(rfqController.canVendorViewRfq(buyerAPrivateVendor, result.updatedRFQ)).toBe(true);

          // Existing vendor receives only the RFQ invite via direct gmtrfqprocucev@gmail.com channel
          expect(inviteEmailSpy).toHaveBeenCalledTimes(1);
          const [, inviteCtx] = inviteEmailSpy.mock.calls[0];
          expect(inviteCtx).toMatchObject({
            isCmAssigned: true,
            inviteChannel: 'direct',
            mailboxChannel: 'direct',
            replyToQuoteAllowed: true,
          });
          const builtEmail = mailerService.buildRfqInviteEmail(buyerAPrivateVendor.email, inviteCtx);
          expect(builtEmail.from).toContain('gmtrfqprocucev@gmail.com');

          // Invited Buyer A vendor can submit a quote on Buyer B RFQ without ownership errors
          const quotedRfq = await storeService.submitVendorQuoteDurably(result.updatedRFQ.id, {
            id: `q-${mode}-1`,
            vendorId: buyerAPrivateVendor.id,
            vendorName: buyerAPrivateVendor.name,
            vendorEmail: buyerAPrivateVendor.email,
            unitPrice: 1200,
            totalPrice: 1200,
          });
          expect(quotedRfq.quotes).toHaveLength(1);
        }

        // Admin role also exempt from cross-buyer restriction on unowned/Procucev RFQ without category
        const unownedRfq = storeService.createRFQ({
          title: 'Procucev Uncategorized RFQ',
          category: '',
          sourcingMode: 'mode_0',
        });
        const adminInvite = await storeService.inviteVendorsToRFQ(
          unownedRfq.id,
          [buyerAPrivateVendor.id],
          'admin@procucev.test',
          { actorRole: 'admin' }
        );
        expect(adminInvite.invitedCount).toBe(1);
        expect(adminInvite.excludedCount).toBe(0);
      } finally {
        if (prevDirect === undefined) delete process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS;
        else process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS = prevDirect;
      }
    });

    test('invites a vendor: grants access, a real notification, a real email, and an audit entry, with no simulated chaser feed', async () => {
      const vendor = storeService.addVendor({ name: 'Invite Flow Vendor', email: 'inviteflow@ex.com', majorCategory: 'Invite-Flow-Cat' });
      const rfq = storeService.createRFQ({ title: 'Invite Flow RFQ', category: 'Invite-Flow-Cat' , sourcingMode: 'mode_3' });
      const feedBefore = storeService.getAIFeed().length;
      const auditBefore = storeService.getAuditLogs().length;

      const result = await storeService.inviteVendorsToRFQ(rfq.id, [vendor.id], 'cm@ex.com');

      expect(result.invitedCount).toBe(1);
      expect(storeService.vendorCoversRFQ(vendor, result.updatedRFQ)).toBe(true);
      // Invitations write no feed entry unless a provider result arrives; the simulated
      // chaser entries that used to appear here are gone.
      expect(storeService.getAIFeed().length).toBe(feedBefore);
      expect(storeService.getAuditLogs().length).toBeGreaterThan(auditBefore);
      expect(storeService.getAuditLogs()[0].action).toContain('Invited 1 vendor(s)');
      const notifs = storeService.getNotificationsFor('vendor', vendor.id);
      expect(notifs).toHaveLength(1);
      expect(inviteEmailSpy).toHaveBeenCalledWith('inviteflow@ex.com', expect.objectContaining({ rfq: expect.objectContaining({ id: rfq.id }) }));
    });

    test('re-inviting an already-invited vendor is a no-op (dedup, no duplicate side effects)', async () => {
      const vendor = storeService.addVendor({ name: 'Dedup Vendor', email: 'dedup@ex.com', majorCategory: 'Dedup-Cat' });
      const rfq = storeService.createRFQ({ title: 'Dedup RFQ', category: 'Dedup-Cat' , sourcingMode: 'mode_3' });

      await storeService.inviteVendorsToRFQ(rfq.id, [vendor.id], 'cm@ex.com');
      const notifsAfterFirst = storeService.getNotificationsFor('vendor', vendor.id).length;

      const second = await storeService.inviteVendorsToRFQ(rfq.id, [vendor.id], 'cm@ex.com');
      expect(second.invitedCount).toBe(0);
      expect(storeService.getNotificationsFor('vendor', vendor.id)).toHaveLength(notifsAfterFirst);
    });

    test('skips the email step for an invited vendor with no email address', async () => {
      const vendor = storeService.addVendor({ name: 'No Email Vendor', email: '', majorCategory: 'No-Email-Cat' });
      const rfq = storeService.createRFQ({ title: 'No Email RFQ', category: 'No-Email-Cat' , sourcingMode: 'mode_3' });

      const result = await storeService.inviteVendorsToRFQ(rfq.id, [vendor.id], 'cm@ex.com');

      expect(result.invitedCount).toBe(1);
      expect(inviteEmailSpy).not.toHaveBeenCalled();
    });

    test('vendorIds that is not an array is treated as empty — invitedCount 0', async () => {
      const rfq = storeService.createRFQ({ title: 'Non-Array Invite RFQ', category: 'Non-Array-Cat' , sourcingMode: 'mode_3' });
      const result = await storeService.inviteVendorsToRFQ(rfq.id, null, 'cm@ex.com');
      expect(result.updatedRFQ).toMatchObject({ id: rfq.id, title: 'Non-Array Invite RFQ' });
      expect(result.updatedRFQ).not.toHaveProperty('vendorInvitationTargets');
      expect(result.invitedCount).toBe(0);
      expect(result.excludedCount).toBe(0);
      expect(result.excludedVendors).toEqual([]);
    });

    test('defaults the audit actor when no actorEmail is given', async () => {
      const vendor = storeService.addVendor({ name: 'No Actor Vendor', email: 'noactor@ex.com', majorCategory: 'No-Actor-Cat' });
      const rfq = storeService.createRFQ({ title: 'No Actor RFQ', category: 'No-Actor-Cat' , sourcingMode: 'mode_3' });

      await storeService.inviteVendorsToRFQ(rfq.id, [vendor.id]);

      expect(storeService.getAuditLogs()[0].action).toContain('Invited 1 vendor(s)');
    });

    test('tolerates an RFQ record with no assignedVendors array (legacy data predating the field)', async () => {
      const vendor = storeService.addVendor({ name: 'Legacy Data Vendor', email: 'legacy@ex.com', majorCategory: 'Legacy-Cat' });
      const rfq = storeService.createRFQ({ title: 'Legacy RFQ', category: 'Legacy-Cat' , sourcingMode: 'mode_3' });
      delete storeService.getRFQById(rfq.id).assignedVendors;

      const result = await storeService.inviteVendorsToRFQ(rfq.id, [vendor.id], 'cm@ex.com');

      expect(result.invitedCount).toBe(1);
    });

    test('the invite notification title falls back to a category signal, then to a generic label', async () => {
      const vendorA = storeService.addVendor({ name: 'Signal Vendor', email: 'signal@ex.com', majorCategory: 'No-Header-Cat' });
      const rfqWithSignal = storeService.createRFQ({
        title: 'No Header RFQ',
        extractedEntities: [{ category: 'No-Header-Cat' }],
        sourcingMode: 'mode_3',
      });
      await storeService.inviteVendorsToRFQ(rfqWithSignal.id, [vendorA.id], 'cm@ex.com');
      const [notifA] = storeService.getNotificationsFor('vendor', vendorA.id);
      expect(notifA.title).toBe('New RFQ in No-Header-Cat');

      const vendorB = storeService.addVendor({ name: 'No Signal Vendor', email: 'nosignal@ex.com', majorCategory: 'Anything' });
      const rfqNoSignal = storeService.createRFQ({ title: 'No Signal RFQ' , sourcingMode: 'mode_3' });
      await storeService.inviteVendorsToRFQ(rfqNoSignal.id, [vendorB.id], 'cm@ex.com');
      const [notifB] = storeService.getNotificationsFor('vendor', vendorB.id);
      expect(notifB.title).toBe('New RFQ in your categories');
    });

    test('logs (does not throw) when the invite email send rejects', async () => {
      inviteEmailSpy.mockRejectedValueOnce(new Error('smtp down'));
      const vendor = storeService.addVendor({ name: 'Invite Fail Vendor', email: 'invitefail@ex.com', majorCategory: 'Invite-Fail-Cat' });
      const rfq = storeService.createRFQ({ title: 'Invite Fail RFQ', category: 'Invite-Fail-Cat' , sourcingMode: 'mode_3' });

      const result = await storeService.inviteVendorsToRFQ(rfq.id, [vendor.id], 'cm@ex.com');

      expect(result.invitedCount).toBe(1);
      await new Promise((r) => setImmediate(r)); // let the rejected promise settle
    });

    test('allows Category Manager manual override for mismatched vendor and sends invite without mismatch email', async () => {
      const mismatchEmailSpy = jest.spyOn(mailerService, 'sendVendorCategoryMismatchEmail').mockResolvedValue({ sent: true });
      const matchedVendor = storeService.addVendor({ name: 'Matching Vendor', email: 'match@ex.com', majorCategory: 'Mechanical' });
      const mismatchedVendor = storeService.addVendor({ name: 'Mismatched Vendor', email: 'mismatch@ex.com', majorCategory: 'Civil Works' });

      const rfq = storeService.createRFQ({ title: 'Mechanical RFQ', category: 'Mechanical', sourcingMode: 'mode_3' });
      const result = await storeService.inviteVendorsToRFQ(rfq.id, [matchedVendor.id, mismatchedVendor.id], 'cm@ex.com');

      expect(result.invitedCount).toBe(2);
      expect(result.overrideCount).toBe(1);
      expect(result.updatedRFQ.assignedVendors.map((v) => v.id)).toContain(matchedVendor.id);
      expect(result.updatedRFQ.assignedVendors.map((v) => v.id)).toContain(mismatchedVendor.id);
      expect(mismatchEmailSpy).not.toHaveBeenCalled();
    });

    test('auto-provisions login account and credentials when invited vendor has no identity', async () => {
      const vendor = storeService.addVendor({ name: 'Unregistered Vendor', email: 'unregistered.vendor@test.com' });
      const rfq = storeService.createRFQ({ title: 'Steel RFQ', category: 'Raw Materials' });

      jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      const provSpy = jest.spyOn(storeService, '_provisionVendorOnboarding').mockResolvedValue({ status: 'sent', error: null });

      const result = await storeService.inviteVendorsToRFQ(rfq.id, [vendor.id], 'cm@ex.com');

      expect(result.invitedCount).toBe(1);
      expect(result.provisionedCount).toBe(1);
      expect(provSpy).toHaveBeenCalledWith(expect.objectContaining({ id: vendor.id }), 'cm@ex.com');
      provSpy.mockRestore();
    });

    test('does not re-provision or overwrite credentials when invited vendor already has identity', async () => {
      const vendor = storeService.addVendor({ name: 'Existing Vendor', email: 'existing.vendor@test.com' });
      const rfq = storeService.createRFQ({ title: 'Steel RFQ', category: 'Raw Materials' });

      jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue({ id: 'u-123', email: vendor.email });
      const provSpy = jest.spyOn(storeService, '_provisionVendorOnboarding');

      const result = await storeService.inviteVendorsToRFQ(rfq.id, [vendor.id], 'cm@ex.com');

      expect(result.invitedCount).toBe(1);
      expect(result.provisionedCount).toBe(0);
      expect(provSpy).not.toHaveBeenCalled();
    });
  });

  describe('validateAndShortlistVendors', () => {
    test('filters out vendors with category mismatch without sending mismatch emails and records audit log', () => {
      const mismatchEmailSpy = jest.spyOn(mailerService, 'sendVendorCategoryMismatchEmail').mockResolvedValue({ sent: true });
      const rfq = storeService.createRFQ({ title: 'Electrical Requisition', category: 'Electrical Equipment' });

      const vendorList = [
        { id: 'v-elec', name: 'Elec Vendor', email: 'elec@ex.com', majorCategory: 'Electrical Equipment' },
        { id: 'v-mech', name: 'Mech Vendor', email: 'mech@ex.com', majorCategory: 'Mechanical & Automation' },
      ];

      const res = storeService.validateAndShortlistVendors(rfq, vendorList, 'buyer@company.com');
      expect(res.shortlisted.map((v) => v.id)).toEqual(['v-elec']);
      expect(res.excluded.map((v) => v.id)).toEqual(['v-mech']);
      expect(mismatchEmailSpy).not.toHaveBeenCalled();
    });

    test('shortlists vendors whose major category covers the parent major of an RFQ minor category', () => {
      const rfq = storeService.createRFQ({
        title: 'Pump Procurement',
        category: 'Engineering Spares - Mechanical',
        minorCategory: 'Pumps & Accessories',
        majorCategory: 'Engineering Spares - Mechanical',
      });

      const vendorList = [
        { id: 'v-parent', name: 'Mechanical Corp', email: 'mechcorp@ex.com', majorCategory: 'Engineering Spares - Mechanical', minorCategories: [] },
        { id: 'v-unrelated', name: 'IT Solutions', email: 'it@ex.com', majorCategory: 'Information Technology', minorCategories: [] },
      ];

      const res = storeService.validateAndShortlistVendors(rfq, vendorList, 'buyer@company.com');
      expect(res.shortlisted.map((v) => v.id)).toContain('v-parent');
      expect(res.excluded.map((v) => v.id)).toContain('v-unrelated');
    });
  });

  describe('getVendorByIdWithDBFallback', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('uses the in-memory vendor when storage is not configured', async () => {
      const domainQueries = require('../src/db/domainQueries');
      jest.spyOn(domainPool, 'hasStorage').mockReturnValue(false);
      const spy = jest.spyOn(domainQueries, 'getVendorByIdFromDB');
      const vendor = storeService.addVendor({ name: 'Cached Vendor', email: 'cached@ex.com', majorCategory: 'Cache-Cat' });

      const result = await storeService.getVendorByIdWithDBFallback(vendor.id, 'all');

      expect(result).toMatchObject({ id: vendor.id, name: 'Cached Vendor' });
      expect(spy).not.toHaveBeenCalled();
    });

    test('refreshes a cached vendor from storage before applying buyer ownership scope', async () => {
      jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const staleVendor = {
        id: 'cached-owner-vendor',
        name: 'Old Vendor Name',
        email: 'vendor@example.com',
        buyerAccountId: 'buyer-old',
      };
      const persistedVendor = {
        ...staleVendor,
        name: 'Current Vendor Name',
        buyerAccountId: 'buyer-current',
      };
      storeService.vendors = [staleVendor];
      const idSpy = jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValue(persistedVendor);

      const result = await storeService.getVendorByIdWithDBFallback('cached-owner-vendor', 'buyer-old');

      expect(idSpy).toHaveBeenCalledWith('cached-owner-vendor');
      expect(result).toBeUndefined();
      expect(storeService.vendors).toContainEqual(persistedVendor);
    });

    test('does not hide a configured database read failure behind a cached vendor', async () => {
      jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      storeService.vendors = [{
        id: 'cached-outage-vendor',
        name: 'Cached Vendor',
        email: 'cached-outage@example.com',
      }];
      const idSpy = jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockRejectedValue(new Error('D1 DB is overloaded'));

      await expect(storeService.getVendorByIdWithDBFallback('cached-outage-vendor', 'all'))
        .rejects.toThrow('D1 DB is overloaded');

      expect(idSpy).toHaveBeenCalledWith('cached-outage-vendor');
      expect(storeService.vendors[0].name).toBe('Cached Vendor');
    });

    test('removes a cached vendor after storage confirms that both lookups miss', async () => {
      jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      storeService.vendors = [{
        id: 'deleted-vendor',
        name: 'Deleted Vendor',
        email: 'deleted@example.com',
      }];
      jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValue(null);
      jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValue(null);

      const result = await storeService.getVendorByIdWithDBFallback('deleted-vendor', 'all');

      expect(result).toBeUndefined();
      expect(storeService.getVendorById('deleted-vendor', 'all')).toBeUndefined();
    });

    // this.vendors is a capped, bootstrap-time subset — a real, persisted
    // vendor whose row simply wasn't in that subset previously 404'd on
    // GET /api/vendors/:id (a vendor loading their own profile), which made
    // the frontend treat it as a first-time profile and then hit a real
    // UNIQUE-email conflict on save. Confirmed live against the deployed D1
    // database for a genuinely existing vendor account.
    test('falls back to D1 by id when the vendor is not in the in-memory cache, and caches it', async () => {
      const domainQueries = require('../src/db/domainQueries');
      jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const dbVendor = { id: 'db-only-profile-vendor', name: 'DB Only Profile Vendor', email: 'dbonlyprofile@ex.com' };
      const idSpy = jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValue(dbVendor);
      const emailSpy = jest.spyOn(domainQueries, 'getVendorByEmailFromDB');

      const result = await storeService.getVendorByIdWithDBFallback('db-only-profile-vendor', 'all');

      expect(idSpy).toHaveBeenCalledWith('db-only-profile-vendor');
      expect(emailSpy).not.toHaveBeenCalled();
      expect(result).toMatchObject(dbVendor);
      // Cached for next time — a plain in-memory getVendorById now finds it.
      expect(storeService.getVendorById('db-only-profile-vendor', 'all')).toEqual(dbVendor);
    });

    test('falls back to D1 by email when the id lookup misses (a vendor loading their own profile by email)', async () => {
      const domainQueries = require('../src/db/domainQueries');
      jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      const dbVendor = { id: 'real-vendor-id', name: 'Email Lookup Vendor', email: 'emaillookup@ex.com' };
      jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValue(null);
      const emailSpy = jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValue(dbVendor);

      const result = await storeService.getVendorByIdWithDBFallback('emaillookup@ex.com', 'all');

      expect(emailSpy).toHaveBeenCalledWith('emaillookup@ex.com');
      expect(result).toMatchObject(dbVendor);
    });

    test('returns undefined when the vendor is unknown to both the cache and D1', async () => {
      const domainQueries = require('../src/db/domainQueries');
      jest.spyOn(domainPool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValue(null);
      jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValue(null);

      const result = await storeService.getVendorByIdWithDBFallback('truly-unknown-vendor', 'all');

      expect(result).toBeUndefined();
    });

    test('respects scopedBuyerId ownership on the D1-fallback result, same as the in-memory path', async () => {
      const domainQueries = require('../src/db/domainQueries');
      const dbVendor = {
        id: 'scoped-db-vendor',
        name: 'Scoped DB Vendor',
        email: 'scopeddb@ex.com',
        buyerAccountId: 'buyer-acc-owner',
      };
      jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValue(dbVendor);

      const unscoped = await storeService.getVendorByIdWithDBFallback('scoped-db-vendor', 'buyer-acc-someone-else');
      expect(unscoped).toBeUndefined();
    });
  });

  describe('Transactional email (RFQ fan-out + quote-received)', () => {
    let inviteSpy;
    let quoteSpy;

    beforeEach(() => {
      inviteSpy = jest.spyOn(mailerService, 'sendRfqInviteEmail').mockResolvedValue({ sent: false, reason: 'test environment' });
      quoteSpy = jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: false, reason: 'test environment' });
      jest.spyOn(domainPool, 'hasStorage').mockReturnValue(false);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('_vendorTierRank orders the plans and treats anything unknown as lowest', () => {
      expect(storeService._vendorTierRank('select')).toBe(3);
      expect(storeService._vendorTierRank('connect')).toBe(2);
      expect(storeService._vendorTierRank('premium')).toBe(1);
      expect(storeService._vendorTierRank('premium_network')).toBe(1);
      expect(storeService._vendorTierRank(undefined)).toBe(0);
      expect(storeService._vendorTierRank('free_trial')).toBe(0);
    });

    test('selectVendorsForRFQEmail ranks by tier, then a pincode match, then rating, and caps at the limit', () => {
      const cat = 'Email-Rank-Cat';
      const mk = (over) =>
        storeService.addVendor({ minorCategories: [], majorCategory: cat, ...over });

      const lowTierPincode = mk({ name: 'Low tier, pincode match', email: 'a@ex.com', subscriptionPlan: 'premium', pincode: '400001', rating: 5 });
      const highTierNoPincode = mk({ name: 'High tier, no pincode', email: 'b@ex.com', subscriptionPlan: 'select', pincode: '999999', rating: 1 });
      const midTierPincode = mk({ name: 'Mid tier, pincode match', email: 'c@ex.com', subscriptionPlan: 'connect', pincode: '400001', rating: 2 });
      mk({ name: 'No email vendor', email: '', subscriptionPlan: 'select', pincode: '400001' });

      // selectVendorsForRFQEmail is downstream of vendorCoversRFQ, which now
      // requires an invite — assignedVendors here stands in for "already
      // invited", isolating this test to the ranking logic itself.
      const rfq = {
        category: cat,
        deliveryPincode: '400001',
        extractedEntities: [],
        assignedVendors: [lowTierPincode, highTierNoPincode, midTierPincode].map((v) => ({ id: v.id })),
      };
      const ranked = storeService.selectVendorsForRFQEmail(rfq, 2);

      expect(ranked).toHaveLength(2);
      expect(ranked[0].id).toBe(highTierNoPincode.id); // tier beats pincode
      expect(ranked[1].id).toBe(midTierPincode.id); // connect+pincode beats premium+pincode
      void lowTierPincode;
    });

    test('createRFQ emails the top matched vendors — an addedByBuyerCompany vendor, no invite needed', () => {
      const cat = 'Email-Create-Cat';
      // addedByBuyerCompany grants immediate coverage without a CM invite, so
      // this is the one case createRFQ's own auto-email call still reaches.
      storeService.addVendor({
        name: 'Emailed Vendor',
        email: 'emailed@ex.com',
        majorCategory: cat,
        minorCategories: [],
        addedByBuyerCompany: 'Email Create Buyer',
      });
      const buyer = storeService.addBuyerAccount({ organizationName: 'Email Create Buyer', corporateEmail: 'ecb@ex.com' });

      storeService.createRFQ({ title: 'Emailed RFQ', category: cat }, buyer);

      expect(inviteSpy).toHaveBeenCalledWith(
        'emailed@ex.com',
        expect.objectContaining({ rfq: expect.objectContaining({ title: 'Emailed RFQ' }) })
      );
    });

    test('emailRFQToMatchedVendors logs (does not throw) when a send rejects', async () => {
      inviteSpy.mockRejectedValueOnce(new Error('smtp down'));
      const cat = 'Email-Fail-Cat';
      const vendor = storeService.addVendor({ name: 'Failing Send Vendor', email: 'fail@ex.com', majorCategory: cat, minorCategories: [] });

      const count = storeService.emailRFQToMatchedVendors({
        category: cat,
        extractedEntities: [],
        rfqNumber: 'RFQ-X',
        title: 'T',
        assignedVendors: [{ id: vendor.id }],
      });
      expect(count).toBe(1);
      await new Promise((r) => setImmediate(r)); // let the rejected promise settle
    });

    test('addQuoteToRFQ emails the owning buyer immediately for email flow RFQ', () => {
      const buyer = storeService.addBuyerAccount({ organizationName: 'Quote Email Buyer', corporateEmail: 'qeb@ex.com' });
      const rfq = storeService.createRFQ({ title: 'Quote Email RFQ', category: 'Raw Material', source: 'email' }, buyer);

      storeService.addQuoteToRFQ(rfq.id, { vendorId: 'v-1', vendorName: 'Bidder', unitPrice: 10, totalPrice: 100 });

      expect(quoteSpy).toHaveBeenCalledWith(
        'qeb@ex.com',
        expect.objectContaining({ quote: expect.objectContaining({ vendorName: 'Bidder' }), recipientName: 'Quote Email Buyer' })
      );
    });

    test('addQuoteToRFQ emails the owning buyer on portal RFQ upon quote submission', () => {
      const buyer = storeService.addBuyerAccount({ organizationName: 'Portal Buyer', corporateEmail: 'portalbuyer@ex.com' });
      const rfq = storeService.createRFQ({ title: 'Portal RFQ 48h Hold', category: 'Raw Material', source: 'web_portal' }, buyer);

      quoteSpy.mockClear();
      const res = storeService.addQuoteToRFQ(rfq.id, { vendorId: 'v-2', vendorName: 'Portal Bidder', unitPrice: 20, totalPrice: 200 });
      expect(res).not.toBeNull();

      expect(quoteSpy).toHaveBeenCalledWith(
        'portalbuyer@ex.com',
        expect.objectContaining({ quote: expect.objectContaining({ vendorName: 'Portal Bidder' }), recipientName: 'Portal Buyer' })
      );
    });

    test('emailQuoteToBuyer no-ops without an owning buyer, an unknown buyer, or a buyer with no email', () => {
      expect(storeService.emailQuoteToBuyer({ buyerAccountId: null }, {})).toBe(false);
      expect(storeService.emailQuoteToBuyer({ buyerAccountId: 'does-not-exist' }, {})).toBe(false);

      const emailless = storeService.addBuyerAccount({ organizationName: 'Emailless Buyer' });
      emailless.corporateEmail = '';
      expect(storeService.emailQuoteToBuyer({ buyerAccountId: emailless.id }, {})).toBe(false);
      expect(quoteSpy).not.toHaveBeenCalled();
    });

    test('emailQuoteToBuyer logs (does not throw) when the send rejects', async () => {
      quoteSpy.mockRejectedValueOnce(new Error('smtp down'));
      const buyer = storeService.addBuyerAccount({ organizationName: 'Reject Email Buyer', corporateEmail: 'reb@ex.com' });
      expect(storeService.emailQuoteToBuyer({ buyerAccountId: buyer.id, rfqNumber: 'RFQ-Y', title: 'T', source: 'email' }, { unitPrice: 1 })).toBe(true);
      await new Promise((r) => setImmediate(r));
      expect(storeService._pendingQuoteNotifications.get('reb@ex.com')).toHaveLength(1);
    });

    test('retries a refused local quote email on a later notification attempt', async () => {
      const buyer = storeService.addBuyerAccount({
        id: 'buyer-local-quote-retry',
        organizationName: 'Local Retry Buyer',
        corporateEmail: 'local-retry@example.test',
        status: 'ACTIVE_VERIFIED',
      });
      const rfq = { id: 'rfq-local-quote-retry', rfqNumber: 'RFQ-LOCAL-QUOTE-RETRY', buyerAccountId: buyer.id };
      const quote = { id: 'quote-local-quote-retry', vendorId: 'vendor-local-quote-retry' };
      quoteSpy.mockReset()
        .mockResolvedValueOnce({ sent: false, reason: 'provider_declined' })
        .mockResolvedValueOnce({ sent: true });

      expect(storeService.emailQuoteToBuyer(rfq, quote)).toBe(true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(storeService._pendingQuoteNotifications.get(buyer.corporateEmail)).toEqual([{ rfq, quote }]);

      expect(storeService.emailQuoteToBuyer(rfq, quote)).toBe(true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(quoteSpy).toHaveBeenCalledTimes(2);
      expect(storeService._pendingQuoteNotifications.has(buyer.corporateEmail)).toBe(false);
    });

    test('does not send the same local quote notification twice while delivery is in flight', async () => {
      const buyer = storeService.addBuyerAccount({
        id: 'buyer-local-quote-inflight',
        organizationName: 'Local Inflight Buyer',
        corporateEmail: 'local-inflight@example.test',
        status: 'ACTIVE_VERIFIED',
      });
      const rfq = { id: 'rfq-local-quote-inflight', rfqNumber: 'RFQ-LOCAL-QUOTE-INFLIGHT', buyerAccountId: buyer.id };
      const quote = { id: 'quote-local-quote-inflight', vendorId: 'vendor-local-quote-inflight' };
      let resolveDelivery;
      quoteSpy.mockReset().mockReturnValue(new Promise((resolve) => {
        resolveDelivery = resolve;
      }));

      expect(storeService.emailQuoteToBuyer(rfq, quote)).toBe(true);
      expect(storeService.emailQuoteToBuyer(rfq, quote)).toBe(true);
      expect(quoteSpy).toHaveBeenCalledTimes(1);

      resolveDelivery({ sent: true });
      await new Promise((resolve) => setImmediate(resolve));
      expect(storeService._pendingQuoteNotifications.has(buyer.corporateEmail)).toBe(false);
    });

    test('clears the local profile reminder acknowledgement after refusal or exception', async () => {
      const buyer = storeService.addBuyerAccount({
        id: 'buyer-local-reminder-retry',
        organizationName: 'Local Reminder Buyer',
        corporateEmail: 'local-reminder@example.test',
        status: 'PENDING_ONBOARDING',
        onboardingRequired: true,
        profileVerified: false,
      });
      const rfq = { id: 'rfq-local-reminder-retry', rfqNumber: 'RFQ-LOCAL-REMINDER-RETRY', buyerAccountId: buyer.id };
      const quote = { id: 'quote-local-reminder-retry', vendorId: 'vendor-local-reminder-retry' };
      const reminderSpy = jest.spyOn(mailerService, 'sendBuyerProfileCompletionReminderEmail')
        .mockResolvedValueOnce({ sent: false, reason: 'provider_declined' })
        .mockRejectedValueOnce(new Error('smtp unavailable'))
        .mockResolvedValueOnce({ sent: true });

      expect(storeService.emailQuoteToBuyer(rfq, quote)).toBe(true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(storeService.hasQuoteAckBeenSent(rfq)).toBe(false);

      expect(storeService.emailQuoteToBuyer(rfq, quote)).toBe(true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(storeService.hasQuoteAckBeenSent(rfq)).toBe(false);

      expect(storeService.emailQuoteToBuyer(rfq, quote)).toBe(true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(reminderSpy).toHaveBeenCalledTimes(3);
      expect(storeService.hasQuoteAckBeenSent(rfq)).toBe(true);
    });

    test('emailQuoteToBuyer resolves buyer by corporateEmail when buyerAccountId is null', () => {
      const emailBuyer = storeService.addBuyerAccount({ organizationName: 'Email Match Buyer', corporateEmail: 'emb@ex.com' });
      const rfqWithoutId = {
        rfqNumber: 'RFQ-EM-1',
        title: 'Title EM',
        buyerEmail: 'emb@ex.com',
        buyerAccountId: null,
      };
      quoteSpy.mockClear();
      const res = storeService.emailQuoteToBuyer(rfqWithoutId, { unitPrice: 10, totalPrice: 100 });
      expect(res).toBe(true);
      expect(quoteSpy).toHaveBeenCalledWith(
        'emb@ex.com',
        expect.objectContaining({ recipientName: 'Email Match Buyer' })
      );
    });

    test('queuePendingQuoteNotification and dispatchPendingQuoteNotifications handle edge cases', async () => {
      // Guard clauses on queue
      storeService.queuePendingQuoteNotification(null, {});
      storeService.queuePendingQuoteNotification('b@ex.com', { rfq: null, quote: {} });
      storeService.queuePendingQuoteNotification('b@ex.com', { rfq: {}, quote: null });

      // Guard clause on dispatch with null buyerEmail
      expect(await storeService.dispatchPendingQuoteNotifications(null)).toEqual([]);

      // Dispatch with uninitialized map
      storeService._pendingQuoteNotifications = null;
      expect(await storeService.dispatchPendingQuoteNotifications('unknown@ex.com')).toEqual([]);
    });

    test('notifyBuyerOfFinalComparison suppresses final comparison email for portal RFQ within 48h', () => {
      const finalEmailSpy = jest.spyOn(mailerService, 'sendRfqFinalComparisonEmail').mockResolvedValue({ sent: true });
      const buyer = storeService.addBuyerAccount({ organizationName: 'Portal Buyer 2', corporateEmail: 'pb2@ex.com' });
      const rfq = storeService.createRFQ({ title: 'Portal RFQ 48h Compare', category: 'Raw Material', source: 'portal', sourcingMode: 'mode_1' }, buyer);

      const result = storeService.notifyBuyerOfFinalComparison(rfq);
      expect(result).toBeNull();
      expect(finalEmailSpy).not.toHaveBeenCalled();
      finalEmailSpy.mockRestore();
    });
  });

  describe('Zoho payment links (createPaymentLinkRecord / activateVendorSubscriptionFromPayment)', () => {
    test('createPaymentLinkRecord persists a new CREATED-status link', async () => {
      const link = storeService.createPaymentLinkRecord({
        id: 'pl-test-1',
        zohoPaymentLinkId: 'zoho-test-1',
        vendorId: 'v-x',
        planId: 'connect',
        amount: 14160,
        paymentUrl: 'https://payments.zoho.in/x',
        status: 'CREATED',
        rawResponse: { some: 'thing' },
      });

      expect(link).toMatchObject({ id: 'pl-test-1', zohoPaymentLinkId: 'zoho-test-1', status: 'CREATED', activated: false });
      await expect(storeService.getPaymentLinkByZohoId('zoho-test-1')).resolves.toMatchObject({ id: 'pl-test-1' });
    });

    test('getPaymentLinkByZohoId falls back to Neon when the in-memory cache misses', async () => {
      const dbLink = { id: 'pl-from-db-1', zohoPaymentLinkId: 'zoho-from-db-1', status: 'CREATED', activated: false };
      const poolModule = require('../src/db/pool');
      const domainQueries = require('../src/db/domainQueries');
      const originalPool = poolModule.pool;
      poolModule.pool = {};
      const spy = jest.spyOn(domainQueries, 'getPaymentLinkByZohoIdFromDB').mockResolvedValueOnce(dbLink);
      try {
        const found = await storeService.getPaymentLinkByZohoId('zoho-from-db-1');
        expect(found).toEqual(dbLink);
        expect(spy).toHaveBeenCalledWith('zoho-from-db-1');
        // Hydrated into memory: a second lookup must not hit the DB again.
        const foundAgain = await storeService.getPaymentLinkByZohoId('zoho-from-db-1');
        expect(foundAgain).toEqual(dbLink);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
        poolModule.pool = originalPool;
      }
    });

    test('getPaymentLinkByZohoId returns null when unconfigured and nothing in memory', async () => {
      const poolModule = require('../src/db/pool');
      const originalPool = poolModule.pool;
      poolModule.pool = null;
      try {
        await expect(storeService.getPaymentLinkByZohoId('zoho-does-not-exist')).resolves.toBeNull();
      } finally {
        poolModule.pool = originalPool;
      }
    });

    test('getPaymentLinkByZohoId returns null when Neon is configured but has no matching row', async () => {
      const poolModule = require('../src/db/pool');
      const domainQueries = require('../src/db/domainQueries');
      const originalPool = poolModule.pool;
      poolModule.pool = {};
      const spy = jest.spyOn(domainQueries, 'getPaymentLinkByZohoIdFromDB').mockResolvedValueOnce(null);
      try {
        await expect(storeService.getPaymentLinkByZohoId('zoho-truly-unknown')).resolves.toBeNull();
      } finally {
        spy.mockRestore();
        poolModule.pool = originalPool;
      }
    });

    test('getPaymentLinksByStatusIn re-syncs from Neon first when configured', async () => {
      const poolModule = require('../src/db/pool');
      const domainQueries = require('../src/db/domainQueries');
      const originalPool = poolModule.pool;
      poolModule.pool = {};
      const dbOnlyLink = { id: 'pl-db-only-1', zohoPaymentLinkId: 'zoho-db-only-1', status: 'CREATED' };
      storeService.createPaymentLinkRecord({ id: 'pl-cached-stale', zohoPaymentLinkId: 'zoho-stale', vendorId: 'v-x', planId: 'connect', amount: 1, paymentUrl: '', status: 'CREATED' });
      const spy = jest.spyOn(domainQueries, 'getPaymentLinksByStatusFromDB').mockResolvedValueOnce([dbOnlyLink]);
      try {
        const pending = await storeService.getPaymentLinksByStatusIn(['CREATED', 'pending']);
        expect(pending).toEqual([dbOnlyLink]);
        expect(domainQueries.getPaymentLinksByStatusFromDB).toHaveBeenCalledWith(['CREATED', 'pending']);
        expect(storeService.paymentLinks.some((link) => link.id === 'pl-cached-stale')).toBe(false);
      } finally {
        spy.mockRestore();
        poolModule.pool = originalPool;
      }
    });

    test('getPaymentLinksByStatusIn logs durable query failures and preserves the error', async () => {
      const poolModule = require('../src/db/pool');
      const domainQueries = require('../src/db/domainQueries');
      const logger = require('../src/services/loggerService').logger;
      const originalPool = poolModule.pool;
      poolModule.pool = {};
      const failure = new Error('payment storage unavailable');
      const spy = jest.spyOn(domainQueries, 'getPaymentLinksByStatusFromDB').mockRejectedValueOnce(failure);
      const logSpy = jest.spyOn(logger, 'error');
      try {
        await expect(storeService.getPaymentLinksByStatusIn(['CREATED'])).rejects.toBe(failure);
        expect(logSpy).toHaveBeenCalledWith(
          'Failed to load reconcilable payment links from authoritative storage',
          expect.objectContaining({ error: failure, statuses: ['CREATED'], operation: 'get-payment-links-by-status' }),
          'STORE_SERVICE'
        );
      } finally {
        spy.mockRestore();
        logSpy.mockRestore();
        poolModule.pool = originalPool;
      }
    });

    test('getPaymentLinksByStatusIn filters by the given statuses', async () => {
      storeService.createPaymentLinkRecord({ id: 'pl-status-a', zohoPaymentLinkId: 'zoho-status-a', vendorId: 'v-x', planId: 'connect', amount: 1, paymentUrl: '', status: 'CREATED' });
      storeService.createPaymentLinkRecord({ id: 'pl-status-b', zohoPaymentLinkId: 'zoho-status-b', vendorId: 'v-x', planId: 'connect', amount: 1, paymentUrl: '', status: 'PAID' });

      const pending = await storeService.getPaymentLinksByStatusIn(['CREATED', 'pending']);
      expect(pending.some((l) => l.id === 'pl-status-a')).toBe(true);
      expect(pending.some((l) => l.id === 'pl-status-b')).toBe(false);
    });

    test('getPaymentLinksForVendor returns only that vendor\'s links, newest first, and re-syncs from Neon when configured', async () => {
      storeService.createPaymentLinkRecord({ id: 'pl-vendor-hist-a', zohoPaymentLinkId: 'z-a', vendorId: 'v-hist', payerType: 'vendor', planId: 'connect', amount: 1, paymentUrl: '', status: 'active' });
      storeService.createPaymentLinkRecord({ id: 'pl-vendor-hist-b', zohoPaymentLinkId: 'z-b', vendorId: 'v-other', payerType: 'vendor', planId: 'connect', amount: 1, paymentUrl: '', status: 'active' });

      const poolModule = require('../src/db/pool');
      const domainQueries = require('../src/db/domainQueries');
      const originalPool = poolModule.pool;
      poolModule.pool = {};
      const dbOnlyLink = { id: 'pl-vendor-hist-db', zohoPaymentLinkId: 'z-db', vendorId: 'v-hist', payerType: 'vendor', status: 'paid' };
      const spy = jest.spyOn(domainQueries, 'getPaymentLinksByVendorFromDB').mockResolvedValueOnce([dbOnlyLink]);
      try {
        const links = await storeService.getPaymentLinksForVendor('v-hist');
        expect(links.map((l) => l.id)).toEqual(expect.arrayContaining(['pl-vendor-hist-a', 'pl-vendor-hist-db']));
        expect(links.some((l) => l.id === 'pl-vendor-hist-b')).toBe(false);
      } finally {
        spy.mockRestore();
        poolModule.pool = originalPool;
      }
    });

    test('getPaymentLinksForBuyer returns only that buyer\'s links, newest first, and re-syncs from Neon when configured', async () => {
      storeService.createPaymentLinkRecord({ id: 'pl-buyer-hist-a', zohoPaymentLinkId: 'zb-a', buyerAccountId: 'b-hist', payerType: 'buyer', planId: 'version_1', amount: 1, paymentUrl: '', status: 'active' });
      storeService.createPaymentLinkRecord({ id: 'pl-buyer-hist-b', zohoPaymentLinkId: 'zb-b', buyerAccountId: 'b-other', payerType: 'buyer', planId: 'version_1', amount: 1, paymentUrl: '', status: 'active' });

      const poolModule = require('../src/db/pool');
      const domainQueries = require('../src/db/domainQueries');
      const originalPool = poolModule.pool;
      poolModule.pool = {};
      const dbOnlyLink = { id: 'pl-buyer-hist-db', zohoPaymentLinkId: 'zb-db', buyerAccountId: 'b-hist', payerType: 'buyer', status: 'paid' };
      const spy = jest.spyOn(domainQueries, 'getPaymentLinksByBuyerFromDB').mockResolvedValueOnce([dbOnlyLink]);
      try {
        const links = await storeService.getPaymentLinksForBuyer('b-hist');
        expect(links.map((l) => l.id)).toEqual(expect.arrayContaining(['pl-buyer-hist-a', 'pl-buyer-hist-db']));
        expect(links.some((l) => l.id === 'pl-buyer-hist-b')).toBe(false);
      } finally {
        spy.mockRestore();
        poolModule.pool = originalPool;
      }
    });

    test('getPaymentLinkById finds an in-memory link, falls back to Neon on a miss, and returns null when unconfigured/not found', async () => {
      storeService.createPaymentLinkRecord({ id: 'pl-byid-mem', zohoPaymentLinkId: 'z-byid-mem', vendorId: 'v-x', planId: 'connect', amount: 1, paymentUrl: '', status: 'active' });
      await expect(storeService.getPaymentLinkById('pl-byid-mem')).resolves.toMatchObject({ id: 'pl-byid-mem' });

      const poolModule = require('../src/db/pool');
      const domainQueries = require('../src/db/domainQueries');
      const originalPool = poolModule.pool;

      try {
        poolModule.pool = null;
        await expect(storeService.getPaymentLinkById('pl-byid-unconfigured')).resolves.toBeNull();

        poolModule.pool = {};
        const dbOnlyLink = { id: 'pl-byid-db', zohoPaymentLinkId: 'z-byid-db', status: 'paid' };
        let spy = jest.spyOn(domainQueries, 'getPaymentLinkByIdFromDB').mockResolvedValueOnce(dbOnlyLink);
        await expect(storeService.getPaymentLinkById('pl-byid-db')).resolves.toEqual(dbOnlyLink);
        spy.mockRestore();

        spy = jest.spyOn(domainQueries, 'getPaymentLinkByIdFromDB').mockResolvedValueOnce(null);
        let fallbackSpy = jest.spyOn(domainQueries, 'getPaymentLinksFromDB').mockResolvedValueOnce([]);
        await expect(storeService.getPaymentLinkById('pl-byid-not-anywhere')).resolves.toBeNull();
        spy.mockRestore();
        fallbackSpy.mockRestore();
      } finally {
        poolModule.pool = originalPool;
      }
    });

    test('updatePaymentLinkRecord merges updates and returns null for an unknown id', () => {
      storeService.createPaymentLinkRecord({ id: 'pl-update-1', zohoPaymentLinkId: 'zoho-update-1', vendorId: 'v-x', planId: 'connect', amount: 1, paymentUrl: '', status: 'CREATED' });

      const updated = storeService.updatePaymentLinkRecord('pl-update-1', { status: 'PAID' });
      expect(updated.status).toBe('PAID');
      expect(storeService.updatePaymentLinkRecord('pl-does-not-exist', { status: 'PAID' })).toBeNull();
    });

    test('activateVendorSubscriptionFromPayment grants the plan, resets quota, marks the link activated, and audits it', () => {
      const vendor = storeService.addVendor({ name: 'Payment Flow Vendor', email: 'paymentflow@ex.com', majorCategory: 'Payment-Cat' });
      storeService.updateVendor(vendor.id, { rfqDownloadsUsed: 7 });
      const link = storeService.createPaymentLinkRecord({
        id: 'pl-activate-1',
        zohoPaymentLinkId: 'zoho-activate-1',
        vendorId: vendor.id,
        planId: 'select',
        amount: 33040,
        paymentUrl: '',
        status: 'PAID',
      });
      const auditBefore = storeService.getAuditLogs().length;

      const result = storeService.activateVendorSubscriptionFromPayment(link.id);

      expect(result.activated).toBe(true);
      expect(storeService.getVendorById(vendor.id)).toMatchObject({ subscriptionPlan: 'select', rfqDownloadsUsed: 0 });
      expect(storeService.getAuditLogs().length).toBeGreaterThan(auditBefore);
      expect(storeService.getAuditLogs()[0].action).toContain('select');
    });

    test('activateVendorSubscriptionFromPayment is idempotent — a second call is a no-op', () => {
      const vendor = storeService.addVendor({ name: 'Idempotent Vendor', email: 'idempotent@ex.com', majorCategory: 'Payment-Cat' });
      const link = storeService.createPaymentLinkRecord({
        id: 'pl-activate-2',
        zohoPaymentLinkId: 'zoho-activate-2',
        vendorId: vendor.id,
        planId: 'connect',
        amount: 14160,
        paymentUrl: '',
        status: 'PAID',
      });

      storeService.activateVendorSubscriptionFromPayment(link.id);
      const auditAfterFirst = storeService.getAuditLogs().length;

      expect(storeService.activateVendorSubscriptionFromPayment(link.id)).toBeNull();
      expect(storeService.getAuditLogs().length).toBe(auditAfterFirst);
    });

    test('activateVendorSubscriptionFromPayment returns null for an unknown payment link id', () => {
      expect(storeService.activateVendorSubscriptionFromPayment('pl-does-not-exist')).toBeNull();
    });

    test('activateVendorSubscriptionFromPayment returns null when the linked vendor no longer exists', () => {
      const link = storeService.createPaymentLinkRecord({
        id: 'pl-activate-3',
        zohoPaymentLinkId: 'zoho-activate-3',
        vendorId: 'v-does-not-exist',
        planId: 'connect',
        amount: 14160,
        paymentUrl: '',
        status: 'PAID',
      });

      expect(storeService.activateVendorSubscriptionFromPayment(link.id)).toBeNull();
    });

    test('activateBuyerSubscriptionFromPayment grants a paid plan, marks the link activated, and audits it', async () => {
      const buyer = storeService.addBuyerAccount({ organizationName: 'Payment Flow Buyer Co', corporateEmail: 'paymentflowbuyer@ex.com' });
      const link = storeService.createPaymentLinkRecord({
        id: 'pl-buyer-activate-1',
        zohoPaymentLinkId: 'zoho-buyer-activate-1',
        buyerAccountId: buyer.id,
        payerType: 'buyer',
        planId: 'version_2',
        amount: 47200,
        paymentUrl: '',
        status: 'PAID',
      });
      const auditBefore = storeService.getAuditLogs().length;

      const result = storeService.activateBuyerSubscriptionFromPayment(link.id);

      expect(result.activated).toBe(true);
      expect(await storeService.getBuyerAccountByEmail('paymentflowbuyer@ex.com')).toMatchObject({ subscriptionPlan: 'version_2' });
      expect(storeService.getAuditLogs().length).toBeGreaterThan(auditBefore);
      expect(storeService.getAuditLogs()[0].action).toContain('version_2');
    });

    test('activateBuyerSubscriptionFromPayment resets remainingFreeRFQs to 5 only when the plan is free_trial', async () => {
      const buyer = storeService.addBuyerAccount({
        organizationName: 'Trial Reset Buyer Co',
        corporateEmail: 'trialresetbuyer@ex.com',
        remainingFreeRFQs: 0,
      });
      const link = storeService.createPaymentLinkRecord({
        id: 'pl-buyer-activate-2',
        zohoPaymentLinkId: 'zoho-buyer-activate-2',
        buyerAccountId: buyer.id,
        payerType: 'buyer',
        planId: 'free_trial',
        amount: 0,
        paymentUrl: '',
        status: 'PAID',
      });

      storeService.activateBuyerSubscriptionFromPayment(link.id);

      expect(await storeService.getBuyerAccountByEmail('trialresetbuyer@ex.com')).toMatchObject({
        subscriptionPlan: 'free_trial',
        remainingFreeRFQs: 5,
      });
    });

    test('activateBuyerSubscriptionFromPayment is idempotent — a second call is a no-op', () => {
      const buyer = storeService.addBuyerAccount({ organizationName: 'Idempotent Buyer Co', corporateEmail: 'idempotentbuyer@ex.com' });
      const link = storeService.createPaymentLinkRecord({
        id: 'pl-buyer-activate-3',
        zohoPaymentLinkId: 'zoho-buyer-activate-3',
        buyerAccountId: buyer.id,
        payerType: 'buyer',
        planId: 'version_1',
        amount: 18880,
        paymentUrl: '',
        status: 'PAID',
      });

      storeService.activateBuyerSubscriptionFromPayment(link.id);
      const auditAfterFirst = storeService.getAuditLogs().length;

      expect(storeService.activateBuyerSubscriptionFromPayment(link.id)).toBeNull();
      expect(storeService.getAuditLogs().length).toBe(auditAfterFirst);
    });

    test('activateBuyerSubscriptionFromPayment returns null for an unknown payment link id', () => {
      expect(storeService.activateBuyerSubscriptionFromPayment('pl-does-not-exist')).toBeNull();
    });

    test('activateBuyerSubscriptionFromPayment returns null when the linked buyer account no longer exists', () => {
      const link = storeService.createPaymentLinkRecord({
        id: 'pl-buyer-activate-4',
        zohoPaymentLinkId: 'zoho-buyer-activate-4',
        buyerAccountId: 'buyer-does-not-exist',
        payerType: 'buyer',
        planId: 'version_1',
        amount: 18880,
        paymentUrl: '',
        status: 'PAID',
      });

      expect(storeService.activateBuyerSubscriptionFromPayment(link.id)).toBeNull();
    });
  });

  describe('Evaluations & Config', () => {
    test('createEvaluation adds 360 audit record', () => {
      const ev = storeService.createEvaluation({
        vendorName: 'Tata Steel Tubes',
        moduleScores: { quality: { score: 95 } },
      });

      expect(ev.id).toBeDefined();
      expect(storeService.getEvaluations()[0].vendorName).toBe('Tata Steel Tubes');
    });

    test('system config is read-only: no setter exists and the values come from the backend config', () => {
      const { GEMINI_CONFIG } = require('../src/config/constants');
      expect(storeService.updateSystemConfig).toBeUndefined();
      expect(storeService.getSystemConfig()).toEqual({
        aiModel: GEMINI_CONFIG.PRIMARY_MODEL,
        aiTemperature: GEMINI_CONFIG.TEMPERATURE,
      });
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// Demo data gating
//
// The demo RFQs land in the same store a buyer's real RFQs do, and the portfolio
// summary derives every KPI from that store, so leaving them on reported
// fabricated spend and vendor engagement next to genuine work.
// ══════════════════════════════════════════════════════════════════════════════
describe('demo RFQ seeding', () => {
  const originalFlag = process.env.SEED_DEMO_RFQS;
  const originalEnv = process.env.NODE_ENV;

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.SEED_DEMO_RFQS;
    else process.env.SEED_DEMO_RFQS = originalFlag;
    process.env.NODE_ENV = originalEnv;
    jest.resetModules();
  });

  // The flag and the seed data are gone for good, not merely switched off. A
  // toggle would have left the fabricated RFQs one environment variable away
  // from reappearing in the same collection as a buyer's real work.
  test('the demo RFQ seed toggle no longer exists', () => {
    expect(storeService.shouldSeedDemoRFQs).toBeUndefined();
  });

  // The seed module is deleted outright, not emptied. While it existed, any of
  // its arrays could be repopulated and would land straight back in the same
  // collections a buyer's real records occupy.
  test('the seed module no longer exists', () => {
    expect(() => require('../src/db/seed')).toThrow(/Cannot find module/);
  });

  test.each([['true'], ['false'], [undefined]])(
    'a store built with SEED_DEMO_RFQS=%s starts completely empty',
    (flag) => {
      if (flag === undefined) delete process.env.SEED_DEMO_RFQS;
      else process.env.SEED_DEMO_RFQS = flag;
      jest.resetModules();

      // Re-required so the constructor runs again under this environment. The flag
      // is inert now — there is no seed data left for it to switch on.
      const freshStore = require('../src/services/storeService');

      expect(freshStore.rfqs).toEqual([]);
      expect(freshStore.aiFeed).toEqual([]);
      expect(freshStore.auditLogs).toEqual([]);
      expect(freshStore.vendors).toEqual([]);
      expect(freshStore.evaluations).toEqual([]);
      expect(freshStore.vendorCatalogue).toEqual([]);
      expect(freshStore.buyerAccounts).toEqual([]);
      expect(freshStore.activeBuyerAccount).toBeNull();
    }
  );

  // RFQs are no longer in the bootstrap payload at all. That endpoint is
  // anonymous, and shipping the global RFQ array from it is what put one
  // buyer's RFQs on another buyer's dashboard.
  test('the bootstrap payload carries no RFQs', async () => {
    expect(await storeService.getBootstrapData()).not.toHaveProperty('rfqs');
  });

  describe('getBootstrapData vendor cap', () => {
    test('caps the vendor list and reports the true total separately, but always includes the caller\'s own vendor record even when it falls outside the cap', async () => {
      // Fill past the cap with vendors that sort after (created later than,
      // per created_at DESC ordering) the "own" vendor added first.
      const own = storeService.addVendor({ name: 'My Own Vendor Co', email: 'own-vendor@example.com', majorCategory: 'Fasteners' });
      for (let i = 0; i < 505; i++) {
        storeService.addVendor({ name: `Filler Vendor ${i}`, email: `filler-${i}@example.com`, majorCategory: 'Cables' });
      }

      const withoutSession = await storeService.getBootstrapData();
      expect(withoutSession.vendors.length).toBe(500);
      expect(withoutSession.vendorsTotal).toBeGreaterThanOrEqual(506);
      // The own vendor, created before all the fillers, is pushed outside the
      // most-recent-500 window and is NOT force-included without a session.
      expect(withoutSession.vendors.some((v) => v.email === own.email)).toBe(false);

      const withSession = await storeService.getBootstrapData(null, own.email);
      expect(withSession.vendors.some((v) => v.email === own.email)).toBe(true);
      // Still capped overall — the own record is prepended, not added on top
      // of an already-full 500.
      expect(withSession.vendors.length).toBeLessThanOrEqual(501);
    });

    test('does not duplicate the own vendor when it already falls within the cap', async () => {
      const own = storeService.addVendor({ name: 'Recent Own Vendor', email: 'recent-own@example.com', majorCategory: 'Fasteners' });
      const withSession = await storeService.getBootstrapData(null, own.email);
      expect(withSession.vendors.filter((v) => v.email === own.email)).toHaveLength(1);
    });

    test('a session email with no matching vendor record changes nothing', async () => {
      const withoutMatch = await storeService.getBootstrapData(null, 'nobody-like-this@example.com');
      expect(withoutMatch.vendors.every((v) => v.email !== 'nobody-like-this@example.com')).toBe(true);
    });

    describe('with a configured DB pool (the fast SQL path, not the in-memory resync)', () => {
      let originalPool;
      beforeEach(() => {
        originalPool = domainPool.pool;
        domainPool.pool = { query: jest.fn() };
      });
      afterEach(() => {
        domainPool.pool = originalPool;
        jest.restoreAllMocks();
      });

      test('unscoped bootstrap answers from getVendorsPageFromDB(publicOnly), not the full in-memory resync', async () => {
        const pageSpy = jest
          .spyOn(domainQueries, 'getVendorsPageFromDB')
          .mockResolvedValue({ rows: [{ id: 'v-sql', name: 'SQL Vendor', email: 'sql-vendor@example.com' }], total: 87109 });
        const getVendorsSpy = jest.spyOn(storeService, 'getVendors');

        const result = await storeService.getBootstrapData();

        expect(pageSpy).toHaveBeenCalledWith(expect.objectContaining({ limit: 500, offset: 0, publicOnly: true }));
        expect(getVendorsSpy).not.toHaveBeenCalled();
        expect(result.vendors).toEqual([{ id: 'v-sql', name: 'SQL Vendor', email: 'sql-vendor@example.com' }]);
        expect(result.vendorsTotal).toBe(87109);
      });

      test('fetches the own vendor by email via a single-row lookup when not already in the fast-path page', async () => {
        jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValue({ rows: [{ id: 'v-1', email: 'other@example.com' }], total: 2 });
        const ownLookupSpy = jest
          .spyOn(domainQueries, 'getVendorByEmailFromDB')
          .mockResolvedValue({ id: 'v-own', email: 'me@example.com' });

        const result = await storeService.getBootstrapData(null, 'me@example.com');

        expect(ownLookupSpy).toHaveBeenCalledWith('me@example.com');
        expect(result.vendors[0]).toEqual({ id: 'v-own', email: 'me@example.com' });
      });

      test('does not do the single-row lookup when the own vendor is already in the fast-path page', async () => {
        jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValue({ rows: [{ id: 'v-own', email: 'me@example.com' }], total: 1 });
        const ownLookupSpy = jest.spyOn(domainQueries, 'getVendorByEmailFromDB');

        await storeService.getBootstrapData(null, 'me@example.com');

        expect(ownLookupSpy).not.toHaveBeenCalled();
      });

      test('scoped (buyer-specific) bootstrap uses bounded DB queries, never a full-table re-sync', async () => {
        // Regression coverage for the real incident this fixed: the old
        // in-memory path (storeService.getVendors) re-fetched the ENTIRE
        // vendors table on every single scoped bootstrap call, which
        // exhausted D1's free-tier daily row-read cap in production
        // (confirmed live via `wrangler d1 info`: 6.7M rows read/24h against
        // a 20k-row table).
        const ownVendor = { id: 'v-own', email: 'scoped-buyer-vendor@example.com', buyerId: 'buyer-123' };
        const ownSpy = jest.spyOn(domainQueries, 'getVendorsByBuyerFromDB').mockResolvedValue([ownVendor]);
        const pageSpy = jest
          .spyOn(domainQueries, 'getVendorsPageFromDB')
          .mockResolvedValue({ rows: [{ id: 'v-public' }], total: 1 });
        const fullTableSpy = jest.spyOn(domainQueries, 'getVendorsFromDB');

        const result = await storeService.getBootstrapData('buyer-123');

        expect(ownSpy).toHaveBeenCalledWith('buyer-123', expect.any(Number));
        expect(pageSpy).toHaveBeenCalledWith(expect.objectContaining({ publicOnly: true }));
        expect(fullTableSpy).not.toHaveBeenCalled();
        expect(result.vendors.some((v) => v.id === 'v-own')).toBe(true);
        expect(result.vendors.some((v) => v.id === 'v-public')).toBe(true);
      });

      test('scoped bootstrap passes sessionEmail and supports candidate array', async () => {
        const ownVendor = { id: 'v-dump-1', email: 'v1@example.com', buyerId: 'buyer-acc-2580', source: 'historical_purchase_dump' };
        const ownSpy = jest.spyOn(domainQueries, 'getVendorsByBuyerFromDB').mockResolvedValue([ownVendor]);
        jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValue({ rows: [], total: 0 });
        jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValue(null);

        const result = await storeService.getBootstrapData(['org-uuid-1', 'buyer-acc-2580'], 'buyer@example.com');

        expect(ownSpy).toHaveBeenCalledWith(['org-uuid-1', 'buyer-acc-2580'], expect.any(Number), 'buyer@example.com');
        expect(result.vendors.some((v) => v.id === 'v-dump-1')).toBe(true);
      });

      test('a vendor session reads only its own record with a fresh single-row lookup, never the public page', async () => {
        const pageSpy = jest.spyOn(domainQueries, 'getVendorsPageFromDB');
        const buyerVendorsSpy = jest.spyOn(domainQueries, 'getVendorsByBuyerFromDB');
        const ownLookupSpy = jest
          .spyOn(domainQueries, 'getVendorByEmailFromDB')
          .mockResolvedValue({ id: 'v-own', email: 'me@example.com', subscriptionPlan: 'seller_v2' });

        const result = await storeService.getBootstrapData('buyer-id-from-query', 'Me@Example.com', {
          includeManagementCollections: false,
          sessionVendorOnly: true,
        });

        expect(ownLookupSpy).toHaveBeenCalledWith('me@example.com', { fresh: true });
        expect(pageSpy).not.toHaveBeenCalled();
        expect(buyerVendorsSpy).not.toHaveBeenCalled();
        expect(result.vendors).toEqual([{ id: 'v-own', email: 'me@example.com', subscriptionPlan: 'seller_v2' }]);
        expect(result.vendorsTotal).toBe(1);
      });

      test('a vendor session without a vendor record gets an empty list', async () => {
        const pageSpy = jest.spyOn(domainQueries, 'getVendorsPageFromDB');
        jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValue(null);

        const result = await storeService.getBootstrapData(null, 'unregistered@example.com', { sessionVendorOnly: true });

        expect(pageSpy).not.toHaveBeenCalled();
        expect(result.vendors).toEqual([]);
        expect(result.vendorsTotal).toBe(0);
      });

      test('the vendor-only option needs a session email and otherwise keeps the public page', async () => {
        const pageSpy = jest
          .spyOn(domainQueries, 'getVendorsPageFromDB')
          .mockResolvedValue({ rows: [{ id: 'v-public', email: 'public@example.com' }], total: 1 });
        const ownLookupSpy = jest.spyOn(domainQueries, 'getVendorByEmailFromDB');

        const result = await storeService.getBootstrapData(null, null, { sessionVendorOnly: true });

        expect(pageSpy).toHaveBeenCalledWith(expect.objectContaining({ publicOnly: true }));
        expect(ownLookupSpy).not.toHaveBeenCalled();
        expect(result.vendors).toEqual([{ id: 'v-public', email: 'public@example.com' }]);
      });

      test('a failed vendor-only lookup is reported and rethrown', async () => {
        const failure = new Error('vendor lookup failed');
        jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockRejectedValue(failure);

        await expect(
          storeService.getBootstrapData(null, 'me@example.com', { sessionVendorOnly: true })
        ).rejects.toBe(failure);
      });
    });

    test('without configured storage the vendor-only option falls back to the in-memory list', async () => {
      const originalPool = domainPool.pool;
      domainPool.pool = null;
      try {
        const own = storeService.addVendor({ name: 'Memory Vendor', email: 'memory-vendor@example.com', majorCategory: 'Cables' });
        const result = await storeService.getBootstrapData(null, own.email, { sessionVendorOnly: true });
        expect(result.vendors.some((v) => v.email === own.email)).toBe(true);
      } finally {
        domainPool.pool = originalPool;
      }
    });
  });

  describe('RFQ Database Synchronization', () => {
    test('syncRFQsFromDB returns in-memory RFQs when pool is not configured', async () => {
      const origPool = domainPool.pool;
      domainPool.pool = null;
      try {
        const result = await storeService.syncRFQsFromDB();
        expect(Array.isArray(result)).toBe(true);
      } finally {
        domainPool.pool = origPool;
      }
    });

    test('syncRFQsFromDB merges records from DB and sorts them', async () => {
      const origPool = domainPool.pool;
      const origGetRFQsFromDB = domainQueries.getRFQsFromDB;
      domainPool.pool = { query: jest.fn() };
      domainQueries.getRFQsFromDB = jest.fn().mockResolvedValue([
        { id: 'rfq-db-1', rfqNumber: 'RFQ2601', title: 'DB RFQ 1', createdAt: '2026-09-16 10:00:00 UTC' },
        { id: 'rfq-db-2', rfqNumber: 'RFQ2602', title: 'DB RFQ 2', createdAt: '2026-09-16 12:00:00 UTC' },
      ]);

      try {
        const result = await storeService.syncRFQsFromDB();
        expect(result.some((r) => r.id === 'rfq-db-1')).toBe(true);
        expect(result.some((r) => r.id === 'rfq-db-2')).toBe(true);
        expect(storeService.getRFQById('rfq-db-1')?.title).toBe('DB RFQ 1');
      } finally {
        domainPool.pool = origPool;
        domainQueries.getRFQsFromDB = origGetRFQsFromDB;
      }
    });

    test('syncRFQsFromDB fails closed when the database fetch errors', async () => {
      const origPool = domainPool.pool;
      const origGetRFQsFromDB = domainQueries.getRFQsFromDB;
      domainPool.pool = { query: jest.fn() };
      domainQueries.getRFQsFromDB = jest.fn().mockRejectedValue(new Error('Connection lost'));
      storeService.rfqs = [{ id: 'rfq-cached-stale', title: 'Cached copy' }];

      try {
        await expect(storeService.syncRFQsFromDB(true)).rejects.toMatchObject({
          statusCode: 503,
          code: 'PERSISTENCE_UNAVAILABLE',
          retryable: true,
        });
        expect(storeService.rfqs).toEqual([{ id: 'rfq-cached-stale', title: 'Cached copy' }]);
      } finally {
        domainPool.pool = origPool;
        domainQueries.getRFQsFromDB = origGetRFQsFromDB;
      }
    });

    test('getRFQByIdAsync finds existing in-memory RFQ without querying DB', async () => {
      const origPool = domainPool.pool;
      domainPool.pool = null;
      storeService.rfqs.push({ id: 'rfq-mem-1', rfqNumber: 'RFQMEM01', title: 'Memory RFQ' });
      try {
        const found = await storeService.getRFQByIdAsync('rfq-mem-1');
        expect(found?.title).toBe('Memory RFQ');
      } finally {
        domainPool.pool = origPool;
      }
    });

    test('getRFQByIdAsync syncs from DB when not found in memory', async () => {
      const origPool = domainPool.pool;
      const origGetRFQByIdFromDB = domainQueries.getRFQByIdFromDB;
      const origGetRFQsFromDB = domainQueries.getRFQsFromDB;
      domainPool.pool = { query: jest.fn() };
      domainQueries.getRFQByIdFromDB = jest.fn()
        .mockResolvedValueOnce({ id: 'rfq-db-remote', rfqNumber: 'RFQREMOTE', title: 'Remote RFQ', createdAt: '2026-09-16 11:00:00 UTC' })
        .mockResolvedValueOnce(null);
      domainQueries.getRFQsFromDB = jest.fn().mockResolvedValue([
        { id: 'rfq-db-remote', rfqNumber: 'RFQREMOTE', title: 'Remote RFQ', createdAt: '2026-09-16 11:00:00 UTC' },
      ]);

      try {
        const found = await storeService.getRFQByIdAsync('rfq-db-remote');
        expect(found?.title).toBe('Remote RFQ');
        const notFound = await storeService.getRFQByIdAsync('rfq-absolutely-nowhere');
        expect(notFound).toBeUndefined();
      } finally {
        domainPool.pool = origPool;
        domainQueries.getRFQByIdFromDB = origGetRFQByIdFromDB;
        domainQueries.getRFQsFromDB = origGetRFQsFromDB;
      }
    });

    test('addQuoteToRFQ adds quote, updates vendor telemetry, and evaluates scores', () => {
      const testRfq = {
        id: 'rfq-quote-test-1',
        rfqNumber: 'RFQ-QT-001',
        title: 'Industrial Valves',
        budget: 100000,
        quotes: [],
        followUpData: {
          totalInvited: 2,
          respondedCount: 0,
          vendors: [
            { vendorId: 'v-101', vendorName: 'Vendor One', bidStatus: 'Pending', overallStatus: 'Chasing' },
            { vendorId: 'v-102', vendorName: 'Vendor Two', bidStatus: 'Pending', overallStatus: 'Chasing' },
          ],
        },
      };

      storeService.rfqs.push(testRfq);

      const nullResult = storeService.addQuoteToRFQ('non-existent-rfq', { vendorId: 'v-101' });
      expect(nullResult).toBeNull();

      // First quote submission
      const quote1 = {
        vendorId: 'v-101',
        vendorName: 'Vendor One',
        vendorCategory: 'Client List',
        unitPrice: 5000,
        totalPrice: 50000,
        leadTimeDays: 14,
        warrantyYears: 2,
        paymentTerms: 'Net 30 Days',
        remarks: 'First bid',
        source: 'portal',
        submissionMethod: 'web_portal',
      };

      const updatedRfq1 = storeService.addQuoteToRFQ(testRfq.id, quote1);
      expect(updatedRfq1).toBeDefined();
      expect(updatedRfq1.quotes.length).toBe(1);
      expect(updatedRfq1.quotesCount).toBe(1);
      expect(updatedRfq1.status).toBe('In Evaluation');
      expect(updatedRfq1.quotes[0].source).toBe('portal');
      expect(updatedRfq1.quotes[0].isBestPrice).toBe(true);
      expect(updatedRfq1.followUpData.respondedCount).toBe(1);
      expect(updatedRfq1.followUpData.vendors[0].bidStatus).toBe('Submitted');
      expect(updatedRfq1.followUpData.vendors[0].overallStatus).toBe('Responded');

      // Second quote from different vendor (Email)
      const quote2 = {
        vendorId: 'v-102',
        vendorName: 'Vendor Two',
        vendorCategory: 'Procucev Network',
        unitPrice: 4000,
        totalPrice: 40000,
        leadTimeDays: 10,
        warrantyYears: 3,
        paymentTerms: 'Net 15 Days',
        remarks: 'Email quote',
        source: 'email',
        submissionMethod: 'email',
      };

      const updatedRfq2 = storeService.addQuoteToRFQ(testRfq.id, quote2);
      expect(updatedRfq2.quotes.length).toBe(2);
      expect(updatedRfq2.quotesCount).toBe(2);
      expect(updatedRfq2.quotes.find((q) => q.vendorId === 'v-102').source).toBe('email');
      expect(updatedRfq2.quotes.find((q) => q.vendorId === 'v-102').isBestPrice).toBe(true);
      expect(updatedRfq2.quotes.find((q) => q.vendorId === 'v-101').isBestPrice).toBe(false);

      // Third quote from vendor 1 revising their quote via email
      const quote1Revision = {
        vendorId: 'v-101',
        vendorName: 'Vendor One',
        vendorCategory: 'Client List',
        unitPrice: 3500,
        totalPrice: 35000,
        leadTimeDays: 7,
        warrantyYears: 3,
        paymentTerms: 'Net 30 Days',
        remarks: 'Revised offer via email',
        source: 'email',
        submissionMethod: 'email',
      };

      const updatedRfq3 = storeService.addQuoteToRFQ(testRfq.id, quote1Revision);
      // Must NOT create duplicate quote for v-101
      expect(updatedRfq3.quotes.length).toBe(2);
      expect(updatedRfq3.quotesCount).toBe(2);
      const v1Updated = updatedRfq3.quotes.find((q) => q.vendorId === 'v-101');
      expect(v1Updated.unitPrice).toBe(3500);
      expect(v1Updated.source).toBe('email');
      expect(v1Updated.isBestPrice).toBe(true);
    });

    test('_reconcileRFQFollowUpStats accurately reconciles totalInvited from channels and respondedCount from quotes', () => {
      const rfqWithChannelFollowUps = {
        id: 'rfq-channel-followup-1',
        rfqNumber: 'RFQ2611111076144',
        title: 'Quotation 2026-27/329',
        status: 'In Evaluation',
        assignedVendors: [],
        quotesCount: 1,
        quotes: [
          {
            id: 'q-101',
            vendorName: 'Vendor One',
            vendorEmail: 'vendor1@example.com',
            totalPrice: 15000,
          },
        ],
        followUpData: {
          rfqNumber: 'RFQ2611111076144',
          totalInvited: 0,
          respondedCount: 0,
          whatsappStats: { total: 4, delivered: 4, read: 2 },
          smsStats: { total: 4, delivered: 4, clicked: 1 },
          emailStats: { total: 4, delivered: 4, sent24h: 1 },
          vendors: [
            { vendorName: 'Vendor One', email: 'vendor1@example.com', bidStatus: 'Pending', overallStatus: 'Chasing' },
            { vendorName: 'Vendor Two', email: 'vendor2@example.com', bidStatus: 'Pending', overallStatus: 'Chasing' },
          ],
        },
      };

      const reconciled = storeService._reconcileRFQFollowUpStats(rfqWithChannelFollowUps);
      expect(reconciled.followUpData.totalInvited).toBe(4);
      expect(reconciled.followUpData.respondedCount).toBe(1);
      expect(reconciled.followUpData.vendors[0].bidStatus).toBe('Submitted');
      expect(reconciled.followUpData.vendors[0].overallStatus).toBe('Responded');
    });

    test('resolveBuyerEmailForRFQ resolves corporateEmail, falls back to raisedByEmail, or returns null', () => {
      expect(storeService.resolveBuyerEmailForRFQ(null)).toBeNull();

      storeService.buyerAccounts = [
        { id: 'buyer-acc-1', corporateEmail: 'buyer1@corp.com' },
        { id: 'buyer-acc-2' }, // no corporate email
      ];

      // 1. Found with corporateEmail
      expect(storeService.resolveBuyerEmailForRFQ({ buyerAccountId: 'buyer-acc-1', raisedByEmail: 'fallback@mail.com' }))
        .toBe('buyer1@corp.com');

      // 2. Found without corporateEmail, falls back to raisedByEmail
      expect(storeService.resolveBuyerEmailForRFQ({ buyerAccountId: 'buyer-acc-2', raisedByEmail: 'fallback@mail.com' }))
        .toBe('fallback@mail.com');

      // 3. buyerAccountId not in buyerAccounts, falls back to raisedByEmail
      expect(storeService.resolveBuyerEmailForRFQ({ buyerAccountId: 'buyer-acc-unknown', raisedByEmail: 'fallback@mail.com' }))
        .toBe('fallback@mail.com');

      // 4. No buyerAccountId, falls back to raisedByEmail
      expect(storeService.resolveBuyerEmailForRFQ({ raisedByEmail: 'fallback@mail.com' }))
        .toBe('fallback@mail.com');

      // 5. No emails anywhere
      expect(storeService.resolveBuyerEmailForRFQ({}))
        .toBeNull();
    });

    test('isBuyerProfileUpdateRequired handles all buyer and sourcing mode combinations', () => {
      // 1. Null buyer returns false (does not disrupt existing flows)
      expect(storeService.isBuyerProfileUpdateRequired(null)).toBe(false);

      // 2. Standard active verified buyer without V0 returns false
      const standardBuyer = {
        id: 'b-std',
        status: 'ACTIVE_VERIFIED',
        profileVerified: true,
        phoneVerified: true,
        onboardingRequired: false,
        phone: '9876543210',
      };
      expect(storeService.isBuyerProfileUpdateRequired(standardBuyer, { sourcingMode: 'mode_1' })).toBe(false);

      // 3. Registered buyer in V0 returns false (no regression for registered buyers)
      expect(storeService.isBuyerProfileUpdateRequired(standardBuyer, { sourcingMode: 'mode_0' })).toBe(false);
      expect(storeService.isBuyerProfileUpdateRequired(standardBuyer, { sourcingMode: 'v0' })).toBe(false);

      // 4. Registered buyer with accountSource web_registration or verified profile returns false
      const webRegisteredBuyer = {
        id: 'b-web',
        status: 'ACTIVE_VERIFIED',
        accountSource: 'web_registration',
        phone: '9876543210',
      };
      expect(storeService.isBuyerProfileUpdateRequired(webRegisteredBuyer, { sourcingMode: 'mode_0' })).toBe(false);
      expect(storeService.isBuyerProfileUpdateRequired({ status: 'ACTIVE_VERIFIED', onboardingRequired: false, phone: '9876543210' }, { sourcingMode: 'mode_0' })).toBe(false);
      expect(storeService.isBuyerProfileUpdateRequired({ status: 'ACTIVE_VERIFIED', profileVerified: true, phone: '9876543210' }, { sourcingMode: 'mode_0' })).toBe(false);

      // 5. Unregistered / pending onboarding buyer returns true
      const unverifiedBuyer = {
        id: 'b-unv',
        status: 'PENDING_ONBOARDING',
        profileVerified: false,
        phone: '9876543210',
      };
      expect(storeService.isBuyerProfileUpdateRequired(unverifiedBuyer, { sourcingMode: 'mode_0' })).toBe(true);

      // 6. Buyer with mode_0 sourcingMode returns true ONLY if pending onboarding / unverified
      const v0Account = {
        id: 'b-v0-acc',
        sourcingMode: 'mode_0',
        profileVerified: false,
      };
      expect(storeService.isBuyerProfileUpdateRequired(v0Account, {})).toBe(true);

      // 7. Non-V0 buyer with onboardingRequired = true returns true
      expect(storeService.isBuyerProfileUpdateRequired({ onboardingRequired: true })).toBe(true);

      // 8. Non-V0 buyer with PENDING_ONBOARDING status returns true
      expect(storeService.isBuyerProfileUpdateRequired({ status: 'PENDING_ONBOARDING' })).toBe(true);

      // 9. Non-V0 buyer with profileVerified = false returns true
      expect(storeService.isBuyerProfileUpdateRequired({ profileVerified: false })).toBe(true);

      // 10. Non-V0 buyer with phoneVerified = false returns true
      expect(storeService.isBuyerProfileUpdateRequired({ phoneVerified: false })).toBe(true);

      // 11. Non-V0 buyer with placeholder 9999999999 phone returns true
      expect(storeService.isBuyerProfileUpdateRequired({ phone: '+919999999999' })).toBe(true);
      expect(storeService.isBuyerProfileUpdateRequired({ mobileNumber: '9999999999' })).toBe(true);

      // 12. Existing buyer with status ACTIVE and real phone in mode_0 returns false (not blocked)
      expect(storeService.isBuyerProfileUpdateRequired({ id: 'b-exist-active', status: 'ACTIVE', phone: '9876543210' }, { sourcingMode: 'mode_0' })).toBe(false);

      // 13. Existing buyer with only corporateEmail and real phone in mode_0 returns false
      expect(storeService.isBuyerProfileUpdateRequired({ corporateEmail: 'existing.buyer@industry.com', phone: '9876543210' }, { sourcingMode: 'mode_0' })).toBe(false);

      // 14. Auto-created buyer after completing profile update returns false
      expect(
        storeService.isBuyerProfileUpdateRequired({
          isAutoRegistered: true,
          onboardingRequired: false,
          profileVerified: true,
          phoneVerified: true,
          status: 'ACTIVE_VERIFIED',
          phone: '9876543210',
        }, { sourcingMode: 'mode_0' })
      ).toBe(false);
    });

    test('hasQuoteAckBeenSent and markQuoteAckSent track acknowledgments accurately', () => {
      storeService._rfqQuoteAckSent = null;

      // Null handling
      expect(storeService.hasQuoteAckBeenSent(null)).toBe(false);
      storeService.markQuoteAckSent(null);

      // Unmarked RFQ
      const testRfq = { id: 'rfq-ack-test-1', rfqNumber: 'RFQ-ACK-001' };
      expect(storeService.hasQuoteAckBeenSent(testRfq)).toBe(false);

      // Mark and check by id and by rfqNumber
      storeService.markQuoteAckSent(testRfq);
      expect(storeService.hasQuoteAckBeenSent(testRfq)).toBe(true);
      expect(storeService.hasQuoteAckBeenSent({ id: 'rfq-ack-test-1' })).toBe(true);
      expect(storeService.hasQuoteAckBeenSent({ rfqNumber: 'RFQ-ACK-001' })).toBe(true);
      expect(storeService.hasQuoteAckBeenSent({ id: 'other-rfq' })).toBe(false);

      // Mark by rfqNumber only
      const numOnlyRfq = { rfqNumber: 'RFQ-NUM-ONLY' };
      storeService.markQuoteAckSent(numOnlyRfq);
      expect(storeService.hasQuoteAckBeenSent(numOnlyRfq)).toBe(true);
    });

    test('notifyBuyerOfAutoClosureAndScheduleComparison queues quotes and sends reminder when buyer verification is pending', async () => {
      const scheduleSpy = jest.spyOn(rfqChaserScheduler, 'scheduleBuyerComparison').mockReturnValue('comparison-id');
      const remindSpy = jest.spyOn(mailerService, 'sendBuyerProfileCompletionReminderEmail').mockResolvedValue({ sent: true });
      const compareSpy = jest.spyOn(mailerService, 'sendRfqFinalComparisonEmail').mockResolvedValue({ sent: true });

      const pendingBuyer = storeService.addBuyerAccount({
        organizationName: 'Auto Closure Pending Buyer',
        corporateEmail: 'acpb@ex.com',
        status: 'PENDING_ONBOARDING',
        onboardingRequired: true,
      });

      const autoRfq = storeService.createRFQ(
        { id: 'rfq-auto-clos-1', rfqNumber: 'RFQ-AC-1', title: 'Auto Requisition', sourcingMode: 'mode_0' },
        pendingBuyer
      );

      const quotes = [{ vendorId: 'v-10', vendorName: 'Vendor 10', totalPrice: 80000 }];
      autoRfq.quotes = quotes;

      storeService.notifyBuyerOfAutoClosureAndScheduleComparison(autoRfq, quotes);
      expect(scheduleSpy).toHaveBeenCalledWith(autoRfq);
      await storeService.dispatchBuyerComparisonNotification(autoRfq);

      // Expect reminder sent instead of unsealed comparison email
      expect(remindSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'acpb@ex.com',
          rfqNumber: 'RFQ-AC-1',
          quotesCount: 1,
        })
      );
      expect(compareSpy).not.toHaveBeenCalled();

      remindSpy.mockRestore();
      compareSpy.mockRestore();
      scheduleSpy.mockRestore();
    });

    test('notifyBuyerOfAutoClosureAndScheduleComparison sends final comparison email to registered buyer without queueing or demanding profile completion', async () => {
      const scheduleSpy = jest.spyOn(rfqChaserScheduler, 'scheduleBuyerComparison').mockReturnValue('comparison-id');
      const remindSpy = jest.spyOn(mailerService, 'sendBuyerProfileCompletionReminderEmail').mockResolvedValue({ sent: true });
      const compareSpy = jest.spyOn(mailerService, 'sendRfqFinalComparisonEmail').mockResolvedValue({ sent: true });

      const registeredBuyer = storeService.addBuyerAccount({
        organizationName: 'Active Enterprise Buyer Ltd',
        corporateEmail: 'activebuyer@enterprise.com',
        status: 'ACTIVE_VERIFIED',
        onboardingRequired: false,
        profileVerified: true,
        phoneVerified: true,
        mobileNumber: '+919876543210',
      });

      const registeredRfq = storeService.createRFQ(
        { id: 'rfq-reg-auto-1', rfqNumber: 'RFQ-REG-AUTO-1', title: 'Industrial Pumps', sourcingMode: 'mode_0' },
        registeredBuyer
      );

      const quotes = [{ vendorId: 'v-reg-1', vendorName: 'Apex Industrial', totalPrice: 45000 }];
      registeredRfq.quotes = quotes;

      storeService.notifyBuyerOfAutoClosureAndScheduleComparison(registeredRfq, quotes);
      expect(scheduleSpy).toHaveBeenCalledWith(registeredRfq);
      await storeService.dispatchBuyerComparisonNotification(registeredRfq);

      // Expect final comparison sent directly to registered buyer, and NO profile completion reminder sent
      expect(compareSpy).toHaveBeenCalledWith(
        'activebuyer@enterprise.com',
        expect.objectContaining({
          rfq: expect.objectContaining({ rfqNumber: 'RFQ-REG-AUTO-1' }),
          quotes: expect.arrayContaining([
            expect.objectContaining({ vendorId: 'v-reg-1', totalPrice: 45000 }),
          ]),
          recipientName: 'Active Enterprise Buyer Ltd',
        })
      );
      expect(remindSpy).not.toHaveBeenCalled();

      remindSpy.mockRestore();
      compareSpy.mockRestore();
      scheduleSpy.mockRestore();
    });

    test('emailQuoteToBuyer queues local delivery while dispatching a registered buyer quote', () => {
      const quoteSpy = jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });
      const remindSpy = jest.spyOn(mailerService, 'sendBuyerProfileCompletionReminderEmail').mockResolvedValue({ sent: true });
      const queueSpy = jest.spyOn(storeService, 'queuePendingQuoteNotification');

      const registeredBuyer = storeService.addBuyerAccount({
        id: 'buyer-reg-quote-test',
        organizationName: 'Tata Steel Procurement',
        corporateEmail: 'tatasteel.buyer@tata.com',
        status: 'ACTIVE_VERIFIED',
        onboardingRequired: false,
        profileVerified: true,
        phoneVerified: true,
        mobileNumber: '+919876543210',
      });

      const rfq = storeService.createRFQ(
        { id: 'rfq-reg-quote-1', rfqNumber: 'RFQ-REG-Q-1', title: 'Seamless Steel Pipes', sourcingMode: 'mode_0' },
        registeredBuyer
      );

      const quote = { id: 'q-reg-1', vendorId: 'v-apex', vendorName: 'Apex Metal', totalPrice: 120000 };

      const outcome = storeService.emailQuoteToBuyer(rfq, quote);

      expect(outcome).toBe(true);
      expect(queueSpy).toHaveBeenCalledWith(registeredBuyer.corporateEmail, { rfq, quote });
      expect(remindSpy).not.toHaveBeenCalled();
      expect(quoteSpy).toHaveBeenCalledWith(
        'tatasteel.buyer@tata.com',
        expect.objectContaining({
          rfq: expect.objectContaining({ rfqNumber: 'RFQ-REG-Q-1' }),
          quote,
          recipientName: 'Tata Steel Procurement',
        })
      );

      quoteSpy.mockRestore();
      remindSpy.mockRestore();
      queueSpy.mockRestore();
    });

    test('emailQuoteToBuyer queues local delivery for an existing active buyer without a profile reminder', () => {
      const quoteSpy = jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });
      const remindSpy = jest.spyOn(mailerService, 'sendBuyerProfileCompletionReminderEmail').mockResolvedValue({ sent: true });
      const queueSpy = jest.spyOn(storeService, 'queuePendingQuoteNotification');

      const existingBuyer = storeService.addBuyerAccount({
        id: 'buyer-existing-quote-test',
        organizationName: 'Existing Industries Ltd',
        corporateEmail: 'existing.buyer@industry.com',
        status: 'ACTIVE',
        mobileNumber: '+919876543210',
      });

      const rfq = storeService.createRFQ(
        { id: 'rfq-exist-quote-1', rfqNumber: 'RFQ-EXIST-Q-1', title: 'Flanges & Valves', sourcingMode: 'mode_0' },
        existingBuyer
      );

      const quote = { id: 'q-exist-1', vendorId: 'v-flange', vendorName: 'Precision Flanges', totalPrice: 85000 };

      const outcome = storeService.emailQuoteToBuyer(rfq, quote);

      expect(outcome).toBe(true);
      expect(queueSpy).toHaveBeenCalledWith(existingBuyer.corporateEmail, { rfq, quote });
      expect(remindSpy).not.toHaveBeenCalled();
      expect(quoteSpy).toHaveBeenCalledWith(
        'existing.buyer@industry.com',
        expect.objectContaining({
          rfq: expect.objectContaining({ rfqNumber: 'RFQ-EXIST-Q-1' }),
          quote,
          recipientName: 'Existing Industries Ltd',
        })
      );

      quoteSpy.mockRestore();
      remindSpy.mockRestore();
      queueSpy.mockRestore();
    });

    test('emailQuoteToBuyer queues local delivery for an auto-created buyer after profile completion', () => {
      const quoteSpy = jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });
      const remindSpy = jest.spyOn(mailerService, 'sendBuyerProfileCompletionReminderEmail').mockResolvedValue({ sent: true });
      const queueSpy = jest.spyOn(storeService, 'queuePendingQuoteNotification');

      const autoBuyer = storeService.addBuyerAccount({
        id: 'buyer-auto-updated-test',
        organizationName: 'Auto Created Buyer Org',
        corporateEmail: 'auto.buyer.updated@test.com',
        status: 'ACTIVE_VERIFIED',
        onboardingRequired: false,
        profileVerified: true,
        phoneVerified: true,
        isAutoRegistered: false,
        tempPasswordRequired: false,
        mobileNumber: '+919876543210',
      });

      const rfq = storeService.createRFQ(
        { id: 'rfq-auto-updated-1', rfqNumber: 'RFQ-AUTO-UP-1', title: 'Electrical Panels', sourcingMode: 'mode_0' },
        autoBuyer
      );

      const quote = { id: 'q-auto-1', vendorId: 'v-elec', vendorName: 'Power Switchgears', totalPrice: 210000 };

      const outcome = storeService.emailQuoteToBuyer(rfq, quote);

      expect(outcome).toBe(true);
      expect(queueSpy).toHaveBeenCalledWith(autoBuyer.corporateEmail, { rfq, quote });
      expect(remindSpy).not.toHaveBeenCalled();
      expect(quoteSpy).toHaveBeenCalledWith(
        'auto.buyer.updated@test.com',
        expect.objectContaining({
          rfq: expect.objectContaining({ rfqNumber: 'RFQ-AUTO-UP-1' }),
          quote,
          recipientName: 'Auto Created Buyer Org',
        })
      );

      quoteSpy.mockRestore();
      remindSpy.mockRestore();
      queueSpy.mockRestore();
    });
  });
});


// ══════════════════════════════════════════════════════════════════════════════
// Honest store state: no invented counts, ratings, outcomes or health rows
// ══════════════════════════════════════════════════════════════════════════════
describe('Honest store state (no invented counts, ratings, outcomes or health rows)', () => {
  const {
    CHASER_OUTCOME_STATUS,
    INFRASTRUCTURE_HEALTH,
    SUPPORT_CHAT_STATUS,
  } = require('../src/config/constants');

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('a bulk-imported vendor carries no rating, score, plan or credit balance', () => {
    const vendor = storeService._buildBulkVendor(
      { name: 'Bulk Supplier', phone: '9111111111', email: 'bulk-supplier@chaser-target.test' },
      0
    );

    expect(vendor.rating).toBeNull();
    expect(vendor.score).toBeNull();
    expect(vendor).not.toHaveProperty('subscriptionPlan');
    expect(vendor).not.toHaveProperty('freeQuotationCredits');
    expect(vendor.evaluated).toBe(false);
  });

  test('an added vendor records no rating when none is given, and keeps a real rating of zero', () => {
    const unrated = storeService.addVendor({
      name: 'Unrated Supplier',
      email: 'unrated-supplier@chaser-target.test',
      majorCategory: 'Honest-Rating-Cat',
    });
    expect(unrated.rating).toBeNull();
    expect(unrated.score).toBeNull();

    const zeroRated = storeService.addVendor({
      name: 'Zero Supplier',
      email: 'zero-supplier@chaser-target.test',
      majorCategory: 'Honest-Rating-Cat',
      rating: 0,
      score: 0,
    });
    expect(zeroRated.rating).toBe(0);
    expect(zeroRated.score).toBe(0);
  });

  test('a vendor without an email is marked onboarding skipped, never sent', () => {
    const noEmail = storeService.addVendor({
      name: 'No Email Supplier',
      phone: '9222222222',
      majorCategory: 'Honest-Rating-Cat',
    });

    expect(noEmail.onboardingEmailStatus).toBe(CHASER_OUTCOME_STATUS.SKIPPED);
  });

  test('RFQ follow-up counts stay at zero until a real send is recorded, however old the RFQ is', () => {
    const vendorA = storeService.addVendor({
      name: 'Aged Supplier A',
      email: 'aged-a@chaser-target.test',
      phone: '9333333331',
      majorCategory: 'Engineering Spares - Mechanical',
    });
    const vendorB = storeService.addVendor({
      name: 'Aged Supplier B',
      email: 'aged-b@chaser-target.test',
      phone: '9333333332',
      majorCategory: 'Engineering Spares - Mechanical',
    });
    const rfq = storeService.createRFQ({
      title: 'Aged RFQ',
      category: 'Engineering Spares - Mechanical',
      assignedVendors: [vendorA, vendorB],
    });
    const stored = storeService.rfqs.find((r) => r.id === rfq.id);
    stored.createdAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();

    const view = storeService.getRFQById(rfq.id);

    expect(view.followUpData.whatsappStats.delivered).toBe(0);
    expect(view.followUpData.smsStats.delivered).toBe(0);
    expect(view.followUpData.emailStats.delivered).toBe(0);
    expect(view.followUpData.callStats).toEqual({ total: 0, connected: 0, avgDuration: null });
    expect(view.followUpData.vendors.length).toBeGreaterThan(0);
    for (const record of view.followUpData.vendors) {
      expect(record.emailSent).toBe(false);
      expect(record.sms).toEqual({ status: 'pending' });
      expect(record.whatsapp).toEqual({ status: 'pending' });
    }
  });

  test('a recorded delivered count is kept by the reconcile pass, not overwritten', () => {
    const vendor = storeService.addVendor({
      name: 'Recorded Supplier',
      email: 'recorded-supplier@chaser-target.test',
      phone: '9444444444',
      majorCategory: 'Engineering Spares - Mechanical',
    });
    const rfq = storeService.createRFQ({
      title: 'Recorded RFQ',
      category: 'Engineering Spares - Mechanical',
      assignedVendors: [vendor],
    });
    const stored = storeService.rfqs.find((r) => r.id === rfq.id);
    stored.followUpData.whatsappStats.delivered = 1;

    expect(storeService.getRFQById(rfq.id).followUpData.whatsappStats.delivered).toBe(1);
  });

  test('a feed entry takes its status from the send result once the send settles', async () => {
    const failed = storeService._sendWithFeedOutcome(
      Promise.resolve({ success: false, error: 'Mailbox unavailable' }),
      'Failed to email RFQ invite (feed outcome test)',
      {},
      { channel: 'email', vendor: { name: 'Feed Outcome Vendor' }, rfqNumber: 'RFQ-FEED-FAILED', buyerAccountId: null }
    );
    await failed;
    await new Promise((resolve) => setImmediate(resolve));

    const failedEntry = storeService.getAIFeed().find((item) => item.rfqNumber === 'RFQ-FEED-FAILED');
    expect(failedEntry).toMatchObject({
      type: 'email',
      status: 'failed',
      title: 'Email invitation not sent to Feed Outcome Vendor',
    });
    expect(failedEntry.channelDetails.error).toBe('Mailbox unavailable');

    await storeService._sendWithFeedOutcome(
      Promise.resolve({ sent: true }),
      'Failed to email RFQ invite (feed outcome test)',
      {},
      { channel: 'email', vendor: { name: 'Feed Outcome Vendor' }, rfqNumber: 'RFQ-FEED-SENT', buyerAccountId: null }
    );
    await new Promise((resolve) => setImmediate(resolve));

    const sentEntry = storeService.getAIFeed().find((item) => item.rfqNumber === 'RFQ-FEED-SENT');
    expect(sentEntry).toMatchObject({ status: 'sent', title: 'Email invitation sent to Feed Outcome Vendor' });
  });

  test('the support chat answers grounded queries and creates no fake ticket', () => {
    const auditBefore = storeService.getAuditLogs().length;

    const reply = storeService.handleSupportChat('I want to speak to a human agent');

    expect(reply).toMatchObject({
      success: true,
      status: SUPPORT_CHAT_STATUS.ANSWERED,
      isEscalated: false,
      ticketId: null,
    });
    expect(reply.reply).toContain('support@procucev.com');
    expect(storeService.getAuditLogs().length).toBe(auditBefore);
  });

  test('the database health row reads CHECKING before a probe, then reports the live probe result', async () => {
    expect(storeService.getAzureHealth()).toEqual([expect.objectContaining({ status: 'CHECKING' })]);
    jest.spyOn(domainPool, 'checkDatabaseHealth').mockResolvedValueOnce({
      isConfigured: true,
      isConnected: true,
      latencyMs: 12,
      providerLabel: 'Cloudflare D1',
      database: 'procucev',
      poolStatus: 'Connected',
      userCount: 3,
      vendorCount: 4,
      rfqCount: 5,
    });

    await storeService.refreshInfrastructureHealth();

    expect(storeService.getAzureHealth()).toEqual([{
      service: 'Cloudflare D1 — procucev',
      status: 'ONLINE',
      latency: '12ms',
      uptime: INFRASTRUCTURE_HEALTH.EMPTY_VALUE,
      details: 'Connected. 3 active account(s), 4 vendor(s), 5 RFQ(s).',
    }]);
  });

  test('an unreachable or unconfigured database is reported as such, with no latency claimed', async () => {
    jest.spyOn(domainPool, 'checkDatabaseHealth').mockResolvedValueOnce({
      isConfigured: true,
      isConnected: false,
      errorMessage: 'connection refused',
    });
    await storeService.refreshInfrastructureHealth();
    expect(storeService.getAzureHealth()).toEqual([expect.objectContaining({
      status: 'UNREACHABLE',
      latency: INFRASTRUCTURE_HEALTH.EMPTY_VALUE,
      details: 'connection refused',
    })]);

    jest.spyOn(domainPool, 'checkDatabaseHealth').mockResolvedValueOnce({
      isConfigured: false,
      isConnected: false,
      provider: 'not_configured',
    });
    await storeService.refreshInfrastructureHealth();
    expect(storeService.getAzureHealth()).toEqual([expect.objectContaining({
      status: 'NOT_CONFIGURED',
      service: 'Cloudflare D1 Database',
      details: INFRASTRUCTURE_HEALTH.MESSAGES.CONNECTION_FAILED,
    })]);
  });

  test('a hydration with no database configured marks the row NOT_CONFIGURED without probing', async () => {
    jest.spyOn(domainPool, 'hasStorage').mockReturnValueOnce(false);
    const probe = jest.spyOn(domainPool, 'checkDatabaseHealth');

    const result = await storeService.hydrateFromDB();

    expect(result).toMatchObject({ hydrated: false, source: 'not_configured' });
    expect(probe).not.toHaveBeenCalled();
    expect(storeService.getAzureHealth()[0]).toMatchObject({ status: 'NOT_CONFIGURED' });
  });

  test('a hydration that cannot read the database marks the row UNREACHABLE and surfaces the error', async () => {
    jest.spyOn(domainPool, 'hasStorage').mockReturnValueOnce(true);
    jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockRejectedValueOnce(new Error('D1 unreachable'));

    const result = await storeService.hydrateFromDB();

    expect(result).toMatchObject({ hydrated: false, source: 'unavailable', error: 'D1 unreachable' });
    expect(storeService.getAzureHealth()[0]).toMatchObject({ status: 'UNREACHABLE', details: 'D1 unreachable' });
  });

  test('a first rating for an unrated vendor records null previous values and bases the score on the buyer audit', () => {
    const vendor = storeService.addVendor({
      name: 'Never Rated Supplier',
      email: 'never-rated@chaser-target.test',
      majorCategory: 'Rating-Revision-Cat',
    });

    const { revisionRecord, updatedVendor } = storeService.reviseVendorRating(vendor.id, {
      qualityScore: 80,
      costScore: 60,
      deliveryScore: 70,
      buyerEmail: 'buyer@chaser-target.test',
    });

    expect(revisionRecord.previousRating).toBeNull();
    expect(revisionRecord.previousScore).toBeNull();
    expect(revisionRecord.newCompositeScore).toBe(70);
    expect(revisionRecord.newRating).toBe(3.5);
    expect(updatedVendor).toMatchObject({ score: 70, rating: 3.5 });
    expect(storeService.getAuditLogs()[0].action).toContain('not rated -> 3.5 (Score: 70)');
  });

  test('extracts and persists city, state, and pincode across uploaded, historical, and empanelled buyer vendors', async () => {
    const manualWithCombinedLoc = storeService.addVendor({
      name: 'Combined Loc Vendor',
      email: 'combined-loc@example.test',
      location: '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037',
      majorCategory: 'Mechanical',
    });
    expect(manualWithCombinedLoc).toMatchObject({
      location: '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037',
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560037',
    });

    const empanelled = await storeService.empanelIngestedVendor({
      name: 'Ingested Loc Vendor',
      email: 'ingested-loc@example.test',
      location: 'Plot 18, Chakan MIDC, Pune, Maharashtra - 410501',
      majorCategory: 'Mechanical',
    });
    expect(empanelled).toMatchObject({
      location: 'Plot 18, Chakan MIDC, Pune, Maharashtra - 410501',
      city: 'Pune',
      state: 'Maharashtra',
      pincode: '410501',
    });

    const bulk = storeService._buildBulkVendor(
      {
        name: 'Bulk Loc Vendor',
        email: 'bulk-loc@example.test',
        city: '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037',
        phone: '9888877777',
      },
      0
    );
    expect(bulk).toMatchObject({
      location: '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037',
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560037',
    });

    await storeService.processHistoricalPurchaseData('3_years', [
      {
        companyName: 'Ingested Loc Vendor',
        email: 'ingested-loc@example.test',
        address: 'Sector 17, Chandigarh - 160017',
        firstSetMajorCategory: 'Mechanical',
      },
      {
        companyName: 'Brand New Historical Vendor',
        email: 'brand-new-hist@example.test',
        address: '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037',
        firstSetMajorCategory: 'Electrical',
      },
    ]);

    const updatedHist = (await storeService.getVendors()).find((v) => v.email === 'ingested-loc@example.test');
    const createdHist = (await storeService.getVendors()).find((v) => v.email === 'brand-new-hist@example.test');
    expect(updatedHist).toMatchObject({ city: 'Chandigarh', state: 'Chandigarh', pincode: '160017' });
    expect(createdHist).toMatchObject({ city: 'Bengaluru', state: 'Karnataka', pincode: '560037' });
  });
});
