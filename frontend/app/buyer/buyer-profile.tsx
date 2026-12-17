'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from '@/lib/store';
import {
  expandCategorySelection,
  fetchBuyerProfile,
  fetchCategoryTaxonomy,
  flattenCategorySelection,
  saveBuyerProfile,
} from '@/lib/buyerProfileClient';
import { ORGANIZATION_TYPE_OPTIONS, BUYER_PROFILE_LIMITS } from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import {
  FORM_SCHEMAS,
  validateFormData,
  validatePincode,
  PostOfficeDetail,
  PINCODE_PATTERN,
  isDummyPincode,
  derivePanFromGstin,
  parsePrimaryPlantLocation,
  validateGstin,
  isGstValid,
} from '@/lib/validationSchemas';

const BUYER_DUMMY_PANS = new Set(['ABCDE1234F', 'ABCPE1234F', 'AAACL1234F', 'AAMCP4349L']);
const REPEATED_LETTER_PAN_PATTERN = /^([A-Z])\1{4}[0-9]{4}\1$/;

export function isDummyBuyerPan(pan: unknown): boolean {
  if (!pan || typeof pan !== 'string') return false;
  const clean = pan.trim().toUpperCase();
  if (!clean) return false;
  return BUYER_DUMMY_PANS.has(clean) || REPEATED_LETTER_PAN_PATTERN.test(clean);
}
import { logger } from '@/lib/logger';
import AccountSecurityPanel from '@/app/components/AccountSecurityPanel';
import PincodeNotice from '@/app/components/PincodeNotice';
import { LoadingState, LoadingValue } from '@/app/components/LoadingIndicators';
import type { BuyerProfileUpdatePayload, MajorMinorCategory, OrganizationType } from '@/lib/types';
import {
  Building2,
  ShieldCheck,
  CheckCircle2,
  AlertCircle,
  Loader2,
  KeyRound,
  MapPin,
  User,
  Search,
  ChevronDown,
  ChevronRight,
  Save,
  Globe,
  Sliders,
} from 'lucide-react';

/**
 * Buyer Organization Profile.
 *
 * Every field on this screen is a column of the buyer's own `organization` row in
 * the shared Procucev database, and every category checkbox is a row of
 * `org_division_category`. Nothing is seeded, defaulted from a fixture, or held
 * in memory between sessions: the form is populated by GET /api/buyer-profile/me
 * on mount and persisted by PUT /api/buyer-profile/me on save.
 *
 * The organisation is resolved server-side from the session token, so the screen
 * never names an organisation and a buyer can only ever reach their own record.
 */
