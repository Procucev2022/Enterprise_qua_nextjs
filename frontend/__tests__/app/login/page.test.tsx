import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import LoginPage from '@/app/login/page';
import * as storeModule from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { OTP_CODE_LENGTH, ROLE_LANDING_ROUTE } from '@/lib/constants';
import { UI_STRINGS } from '@/lib/uiStrings';

jest.mock('@/lib/store');
jest.mock('@/lib/authClient', () => ({
  authClient: {
    loginWithPassword: jest.fn(),
    requestOtp: jest.fn(),
    verifyOtp: jest.fn(),
    register: jest.fn(),
  },
}));

const mockReplace = jest.fn();
let mockSearchParams = new URLSearchParams();
jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace, push: jest.fn() }),
  useSearchParams: () => mockSearchParams,
}));

const AUTH = UI_STRINGS.auth;

const BUYER_SESSION = {
  id: 'usr-1',
  email: 'buyer@example.com',
  name: 'Test Buyer',
  role: 'buyer' as const,
  orgId: 'org-1',
  orgName: 'Test Buyer Enterprises',
};

/** Registered mobile number sign-in is verified against. */
const LOGIN_MOBILE = '9876543210';

/** A well-formed email OTP, matching the shared 6-digit contract. */
const OTP_CODE = '123456';

