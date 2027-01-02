const request = require('supertest');
const app = require('../src/app');
const authService = require('../src/services/authService');
const authSessionQueries = require('../src/db/authSessionQueries');
const identityQueries = require('../src/db/identityQueries');
const domainQueries = require('../src/db/domainQueries');
const mailerService = require('../src/services/mailerService');
const smsService = require('../src/services/smsService');
const storeService = require('../src/services/storeService');
const dbPool = require('../src/db/pool');
const rfqController = require('../src/controllers/rfqController');
const vendorController = require('../src/controllers/vendorController');
const bootstrapController = require('../src/controllers/bootstrapController');
const authController = require('../src/controllers/authController');
const rootResolvers = require('../src/graphql/resolvers');
const {
  AUTH_MESSAGES,
  IDENTITY_MASTER_DATA,
  MASKED_CONFIDENTIAL_VENDOR_PREFIX,
  isProcucevCorporateEmail,
  canAccessUnmaskedVendorContacts,
} = require('../src/config/constants');

function mockRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.setHeader = jest.fn().mockReturnValue(res);
  return res;
}

describe('Domain-Restricted Vendor Contact Visibility (@procucev.com)', () => {
  let originalPool;

  beforeEach(() => {
    originalPool = dbPool.pool;
    storeService.reset();
    jest.restoreAllMocks();
  });

  afterEach(() => {
    dbPool.pool = originalPool;
    jest.restoreAllMocks();
  });

  describe('constants helpers: isProcucevCorporateEmail & canAccessUnmaskedVendorContacts', () => {
    test('validates @procucev.com corporate emails safely', () => {
      expect(isProcucevCorporateEmail('buyer@procucev.com')).toBe(true);
      expect(isProcucevCorporateEmail('  LEAD.BUYER@PROCUCEV.COM  ')).toBe(true);
      expect(isProcucevCorporateEmail('buyer@procucev.com.evil.org')).toBe(false);
      expect(isProcucevCorporateEmail('buyer@gmail.com')).toBe(false);
      expect(isProcucevCorporateEmail('')).toBe(false);
      expect(isProcucevCorporateEmail(null)).toBe(false);
      expect(isProcucevCorporateEmail(12345)).toBe(false);
    });

    test('grants unmasked contact access only to category_manager, admin, or verified @procucev.com buyers', () => {
      expect(canAccessUnmaskedVendorContacts(null)).toBe(false);
      expect(canAccessUnmaskedVendorContacts({ role: 'category_manager', email: 'cm@other.com' })).toBe(true);
      expect(canAccessUnmaskedVendorContacts({ role: 'admin', email: 'admin@other.com' })).toBe(true);
      expect(canAccessUnmaskedVendorContacts({ role: 'buyer', email: 'buyer@procucev.com', emailVerified: true })).toBe(true);
      expect(canAccessUnmaskedVendorContacts({ role: 'buyer', email: 'buyer@procucev.com', verificationStatus: 'EMAIL_VERIFIED' })).toBe(true);
      expect(canAccessUnmaskedVendorContacts({ role: 'buyer', email: 'buyer@procucev.com', verificationStatus: 'VERIFIED' })).toBe(true);
      expect(canAccessUnmaskedVendorContacts({ role: 'buyer', email: 'buyer@procucev.com', verificationStatus: 'ACCEPTED' })).toBe(true);
      expect(canAccessUnmaskedVendorContacts({ role: 'buyer', email: 'buyer@procucev.com', verificationStatus: 'ACTIVE' })).toBe(true);
      expect(canAccessUnmaskedVendorContacts({ role: 'buyer', email: 'buyer@procucev.com', emailVerified: false })).toBe(false);
      expect(canAccessUnmaskedVendorContacts({ role: 'buyer', email: 'buyer@procucev.com', procucevEmailVerified: false })).toBe(false);
      expect(canAccessUnmaskedVendorContacts({ role: 'buyer', email: 'buyer@procucev.com', verificationStatus: 'PENDING_ONBOARDING' })).toBe(false);
      expect(canAccessUnmaskedVendorContacts({ role: 'buyer', email: 'buyer@procucev.com', verificationStatus: 'PENDING_EMAIL_VERIFICATION' })).toBe(false);
      expect(canAccessUnmaskedVendorContacts({ role: 'buyer', email: 'buyer@procucev.com', verificationStatus: 'UNVERIFIED' })).toBe(false);
      expect(canAccessUnmaskedVendorContacts({ role: 'buyer', email: 'buyer@procucev.com', verificationStatus: 'REJECTED' })).toBe(false);
      expect(canAccessUnmaskedVendorContacts({ role: 'buyer', email: 'buyer@gmail.com', emailVerified: true })).toBe(false);
      expect(canAccessUnmaskedVendorContacts({ role: 'vendor', email: 'vendor@procucev.com', emailVerified: true })).toBe(false);
    });
  });

  describe('authService mandatory OTP verification for @procucev.com accounts', () => {
    const PROCUCEV_EMAIL = 'proc.buyer@procucev.com';
    const MOBILE = '9876543210';

    beforeEach(() => {
      dbPool.pool = { query: jest.fn().mockResolvedValue({ rows: [] }) };
      jest.spyOn(storeService, 'addAuditLog').mockImplementation(() => {});
      jest.spyOn(storeService, 'addBuyerAccountDurably').mockResolvedValue({ id: 'ba-proc-1' });
    });

    test('blocks @procucev.com registration when email OTP is missing or invalid', async () => {
      const payload = {
        name: 'Procucev Buyer',
        email: PROCUCEV_EMAIL,
        password: 'Password@123',
        mobile: MOBILE,
        orgName: 'Procucev Desk',
      };

      await expect(authService.registerUser(payload, '::1')).rejects.toThrow(
        AUTH_MESSAGES.PROCUCEV_EMAIL_OTP_REQUIRED
      );

      jest.spyOn(authSessionQueries, 'findOtp').mockResolvedValue(null);
      await expect(authService.registerUser({ ...payload, emailOtp: '123456' }, '::1')).rejects.toThrow(
        AUTH_MESSAGES.INVALID_OTP
      );
    });

    test('allows @procucev.com registration after valid email OTP verification and marks emailVerified', async () => {
      const future = Date.now() + 300000;
      jest.spyOn(authSessionQueries, 'findOtp').mockImplementation(async (key) => {
        if (String(key).includes('_email')) return { code: '654321', expiresAt: future };
        if (String(key).includes('_mobile')) return { code: '112233', expiresAt: future };
        return null;
      });
      jest.spyOn(authSessionQueries, 'deleteOtp').mockResolvedValue(true);
      const insertSpy = jest.spyOn(identityQueries, 'insertBuyerAccount').mockResolvedValue({
        created: true,
        user: {
          id: 'u-proc-new',
          email: PROCUCEV_EMAIL,
          name: 'Procucev Buyer',
          role: 'buyer',
          orgId: 'org-proc',
          orgName: 'Procucev Desk',
        },
      });

      const res = await authService.registerUser(
        {
          name: 'Procucev Buyer',
          email: PROCUCEV_EMAIL,
          password: 'Password@123',
          mobile: MOBILE,
          orgName: 'Procucev Desk',
          emailOtp: '654321',
          mobileOtp: '112233',
        },
        '::1'
      );

      expect(res.success).toBe(true);
      expect(insertSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          email: PROCUCEV_EMAIL,
          verificationStatus: IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED,
        })
      );
      expect(res.user.emailVerified).toBe(true);
      const decoded = authService.verifySessionToken(res.token);
      expect(decoded.valid).toBe(true);
      expect(decoded.user.emailVerified).toBe(true);
    });

    test('blocks password login for unverified @procucev.com account and succeeds once verified via verifyOtp', async () => {
      const unverifiedRow = {
        id: 'u-proc-unverified',
        email: PROCUCEV_EMAIL,
        name: 'Procucev Buyer',
        role: 'buyer',
        orgId: 'org-proc',
        orgName: 'Procucev Desk',
        password: 'Password@123',
        mobile: `+91${MOBILE}`,
        isActive: true,
        isApproved: true,
        isSelfClient: false,
        verificationStatus: IDENTITY_MASTER_DATA.VERIFICATION_PENDING,
      };
      jest.spyOn(identityQueries, 'findUserByEmailAndPhone').mockResolvedValue(unverifiedRow);
      jest.spyOn(identityQueries, 'verifyStoredPassword').mockReturnValue(true);

      await expect(
        authService.authenticateWithPassword(PROCUCEV_EMAIL, 'Password@123', '::1', MOBILE)
      ).rejects.toThrow(AUTH_MESSAGES.PROCUCEV_EMAIL_VERIFICATION_REQUIRED);

      // Now verify via email OTP
      jest.spyOn(authSessionQueries, 'findOtp').mockResolvedValue({
        code: '778899',
        expiresAt: Date.now() + 300000,
      });
      jest.spyOn(authSessionQueries, 'deleteOtp').mockResolvedValue(true);
      const persistVerifySpy = jest
        .spyOn(identityQueries, 'updateUserVerificationStatusByUuid')
        .mockResolvedValue(true);

      const otpRes = await authService.verifyOtp(PROCUCEV_EMAIL, '778899', '::1', MOBILE);
      expect(otpRes.success).toBe(true);
      expect(otpRes.user.emailVerified).toBe(true);
      expect(persistVerifySpy).toHaveBeenCalledWith(
        'u-proc-unverified',
        IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED,
        PROCUCEV_EMAIL
      );
      expect(authService.verifySessionToken(otpRes.token).user.emailVerified).toBe(true);

      // Verified (VERIFIED / ACCEPTED / ACTIVE) & legacy pre-migration (null) accounts also pass password login
      for (const allowedStatus of ['VERIFIED', 'ACCEPTED', 'ACTIVE', null]) {
        jest.spyOn(identityQueries, 'findUserByEmailAndPhone').mockResolvedValueOnce({
          ...unverifiedRow,
          verificationStatus: allowedStatus,
        });
        const allowedRes = await authService.authenticateWithPassword(PROCUCEV_EMAIL, 'Password@123', '::1', MOBILE);
        expect(allowedRes.success).toBe(true);
        expect(allowedRes.user.emailVerified).toBe(true);
      }

      // REJECTED @procucev.com account stays blocked from password login
      jest.spyOn(identityQueries, 'findUserByEmailAndPhone').mockResolvedValueOnce({
        ...unverifiedRow,
        verificationStatus: 'REJECTED',
      });
      await expect(
        authService.authenticateWithPassword(PROCUCEV_EMAIL, 'Password@123', '::1', MOBILE)
      ).rejects.toThrow(AUTH_MESSAGES.PROCUCEV_EMAIL_VERIFICATION_REQUIRED);

      // Already-verified @procucev.com OTP login skips redundant DB verification write
      persistVerifySpy.mockClear();
      jest.spyOn(identityQueries, 'findUserByEmailAndPhone').mockResolvedValueOnce({
        ...unverifiedRow,
        verificationStatus: 'VERIFIED',
      });
      jest.spyOn(authSessionQueries, 'findOtp').mockResolvedValueOnce({
        code: '778899',
        expiresAt: Date.now() + 300000,
      });
      const alreadyVerifiedOtpRes = await authService.verifyOtp(PROCUCEV_EMAIL, '778899', '::1', MOBILE);
      expect(alreadyVerifiedOtpRes.success).toBe(true);
      expect(alreadyVerifiedOtpRes.user.emailVerified).toBe(true);
      expect(alreadyVerifiedOtpRes.user.verificationStatus).toBe('VERIFIED');
      expect(persistVerifySpy).not.toHaveBeenCalled();
    });

    test('requestOtp for @procucev.com sign-in falls back to SMS when already verified or legacy, and blocks SMS-only for unverified accounts', async () => {
      jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      jest.spyOn(authSessionQueries, 'saveOtp').mockResolvedValue(true);

      // 1. Explicitly unverified @procucev.com account still requires email OTP delivery
      jest.spyOn(identityQueries, 'findUserByEmailAndPhone').mockResolvedValueOnce({
        id: 'u-proc-unv-1',
        email: PROCUCEV_EMAIL,
        role: 'buyer',
        mobile: `+91${MOBILE}`,
        isActive: true,
        isApproved: true,
        verificationStatus: IDENTITY_MASTER_DATA.VERIFICATION_PENDING,
      });
      jest.spyOn(mailerService, 'sendOtpEmail').mockResolvedValueOnce({ success: false, status: 'failed' });
      jest.spyOn(smsService, 'sendOtpSms').mockResolvedValueOnce({ success: true, status: 'sent' });

      await expect(authService.requestOtp(PROCUCEV_EMAIL, MOBILE, 'buyer', '::1', false)).rejects.toThrow(
        AUTH_MESSAGES.PROCUCEV_SIGNIN_EMAIL_OTP_DELIVERY_FAILED
      );

      // 2. Verified ('EMAIL_VERIFIED', 'VERIFIED') or legacy (null) @procucev.com account falls back to SMS OTP when email fails
      for (const status of [IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED, 'VERIFIED', null]) {
        jest.spyOn(identityQueries, 'findUserByEmailAndPhone').mockResolvedValueOnce({
          id: 'u-proc-1',
          email: PROCUCEV_EMAIL,
          role: 'buyer',
          mobile: `+91${MOBILE}`,
          isActive: true,
          isApproved: true,
          verificationStatus: status,
        });
        jest.spyOn(mailerService, 'sendOtpEmail').mockResolvedValueOnce({ success: false, status: 'failed' });
        jest.spyOn(smsService, 'sendOtpSms').mockResolvedValueOnce({ success: true, status: 'sent' });

        const otpRes = await authService.requestOtp(PROCUCEV_EMAIL, MOBILE, 'buyer', '::1', false);
        expect(otpRes.success).toBe(true);
        expect(otpRes.delivery).toEqual({ email: 'failed', sms: 'sent' });
        expect(otpRes.message).toContain(`+91 ${MOBILE}`);
      }

      // 3. When BOTH email and SMS fail for verified @procucev.com sign-in, OTP_DELIVERY_FAILED is thrown
      jest.spyOn(identityQueries, 'findUserByEmailAndPhone').mockResolvedValueOnce({
        id: 'u-proc-1',
        email: PROCUCEV_EMAIL,
        role: 'buyer',
        mobile: `+91${MOBILE}`,
        isActive: true,
        isApproved: true,
        verificationStatus: 'VERIFIED',
      });
      jest.spyOn(mailerService, 'sendOtpEmail').mockResolvedValueOnce({ success: false, status: 'failed' });
      jest.spyOn(smsService, 'sendOtpSms').mockResolvedValueOnce({ success: false, status: 'failed' });

      await expect(authService.requestOtp(PROCUCEV_EMAIL, MOBILE, 'buyer', '::1', false)).rejects.toThrow(
        AUTH_MESSAGES.OTP_DELIVERY_FAILED
      );
    });
  });

  describe('rfqController visibility & redaction across Mode 0-3', () => {
    let procucevVendor;
    let clientVendor;

    beforeEach(() => {
      procucevVendor = storeService.addVendor({
        id: 'v-proc-1',
        name: 'Apex Network Pumps Ltd',
        email: 'sales@apexnetwork.in',
        phone: '+91 98111 22233',
        contactPerson: 'A. Sharma',
        source: 'procucev_network',
        majorCategory: 'Mechanical',
        minorCategories: ['Pumps'],
        status: 'VERIFIED SUPPLIER',
      });
      clientVendor = storeService.addVendor({
        id: 'v-client-1',
        name: 'My Preferred Pipe Co',
        email: 'orders@preferredpipe.com',
        phone: '+91 98222 33344',
        contactPerson: 'R. Patel',
        source: 'buyer_uploaded',
        buyerId: 'buyer-acc-1',
        buyerAccountId: 'buyer-acc-1',
        majorCategory: 'Mechanical',
        minorCategories: ['Pumps'],
      });
    });

    function buildTestRfq(mode) {
      return {
        id: `rfq-${mode}`,
        rfqNumber: `RFQ-${mode.toUpperCase()}`,
        title: `Test ${mode} Requisition`,
        sourcingMode: mode,
        buyerAccountId: 'buyer-acc-1',
        createdAt: new Date().toISOString(),
        assignedVendors: [
          { id: procucevVendor.id, name: procucevVendor.name, vendorCategory: 'Procucev Network' },
          {
            id: clientVendor.id,
            name: clientVendor.name,
            email: clientVendor.email,
            phone: clientVendor.phone,
            vendorCategory: 'Client List',
            isBuyerUploaded: true,
          },
        ],
        followUpData: {
          rfqNumber: `RFQ-${mode.toUpperCase()}`,
          totalInvited: 2,
          respondedCount: 0,
          autoChasingEnabled: true,
          vendors: [
            {
              vendorId: procucevVendor.id,
              vendorName: procucevVendor.name,
              email: { status: 'sent', lastAttempt: '2026-12-01T10:00:00Z', address: procucevVendor.email },
              phone: procucevVendor.phone,
              vendorCategory: 'Procucev Network',
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'sent', lastAttempt: '2026-12-01T10:00:00Z' },
              sms: { status: 'sent', lastAttempt: '2026-12-01T10:00:00Z' },
              overallStatus: 'Pending',
              bidStatus: 'Pending',
              lastInteraction: '2026-12-01T10:00:00Z',
            },
            {
              vendorId: clientVendor.id,
              vendorName: clientVendor.name,
              email: clientVendor.email,
              phone: clientVendor.phone,
              vendorCategory: 'Client List',
              isBuyerUploaded: true,
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'sent', lastAttempt: '2026-12-01T10:00:00Z' },
              sms: { status: 'sent', lastAttempt: '2026-12-01T10:00:00Z' },
              overallStatus: 'Pending',
              bidStatus: 'Pending',
              lastInteraction: '2026-12-01T10:00:00Z',
            },
          ],
        },
        quotes: [],
      };
    }

    test.each(['mode_0', 'mode_1', 'mode_2', 'mode_3'])(
      'verified @procucev.com buyer receives enriched companyName, email, and phone in %s',
      (mode) => {
        const rfq = buildTestRfq(mode);
        const verifiedProcucevBuyer = {
          role: 'buyer',
          email: 'staff.buyer@procucev.com',
          emailVerified: true,
        };

        const out = rfqController.applyQuotesVisibility(rfq, 'buyer', verifiedProcucevBuyer);
        expect(out.assignedVendors.length).toBe(2);
        const procAssigned = out.assignedVendors.find((v) => v.id === procucevVendor.id);
        expect(procAssigned).toMatchObject({
          name: 'Apex Network Pumps Ltd',
          companyName: 'Apex Network Pumps Ltd',
          email: 'sales@apexnetwork.in',
          phone: '+91 98111 22233',
        });

        const procFollowUp = out.followUpData.vendors.find((v) => v.vendorId === procucevVendor.id);
        expect(procFollowUp).toMatchObject({
          vendorName: 'Apex Network Pumps Ltd',
          companyName: 'Apex Network Pumps Ltd',
          vendorEmail: 'sales@apexnetwork.in',
          phone: '+91 98111 22233',
          vendorPhone: '+91 98111 22233',
        });
        expect(procFollowUp.email24h).toMatchObject({ status: 'sent' });
      }
    );

    test.each(['mode_0', 'mode_1', 'mode_2', 'mode_3'])(
      'external-domain buyer receives stripped emails/phones and masked Procucev company names in %s',
      (mode) => {
        const rfq = buildTestRfq(mode);
        const externalBuyer = { role: 'buyer', email: 'procurement@externalcorp.com', emailVerified: true };

        const out = rfqController.applyQuotesVisibility(rfq, 'buyer', externalBuyer);
        const procFollowUp = out.followUpData.vendors.find((v) => v.vendorCategory === 'Procucev Network');
        expect(procFollowUp.vendorId).not.toBe(procucevVendor.id);
        expect(procFollowUp.vendorName).toBe(`${MASKED_CONFIDENTIAL_VENDOR_PREFIX}1`);
        expect(procFollowUp.companyName).toBe(`${MASKED_CONFIDENTIAL_VENDOR_PREFIX}1`);
        expect(procFollowUp.vendorCategory).toBe('Procucev Network');
        expect(procFollowUp.isProcucevNetwork).toBe(true);
        expect(procFollowUp.email).toBeNull();
        expect(procFollowUp.vendorEmail).toBeNull();
        expect(procFollowUp.phone).toBeNull();
        expect(procFollowUp.vendorPhone).toBeNull();
        expect(procFollowUp.email24h.address).toBeUndefined();

        const clientFollowUp = out.followUpData.vendors.find((v) => v.vendorId === clientVendor.id);
        expect(clientFollowUp.vendorName).toBe('My Preferred Pipe Co');
        expect(clientFollowUp.email).toBeNull();
        expect(clientFollowUp.phone).toBeNull();

        if (mode === 'mode_0') {
          expect(out.assignedVendors).toEqual([]);
        } else if (mode === 'mode_2') {
          expect(out.assignedVendors.find((v) => v.id === procucevVendor.id)).toBeUndefined();
          expect(out.assignedVendors.some((v) => v.id === clientVendor.id)).toBe(true);
        } else {
          const procAssigned = out.assignedVendors.find((v) => v.id === procucevVendor.id);
          expect(procAssigned.name).toBe(`${MASKED_CONFIDENTIAL_VENDOR_PREFIX}1`);
          expect(procAssigned.email).toBeNull();
          expect(procAssigned.phone).toBeNull();
        }
      }
    );

    test('unverified @procucev.com buyer is blocked from unmasked vendor contacts', () => {
      const rfq = buildTestRfq('mode_3');
      const unverifiedBuyer = {
        role: 'buyer',
        email: 'unverified@procucev.com',
        verificationStatus: 'PENDING_EMAIL_VERIFICATION',
      };
      const out = rfqController.applyQuotesVisibility(rfq, 'buyer', unverifiedBuyer);
      const procFollowUp = out.followUpData.vendors.find((v) => v.vendorCategory === 'Procucev Network');
      expect(procFollowUp.vendorName).toBe(`${MASKED_CONFIDENTIAL_VENDOR_PREFIX}1`);
      expect(procFollowUp.email).toBeNull();
      expect(procFollowUp.phone).toBeNull();
    });

    test('external buyer with active Mode 3 subscription reveals Procucev contacts ONLY in Mode 3', async () => {
      const externalBuyer = { role: 'buyer', email: 'procurement@externalcorp.com', emailVerified: true };
      const mode3Account = { subscriptionPlan: 'version_3', subscriptionStatus: 'active' };
      const unlimitedAccount = { unlimitedRfqAccess: true };

      const mode3Out = rfqController.applyQuotesVisibility(
        buildTestRfq('mode_3'),
        'buyer',
        externalBuyer,
        null,
        mode3Account
      );
      const mode3FollowUp = mode3Out.followUpData.vendors.find((v) => v.vendorId === procucevVendor.id);
      expect(mode3FollowUp).toMatchObject({
        vendorName: 'Apex Network Pumps Ltd',
        companyName: 'Apex Network Pumps Ltd',
        vendorEmail: 'sales@apexnetwork.in',
        phone: '+91 98111 22233',
        vendorPhone: '+91 98111 22233',
      });

      const unlimitedOut = rfqController.applyQuotesVisibility(
        buildTestRfq('v3'),
        'buyer',
        externalBuyer,
        null,
        unlimitedAccount
      );
      expect(unlimitedOut.followUpData.vendors.find((v) => v.vendorId === procucevVendor.id).vendorEmail).toBe(
        'sales@apexnetwork.in'
      );

      // Modes 0, 1, and 2 remain strictly masked even with active Mode 3 subscription
      for (const nonMode3 of ['mode_0', 'mode_1', 'mode_2']) {
        const out = rfqController.applyQuotesVisibility(
          buildTestRfq(nonMode3),
          'buyer',
          externalBuyer,
          null,
          mode3Account
        );
        const procFollowUp = out.followUpData.vendors.find((v) => v.vendorCategory === 'Procucev Network');
        expect(procFollowUp.vendorName).toBe(`${MASKED_CONFIDENTIAL_VENDOR_PREFIX}1`);
        expect(procFollowUp.vendorCategory).toBe('Procucev Network');
        expect(procFollowUp.isProcucevNetwork).toBe(true);
        expect(procFollowUp.vendorEmail).toBeNull();
        expect(procFollowUp.vendorPhone).toBeNull();
      }

      // Free trial, lower tiers, and expired Mode 3 remain masked in Mode 3
      for (const sub of [
        null,
        { subscriptionPlan: 'free_trial' },
        { subscriptionPlan: 'version_1', subscriptionStatus: 'active' },
        { subscriptionPlan: 'version_2', subscriptionStatus: 'active' },
        { subscriptionPlan: 'version_3', subscriptionStatus: 'expired' },
      ]) {
        const out = rfqController.applyQuotesVisibility(buildTestRfq('mode_3'), 'buyer', externalBuyer, null, sub);
        const procFollowUp = out.followUpData.vendors.find((v) => v.vendorCategory === 'Procucev Network');
        expect(procFollowUp.vendorName).toBe(`${MASKED_CONFIDENTIAL_VENDOR_PREFIX}1`);
        expect(procFollowUp.vendorEmail).toBeNull();
        expect(procFollowUp.vendorPhone).toBeNull();
      }

      // Unverified @procucev.com buyer stays masked even with Mode 3 subscription
      const unverifiedOut = rfqController.applyQuotesVisibility(
        buildTestRfq('mode_3'),
        'buyer',
        { role: 'buyer', email: 'unverified@procucev.com', emailVerified: false },
        null,
        mode3Account
      );
      expect(unverifiedOut.followUpData.vendors.find((v) => v.vendorCategory === 'Procucev Network').vendorEmail).toBeNull();

      // applyRfqVisibilityWithMasterContacts resolves buyerAccount for Mode 3 external buyer
      const lookupSpy = jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValueOnce(mode3Account);
      const hydrated = await rfqController.applyRfqVisibilityWithMasterContacts(
        [buildTestRfq('mode_3'), buildTestRfq('mode_1')],
        'buyer',
        externalBuyer
      );
      expect(lookupSpy).toHaveBeenCalledTimes(1);
      expect(hydrated[0].followUpData.vendors.find((v) => v.vendorId === procucevVendor.id).vendorEmail).toBe(
        'sales@apexnetwork.in'
      );
      expect(hydrated[1].followUpData.vendors.find((v) => v.vendorCategory === 'Procucev Network').vendorEmail).toBeNull();

      // Lookup failure falls back cleanly to masked
      lookupSpy.mockRejectedValueOnce(new Error('db timeout'));
      const fallback = await rfqController.applyRfqVisibilityWithMasterContacts(
        buildTestRfq('mode_3'),
        'buyer',
        externalBuyer
      );
      expect(fallback.followUpData.vendors.find((v) => v.vendorCategory === 'Procucev Network').vendorEmail).toBeNull();
      lookupSpy.mockRestore();
    });
  });

  describe('vendorController, bootstrapController, and GraphQL masking/unmasking', () => {
    const publicRow = {
      id: 'v-net-99',
      name: 'Bharat Turbines Pvt Ltd',
      email: 'bids@bharatturbines.in',
      phone: '+91 99887 76655',
      contactPerson: 'V. Nair',
      source: 'procucev_network',
      majorCategory: 'Mechanical',
      minorCategories: ['Turbines'],
      status: 'VERIFIED SUPPLIER',
    };

    test('getPublicVendors bypasses masking only for authorized @procucev.com / CM / Admin callers', async () => {
      jest.spyOn(domainQueries, 'getPublicVendorsPageFromDB').mockResolvedValue({ rows: [publicRow], total: 1 });

      const resAuth = mockRes();
      await vendorController.getPublicVendors(
        { query: { page: '1', pageSize: '10' }, user: { role: 'buyer', email: 'buyer@procucev.com', emailVerified: true } },
        resAuth,
        jest.fn()
      );
      expect(resAuth.json.mock.calls[0][0].data[0]).toMatchObject({
        name: 'Bharat Turbines Pvt Ltd',
        email: 'bids@bharatturbines.in',
        phone: '+91 99887 76655',
      });

      const resExt = mockRes();
      await vendorController.getPublicVendors(
        { query: { page: '1', pageSize: '10' }, user: { role: 'buyer', email: 'buyer@gmail.com', emailVerified: true } },
        resExt,
        jest.fn()
      );
      expect(resExt.json.mock.calls[0][0].data[0]).toMatchObject({
        email: 'bXXXX@bharatturbines.in',
        phone: '+91 9XXXXXXX55',
      });
    });

    test('GET /api/vendors masks Procucev contacts for external buyers and exposes them to verified @procucev.com buyers', async () => {
      const added = storeService.addVendor(publicRow);

      const procToken = authService.generateSessionToken({
        id: 'u-proc-buyer',
        email: 'proc.buyer@procucev.com',
        name: 'Proc Buyer',
        role: 'buyer',
        emailVerified: true,
        verificationStatus: IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED,
      });
      const extToken = authService.generateSessionToken({
        id: 'u-ext-buyer',
        email: 'ext.buyer@gmail.com',
        name: 'Ext Buyer',
        role: 'buyer',
      });

      const procRes = await request(app)
        .get('/api/vendors?publicOnly=true')
        .set('Authorization', `Bearer ${procToken}`);
      expect(procRes.statusCode).toBe(200);
      const procFound = procRes.body.data.find((v) => v.id === added.id);
      expect(procFound.email).toBe('bids@bharatturbines.in');
      expect(procFound.phone).toBe('+91 99887 76655');

      const extRes = await request(app)
        .get('/api/vendors?publicOnly=true')
        .set('Authorization', `Bearer ${extToken}`);
      expect(extRes.statusCode).toBe(200);
      const extFound = extRes.body.data.find((v) => v.id === added.id);
      expect(extFound.email).toBe('bXXXX@bharatturbines.in');
      expect(extFound.phone).toBe('+91 9XXXXXXX55');
    });

    test('bootstrapController unmasks public vendors for verified @procucev.com buyer and masks for external buyer', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue({ id: 'ba-1', corporateEmail: 'b@procucev.com' });
      jest.spyOn(storeService, 'hydrateFromDB').mockResolvedValue(true);
      jest.spyOn(storeService, 'getBootstrapData').mockReturnValue({ rfqs: [], vendors: [publicRow] });

      const resProc = mockRes();
      await bootstrapController.getBootstrap(
        { user: { role: 'buyer', email: 'b@procucev.com', sub: 'u-1', emailVerified: true } },
        resProc,
        jest.fn()
      );
      expect(resProc.json.mock.calls[0][0].data.vendors[0].email).toBe('bids@bharatturbines.in');

      const resExt = mockRes();
      await bootstrapController.getBootstrap(
        { user: { role: 'buyer', email: 'b@gmail.com', sub: 'u-2', emailVerified: true } },
        resExt,
        jest.fn()
      );
      expect(resExt.json.mock.calls[0][0].data.vendors[0].email).toBe('bXXXX@bharatturbines.in');
    });

    test('GraphQL vendors resolver respects @procucev.com buyer verification', async () => {
      const added = storeService.addVendor(publicRow);
      jest.spyOn(authService, 'assertSessionActive').mockResolvedValue({
        valid: true,
        user: { role: 'buyer', email: 'b@procucev.com', sub: 'u-1', emailVerified: true },
      });
      const procVendors = await rootResolvers.vendors({}, { req: { headers: { authorization: 'Bearer tok' } } });
      expect(procVendors.find((v) => v.id === added.id).email).toBe('bids@bharatturbines.in');

      jest.spyOn(authService, 'assertSessionActive').mockResolvedValue({
        valid: true,
        user: { role: 'buyer', email: 'b@gmail.com', sub: 'u-2' },
      });
      const extVendors = await rootResolvers.vendors({}, { req: { headers: { authorization: 'Bearer tok' } } });
      expect(extVendors.find((v) => v.id === added.id).email).toBe('bXXXX@bharatturbines.in');
    });
  });

  describe('Branch coverage: authController, authService, and rfqController contact visibility paths', () => {
    test('authController.login surfaces EMAIL_OTP_VERIFICATION_REQUIRED and refreshes getSession from DB', async () => {
      const verifyErr = Object.assign(new Error('Verify email OTP'), {
        code: 'EMAIL_OTP_VERIFICATION_REQUIRED',
        requiresVerification: true,
        statusCode: 403,
      });
      jest.spyOn(authService, 'authenticateWithPassword').mockRejectedValue(verifyErr);
      const loginRes = mockRes();
      await authController.login(
        { body: { email: 'unverified@procucev.com', password: 'Password@123' }, ip: '127.0.0.1' },
        loginRes,
        jest.fn()
      );
      expect(loginRes.status).toHaveBeenCalledWith(403);
      expect(loginRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          code: 'EMAIL_OTP_VERIFICATION_REQUIRED',
          requiresVerification: true,
        })
      );

      // requiresVerification without code falls back to default code & message
      jest.spyOn(authService, 'authenticateWithPassword').mockRejectedValue({ requiresVerification: true });
      const fallbackRes = mockRes();
      await authController.login(
        { body: { email: 'unverified@procucev.com', password: 'Password@123' } },
        fallbackRes,
        jest.fn()
      );
      expect(fallbackRes.status).toHaveBeenCalledWith(403);

      // Storage unavailable (503) across verifyOtp, register, completeBuyerOnboarding, requestOtp, requestVendorDirectoryOtp
      const storageErr = Object.assign(new Error('DB offline'), { code: 'PERSISTENCE_UNAVAILABLE' });
      jest.spyOn(authService, 'verifyOtp').mockRejectedValue(storageErr);
      const otpRes = mockRes();
      await authController.verifyOtp(
        { body: { email: 'a@procucev.com', code: '123456', mobile: '9876543210' } },
        otpRes,
        jest.fn()
      );
      expect(otpRes.status).toHaveBeenCalledWith(503);

      jest.spyOn(authService, 'registerUser').mockRejectedValue(storageErr);
      const regRes = mockRes();
      await authController.register(
        {
          body: {
            name: 'Buyer',
            email: 'a@procucev.com',
            password: 'Password@123',
            mobile: '9876543210',
            orgName: 'Org',
          },
        },
        regRes,
        jest.fn()
      );
      expect(regRes.status).toHaveBeenCalledWith(503);

      jest.spyOn(authService, 'completeBuyerOnboarding').mockRejectedValue(storageErr);
      const obRes = mockRes();
      await authController.completeBuyerOnboarding(
        {
          user: { email: 'a@procucev.com' },
          body: {
            emailOtp: '123456',
            mobile: '9876543210',
            mobileOtp: '654321',
            currentPassword: 'TempPassword@1',
            newPassword: 'NewPassword@123',
            companyName: 'Org One',
          },
        },
        obRes,
        jest.fn()
      );
      expect(obRes.status).toHaveBeenCalledWith(503);

      jest.spyOn(authService, 'requestVendorDirectoryOtp').mockRejectedValue(storageErr);
      const vdOtpRes = mockRes();
      await authController.requestVendorDirectoryOtp(
        { body: { email: 'cm@procucev.com' } },
        vdOtpRes,
        jest.fn()
      );
      expect(vdOtpRes.status).toHaveBeenCalledWith(503);

      jest.spyOn(authService, 'requestOtp').mockRejectedValue({ code: 'ACCOUNT_VERIFICATION_REQUIRED', requiresVerification: true });
      const reqOtpRes = mockRes();
      await authController.requestOtp(
        { body: { email: 'a@procucev.com', mobile: '9876543210' } },
        reqOtpRes,
        jest.fn()
      );
      expect(reqOtpRes.status).toHaveBeenCalledWith(403);

      // getSession live DB refresh: with verificationStatus, without emailVerified, and on error
      dbPool.pool = { query: jest.fn() };
      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(authService, 'assertSessionActive').mockResolvedValue({
        valid: true,
        user: { id: 'u-proc-1', sub: 'u-proc-1', email: 'proc@procucev.com', name: 'Old', role: 'buyer', orgId: 'o1', orgName: 'Org', mobile: '9876543210' },
      });

      jest.spyOn(identityQueries, 'findUserByUuid').mockResolvedValueOnce({
        id: 'u-proc-1',
        email: 'proc@procucev.com',
        name: 'Fresh',
        role: 'buyer',
        orgId: 'o1',
        orgName: 'Org',
        mobile: '9876543210',
        resetPasswordRequired: false,
        vendorMasterUploaded: true,
        verificationStatus: IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED,
      });
      const sessRes1 = mockRes();
      await authController.getSession({ headers: { authorization: 'Bearer tok-1' } }, sessRes1, jest.fn());
      expect(sessRes1.json.mock.calls[0][0].user.emailVerified).toBe(true);
      expect(sessRes1.json.mock.calls[0][0].user.vendorMasterUploaded).toBe(true);

      // Sparse freshUser hitting fallback properties and false verification branch
      jest.spyOn(identityQueries, 'findUserByUuid').mockResolvedValueOnce({
        resetPasswordRequired: false,
        vendorMasterUploaded: false,
      });
      jest.spyOn(authService, 'assertSessionActive').mockResolvedValue({
        valid: true,
        user: { sub: 'u-proc-2', email: 'proc@procucev.com', name: 'Old', role: 'buyer', emailVerified: false },
      });
      const sessRes2 = mockRes();
      await authController.getSession({ headers: { authorization: 'Bearer tok-2' } }, sessRes2, jest.fn());
      expect(sessRes2.json.mock.calls[0][0].user.emailVerified).toBe(false);

      // DB refresh error is caught cleanly without failing session check
      jest.spyOn(identityQueries, 'findUserByUuid').mockRejectedValueOnce(new Error('lookup timeout'));
      const sessRes3 = mockRes();
      await authController.getSession({ headers: { authorization: 'Bearer tok-3' } }, sessRes3, jest.fn());
      expect(sessRes3.json.mock.calls[0][0].success).toBe(true);

      // DB VERIFIED/ACCEPTED/ACTIVE status promotes emailVerified=true, while REJECTED revokes stale emailVerified=true
      jest.spyOn(authService, 'assertSessionActive').mockResolvedValue({
        valid: true,
        user: { sub: 'u-proc-3', email: 'proc@procucev.com', name: 'Old', role: 'buyer', emailVerified: true },
      });
      jest.spyOn(identityQueries, 'findUserByUuid').mockResolvedValueOnce({
        id: 'u-proc-3',
        email: 'proc@procucev.com',
        role: 'buyer',
        verificationStatus: 'VERIFIED',
      });
      const sessRes4 = mockRes();
      await authController.getSession({ headers: { authorization: 'Bearer tok-4' } }, sessRes4, jest.fn());
      expect(sessRes4.json.mock.calls[0][0].user.emailVerified).toBe(true);

      jest.spyOn(identityQueries, 'findUserByUuid').mockResolvedValueOnce({
        id: 'u-proc-3',
        email: 'proc@procucev.com',
        role: 'buyer',
        verificationStatus: 'REJECTED',
      });
      const sessRes5 = mockRes();
      await authController.getSession({ headers: { authorization: 'Bearer tok-5' } }, sessRes5, jest.fn());
      expect(sessRes5.json.mock.calls[0][0].user.emailVerified).toBe(false);

      // External-domain user with verificationStatus/emailVerified in DB & sparse @procucev.com without emailVerified
      jest.spyOn(authService, 'assertSessionActive').mockResolvedValueOnce({
        valid: true,
        user: { sub: 'u-ext-5', email: 'ext@gmail.com', name: 'Ext', role: 'buyer' },
      });
      jest.spyOn(identityQueries, 'findUserByUuid').mockResolvedValueOnce({
        id: 'u-ext-5',
        email: 'ext@gmail.com',
        role: 'buyer',
        verificationStatus: 'EMAIL_VERIFIED',
      });
      const sessRes6 = mockRes();
      await authController.getSession({ headers: { authorization: 'Bearer tok-6' } }, sessRes6, jest.fn());
      expect(sessRes6.json.mock.calls[0][0].user.emailVerified).toBe(true);

      jest.spyOn(authService, 'assertSessionActive').mockResolvedValueOnce({
        valid: true,
        user: { sub: 'u-proc-sparse', email: 'sparse@procucev.com', role: 'buyer' },
      });
      jest.spyOn(identityQueries, 'findUserByUuid').mockResolvedValueOnce({
        id: 'u-proc-sparse',
        email: 'sparse@procucev.com',
        role: 'buyer',
      });
      const sessRes7 = mockRes();
      await authController.getSession({ headers: { authorization: 'Bearer tok-7' } }, sessRes7, jest.fn());
      expect(sessRes7.json.mock.calls[0][0].user.emailVerified).toBeUndefined();
    });

    test('authService.generateSessionToken, isProcucevEmailVerified & hasExplicitUnverifiedStatus cover @procucev.com variants', async () => {
      expect(authService.isProcucevEmailVerified(null)).toBe(false);
      expect(authService.isProcucevEmailVerified({ email: 'u@procucev.com', emailVerified: false })).toBe(false);
      expect(authService.isProcucevEmailVerified({ email: 'u@procucev.com', procucevEmailVerified: false })).toBe(false);
      expect(authService.isProcucevEmailVerified({ email: 'u@procucev.com', emailVerified: true })).toBe(true);
      expect(authService.isProcucevEmailVerified({ email: 'u@procucev.com', verificationStatus: 'EMAIL_VERIFIED' })).toBe(true);
      expect(authService.isProcucevEmailVerified({ email: 'u@procucev.com', verificationStatus: 'VERIFIED' })).toBe(true);
      expect(authService.isProcucevEmailVerified({ email: 'u@procucev.com', verificationStatus: 'ACCEPTED' })).toBe(true);
      expect(authService.isProcucevEmailVerified({ email: 'u@procucev.com', verificationStatus: 'ACTIVE' })).toBe(true);
      expect(authService.isProcucevEmailVerified({ email: 'u@procucev.com', verificationStatus: 'REJECTED', emailVerified: true })).toBe(false);
      expect(authService.isProcucevEmailVerified({ email: 'u@procucev.com', verificationStatus: 'pending_email_verification' })).toBe(false);

      expect(authService.hasExplicitUnverifiedStatus(null)).toBe(true);
      expect(authService.hasExplicitUnverifiedStatus({ email: 'u@procucev.com', emailVerified: false })).toBe(true);
      expect(authService.hasExplicitUnverifiedStatus({ email: 'u@procucev.com', procucevEmailVerified: false })).toBe(true);
      expect(authService.hasExplicitUnverifiedStatus({ email: 'u@procucev.com', verificationStatus: 'REJECTED' })).toBe(true);
      expect(authService.hasExplicitUnverifiedStatus({ email: 'u@procucev.com', verificationStatus: null })).toBe(false);
      expect(authService.hasExplicitUnverifiedStatus({ email: 'u@procucev.com', verificationStatus: 'VERIFIED' })).toBe(false);

      expect(authService.toPublicUser({
        id: 'u-pub-1',
        email: 'unv@procucev.com',
        name: 'Unv',
        role: 'buyer',
        verificationStatus: 'PENDING_EMAIL_VERIFICATION',
      })).toEqual(expect.objectContaining({
        emailVerified: false,
        verificationStatus: 'PENDING_EMAIL_VERIFICATION',
      }));
      expect(authService.toPublicUser({
        id: 'u-pub-2',
        email: 'legacy@procucev.com',
        name: 'Legacy',
        role: 'buyer',
      }).emailVerified).toBeUndefined();

      const unverifiedToken = authService.generateSessionToken({
        id: 'u-pv-1',
        email: 'unv@procucev.com',
        name: 'Unverified Proc',
        role: 'buyer',
        emailVerified: false,
        verificationStatus: 'pending_email_verification',
      });
      const unverifiedClaims = JSON.parse(Buffer.from(unverifiedToken.split('.')[1], 'base64url').toString('utf8'));
      expect(unverifiedClaims.emailVerified).toBe(false);
      expect(unverifiedClaims.verificationStatus).toBe('pending_email_verification');

      const minimalUnverifiedToken = authService.generateSessionToken({
        id: 'u-pv-2',
        email: 'unv2@procucev.com',
        name: 'Unverified Proc 2',
        role: 'buyer',
        emailVerified: false,
      });
      const minClaims = JSON.parse(Buffer.from(minimalUnverifiedToken.split('.')[1], 'base64url').toString('utf8'));
      expect(minClaims.emailVerified).toBe(false);

      const unknownStatusToken = authService.generateSessionToken({
        id: 'u-pv-3',
        email: 'maybe@procucev.com',
        name: 'Maybe Proc',
        role: 'buyer',
      });
      const unknownClaims = JSON.parse(Buffer.from(unknownStatusToken.split('.')[1], 'base64url').toString('utf8'));
      expect(unknownClaims.emailVerified).toBeUndefined();

      const verifiedStatusToken = authService.generateSessionToken({
        id: 'u-pv-3b',
        email: 'ver@procucev.com',
        name: 'Verified Status Proc',
        role: 'buyer',
        verificationStatus: IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED,
        resetPasswordRequired: true,
        mobile: '+919999999999',
      });
      const verifiedClaims = JSON.parse(Buffer.from(verifiedStatusToken.split('.')[1], 'base64url').toString('utf8'));
      expect(verifiedClaims.emailVerified).toBe(true);
      expect(verifiedClaims.onboardingRequired).toBe(true);

      // Exercise sanitizeUser via authenticateWithPassword for external buyer with emailVerified: true
      dbPool.pool = { query: jest.fn() };
      jest.spyOn(identityQueries, 'findUserByEmailAndPhone').mockResolvedValue({
        id: 'u-ext-4',
        email: 'ok@gmail.com',
        name: 'Verified Ext',
        role: 'buyer',
        orgId: 'org-ext-4',
        orgName: 'Ext Org',
        mobile: '+919876543210',
        password: 'Password@123',
        isActive: true,
        isApproved: true,
        isSelfClient: false,
        emailVerified: true,
      });
      jest.spyOn(identityQueries, 'verifyStoredPassword').mockReturnValue(true);
      const resExtLogin = await authService.authenticateWithPassword('ok@gmail.com', 'Password@123', '::1', '9876543210');
      expect(resExtLogin.user.emailVerified).toBe(true);
      expect(resExtLogin.user.verificationStatus).toBeUndefined();
    });

    test('rfqController.applyQuotesVisibility exercises all enrichment & redaction edge branches', () => {
      const masterA = storeService.addVendor({
        name: 'Master String Vendor',
        email: 'str@master.in',
        mobileNumber: '9000011111',
        contactPerson: 'S. Rao',
        source: 'platform_roster',
      });
      const masterBuyer = storeService.addVendor({
        name: 'Buyer Roster Vendor',
        email: 'own@client.in',
        mobile: '9000022222',
        source: 'buyer_uploaded',
        buyerAccountId: 'ba-own-1',
      });

      const richRfq = {
        id: 'rfq-edge-1',
        rfqNumber: 'RFQ-EDGE-1',
        sourcingMode: 'mode_3',
        assignedVendors: [
          masterA.name,
          'unmatched-vendor-str',
          null,
          { id: 'v-obj-1', name: 'Procucev Obj', vendorCategory: 'Procucev Network' },
          { id: 'v-obj-2', vendorName: 'Client Obj', vendorCategory: 'Client List', email: 'client@co.in', phone: '9111122222' },
          { id: 'v-obj-3', companyName: 'Flagged Buyer', isBuyerUploaded: true },
          { id: 'v-obj-4', name: 'Master Buyer Ref', vendorId: masterBuyer.id },
          { id: 'v-obj-5', name: 'Flagged Net', isBuyerUploaded: false },
        ],
        followUpData: {
          vendors: [
            null,
            {
              vendorId: masterA.id,
              email: { status: 'pending', address: 'secret@master.in' },
              mobileNumber: '9888877777',
            },
            {
              vendorName: 'Channel With 24h',
              email: { status: 'sent', email: 'leak@vendor.in' },
              email24h: { status: 'queued', phone: '9777766666', address: 'leak24@vendor.in' },
              isProcucevNetwork: true,
            },
            {
              vendorName: masterBuyer.name,
              name: masterBuyer.name,
              companyName: masterBuyer.name,
              vendorCategory: 'Client List',
              email: 'own@client.in',
              phone: '9000022222',
            },
            {
              vendorId: 'v-no-master',
              companyName: 'Unknown Net Co',
              source: 'procucev_network',
            },
          ],
        },
        quotations: [],
      };

      const mode1Rfq = {
        id: 'rfq-edge-m1',
        rfqNumber: 'RFQ-EDGE-M1',
        sourcingMode: 'mode_1',
        assignedVendors: [{ vendorId: 'v-m1-only', name: 'M1 Implicit Buyer Vendor', email: 'm1@v.in', phone: '9666655555' }],
        followUpData: {
          vendors: [{ vendorId: 'v-m1-only', name: 'M1 Implicit Buyer Vendor', email: 'm1@v.in', phone: '9666655555' }],
        },
        quotations: [],
      };

      expect(rfqController.applyQuotesVisibility(null, 'buyer', null)).toBeNull();

      const authorizedUser = { role: 'buyer', email: 'lead@procucev.com', emailVerified: true };
      const authOut = rfqController.applyQuotesVisibility(richRfq, 'buyer', authorizedUser);
      expect(authOut.assignedVendors[0]).toEqual(
        expect.objectContaining({ name: masterA.name, email: 'str@master.in', phone: '9000011111', contactPerson: 'S. Rao' })
      );
      expect(authOut.assignedVendors[1]).toEqual(
        expect.objectContaining({ id: 'unmatched-vendor-str', name: 'unmatched-vendor-str', email: null, phone: null })
      );
      expect(authOut.assignedVendors[2]).toBeNull();
      expect(authOut.followUpData.vendors[1]).toEqual(
        expect.objectContaining({ vendorEmail: 'str@master.in', phone: '9888877777', email24h: { status: 'pending', address: 'secret@master.in' } })
      );

      const externalUser = { role: 'buyer', email: 'ext@gmail.com', emailVerified: true };
      const extOut = rfqController.applyQuotesVisibility(richRfq, 'buyer', externalUser);
      expect(extOut.assignedVendors[0].name.startsWith(MASKED_CONFIDENTIAL_VENDOR_PREFIX)).toBe(true);
      expect(extOut.assignedVendors[2]).toBeNull();
      expect(extOut.assignedVendors[4].vendorName).toBe('Client Obj');
      expect(extOut.assignedVendors[5].companyName).toBe('Flagged Buyer');
      expect(extOut.followUpData.vendors[0]).toBeNull();
      expect(extOut.followUpData.vendors[1].vendorName.startsWith(MASKED_CONFIDENTIAL_VENDOR_PREFIX)).toBe(true);
      expect(extOut.followUpData.vendors[1].email24h.address).toBeUndefined();
      expect(extOut.followUpData.vendors[2].email24h.phone).toBeUndefined();
      expect(extOut.followUpData.vendors[2].email24h.address).toBeUndefined();
      expect(extOut.followUpData.vendors[3].vendorName).toBe(masterBuyer.name);
      expect(extOut.followUpData.vendors[3].email).toBeNull();

      // Mode 1 implicit buyer-uploaded ownership fallback preserves company name even without explicit buyer flag
      const m1ExtOut = rfqController.applyQuotesVisibility(mode1Rfq, 'buyer', externalUser);
      expect(m1ExtOut.assignedVendors[0].name).toBe('M1 Implicit Buyer Vendor');
      expect(m1ExtOut.followUpData.vendors[0].vendorName).toBe('M1 Implicit Buyer Vendor');
      expect(m1ExtOut.followUpData.vendors[0].email).toBeNull();
    });
  });

  describe('D1 cold-isolate follow-up vendor contact hydration and external-buyer isolation', () => {
    let DatabaseSync;
    try {
      ({ DatabaseSync } = require('node:sqlite'));
    } catch {
      DatabaseSync = null;
    }

    test('domainQueries.getVendorsByNamesFromDB searches idx_vendors_name_nocase without scanning vendors and handles fallbacks', async () => {
      // No storage configured -> returns []
      dbPool.pool = null;
      expect(await domainQueries.getVendorsByNamesFromDB(['Excel Engineers'])).toEqual([]);
      expect(await domainQueries.getVendorsByNamesFromDB([])).toEqual([]);

      // Postgres/mock query path handles row.email & row.id backfill when raw JSON omits them
      dbPool.pool = {
        query: jest.fn().mockResolvedValue({
          rows: [{ id: 'v-pg-1', email: 'pg@exceleng.in', raw: JSON.stringify({ name: 'Excel Engineers', phone: '9849040874' }) }],
        }),
      };
      const pgRows = await domainQueries.getVendorsByNamesFromDB(['Excel Engineers', 'excel engineers', '']);
      expect(pgRows).toHaveLength(1);
      expect(pgRows[0]).toMatchObject({ id: 'v-pg-1', email: 'pg@exceleng.in', name: 'Excel Engineers' });

      if (!DatabaseSync) return;

      const prevPool = dbPool.pool;
      const prevEnv = globalThis.__CF_ENV__;
      const db = new DatabaseSync(':memory:');
      const plans = [];
      try {
        db.exec(`
          CREATE TABLE vendors (
            id TEXT PRIMARY KEY,
            email TEXT UNIQUE,
            major_category TEXT,
            status TEXT,
            source TEXT,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            raw TEXT NOT NULL
          );
          CREATE INDEX idx_vendors_name_nocase ON vendors (json_extract(raw, '$.name') COLLATE NOCASE);
        `);
        const insert = db.prepare('INSERT INTO vendors (id, email, raw) VALUES (?, ?, ?)');
        insert.run(
          'v-excel-1',
          'sales@excelengineers.in',
          JSON.stringify({
            id: 'v-excel-1',
            name: 'Excel Engineers',
            corporateEmail: 'sales@excelengineers.in',
            phone: '9849040874',
            source: 'procucev_network',
          })
        );
        for (let i = 0; i < 60; i += 1) {
          insert.run(`v-noise-${i}`, `n${i}@noise.in`, JSON.stringify({ id: `v-noise-${i}`, name: `Noise Supplier ${i}` }));
        }
        globalThis.__CF_ENV__ = {
          DB: {
            prepare(sql) {
              const run = (args) => {
                plans.push({
                  sql,
                  plan: db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((row) => row.detail),
                });
                return { results: db.prepare(sql).all(...args), success: true, meta: {} };
              };
              return {
                bind: (...args) => ({ all: async () => run(args) }),
                all: async () => run([]),
              };
            },
          },
        };
        dbPool.pool = null;

        const d1Rows = await domainQueries.getVendorsByNamesFromDB(['excel engineers', 'EXCEL ENGINEERS']);
        expect(d1Rows).toHaveLength(1);
        expect(d1Rows[0]).toMatchObject({
          id: 'v-excel-1',
          name: 'Excel Engineers',
          email: 'sales@excelengineers.in',
          phone: '9849040874',
        });

        const stepDetails = plans.flatMap((entry) => entry.plan);
        expect(stepDetails.some((d) => /SEARCH vendors USING INDEX idx_vendors_name_nocase/.test(d))).toBe(true);
        expect(stepDetails.some((d) => /SCAN vendors/.test(d))).toBe(false);
      } finally {
        dbPool.pool = prevPool;
        globalThis.__CF_ENV__ = prevEnv;
        db.close();
      }
    });

    test('cold isolate getRFQById, getRFQs, and getAllRFQs hydrate missing emails by ID and name only for @procucev.com buyers & CMs, and strip all contacts for external buyers', async () => {
      // Simulate cold Worker isolate with empty storeService.vendors
      storeService.vendors.splice(0, storeService.vendors.length);

      const dbByIdVendor = {
        id: 'v-proc-id-only',
        name: 'V Wood Furniture & Interiors',
        email: 'vwoodindustries@gmail.com',
        phone: '6385735999',
        source: 'buyer_uploaded',
      };
      const dbByNameVendor = {
        id: 'v-excel-master',
        name: 'Excel Engineers',
        corporateEmail: 'sales@excelengineers.in',
        phone: '9849040874',
        source: 'procucev_network',
      };

      const idSpy = jest.spyOn(domainQueries, 'getVendorsByIdsFromDB').mockImplementation(async (ids) => {
        return ids.includes('v-proc-id-only') ? [dbByIdVendor] : [];
      });
      const nameSpy = jest.spyOn(domainQueries, 'getVendorsByNamesFromDB').mockImplementation(async (names) => {
        return names.some((n) => n.toLowerCase() === 'excel engineers') ? [dbByNameVendor] : [];
      });

      const sampleRfq = {
        id: 'rfq-cold-1',
        rfqNumber: 'RFQ260912693236',
        title: 'Supply Furnitures',
        sourcingMode: 'mode_3',
        buyerAccountId: 'buyer-acc-1',
        createdAt: new Date().toISOString(),
        assignedVendors: [
          { id: 'v-proc-id-only', name: 'V Wood Furniture & Interiors', vendorCategory: 'Client List', isBuyerUploaded: true },
          { id: 'stale-synthetic-id', name: 'Excel Engineers', vendorCategory: 'Procucev Network' },
          { id: 'v-inline-only', name: 'Inline Cross Match', email: 'inline@match.in', phone: '9111122222' },
        ],
        followUpData: {
          rfqNumber: 'RFQ260912693236',
          totalInvited: 3,
          vendors: [
            {
              vendorId: 'stale-synthetic-id',
              vendorName: 'Excel Engineers',
              phone: '9849040874',
              email: null,
              vendorCategory: 'Procucev Network',
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'queued', lastAttempt: '' },
              sms: { status: 'pending', lastAttempt: '' },
            },
            {
              vendorId: 'v-proc-id-only',
              vendorName: 'V Wood Furniture & Interiors',
              corporateEmail: null,
              email: null,
              phone: '6385735999',
              vendorCategory: 'Client List',
              isBuyerUploaded: true,
              call: { status: 'not_dispatched', phone: '6385735999', lastAttempt: '' },
              whatsapp: { status: 'queued', lastAttempt: '' },
              sms: { status: 'pending', lastAttempt: '' },
            },
            {
              vendorId: 'v-inline-only',
              vendorName: 'Inline Cross Match',
              email: null,
              phone: null,
              vendorCategory: 'Client List',
              isBuyerUploaded: true,
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'queued', lastAttempt: '' },
              sms: { status: 'pending', lastAttempt: '' },
            },
          ],
        },
        quotes: [],
      };

      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(sampleRfq);
      jest.spyOn(storeService, 'getRFQs').mockReturnValue([sampleRfq]);
      jest.spyOn(storeService, 'syncRFQsFromDB').mockResolvedValue([]);
      jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue({
        id: 'buyer-acc-1',
        corporateEmail: 'buyer@procucev.com',
      });

      // 1. Verified @procucev.com buyer receives hydrated email & phone across ID, name, and inline cross-match
      const procRes = mockRes();
      await rfqController.getRFQById(
        {
          params: { id: 'rfq-cold-1' },
          user: { role: 'buyer', email: 'buyer@procucev.com', emailVerified: true, buyerAccountId: 'buyer-acc-1' },
        },
        procRes,
        jest.fn()
      );
      const procData = procRes.json.mock.calls[0][0].data;
      const excelRow = procData.followUpData.vendors.find((v) => v.vendorName === 'Excel Engineers');
      expect(excelRow).toMatchObject({
        vendorEmail: 'sales@excelengineers.in',
        email: 'sales@excelengineers.in',
        phone: '9849040874',
        vendorPhone: '9849040874',
      });
      const vwoodRow = procData.followUpData.vendors.find((v) => v.vendorId === 'v-proc-id-only');
      expect(vwoodRow).toMatchObject({
        vendorEmail: 'vwoodindustries@gmail.com',
        email: 'vwoodindustries@gmail.com',
        phone: '6385735999',
      });
      const inlineRow = procData.followUpData.vendors.find((v) => v.vendorId === 'v-inline-only');
      expect(inlineRow).toMatchObject({
        vendorEmail: 'inline@match.in',
        phone: '9111122222',
      });
      expect(idSpy).toHaveBeenCalled();
      expect(nameSpy).toHaveBeenCalledWith(['Excel Engineers']);

      // 2. External @gmail.com buyer gets ZERO emails/phones across ALL followUpData.vendors & triggers 0 DB lookups
      idSpy.mockClear();
      nameSpy.mockClear();
      jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue({
        id: 'buyer-acc-1',
        corporateEmail: 'ext@gmail.com',
      });

      const extRes = mockRes();
      await rfqController.getRFQById(
        {
          params: { id: 'rfq-cold-1' },
          user: { role: 'buyer', email: 'ext@gmail.com', emailVerified: true, buyerAccountId: 'buyer-acc-1' },
        },
        extRes,
        jest.fn()
      );
      const extData = extRes.json.mock.calls[0][0].data;
      for (const row of extData.followUpData.vendors) {
        expect(row.email).toBeNull();
        expect(row.vendorEmail).toBeNull();
        expect(row.phone).toBeNull();
        expect(row.vendorPhone).toBeNull();
        expect(row.mobile).toBeNull();
        expect(row.mobileNumber).toBeNull();
        expect(row.contactPerson).toBeNull();
        expect(row.call?.phone).toBeUndefined();
      }
      expect(idSpy).not.toHaveBeenCalled();
      expect(nameSpy).not.toHaveBeenCalled();

      // 3. getRFQs and getAllRFQs also hydrate for CM / @procucev.com buyer and survive DB errors gracefully
      idSpy.mockRejectedValueOnce(new Error('D1 ID lookup timeout'));
      nameSpy.mockRejectedValueOnce(new Error('D1 name lookup timeout'));
      const listRes = mockRes();
      await rfqController.getRFQs(
        {
          query: {},
          user: { role: 'category_manager', email: 'cm@procucev.com' },
        },
        listRes,
        jest.fn()
      );
      expect(listRes.json.mock.calls[0][0].success).toBe(true);

      jest.spyOn(domainQueries, 'getRFQsPageFromDB').mockResolvedValue({
        rows: [sampleRfq],
        total: 1,
        page: 1,
        limit: 100,
        totalPages: 1,
      });
      const allRes = mockRes();
      await rfqController.getAllRFQs(
        {
          query: {},
          user: { role: 'category_manager', email: 'cm@procucev.com' },
        },
        allRes,
        jest.fn()
      );
      expect(allRes.json.mock.calls[0][0].data[0].followUpData.vendors[0].vendorEmail).toBe('sales@excelengineers.in');

      // 4. Partial storeMatch merged with dbMatch, string assignedVendor resolved via dbVendorMap, quote inline fallback, and empty/vendor guards
      storeService.addVendor({
        id: 'v-proc-id-only',
        name: 'V Wood Furniture & Interiors',
        email: '',
        phone: '6385735999',
      });
      const richColdRfq = {
        ...sampleRfq,
        assignedVendors: [...sampleRfq.assignedVendors, 'Excel Engineers'],
        quotes: [
          null,
          { vendorId: 'v-quote-inline', vendorName: 'Quote Match Vendor', vendorEmail: 'quote@match.in', vendorPhone: '9555511111' },
        ],
        followUpData: {
          ...sampleRfq.followUpData,
          vendors: [
            ...sampleRfq.followUpData.vendors,
            { vendorId: 'v-quote-inline', vendorName: 'Quote Match Vendor', email: null, phone: null },
          ],
        },
      };
      const hydrated = await rfqController.applyRfqVisibilityWithMasterContacts(
        { ...richColdRfq, status: 'Closed' },
        'buyer',
        { role: 'buyer', email: 'buyer@procucev.com', emailVerified: true }
      );
      expect(hydrated.followUpData.vendors.find((v) => v.vendorId === 'v-proc-id-only').vendorEmail).toBe('vwoodindustries@gmail.com');
      expect(hydrated.followUpData.vendors.find((v) => v.vendorId === 'v-quote-inline').vendorEmail).toBe('quote@match.in');
      expect(hydrated.assignedVendors[3]).toMatchObject({ companyName: 'Excel Engineers', email: 'sales@excelengineers.in' });
      expect(await rfqController.applyRfqVisibilityWithMasterContacts([], 'buyer', { role: 'buyer' })).toEqual([]);
      expect(await rfqController.applyRfqVisibilityWithMasterContacts(sampleRfq, 'vendor', { role: 'vendor' })).toEqual(sampleRfq);
    });

    test('computes 9 AM - 9 PM IST follow-up schedule and marks quoted vendors STOPPED (QUOTED)', () => {
      const rfqChaserScheduler = require('../src/services/rfqChaserScheduler');
      const ist = (local) => new Date(Date.parse(`${local}:00+05:30`)).toISOString();

      // 1. Created 7:00 AM IST (before 9 AM)
      const t7am = rfqChaserScheduler.computeRFQFollowUpTimes(ist('2026-12-09T07:00'));
      expect(t7am.sms).toBe(ist('2026-12-09T07:05'));
      expect(t7am.call).toBe(ist('2026-12-09T15:00'));
      expect(t7am.whatsapp).toBe(ist('2026-12-09T21:00'));
      expect(t7am.email).toBe(ist('2026-12-10T07:00'));

      // 2. Created 6:00 PM IST (crosses 9 PM)
      const t6pm = rfqChaserScheduler.computeRFQFollowUpTimes(ist('2026-12-09T18:00'));
      expect(t6pm.sms).toBe(ist('2026-12-09T18:05'));
      expect(t6pm.call).toBe(ist('2026-12-10T12:00'));
      expect(t6pm.whatsapp).toBe(ist('2026-12-10T18:00'));
      expect(t6pm.email).toBe(ist('2026-12-10T18:00'));

      // 3. Created 10:30 PM IST (after 9 PM)
      const t1030pm = rfqChaserScheduler.computeRFQFollowUpTimes(ist('2026-12-09T22:30'));
      expect(t1030pm.sms).toBe(ist('2026-12-09T22:35'));
      expect(t1030pm.call).toBe(ist('2026-12-10T15:00'));
      expect(t1030pm.whatsapp).toBe(ist('2026-12-10T21:00'));
      expect(t1030pm.email).toBe(ist('2026-12-10T22:30'));

      // 4. Bid status linkage & STOPPED (QUOTED) for unsent channels
      const rfqWithQuote = {
        id: 'rfq-quoted-vis',
        rfqNumber: 'RFQ-Q-VIS-1',
        createdAt: ist('2026-12-09T18:00'),
        sourcingMode: 'mode_3',
        status: 'Closed',
        quotes: [
          { vendorId: 'v-quoted-1', vendorName: 'Quoted Co', vendorEmail: 'q@co.in', unitPrice: 100 },
        ],
        followUpData: {
          vendors: [
            {
              vendorId: 'v-quoted-1',
              vendorName: 'Quoted Co',
              email: 'q@co.in',
              phone: '9811100001',
              source: 'buyer_uploaded',
              sms: { status: 'sent', lastAttempt: '2026-12-09T12:35:00Z' },
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'pending', lastAttempt: '' },
              email24h: { status: 'pending', is24hReminderSent: false },
            },
            {
              vendorId: 'v-open-2',
              vendorName: 'Open Co',
              email: 'open@co.in',
              phone: '9811100002',
              sms: { status: 'sent', lastAttempt: '2026-12-09T12:35:00Z' },
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'not_dispatched', lastAttempt: '' },
            },
          ],
        },
      };

      const procucevOut = rfqController.applyQuotesVisibility(rfqWithQuote, 'buyer', {
        role: 'buyer',
        email: 'ops@procucev.com',
        emailVerified: true,
      });
      expect(procucevOut.followUpData.scheduledTimes).toEqual(t6pm);
      const qVendor = procucevOut.followUpData.vendors.find((v) => v.vendorId === 'v-quoted-1');
      expect(qVendor.bidStatus).toBe('Quote Submitted');
      expect(qVendor.sms.status).toBe('sent');
      expect(qVendor.call.status).toBe('STOPPED (QUOTED)');
      expect(qVendor.whatsapp.status).toBe('STOPPED (QUOTED)');
      expect(qVendor.email24h.status).toBe('STOPPED (QUOTED)');

      const nqVendor = procucevOut.followUpData.vendors.find((v) => v.vendorId === 'v-open-2');
      expect(nqVendor.bidStatus).toBe('Not Quoted');

      const externalOut = rfqController.applyQuotesVisibility(rfqWithQuote, 'buyer', {
        role: 'buyer',
        email: 'buyer@gmail.com',
        emailVerified: true,
      });
      expect(externalOut.followUpData.vendors[0].email).toBeNull();
      expect(externalOut.followUpData.vendors[0].phone).toBeNull();
      expect(externalOut.followUpData.vendors[0].bidStatus).toBe('Quote Submitted');
      expect(externalOut.followUpData.vendors[0].call.status).toBe('STOPPED (QUOTED)');
    });

    test('Mode 3 subscriber sees unmasked companyName/email/phone even if follow-up snapshot stored a masked name, and stays masked on mode_0/1/2 or without Mode 3 subscription', async () => {
      const dbMasterVendor = {
        id: 'v-snap-proc-1',
        name: 'Real Network Motors Pvt Ltd',
        companyName: 'Real Network Motors Pvt Ltd',
        email: 'sales@realmotors.in',
        phone: '+91 98000 11122',
        source: 'procucev_network',
      };
      const ownPrivateVendor = {
        id: 'v-snap-own-1',
        name: 'Buyer Private Steel Co',
        companyName: 'Buyer Private Steel Co',
        email: 'desk@buyersteel.com',
        phone: '+91 99000 22233',
        source: 'buyer_uploaded',
        isBuyerUploaded: true,
      };
      const domainQueries = require('../src/db/domainQueries');
      const getByIdsSpy = jest
        .spyOn(domainQueries, 'getVendorsByIdsFromDB')
        .mockResolvedValue([dbMasterVendor]);

      const buildMaskedSnapshotRfq = (mode) => ({
        id: `rfq-snap-${mode}`,
        rfqNumber: `RFQ-SNAP-${mode}`,
        sourcingMode: mode,
        buyerAccountId: 'buyer-mode3-sub',
        createdAt: new Date().toISOString(),
        assignedVendors: [
          {
            id: dbMasterVendor.id,
            name: 'Procucev Verified Vendor #1',
            companyName: 'Procucev Verified Vendor #1',
            vendorCategory: 'Procucev Network',
            email: dbMasterVendor.email,
            phone: dbMasterVendor.phone,
          },
          ownPrivateVendor,
        ],
        followUpData: {
          rfqNumber: `RFQ-SNAP-${mode}`,
          totalInvited: 2,
          vendors: [
            {
              vendorId: dbMasterVendor.id,
              vendorName: 'Procucev Verified Vendor #1',
              companyName: 'Procucev Verified Vendor #1',
              email: dbMasterVendor.email,
              phone: dbMasterVendor.phone,
              vendorCategory: 'Procucev Network',
              sms: { status: 'sent', lastAttempt: '' },
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'queued', lastAttempt: '' },
            },
            {
              vendorId: ownPrivateVendor.id,
              vendorName: ownPrivateVendor.name,
              companyName: ownPrivateVendor.companyName,
              email: ownPrivateVendor.email,
              phone: ownPrivateVendor.phone,
              source: 'buyer_uploaded',
              isBuyerUploaded: true,
              sms: { status: 'not_dispatched', lastAttempt: '' },
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'not_dispatched', lastAttempt: '' },
            },
          ],
        },
        quotes: [],
      });

      const activeMode3Account = {
        id: 'buyer-mode3-sub',
        subscriptionTier: 'enterprise',
        enabledModes: ['mode_3'],
        rfqMode: 'mode_3',
        unlimitedRfqAccess: true,
      };
      const nonProcucevSubscriber = {
        role: 'buyer',
        email: 'procurement@external-mode3.com',
        emailVerified: true,
        buyerAccountId: 'buyer-mode3-sub',
      };

      try {
        // 1. Active Mode 3 subscriber on mode_3: unmasks snapshot name via DB master
        const mode3Out = await rfqController.applyRfqVisibilityWithMasterContacts(
          buildMaskedSnapshotRfq('mode_3'),
          'buyer',
          nonProcucevSubscriber,
          activeMode3Account
        );
        const m3Proc = mode3Out.followUpData.vendors.find((v) => v.vendorId === dbMasterVendor.id);
        expect(m3Proc.vendorName).toBe('Real Network Motors Pvt Ltd');
        expect(m3Proc.companyName).toBe('Real Network Motors Pvt Ltd');
        expect(m3Proc.vendorEmail).toBe('sales@realmotors.in');
        expect(m3Proc.phone).toBe('+91 98000 11122');
        expect(mode3Out.assignedVendors[0].name).toBe('Real Network Motors Pvt Ltd');
        expect(mode3Out.assignedVendors[0].companyName).toBe('Real Network Motors Pvt Ltd');
        const m3Own = mode3Out.followUpData.vendors.find((v) => v.vendorId === ownPrivateVendor.id);
        expect(m3Own.companyName).toBe('Buyer Private Steel Co');

        // 2. Active Mode 3 subscriber on mode_0 / mode_1 / mode_2: Procucev stays masked, own private visible
        for (const mode of ['mode_0', 'mode_1', 'mode_2']) {
          const out = rfqController.applyQuotesVisibility(
            buildMaskedSnapshotRfq(mode),
            'buyer',
            nonProcucevSubscriber,
            null,
            activeMode3Account
          );
          const procRow = out.followUpData.vendors.find((v) => v.vendorCategory === 'Procucev Network');
          expect(procRow.vendorName).toMatch(/^Procucev Verified Vendor #/);
          expect(procRow.vendorCategory).toBe('Procucev Network');
          expect(procRow.isProcucevNetwork).toBe(true);
          expect(procRow.email).toBeNull();
          expect(procRow.phone).toBeNull();
          const ownRow = out.followUpData.vendors.find((v) => v.vendorId === ownPrivateVendor.id);
          expect(ownRow.vendorName).toBe('Buyer Private Steel Co');
        }

        // 3. Non-@procucev.com buyer WITHOUT Mode 3 subscription on mode_3: Procucev stays masked
        const freeAccount = { id: 'buyer-free', rfqMode: 'mode_0', unlimitedRfqAccess: false };
        const freeOut = rfqController.applyQuotesVisibility(
          buildMaskedSnapshotRfq('mode_3'),
          'buyer',
          { role: 'buyer', email: 'buyer@free-company.com', emailVerified: true },
          null,
          freeAccount
        );
        const freeProc = freeOut.followUpData.vendors.find((v) => v.vendorCategory === 'Procucev Network');
        expect(freeProc.vendorName).toMatch(/^Procucev Verified Vendor #/);
        expect(freeProc.email).toBeNull();
        expect(freeProc.phone).toBeNull();
      } finally {
        getByIdsSpy.mockRestore();
      }
    });
  });
});