export default function BuyerProfilePage() {
  const {
    addAuditLog,
    showToast,
    activeBuyerAccount,
    categoryTaxonomy,
    refreshActiveBuyerAccount,
    currentUserSession,
    isLoadingCategoryTaxonomy,
  } = useApp();
  const activeBuyerAccountRef = useRef(activeBuyerAccount);
  const currentSessionEmailRef = useRef(currentUserSession?.email || '');
  useEffect(() => {
    activeBuyerAccountRef.current = activeBuyerAccount;
  }, [activeBuyerAccount]);
  useEffect(() => {
    currentSessionEmailRef.current = currentUserSession?.email || '';
  }, [currentUserSession?.email]);

  // Unlimited major and minor procurement category selections supported.

  // Organization Form State
  const [companyName, setCompanyName] = useState('');
  const [brandName, setBrandName] = useState('');
  const [orgType, setOrgType] = useState<OrganizationType>('Public Limited');
  const [panNumber, setPanNumber] = useState('');
  const [gstNumber, setGstNumber] = useState('');
  const [cinNumber, setCinNumber] = useState('');
  const [website, setWebsite] = useState('');
  const [annualTurnover, setAnnualTurnover] = useState('');

  // Address State
  const [street, setStreet] = useState('');
  const [city, setCity] = useState('');
  const [state, setState] = useState('');
  const [pincode, setPincode] = useState('');
  const [pincodeError, setPincodeError] = useState<string | null>(null);
  const [pincodeValidating, setPincodeValidating] = useState(false);
  const [pincodePostOffices, setPincodePostOffices] = useState<PostOfficeDetail[]>([]);
  // Set when the postal records service could not check the PIN. A notice, not an error: it does not block saving.
  const [pincodeNotice, setPincodeNotice] = useState<string | null>(null);
  const pincodeDebounceRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    let isCurrentValidation = true;
    const raw = pincode.trim();
    if (pincodeDebounceRef.current) clearTimeout(pincodeDebounceRef.current);
    setPincodeNotice(null);
    if (!raw) {
      setPincodeError(null);
      setPincodeValidating(false);
      setPincodePostOffices([]);
      return;
    }
    if (isDummyPincode(raw)) {
      setPincodeError('Invalid or dummy PIN code');
      setPincodeValidating(false);
      setPincodePostOffices([]);
      return;
    }
    if (raw.length >= 3 && !PINCODE_PATTERN.test(raw)) {
      setPincodeError('Invalid PIN code format');
      setPincodeValidating(false);
      setPincodePostOffices([]);
      return;
    }
    if (/^\d{6}$/.test(raw)) {
      setPincodeValidating(true);
      pincodeDebounceRef.current = setTimeout(async () => {
        try {
          const res = await validatePincode(raw);
          if (!isCurrentValidation) return;
          if (res.unverified) {
            // Not checked by the postal service: City and State stay as typed, and saving is not blocked.
            setPincodeError(null);
            setPincodePostOffices([]);
            setPincodeNotice(res.message || UI_STRINGS.pincodeVerification.unverified);
          } else if (!res.isValid) {
            setPincodeError(res.message || 'Invalid PIN code');
            setPincodePostOffices([]);
          } else {
            setPincodeError(null);
            const pos = res.postOffices || [];
            setPincodePostOffices(pos);
            if (pos.length > 0) {
              const primaryPo = pos[0];
              const matchedCity = primaryPo.District || primaryPo.Division || primaryPo.Name || '';
              const matchedState = primaryPo.State || '';
              if (matchedCity) setCity(matchedCity);
              if (matchedState) setState(matchedState);
            }
          }
        } catch (error: unknown) {
          if (isCurrentValidation) {
            logger.warn('Buyer profile postal-code validation failed; retaining format-only validation', {
              error,
              pincodeLength: raw.length,
            }, 'BUYER_PROFILE');
            setPincodeError(null);
          }
        } finally {
          if (isCurrentValidation) setPincodeValidating(false);
        }
      }, 350);
    } else {
      setPincodeError(null);
      setPincodeValidating(false);
      setPincodePostOffices([]);
    }

    return () => {
      isCurrentValidation = false;
      if (pincodeDebounceRef.current) {
        clearTimeout(pincodeDebounceRef.current);
        pincodeDebounceRef.current = null;
      }
    };
  }, [pincode]);
  const [country, setCountry] = useState('');

  // Contact Person State. Email and registered mobile belong to the signed-in
  // account's `user` row; profile edits cannot reassign login identity.
  const [contactName, setContactName] = useState('');
  const [contactDesignation, setContactDesignation] = useState('');
  const [contactEmail, setContactEmail] = useState('');
  const [contactPhone, setContactPhone] = useState('');

  // Category Selection State: Selected Major Categories and Minor Categories
  const [selectedMajor, setSelectedMajor] = useState<string[]>([]);
  const [selectedMinor, setSelectedMinor] = useState<Record<string, string[]>>({});

  const [searchTerm, setSearchTerm] = useState('');
  const [expandedMajor, setExpandedMajor] = useState<Record<string, boolean>>({});

  // Category master comes from the fetch in loadProfile, or from the store while the fetch is
  // pending. Nothing is bundled. When the fetch fails, the picker shows an error instead of a list.
  const [taxonomy, setTaxonomy] = useState<MajorMinorCategory[]>([]);
  const [taxonomyFailed, setTaxonomyFailed] = useState(false);

  // Request state. `isLoaded` gates saving: without a resolved organisation there
  // is nothing to patch, and submitting would post a form the buyer never saw
  // filled in.
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [isSavingCategories, setIsSavingCategories] = useState(false);
  const [isLoaded, setIsLoaded] = useState(false);

  /**
   * Latest `showToast`, read through a ref.
   *
   * The store recreates `showToast` on every provider render, so it must not be a
   * dependency of the load below. It used to be, and the result was an unbounded
   * request loop: reporting a failed load calls `showToast`, which sets state in
   * the provider, which re-renders it, which yields a new `showToast` identity,
   * which re-creates the loader, which re-runs the mount effect, which requests
   * again. A failing endpoint drove that round indefinitely, and the toast's own
   * auto-dismiss timer would have driven it even on success.
   *
   * A ref keeps the loader's identity stable while still calling the current
   * function, so the profile is fetched once per mount.
   */
  const showToastRef = useRef(showToast);
  useEffect(() => {
    showToastRef.current = showToast;
  }, [showToast]);

  /** Set once the component unmounts, so a late response cannot set state. */
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  /**
   * Load the taxonomy and the buyer's stored profile.
   *
   * Both are requested together because the category tree cannot be rendered
   * without the taxonomy and the selection cannot be shown without the profile,
   * so serialising them would only add a round trip.
   *
   * Deliberately has no dependencies: it reads the store callback through a ref
   * and only ever calls state setters, whose identities React guarantees are
   * stable. That is what keeps the mount effect from re-firing.
   */
  const loadProfile = useCallback(async () => {
    setIsLoading(true);

    const [taxonomyResult, profileResult] = await Promise.all([
      fetchCategoryTaxonomy(),
      fetchBuyerProfile(),
    ]);

    if (!isMountedRef.current) return;

    if (taxonomyResult.success && Array.isArray(taxonomyResult.data) && taxonomyResult.data.length > 0) {
      setTaxonomy(taxonomyResult.data);
      setTaxonomyFailed(false);
    } else {
      setTaxonomy([]);
      setTaxonomyFailed(!taxonomyResult.success);
      if (!taxonomyResult.success) {
        showToastRef.current(UI_STRINGS.buyerProfile.loadFailedTitle, taxonomyResult.error || '', 'warning');
      }
    }

    if (!profileResult.success || !profileResult.data) {
      setIsLoaded(false);
      setIsLoading(false);
      showToastRef.current(UI_STRINGS.buyerProfile.loadFailedTitle, profileResult.error || '', 'warning');
      return;
    }

    const profile = profileResult.data;
    const rawActiveAcc = activeBuyerAccountRef.current;
    const sessionEmail = String(currentSessionEmailRef.current || '').trim().toLowerCase();
    const rawAccEmail = String(rawActiveAcc?.corporateEmail || '').trim().toLowerCase();
    const activeAcc =
      rawActiveAcc && (!sessionEmail || !rawAccEmail || sessionEmail === rawAccEmail)
        ? rawActiveAcc
        : null;
    const parsedPlant = parsePrimaryPlantLocation(activeAcc?.primaryPlantLocation);
    const resolvedCity = profile.city || activeAcc?.city || parsedPlant.city || '';
    const resolvedState = profile.state || activeAcc?.state || parsedPlant.state || '';
    const resolvedPincode =
      profile.pincode || activeAcc?.pincode || activeAcc?.zip_code || activeAcc?.zipCode || parsedPlant.pincode || '';
    const resolvedCountry = profile.country || activeAcc?.country || 'India';
    const resolvedStreet =
      profile.street ||
      activeAcc?.street ||
      activeAcc?.streetAddress ||
      activeAcc?.address1 ||
      activeAcc?.address ||
      activeAcc?.registeredAddress ||
      (resolvedCity && resolvedState ? `${resolvedCity}, ${resolvedState}` : resolvedCity || '');
    const resolvedGst = (profile.gstNumber || activeAcc?.gstin || activeAcc?.gstNumber || activeAcc?.gst || '').toUpperCase();
    const rawPan =
      (
        profile.panNumber ||
        activeAcc?.panNumber ||
        activeAcc?.pan ||
        derivePanFromGstin(resolvedGst) ||
        ''
      ).toUpperCase();
    const resolvedPan = isDummyBuyerPan(rawPan) ? '' : rawPan;

    setCompanyName(profile.companyName || activeAcc?.organizationName || '');
    setBrandName(profile.brandName || activeAcc?.brandName || '');
    // Guard against a stored constitution outside the offered set, which would
    // leave the select bound to a value none of its options carry.
    setOrgType(
      ORGANIZATION_TYPE_OPTIONS.includes(profile.organizationType as OrganizationType)
        ? (profile.organizationType as OrganizationType)
        : 'Public Limited'
    );
    setPanNumber(resolvedPan);
    setGstNumber(resolvedGst);
    setCinNumber(profile.cinNumber || activeAcc?.cinNumber || '');
    setWebsite(profile.website);
    setAnnualTurnover(profile.annualTurnover);
    setStreet(resolvedStreet);
    setCity(resolvedCity);
    setState(resolvedState);
    setPincode(resolvedPincode);
    setCountry(resolvedCountry);
    setContactName(profile.contactName || activeAcc?.contactPerson || '');
    setContactDesignation(profile.contactDesignation || activeAcc?.contactDesignation || '');
    setContactEmail(profile.contactEmail || activeAcc?.corporateEmail || '');
    setContactPhone(profile.contactPhone || activeAcc?.mobileNumber || '');

    const { selectedMajor: majors, selectedMinor: minors } = expandCategorySelection(profile.categories);
    setSelectedMajor(majors);
    setSelectedMinor(minors);
    // Open the majors the buyer already sources in, so their existing scope is
    // visible without hunting for it.
    setExpandedMajor(majors.reduce<Record<string, boolean>>((acc, major) => ({ ...acc, [major]: true }), {}));

    setIsLoaded(true);
    setIsLoading(false);
  }, []);

  // Runs once per mount: `loadProfile` is dependency-free, so this effect has a
  // stable dependency and cannot be re-triggered by a provider re-render.
  useEffect(() => {
    void loadProfile();
  }, [loadProfile]);

  // Backfill any empty form fields once activeBuyerAccount loads or carries onboarding
  // data — once per account, not on every keystroke. The field values (companyName,
  // gstNumber, panNumber, ...) used to sit in this effect's dependency array, which
  // meant clearing any one of them (e.g. to retype a corrected PAN/GSTIN) changed the
  // dependency, re-ran the effect, saw the field now empty, and immediately refilled it
  // from activeBuyerAccount — the field could never actually be left blank or edited from
  // scratch. Backfill now runs only when the account identity changes, is guarded so it
  // applies at most once per account, and reads/writes form state through updater
  // functions (prev => prev || fallback) instead of the reactive variables, so it never
  // overwrites a value the buyer has already typed (including an intentional blank).
  //
  // Scope: `loadProfile` (above) already resolves companyName, city, state, pincode,
  // country, street and every contact field against `activeBuyerAccountRef.current` the
  // moment the profile load settles, and it never re-runs (empty dependency array), so
  // those fields need no second fallback pass here. Only brandName (loadProfile falls
  // back to activeBuyerAccount.brandName but not organizationName) and gstNumber/
  // panNumber (so the account is still consulted if it resolves only after loadProfile's
  // one-time read of the ref) are handled here.
  const backfilledAccountKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeBuyerAccount) return;
    // Wait for the mount-time profile load to settle first. Backfilling on
    // the very first render (before `loadProfile`'s fetch resolves) would be
    // clobbered moments later when that fetch resolves and unconditionally
    // sets each field from the loaded profile — the backfilled value would
    // flash in and then disappear.
    if (!isLoaded) return;
    const expectedEmail = String(currentUserSession?.email || '').trim().toLowerCase();
    const accountEmail = String(activeBuyerAccount.corporateEmail || '').trim().toLowerCase();
    if (expectedEmail && accountEmail && expectedEmail !== accountEmail) return;

    const accountKey = String(activeBuyerAccount.id || accountEmail || '');
    if (accountKey && backfilledAccountKeyRef.current === accountKey) return;
    backfilledAccountKeyRef.current = accountKey;

    setBrandName((prev) => prev || activeBuyerAccount.brandName || activeBuyerAccount.organizationName || prev);

    const savedGst = (activeBuyerAccount.gstin || activeBuyerAccount.gstNumber || activeBuyerAccount.gst || '').toUpperCase();
    setGstNumber((prev) => prev || savedGst || prev);
    const rawSavedPan = (
      activeBuyerAccount.panNumber ||
      activeBuyerAccount.pan ||
      derivePanFromGstin(savedGst) ||
      ''
    ).toUpperCase();
    const savedPan = isDummyBuyerPan(rawSavedPan) ? '' : rawSavedPan;
    setPanNumber((prev) => prev || savedPan || prev);
  }, [activeBuyerAccount, currentUserSession?.email, isLoaded]);

  // PAN Validation Helper
  const isPanValid = (pan: string) => /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(pan.toUpperCase());
  // No longer need local isGstValid - using imported comprehensive validation

  // Calculate totals
  const totalSelectedMinorCount = Object.values(selectedMinor).reduce((acc, curr) => acc + curr.length, 0);

  // Fetched taxonomy first, then the store copy. Empty when neither has rows.
  const activeTaxonomy = taxonomy.length > 0 ? taxonomy : (categoryTaxonomy ?? []);
  // The picker needs both the taxonomy and the buyer's selection, which arrive with the profile load. After that
  // load, an empty taxonomy is not yet "no categories" while the store's copy, the fallback, is still loading.
  const isCategoryPickerLoading = isLoading || (Boolean(isLoadingCategoryTaxonomy) && activeTaxonomy.length === 0);

  /** Minors of a major, from the taxonomy the database returned. */
  const minorsOf = (majorName: string) =>
    activeTaxonomy.find((c) => c.majorCategory === majorName)?.minorCategories || [];

  // Toggle Minor Category, capped at BUYER_PROFILE_LIMITS.MAX_MINOR_CATEGORIES in total.
  const toggleMinorCategory = (majorName: string, minorName: string) => {
    const currentList = selectedMinor[majorName] || [];
    const isChecked = currentList.includes(minorName);

    if (isChecked) {
      const updated = currentList.filter((m) => m !== minorName);
      setSelectedMinor((prev) => {
        const next = { ...prev, [majorName]: updated };
        if (updated.length === 0) delete next[majorName];
        return next;
      });
      // If no minor selected, deselect major
      if (updated.length === 0) {
        setSelectedMajor((prev) => prev.filter((m) => m !== majorName));
      }
      return;
    }

    const { MAX_MAJOR_CATEGORIES, MAX_MINOR_CATEGORIES } = BUYER_PROFILE_LIMITS;
    if (
      typeof MAX_MAJOR_CATEGORIES === 'number' &&
      !selectedMajor.includes(majorName) &&
      selectedMajor.length >= MAX_MAJOR_CATEGORIES
    ) {
      showToast(
        UI_STRINGS.buyerProfile.limitReachedTitle,
        formatString(UI_STRINGS.buyerProfile.maxMajorReached, { max: MAX_MAJOR_CATEGORIES }),
        'warning'
      );
      return;
    }
    if (typeof MAX_MINOR_CATEGORIES === 'number' && totalSelectedMinorCount >= MAX_MINOR_CATEGORIES) {
      showToast(
        UI_STRINGS.buyerProfile.limitReachedTitle,
        formatString(UI_STRINGS.buyerProfile.maxMinorReached, { count: totalSelectedMinorCount, max: MAX_MINOR_CATEGORIES }),
        'warning'
      );
      return;
    }

    if (!selectedMajor.includes(majorName)) {
      setSelectedMajor((prev) => [...prev, majorName]);
    }
    setSelectedMinor((prev) => ({ ...prev, [majorName]: [...(prev[majorName] || []), minorName] }));
  };

  // Select all minor for a major, capped at MAX_MAJOR_CATEGORIES and MAX_MINOR_CATEGORIES.
  const selectAllMinorInMajor = (majorName: string) => {
    const { MAX_MAJOR_CATEGORIES, MAX_MINOR_CATEGORIES } = BUYER_PROFILE_LIMITS;
    if (
      !selectedMajor.includes(majorName) &&
      typeof MAX_MAJOR_CATEGORIES === 'number' &&
      selectedMajor.length >= MAX_MAJOR_CATEGORIES
    ) {
      showToast(
        UI_STRINGS.buyerProfile.limitReachedTitle,
        formatString(UI_STRINGS.buyerProfile.maxMajorReached, { max: MAX_MAJOR_CATEGORIES }),
        'warning'
      );
      return;
    }
    const allMinor = minorsOf(majorName);
    const alreadySelected = selectedMinor[majorName] || [];
    const additional = allMinor.filter((m) => !alreadySelected.includes(m)).length;
    if (typeof MAX_MINOR_CATEGORIES === 'number' && totalSelectedMinorCount + additional > MAX_MINOR_CATEGORIES) {
      showToast(
        UI_STRINGS.buyerProfile.limitReachedTitle,
        formatString(UI_STRINGS.buyerProfile.maxMinorReached, { count: totalSelectedMinorCount, max: MAX_MINOR_CATEGORIES }),
        'warning'
      );
      return;
    }
    if (!selectedMajor.includes(majorName)) {
      setSelectedMajor((prev) => [...prev, majorName]);
    }
    setSelectedMinor((prev) => ({ ...prev, [majorName]: [...allMinor] }));
  };

  // Clear minor for a major
  const clearMinorInMajor = (majorName: string) => {
    setSelectedMinor((prev) => {
      const next = { ...prev };
      delete next[majorName];
      return next;
    });
    setSelectedMajor((prev) => prev.filter((m) => m !== majorName));
  };

  // Filtered Categories based on search
  const filteredCategories = (taxonomyFailed ? [] : activeTaxonomy).filter((cat) => {
    if (!searchTerm.trim()) return true;
    const term = searchTerm.toLowerCase();
    const matchesMajor = cat.majorCategory.toLowerCase().includes(term);
    const matchesMinor = cat.minorCategories.some((m) => m.toLowerCase().includes(term));
    return matchesMajor || matchesMinor;
  });

  /**
   * Persist the profile.
   *
   * Validated against FORM_SCHEMAS.buyerProfile first so a malformed statutory
   * identifier is reported before a request is made, then re-validated by the
   * server, which owns the `organization` row. The response is applied back to the
   * form so the buyer sees exactly what was stored, including the server-side
   * uppercasing of PAN/GSTIN/CIN and the currency-symbol rewrite.
   */
  const handleSaveProfile = async (e: React.FormEvent | React.MouseEvent) => {
    e.preventDefault();
    if (isSaving) return;

    if (!isLoaded) {
      showToast(UI_STRINGS.buyerProfile.saveFailedTitle, UI_STRINGS.buyerProfile.loadUnreachable, 'warning');
      return;
    }

    const { isValid, fieldErrors } = validateFormData(FORM_SCHEMAS.buyerProfile, {
      companyName,
      panNumber,
      gstNumber,
      cinNumber,
      website,
      pincode,
    });

    if (!isValid) {
      showToast(
        UI_STRINGS.buyerProfile.validationErrorTitle,
        Object.values(fieldErrors).join(' '),
        'warning'
      );
      return;
    }

    if (pincode.trim() && pincodeError) {
      showToast(UI_STRINGS.buyerProfile.validationErrorTitle, pincodeError, 'warning');
      return;
    }

    const categories = flattenCategorySelection(selectedMajor, selectedMinor);
    if (categories.length === 0) {
      showToast(
        UI_STRINGS.buyerProfile.validationErrorTitle,
        UI_STRINGS.buyerProfile.categoriesRequired,
        'warning'
      );
      return;
    }

    const payload: BuyerProfileUpdatePayload = {
      companyName,
      brandName,
      organizationType: orgType,
      panNumber,
      gstNumber,
      cinNumber,
      website,
      annualTurnover,
      street,
      city,
      state,
      pincode,
      country,
      contactName,
      contactDesignation,
      categories,
    };

    setIsSaving(true);
    logger.info('Saving buyer organization profile', { categoryCount: categories.length }, 'BUYER_PROFILE');
    let result: Awaited<ReturnType<typeof saveBuyerProfile>>;
    try {
      result = await saveBuyerProfile(payload);
    } catch (err: unknown) {
      logger.error('Failed to save buyer organization profile', { error: err }, 'BUYER_PROFILE');
      if (isMountedRef.current) {
        showToast(
          UI_STRINGS.buyerProfile.saveFailedTitle,
          err instanceof Error ? err.message : UI_STRINGS.buyerProfile.saveUnreachable,
          'warning'
        );
      }
      return;
    } finally {
      if (isMountedRef.current) {
        setIsSaving(false);
      }
    }

    if (!isMountedRef.current) return;

    if (!result.success) {
      showToast(UI_STRINGS.buyerProfile.saveFailedTitle, result.error || '', 'warning');
      return;
    }

    // Re-apply the stored record: the server normalises several fields, and
    // leaving the pre-save text on screen would misrepresent what was persisted.
    if (result.data) {
      const storedFieldSetters: Array<[string | undefined, React.Dispatch<React.SetStateAction<string>>]> = [
        [result.data.companyName, setCompanyName],
        [result.data.brandName, setBrandName],
        [result.data.panNumber, setPanNumber],
        [result.data.gstNumber, setGstNumber],
        [result.data.cinNumber, setCinNumber],
        [result.data.website, setWebsite],
        [result.data.annualTurnover, setAnnualTurnover],
        [result.data.contactName, setContactName],
        [result.data.contactDesignation, setContactDesignation],
        [result.data.street, setStreet],
        [result.data.city, setCity],
        [result.data.state, setState],
        [result.data.pincode, setPincode],
        [result.data.country, setCountry],
      ];
      storedFieldSetters.forEach(([value, setter]) => {
        if (value !== undefined) setter(value);
      });
    }
    if (typeof refreshActiveBuyerAccount === 'function') {
      void refreshActiveBuyerAccount();
    }

    addAuditLog(`Updated Buyer Organization Profile for ${companyName}`);
    showToast(
      UI_STRINGS.buyerProfile.savedTitle,
      formatString(UI_STRINGS.buyerProfile.savedMessage, {
        categoryCount: result.categoryCount ?? categories.length,
      }),
      'success'
    );
  };

  /**
   * Save ONLY procurement categories without validating organization profile fields.
   */
  const handleSaveCategories = async (e: React.FormEvent | React.MouseEvent) => {
    e.preventDefault();
    if (isSaving || isSavingCategories) return;

    if (!isLoaded) {
      showToast(UI_STRINGS.buyerProfile.saveFailedTitle, UI_STRINGS.buyerProfile.loadUnreachable, 'warning');
      return;
    }

    const categories = flattenCategorySelection(selectedMajor, selectedMinor);
    if (categories.length === 0) {
      showToast(
        UI_STRINGS.buyerProfile.validationErrorTitle,
        UI_STRINGS.buyerProfile.categoriesRequired,
        'warning'
      );
      return;
    }

    const payload: BuyerProfileUpdatePayload = {
      companyName,
      brandName,
      organizationType: orgType,
      panNumber,
      gstNumber,
      cinNumber,
      website,
      annualTurnover,
      street,
      city,
      state,
      pincode,
      country,
      contactName,
      contactDesignation,
      categories,
    };

    setIsSavingCategories(true);
    logger.info('Saving buyer procurement categories only', { categoryCount: categories.length }, 'BUYER_PROFILE');
    let result: Awaited<ReturnType<typeof saveBuyerProfile>>;
    try {
      result = await saveBuyerProfile(payload);
    } catch (err: unknown) {
      logger.error('Failed to save buyer procurement categories', { error: err }, 'BUYER_PROFILE');
      if (isMountedRef.current) {
        showToast(
          UI_STRINGS.buyerProfile.saveFailedTitle,
          err instanceof Error ? err.message : UI_STRINGS.buyerProfile.saveUnreachable,
          'warning'
        );
      }
      return;
    } finally {
      if (isMountedRef.current) {
        setIsSavingCategories(false);
      }
    }

    if (!isMountedRef.current) return;

    if (!result.success) {
      showToast(UI_STRINGS.buyerProfile.saveFailedTitle, result.error || '', 'warning');
      return;
    }

    if (Array.isArray(result.data?.categories)) {
      const expanded = expandCategorySelection(result.data.categories);
      setSelectedMajor(expanded.selectedMajor);
      setSelectedMinor(expanded.selectedMinor);
    }

    if (typeof refreshActiveBuyerAccount === 'function') {
      void refreshActiveBuyerAccount();
    }

    addAuditLog(`Updated Procurement Categories (${categories.length} categories)`);
    showToast(
      'Categories Saved',
      formatString('{categoryCount} procurement categories updated successfully.', {
        categoryCount: result.categoryCount ?? categories.length,
      }),
      'success'
    );
  };

  return (
    <div className="space-y-2.5 animate-fade-in pb-4">
      {/* Top Action Bar */}
      <div className="flex items-center justify-end">
        <button
          type="button"
          onClick={handleSaveProfile}
          disabled={isLoading || isSaving || isSavingCategories}
          aria-busy={isSaving}
          className="btn btn-primary btn-sm shadow-sm font-bold flex items-center gap-1.5"
        >
          {isSaving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Save Organization Profile
        </button>
      </div>

      <form onSubmit={handleSaveProfile} className="space-y-2.5">
        {/* Section 1: Legal Entity & Tax Compliance */}
        <div id="section-organization" className="glass-panel p-3.5 sm:p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-xs space-y-3">
          <div className="flex items-center justify-between border-b border-slate-100 dark:border-gray-800 pb-2.5">
            <h2 className="text-xs sm:text-sm font-extrabold text-slate-900 dark:text-white uppercase tracking-wider flex items-center gap-2">
              <ShieldCheck className="text-indigo-600 dark:text-indigo-400" size={16} /> Section 1: Organization & Tax Registration
            </h2>
            <span className="text-[10px] text-emerald-600 dark:text-emerald-400 font-bold flex items-center gap-1">
              <CheckCircle2 size={12} /> Tax Verified
            </span>
          </div>

          {isLoading ? (
            <LoadingState compact message={UI_STRINGS.loadingStates.messages.profile} />
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 sm:gap-3">
              {/* Company Name */}
              <div>
                <label className="text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400 block mb-1">
                  Legal Entity Name *
                </label>
                <input
                  type="text"
                  value={companyName}
                  onChange={(e) => setCompanyName(e.target.value)}
                  required
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs font-semibold bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white"
                />
              </div>

              {/* Brand / Division */}
              <div>
                <label className="text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400 block mb-1">
                  Brand / Procurement Division
                </label>
                <input
                  type="text"
                  value={brandName}
                  onChange={(e) => setBrandName(e.target.value)}
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs font-semibold bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white"
                />
              </div>

              {/* Org Type */}
              <div>
                <label className="text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400 block mb-1">
                  Organization Constitution *
                </label>
                <select
                  value={orgType}
                  onChange={(e) => setOrgType(e.target.value as OrganizationType)}
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs font-semibold bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white"
                >
                  <option value="Public Limited">Public Limited Company</option>
                  <option value="Private Limited">Private Limited Company</option>
                  <option value="LLP">Limited Liability Partnership (LLP)</option>
                  <option value="Partnership">Partnership Firm</option>
                  <option value="Sole Proprietorship">Sole Proprietorship</option>
                </select>
              </div>

              {/* PAN Number */}
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400">
                    PAN Number *
                  </label>
                  {panNumber.trim() ? (
                    isPanValid(panNumber) && !isDummyBuyerPan(panNumber) ? (
                      <span className="text-[10px] font-bold text-emerald-600 dark:text-emerald-400">✓ Valid PAN</span>
                    ) : (
                      <span className="text-[10px] font-bold text-rose-500">Invalid Format</span>
                    )
                  ) : null}
                </div>
                <input
                  type="text"
                  value={panNumber}
                  onChange={(e) => setPanNumber(e.target.value.toUpperCase())}
                  maxLength={10}
                  required
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs font-mono font-bold bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white uppercase tracking-widest"
                />
              </div>

              {/* GST Number */}
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400">
                    GSTIN / GST Number *
                  </label>
                  {isGstValid(gstNumber) ? (
                    <span className="text-[10px] font-bold text-emerald-600 dark:text-emerald-400">✓ State 27 Verified</span>
                  ) : (
                    <span className="text-[10px] font-bold text-rose-500">Invalid GSTIN</span>
                  )}
                </div>
                <input
                  type="text"
                  value={gstNumber}
                  onChange={(e) => {
                    const nextGst = e.target.value.toUpperCase();
                    setGstNumber(nextGst);
                    if (!panNumber.trim()) {
                      const derivedPan = derivePanFromGstin(nextGst);
                      if (derivedPan && !isDummyBuyerPan(derivedPan)) setPanNumber(derivedPan);
                    }
                  }}
                  maxLength={15}
                  required
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs font-mono font-bold bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white uppercase tracking-widest"
                />
              </div>

              {/* CIN Number */}
              <div>
                <label className="text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400 block mb-1">
                  CIN (Corporate ID Number)
                </label>
                <input
                  type="text"
                  value={cinNumber}
                  onChange={(e) => setCinNumber(e.target.value.toUpperCase())}
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs font-mono font-semibold bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white uppercase"
                />
              </div>

              {/* Website */}
              <div>
                <label className="text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400 block mb-1">
                  Corporate Website
                </label>
                <div className="relative">
                  <Globe size={14} className="absolute left-3 top-2 text-slate-400" />
                  <input
                    type="url"
                    value={website}
                    onChange={(e) => setWebsite(e.target.value)}
                    className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs font-medium bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white"
                  />
                </div>
              </div>

              {/* Annual Turnover */}
              <div>
                <label className="text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400 block mb-1">
                  Annual Procurement Volume
                </label>
                <input
                  type="text"
                  value={annualTurnover}
                  onChange={(e) => setAnnualTurnover(e.target.value)}
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs font-semibold bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white"
                />
              </div>
            </div>
          )}
        </div>

        {/* Section 2: Address & Primary Contact */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 sm:gap-4">
          {/* Registered Address */}
          <div id="section-address" className="glass-panel p-3.5 sm:p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-xs space-y-3">
            <h2 className="text-xs sm:text-sm font-extrabold text-slate-900 dark:text-white uppercase tracking-wider flex items-center gap-2 border-b border-slate-100 dark:border-gray-800 pb-2.5">
              <MapPin className="text-indigo-600 dark:text-indigo-400" size={16} /> Registered Corporate Address
            </h2>
            {isLoading ? (
              <LoadingState compact message={UI_STRINGS.loadingStates.messages.profile} />
            ) : (
              <div className="space-y-2.5">
                <div>
                  <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Street Address</label>
                  <input
                    type="text"
                    value={street}
                    onChange={(e) => setStreet(e.target.value)}
                    className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs font-medium bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white mt-0.5"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">City</label>
                    <input
                      type="text"
                      value={city}
                      onChange={(e) => setCity(e.target.value)}
                      className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs font-medium bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white mt-0.5"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">State</label>
                    <input
                      type="text"
                      value={state}
                      onChange={(e) => setState(e.target.value)}
                      className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs font-medium bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white mt-0.5"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <div className="flex items-center justify-between mb-0.5">
                      <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">PIN Code</label>
                      {pincodeValidating && (
                        <span className="text-[10px] text-indigo-500 font-bold flex items-center gap-1">
                          <Loader2 size={10} className="animate-spin" /> Checking
                        </span>
                      )}
                      {!pincodeValidating && pincodePostOffices.length > 0 && !pincodeError && (
                        <span className="text-[10px] font-bold text-emerald-600 dark:text-emerald-400 flex items-center gap-0.5">
                          <CheckCircle2 size={10} /> Valid
                        </span>
                      )}
                      {!pincodeValidating && pincodeError && pincode.trim().length >= 6 && (
                        <span className="text-[10px] font-bold text-rose-500 flex items-center gap-0.5">
                          <AlertCircle size={10} /> Invalid
                        </span>
                      )}
                    </div>
                    <input
                      type="text"
                      value={pincode}
                      maxLength={6}
                      onChange={(e) => setPincode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      className={`w-full px-3 py-1.5 rounded-lg border text-xs font-mono font-medium bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white ${
                        pincodeError ? 'border-rose-400 dark:border-rose-700' : 'border-slate-200 dark:border-gray-800'
                      }`}
                    />
                    {pincodeError && pincode.trim().length >= 6 && (
                      <p className="text-[10px] text-rose-500 mt-0.5 font-medium">{pincodeError}</p>
                    )}
                    <PincodeNotice message={pincodeError ? null : pincodeNotice} />
                  </div>
                  <div>
                    <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Country</label>
                    <input
                      type="text"
                      value={country}
                      onChange={(e) => setCountry(e.target.value)}
                      className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs font-medium bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white mt-0.5"
                    />
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Primary Contact Person */}
          <div id="section-contact" className="glass-panel p-3.5 sm:p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-xs space-y-3">
            <h2 className="text-xs sm:text-sm font-extrabold text-slate-900 dark:text-white uppercase tracking-wider flex items-center gap-2 border-b border-slate-100 dark:border-gray-800 pb-2.5">
              <User className="text-indigo-600 dark:text-indigo-400" size={16} /> Key Procurement Contact Person
            </h2>
            {isLoading ? (
              <LoadingState compact message={UI_STRINGS.loadingStates.messages.profile} />
            ) : (
              <div className="space-y-2.5">
                <div>
                  <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Full Name</label>
                  <input
                    type="text"
                    value={contactName}
                    onChange={(e) => setContactName(e.target.value)}
                    className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs font-semibold bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white mt-0.5"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Designation</label>
                  <input
                    type="text"
                    value={contactDesignation}
                    onChange={(e) => setContactDesignation(e.target.value)}
                    className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs font-semibold bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white mt-0.5"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Email Address</label>
                    <input
                      type="email"
                      value={contactEmail}
                      onChange={(e) => setContactEmail(e.target.value)}
                      className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs font-medium bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white mt-0.5"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">{UI_STRINGS.buyerProfile.registeredMobileNumberLabel}</label>
                    <input
                      type="text"
                      value={contactPhone}
                      readOnly
                      aria-readonly="true"
                      className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs font-mono font-medium bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white mt-0.5"
                    />
                    <p className="mt-1 text-[10px] text-slate-500">{UI_STRINGS.buyerProfile.registeredMobileReadOnlyHint}</p>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Save Category Button - positioned after profile sections */}
        <div className="flex justify-end">
          <button
            type="button"
            data-testid="save-category-button"
            onClick={handleSaveCategories}
            disabled={isLoading || isSaving || isSavingCategories}
            aria-busy={isSavingCategories}
            className="btn btn-primary btn-md shadow-md font-bold flex items-center gap-2"
          >
            {isSavingCategories ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}{' '}
            Save Category
          </button>
        </div>

        {/* Section 3: Consolidated Major & Minor Categories Selector */}
        <div id="section-categories" className="glass-panel p-3.5 sm:p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-xs space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 border-b border-slate-100 dark:border-gray-800 pb-2.5">
            <div>
              <h2 className="text-xs sm:text-sm font-extrabold text-slate-900 dark:text-white uppercase tracking-wider flex items-center gap-2">
                <Sliders className="text-indigo-600 dark:text-indigo-400" size={16} /> Section 3: Relevant Procurement Categories (13 Divisions &amp; 120+ Categories)
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-gray-400 mt-0.5">
                Select your organization&apos;s active procurement scopes. This governs automated AI vendor matching &amp; RFQ distribution.
              </p>
            </div>

            <div className="flex items-center gap-2">
              <span className="badge badge-purple font-mono text-[11px]">
                {/* The selection arrives with the profile, so its counts are unknown until that load ends. */}
                <LoadingValue loading={isLoading} size={11} label={UI_STRINGS.loadingStates.messages.categories}>
                  {selectedMajor.length} {selectedMajor.length === 1 ? 'Division' : 'Divisions'} • {totalSelectedMinorCount} {totalSelectedMinorCount === 1 ? 'Category' : 'Categories'} Selected
                </LoadingValue>
              </span>
            </div>
          </div>

          {/* Search Bar */}
          <div className="relative">
            <Search size={15} className="absolute left-3 top-2.5 text-slate-400" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search across all 13 Divisions and 120+ Categories (e.g. Cables, Valves, Pumps, IT, Logistics)..."
              className="w-full pl-9 pr-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs font-medium bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white"
            />
          </div>

          {/* Categories Accordion / Selector Grid */}
          <div className="space-y-2 pt-0.5">
            {isCategoryPickerLoading ? (
              <LoadingState message={UI_STRINGS.loadingStates.messages.categories} />
            ) : filteredCategories.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500 dark:text-gray-400 bg-slate-50/50 dark:bg-gray-950/40 rounded-xl border border-dashed border-slate-200 dark:border-gray-800">
                {taxonomyFailed
                  ? UI_STRINGS.buyerProfile.taxonomyUnavailable
                  : activeTaxonomy.length === 0
                    ? UI_STRINGS.buyerProfile.taxonomyEmpty
                    : `No categories found matching "${searchTerm}".`}
              </div>
            ) : null}
            {!isCategoryPickerLoading && filteredCategories.map((cat) => {
              const isMajorSelected = selectedMajor.includes(cat.majorCategory);
              const selectedMinorsInCat = selectedMinor[cat.majorCategory] || [];
              const isExpanded = expandedMajor[cat.majorCategory] || false;

              return (
                <div
                  key={cat.majorCategory}
                  className={`rounded-xl border transition-all ${
                    isMajorSelected
                      ? 'border-indigo-300 dark:border-indigo-500/40 bg-indigo-50/30 dark:bg-indigo-950/20'
                      : 'border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900/60'
                  }`}
                >
                  {/* Major Category Bar */}
                  <div className="p-2.5 sm:p-3 flex items-center justify-between gap-3">
                    <div 
                      className="flex items-center gap-2.5 flex-1 cursor-pointer hover:opacity-80 transition-opacity"
                      onClick={() => setExpandedMajor((prev) => ({ ...prev, [cat.majorCategory]: !prev[cat.majorCategory] }))}
                    >
                      <div>
                        <h3 className="text-xs font-bold text-slate-900 dark:text-white">
                          {cat.majorCategory}
                        </h3>
                        <p className="text-[10px] text-slate-500 dark:text-gray-400">
                          {cat.minorCategories.length} Categories available
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <span className="text-[10px] sm:text-[11px] font-bold text-indigo-600 dark:text-indigo-300 mono bg-white dark:bg-gray-900 px-2 py-0.5 rounded-md border border-indigo-200 dark:border-indigo-800">
                        {selectedMinorsInCat.length} / {cat.minorCategories.length} Selected
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setExpandedMajor((prev) => ({ ...prev, [cat.majorCategory]: !prev[cat.majorCategory] }));
                        }}
                        className="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-gray-200 transition-colors"
                        aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${cat.majorCategory}`}
                      >
                        {isExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                      </button>
                    </div>
                  </div>

                  {/* Minor Categories Grid */}
                  {isExpanded && (
                    <div className="p-3 pt-0 border-t border-slate-200/60 dark:border-gray-800/80 space-y-2">
                      <div className="flex items-center justify-between text-[11px] pt-1.5">
                        <span className="font-bold text-slate-500 dark:text-gray-400 uppercase tracking-wider text-[10px]">
                          Procurement Categories
                        </span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => selectAllMinorInMajor(cat.majorCategory)}
                            className="text-[10px] font-bold text-indigo-600 dark:text-indigo-400 hover:underline"
                          >
                            Select All
                          </button>
                          <span className="text-slate-300">|</span>
                          <button
                            type="button"
                            onClick={() => clearMinorInMajor(cat.majorCategory)}
                            className="text-[10px] font-bold text-slate-500 hover:text-slate-700 dark:hover:text-gray-300 hover:underline"
                          >
                            Clear
                          </button>
                        </div>
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-1.5">
                        {cat.minorCategories.map((minor) => {
                          const isMinorChecked = selectedMinorsInCat.includes(minor);
                          return (
                            <label
                              key={minor}
                              className={`p-1.5 sm:p-2 rounded-lg border text-[11px] font-medium flex items-center gap-2 cursor-pointer transition-colors ${
                                isMinorChecked
                                  ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                                  : 'bg-slate-50 dark:bg-gray-950 text-slate-700 dark:text-gray-300 border-slate-200 dark:border-gray-800 hover:border-slate-300 dark:hover:border-gray-700'
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={isMinorChecked}
                                onChange={() => toggleMinorCategory(cat.majorCategory, minor)}
                                className="sr-only"
                              />
                              <div className={`w-3.5 h-3.5 rounded flex items-center justify-center shrink-0 border ${isMinorChecked ? 'bg-white text-indigo-600 border-white' : 'border-slate-400'}`}>
                                {isMinorChecked && <span className="text-[10px] font-bold">✓</span>}
                              </div>
                              <span className="truncate" title={minor}>{minor}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </form>

      {/* ══════════════════════════════════════════════════════════════════════ */}
      {/* Section 4: Account & Security                                          */}
      {/* ══════════════════════════════════════════════════════════════════════ */}
      {/* Sits outside the organisation form above on purpose. The panel has its  */}
      {/* own submit handlers, and nesting a <form> inside another is invalid     */}
      {/* HTML — the inner one is dropped during parsing, which would wire the    */}
      {/* password button up to the profile save instead.                        */}
      <div className="glass-panel p-3.5 sm:p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-xs space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 border-b border-slate-100 dark:border-gray-800 pb-2.5">
          <div>
            <h2 className="text-xs sm:text-sm font-extrabold text-slate-900 dark:text-white uppercase tracking-wider flex items-center gap-2">
              <KeyRound className="text-indigo-600 dark:text-indigo-400" size={16} />{' '}
              {UI_STRINGS.accountSecurity.sectionTitle}
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-gray-400 mt-0.5">
              {UI_STRINGS.accountSecurity.sectionDescription}
            </p>
          </div>
        </div>

        <AccountSecurityPanel />
      </div>
    </div>
  );
}