describe('LoginPage', () => {
  const showToast = jest.fn();
  const setIsLoggedIn = jest.fn();
  const setCurrentRole = jest.fn();
  const setCurrentUserSession = jest.fn();
  const setInitialSetupModalOpen = jest.fn();
  const addBuyerAccount = jest.fn();

  const mockStore = (overrides: Record<string, unknown> = {}) => {
    (storeModule.useApp as jest.Mock).mockReturnValue({
      isLoggedIn: false,
      currentRole: 'buyer',
      setCurrentRole,
      setIsLoggedIn,
      setCurrentUserSession,
      showToast,
      setRemainingFreeRFQs: jest.fn(),
      setActiveSubscription: jest.fn(),
      setInitialSetupModalOpen,
      initialSetupCompleted: false,
      addBuyerAccount,
      ...overrides,
    });
  };

  beforeEach(() => {
    mockSearchParams = new URLSearchParams();
    mockStore();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  const typeInto = (label: RegExp, value: string) => {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  };

  /**
   * The tab strip reuses the visible labels "Sign In" and "Create Account", so
   * tests target the form's submit control explicitly.
   */
  const submitButton = (name: RegExp): HTMLElement => {
    const match = screen
      .getAllByRole('button', { name })
      .find((button) => button.getAttribute('type') === 'submit');
    if (!match) throw new Error(`No submit button matching ${name}`);
    return match;
  };

  const submitForm = (name: RegExp) => {
    fireEvent.submit(submitButton(name).closest('form') as HTMLFormElement);
  };

  const openRegister = () => {
    const tab = screen
      .getAllByRole('button', { name: /Create Account/i })
      .find((button) => button.getAttribute('type') === 'button');
    fireEvent.click(tab as HTMLElement);
  };

  const fillValidForm = () => {
    typeInto(/Full Name/i, 'Test Buyer');
    typeInto(/Company Name/i, 'Test Procurement Team');
    typeInto(/GST Number/i, '27AAAAA0000A1Z5');
    typeInto(/City/i, 'Pune');
    typeInto(/State/i, 'Maharashtra');
    typeInto(/Pincode/i, '411001');
    typeInto(/Email ID/i, BUYER_SESSION.email);
    typeInto(/Mobile Number/i, '9876543210');
    typeInto(/^Password$/i, 'Pass@1234');
  };

  describe('registration form labels', () => {
    const openVendorRegistration = () => {
      openRegister();
      fireEvent.click(screen.getByRole('button', { name: /Vendor Partner/i }));
    };

    /** The label element for a registration input, asterisk included. */
    const labelFor = (id: string): HTMLElement => {
      const label = document.querySelector(`label[for="${id}"]`);
      if (!label) throw new Error(`No label is bound to ${id}`);
      return label as HTMLElement;
    };

    it('marks Full Name as mandatory on the buyer form', () => {
      render(<LoginPage />);
      openRegister();

      expect(labelFor('reg-name')).toHaveTextContent(AUTH.registrationLabels.fullNameBuyer);
      expect(labelFor('reg-name').querySelector('span.text-red-500')).toHaveTextContent('*');
      expect(screen.getByLabelText(/Full Name/i)).toBeRequired();
    });

    it('marks the vendor representative name as mandatory on the vendor form', () => {
      render(<LoginPage />);
      openVendorRegistration();

      expect(labelFor('reg-name')).toHaveTextContent(AUTH.registrationLabels.fullNameVendor);
      expect(labelFor('reg-name').querySelector('span.text-red-500')).toHaveTextContent('*');
    });

    it('labels the vendor company field with the vendor enterprise name only', () => {
      render(<LoginPage />);
      openVendorRegistration();

      expect(labelFor('reg-org')).toHaveTextContent(AUTH.registrationLabels.companyNameVendor);
      expect(labelFor('reg-org').textContent).not.toMatch(/company name/i);
    });

    it('keeps the Company Name label on the buyer form', () => {
      render(<LoginPage />);
      openRegister();

      expect(labelFor('reg-org')).toHaveTextContent(AUTH.registrationLabels.companyNameBuyer);
    });
  });

  describe('no demo credentials are exposed', () => {
    it('renders empty email and password fields', () => {
      render(<LoginPage />);

      expect(screen.getByLabelText(/Registered Email ID/i)).toHaveValue('');
      expect(screen.getByLabelText(/^Password$/i)).toHaveValue('');
    });

    it('offers no one-click demo sign-in and no pre-registered account list', () => {
      render(<LoginPage />);

      expect(screen.queryByText(/Instant 1-Click/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/Align Existing Public System Account/i)).not.toBeInTheDocument();
    });

    it('renders the clean Welcome back heading without unnecessary enterprise directory description', () => {
      render(<LoginPage />);

      expect(screen.getByRole('heading', { level: 3, name: /Welcome back/i })).toBeInTheDocument();
      expect(
        screen.queryByText(/Sign in with your Procucev account\. Credentials are verified against the enterprise user directory/i)
      ).not.toBeInTheDocument();
    });
  });

  describe('password sign-in', () => {
    it('signs in and routes to the landing route for the role on the account', async () => {
      (authClient.loginWithPassword as jest.Mock).mockResolvedValue({
        success: true,
        user: BUYER_SESSION,
        token: 'jwt',
      });

      render(<LoginPage />);
      typeInto(/Registered Email ID/i, BUYER_SESSION.email);
      typeInto(/Registered Mobile Number/i, LOGIN_MOBILE);
      typeInto(/^Password$/i, 'Pass@123');
      fireEvent.click(submitButton(/Sign In/i));

      await waitFor(() => {
        expect(authClient.loginWithPassword).toHaveBeenCalledWith(
          BUYER_SESSION.email,
          'Pass@123',
          LOGIN_MOBILE
        );
      });
      expect(setCurrentUserSession).toHaveBeenCalledWith(BUYER_SESSION);
      expect(setIsLoggedIn).toHaveBeenCalledWith(true);
      expect(setCurrentRole).toHaveBeenCalledWith('buyer');
      expect(mockReplace).toHaveBeenCalledWith(ROLE_LANDING_ROUTE.buyer);
      expect(setInitialSetupModalOpen).toHaveBeenCalledWith(true);
    });

    it('redirects to redirect param and does not open initial setup modal when redirect is present', async () => {
      mockSearchParams = new URLSearchParams('redirect=/buyer/rfq-summary');

      (authClient.loginWithPassword as jest.Mock).mockResolvedValue({
        success: true,
        user: BUYER_SESSION,
        token: 'jwt',
      });

      render(<LoginPage />);
      typeInto(/Registered Email ID/i, BUYER_SESSION.email);
      typeInto(/Registered Mobile Number/i, LOGIN_MOBILE);
      typeInto(/^Password$/i, 'Pass@123');
      fireEvent.click(submitButton(/Sign In/i));

      await waitFor(() => {
        expect(mockReplace).toHaveBeenCalledWith('/buyer/rfq-summary');
      });
      expect(setInitialSetupModalOpen).not.toHaveBeenCalled();
    });

    it('does not open the initial setup popup once the buyer organization has uploaded its vendor master', async () => {
      (authClient.loginWithPassword as jest.Mock).mockResolvedValue({
        success: true,
        user: { ...BUYER_SESSION, vendorMasterUploaded: true },
        token: 'jwt',
      });

      render(<LoginPage />);
      typeInto(/Registered Email ID/i, BUYER_SESSION.email);
      typeInto(/Registered Mobile Number/i, LOGIN_MOBILE);
      typeInto(/^Password$/i, 'Pass@123');
      fireEvent.click(submitButton(/Sign In/i));

      await waitFor(() => {
        expect(mockReplace).toHaveBeenCalledWith(ROLE_LANDING_ROUTE.buyer);
      });
      expect(setInitialSetupModalOpen).not.toHaveBeenCalled();
    });

    it('sanitizes legacy /buyer/rfqs redirect to /buyer/rfq-summary', async () => {
      mockSearchParams = new URLSearchParams('redirect=/buyer/rfqs');

      (authClient.loginWithPassword as jest.Mock).mockResolvedValue({
        success: true,
        user: BUYER_SESSION,
        token: 'jwt',
      });

      render(<LoginPage />);
      typeInto(/Registered Email ID/i, BUYER_SESSION.email);
      typeInto(/Registered Mobile Number/i, LOGIN_MOBILE);
      typeInto(/^Password$/i, 'Pass@123');
      fireEvent.click(submitButton(/Sign In/i));

      await waitFor(() => {
        expect(mockReplace).toHaveBeenCalledWith('/buyer/rfq-summary');
      });
    });

    it('routes first-login vendors to password setup before opening the dashboard', async () => {
      const firstLoginVendor = {
        ...BUYER_SESSION,
        role: 'vendor' as const,
        passwordChangeRequired: true,
      };
      (authClient.loginWithPassword as jest.Mock).mockResolvedValue({
        success: true,
        user: firstLoginVendor,
        token: 'jwt',
      });

      render(<LoginPage />);
      typeInto(/Registered Email ID/i, 'vendor@example.com');
      typeInto(/Registered Mobile Number/i, LOGIN_MOBILE);
      typeInto(/^Password$/i, 'TempPass@123');
      fireEvent.click(submitButton(/Sign In/i));

      await waitFor(() => {
        expect(mockReplace).toHaveBeenCalledWith('/vendor-first-login');
      });
      expect(setCurrentUserSession).toHaveBeenCalledWith(firstLoginVendor);
      expect(mockReplace).not.toHaveBeenCalledWith(ROLE_LANDING_ROUTE.vendor);
    });

    it('routes an admin account to the admin workspace automatically based on credentials', async () => {
      (authClient.loginWithPassword as jest.Mock).mockResolvedValue({
        success: true,
        user: { ...BUYER_SESSION, role: 'admin' },
        token: 'jwt',
      });

      render(<LoginPage />);
      typeInto(/Registered Email ID/i, 'admin@procucev.com');
      typeInto(/Registered Mobile Number/i, LOGIN_MOBILE);
      typeInto(/^Password$/i, 'secret123');
      fireEvent.click(submitButton(/Sign In/i));

      await waitFor(() => {
        expect(mockReplace).toHaveBeenCalledWith(ROLE_LANDING_ROUTE.admin);
      });
      expect(setCurrentRole).toHaveBeenCalledWith('admin');
    });

    it('surfaces the server error and does not establish a session', async () => {
      (authClient.loginWithPassword as jest.Mock).mockResolvedValue({
        success: false,
        error: 'Invalid email or password.',
      });

      render(<LoginPage />);
      typeInto(/Registered Email ID/i, 'nobody@nowhere.test');
      typeInto(/Registered Mobile Number/i, LOGIN_MOBILE);
      typeInto(/^Password$/i, 'wrong');
      fireEvent.click(submitButton(/Sign In/i));

      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith(
          AUTH.signInFailedTitle,
          'Invalid email or password.',
          'warning'
        );
      });
      expect(setIsLoggedIn).not.toHaveBeenCalled();
      expect(mockReplace).not.toHaveBeenCalled();
    });

    it('validates that email, mobile and password are all supplied before calling the API', () => {
      render(<LoginPage />);

      submitForm(/Sign In/i);

      expect(showToast).toHaveBeenCalledWith(
        AUTH.missingFieldsTitle,
        AUTH.loginFieldsRequired,
        'warning'
      );
      expect(authClient.loginWithPassword).not.toHaveBeenCalled();
    });

    it('treats a blank mobile number as a missing field', () => {
      render(<LoginPage />);
      typeInto(/Registered Email ID/i, BUYER_SESSION.email);
      typeInto(/^Password$/i, 'Pass@123');

      submitForm(/Sign In/i);

      expect(showToast).toHaveBeenCalledWith(
        AUTH.missingFieldsTitle,
        AUTH.loginFieldsRequired,
        'warning'
      );
      expect(authClient.loginWithPassword).not.toHaveBeenCalled();
    });

    it('rejects a malformed mobile number before calling the API', () => {
      render(<LoginPage />);
      typeInto(/Registered Email ID/i, BUYER_SESSION.email);
      typeInto(/Registered Mobile Number/i, '12345');
      typeInto(/^Password$/i, 'Pass@123');

      submitForm(/Sign In/i);

      expect(showToast).toHaveBeenCalledWith(AUTH.signInFailedTitle, AUTH.mobileInvalid, 'warning');
      expect(authClient.loginWithPassword).not.toHaveBeenCalled();
    });

    it('rejects a malformed email address before calling the API', () => {
      render(<LoginPage />);
      typeInto(/Registered Email ID/i, 'not-an-email');
      typeInto(/Registered Mobile Number/i, LOGIN_MOBILE);
      typeInto(/^Password$/i, 'Pass@123');

      submitForm(/Sign In/i);

      expect(showToast).toHaveBeenCalledWith(AUTH.signInFailedTitle, AUTH.emailInvalid, 'warning');
      expect(authClient.loginWithPassword).not.toHaveBeenCalled();
    });

    it('accepts a +91 prefixed mobile number, sanitizes it to 10 digits, and logs in', async () => {
      (authClient.loginWithPassword as jest.Mock).mockResolvedValue({
        success: true,
        user: BUYER_SESSION,
        token: 'jwt',
      });

      render(<LoginPage />);
      typeInto(/Registered Email ID/i, BUYER_SESSION.email);
      typeInto(/Registered Mobile Number/i, `  +91${LOGIN_MOBILE}  `);
      typeInto(/^Password$/i, 'Pass@123');
      fireEvent.click(submitButton(/Sign In/i));

      await waitFor(() => {
        expect(authClient.loginWithPassword).toHaveBeenCalledWith(
          BUYER_SESSION.email,
          'Pass@123',
          LOGIN_MOBILE
        );
      });
    });

    it('sanitizes Registered Mobile Number field to allow only numeric input up to 10 digits', () => {
      render(<LoginPage />);
      const mobileInput = screen.getByLabelText(/Registered Mobile Number/i);

      // Typing non-numeric characters strips them
      fireEvent.change(mobileInput, { target: { value: '987abc654xyz' } });
      expect(mobileInput).toHaveValue('987654');

      // More than 10 digits are limited to 10 digits
      fireEvent.change(mobileInput, { target: { value: '98765432109999' } });
      expect(mobileInput).toHaveValue('9876543210');
    });

    it('prevents login when registered mobile has fewer than 10 digits', () => {
      render(<LoginPage />);
      typeInto(/Registered Email ID/i, BUYER_SESSION.email);
      typeInto(/Registered Mobile Number/i, '987654321'); // 9 digits
      typeInto(/^Password$/i, 'Pass@123');

      submitForm(/Sign In/i);

      expect(showToast).toHaveBeenCalledWith(AUTH.signInFailedTitle, AUTH.mobileInvalid, 'warning');
      expect(authClient.loginWithPassword).not.toHaveBeenCalled();
    });

    it('prevents login when registered mobile has 10 digits starting with an invalid digit', () => {
      render(<LoginPage />);
      typeInto(/Registered Email ID/i, BUYER_SESSION.email);
      typeInto(/Registered Mobile Number/i, '1234567890'); // 10 digits starting with 1
      typeInto(/^Password$/i, 'Pass@123');

      submitForm(/Sign In/i);

      expect(showToast).toHaveBeenCalledWith(AUTH.signInFailedTitle, AUTH.mobileInvalid, 'warning');
      expect(authClient.loginWithPassword).not.toHaveBeenCalled();
    });

    // Both sign-in methods resolve the account by email + mobile, so the field
    // is present on the OTP form too and its value survives switching methods.
    it('keeps the mobile number when switching to the email OTP method', () => {
      render(<LoginPage />);
      typeInto(/Registered Mobile Number/i, LOGIN_MOBILE);

      fireEvent.click(screen.getByRole('button', { name: /Email OTP/i }));

      expect(screen.getByLabelText(/Registered Mobile Number/i)).toHaveValue(LOGIN_MOBILE);
    });
  });

  // The identity service issues the code against the email + mobile pair and
  // resends the mobile on verification, matching the Java /authenticate flow.
  describe('email OTP sign-in', () => {
    const switchToOtp = () => fireEvent.click(screen.getByRole('button', { name: /Email OTP/i }));

    const fillOtpIdentity = (email = BUYER_SESSION.email) => {
      typeInto(/Registered Email ID/i, email);
      typeInto(/Registered Mobile Number/i, LOGIN_MOBILE);
    };

    it('requests a code then verifies it and signs in', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({ success: true });
      (authClient.verifyOtp as jest.Mock).mockResolvedValue({
        success: true,
        user: BUYER_SESSION,
        token: 'jwt',
      });

      render(<LoginPage />);
      switchToOtp();
      fillOtpIdentity();
      fireEvent.click(screen.getByRole('button', { name: /Request Login OTP/i }));

      await waitFor(() => {
        expect(authClient.requestOtp).toHaveBeenCalledWith(
          BUYER_SESSION.email,
          LOGIN_MOBILE
        );
      });

      typeInto(/Email Verification Code \(OTP\)/i, OTP_CODE);
      fireEvent.click(screen.getByRole('button', { name: /Verify & Sign In/i }));

      await waitFor(() => {
        expect(authClient.verifyOtp).toHaveBeenCalledWith(
          BUYER_SESSION.email,
          OTP_CODE,
          LOGIN_MOBILE
        );
      });
      expect(mockReplace).toHaveBeenCalledWith(ROLE_LANDING_ROUTE.buyer);
    });

    const signInWithOtp = async () => {
      render(<LoginPage />);
      switchToOtp();
      fillOtpIdentity();
      fireEvent.click(screen.getByRole('button', { name: /Request Login OTP/i }));
      await waitFor(() => {
        expect(authClient.requestOtp).toHaveBeenCalledWith(BUYER_SESSION.email, LOGIN_MOBILE);
      });
      typeInto(/Email Verification Code \(OTP\)/i, OTP_CODE);
      fireEvent.click(screen.getByRole('button', { name: /Verify & Sign In/i }));
    };

    it('opens the initial setup popup on OTP sign-in for a buyer whose organization has not uploaded yet', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({ success: true });
      (authClient.verifyOtp as jest.Mock).mockResolvedValue({
        success: true,
        user: { ...BUYER_SESSION, vendorMasterUploaded: false },
        token: 'jwt',
      });

      await signInWithOtp();

      await waitFor(() => {
        expect(mockReplace).toHaveBeenCalledWith(ROLE_LANDING_ROUTE.buyer);
      });
      expect(setInitialSetupModalOpen).toHaveBeenCalledWith(true);
    });

    it('does not open the initial setup popup on OTP sign-in once the vendor master is uploaded', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({ success: true });
      (authClient.verifyOtp as jest.Mock).mockResolvedValue({
        success: true,
        user: { ...BUYER_SESSION, vendorMasterUploaded: true },
        token: 'jwt',
      });

      await signInWithOtp();

      await waitFor(() => {
        expect(mockReplace).toHaveBeenCalledWith(ROLE_LANDING_ROUTE.buyer);
      });
      expect(setInitialSetupModalOpen).not.toHaveBeenCalled();
    });

    it('does not open the initial setup popup on OTP sign-in that returns to a redirect target', async () => {
      mockSearchParams = new URLSearchParams('redirect=/buyer/rfq-summary');
      (authClient.requestOtp as jest.Mock).mockResolvedValue({ success: true });
      (authClient.verifyOtp as jest.Mock).mockResolvedValue({
        success: true,
        user: { ...BUYER_SESSION, vendorMasterUploaded: false },
        token: 'jwt',
      });

      await signInWithOtp();

      await waitFor(() => {
        expect(mockReplace).toHaveBeenCalledWith('/buyer/rfq-summary');
      });
      expect(setInitialSetupModalOpen).not.toHaveBeenCalled();
    });

    it('accepts a code of exactly the configured length', () => {
      render(<LoginPage />);
      switchToOtp();

      expect(OTP_CODE).toHaveLength(OTP_CODE_LENGTH);
    });

    it('reports a rejected OTP request for an unknown account', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({
        success: false,
        error: 'No active account matches this email address and mobile number together.',
      });

      render(<LoginPage />);
      switchToOtp();
      fillOtpIdentity('ghost@nowhere.test');
      fireEvent.click(screen.getByRole('button', { name: /Request Login OTP/i }));

      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith(
          AUTH.otpRequestFailedTitle,
          `No active account matches this email address and mobile number together. ${AUTH.otpSendFailureGuidance}`,
          'warning'
        );
      });
      expect(screen.queryByLabelText(/Email Verification Code \(OTP\)/i)).not.toBeInTheDocument();
    });

    it('reports an invalid code', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({ success: true });
      (authClient.verifyOtp as jest.Mock).mockResolvedValue({
        success: false,
        error: 'Invalid or expired OTP code.',
      });

      render(<LoginPage />);
      switchToOtp();
      fillOtpIdentity();
      fireEvent.click(screen.getByRole('button', { name: /Request Login OTP/i }));
      await waitFor(() => expect(screen.getByLabelText(/Email Verification Code \(OTP\)/i)).toBeInTheDocument());

      typeInto(/Email Verification Code \(OTP\)/i, '999999');
      fireEvent.click(screen.getByRole('button', { name: /Verify & Sign In/i }));

      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith(
          AUTH.otpInvalidTitle,
          'Invalid or expired OTP code.',
          'warning'
        );
      });
      expect(setIsLoggedIn).not.toHaveBeenCalled();
    });

    it('rejects a short code without calling the API', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({ success: true });

      render(<LoginPage />);
      switchToOtp();
      fillOtpIdentity();
      fireEvent.click(screen.getByRole('button', { name: /Request Login OTP/i }));
      await waitFor(() => expect(screen.getByLabelText(/Email Verification Code \(OTP\)/i)).toBeInTheDocument());

      typeInto(/Email Verification Code \(OTP\)/i, '1234');
      fireEvent.submit(
        screen.getByRole('button', { name: /Verify & Sign In/i }).closest('form') as HTMLFormElement
      );

      expect(showToast).toHaveBeenCalledWith(AUTH.otpInvalidTitle, AUTH.otpRequired, 'warning');
      expect(authClient.verifyOtp).not.toHaveBeenCalled();
    });

    it('requires an email and a mobile number before requesting a code', () => {
      render(<LoginPage />);
      switchToOtp();

      fireEvent.submit(screen.getByRole('button', { name: /Request Login OTP/i }).closest('form')!);

      expect(showToast).toHaveBeenCalledWith(
        AUTH.missingFieldsTitle,
        AUTH.emailAndMobileRequired,
        'warning'
      );
      expect(authClient.requestOtp).not.toHaveBeenCalled();
    });

    it('rejects a malformed mobile number before requesting a code', () => {
      render(<LoginPage />);
      switchToOtp();
      typeInto(/Registered Email ID/i, BUYER_SESSION.email);
      typeInto(/Registered Mobile Number/i, '12345');

      fireEvent.submit(screen.getByRole('button', { name: /Request Login OTP/i }).closest('form')!);

      expect(showToast).toHaveBeenCalledWith(
        AUTH.otpRequestFailedTitle,
        AUTH.mobileInvalid,
        'warning'
      );
      expect(authClient.requestOtp).not.toHaveBeenCalled();
    });

    it('never fills in or displays a code the server returns', async () => {
      // A response carrying a code, as an older server would send. The page must ignore it.
      const responseWithLegacyCode = { success: true, message: 'Verification OTP dispatched', demoCode: '987654' };
      (authClient.requestOtp as jest.Mock).mockResolvedValue(responseWithLegacyCode);

      render(<LoginPage />);
      switchToOtp();
      fillOtpIdentity();
      fireEvent.click(screen.getByRole('button', { name: /Request Login OTP/i }));

      await waitFor(() => expect(screen.getByLabelText(/Email Verification Code \(OTP\)/i)).toHaveValue(''));
      expect(showToast).toHaveBeenCalledWith(AUTH.otpRequestedTitle, 'Verification OTP dispatched', 'success');
      expect(showToast).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('987654'), expect.anything());
    });

    it.each([
      ['failed', { email: 'failed', sms: 'sent' }, 'warning'],
      ['pending', { email: 'pending', sms: 'pending' }, 'info'],
    ])('sets the toast severity from a %s delivery channel', async (_state, delivery, severity) => {
      const serverMessage = 'Verification OTP status reported by the server.';
      (authClient.requestOtp as jest.Mock).mockResolvedValue({ success: true, message: serverMessage, delivery });

      render(<LoginPage />);
      switchToOtp();
      fillOtpIdentity();
      fireEvent.click(screen.getByRole('button', { name: /Request Login OTP/i }));

      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith(AUTH.otpRequestedTitle, serverMessage, severity);
      });
    });

    it('returns to the email step from the code step', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({ success: true });

      render(<LoginPage />);
      switchToOtp();
      fillOtpIdentity();
      fireEvent.click(screen.getByRole('button', { name: /Request Login OTP/i }));
      await waitFor(() => expect(screen.getByLabelText(/Email Verification Code \(OTP\)/i)).toBeInTheDocument());

      fireEvent.click(screen.getByRole('button', { name: /^Back$/i }));

      expect(screen.getByRole('button', { name: /Request Login OTP/i })).toBeInTheDocument();
    });

    it('shows the SMS fallback banner on Step 2 when email fails and SMS succeeds', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({
        success: true,
        message: 'Verification OTP sent to your mobile +91 9876543210. The email could not be delivered right now.',
        delivery: { email: 'failed', sms: 'sent' },
      });

      render(<LoginPage />);
      switchToOtp();
      fillOtpIdentity('buyer@procucev.com');
      fireEvent.click(screen.getByRole('button', { name: /Request Login OTP/i }));

      await waitFor(() => {
        expect(
          screen.getByText(/Verification OTP sent to your mobile \+91 9876543210 because email could not be delivered right now\./i)
        ).toBeInTheDocument();
      });
      expect(screen.queryByText(/has been emailed to/i)).not.toBeInTheDocument();

      // Clicking Resend OTP updates banner back to email when email succeeds
      (authClient.requestOtp as jest.Mock).mockResolvedValueOnce({
        success: true,
        message: 'Verification OTP dispatched',
        delivery: { email: 'sent', sms: 'sent' },
      });
      fireEvent.click(screen.getByRole('button', { name: /Resend OTP/i }));
      await waitFor(() => {
        expect(screen.getByText(/has been emailed to/i)).toBeInTheDocument();
      });
    });
  });

  describe('registration', () => {

    const completeDualOtp = (emailOtp = '123456', mobileOtp = '123456') => {
      fireEvent.change(screen.getByLabelText(/Email (Verification Code \(OTP\)|OTP)/i), { target: { value: emailOtp } });
      fireEvent.change(screen.getByLabelText(/Mobile OTP/i), { target: { value: mobileOtp } });
      fireEvent.click(screen.getByRole('button', { name: /Verify & Activate Account/i }));
    };

    it('shows the server message for requested codes and leaves both code fields empty', async () => {
      const serverMessage = 'Verification codes dispatched. Email OTP sent and SMS OTP sent.';
      // The demo fields are legacy: a response that still carries them must not prefill the form.
      const responseWithLegacyCodes = {
        success: true,
        message: serverMessage,
        delivery: { email: 'sent', sms: 'sent' },
        demoEmailCode: '111222',
        demoMobileCode: '333444',
      };
      (authClient.requestOtp as jest.Mock).mockResolvedValue(responseWithLegacyCodes);

      render(<LoginPage />);
      openRegister();
      fillValidForm();
      submitForm(/Create Account/i);

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Verify & Activate Account/i })).toBeInTheDocument();
      });
      expect(screen.getByPlaceholderText(/6-digit Email OTP/i)).toHaveValue('');
      expect(screen.getByPlaceholderText(/6-digit Mobile OTP/i)).toHaveValue('');
      expect(showToast).toHaveBeenCalledWith(AUTH.registrationCodesTitle, serverMessage, 'success');
    });

    it('creates a real account and signs the new user in after dual OTP verification', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({
        success: true,
      });
      (authClient.register as jest.Mock).mockResolvedValue({
        success: true,
        user: BUYER_SESSION,
        token: 'jwt',
      });

      render(<LoginPage />);
      openRegister();
      fillValidForm();
      fireEvent.click(submitButton(/Create Account/i));

      await waitFor(() => {
        expect(screen.getByText(/Dual OTP Identity Verification/i)).toBeInTheDocument();
      });
      completeDualOtp('123456', '654321');

      await waitFor(() => {
        expect(authClient.register).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'Test Buyer',
            email: BUYER_SESSION.email,
            password: 'Pass@1234',
            mobile: '9876543210',
            role: 'buyer',
          })
        );
      });
      expect(addBuyerAccount).toHaveBeenCalled();
      expect(mockReplace).toHaveBeenCalledWith(ROLE_LANDING_ROUTE.buyer);
    });

    it('creates a vendor partner account when vendor role is selected', async () => {
      const vendorUser = {
        id: 'usr-v-1',
        email: 'vendor@example.com',
        name: 'Test Vendor Lead',
        role: 'vendor' as const,
        vendorId: 'vnd-1',
        passwordChangeRequired: true,
      };
      (authClient.requestOtp as jest.Mock).mockResolvedValue({
        success: true,
      });
      (authClient.register as jest.Mock).mockResolvedValue({
        success: true,
        user: vendorUser,
        token: 'jwt-vendor',
      });

      render(<LoginPage />);
      openRegister();
      fireEvent.click(screen.getByRole('button', { name: /Vendor Partner/i }));

      typeInto(/Authorized Representative Name/i, 'Test Vendor Lead');
      typeInto(/Vendor Enterprise/i, 'Test Vendor Works');
      typeInto(/GST Number/i, '27AAAAA0000A1Z5');
      typeInto(/City/i, 'Pune');
      typeInto(/State/i, 'Maharashtra');
      typeInto(/Pincode/i, '411001');
      typeInto(/Corporate Email ID/i, 'vendor@example.com');
      typeInto(/Mobile Number/i, '9123456780');
      typeInto(/^Password$/i, 'Pass@1234');

      fireEvent.click(submitButton(/Create Account/i));
      await waitFor(() => {
        expect(screen.getByText(/Dual OTP Identity Verification/i)).toBeInTheDocument();
      });
      completeDualOtp();

      await waitFor(() => {
        expect(authClient.register).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'Test Vendor Lead',
            email: 'vendor@example.com',
            password: 'Pass@1234',
            mobile: '9123456780',
            role: 'vendor',
          })
        );
      });
      expect(mockReplace).toHaveBeenCalledWith('/vendor-first-login');
      expect(mockReplace).not.toHaveBeenCalledWith(ROLE_LANDING_ROUTE.vendor);
    });

    it('propagates the registered GSTIN and plant location to the new buyer record', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({
        success: true,
      });
      (authClient.register as jest.Mock).mockResolvedValue({
        success: true,
        user: BUYER_SESSION,
        token: 'jwt',
      });

      render(<LoginPage />);
      openRegister();
      fillValidForm();
      fireEvent.click(submitButton(/Create Account/i));
      await waitFor(() => {
        expect(screen.getByText(/Dual OTP Identity Verification/i)).toBeInTheDocument();
      });
      completeDualOtp();

      await waitFor(() => expect(addBuyerAccount).toHaveBeenCalled());
      expect(addBuyerAccount.mock.calls[0][0]).toMatchObject({
        gstin: '27AAAAA0000A1Z5',
        primaryPlantLocation: 'Pune, Maharashtra (411001)',
      });
      // Nothing the user did not enter is guessed onto the new record.
      expect(addBuyerAccount.mock.calls[0][0].industrySector).toBe('');
      expect(addBuyerAccount.mock.calls[0][0]).not.toHaveProperty('contactDesignation');
    });

    it('propagates explicit registered street address and GSTIN during buyer registration', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({ success: true });
      (authClient.register as jest.Mock).mockResolvedValue({
        success: true,
        user: BUYER_SESSION,
        token: 'jwt',
      });

      render(<LoginPage />);
      openRegister();
      fillValidForm();
      typeInto(/Registered Address/i, 'Plot 42, Electronics City');
      fireEvent.click(submitButton(/Create Account/i));
      await waitFor(() => {
        expect(screen.getByText(/Dual OTP Identity Verification/i)).toBeInTheDocument();
      });
      completeDualOtp();

      await waitFor(() => {
        expect(authClient.register).toHaveBeenCalledWith(
          expect.objectContaining({
            street: 'Plot 42, Electronics City',
            address: 'Plot 42, Electronics City',
            gstin: '27AAAAA0000A1Z5',
          })
        );
        expect(addBuyerAccount).toHaveBeenCalledWith(
          expect.objectContaining({
            street: 'Plot 42, Electronics City',
            address1: 'Plot 42, Electronics City',
            address: 'Plot 42, Electronics City',
            zipCode: '411001',
            gstin: '27AAAAA0000A1Z5',
            gstNumber: '27AAAAA0000A1Z5',
          })
        );
      });
    });

    it('derives non-dummy PAN automatically from genuine GSTIN during buyer registration', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({ success: true });
      (authClient.register as jest.Mock).mockResolvedValue({
        success: true,
        user: BUYER_SESSION,
        token: 'jwt',
      });

      render(<LoginPage />);
      openRegister();
      fillValidForm();
      typeInto(/GST Number/i, '27AAACK3921P1Z9');
      typeInto(/Registered Address/i, '302 Sharada, AECS Layout');
      fireEvent.click(submitButton(/Create Account/i));
      await waitFor(() => {
        expect(screen.getByText(/Dual OTP Identity Verification/i)).toBeInTheDocument();
      });
      completeDualOtp();

      await waitFor(() => {
        expect(authClient.register).toHaveBeenCalledWith(
          expect.objectContaining({
            gstin: '27AAACK3921P1Z9',
            pan: 'AAACK3921P',
            street: '302 Sharada, AECS Layout',
          })
        );
        expect(addBuyerAccount).toHaveBeenCalledWith(
          expect.objectContaining({
            gstin: '27AAACK3921P1Z9',
            gstNumber: '27AAACK3921P1Z9',
            pan: 'AAACK3921P',
            panNumber: 'AAACK3921P',
            address: '302 Sharada, AECS Layout',
          })
        );
      });
    });

    it('rejects a short password before calling the API', () => {
      render(<LoginPage />);
      openRegister();
      fillValidForm();
      typeInto(/^Password$/i, 'short');

      submitForm(/Create Account/i);

      expect(showToast).toHaveBeenCalledWith(AUTH.registrationFailedTitle, AUTH.passwordTooShort, 'warning');
      expect(authClient.register).not.toHaveBeenCalled();
    });

    it('rejects an invalid mobile number before calling the API', () => {
      render(<LoginPage />);
      openRegister();
      fillValidForm();
      typeInto(/Mobile Number/i, '12345');

      submitForm(/Create Account/i);

      expect(showToast).toHaveBeenCalledWith(AUTH.registrationFailedTitle, AUTH.mobileInvalid, 'warning');
      expect(authClient.register).not.toHaveBeenCalled();
    });

    it('prevents registration when mobile contains fewer than 10 digits', () => {
      render(<LoginPage />);
      openRegister();
      fillValidForm();
      typeInto(/Mobile Number/i, '987654321'); // 9 digits

      submitForm(/Create Account/i);

      expect(showToast).toHaveBeenCalledWith(AUTH.registrationFailedTitle, AUTH.mobileInvalid, 'warning');
      expect(authClient.requestOtp).not.toHaveBeenCalled();
      expect(authClient.register).not.toHaveBeenCalled();
    });

    it('prevents registration when mobile has 10 digits starting with invalid digit', () => {
      render(<LoginPage />);
      openRegister();
      fillValidForm();
      typeInto(/Mobile Number/i, '1234567890'); // starts with 1

      submitForm(/Create Account/i);

      expect(showToast).toHaveBeenCalledWith(AUTH.registrationFailedTitle, AUTH.mobileInvalid, 'warning');
      expect(authClient.requestOtp).not.toHaveBeenCalled();
      expect(authClient.register).not.toHaveBeenCalled();
    });

    it('sanitizes mobile number input to allow only 10 numeric digits', () => {
      render(<LoginPage />);
      openRegister();
      const mobileInput = screen.getByLabelText(/Mobile Number/i);

      // Typing non-numeric characters strips them
      fireEvent.change(mobileInput, { target: { value: '987abc654xyz' } });
      expect(mobileInput).toHaveValue('987654');

      // Pasting with +91 country prefix strips prefix and retains 10 digits
      fireEvent.change(mobileInput, { target: { value: '+91 98765 43210' } });
      expect(mobileInput).toHaveValue('9876543210');

      // More than 10 digits are limited to 10
      fireEvent.change(mobileInput, { target: { value: '9876543210999' } });
      expect(mobileInput).toHaveValue('9876543210');
    });

    it('rejects an invalid GSTIN before calling the API and prevents registration', () => {
      render(<LoginPage />);
      openRegister();
      fillValidForm();
      typeInto(/GST Number/i, 'INVALIDGSTIN123');

      submitForm(/Create Account/i);

      expect(showToast).toHaveBeenCalledWith(AUTH.registrationFailedTitle, AUTH.gstinInvalid, 'warning');
      expect(screen.getByText(AUTH.gstinInvalid)).toBeInTheDocument();
      expect(authClient.requestOtp).not.toHaveBeenCalled();
      expect(authClient.register).not.toHaveBeenCalled();
    });

    it('validates GSTIN on blur and clears inline error when a valid 15-character GSTIN is entered', () => {
      render(<LoginPage />);
      openRegister();
      const gstinInput = screen.getByLabelText(/GST Number/i);

      // Invalid GSTIN blurred -> inline error shown
      fireEvent.change(gstinInput, { target: { value: '27INVALID12345' } });
      fireEvent.blur(gstinInput);
      expect(screen.getByText(AUTH.gstinInvalid)).toBeInTheDocument();
      expect(gstinInput).toHaveClass('border-red-400');

      // Valid GSTIN entered (15 chars) -> inline error cleared
      fireEvent.change(gstinInput, { target: { value: '27AAAAA0000A1Z5' } });
      expect(screen.queryByText(AUTH.gstinInvalid)).not.toBeInTheDocument();
      expect(gstinInput).not.toHaveClass('border-red-400');

      // Cleared input blurred -> error cleared
      fireEvent.change(gstinInput, { target: { value: '' } });
      fireEvent.blur(gstinInput);
      expect(screen.queryByText(AUTH.gstinInvalid)).not.toBeInTheDocument();
    });

    it('auto-uppercases GSTIN and strips non-alphanumeric characters', () => {
      render(<LoginPage />);
      openRegister();
      const gstinInput = screen.getByLabelText(/GST Number/i);

      fireEvent.change(gstinInput, { target: { value: '27aaaaa-0000a!1z5' } });
      expect(gstinInput).toHaveValue('27AAAAA0000A1Z5');
    });

    it('requires every mandatory field', () => {
      render(<LoginPage />);
      openRegister();

      submitForm(/Create Account/i);

      expect(showToast).toHaveBeenCalledWith(
        AUTH.missingFieldsTitle,
        'Please fill in all mandatory fields including Company Name, GSTIN, City, State, and Pincode.',
        'warning'
      );
    });

    it('reports a duplicate account from the server', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({
        success: true,
      });
      (authClient.register as jest.Mock).mockResolvedValue({
        success: false,
        error: 'An account already exists for this email address.',
      });

      render(<LoginPage />);
      openRegister();
      fillValidForm();
      fireEvent.click(submitButton(/Create Account/i));
      await waitFor(() => {
        expect(screen.getByText(/Dual OTP Identity Verification/i)).toBeInTheDocument();
      });
      completeDualOtp();

      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith(
          AUTH.registrationFailedTitle,
          'An account already exists for this email address.',
          'warning'
        );
      });
      expect(setIsLoggedIn).not.toHaveBeenCalled();
    });

    it('rejects incomplete OTP inputs during dual OTP verification', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({
        success: true,
      });
      render(<LoginPage />);
      openRegister();
      fillValidForm();
      fireEvent.click(submitButton(/Create Account/i));

      await waitFor(() => {
        expect(screen.getByText(/Dual OTP Identity Verification/i)).toBeInTheDocument();
      });
      completeDualOtp('123', '456');

      expect(showToast).toHaveBeenCalledWith(
        'Both OTPs Required',
        'Please enter both the 6-digit Email OTP and the 6-digit Mobile SMS OTP.',
        'warning'
      );
      expect(authClient.register).not.toHaveBeenCalled();
    });

    it('navigates back to the registration form when clicking Back on dual OTP step', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({
        success: true,
      });
      render(<LoginPage />);
      openRegister();
      fillValidForm();
      fireEvent.click(submitButton(/Create Account/i));

      await waitFor(() => {
        expect(screen.getByText(/Dual OTP Identity Verification/i)).toBeInTheDocument();
      });
      fireEvent.click(screen.getByRole('button', { name: /Back/i }));
      expect(screen.getByLabelText(/Full Name/i)).toBeInTheDocument();
      expect(screen.queryByText(/Dual OTP Identity Verification/i)).not.toBeInTheDocument();
    });

    it('switches between Buyer and Vendor Partner registration forms', () => {
      render(<LoginPage />);
      openRegister();

      expect(screen.getByText('Create Buyer Account')).toBeInTheDocument();
      expect(screen.getByText('5 Free RFQs')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Vendor Partner/i }));
      expect(screen.getByText('Create Vendor Partner Account')).toBeInTheDocument();
      expect(screen.queryByText('5 Free Quotes')).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /^Buyer$/i }));
      expect(screen.getByText('Create Buyer Account')).toBeInTheDocument();
    });
  });

  it('redirects a visitor who is already signed in', () => {
    mockStore({ isLoggedIn: true, currentRole: 'vendor' });

    render(<LoginPage />);

    expect(mockReplace).toHaveBeenCalledWith(ROLE_LANDING_ROUTE.vendor);
  });

  describe('form controls', () => {
    it('does not render manual role selection buttons on sign-in and auto-detects roles', () => {
      render(<LoginPage />);

      expect(screen.queryByRole('button', { name: /^Buyer$/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Cat Manager/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Vendor Partner/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /System Admin/i })).not.toBeInTheDocument();
      expect(screen.getByLabelText(/Registered Email ID/i)).toBeInTheDocument();
    });

    it('returns to the sign-in tab from the create-account tab', () => {
      render(<LoginPage />);

      const registerTab = screen
        .getAllByRole('button', { name: /Create Account/i })
        .find((b) => b.getAttribute('type') === 'button');
      fireEvent.click(registerTab as HTMLElement);
      expect(screen.getByLabelText(/Full Name/i)).toBeInTheDocument();

      const signInTab = screen
        .getAllByRole('button', { name: /Sign In/i })
        .find((b) => b.getAttribute('type') === 'button');
      fireEvent.click(signInTab as HTMLElement);

      expect(screen.queryByLabelText(/Full Name/i)).not.toBeInTheDocument();
      expect(screen.getByLabelText(/Registered Email ID/i)).toBeInTheDocument();
    });

    it('captures an optional company name on the registration form', () => {
      render(<LoginPage />);

      const registerTab = screen
        .getAllByRole('button', { name: /Create Account/i })
        .find((b) => b.getAttribute('type') === 'button');
      fireEvent.click(registerTab as HTMLElement);

      const company = screen.getByLabelText(/Company Name/i);
      fireEvent.change(company, { target: { value: 'Test Buyer Enterprises' } });
      expect(company).toHaveValue('Test Buyer Enterprises');
    });

    it('switches between password and email OTP modes in sign-in', () => {
      render(<LoginPage />);
      const otpModeBtn = screen.getByRole('button', { name: /Email OTP/i });
      fireEvent.click(otpModeBtn);
      const passwordModeBtn = screen.getByRole('button', { name: /Password/i });
      fireEvent.click(passwordModeBtn);
      expect(screen.getByLabelText(/^Password$/i)).toBeInTheDocument();
    });

    it('resends OTP during login verification', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({
        success: true,
        message: 'OTP sent',
        delivery: { email: 'sent', sms: 'sent' },
      });

      render(<LoginPage />);
      fireEvent.click(screen.getByRole('button', { name: /Email OTP/i }));
      typeInto(/Registered Email ID/i, 'buyer@example.com');
      typeInto(/Registered Mobile Number/i, '9876543210');
      submitForm(/Request Login OTP/i);

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Resend OTP/i })).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Resend OTP/i }));
      await waitFor(() => {
        expect(authClient.requestOtp).toHaveBeenCalledTimes(2);
      });
    });

    it('handles resend OTP error during login', async () => {
      (authClient.requestOtp as jest.Mock)
        .mockResolvedValueOnce({
          success: true,
          message: 'OTP sent',
        })
        .mockResolvedValueOnce({
          success: false,
          error: 'Rate limit exceeded',
        });

      render(<LoginPage />);
      fireEvent.click(screen.getByRole('button', { name: /Email OTP/i }));
      typeInto(/Registered Email ID/i, 'buyer@example.com');
      typeInto(/Registered Mobile Number/i, '9876543210');
      submitForm(/Request Login OTP/i);

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Resend OTP/i })).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Resend OTP/i }));
      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith(
          AUTH.otpRequestFailedTitle,
          `Rate limit exceeded ${AUTH.otpSendFailureGuidance}`,
          'warning'
        );
      });
    });

    it('resends verification codes during dual OTP registration', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({
        success: true,
        message: 'Verification OTP dispatched',
        delivery: { email: 'sent', sms: 'sent' },
      });

      render(<LoginPage />);
      openRegister();
      fillValidForm();
      submitForm(/Create Account/i);

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Resend Verification Codes/i })).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Resend Verification Codes/i }));
      await waitFor(() => {
        expect(authClient.requestOtp).toHaveBeenCalledTimes(2);
      });
    });

    it('handles error when resending verification codes during registration', async () => {
      (authClient.requestOtp as jest.Mock)
        .mockResolvedValueOnce({
          success: true,
          message: 'Verification OTP dispatched',
        })
        .mockResolvedValueOnce({
          success: false,
          error: 'Rate limit reached for SMS gateway',
        });

      render(<LoginPage />);
      openRegister();
      fillValidForm();
      submitForm(/Create Account/i);

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Resend Verification Codes/i })).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Resend Verification Codes/i }));
      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith(
          AUTH.registrationFailedTitle,
          `Rate limit reached for SMS gateway ${AUTH.otpSendFailureGuidance}`,
          'warning'
        );
      });
    });

    it('completes dual OTP verification and account creation for buyer', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({
        success: true,
      });
      (authClient.register as jest.Mock).mockResolvedValue({
        success: true,
        user: { ...BUYER_SESSION, role: 'buyer' },
      });

      render(<LoginPage />);
      openRegister();
      fillValidForm();
      submitForm(/Create Account/i);

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Verify & Activate Account/i })).toBeInTheDocument();
      });

      const emailOtpInput = screen.getByPlaceholderText(/6-digit Email OTP/i);
      const mobileOtpInput = screen.getByPlaceholderText(/6-digit Mobile OTP/i);
      fireEvent.change(emailOtpInput, { target: { value: '123456' } });
      fireEvent.change(mobileOtpInput, { target: { value: '654321' } });

      fireEvent.click(screen.getByRole('button', { name: /Verify & Activate Account/i }));

      await waitFor(() => {
        expect(authClient.register).toHaveBeenCalledWith(expect.objectContaining({
          streetAddress: expect.any(String),
          registeredAddress: expect.any(String),
          gstNumber: expect.any(String),
          panNumber: expect.any(String),
        }));
        expect(addBuyerAccount).toHaveBeenCalledWith(expect.objectContaining({
          streetAddress: expect.any(String),
          registeredAddress: expect.any(String),
        }));
        expect(setIsLoggedIn).toHaveBeenCalledWith(true);
      });
    });

    it('handles registration failure during dual OTP completion', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({
        success: true,
      });
      (authClient.register as jest.Mock).mockResolvedValue({
        success: false,
        error: 'Invalid or expired OTP code',
      });

      render(<LoginPage />);
      openRegister();
      fillValidForm();
      submitForm(/Create Account/i);

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Verify & Activate Account/i })).toBeInTheDocument();
      });

      const emailOtpInput = screen.getByPlaceholderText(/6-digit Email OTP/i);
      const mobileOtpInput = screen.getByPlaceholderText(/6-digit Mobile OTP/i);
      fireEvent.change(emailOtpInput, { target: { value: '123456' } });
      fireEvent.change(mobileOtpInput, { target: { value: '654321' } });

      fireEvent.click(screen.getByRole('button', { name: /Verify & Activate Account/i }));

      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith(
          AUTH.registrationFailedTitle,
          'Invalid or expired OTP code',
          'warning'
        );
      });
    });

    it('shows account verification warning banner for unverified auto-registered buyer and switches to Password tab preserving email', async () => {
      (authClient.requestOtp as jest.Mock).mockResolvedValue({
        success: false,
        code: 'ACCOUNT_VERIFICATION_REQUIRED',
        requiresVerification: true,
        error: 'Please verify your account first.',
      });

      render(<LoginPage />);
      fireEvent.click(screen.getByRole('button', { name: 'Email OTP' }));

      const emailInput = screen.getByLabelText(/Registered Email ID/i);
      const mobileInput = screen.getByLabelText(/Registered Mobile Number/i);
      fireEvent.change(emailInput, { target: { value: 'unverified.buyer@company.com' } });
      fireEvent.change(mobileInput, { target: { value: '9876543210' } });

      fireEvent.click(screen.getByRole('button', { name: /Request Login OTP/i }));

      await waitFor(() => {
        expect(screen.getByText(AUTH.accountVerificationRequiredTitle)).toBeInTheDocument();
        expect(screen.getByText(AUTH.accountVerificationRequiredMessage)).toBeInTheDocument();
      });
      expect(showToast).not.toHaveBeenCalled();

      // Editing email clears the warning banner
      fireEvent.change(screen.getByLabelText(/Registered Email ID/i), {
        target: { value: 'another.buyer@company.com' },
      });
      expect(screen.queryByText(AUTH.accountVerificationRequiredTitle)).not.toBeInTheDocument();

      // Trigger banner again, then switch to Password tab preserving email
      fireEvent.click(screen.getByRole('button', { name: /Request Login OTP/i }));
      await waitFor(() => {
        expect(screen.getByText(AUTH.accountVerificationRequiredTitle)).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: AUTH.switchToPasswordLogin }));
      expect(screen.queryByText(AUTH.accountVerificationRequiredTitle)).not.toBeInTheDocument();
      expect(screen.getByPlaceholderText(AUTH.fieldPlaceholders.password)).toBeInTheDocument();
      expect((screen.getByLabelText(/Registered Email ID/i) as HTMLInputElement).value).toBe(
        'another.buyer@company.com'
      );
    });

    it('trims leading and trailing spaces from pasted credentials before password sign-in', async () => {
      (authClient.loginWithPassword as jest.Mock).mockResolvedValue({
        success: true,
        user: {
          id: 'v-1',
          email: 'vendor@supplier.com',
          role: 'vendor',
          name: 'Supplier Contact',
          passwordChangeRequired: true,
        },
      });

      render(<LoginPage />);

      fireEvent.change(screen.getByLabelText(/Registered Email ID/i), {
        target: { value: '  vendor@supplier.com  ' },
      });
      fireEvent.change(screen.getByLabelText(/Registered Mobile Number/i), {
        target: { value: ' 9876543210 ' },
      });
      fireEvent.change(screen.getByPlaceholderText(AUTH.fieldPlaceholders.password), {
        target: { value: '  TempPass#123  ' },
      });

      fireEvent.submit(screen.getByPlaceholderText(AUTH.fieldPlaceholders.password).closest('form') as HTMLFormElement);

      await waitFor(() => {
        expect(authClient.loginWithPassword).toHaveBeenCalledWith(
          'vendor@supplier.com',
          'TempPass#123',
          '9876543210'
        );
      });
    });

    it('rejects a whitespace-only password on sign-in', async () => {
      render(<LoginPage />);

      fireEvent.change(screen.getByLabelText(/Registered Email ID/i), {
        target: { value: 'vendor@supplier.com' },
      });
      fireEvent.change(screen.getByLabelText(/Registered Mobile Number/i), {
        target: { value: '9876543210' },
      });
      fireEvent.change(screen.getByPlaceholderText(AUTH.fieldPlaceholders.password), {
        target: { value: '   ' },
      });

      fireEvent.submit(screen.getByPlaceholderText(AUTH.fieldPlaceholders.password).closest('form') as HTMLFormElement);

      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith(
          AUTH.missingFieldsTitle,
          AUTH.loginFieldsRequired,
          'warning'
        );
      });
      expect(authClient.loginWithPassword).not.toHaveBeenCalled();
    });

    it('trims email/password on paste and blur and preserves all 10 mobile digits when pasting with leading spaces', async () => {
      (authClient.loginWithPassword as jest.Mock).mockResolvedValue({
        success: true,
        user: { id: 'v1', email: 'setose4673@knyda.com', role: 'vendor' },
      });

      render(<LoginPage />);

      const emailInput = screen.getByLabelText(/Registered Email ID/i) as HTMLInputElement;
      const mobileInput = screen.getByLabelText(/Registered Mobile Number/i) as HTMLInputElement;
      const passwordInput = screen.getByPlaceholderText(AUTH.fieldPlaceholders.password) as HTMLInputElement;

      fireEvent.paste(emailInput, { clipboardData: { getData: () => '  setose4673@knyda.com  ' } });
      expect(emailInput.value).toBe('setose4673@knyda.com');

      fireEvent.paste(mobileInput, { clipboardData: { getData: () => ' 9381877098 ' } });
      expect(mobileInput.value).toBe('9381877098');

      fireEvent.paste(passwordInput, { clipboardData: { getData: () => '  udjHr#7a!v75  ' } });
      expect(passwordInput.value).toBe('udjHr#7a!v75');

      fireEvent.change(emailInput, { target: { value: '  setose4673@knyda.com  ' } });
      fireEvent.blur(emailInput);
      expect(emailInput.value).toBe('setose4673@knyda.com');

      fireEvent.change(passwordInput, { target: { value: '  udjHr#7a!v75  ' } });
      fireEvent.blur(passwordInput);
      expect(passwordInput.value).toBe('udjHr#7a!v75');

      fireEvent.submit(passwordInput.closest('form') as HTMLFormElement);

      await waitFor(() => {
        expect(authClient.loginWithPassword).toHaveBeenCalledWith(
          'setose4673@knyda.com',
          'udjHr#7a!v75',
          '9381877098'
        );
      });

      // Also verify OTP tab & Create Account tab paste/blur trimming and mobile 10-digit preservation
      fireEvent.click(screen.getByRole('button', { name: 'Email OTP' }));
      const otpEmail = screen.getByLabelText(/Registered Email ID/i) as HTMLInputElement;
      const otpMobile = screen.getByLabelText(/Registered Mobile Number/i) as HTMLInputElement;
      fireEvent.change(otpEmail, { target: { value: '' } });
      fireEvent.paste(otpEmail, { clipboardData: { getData: () => '  otp@knyda.com  ' } });
      expect(otpEmail.value).toBe('otp@knyda.com');
      fireEvent.change(otpEmail, { target: { value: '  otp2@knyda.com  ' } });
      fireEvent.blur(otpEmail);
      expect(otpEmail.value).toBe('otp2@knyda.com');
      fireEvent.change(otpMobile, { target: { value: '' } });
      fireEvent.paste(otpMobile, { clipboardData: { getData: () => ' 9381877098 ' } });
      expect(otpMobile.value).toBe('9381877098');

      fireEvent.click(screen.getByRole('button', { name: /Create Account/i }));
      const regEmail = screen.getByPlaceholderText(AUTH.fieldPlaceholders.corporateEmail) as HTMLInputElement;
      const regMobile = screen.getByPlaceholderText(AUTH.fieldPlaceholders.mobileNumber) as HTMLInputElement;
      const regPass = screen.getByLabelText(/^Password$/i) as HTMLInputElement;
      fireEvent.paste(regEmail, { clipboardData: { getData: () => '  reg@knyda.com  ' } });
      expect(regEmail.value).toBe('reg@knyda.com');
      fireEvent.change(regEmail, { target: { value: '  reg2@knyda.com  ' } });
      fireEvent.blur(regEmail);
      expect(regEmail.value).toBe('reg2@knyda.com');
      fireEvent.paste(regMobile, { clipboardData: { getData: () => ' 9381877098 ' } });
      expect(regMobile.value).toBe('9381877098');
      fireEvent.paste(regPass, { clipboardData: { getData: () => '  StrongPass123!  ' } });
      expect(regPass.value).toBe('StrongPass123!');
      fireEvent.change(regPass, { target: { value: '  StrongPass456!  ' } });
      fireEvent.blur(regPass);
      expect(regPass.value).toBe('StrongPass456!');
    });
  });
});

