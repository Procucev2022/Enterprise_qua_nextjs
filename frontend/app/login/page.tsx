'use client';

import React, { useEffect, useLayoutEffect, useState, useRef, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useApp, clearSessionCache } from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { OTP_CODE_LENGTH, OTP_EXPIRY_MINUTES, ROLE_LANDING_ROUTE } from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import {
  FORM_SCHEMAS,
  INDIAN_MOBILE_PATTERN,
  EXACT_10_DIGIT_MOBILE_PATTERN,
  mergePastedInputText,
  sanitize10DigitMobile,
  GSTIN_PATTERN,
  derivePanFromGstin,
  validateFormData,
  validatePincode,
  PostOfficeDetail,
  PINCODE_PATTERN,
  isDummyPincode,
} from '@/lib/validationSchemas';
import PasswordInput from '@/app/components/PasswordInput';
import type { OtpDeliveryReport, UserSession } from '@/lib/types';
import {
  Building2,
  Truck,
  Mail,
  Phone,
  ArrowRight,
  Zap,
  Layers,
  ShieldCheck,
  Users,
  RotateCcw,
  FileText,
  CheckCircle2,
  AlertCircle,
  Loader2,
} from 'lucide-react';

const AUTH = UI_STRINGS.auth;
const MIN_PASSWORD_LENGTH = 8;
/** Inline so it always wins over any global input padding rule. */
const ICON_PAD: React.CSSProperties = { paddingLeft: 40 };

function sanitizeRedirect(url: string | null | undefined): string {
  if (!url || typeof url !== 'string' || !url.startsWith('/')) return '';
  if (url === '/buyer/rfqs' || url.startsWith('/buyer/rfqs?')) {
    return url.replace('/buyer/rfqs', '/buyer/rfq-summary');
  }
  return url;
}

/**
 * Severity for an OTP request toast. A channel the server reports as failed is a
 * warning and a channel still in flight is informational, so a partial result is
 * never shown as a clean success.
 */
function otpToastType(delivery?: OtpDeliveryReport): 'success' | 'info' | 'warning' {
  const channels = [delivery?.email, delivery?.sms];
  if (channels.includes('failed')) return 'warning';
  if (channels.includes('pending')) return 'info';
  return 'success';
}

/** Steps shown in the "Automated from PR to Comparison" strip. */
const PIPELINE_STEPS = [
  { n: 1, title: 'Purchase Requisition', sub: 'Raised by your team' },
  { n: 2, title: 'RFQ to Vendors', sub: 'Triggered from one email' },
  { n: 3, title: 'Quotes Captured', sub: 'OCR from vendor emails' },
  { n: 4, title: 'Comparison', sub: 'Ready to review', highlight: true },
];

function LoginPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const hookRedirect = searchParams?.get('redirect') || searchParams?.get('returnUrl');
  let windowRedirect: string | null = null;
  if (typeof window !== 'undefined' && window.location?.search) {
    try {
      const sp = new URLSearchParams(window.location.search);
      windowRedirect = sp.get('redirect') || sp.get('returnUrl');
    } catch {
      windowRedirect = null;
    }
  }
  const redirectParam = sanitizeRedirect(hookRedirect || windowRedirect);
  const {
    isLoggedIn,
    currentRole,
    currentUserSession,
    setCurrentRole,
    setIsLoggedIn,
    setCurrentUserSession,
    showToast,
    setInitialSetupModalOpen,
    addBuyerAccount,
    refreshFromDB,
  } = useApp();

  // ── Measure the real header height so the page fills exactly the remaining viewport ──
  const [headerH, setHeaderH] = useState(74);

  useLayoutEffect(() => {
    const measure = () => {
      // Change this selector if your header is not a <header> tag (e.g. '[data-app-header]').
      const h = document.querySelector('header')?.getBoundingClientRect().height;
      if (h) setHeaderH(Math.round(h));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  const [authTab, setAuthTab] = useState<'login' | 'register'>('login');
  const [submitting, setSubmitting] = useState(false);

  // Credentials are authenticated server-side; email is pre-filled only if explicitly supplied via deep-link (e.g. from WhatsApp/SMS alerts).
  const emailQuery = searchParams?.get('email') || (typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('email') : null);
  const emailFromRedirect = (() => {
    try {
      if (redirectParam && redirectParam.includes('email=')) {
        const qIdx = redirectParam.indexOf('?');
        if (qIdx !== -1) {
          const sp = new URLSearchParams(redirectParam.slice(qIdx));
          return sp.get('email');
        }
      }
    } catch { }
    return null;
  })();
  const initialEmail = (emailQuery || emailFromRedirect || '').trim();

  const [loginEmail, setLoginEmail] = useState(initialEmail);

  useEffect(() => {
    if (initialEmail && !loginEmail) {
      setLoginEmail(initialEmail);
    }
  }, [initialEmail, loginEmail]);

  const [loginMobile, setLoginMobile] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  // Single Sign In tab's auth method switcher, used identically by every role —
  // the role comes from the account record after authentication.
  const [loginAuthMode, setLoginAuthMode] = useState<'password' | 'email_otp'>('password');
  const [loginOtpSent, setLoginOtpSent] = useState(false);
  const [loginOtpDelivery, setLoginOtpDelivery] = useState<OtpDeliveryReport | null>(null);
  const [loginOtpInput, setLoginOtpInput] = useState('');
  const [otpVerificationWarning, setOtpVerificationWarning] = useState(false);

  const [regName, setRegName] = useState('');
  const [regOrgName, setRegOrgName] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [regMobile, setRegMobile] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regGstin, setRegGstin] = useState('');
  const [regGstinError, setRegGstinError] = useState<string | null>(null);
  const [regCity, setRegCity] = useState('');
  const [regState, setRegState] = useState('');
  const [regStreet, setRegStreet] = useState('');
  const [regPincode, setRegPincode] = useState('');
  const [regPincodeError, setRegPincodeError] = useState<string | null>(null);
  const [regPincodeValidating, setRegPincodeValidating] = useState(false);
  const [regPincodePostOffices, setRegPincodePostOffices] = useState<PostOfficeDetail[]>([]);
  const regPincodeDebounceRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    const raw = regPincode.trim();
    if (regPincodeDebounceRef.current) clearTimeout(regPincodeDebounceRef.current);
    if (!raw) {
      setRegPincodeError(null);
      setRegPincodeValidating(false);
      setRegPincodePostOffices([]);
      return;
    }
    if (isDummyPincode(raw)) {
      setRegPincodeError('Invalid or dummy PIN code');
      setRegPincodeValidating(false);
      setRegPincodePostOffices([]);
      return;
    }
    if (raw.length >= 3 && !PINCODE_PATTERN.test(raw)) {
      setRegPincodeError('Invalid PIN code format');
      setRegPincodeValidating(false);
      setRegPincodePostOffices([]);
      return;
    }
    if (/^\d{6}$/.test(raw)) {
      setRegPincodeValidating(true);
      regPincodeDebounceRef.current = setTimeout(async () => {
        try {
          const res = await validatePincode(raw);
          if (!res.isValid) {
            setRegPincodeError(res.message || 'Invalid PIN code');
            setRegPincodePostOffices([]);
          } else {
            setRegPincodeError(null);
            const pos = res.postOffices || [];
            setRegPincodePostOffices(pos);
            if (pos.length > 0) {
              const primaryPo = pos[0];
              const matchedCity = primaryPo.District || primaryPo.Division || primaryPo.Name || '';
              const matchedState = primaryPo.State || '';
              if (matchedCity) setRegCity(matchedCity);
              if (matchedState) setRegState(matchedState);
            }
          }
        } catch {
          setRegPincodeError(null);
        } finally {
          setRegPincodeValidating(false);
        }
      }, 350);
    } else {
      setRegPincodeError(null);
      setRegPincodeValidating(false);
      setRegPincodePostOffices([]);
    }
  }, [regPincode]);
  const [selectedRegRole, setSelectedRegRole] = useState<'buyer' | 'vendor'>('buyer');
  const [regStep, setRegStep] = useState<'form' | 'dual_otp'>('form');
  const [regEmailOtp, setRegEmailOtp] = useState('');
  const [regMobileOtp, setRegMobileOtp] = useState('');

  // Someone already signed in should not sit on the sign-in screen.
  useEffect(() => {
    if (isLoggedIn) {
      const targetRoute =
        redirectParam && redirectParam.startsWith('/')
          ? redirectParam
          : ROLE_LANDING_ROUTE[currentRole] || ROLE_LANDING_ROUTE.buyer;

      const destination =
        currentUserSession?.role === 'vendor' && currentUserSession.passwordChangeRequired
          ? (redirectParam ? `/vendor-first-login?redirect=${encodeURIComponent(targetRoute)}` : '/vendor-first-login')
          : currentUserSession?.role === 'buyer' && (currentUserSession.passwordChangeRequired || currentUserSession.onboardingRequired)
            ? (redirectParam ? `/buyer-first-login?redirect=${encodeURIComponent(targetRoute)}` : '/buyer-first-login')
            : targetRoute;
      router.replace(destination);
    }
  }, [isLoggedIn, currentRole, currentUserSession, router, redirectParam]);

  /**
   * Commit a verified session and route to the landing screen for its role.
   * The role always comes from the account record, never the UI selection.
   */
  const establishSession = (user: UserSession) => {
    clearSessionCache();
    setCurrentUserSession(user);
    setIsLoggedIn(true);
    setCurrentRole(user.role);
    const requiresFirstLoginOnboarding =
      (user.role === 'vendor' && Boolean(user.passwordChangeRequired)) ||
      (user.role === 'buyer' && Boolean(user.passwordChangeRequired || user.onboardingRequired));
    // Deduped in store.tsx via dedupeRequest('bootstrap') so it coalesces with WorkspaceShell.
    // Skip while mandatory first-login onboarding is active so /api/bootstrap is not fetched prematurely.
    if (!requiresFirstLoginOnboarding && typeof refreshFromDB === 'function') {
      void refreshFromDB();
    }
    showToast(
      AUTH.welcomeBackTitle,
      formatString(AUTH.signedInAs, {
        userName: user.name,
        userRole: user.role,
        orgName: user.orgName || '',
      }),
      'success'
    );
    const targetRoute =
      redirectParam && redirectParam.startsWith('/')
        ? redirectParam
        : ROLE_LANDING_ROUTE[user.role] || ROLE_LANDING_ROUTE.buyer;

    router.replace(
      user.role === 'vendor' && user.passwordChangeRequired
        ? (redirectParam ? `/vendor-first-login?redirect=${encodeURIComponent(targetRoute)}` : '/vendor-first-login')
        : user.role === 'buyer' && (user.passwordChangeRequired || user.onboardingRequired)
          ? (redirectParam ? `/buyer-first-login?redirect=${encodeURIComponent(targetRoute)}` : '/buyer-first-login')
          : targetRoute
    );
  };

  const fail = (title: string, error?: string) => showToast(title, error || AUTH.serverErrorFallback, 'warning');

  /** A failed OTP request: the server's reason, then what the user can do about it. */
  const failOtpRequest = (title: string, error?: string) =>
    showToast(title, `${error || AUTH.serverErrorFallback} ${AUTH.otpSendFailureGuidance}`, 'warning');

  /** Fallback text for an OTP request that the server answered without a message. */
  const otpDispatchFallback = (email: string) =>
    formatString(AUTH.otpDispatched, {
      email,
      codeLength: OTP_CODE_LENGTH,
      expiryMinutes: OTP_EXPIRY_MINUTES,
    });

  // ── Password sign-in (all roles) ───────────────────────────────────────────
  const handlePasswordLogin = async (e: React.FormEvent) => {
    e.preventDefault();

    const email = loginEmail.trim();
    const rawMobile = loginMobile.trim();
    const mobile = rawMobile.replace(/\D/g, '');
    const password = loginPassword.trim();

    if (!email || !mobile || !password) {
      showToast(AUTH.missingFieldsTitle, AUTH.loginFieldsRequired, 'warning');
      return;
    }

    if (mobile.length !== 10 || !EXACT_10_DIGIT_MOBILE_PATTERN.test(mobile)) {
      showToast(AUTH.signInFailedTitle, AUTH.mobileInvalid, 'warning');
      return;
    }

    const { isValid, fieldErrors } = validateFormData(FORM_SCHEMAS.loginForm, {
      email,
      mobile,
      password,
    });
    if (!isValid) {
      showToast(AUTH.signInFailedTitle, Object.values(fieldErrors)[0], 'warning');
      return;
    }

    setSubmitting(true);
    try {
      const response = await authClient.loginWithPassword(email.toLowerCase(), password, mobile);
      if (response.success && response.user) {
        if (response.user.role === 'buyer' && typeof window !== 'undefined') {
          const dismissKey = `procucev_profile_completion_dismissed_${String(response.user.id || response.user.email || 'buyer').toLowerCase()}`;
          sessionStorage.removeItem(dismissKey);
        }
        if (response.user.role === 'buyer' && !response.user.vendorMasterUploaded && !redirectParam) {
          if (typeof window !== 'undefined') sessionStorage.setItem('procucev_initial_setup_auto_open', '1');
          setInitialSetupModalOpen(true);
        }
        establishSession(response.user);
      } else {
        fail(AUTH.signInFailedTitle, response.error);
      }
    } finally {
      setSubmitting(false);
    }
  };

  // ── Email OTP sign-in ──────────────────────────────────────────────────────
  const handleRequestOtp = async (e: React.FormEvent) => {
    e.preventDefault();

    const rawMobile = loginMobile.trim();
    const mobile = rawMobile.replace(/\D/g, '');

    if (!loginEmail.trim() || !mobile) {
      showToast(AUTH.missingFieldsTitle, AUTH.emailAndMobileRequired, 'warning');
      return;
    }
    if (mobile.length !== 10 || !EXACT_10_DIGIT_MOBILE_PATTERN.test(mobile)) {
      showToast(AUTH.otpRequestFailedTitle, AUTH.mobileInvalid, 'warning');
      return;
    }

    setOtpVerificationWarning(false);
    setSubmitting(true);
    try {
      const email = loginEmail.trim().toLowerCase();
      const response = await authClient.requestOtp(email, mobile);
      if (!response.success) {
        if (response.code === 'ACCOUNT_VERIFICATION_REQUIRED' || response.requiresVerification === true) {
          setOtpVerificationWarning(true);
          return;
        }
        failOtpRequest(AUTH.otpRequestFailedTitle, response.error);
        return;
      }
      // The code is never filled in or shown here. The user types the one that arrives.
      setLoginOtpInput('');
      setLoginOtpDelivery(response.delivery || null);
      setLoginOtpSent(true);
      showToast(
        AUTH.otpRequestedTitle,
        response.message || otpDispatchFallback(email),
        otpToastType(response.delivery)
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendLoginOtp = async () => {
    if (submitting) return;
    const email = loginEmail.trim().toLowerCase();
    const mobile = loginMobile.trim().replace(/\D/g, '');
    if (!email || !mobile || mobile.length !== 10 || !EXACT_10_DIGIT_MOBILE_PATTERN.test(mobile)) {
      showToast(AUTH.missingFieldsTitle, AUTH.emailAndMobileRequired, 'warning');
      return;
    }
    setSubmitting(true);
    try {
      const response = await authClient.requestOtp(email, mobile);
      if (!response.success) {
        failOtpRequest(AUTH.otpRequestFailedTitle, response.error);
        return;
      }
      setLoginOtpDelivery(response.delivery || null);
      showToast(
        AUTH.otpRequestedTitle,
        response.message || otpDispatchFallback(email),
        otpToastType(response.delivery)
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();

    if (loginOtpInput.trim().length !== OTP_CODE_LENGTH) {
      showToast(AUTH.otpInvalidTitle, AUTH.otpRequired, 'warning');
      return;
    }

    const rawMobile = loginMobile.trim();
    const mobile = rawMobile.replace(/[\s\-()]/g, '');

    setSubmitting(true);
    try {
      const response = await authClient.verifyOtp(
        loginEmail.trim().toLowerCase(),
        loginOtpInput.trim(),
        mobile
      );
      if (response.success && response.user) {
        if (response.user.role === 'buyer' && typeof window !== 'undefined') {
          const dismissKey = `procucev_profile_completion_dismissed_${String(response.user.id || response.user.email || 'buyer').toLowerCase()}`;
          sessionStorage.removeItem(dismissKey);
        }
        if (response.user.role === 'buyer' && !response.user.vendorMasterUploaded && !redirectParam) {
          if (typeof window !== 'undefined') sessionStorage.setItem('procucev_initial_setup_auto_open', '1');
          setInitialSetupModalOpen(true);
        }
        establishSession(response.user);
      } else {
        fail(AUTH.otpInvalidTitle, response.error);
      }
    } finally {
      setSubmitting(false);
    }
  };

  // ── Registration: Step 1 Validate details & request OTPs ──────────────────
  const handleInitiateRegister = async (e: React.FormEvent) => {
    e.preventDefault();

    const rawMobile = regMobile.trim();
    const mobile = rawMobile.replace(/\D/g, '');
    const password = regPassword.trim();
    const cleanGstin = regGstin.trim().toUpperCase();

    if (
      !regName.trim() ||
      !regOrgName.trim() ||
      !regEmail.trim() ||
      !mobile ||
      !password ||
      !cleanGstin ||
      !regCity.trim() ||
      !regState.trim() ||
      !regPincode.trim()
    ) {
      showToast(AUTH.missingFieldsTitle, 'Please fill in all mandatory fields including Company Name, GSTIN, City, State, and Pincode.', 'warning');
      return;
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      showToast(AUTH.registrationFailedTitle, AUTH.passwordTooShort, 'warning');
      return;
    }
    if (mobile.length !== 10 || !EXACT_10_DIGIT_MOBILE_PATTERN.test(mobile)) {
      showToast(AUTH.registrationFailedTitle, AUTH.mobileInvalid, 'warning');
      return;
    }
    if (!GSTIN_PATTERN.test(cleanGstin)) {
      setRegGstinError(AUTH.gstinInvalid);
      showToast(AUTH.registrationFailedTitle, AUTH.gstinInvalid, 'warning');
      return;
    }
    if (!/^[1-9][0-9]{5}$/.test(regPincode.trim())) {
      showToast(AUTH.registrationFailedTitle, 'PIN Code must be 6 digits and cannot start with 0.', 'warning');
      return;
    }
    if (regPincodeError) {
      showToast(AUTH.registrationFailedTitle, regPincodeError, 'warning');
      return;
    }

    setSubmitting(true);
    try {
      const email = regEmail.trim().toLowerCase();
      const response = await authClient.requestOtp(email, mobile, selectedRegRole, true);

      if (!response.success) {
        failOtpRequest(AUTH.registrationFailedTitle, response.error);
        return;
      }

      setRegStep('dual_otp');
      setRegEmailOtp('');
      setRegMobileOtp('');
      showToast(
        AUTH.registrationCodesTitle,
        response.message || formatString(AUTH.registrationCodesFallback, { email, mobile }),
        otpToastType(response.delivery)
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendRegOtp = async () => {
    if (submitting) return;
    const email = regEmail.trim().toLowerCase();
    const mobile = regMobile.trim().replace(/\D/g, '');
    if (!email || !mobile || mobile.length !== 10 || !EXACT_10_DIGIT_MOBILE_PATTERN.test(mobile)) {
      showToast(AUTH.missingFieldsTitle, AUTH.registrationFieldsRequired, 'warning');
      return;
    }
    setSubmitting(true);
    try {
      const response = await authClient.requestOtp(email, mobile, selectedRegRole, true);
      if (!response.success) {
        failOtpRequest(AUTH.registrationFailedTitle, response.error);
        return;
      }
      showToast(
        AUTH.registrationCodesTitle,
        response.message || formatString(AUTH.registrationCodesFallback, { email, mobile }),
        otpToastType(response.delivery)
      );
    } finally {
      setSubmitting(false);
    }
  };

  // ── Registration: Step 2 Verify Both Email OTP & Mobile OTP and create account ──────────
  const handleVerifyAndCompleteRegistration = async (e: React.FormEvent) => {
    e.preventDefault();

    const emailOtp = regEmailOtp.trim();
    const mobileOtp = regMobileOtp.trim();

    if (emailOtp.length !== OTP_CODE_LENGTH || mobileOtp.length !== OTP_CODE_LENGTH) {
      showToast(AUTH.bothOtpsRequiredTitle, AUTH.bothOtpsRequiredMessage, 'warning');
      return;
    }

    setSubmitting(true);
    try {
      const email = regEmail.trim().toLowerCase();
      const cleanGstin = regGstin.trim().toUpperCase();
      const derivedPan = derivePanFromGstin(cleanGstin);
      const cleanCity = regCity.trim();
      const cleanState = regState.trim();
      const cleanStreet = regStreet.trim();
      const cleanPincode = regPincode.trim();
      const resolvedStreet = cleanStreet || (cleanCity && cleanState ? `${cleanCity}, ${cleanState}` : cleanCity);
      const plantLocation = `${cleanCity}, ${cleanState} (${cleanPincode})`;

      const response = await authClient.register({
        name: regName.trim(),
        email,
        password: regPassword.trim(),
        mobile: regMobile.trim(),
        role: selectedRegRole,
        orgName: regOrgName.trim() || regName.trim(),
        street: resolvedStreet,
        streetAddress: resolvedStreet,
        address: resolvedStreet,
        registeredAddress: resolvedStreet,
        city: cleanCity,
        state: cleanState,
        pincode: cleanPincode,
        country: 'India',
        gstin: cleanGstin,
        gstNumber: cleanGstin,
        pan: derivedPan,
        panNumber: derivedPan,
        emailOtp,
        mobileOtp,
        code: mobileOtp || emailOtp,
      });

      if (!response.success || !response.user) {
        fail(AUTH.registrationFailedTitle, response.error);
        return;
      }

      if (selectedRegRole === 'buyer') {
        await Promise.resolve(
          addBuyerAccount({
            userId: response.user.id || undefined,
            organizationId: response.user.orgId || undefined,
            organizationName: regOrgName.trim() || response.user.orgName || regName.trim(),
            brandName: regOrgName.trim() || regName.trim(),
            corporateEmail: email,
            contactPerson: regName.trim(),
            mobileNumber: regMobile.trim(),
            gstin: cleanGstin,
            gstNumber: cleanGstin,
            pan: derivedPan,
            panNumber: derivedPan,
            street: resolvedStreet,
            streetAddress: resolvedStreet,
            address1: resolvedStreet,
            address: resolvedStreet,
            registeredAddress: resolvedStreet,
            city: cleanCity,
            state: cleanState,
            pincode: cleanPincode,
            zip_code: cleanPincode,
            zipCode: cleanPincode,
            country: 'India',
            primaryPlantLocation: plantLocation,
            // Not asked at registration, so it is sent empty rather than a guessed sector.
            industrySector: '',
            sourcingMode: 'mode_2',
            subscriptionPlan: 'free_trial',
            remainingFreeRFQs: 5,
            accountSource: 'web_registration',
            status: 'ACTIVE_VERIFIED',
            supportedMajorCategories: [],
            supportedMinorCategories: [],
            totalRFQsCreated: 0,
            totalSpend: '₹0',
          })
        );

        // The plan and free-RFQ balance come from the stored account record, which the
        // store syncs into state. The page does not write its own values here.
        setInitialSetupModalOpen(true);
      }

      showToast(
        AUTH.registrationSuccessTitle,
        formatString(AUTH.registrationSuccessMessage, { email }),
        'success'
      );
      establishSession(response.user);
    } finally {
      setSubmitting(false);
    }
  };

  // ── Shared style tokens (fixed, comfortable spacing: no more dvh-squeezed paddings) ──
  const fieldLabel =
    'block text-[11px] font-bold text-[#1E293B] dark:text-gray-300 uppercase tracking-wider mb-1.5';
  const inputBase =
    'text-sm border border-slate-200 dark:border-gray-700 rounded-xl w-full text-slate-800 dark:text-white bg-white dark:bg-gray-800 placeholder:text-slate-400 dark:placeholder:text-gray-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-[#1D5BD8] transition-all';
  const fieldInput = `${inputBase} px-3.5 py-[clamp(6px,1.2dvh,10px)]`;
  const iconFieldInput = `${inputBase} pl-9 pr-3 py-[clamp(6px,1.2dvh,10px)]`;
  const plainInput = `${inputBase} px-3.5 py-[clamp(6px,1.2dvh,10px)]`;
  const otpInput = `${inputBase} px-3.5 py-[clamp(6px,1.2dvh,10px)] font-mono font-bold tracking-widest text-center`;
  const otpIconInput = `${inputBase} pl-9 pr-9 py-[clamp(6px,1.2dvh,10px)] font-mono font-bold tracking-widest text-center`;
  const primaryBtn =
    'w-full text-sm font-bold py-[clamp(8px,1.4dvh,12px)] px-4 rounded-xl text-white bg-gradient-to-r from-[#1546A5] to-[#2468DC] hover:brightness-110 shadow-md shadow-blue-700/20 flex items-center justify-center gap-2 disabled:opacity-60 disabled:cursor-not-allowed transition-all';
  const iconClass = 'absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none';
  const helperText = 'text-[11px] leading-snug text-slate-500 dark:text-gray-400 italic block mt-1.5';

  const otpModeActive = loginAuthMode === 'email_otp';
  const smsFallbackOnly = loginOtpDelivery?.email === 'failed' && loginOtpDelivery?.sms === 'sent';

  const tabClass = (active: boolean) =>
    `pb-2.5 -mb-px text-sm sm:text-base border-b-2 transition-all ${active
      ? 'font-bold text-[#0B1B3D] dark:text-white border-[#1D5BD8]'
      : 'font-semibold text-slate-500 dark:text-gray-500 border-transparent hover:text-slate-700 dark:hover:text-gray-300'
    }`;

  const modeClass = (active: boolean) =>
    `flex-1 py-1.5 rounded-lg text-sm leading-5 transition-all flex items-center justify-center ${active
      ? 'bg-white dark:bg-gray-900 text-[#0B1B3D] dark:text-white font-bold shadow-[0_1px_3px_rgba(15,23,42,0.12)]'
      : 'text-slate-600 dark:text-gray-400 font-semibold hover:text-slate-800'
    }`;

  return (
    <div
      className="login-root w-full bg-[#F0F4FA] dark:bg-[#070B14] flex flex-col overflow-x-hidden"
      style={{ ['--hdr' as any]: `${headerH}px` }}
    >

      {/* ── Main Hero Section: takes the free space, content vertically centred, modest padding ── */}
      <div className="flex-1 min-h-0 flex">
        <div className="max-w-[1280px] mx-auto w-full px-4 sm:px-6 lg:px-10 xl:px-16 py-3 lg:py-2 lg:h-full flex flex-col lg:flex-row lg:items-stretch justify-between gap-6 lg:gap-12 xl:gap-16">

          {/* ── Left Column ── */}
          <div className="order-2 lg:order-1 flex-1 min-w-0 w-full lg:max-w-[700px] flex flex-col gap-6 lg:gap-[clamp(14px,4.2dvh,46px)] lg:justify-center">
            {/* Group 1: kicker + heading */}
            <div>
              <div className="flex items-center gap-2 mb-3">
                <span className="w-5 h-[2px] bg-[#1D5BD8] rounded-full inline-block shrink-0" />
                <span className="text-[11px] sm:text-xs lg:text-sm font-black uppercase tracking-[0.12em] text-[#1D5BD8]">
                  Procurement Automation · PR to Comparison
                </span>
              </div>

              {/* leading raised from 1.12 → 1.2 so descenders (p) no longer hit the next line */}
              <h1 className="text-[28px] leading-[1.2] sm:text-4xl lg:text-[clamp(28px,min(3.4vw,6dvh),58px)] font-extrabold tracking-tight text-[#0B1B3D] dark:text-white">
                Your procurement starts <br className="hidden sm:inline" />
                with a <span className="text-[#1D5BD8]">simple email.</span>
              </h1>
            </div>

            {/* Group 2: email CTA + subtext */}
            <div>
              <div className="text-[11px] sm:text-xs lg:text-[13px] font-bold text-slate-600 dark:text-slate-400 uppercase tracking-[0.1em] mb-2.5">
                Email your requirement to
              </div>
              <a
                href="mailto:RFQ@Procucev.com"
                className="inline-flex max-w-full items-center gap-3 px-4 py-2.5 sm:px-5 sm:py-3 lg:px-6 lg:py-3.5 rounded-xl bg-gradient-to-r from-[#0C2E68] via-[#2457D6] to-[#1E90D6] text-white shadow-lg shadow-blue-900/15 hover:brightness-110 hover:scale-[1.01] active:scale-[0.99] transition-all cursor-pointer"
                title="Click to email your RFQ requirement"
              >
                <Mail className="w-6 h-6 lg:w-8 lg:h-8 text-white shrink-0" strokeWidth={1.75} />
                <span className="whitespace-nowrap font-extrabold leading-tight tracking-tight text-xl sm:text-2xl lg:text-[clamp(22px,2.4vw,34px)]">
                  RFQ@Procucev.com
                </span>
              </a>

              <p className="mt-3 text-slate-600 dark:text-slate-300 text-sm sm:text-base xl:text-lg font-normal max-w-[40rem] leading-snug xl:leading-relaxed">
                Email it once. QUA AI automates Procurement from Purchase Requisition to Comparison — no portal hopping, no manual chasing.
              </p>
            </div>

            {/* Group 3: pipeline cards */}
            <div className="w-full">
              <div className="text-[11px] sm:text-xs lg:text-[13px] font-bold text-slate-600 dark:text-slate-400 uppercase tracking-[0.1em] mb-2.5">
                Automated from PR to Comparison
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                {PIPELINE_STEPS.map((s) => (
                  <div
                    key={s.n}
                    className={
                      s.highlight
                        ? 'bg-gradient-to-br from-[#0F3277] to-[#1B49A3] text-white rounded-xl p-3 lg:p-3 border border-[#113A7E] shadow-sm'
                        : 'bg-white dark:bg-slate-900 rounded-xl p-3 lg:p-3 border border-slate-200/80 dark:border-slate-800 shadow-xs'
                    }
                  >
                    <div
                      className={`w-7 h-7 rounded-full flex items-center justify-center font-bold text-xs mb-2 ${s.highlight ? 'bg-[#38C3F2] text-[#0B1B3D]' : 'bg-[#0E2A5C] text-white'
                        }`}
                    >
                      {s.n}
                    </div>
                    <div
                      className={`font-bold text-sm leading-snug ${s.highlight ? 'text-white' : 'text-[#0B1B3D] dark:text-white'
                        }`}
                    >
                      {s.title}
                    </div>
                    <div
                      className={`text-xs mt-1 leading-snug ${s.highlight ? 'text-blue-200' : 'text-slate-500 dark:text-slate-400'
                        }`}
                    >
                      {s.sub}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* ── Right Column: Auth Card (first on phones/tablets, right on desktop) ── */}
          <div className={`order-1 lg:order-2 w-full max-w-[460px] mx-auto lg:mx-0 lg:w-[360px] xl:w-[400px] lg:shrink-0 lg:self-stretch bg-white dark:bg-slate-900 rounded-[22px] shadow-[0_20px_45px_-15px_rgba(30,64,175,0.18)] dark:shadow-none border border-slate-200/80 dark:border-slate-800 px-5 pt-3 pb-6 sm:px-7 sm:pt-3 sm:pb-7 flex flex-col ${authTab === 'register' ? 'max-h-[min(90vh,620px)]' : ''}`}>
            <div className="flex-1 min-h-0 flex flex-col">
              {/* Tabs */}
              <div className="flex items-center gap-6 border-b border-slate-200 dark:border-gray-800">
                <button
                  type="button"
                  onClick={() => { setAuthTab('login'); setLoginOtpSent(false); setLoginOtpDelivery(null); setOtpVerificationWarning(false); }}
                  className={tabClass(authTab === 'login')}
                >
                  Sign In
                </button>
                <button
                  type="button"
                  onClick={() => { setAuthTab('register'); setLoginOtpSent(false); setLoginOtpDelivery(null); setOtpVerificationWarning(false); }}
                  className={tabClass(authTab === 'register')}
                >
                  Create Account
                </button>
              </div>

              <div className="pt-3 flex-1 min-h-0 flex flex-col">
                {authTab === 'login' ? (
                  <div className="flex-1 min-h-0 flex flex-col justify-between gap-2">
                    <div>
                      <h3 className="text-lg sm:text-xl font-bold text-[#0B1B3D] dark:text-white tracking-tight">Welcome back</h3>
                    </div>

                    {/* Auth method switcher */}
                    <div className="flex rounded-xl bg-[#EEF2F6] dark:bg-gray-800/80 p-1">
                      <button
                        type="button"
                        onClick={() => { setLoginAuthMode('password'); setLoginOtpSent(false); setLoginOtpDelivery(null); setOtpVerificationWarning(false); }}
                        className={modeClass(loginAuthMode === 'password')}
                      >
                        Password
                      </button>
                      <button
                        type="button"
                        onClick={() => { setLoginAuthMode('email_otp'); setLoginOtpSent(false); setLoginOtpDelivery(null); setOtpVerificationWarning(false); }}
                        className={modeClass(loginAuthMode === 'email_otp')}
                      >
                        Email OTP
                      </button>
                    </div>

                    {!otpModeActive ? (
                      /* PASSWORD SIGN-IN */
                      <form onSubmit={handlePasswordLogin} className="flex-1 flex flex-col justify-between gap-2">
                        <div>
                          <label htmlFor="login-email" className={fieldLabel}>Registered Email ID</label>
                          <input
                            id="login-email"
                            type="email"
                            autoComplete="username"
                            placeholder={AUTH.fieldPlaceholders.corporateEmail}
                            value={loginEmail}
                            onChange={(e) => setLoginEmail(e.target.value)}
                            onBlur={() => setLoginEmail((prev) => prev.trim())}
                            onPaste={(e) => {
                              const pasted = e.clipboardData?.getData('text');
                              if (typeof pasted === 'string') {
                                e.preventDefault();
                                setLoginEmail(
                                  mergePastedInputText(
                                    e.currentTarget.value,
                                    e.currentTarget.selectionStart,
                                    e.currentTarget.selectionEnd,
                                    pasted
                                  ).trim()
                                );
                              }
                            }}
                            className={fieldInput}
                            required
                          />
                        </div>

                        <div>
                          <label htmlFor="login-mobile" className={fieldLabel}>Registered Mobile Number</label>
                          <input
                            id="login-mobile"
                            type="tel"
                            inputMode="numeric"
                            autoComplete="tel"
                            maxLength={10}
                            placeholder={AUTH.fieldPlaceholders.mobileNumber}
                            value={loginMobile}
                            onChange={(e) => setLoginMobile(sanitize10DigitMobile(e.target.value))}
                            onPaste={(e) => {
                              const pasted = e.clipboardData?.getData('text');
                              if (typeof pasted === 'string') {
                                e.preventDefault();
                                setLoginMobile(
                                  sanitize10DigitMobile(
                                    mergePastedInputText(
                                      e.currentTarget.value,
                                      e.currentTarget.selectionStart,
                                      e.currentTarget.selectionEnd,
                                      pasted
                                    )
                                  )
                                );
                              }
                            }}
                            className={fieldInput}
                            required
                          />
                          <span className={helperText}>
                            Must match the mobile number on your account record. It is verified together with your email and password.
                          </span>
                        </div>

                        <PasswordInput
                          id="login-password"
                          label="PASSWORD"
                          placeholder={AUTH.fieldPlaceholders.password}
                          value={loginPassword}
                          onChange={setLoginPassword}
                          onBlur={() => setLoginPassword((prev) => prev.trim())}
                          onPaste={(e) => {
                            const pasted = e.clipboardData?.getData('text');
                            if (typeof pasted === 'string') {
                              e.preventDefault();
                              setLoginPassword(
                                mergePastedInputText(
                                  e.currentTarget.value,
                                  e.currentTarget.selectionStart,
                                  e.currentTarget.selectionEnd,
                                  pasted
                                ).trim()
                              );
                            }
                          }}
                          autoComplete="current-password"
                          required
                          showLeadingIcon={false}
                          labelClassName={fieldLabel}
                          inputClassName={`${inputBase} pl-3.5 pr-10 py-[clamp(6px,1.2dvh,10px)]`}
                        />

                        <div className="pt-1 pb-2">
                          <button type="submit" disabled={submitting} className={primaryBtn}>
                            {submitting ? 'Verifying...' : 'Sign In'} <ArrowRight size={14} />
                          </button>
                        </div>
                      </form>
                    ) : !loginOtpSent ? (
                      /* REQUEST OTP */
                      <form onSubmit={handleRequestOtp} className="flex-1 flex flex-col justify-between gap-2">
                        <div>
                          <label htmlFor="otp-email" className={fieldLabel}>Registered Email ID</label>
                          <input
                            id="otp-email"
                            type="email"
                            autoComplete="username"
                            placeholder={AUTH.fieldPlaceholders.corporateEmail}
                            value={loginEmail}
                            onChange={(e) => {
                              setLoginEmail(e.target.value);
                              setOtpVerificationWarning(false);
                            }}
                            onBlur={() => setLoginEmail((prev) => prev.trim())}
                            onPaste={(e) => {
                              const pasted = e.clipboardData?.getData('text');
                              if (typeof pasted === 'string') {
                                e.preventDefault();
                                setLoginEmail(
                                  mergePastedInputText(
                                    e.currentTarget.value,
                                    e.currentTarget.selectionStart,
                                    e.currentTarget.selectionEnd,
                                    pasted
                                  ).trim()
                                );
                                setOtpVerificationWarning(false);
                              }
                            }}
                            className={fieldInput}
                            required
                          />
                        </div>

                        <div>
                          <label htmlFor="otp-mobile" className={fieldLabel}>Registered Mobile Number</label>
                          <input
                            id="otp-mobile"
                            type="tel"
                            inputMode="numeric"
                            autoComplete="tel"
                            maxLength={10}
                            placeholder={AUTH.fieldPlaceholders.mobileNumber}
                            value={loginMobile}
                            onChange={(e) => setLoginMobile(sanitize10DigitMobile(e.target.value))}
                            onPaste={(e) => {
                              const pasted = e.clipboardData?.getData('text');
                              if (typeof pasted === 'string') {
                                e.preventDefault();
                                setLoginMobile(
                                  sanitize10DigitMobile(
                                    mergePastedInputText(
                                      e.currentTarget.value,
                                      e.currentTarget.selectionStart,
                                      e.currentTarget.selectionEnd,
                                      pasted
                                    )
                                  )
                                );
                              }
                            }}
                            className={fieldInput}
                            required
                          />
                          <span className={helperText}>
                            A {OTP_CODE_LENGTH}-digit code is emailed to your registered address and expires in{' '}
                            {OTP_EXPIRY_MINUTES} minutes. The code is tied to this email and mobile number pair.
                          </span>
                        </div>

                        {otpVerificationWarning && (
                          <div
                            role="alert"
                            className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-700/60 text-amber-900 dark:text-amber-200 text-xs space-y-1.5"
                          >
                            <div className="flex items-start gap-2">
                              <AlertCircle size={15} className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                              <div className="space-y-1">
                                <p className="font-bold text-amber-950 dark:text-amber-100">
                                  {AUTH.accountVerificationRequiredTitle}
                                </p>
                                <p className="leading-relaxed">
                                  {AUTH.accountVerificationRequiredMessage}
                                </p>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setLoginAuthMode('password');
                                    setLoginOtpSent(false);
                                    setOtpVerificationWarning(false);
                                  }}
                                  className="inline-flex items-center font-semibold text-amber-800 dark:text-amber-300 hover:underline pt-0.5"
                                >
                                  {AUTH.switchToPasswordLogin}
                                </button>
                              </div>
                            </div>
                          </div>
                        )}

                        <div className="pt-1 pb-2">
                          <button type="submit" disabled={submitting} className={primaryBtn}>
                            {submitting ? 'Sending...' : 'Request Login OTP'} <ArrowRight size={14} />
                          </button>
                        </div>
                      </form>
                    ) : (
                      /* VERIFY OTP */
                      <form onSubmit={handleVerifyOtp} className="flex-1 flex flex-col justify-between gap-2">
                        <div className="p-3 rounded-xl bg-blue-50 dark:bg-blue-950/40 text-xs text-blue-700 dark:text-blue-300 border border-blue-200/60 break-words">
                          {smsFallbackOnly ? (
                            formatString(AUTH.otpDispatchedSmsFallbackBanner, { mobile: loginMobile })
                          ) : (
                            <>
                              A verification code has been emailed to <strong>{loginEmail}</strong>. Enter it below to sign in.
                            </>
                          )}
                        </div>

                        <div>
                          <label htmlFor="otp-code" className={fieldLabel}>Email Verification Code (OTP)</label>
                          <input
                            id="otp-code"
                            type="text"
                            inputMode="numeric"
                            autoComplete="one-time-code"
                            placeholder={`${OTP_CODE_LENGTH}-digit code`}
                            value={loginOtpInput}
                            onChange={(e) => setLoginOtpInput(e.target.value)}
                            className={otpInput}
                            maxLength={OTP_CODE_LENGTH}
                            required
                          />
                        </div>

                        <div className="flex justify-between items-center text-xs">
                          <button
                            type="button"
                            onClick={handleResendLoginOtp}
                            disabled={submitting}
                            className="text-[#1D5BD8] font-semibold hover:underline flex items-center gap-1"
                          >
                            <RotateCcw size={12} className={submitting ? 'animate-spin' : ''} />
                            <span>Resend OTP</span>
                          </button>
                        </div>

                        <div className="flex gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => { setLoginOtpSent(false); setLoginOtpDelivery(null); }}
                            className="btn btn-secondary text-sm w-1/3 py-3 rounded-xl"
                          >
                            Back
                          </button>
                          <button type="submit" disabled={submitting} className={`${primaryBtn} w-2/3`}>
                            {submitting ? 'Verifying...' : 'Verify & Sign In'}
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                ) : (
                  /* ── REGISTER ── */
                  <div className="flex-1 min-h-0 flex flex-col gap-3">
                    {/* Role Switcher for Registration */}
                    <div className="grid grid-cols-2 gap-2 p-1 bg-slate-100 dark:bg-gray-800 rounded-xl">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedRegRole('buyer');
                          setRegStep('form');
                        }}
                        className={`py-2 px-3 rounded-lg text-sm font-bold flex items-center justify-center gap-1.5 transition-all ${selectedRegRole === 'buyer'
                          ? 'bg-white dark:bg-gray-900 text-indigo-600 dark:text-indigo-400 shadow-xs'
                          : 'text-slate-500 dark:text-gray-400 hover:text-slate-700'
                          }`}
                      >
                        <Building2 size={14} />
                        <span>Buyer</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedRegRole('vendor');
                          setRegStep('form');
                        }}
                        className={`py-2 px-3 rounded-lg text-sm font-bold flex items-center justify-center gap-1.5 transition-all ${selectedRegRole === 'vendor'
                          ? 'bg-white dark:bg-gray-900 text-indigo-600 dark:text-indigo-400 shadow-xs'
                          : 'text-slate-500 dark:text-gray-400 hover:text-slate-700'
                          }`}
                      >
                        <Truck size={14} />
                        <span>Vendor Partner</span>
                      </button>
                    </div>

                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-base sm:text-lg font-bold text-slate-800 dark:text-white">
                          {selectedRegRole === 'buyer' ? 'Create Buyer Account' : 'Create Vendor Partner Account'}
                        </h3>
                        {selectedRegRole === 'buyer' && (
                          <span className="badge badge-amber font-bold text-[10px]">
                            5 Free RFQs
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-500 dark:text-gray-400 mt-1 leading-relaxed">
                        {selectedRegRole === 'buyer'
                          ? 'Your account is created in the Procucev enterprise user directory and works across every Procucev application.'
                          : 'Join the verified supplier roster and respond to live enterprise RFQs with free quotation credits.'}
                      </p>
                    </div>

                    {regStep === 'form' ? (
                      <form
                        onSubmit={handleInitiateRegister}
                        className="fluid-stack-sm flex-1 min-h-0 max-h-[clamp(280px,44dvh,400px)] overflow-y-auto register-form-scroll pr-2 overscroll-contain"
                      >
                        <div>
                          <label htmlFor="reg-name" className={fieldLabel}>
                            {selectedRegRole === 'buyer'
                              ? AUTH.registrationLabels.fullNameBuyer
                              : AUTH.registrationLabels.fullNameVendor}{' '}
                            <span className="text-red-500">*</span>
                          </label>
                          <div className="relative">
                            <Users className={iconClass} size={14} />
                            <input
                              id="reg-name"
                              type="text"
                              autoComplete="name"
                              placeholder={AUTH.fieldPlaceholders.fullName}
                              value={regName}
                              onChange={(e) => setRegName(e.target.value)}
                              className={iconFieldInput}
                              style={ICON_PAD}
                              required
                            />
                          </div>
                        </div>

                        <div>
                          <label htmlFor="reg-org" className={fieldLabel}>
                            {selectedRegRole === 'buyer'
                              ? AUTH.registrationLabels.companyNameBuyer
                              : AUTH.registrationLabels.companyNameVendor}{' '}
                            <span className="text-red-500">*</span>
                          </label>
                          <div className="relative">
                            <Building2 className={iconClass} size={14} />
                            <input
                              id="reg-org"
                              type="text"
                              autoComplete="organization"
                              placeholder={AUTH.fieldPlaceholders.legalCompanyName}
                              value={regOrgName}
                              onChange={(e) => setRegOrgName(e.target.value)}
                              className={iconFieldInput}
                              style={ICON_PAD}
                              required
                            />
                          </div>
                        </div>

                        <div>
                          <label htmlFor="reg-gstin" className={fieldLabel}>
                            {AUTH.registrationLabels.gstNumber} <span className="text-red-500">*</span>
                          </label>
                          <div className="relative">
                            <FileText className={iconClass} size={14} />
                            <input
                              id="reg-gstin"
                              type="text"
                              placeholder={AUTH.fieldPlaceholders.gstin}
                              value={regGstin}
                              onChange={(e) => {
                                const val = e.target.value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 15);
                                setRegGstin(val);
                                if (val.length === 15) {
                                  if (!GSTIN_PATTERN.test(val)) {
                                    setRegGstinError(AUTH.gstinInvalid);
                                  } else {
                                    setRegGstinError(null);
                                  }
                                } else if (regGstinError) {
                                  setRegGstinError(null);
                                }
                              }}
                              onBlur={() => {
                                const val = regGstin.trim().toUpperCase();
                                if (val.length > 0 && !GSTIN_PATTERN.test(val)) {
                                  setRegGstinError(AUTH.gstinInvalid);
                                } else {
                                  setRegGstinError(null);
                                }
                              }}
                              className={`${iconFieldInput} font-mono uppercase ${regGstinError ? 'border-red-400 dark:border-red-700' : ''}`}
                              style={ICON_PAD}
                              maxLength={15}
                              required
                            />
                          </div>
                          {regGstinError && (
                            <p className="text-[11px] text-rose-500 font-medium mt-1">{regGstinError}</p>
                          )}
                        </div>

                        {/* Pincode + City side by side, State full width */}
                        <div className="grid grid-cols-2 gap-x-3 gap-y-3 items-start">
                          <div>
                            <div className="flex items-center justify-between min-h-[20px]">
                              <label htmlFor="reg-pincode" className={fieldLabel}>
                                {AUTH.registrationLabels.pincode} <span className="text-red-500">*</span>
                              </label>
                              {regPincodeValidating && (
                                <span className="text-[10px] text-indigo-500 font-bold flex items-center gap-1 mb-1.5">
                                  <Loader2 size={10} className="animate-spin" /> Checking
                                </span>
                              )}
                              {!regPincodeValidating && regPincodePostOffices.length > 0 && !regPincodeError && (
                                <span className="text-[10px] font-bold text-emerald-600 dark:text-emerald-400 flex items-center gap-0.5 mb-1.5">
                                  <CheckCircle2 size={10} /> Valid
                                </span>
                              )}
                              {!regPincodeValidating && regPincodeError && regPincode.trim().length >= 6 && (
                                <span className="text-[10px] font-bold text-rose-500 flex items-center gap-0.5 mb-1.5">
                                  <AlertCircle size={10} /> Invalid
                                </span>
                              )}
                            </div>
                            <input
                              id="reg-pincode"
                              type="text"
                              inputMode="numeric"
                              placeholder={AUTH.fieldPlaceholders.pincode}
                              value={regPincode}
                              onChange={(e) => setRegPincode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                              className={`${plainInput} font-mono ${regPincodeError ? 'border-red-400 dark:border-red-700' : ''}`}
                              maxLength={6}
                              required
                            />
                            {regPincodeError && regPincode.trim().length >= 6 && (
                              <p className="text-[11px] text-rose-500 font-medium mt-1.5">{regPincodeError}</p>
                            )}
                          </div>
                          <div>
                            <div className="flex items-center min-h-[20px]">
                              <label htmlFor="reg-city" className={fieldLabel}>
                                {AUTH.registrationLabels.city} <span className="text-red-500">*</span>
                              </label>
                            </div>
                            <input
                              id="reg-city"
                              type="text"
                              placeholder={AUTH.fieldPlaceholders.city}
                              value={regCity}
                              onChange={(e) => setRegCity(e.target.value)}
                              className={plainInput}
                              required
                            />
                          </div>
                          <div className="col-span-2">
                            <div className="flex items-center min-h-[20px]">
                              <label htmlFor="reg-state" className={fieldLabel}>
                                {AUTH.registrationLabels.state} <span className="text-red-500">*</span>
                              </label>
                            </div>
                            <input
                              id="reg-state"
                              type="text"
                              placeholder={AUTH.fieldPlaceholders.state}
                              value={regState}
                              onChange={(e) => setRegState(e.target.value)}
                              className={plainInput}
                              required
                            />
                          </div>
                        </div>

                        <div>
                          <label htmlFor="reg-address" className={fieldLabel}>
                            {AUTH.registrationLabels.registeredAddress}
                          </label>
                          <div className="relative">
                            <Building2 className={iconClass} size={14} />
                            <input
                              id="reg-address"
                              type="text"
                              placeholder={AUTH.fieldPlaceholders.registeredAddress}
                              value={regStreet}
                              onChange={(e) => setRegStreet(e.target.value)}
                              className={iconFieldInput}
                              style={ICON_PAD}
                            />
                          </div>
                        </div>

                        <div>
                          <label htmlFor="reg-email" className={fieldLabel}>
                            {selectedRegRole === 'buyer'
                              ? AUTH.registrationLabels.emailIdBuyer
                              : AUTH.registrationLabels.emailIdVendor}{' '}
                            <span className="text-red-500">*</span>
                          </label>
                          <div className="relative">
                            <Mail className={iconClass} size={14} />
                            <input
                              id="reg-email"
                              type="email"
                              autoComplete="email"
                              placeholder={AUTH.fieldPlaceholders.corporateEmail}
                              value={regEmail}
                              onChange={(e) => setRegEmail(e.target.value)}
                              onBlur={() => setRegEmail((prev) => prev.trim())}
                              onPaste={(e) => {
                                const pasted = e.clipboardData?.getData('text');
                                if (typeof pasted === 'string') {
                                  e.preventDefault();
                                  setRegEmail(
                                    mergePastedInputText(
                                      e.currentTarget.value,
                                      e.currentTarget.selectionStart,
                                      e.currentTarget.selectionEnd,
                                      pasted
                                    ).trim()
                                  );
                                }
                              }}
                              className={iconFieldInput}
                              style={ICON_PAD}
                              required
                            />
                          </div>
                        </div>

                        <div>
                          <label htmlFor="reg-mobile" className={fieldLabel}>
                            {selectedRegRole === 'buyer'
                              ? AUTH.registrationLabels.mobileNumberBuyer
                              : AUTH.registrationLabels.mobileNumberVendor}{' '}
                            <span className="text-red-500">*</span>
                          </label>
                          <div className="relative">
                            <Phone className={iconClass} size={14} />
                            <input
                              id="reg-mobile"
                              type="tel"
                              inputMode="numeric"
                              autoComplete="tel"
                              maxLength={10}
                              placeholder={AUTH.fieldPlaceholders.mobileNumber}
                              value={regMobile}
                              onChange={(e) => {
                                const digits = sanitize10DigitMobile(e.target.value);
                                setRegMobile(digits);
                              }}
                              onPaste={(e) => {
                                const pasted = e.clipboardData?.getData('text');
                                if (typeof pasted === 'string') {
                                  e.preventDefault();
                                  setRegMobile(
                                    sanitize10DigitMobile(
                                      mergePastedInputText(
                                        e.currentTarget.value,
                                        e.currentTarget.selectionStart,
                                        e.currentTarget.selectionEnd,
                                        pasted
                                      )
                                    )
                                  );
                                }
                              }}
                              className={iconFieldInput}
                              style={ICON_PAD}
                              required
                            />
                          </div>
                          <span className={helperText}>
                            Stored as +91XXXXXXXXXX and used for WhatsApp and SMS notifications.
                          </span>
                        </div>

                        <PasswordInput
                          id="reg-password"
                          label="Password"
                          placeholder={formatString(AUTH.fieldPlaceholders.newPassword, { minLength: MIN_PASSWORD_LENGTH })}
                          value={regPassword}
                          onChange={setRegPassword}
                          onBlur={() => setRegPassword((prev) => prev.trim())}
                          onPaste={(e) => {
                            const pasted = e.clipboardData?.getData('text');
                            if (typeof pasted === 'string') {
                              e.preventDefault();
                              setRegPassword(
                                mergePastedInputText(
                                  e.currentTarget.value,
                                  e.currentTarget.selectionStart,
                                  e.currentTarget.selectionEnd,
                                  pasted
                                ).trim()
                              );
                            }
                          }}
                          autoComplete="new-password"
                          minLength={MIN_PASSWORD_LENGTH}
                          required
                        />

                        <div className="pt-1 pb-2">
                          <button type="submit" disabled={submitting} className={primaryBtn} aria-label="Create Account">
                            <span>Create Account</span> <ArrowRight size={14} />
                          </button>
                        </div>
                      </form>
                    ) : (
                      /* ── Dual Email & Mobile OTP Verification Step ── */
                      <form onSubmit={handleVerifyAndCompleteRegistration} className="fluid-stack animate-fade-in flex-1 min-h-0 max-h-[clamp(280px,44dvh,400px)] overflow-y-auto register-form-scroll pr-2 pb-2 overscroll-contain">
                        <div className="p-3 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/40 border border-indigo-200/60 dark:border-indigo-800/60 space-y-1">
                          <div className="flex items-center gap-1.5 text-xs font-bold text-indigo-700 dark:text-indigo-300">
                            <ShieldCheck size={14} />
                            <span>Dual OTP Identity Verification</span>
                          </div>
                          <p className="text-[11px] text-indigo-600/90 dark:text-indigo-300/80 leading-relaxed">
                            To protect your account, enter both the 6-digit codes sent to your corporate email and mobile number.
                          </p>
                        </div>

                        {/* Email OTP Field */}
                        <div>
                          <label htmlFor="reg-email-otp" className={`${fieldLabel} break-words`}>
                            1. Email Verification Code (OTP) (Sent to {regEmail.toLowerCase()})
                          </label>
                          <div className="relative">
                            <Mail className={iconClass} size={14} />
                            <input
                              id="reg-email-otp"
                              type="text"
                              inputMode="numeric"
                              autoComplete="one-time-code"
                              placeholder="6-digit Email OTP"
                              value={regEmailOtp}
                              onChange={(e) => setRegEmailOtp(e.target.value)}
                              className={otpIconInput}
                              style={ICON_PAD}
                              maxLength={OTP_CODE_LENGTH}
                              required
                            />
                          </div>
                        </div>

                        {/* Mobile OTP Field */}
                        <div>
                          <label htmlFor="reg-mobile-otp" className={fieldLabel}>
                            2. Mobile OTP (SMS sent to +91 {regMobile})
                          </label>
                          <div className="relative">
                            <Phone className={iconClass} size={14} />
                            <input
                              id="reg-mobile-otp"
                              type="text"
                              inputMode="numeric"
                              autoComplete="one-time-code"
                              placeholder="6-digit Mobile OTP"
                              value={regMobileOtp}
                              onChange={(e) => setRegMobileOtp(e.target.value)}
                              className={otpIconInput}
                              style={ICON_PAD}
                              maxLength={OTP_CODE_LENGTH}
                              required
                            />
                          </div>
                        </div>

                        <div className="flex justify-between items-center text-xs">
                          <button
                            type="button"
                            onClick={handleResendRegOtp}
                            disabled={submitting}
                            className="text-indigo-600 dark:text-indigo-400 font-semibold hover:underline flex items-center gap-1"
                          >
                            <RotateCcw size={12} className={submitting ? 'animate-spin' : ''} />
                            <span>Resend Verification Codes</span>
                          </button>
                        </div>

                        <div className="flex gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => setRegStep('form')}
                            className="btn btn-secondary text-sm w-1/3 py-3 rounded-xl"
                          >
                            Back
                          </button>
                          <button type="submit" disabled={submitting} className={`${primaryBtn} w-2/3`}>
                            {submitting ? 'Activating...' : 'Verify & Activate Account'}
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ── Bottom Dark Banner: sits flush under the hero ── */}
      <div className="w-full bg-gradient-to-r from-[#0A1A3C] via-[#0D2250] to-[#1A43A0] text-white py-3 border-t border-blue-900/40 shrink-0">
        <div className="max-w-[1280px] mx-auto px-5 sm:px-6 lg:px-10 xl:px-16">
          <div className="flex flex-col xl:flex-row xl:items-center gap-3 xl:gap-8">
            <h2 className="xl:w-[260px] shrink-0 text-base font-bold text-white leading-snug">
              Enterprise AI Sourcing &amp; Logistics Matching Roster
            </h2>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 lg:gap-6 flex-1 min-w-0">
              {/* Pillar 1 */}
              <div className="flex items-start gap-3">
                <div className="w-8 h-8 rounded-lg bg-[#4A2144] text-white/90 flex items-center justify-center shrink-0">
                  <Zap size={15} />
                </div>
                <div>
                  <h4 className="text-[13px] xl:text-sm font-bold text-sky-300 leading-snug">Mode 1, 2, and 3 Sourcing Engines</h4>
                  <p className="text-[11px] xl:text-xs text-slate-300 mt-0.5 leading-snug">
                    Deploy flexible private rosters, hybrid base networks, or 360-degree AI evaluations dynamically.
                  </p>
                </div>
              </div>

              {/* Pillar 2 */}
              <div className="flex items-start gap-3">
                <div className="w-8 h-8 rounded-lg bg-[#123A5E] text-white/90 flex items-center justify-center shrink-0">
                  <Layers size={15} />
                </div>
                <div>
                  <h4 className="text-[13px] xl:text-sm font-bold text-sky-300 leading-snug">Automated Chaser Outreach</h4>
                  <p className="text-[11px] xl:text-xs text-slate-300 mt-0.5 leading-snug">
                    Sequenced SMS, Voice Bot Calls, and WhatsApp follow-ups governed strictly by IST working-hour rules.
                  </p>
                </div>
              </div>

              {/* Pillar 3 */}
              <div className="flex items-start gap-3">
                <div className="w-8 h-8 rounded-lg bg-[#3E2F85] text-white/90 flex items-center justify-center shrink-0">
                  <ShieldCheck size={15} />
                </div>
                <div>
                  <h4 className="text-[13px] xl:text-sm font-bold text-sky-300 leading-snug">OCR Ingestion &amp; Audit Trails</h4>
                  <p className="text-[11px] xl:text-xs text-slate-300 mt-0.5 leading-snug">
                    Autonomous quote extraction from incoming emails with secure cryptographic logging.
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginPageContent />
    </Suspense>
  );
}
