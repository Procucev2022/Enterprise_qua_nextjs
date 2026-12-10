'use client';

// ==============================================================================
// CATEGORY MANAGER — INVITE VENDORS TO AN RFQ
// ==============================================================================
// Category match alone no longer grants a vendor visibility into an RFQ (see
// storeService.vendorCoversRFQ) — it only produces the candidate pool this
// modal fetches and lets the category manager pick from. Modal shell mirrors
// VendorUploadModal.tsx; the checkbox styling mirrors buyer-profile.tsx's
// category-chip pattern.
// ==============================================================================

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  X,
  Send,
  CheckCircle2,
  Loader2,
  AlertTriangle,
  Users,
  Search,
  UserPlus,
  Trash2,
  MapPin,
} from 'lucide-react';
import { useApp } from '@/lib/store';
import { fetchAllVendors, fetchVendorCandidates, inviteVendorsToRFQ } from '@/lib/rfqClient';
import { withVendorFetchSignal } from '@/lib/vendorFetchSignal';
import { fetchCategoryTaxonomy } from '@/lib/buyerProfileClient';
import { getCategoryTaxonomy, getMajorCategories, getMinorCategories } from '@/lib/categoryTaxonomy';
import { authClient } from '@/lib/authClient';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import {
  MAX_INVITE_VENDORS,
  createBackdropClickHandler,
  fitSearchTokensToMaxLength,
  getIndianStates,
  getCitiesForState,
  isPlaceholderVendorCategory,
  isVendorActive,
  normalizeVendorCategoryList,
  parseSearchTokens,
} from '@/lib/constants';
import { usePincodeAutoFill } from '@/lib/usePincodeAutoFill';
import {
  VENDOR_DIRECTORY_QUERY_SCHEMA,
  mergePastedInputText,
  sanitize10DigitMobile,
  validateIndianMobileInput,
} from '@/lib/validationSchemas';
import PincodeAutoFillField from '@/app/components/PincodeAutoFillField';
import VendorDivisionCategorySelector from '@/app/components/VendorDivisionCategorySelector';
import type { MajorMinorCategory, RFQItem, RFQVendorCandidate, VendorPageMeta } from '@/lib/types';
import { minorNamesMatch, normalizeCategory } from '@/lib/vendorMatching';

// "All Vendors" can legitimately span tens of thousands of rows (the real
// directory is 80k+ vendors) — fetched and rendered a page at a time rather
// than all at once, which previously crashed the browser tab.
const ALL_VENDORS_PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 350;
const VENDOR_QUERY_TIMEOUT_PATTERN = /CPU time limit|D1_ERROR|timeout|temporarily unavailable/i;

function resolveAllVendorsErrorMessage(
  rawError: string | undefined,
  fallbackMessage: string,
  timeoutMessage: string
): string {
  const message = rawError || fallbackMessage;
  return VENDOR_QUERY_TIMEOUT_PATTERN.test(message) ? timeoutMessage : message;
}

function getAllVendorsRequestPageSize(searchText: string): number {
  const tokens = parseSearchTokens(searchText);
  const tokenCount = tokens.length;
  if (tokenCount <= 1) return ALL_VENDORS_PAGE_SIZE;
  const perTokenFactor = tokens.some((token) => token.includes('@')) ? 5 : 10;
  return Math.min(
    VENDOR_DIRECTORY_QUERY_SCHEMA.pageSize.max,
    Math.max(ALL_VENDORS_PAGE_SIZE, tokenCount * perTokenFactor)
  );
}

function resolveVendorChipLabel(vendor: RFQVendorCandidate | undefined, fallbackId: string): string {
  const trimmedName = String(vendor?.name || '').trim();
  if (trimmedName) return trimmedName;
  const trimmedEmail = String(vendor?.email || '').trim();
  return trimmedEmail || fallbackId;
}

function matchVendorBySearchToken(
  vendor: RFQVendorCandidate,
  normalizedToken: string,
  exactOnly: boolean
): boolean {
  const vEmail = String(vendor.email || '').toLowerCase().trim();
  const vCorpEmail = String((vendor as RFQVendorCandidate & { corporateEmail?: string }).corporateEmail || '').toLowerCase().trim();
  const vName = String(vendor.name || '').toLowerCase().trim();
  const vContact = String(vendor.contactPerson || '').toLowerCase().trim();

  if (normalizedToken.includes('@')) {
    if (vEmail === normalizedToken || vCorpEmail === normalizedToken) return true;
    return !exactOnly && (vEmail.includes(normalizedToken) || vCorpEmail.includes(normalizedToken));
  }
  if (vName === normalizedToken || vContact === normalizedToken) return true;
  return !exactOnly && (vName.includes(normalizedToken) || vContact.includes(normalizedToken));
}

function matchPasteTokensAgainstPool(
  tokens: string[],
  pool: Iterable<RFQVendorCandidate>,
  isAssigned: (candidate: { id?: string; email?: string } | undefined | null) => boolean
): { matchedVendors: RFQVendorCandidate[]; notFoundCount: number } {
  const availablePool = Array.from(pool).filter((v) => isVendorActive(v) && !isAssigned(v));
  const matchedVendors: RFQVendorCandidate[] = [];
  const matchedVendorIds = new Set<string>();
  let notFoundCount = 0;

  for (const token of tokens) {
    const q = token.toLowerCase().trim();
    if (!q) continue;

    const found =
      availablePool.find((v) => !matchedVendorIds.has(v.id) && matchVendorBySearchToken(v, q, true)) ||
      availablePool.find((v) => !matchedVendorIds.has(v.id) && matchVendorBySearchToken(v, q, false));

    if (found) {
      matchedVendors.push(found);
      matchedVendorIds.add(found.id);
    } else {
      notFoundCount++;
    }
  }

  return { matchedVendors, notFoundCount };
}

interface InviteVendorsModalProps {
  isOpen: boolean;
  rfq: RFQItem | null;
  onClose: () => void;
  onInvited?: (updatedRfq: RFQItem, invitedCount: number) => void;
}

const S = UI_STRINGS.inviteVendors;

type Tab = 'category' | 'all';

/** Every category string an RFQ carries — mirrors storeService._rfqCategorySignals. */
function rfqCategorySignals(rfq: RFQItem): string[] {
  const signals: string[] = [];
  if (rfq.category) signals.push(rfq.category);
  for (const ent of Array.isArray(rfq.extractedEntities) ? rfq.extractedEntities : []) {
    if (ent.majorCategory) signals.push(ent.majorCategory);
    if (ent.minorCategory) signals.push(ent.minorCategory);
    if (ent.category) signals.push(ent.category);
  }
  return signals;
}

/** The minor categories the RFQ names, from its header and its line items. */
function rfqMinorCategories(rfq: RFQItem): string[] {
  const names = [rfq.minorCategory];
  for (const ent of Array.isArray(rfq.extractedEntities) ? rfq.extractedEntities : []) {
    names.push(ent.minorCategory);
  }
  return Array.from(new Set(names.map((name) => String(name || '').trim()).filter(Boolean)));
}

/**
 * Whether the vendor carries one of the RFQ's categories. When the RFQ names minor
 * categories only a minor match counts, mirroring storeService.vendorCoversMinorCategory.
 * Otherwise the vendor matches on its major or minor category, case-insensitively.
 */
function vendorCoversAnySignal(vendor: RFQVendorCandidate, signals: string[], minors: string[]): boolean {
  if (minors.length > 0) {
    const pools = [vendor.majorCategory, ...(Array.isArray(vendor.minorCategories) ? vendor.minorCategories : [])]
      .map((c) => normalizeCategory(c))
      .filter(Boolean);
    return minors.some((minor) => {
      const key = normalizeCategory(minor);
      return pools.some((pool) => minorNamesMatch(pool, key));
    });
  }
  const pools = [vendor.majorCategory, ...(Array.isArray(vendor.minorCategories) ? vendor.minorCategories : [])].map(
    (c) => String(c || '').trim().toLowerCase()
  );
  return signals.some((s) => pools.includes(String(s || '').trim().toLowerCase()));
}

/** Collect sorted distinct minor categories from taxonomy, RFQ line items, and loaded vendors. */
function buildMinorCategoryOptions({
  selectedMajor,
  taxonomyGroups,
  categoryTaxonomy,
  effectiveCategoryOptions,
  rfq,
  vendors,
}: {
  selectedMajor: string;
  taxonomyGroups: MajorMinorCategory[];
  categoryTaxonomy: MajorMinorCategory[];
  effectiveCategoryOptions: string[];
  rfq: RFQItem | null;
  vendors: RFQVendorCandidate[];
}): string[] {
  const byNorm = new Map<string, string>();
  const addMinor = (val?: string | null) => {
    const trimmed = String(val || '').trim();
    const norm = normalizeCategory(trimmed);
    if (norm && !byNorm.has(norm)) {
      byNorm.set(norm, trimmed);
    }
  };

  const selectedMajorNorm = normalizeCategory(selectedMajor);
  const allGroups = [...taxonomyGroups, ...categoryTaxonomy];

  if (selectedMajorNorm) {
    allGroups.forEach((group) => {
      if (normalizeCategory(group?.majorCategory) === selectedMajorNorm && Array.isArray(group?.minorCategories)) {
        group.minorCategories.forEach(addMinor);
      }
    });
    if (typeof getMinorCategories === 'function') {
      getMinorCategories(selectedMajor).forEach(addMinor);
    }
    if (rfq) {
      if (normalizeCategory(rfq.category) === selectedMajorNorm) {
        addMinor(rfq.minorCategory);
      }
      for (const ent of rfq.extractedEntities || []) {
        const entityMajorNorm = normalizeCategory(ent.majorCategory || ent.category || rfq.category);
        if (entityMajorNorm === selectedMajorNorm) {
          addMinor(ent.minorCategory);
        }
      }
    }
    vendors.forEach((v) => {
      if (normalizeCategory(v?.majorCategory) === selectedMajorNorm && Array.isArray(v?.minorCategories)) {
        v.minorCategories.forEach(addMinor);
      }
    });
  } else {
    allGroups.forEach((group) => {
      if (Array.isArray(group?.minorCategories)) {
        group.minorCategories.forEach(addMinor);
      }
    });
    if (typeof getMinorCategories === 'function') {
      effectiveCategoryOptions.forEach((major) => getMinorCategories(major).forEach(addMinor));
    }
    if (rfq) {
      rfqMinorCategories(rfq).forEach(addMinor);
    }
    vendors.forEach((v) => {
      if (Array.isArray(v?.minorCategories)) {
        v.minorCategories.forEach(addMinor);
      }
    });
  }

  return Array.from(byNorm.values()).sort((a, b) => a.localeCompare(b));
}

/** Resolves the initial/submitted Division while filtering out placeholder category labels. */
function resolveDefaultVendorDivision(
  selectedDivision: string,
  rfqCategory: string | undefined,
  categoryOptions: string[]
): string {
  const trimmedSelected = selectedDivision.trim();
  if (trimmedSelected && !isPlaceholderVendorCategory(trimmedSelected)) {
    return trimmedSelected;
  }
  const trimmedRfq = (rfqCategory || '').trim();
  if (trimmedRfq && !isPlaceholderVendorCategory(trimmedRfq)) {
    return trimmedRfq;
  }
  return categoryOptions.find((opt) => !isPlaceholderVendorCategory(opt)) || '';
}

export default function InviteVendorsModal({ isOpen, rfq, onClose, onInvited }: InviteVendorsModalProps) {
  const { showToast, categoryTaxonomy } = useApp();

  const [tab, setTab] = useState<Tab>('category');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<RFQVendorCandidate[]>([]);
  const [allVendors, setAllVendors] = useState<RFQVendorCandidate[] | null>(null);
  const [allVendorsError, setAllVendorsError] = useState<string | null>(null);
  const [allVendorsLoading, setAllVendorsLoading] = useState(false);
  const [allVendorsLoadingMore, setAllVendorsLoadingMore] = useState(false);
  const [allVendorsPagination, setAllVendorsPagination] = useState<VendorPageMeta | null>(null);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [minorCategoryFilter, setMinorCategoryFilter] = useState('');
  const [stateFilter, setStateFilter] = useState('');
  const [cityFilter, setCityFilter] = useState('');
  const [categoryOptions, setCategoryOptions] = useState<string[]>(() => getMajorCategories());
  const [taxonomyGroups, setTaxonomyGroups] = useState<MajorMinorCategory[]>([]);
  const [categoryLoadError, setCategoryLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [submitting, setSubmitting] = useState(false);
  const [submitFeedback, setSubmitFeedback] = useState<{ type: 'warning' | 'error'; message: string } | null>(null);
  const [pasteSummary, setPasteSummary] = useState<string | null>(null);

  // Persistent registry of all seen vendor records to resolve names in selected chips
  const knownVendorsRef = useRef<Map<string, RFQVendorCandidate>>(new Map());
  const selectedRef = useRef<Set<string>>(selected);
  selectedRef.current = selected;
  const pendingPasteRef = useRef<{ searchKey: string; tokens: string[] } | null>(null);

  // Add New Vendor (V0 & V2 feature)
  const [showAddVendorModal, setShowAddVendorModal] = useState(false);
  const [creatingVendor, setCreatingVendor] = useState(false);
  const [addVendorError, setAddVendorError] = useState<string | null>(null);
  const [newVendorName, setNewVendorName] = useState('');
  const [newVendorContactPerson, setNewVendorContactPerson] = useState('');
  const [newVendorEmail, setNewVendorEmail] = useState('');
  const [newVendorPhone, setNewVendorPhone] = useState('');
  const [newVendorPhoneError, setNewVendorPhoneError] = useState<string | null>(null);
  const [newVendorMajorCategories, setNewVendorMajorCategories] = useState<string[]>([]);
  const [newVendorMinorCategories, setNewVendorMinorCategories] = useState<string[]>([]);
  const [newVendorMinorInput, setNewVendorMinorInput] = useState('');
  const [newVendorCity, setNewVendorCity] = useState('');
  const [newVendorState, setNewVendorState] = useState('');
  const {
    pincode: newVendorPincode,
    handlePincodeChange: handleNewVendorPincodeChange,
    resetPincode: resetNewVendorPincode,
    pincodeError: newVendorPincodeError,
    pincodeValidating: newVendorPincodeValidating,
    pincodeNotice: newVendorPincodeNotice,
    isPincodeVerified: isNewVendorPincodeVerified,
  } = usePincodeAutoFill({
    initialFillLocationOnMatch: true,
    city: newVendorCity,
    state: newVendorState,
    onLocationResolved: ({ city, state }) => {
      if (city) setNewVendorCity(city);
      if (state) setNewVendorState(state);
    },
  });

  useEffect(() => {
    if (!isOpen || !rfq) return;
    const signals = rfqCategorySignals(rfq);
    setTab(signals.length === 0 ? 'all' : 'category');
    setSearch('');
    setDebouncedSearch('');
    setCategoryFilter('');
    setMinorCategoryFilter('');
    setStateFilter('');
    setCityFilter('');
    setLoading(true);
    setError(null);
    setSelected(new Set());
    setSubmitFeedback(null);
    setPasteSummary(null);
    pendingPasteRef.current = null;
    setAllVendors(null);
    setAllVendorsError(null);
    setAllVendorsPagination(null);
    setCategoryLoadError(null);
    knownVendorsRef.current.clear();

    void fetchVendorCandidates(rfq.id).then((result) => {
      if (result.success) {
        const activeCandidates = result.candidates.filter((c) => isVendorActive(c));
        setCandidates(activeCandidates);
        activeCandidates.forEach((c) => {
          if (c?.id) knownVendorsRef.current.set(c.id, c);
        });
      } else {
        setError(result.error || S.loadFailed);
      }
      setLoading(false);
    });

    // A failed category load keeps the options already known and says so, instead of hiding the failure.
    void fetchCategoryTaxonomy()
      .then((result) => {
        const fetchedGroups = result.success && Array.isArray(result.data) ? result.data : [];
        const fetched = fetchedGroups.map((c) => c.majorCategory).filter(Boolean);
        if (fetched.length > 0) {
          setTaxonomyGroups(fetchedGroups);
          setCategoryOptions(fetched);
          setCategoryLoadError(null);
        } else {
          setCategoryLoadError(UI_STRINGS.inviteVendors.categoryOptionsLoadFailed);
        }
      })
      .catch(() => {
        setCategoryLoadError(UI_STRINGS.inviteVendors.categoryOptionsLoadFailed);
      });
  }, [isOpen, rfq]);

  // Escape key support to close modals
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting && !creatingVendor) {
        if (showAddVendorModal) {
          setShowAddVendorModal(false);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, submitting, creatingVendor, showAddVendorModal, onClose]);

  // Track known vendors for displaying chip names across searches and filters
  useEffect(() => {
    candidates.forEach((c) => {
      if (c?.id) knownVendorsRef.current.set(c.id, c);
    });
  }, [candidates]);

  useEffect(() => {
    if (allVendors) {
      allVendors.forEach((v) => {
        if (v?.id) knownVendorsRef.current.set(v.id, v);
      });
    }
  }, [allVendors]);

  // Debounce free-text search before it re-triggers a server-side page fetch.
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [search]);

  const buildAssignedMatcher = (currentRfq: RFQItem | null) => {
    const invitedIds = new Set<string>();
    const invitedEmails = new Set<string>();
    for (const v of currentRfq?.assignedVendors || []) {
      const id = String(v?.id || (v as unknown as { vendorId?: string })?.vendorId || '').trim();
      const email = String(v?.email || '').trim().toLowerCase();
      if (id) invitedIds.add(id);
      if (email) invitedEmails.add(email);
    }
    return (candidate: { id?: string; email?: string } | undefined | null): boolean => {
      if (!candidate) return false;
      const cid = String(candidate.id || '').trim();
      if (cid && invitedIds.has(cid)) return true;
      const cemail = String(candidate.email || '').trim().toLowerCase();
      return Boolean(cemail && invitedEmails.has(cemail));
    };
  };

  const stampInvited = (vendors: RFQVendorCandidate[]): RFQVendorCandidate[] => {
    const isAssigned = buildAssignedMatcher(rfq);
    return vendors.filter((v) => isVendorActive(v)).map((v) => ({ ...v, alreadyInvited: isAssigned(v) }));
  };

  // Fetched lazily on first switch into "All Vendors", and re-fetched from
  // page 1 whenever the (debounced) search term, category, state, or city filter changes.
  const lastFetchedKeyRef = useRef<string | null>(null);
  const fetchSeqRef = useRef(0);
  const allVendorsAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => allVendorsAbortRef.current?.abort(), []);

  const applyPasteMatches = (tokens: string[], pool: Iterable<RFQVendorCandidate>) => {
    const { matchedVendors, notFoundCount } = matchPasteTokensAgainstPool(
      tokens,
      pool,
      buildAssignedMatcher(rfq)
    );

    if (matchedVendors.length > 0) {
      const nextSelected = new Set(selectedRef.current);
      let reachedLimit = false;
      for (const v of matchedVendors) {
        if (nextSelected.has(v.id)) continue;
        if (nextSelected.size >= MAX_INVITE_VENDORS) {
          reachedLimit = true;
          break;
        }
        nextSelected.add(v.id);
      }
      selectedRef.current = nextSelected;
      setSelected(nextSelected);

      if (reachedLimit || matchedVendors.length > MAX_INVITE_VENDORS) {
        showToast('Limit Reached', formatString(S.maxSelectionWarning, { max: MAX_INVITE_VENDORS }), 'warning');
      }
    }

    const summary = notFoundCount > 0
      ? formatString(S.pasteSummary, { matched: matchedVendors.length, notFound: notFoundCount })
      : formatString(S.pasteSummaryAllMatched, { matched: matchedVendors.length });
    setPasteSummary(summary);
    return { matchedVendors, notFoundCount };
  };

  useEffect(() => {
    if (!isOpen || !rfq || tab !== 'all') {
      allVendorsAbortRef.current?.abort();
      return;
    }
    const key = `${debouncedSearch}|${categoryFilter}|${minorCategoryFilter}|${stateFilter}|${cityFilter}`;
    if (allVendors !== null && lastFetchedKeyRef.current === key) return;
    lastFetchedKeyRef.current = key;
    allVendorsAbortRef.current?.abort();
    const controller = new AbortController();
    allVendorsAbortRef.current = controller;
    const seq = ++fetchSeqRef.current;
    const requestPageSize = getAllVendorsRequestPageSize(debouncedSearch);
    setAllVendorsLoading(true);
    setAllVendorsError(null);
    void withVendorFetchSignal(controller.signal, () =>
      fetchAllVendors({
        page: 1,
        pageSize: requestPageSize,
        search: debouncedSearch,
        category: categoryFilter,
        ...(minorCategoryFilter ? { minors: [minorCategoryFilter] } : {}),
        state: stateFilter,
        city: cityFilter,
      })
    ).then((result) => {
      if (seq !== fetchSeqRef.current) return;
      if (result.success) {
        const stamped = stampInvited(result.candidates);
        stamped.forEach((v) => {
          if (v?.id) knownVendorsRef.current.set(v.id, v);
        });
        setAllVendors(stamped);
        setAllVendorsPagination(result.pagination);

        const pendingPaste = pendingPasteRef.current;
        if (pendingPaste && pendingPaste.searchKey === debouncedSearch) {
          pendingPasteRef.current = null;
          const poolMap = new Map<string, RFQVendorCandidate>();
          candidates.forEach((c) => poolMap.set(c.id, c));
          stamped.forEach((v) => poolMap.set(v.id, v));
          knownVendorsRef.current.forEach((v, id) => poolMap.set(id, v));
          applyPasteMatches(pendingPaste.tokens, poolMap.values());
        }
      } else {
        lastFetchedKeyRef.current = null;
        if (pendingPasteRef.current && pendingPasteRef.current.searchKey === debouncedSearch) {
          pendingPasteRef.current = null;
          setPasteSummary(null);
        }
        setAllVendorsError(resolveAllVendorsErrorMessage(result.error, S.allVendorsLoadFailed, S.dbQueryTimeout));
      }
      setAllVendorsLoading(false);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- rfq.assignedVendors is only read via stampInvited at fetch time, not a re-fetch trigger
  }, [isOpen, rfq, tab, debouncedSearch, categoryFilter, minorCategoryFilter, stateFilter, cityFilter]);

  const loadMoreAllVendors = () => {
    if (!allVendorsPagination || allVendorsLoadingMore) return;
    const nextPage = allVendorsPagination.page + 1;
    if (nextPage > allVendorsPagination.totalPages) return;
    const seq = ++fetchSeqRef.current;
    setAllVendorsLoadingMore(true);
    void fetchAllVendors({
      page: nextPage,
      pageSize: getAllVendorsRequestPageSize(debouncedSearch),
      search: debouncedSearch,
      category: categoryFilter,
      ...(minorCategoryFilter ? { minors: [minorCategoryFilter] } : {}),
      state: stateFilter,
      city: cityFilter,
    }).then((result) => {
      if (seq !== fetchSeqRef.current) return;
      if (result.success) {
        setAllVendors((prev) => {
          const existingIds = new Set((prev || []).map((v) => v.id));
          const newCandidates = stampInvited(result.candidates).filter((v) => !existingIds.has(v.id));
          return [...(prev || []), ...newCandidates];
        });
        setAllVendorsPagination(result.pagination);
      } else {
        setAllVendorsError(resolveAllVendorsErrorMessage(result.error, S.allVendorsLoadFailed, S.dbQueryTimeout));
      }
      setAllVendorsLoadingMore(false);
    });
  };

  const categorySignals = useMemo(() => (rfq ? rfqCategorySignals(rfq) : []), [rfq]);
  const categoryMinors = useMemo(() => (rfq ? rfqMinorCategories(rfq) : []), [rfq]);

  const effectiveCategoryOptions = useMemo(() => {
    const set = new Set<string>();

    const baseOptions = categoryOptions.length > 0 ? categoryOptions : getMajorCategories();
    baseOptions.forEach((cat) => {
      if (cat && cat.trim()) set.add(cat.trim());
    });

    if (Array.isArray(categoryTaxonomy)) {
      categoryTaxonomy.forEach((c) => {
        if (c?.majorCategory?.trim()) set.add(c.majorCategory.trim());
      });
    }

    if (rfq?.category?.trim()) set.add(rfq.category.trim());
    if (Array.isArray(rfq?.extractedEntities)) {
      rfq.extractedEntities.forEach((ent) => {
        if (ent.majorCategory?.trim()) set.add(ent.majorCategory.trim());
        if (ent.category?.trim()) set.add(ent.category.trim());
      });
    }

    (allVendors || []).forEach((v) => {
      if (v?.majorCategory?.trim()) set.add(v.majorCategory.trim());
    });
    candidates.forEach((v) => {
      if (v?.majorCategory?.trim()) set.add(v.majorCategory.trim());
    });

    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [categoryOptions, categoryTaxonomy, rfq, allVendors, candidates]);

  const selectorCategoryGroups = useMemo(() => {
    const byMajor = new Map<string, Set<string>>();
    const addGroup = (major: string, minors: string[]) => {
      const cleanMajor = major.trim();
      if (!cleanMajor || isPlaceholderVendorCategory(cleanMajor)) return;
      let set = byMajor.get(cleanMajor);
      if (!set) {
        set = new Set<string>();
        byMajor.set(cleanMajor, set);
      }
      for (const minor of minors) {
        const cleanMinor = minor.trim();
        if (cleanMinor && !isPlaceholderVendorCategory(cleanMinor)) {
          set.add(cleanMinor);
        }
      }
    };

    const masterTaxonomy = typeof getCategoryTaxonomy === 'function' ? getCategoryTaxonomy() : [];
    for (const group of [...taxonomyGroups, ...(Array.isArray(categoryTaxonomy) ? categoryTaxonomy : []), ...masterTaxonomy]) {
      if (group?.majorCategory) {
        addGroup(group.majorCategory, Array.isArray(group.minorCategories) ? group.minorCategories : []);
      }
    }
    for (const major of effectiveCategoryOptions) {
      addGroup(major, typeof getMinorCategories === 'function' ? getMinorCategories(major) : []);
    }

    return Array.from(byMajor.entries()).map(([majorCategory, minors]) => ({
      majorCategory,
      minorCategories: Array.from(minors).sort((a, b) => a.localeCompare(b)),
    }));
  }, [taxonomyGroups, categoryTaxonomy, effectiveCategoryOptions]);

  const effectiveMinorCategoryOptions = useMemo(() => {
    const options = buildMinorCategoryOptions({
      selectedMajor: categoryFilter,
      taxonomyGroups,
      categoryTaxonomy: Array.isArray(categoryTaxonomy) ? categoryTaxonomy : [],
      effectiveCategoryOptions,
      rfq,
      vendors: [...candidates, ...(allVendors || [])],
    });
    const selectedMinorNorm = normalizeCategory(minorCategoryFilter);
    if (selectedMinorNorm && !options.some((m) => normalizeCategory(m) === selectedMinorNorm)) {
      return [...options, minorCategoryFilter.trim()].sort((a, b) => a.localeCompare(b));
    }
    return options;
  }, [categoryFilter, minorCategoryFilter, taxonomyGroups, categoryTaxonomy, effectiveCategoryOptions, rfq, candidates, allVendors]);

  const handleCategoryChange = (newMajor: string) => {
    setCategoryFilter(newMajor);
    if (newMajor.trim() && minorCategoryFilter.trim()) {
      const validMinors = buildMinorCategoryOptions({
        selectedMajor: newMajor,
        taxonomyGroups,
        categoryTaxonomy: Array.isArray(categoryTaxonomy) ? categoryTaxonomy : [],
        effectiveCategoryOptions,
        rfq,
        vendors: [...candidates, ...(allVendors || [])],
      });
      const selectedMinorNorm = normalizeCategory(minorCategoryFilter);
      if (!validMinors.some((m) => normalizeCategory(m) === selectedMinorNorm)) {
        setMinorCategoryFilter('');
      }
    }
  };

  // Dynamic available states from taxonomy + loaded vendors
  const availableStates = useMemo(() => {
    const set = new Set<string>();
    getIndianStates().forEach((s) => set.add(s));
    candidates.forEach((v) => {
      if (v.state?.trim()) set.add(v.state.trim());
    });
    (allVendors || []).forEach((v) => {
      if (v.state?.trim()) set.add(v.state.trim());
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [candidates, allVendors]);

  // Dynamic available cities based on selected state
  const availableCities = useMemo(() => {
    if (!stateFilter) return [];
    const set = new Set<string>();
    getCitiesForState(stateFilter).forEach((c) => set.add(c));
    const pool = [...candidates, ...(allVendors || [])];
    pool.forEach((v) => {
      const matchesState =
        (v.state && v.state.toLowerCase() === stateFilter.toLowerCase()) ||
        (v.location && v.location.toLowerCase().includes(stateFilter.toLowerCase()));
      if (matchesState && v.city?.trim()) {
        set.add(v.city.trim());
      }
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [stateFilter, candidates, allVendors]);

  const handleStateChange = (newState: string) => {
    setStateFilter(newState);
    setCityFilter('');
  };

  // Filter candidates in Category Matches tab by search, category, state, and city
  const filteredCategoryCandidates = useMemo(() => {
    return candidates.filter((c) => {
      // 1. Search by vendor name or email address (supports multi-token/comma-separated search)
      if (debouncedSearch.trim()) {
        const tokens = parseSearchTokens(debouncedSearch);
        if (tokens.length > 0) {
          const matchesAnyToken = tokens.some((token) => {
            const q = token.toLowerCase().trim();
            if (!q) return false;
            const matchName = String(c.name || '').toLowerCase().includes(q);
            const matchEmail = String(c.email || '').toLowerCase().includes(q);
            const matchContact = String(c.contactPerson || '').toLowerCase().includes(q);
            return matchName || matchEmail || matchContact;
          });
          if (!matchesAnyToken) return false;
        }
      }
      // 2. Category filter (Major Category)
      if (categoryFilter.trim()) {
        const cat = categoryFilter.trim().toLowerCase();
        const matchMajor = String(c.majorCategory || '').toLowerCase() === cat;
        const matchMinors = Array.isArray(c.minorCategories) && c.minorCategories.some((m) => String(m || '').toLowerCase() === cat);
        if (!matchMajor && !matchMinors) return false;
      }
      // 2b. Minor Category filter
      if (minorCategoryFilter.trim()) {
        const selectedMinorNorm = normalizeCategory(minorCategoryFilter);
        const matchMinors =
          Array.isArray(c.minorCategories) &&
          c.minorCategories.some((m) => {
            const normM = normalizeCategory(m);
            return Boolean(normM && (normM === selectedMinorNorm || minorNamesMatch(normM, selectedMinorNorm)));
          });
        const matchMajor = normalizeCategory(c.majorCategory) === selectedMinorNorm;
        if (!matchMinors && !matchMajor) return false;
      }
      // 3. State filter
      if (stateFilter.trim()) {
        const st = stateFilter.trim().toLowerCase();
        const matchState = String(c.state || '').toLowerCase() === st;
        const matchLoc = String(c.location || '').toLowerCase().includes(st);
        if (!matchState && !matchLoc) return false;
      }
      // 4. City filter
      if (cityFilter.trim()) {
        const ct = cityFilter.trim().toLowerCase();
        const aliasMatch = ct.match(/^([^(]+)\s*\(([^)]+)\)$/);
        const p1 = aliasMatch ? aliasMatch[1].trim() : ct;
        const p2 = aliasMatch ? aliasMatch[2].trim() : null;
        const vCity = String(c.city || '').toLowerCase().trim();
        const vLoc = String(c.location || '').toLowerCase();
        const matchCity = p2 ? (vCity === ct || vCity === p1 || vCity === p2) : (vCity === ct);
        const matchLoc = p2 ? (vLoc.includes(p1) || vLoc.includes(p2)) : vLoc.includes(ct);
        if (!matchCity && !matchLoc) return false;
      }
      return true;
    });
  }, [candidates, debouncedSearch, categoryFilter, minorCategoryFilter, stateFilter, cityFilter]);

  const visibleVendors = tab === 'category' ? filteredCategoryCandidates : allVendors || [];
  const hasMoreAllVendors = !!allVendorsPagination && allVendorsPagination.page < allVendorsPagination.totalPages;

  if (!isOpen || !rfq) return null;

  const invitable = visibleVendors.filter((c) => !c.alreadyInvited);
  const selectableIds = invitable.map((c) => c.id);
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selected.has(id));

  const toggle = (id: string) => {
    setSubmitFeedback(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        if (next.size >= MAX_INVITE_VENDORS) {
          showToast('Limit Reached', formatString(S.maxSelectionWarning, { max: MAX_INVITE_VENDORS }), 'warning');
          return prev;
        }
        next.add(id);
      }
      return next;
    });
  };

  const removeSelectedVendor = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  };

  const clearAllSelected = () => {
    setSelected(new Set());
  };

  const toggleAll = () => {
    if (allSelected) {
      setSelected((prev) => {
        const next = new Set(prev);
        selectableIds.forEach((id) => next.delete(id));
        return next;
      });
    } else {
      setSelected((prev) => {
        const next = new Set(prev);
        let reachedLimit = false;
        for (const id of selectableIds) {
          if (!next.has(id)) {
            if (next.size >= MAX_INVITE_VENDORS) {
              reachedLimit = true;
              break;
            }
            next.add(id);
          }
        }
        if (reachedLimit) {
          showToast('Limit Reached', formatString(S.maxSelectionWarning, { max: MAX_INVITE_VENDORS }), 'warning');
        }
        return next;
      });
    }
  };

  const handleSubmit = async () => {
    if (selected.size === 0) return;

    // Duplicate-invitation prevention: filter out already invited vendors by id or email
    const isAssigned = buildAssignedMatcher(rfq);
    const toInvite = Array.from(selected).filter((id) => {
      const candidate = knownVendorsRef.current.get(id);
      return !isAssigned(candidate || { id });
    });

    if (toInvite.length === 0) {
      setSubmitFeedback({ type: 'warning', message: S.alreadyInvitedMessage });
      showToast(S.alreadyInvitedTitle, S.alreadyInvitedMessage, 'warning');
      return;
    }

    if (toInvite.length > MAX_INVITE_VENDORS) {
      const limitMsg = formatString(S.maxSelectionWarning, { max: MAX_INVITE_VENDORS });
      setSubmitFeedback({ type: 'warning', message: limitMsg });
      showToast('Limit Reached', limitMsg, 'warning');
      return;
    }

    setSubmitFeedback(null);
    setSubmitting(true);
    try {
      const result = await inviteVendorsToRFQ(rfq.id, toInvite);

      if (result.success) {
        const excludedCount = typeof result.excludedCount === 'number' ? result.excludedCount : 0;
        const excludedReasons = Array.isArray(result.excludedVendors)
          ? Array.from(
              new Set(
                result.excludedVendors
                  .map((v) => String(v?.reason || '').trim())
                  .filter(Boolean)
              )
            )
          : [];
        const excludedReason = excludedReasons.length > 0 ? excludedReasons.join(' ') : undefined;
        const provisionedCount = typeof result.provisionedCount === 'number' ? result.provisionedCount : 0;
        const provisioningErrors = Array.isArray(result.provisioningErrors) ? result.provisioningErrors : [];

        if (result.invitedCount > 0) {
          const successMsg = provisionedCount > 0
            ? formatString(S.successWithAccountsMessage, {
                count: result.invitedCount,
                rfqNumber: rfq.rfqNumber,
                provisioned: provisionedCount,
              })
            : formatString(S.successMessage, { count: result.invitedCount, rfqNumber: rfq.rfqNumber });
          showToast(S.successTitle, successMsg, 'success');
        }
        if (provisioningErrors.length > 0) {
          showToast(
            S.onboardingDeliveryWarningTitle,
            formatString(S.onboardingDeliveryWarning, { count: provisioningErrors.length }),
            'warning'
          );
        }
        if (excludedCount > 0) {
          const isInactiveExclusion = Boolean(excludedReason && /inactive/i.test(excludedReason));
          showToast(
            isInactiveExclusion ? S.excludedInactiveTitle : S.excludedTitle,
            excludedReason || formatString(S.excludedMessage, { count: excludedCount }),
            'warning'
          );
        }
        if (result.invitedCount === 0 && excludedCount === 0) {
          setSubmitFeedback({ type: 'warning', message: S.noNewVendorsMessage });
          showToast(S.noNewVendorsTitle, S.noNewVendorsMessage, 'warning');
          onInvited?.(result.rfq, result.invitedCount);
          return;
        }
        onInvited?.(result.rfq, result.invitedCount);
        onClose();
      } else {
        const errMsg = result.error || S.inviteRequestFailedMessage;
        setSubmitFeedback({ type: 'error', message: errMsg });
        showToast(S.failTitle, errMsg, 'warning');
      }
    } catch {
      setSubmitFeedback({ type: 'error', message: S.inviteRequestFailedMessage });
      showToast(S.failTitle, S.inviteRequestFailedMessage, 'warning');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAddNewVendorDivision = (division: string) => {
    const trimmed = division.trim();
    if (!trimmed || isPlaceholderVendorCategory(trimmed)) return;
    if (!newVendorMajorCategories.some((d) => d.toLowerCase() === trimmed.toLowerCase())) {
      setNewVendorMajorCategories((prev) => [...prev, trimmed]);
    }
    setAddVendorError(null);
  };

  const handleRemoveNewVendorDivision = (division: string) => {
    setNewVendorMajorCategories((prev) => prev.filter((d) => d !== division));
  };

  const handleAddNewVendorCategory = (category: string) => {
    const trimmed = category.trim();
    if (!trimmed) {
      setNewVendorMinorInput('');
      return;
    }
    if (isPlaceholderVendorCategory(trimmed)) {
      setAddVendorError(UI_STRINGS.addVendorModal.invalidDivisionError);
      return;
    }
    if (!newVendorMinorCategories.some((c) => c.toLowerCase() === trimmed.toLowerCase())) {
      setNewVendorMinorCategories((prev) => [...prev, trimmed]);
    }
    setNewVendorMinorInput('');
    setAddVendorError(null);
  };

  const handleRemoveNewVendorCategory = (category: string) => {
    setNewVendorMinorCategories((prev) => prev.filter((c) => c !== category));
  };

  const handleNewVendorPhoneInput = (rawValue: string) => {
    const sanitized = sanitize10DigitMobile(rawValue);
    setNewVendorPhone(sanitized);
    if ((sanitized && !validateIndianMobileInput(sanitized).isValid) || (!sanitized && rawValue.trim())) {
      setNewVendorPhoneError(UI_STRINGS.vendorFormValidation.invalidPhoneError);
    } else {
      setNewVendorPhoneError(null);
    }
  };

  const handleCreateVendorSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddVendorError(null);
    setNewVendorPhoneError(null);

    const name = newVendorName.trim();
    const contactPerson = newVendorContactPerson.trim();
    const email = newVendorEmail.trim().toLowerCase();
    const phone = newVendorPhone.trim();
    const primaryDivision = newVendorMajorCategories[0] || '';

    if (!name || !contactPerson || !email || !phone || !primaryDivision) {
      setAddVendorError(UI_STRINGS.vendorFormValidation.requiredFieldsError);
      return;
    }

    const phoneValidation = validateIndianMobileInput(phone);
    if (!phoneValidation.isValid) {
      setNewVendorPhoneError(UI_STRINGS.vendorFormValidation.invalidPhoneError);
      setAddVendorError(UI_STRINGS.vendorFormValidation.invalidPhoneError);
      return;
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setAddVendorError(UI_STRINGS.vendorFormValidation.invalidEmailError);
      return;
    }

    const pendingMinor = newVendorMinorInput.trim();
    if (pendingMinor && isPlaceholderVendorCategory(pendingMinor) && newVendorMinorCategories.length === 0) {
      setAddVendorError(UI_STRINGS.addVendorModal.invalidDivisionError);
      return;
    }

    if (newVendorPincode.trim() && newVendorPincodeError) {
      setAddVendorError(newVendorPincodeError);
      return;
    }

    const submittedMinorCategories = normalizeVendorCategoryList(
      pendingMinor && !isPlaceholderVendorCategory(pendingMinor)
        ? [...newVendorMinorCategories, pendingMinor]
        : newVendorMinorCategories
    );

    setCreatingVendor(true);
    try {
      const token = authClient.getToken();
      const res = await fetch('/api/vendors', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          name,
          contactPerson,
          email,
          phone: phoneValidation.normalized,
          majorCategory: primaryDivision,
          ...(newVendorMajorCategories.length > 1 ? { majorCategories: newVendorMajorCategories } : {}),
          minorCategories: submittedMinorCategories,
          city: newVendorCity.trim() || undefined,
          state: newVendorState.trim() || undefined,
          pincode: newVendorPincode.trim() || undefined,
        }),
      });

      const data = await res.json().catch(() => ({}));

      if (res.status === 409) {
        const errorMsg = data.error || 'A vendor with this email or contact number is already registered in the system.';
        setAddVendorError(errorMsg);
        showToast('Duplicate Vendor', errorMsg, 'warning');
        return;
      }

      if (!res.ok || !data.success) {
        const errorMsg = data.error || 'Failed to create vendor account.';
        setAddVendorError(errorMsg);
        showToast('Vendor Creation Failed', errorMsg, 'warning');
        return;
      }

      const created = data.vendor || data.data;
      const candidateId: string = created?.id || (created?._id ? String(created._id) : '');
      if (!candidateId) {
        // The vendor exists on the server, but without its id it cannot be invited safely. Nothing is added here.
        setAddVendorError(UI_STRINGS.inviteVendors.createdVendorIdMissing);
        showToast('Vendor Creation Failed', UI_STRINGS.inviteVendors.createdVendorIdMissing, 'warning');
        return;
      }
      const newCandidate: RFQVendorCandidate = {
        id: candidateId,
        name: created?.name || name,
        email: created?.email || email,
        phone: created?.phone || phoneValidation.normalized,
        contactPerson: created?.contactPerson || contactPerson,
        majorCategory: created?.majorCategory || primaryDivision,
        minorCategories: created?.minorCategories || submittedMinorCategories,
        city: newVendorCity.trim() || undefined,
        state: newVendorState.trim() || undefined,
        pincode: newVendorPincode.trim() || undefined,
        // Taken from the saved record only. A value the record does not hold stays empty and renders as a dash.
        location: created?.location ?? '',
        rating: created?.rating,
        source: created?.source,
        alreadyInvited: false,
      };

      knownVendorsRef.current.set(candidateId, newCandidate);
      setCandidates((prev) => [newCandidate, ...prev]);
      if (allVendors) {
        setAllVendors((prev) => (prev ? [newCandidate, ...prev] : null));
      }

      setSelected((prev) => {
        const next = new Set(prev);
        if (next.size < MAX_INVITE_VENDORS) {
          next.add(candidateId);
        }
        return next;
      });

      if (data.onboardingStatus === 'failed') {
        showToast(
          UI_STRINGS.vendorOnboarding.credentialsFailedTitle,
          data.warning || formatString(UI_STRINGS.vendorOnboarding.credentialsFailedMessage, { name }),
          'warning'
        );
      } else {
        showToast(
          UI_STRINGS.vendorOnboarding.addedTitle,
          formatString(UI_STRINGS.vendorOnboarding.registeredAndSelectedMessage, { name }),
          'success'
        );
      }
      setShowAddVendorModal(false);
    } catch (err: any) {
      const msg = err?.message || 'Network error occurred while creating vendor.';
      setAddVendorError(msg);
      showToast('Error', msg, 'warning');
    } finally {
      setCreatingVendor(false);
    }
  };

  // Resolved list of selected vendors for the removable chips display
  const selectedVendorsList = Array.from(selected).map((id) => {
    const found = knownVendorsRef.current.get(id);
    return {
      id,
      name: resolveVendorChipLabel(found, id),
    };
  });

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pastedText = e.clipboardData.getData('text');
    if (!pastedText) return;

    // Detect if this is a multi-entry or delimited paste (newline, carriage return, tab, comma, semicolon, or space-separated emails)
    const isDelimited = /[\n\r,;\t]/.test(pastedText);
    const tokens = parseSearchTokens(pastedText);
    if (!isDelimited && tokens.length <= 1) return;
    if (tokens.length === 0) return;

    e.preventDefault();
    const fittedTokens = fitSearchTokensToMaxLength(tokens, VENDOR_DIRECTORY_QUERY_SCHEMA.search.maxLength);
    const activeTokens = fittedTokens.length > 0 ? fittedTokens : [tokens[0].slice(0, VENDOR_DIRECTORY_QUERY_SCHEMA.search.maxLength)];
    const nextSearch = activeTokens.join(', ');
    setSearch(nextSearch);
    setDebouncedSearch(nextSearch);

    // Build the deduplicated pool of all available vendors known in the modal
    const poolMap = new Map<string, RFQVendorCandidate>();
    candidates.forEach((c) => poolMap.set(c.id, c));
    (allVendors || []).forEach((v) => poolMap.set(v.id, v));
    knownVendorsRef.current.forEach((v, id) => poolMap.set(id, v));

    if (tab === 'all') {
      const targetKey = `${nextSearch}|${categoryFilter}|${minorCategoryFilter}|${stateFilter}|${cityFilter}`;
      const alreadyLoadedForKey = allVendors !== null && !allVendorsLoading && lastFetchedKeyRef.current === targetKey;
      if (alreadyLoadedForKey) {
        pendingPasteRef.current = null;
        applyPasteMatches(activeTokens, poolMap.values());
        return;
      }
      pendingPasteRef.current = { searchKey: nextSearch, tokens: activeTokens };
      setPasteSummary(formatString(S.pasteSearching, { count: activeTokens.length }));
      return;
    }

    const { notFoundCount } = applyPasteMatches(activeTokens, poolMap.values());
    pendingPasteRef.current = notFoundCount > 0 ? { searchKey: nextSearch, tokens: activeTokens } : null;
  };

  return (
    <div
      onClick={createBackdropClickHandler(onClose, undefined, submitting)}
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-slate-900/60 backdrop-blur-sm p-3 sm:p-5 md:p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="invite-vendors-modal-title"
      data-testid="invite-vendors-modal"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-4xl lg:max-w-5xl rounded-2xl bg-white dark:bg-gray-900 shadow-2xl border border-slate-200 dark:border-gray-800 my-auto flex flex-col max-h-[92vh] overflow-hidden animate-scale-up"
      >
        {/* Header */}
        <header className="flex items-center justify-between gap-3 px-6 py-4 border-b border-slate-200 dark:border-gray-800 shrink-0">
          <div>
            <h2 id="invite-vendors-modal-title" className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Users size={18} className="text-indigo-600 dark:text-indigo-400" /> {S.title}
            </h2>
            <p className="text-xs text-slate-500 dark:text-gray-400 mt-0.5">
              {formatString(S.subtitle, { rfqNumber: rfq.rfqNumber })}
            </p>
          </div>
          <button
            onClick={onClose}
            disabled={submitting}
            aria-label={S.closeAria}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-white disabled:opacity-40 transition-colors"
          >
            <X size={20} />
          </button>
        </header>

        {/* Navigation Tabs & Add Vendor Button */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-6 pt-3 pb-2 shrink-0">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              data-testid="invite-tab-category"
              onClick={() => setTab('category')}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all ${
                tab === 'category'
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-400 hover:text-slate-900 dark:hover:text-gray-200'
              }`}
            >
              {S.categoryMatchesTab}
            </button>
            <button
              type="button"
              data-testid="invite-tab-all"
              onClick={() => setTab('all')}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all ${
                tab === 'all'
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-400 hover:text-slate-900 dark:hover:text-gray-200'
              }`}
            >
              {S.allVendorsTab}
            </button>
          </div>

          <button
            type="button"
            data-testid="add-new-vendor-button"
            onClick={() => {
              const defaultDivision = resolveDefaultVendorDivision('', rfq?.category, effectiveCategoryOptions);
              const initialMinor = rfq?.extractedEntities?.[0]?.minorCategory?.trim() || '';
              setShowAddVendorModal(true);
              setAddVendorError(null);
              setNewVendorName('');
              setNewVendorContactPerson('');
              setNewVendorEmail('');
              setNewVendorPhone('');
              setNewVendorPhoneError(null);
              setNewVendorMajorCategories(defaultDivision ? [defaultDivision] : []);
              setNewVendorMinorCategories(
                initialMinor && !isPlaceholderVendorCategory(initialMinor) ? [initialMinor] : []
              );
              setNewVendorMinorInput('');
              setNewVendorCity('');
              setNewVendorState('');
              resetNewVendorPincode('', true);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-indigo-50 dark:bg-indigo-950/70 text-indigo-600 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-800 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 transition-colors"
          >
            <UserPlus size={14} />
            <span>Add New Vendor</span>
          </button>
        </div>

        {/* Responsive Multi-Criteria Filter Bar */}
        <div className="px-6 py-3 bg-slate-50/80 dark:bg-gray-950/40 border-y border-slate-200 dark:border-gray-800 shrink-0">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-2.5">
            {/* Search Bar: Name or Email */}
            <div className="relative sm:col-span-2 lg:col-span-3">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                data-testid="invite-vendors-search"
                value={search}
                onChange={(e) => {
                  pendingPasteRef.current = null;
                  setSearch(e.target.value);
                  if (!e.target.value) setPasteSummary(null);
                }}
                onPaste={handlePaste}
                placeholder={S.searchPlaceholder}
                className="w-full pl-8 pr-8 py-2 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500 shadow-sm transition-all"
              />
              {search && (
                <button
                  type="button"
                  data-testid="clear-search-btn"
                  onClick={() => {
                    pendingPasteRef.current = null;
                    setSearch('');
                    setDebouncedSearch('');
                    setPasteSummary(null);
                  }}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 p-0.5"
                  aria-label="Clear search"
                >
                  <X size={13} />
                </button>
              )}
              {pasteSummary && (
                <p data-testid="invite-paste-summary" className="mt-1 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                  {pasteSummary}
                </p>
              )}
            </div>

            {/* Major Category Filter */}
            <div className="sm:col-span-1 lg:col-span-3">
              <select
                data-testid="invite-vendors-category-filter"
                value={categoryFilter}
                onChange={(e) => handleCategoryChange(e.target.value)}
                aria-label={S.categoryLabel}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500 shadow-sm transition-all"
              >
                <option value="">{S.allCategories}</option>
                {effectiveCategoryOptions.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
              {categoryLoadError && (
                <p role="alert" className="mt-1 text-[10px] text-amber-700 dark:text-amber-300">
                  {categoryLoadError}
                </p>
              )}
            </div>

            {/* Minor Category Filter */}
            <div className="sm:col-span-1 lg:col-span-2">
              <select
                data-testid="invite-vendors-minor-category-filter"
                value={minorCategoryFilter}
                onChange={(e) => setMinorCategoryFilter(e.target.value)}
                aria-label={S.minorCategoryLabel}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500 shadow-sm transition-all"
              >
                <option value="">{S.allMinorCategories}</option>
                {effectiveMinorCategoryOptions.map((minor) => (
                  <option key={minor} value={minor}>
                    {minor}
                  </option>
                ))}
              </select>
            </div>

            {/* State Filter */}
            <div className="sm:col-span-1 lg:col-span-2">
              <select
                data-testid="invite-vendors-state-filter"
                value={stateFilter}
                onChange={(e) => handleStateChange(e.target.value)}
                aria-label={S.stateLabel}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500 shadow-sm transition-all"
              >
                <option value="">{S.stateFilterPlaceholder}</option>
                {availableStates.map((st) => (
                  <option key={st} value={st}>
                    {st}
                  </option>
                ))}
              </select>
            </div>

            {/* City Filter: Updates based on selected State */}
            <div className="sm:col-span-1 lg:col-span-2">
              <select
                data-testid="invite-vendors-city-filter"
                value={cityFilter}
                onChange={(e) => setCityFilter(e.target.value)}
                disabled={!stateFilter}
                aria-label={S.cityLabel}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500 shadow-sm transition-all disabled:opacity-50 disabled:bg-slate-100 dark:disabled:bg-gray-800"
              >
                <option value="">{stateFilter ? S.cityFilterPlaceholder : S.selectStateFirst}</option>
                {availableCities.map((ct) => (
                  <option key={ct} value={ct}>
                    {ct}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        {/* Selected Vendors Removable Bar & Counter */}
        {selected.size > 0 && (
          <div
            className="mx-6 mt-3 p-3 rounded-xl bg-indigo-50/80 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800/60 flex flex-col gap-2 shrink-0"
            data-testid="selected-vendors-bar"
          >
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold text-indigo-900 dark:text-indigo-300">
                  Selected Vendors:
                </span>
                <span
                  data-testid="selected-vendor-count"
                  className="px-2.5 py-0.5 rounded-full bg-indigo-600 text-white text-[11px] font-extrabold shadow-sm"
                >
                  {formatString(S.selectedRatio, { count: selected.size, max: MAX_INVITE_VENDORS })}
                </span>
                {selected.size >= MAX_INVITE_VENDORS && (
                  <span className="text-[10px] font-semibold text-amber-700 dark:text-amber-400 bg-amber-100 dark:bg-amber-950/60 px-2 py-0.5 rounded-md border border-amber-300 dark:border-amber-800">
                    {S.limitReachedNotice}
                  </span>
                )}
              </div>
              <button
                type="button"
                data-testid="clear-all-selected-btn"
                onClick={clearAllSelected}
                className="text-[11px] font-bold text-rose-600 dark:text-rose-400 hover:text-rose-700 dark:hover:text-rose-300 hover:underline inline-flex items-center gap-1"
              >
                <Trash2 size={12} />
                {S.clearSelection}
              </button>
            </div>

            <div className="flex flex-wrap gap-1.5 max-h-20 overflow-y-auto pr-1">
              {selectedVendorsList.map((v) => (
                <span
                  key={v.id}
                  className="inline-flex items-center gap-1 pl-2.5 pr-1.5 py-0.5 rounded-lg bg-white dark:bg-gray-900 border border-indigo-200 dark:border-indigo-800 text-[11px] text-slate-800 dark:text-gray-200 shadow-sm"
                >
                  <span className="truncate max-w-[140px] font-medium">✓ {v.name}</span>
                  <button
                    type="button"
                    data-testid={`remove-selected-${v.id}`}
                    onClick={() => removeSelectedVendor(v.id)}
                    className="text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 p-0.5 rounded transition-colors"
                    aria-label={formatString(S.removeVendorAria, { name: v.name })}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Vendors List Body */}
        <div className="flex-1 p-6 space-y-3 overflow-y-auto min-h-[220px]">
          {tab === 'category' && loading && (
            <p className="text-sm text-slate-500 dark:text-gray-450 py-10 text-center flex items-center justify-center gap-2">
              <Loader2 size={16} className="animate-spin text-indigo-600" /> {S.loading}
            </p>
          )}

          {tab === 'category' && !loading && error && (
            <div className="flex flex-col items-center gap-2 py-10 text-center">
              <AlertTriangle size={24} className="text-rose-500" />
              <p className="text-sm text-rose-600 dark:text-rose-400">{error}</p>
            </div>
          )}

          {tab === 'category' && !loading && !error && candidates.length === 0 && (
            <div className="py-10 text-center space-y-2">
              <p className="text-sm text-slate-500 dark:text-gray-450">
                {categorySignals.length === 0
                  ? 'This V0 RFQ was submitted without a category. Switch to the "All Vendors" tab above to search and manually assign suppliers.'
                  : S.noCandidates}
              </p>
              {categorySignals.length === 0 && (
                <button
                  type="button"
                  onClick={() => setTab('all')}
                  className="btn btn-secondary btn-sm text-xs font-bold text-indigo-600 dark:text-indigo-400"
                >
                  Go to All Vendors
                </button>
              )}
            </div>
          )}

          {tab === 'category' && !loading && !error && candidates.length > 0 && visibleVendors.length === 0 && (
            <p className="text-sm text-slate-500 dark:text-gray-450 py-10 text-center">{S.noMatchingVendors}</p>
          )}

          {tab === 'all' && allVendorsLoading && (
            <p className="text-sm text-slate-500 dark:text-gray-450 py-10 text-center flex items-center justify-center gap-2">
              <Loader2 size={16} className="animate-spin text-indigo-600" /> {S.loading}
            </p>
          )}

          {tab === 'all' && !allVendorsLoading && allVendorsError && (
            <div className="flex flex-col items-center gap-2 py-10 text-center">
              <AlertTriangle size={24} className="text-rose-500" />
              <p className="text-sm text-rose-600 dark:text-rose-400">{allVendorsError}</p>
            </div>
          )}

          {tab === 'all' && !allVendorsLoading && !allVendorsError && visibleVendors.length === 0 && (
            <p className="text-sm text-slate-500 dark:text-gray-450 py-10 text-center">{S.noVendorsFound}</p>
          )}

          {((tab === 'category' && !loading && !error) || (tab === 'all' && !allVendorsLoading && !allVendorsError)) &&
            visibleVendors.length > 0 && (
              <>
                <div className="flex items-center justify-between px-1">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-450">
                    {tab === 'all' && allVendorsPagination
                      ? formatString(S.candidateCountOfTotal, {
                          count: visibleVendors.length,
                          total: allVendorsPagination.total.toLocaleString(),
                        })
                      : formatString(S.candidateCount, { count: visibleVendors.length })}
                  </span>
                  {selectableIds.length > 0 && (
                    <button
                      type="button"
                      onClick={toggleAll}
                      className="text-[11px] font-bold text-indigo-600 dark:text-indigo-400 hover:underline"
                    >
                      {allSelected ? S.deselectAll : S.selectAll}
                    </button>
                  )}
                </div>

                <div className="space-y-2">
                  {visibleVendors.map((c) => {
                    const outsideCategory = tab === 'all' && !vendorCoversAnySignal(c, categorySignals, categoryMinors);
                    const missingEmail = !c.email;
                    return (
                      <label
                        key={c.id}
                        className={`flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 p-3 rounded-xl border text-xs cursor-pointer transition-all ${
                          c.alreadyInvited
                            ? 'bg-slate-50 dark:bg-gray-800/40 border-slate-200 dark:border-gray-700/50 opacity-60 cursor-default'
                            : selected.has(c.id)
                            ? 'bg-indigo-50/90 dark:bg-indigo-950/50 border-indigo-400 dark:border-indigo-600 shadow-sm'
                            : missingEmail
                            ? 'bg-rose-50/40 dark:bg-rose-950/20 border-rose-300 dark:border-rose-800 hover:border-rose-400'
                            : 'bg-white dark:bg-gray-900 border-slate-200 dark:border-gray-800 hover:border-indigo-300 dark:hover:border-indigo-700 shadow-sm'
                        }`}
                      >
                        <div className="flex items-center gap-3 flex-1 min-w-0">
                          <input
                            type="checkbox"
                            className="sr-only"
                            checked={c.alreadyInvited || selected.has(c.id)}
                            disabled={c.alreadyInvited}
                            onChange={() => toggle(c.id)}
                          />
                          <span
                            className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 transition-colors ${
                              c.alreadyInvited || selected.has(c.id)
                                ? 'bg-indigo-600 border-indigo-600 text-white'
                                : 'border-slate-300 dark:border-gray-600'
                            }`}
                          >
                            {(c.alreadyInvited || selected.has(c.id)) && <CheckCircle2 size={12} />}
                          </span>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-bold text-slate-900 dark:text-gray-100 truncate">{c.name}</span>
                              {c.email && (
                                <span className="text-[11px] text-slate-500 dark:text-gray-400 truncate">
                                  {c.email}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-2 text-[11px] text-slate-500 dark:text-gray-400 flex-wrap mt-0.5">
                              <span className="font-medium text-indigo-600 dark:text-indigo-400">{c.majorCategory}</span>
                              {Array.isArray(c.minorCategories) && c.minorCategories.length > 0 && (
                                <span
                                  data-testid={`vendor-minor-categories-${c.id}`}
                                  className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-300 text-[10px]"
                                >
                                  {c.minorCategories.join(', ')}
                                </span>
                              )}
                              {(c.city || c.state || c.location) && (
                                <span className="inline-flex items-center gap-0.5 text-slate-500 dark:text-gray-400">
                                  <MapPin size={10} className="shrink-0" />
                                  <span className="truncate max-w-[220px]">
                                    {[c.city, c.state].filter(Boolean).join(', ') || c.location}
                                  </span>
                                </span>
                              )}
                              {c.pincode && (
                                <span
                                  data-testid={`invite-candidate-pincode-${c.id}`}
                                  className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200/60 dark:border-indigo-800/60 font-semibold"
                                >
                                  {formatString(S.pincodeBadge, { pincode: c.pincode })}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                          {outsideCategory && !c.alreadyInvited && (
                            <span
                              data-testid="outside-category-badge"
                              className="text-[10px] font-bold text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/60 px-2 py-0.5 rounded-md border border-amber-200 dark:border-amber-800"
                            >
                              {S.outsideCategoryBadge}
                            </span>
                          )}
                          {c.alreadyInvited && (
                            <span className="text-[10px] font-bold text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/60 px-2 py-0.5 rounded-md border border-emerald-200 dark:border-emerald-800">
                              {S.alreadyInvitedBadge}
                            </span>
                          )}
                        </div>
                      </label>
                    );
                  })}
                </div>

                {tab === 'all' && hasMoreAllVendors && (
                  <button
                    type="button"
                    data-testid="load-more-vendors"
                    onClick={loadMoreAllVendors}
                    disabled={allVendorsLoadingMore}
                    className="w-full mt-2 py-2 rounded-xl border border-dashed border-slate-300 dark:border-gray-700 text-xs font-bold text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/30 disabled:opacity-50 inline-flex items-center justify-center gap-1.5 transition-colors"
                  >
                    {allVendorsLoadingMore ? (
                      <>
                        <Loader2 size={13} className="animate-spin" /> {S.loading}
                      </>
                    ) : (
                      formatString(S.loadMoreVendors, { pageSize: ALL_VENDORS_PAGE_SIZE })
                    )}
                  </button>
                )}
              </>
            )}
        </div>

        {/* Inline Invitation Action Feedback */}
        {submitFeedback && (
          <div
            role="alert"
            data-testid="invite-submit-feedback"
            className={`mx-6 mt-2 mb-1 px-3 py-2 rounded-lg border text-xs flex items-center gap-2 shrink-0 ${
              submitFeedback.type === 'error'
                ? 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300'
                : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300'
            }`}
          >
            <AlertTriangle size={14} className="shrink-0" />
            <span>{submitFeedback.message}</span>
          </div>
        )}

        {/* Footer with Clear Count and Action Buttons */}
        <div className="p-4 px-6 border-t border-slate-200 dark:border-gray-800 bg-slate-50/60 dark:bg-gray-950/30 flex items-center justify-between gap-3 shrink-0">
          <div className="text-xs text-slate-500 dark:text-gray-400 font-medium">
            {selected.size > 0 ? (
              <span className="text-indigo-600 dark:text-indigo-400 font-bold">
                {formatString(S.selectedVendorCount, { count: selected.size, max: MAX_INVITE_VENDORS })}
              </span>
            ) : (
              <span>Select up to {MAX_INVITE_VENDORS} vendors</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="btn btn-secondary text-xs px-4 py-2 font-bold"
            >
              {S.cancelAction}
            </button>
            <button
              type="button"
              data-testid="invite-selected-vendors-btn"
              onClick={() => void handleSubmit()}
              disabled={submitting || selected.size === 0}
              className="btn btn-primary text-xs px-4 py-2 font-bold inline-flex items-center gap-1.5 disabled:opacity-50 shadow-sm"
            >
              {submitting ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
              {formatString(S.inviteAction, { count: selected.size })}
            </button>
          </div>
        </div>
      </div>

      {/* Add New Vendor Modal (Sub-modal for V0 and V2) */}
      {showAddVendorModal && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="fixed inset-0 z-60 flex items-center justify-center p-4 bg-slate-900/70 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="add-new-vendor-title"
          data-testid="add-vendor-modal"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl bg-white dark:bg-gray-900 shadow-2xl border border-slate-200 dark:border-gray-800 animate-scale-up"
          >
            <header className="flex items-center justify-between px-5 py-3.5 border-b border-slate-200 dark:border-gray-800">
              <div className="flex items-center gap-2">
                <div className="p-1.5 rounded-lg bg-indigo-50 dark:bg-indigo-950 text-indigo-600 dark:text-indigo-400">
                  <UserPlus size={16} />
                </div>
                <div>
                  <h3 id="add-new-vendor-title" className="text-sm font-bold text-slate-900 dark:text-white">
                    Add New Vendor
                  </h3>
                  <p className="text-[10px] text-slate-500 dark:text-gray-400">
                    Register vendor on Procucev and dispatch credentials
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label={S.closeAria}
                onClick={() => setShowAddVendorModal(false)}
                disabled={creatingVendor}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-white"
              >
                <X size={16} />
              </button>
            </header>

            <form onSubmit={handleCreateVendorSubmit} className="p-5 space-y-3">
              {addVendorError && (
                <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-955/30 border border-amber-350 dark:border-amber-800/50 text-amber-850 dark:text-amber-300 text-xs flex items-start gap-2">
                  <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                  <span>{addVendorError}</span>
                </div>
              )}

              <div>
                <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                  Company / Vendor Name *
                </label>
                <input
                  type="text"
                  required
                  value={newVendorName}
                  onChange={(e) => setNewVendorName(e.target.value)}
                  onBlur={() => setNewVendorName((prev) => prev.trim())}
                  onPaste={(e) => {
                    const pasted = e.clipboardData?.getData('text');
                    if (typeof pasted === 'string') {
                      e.preventDefault();
                      setNewVendorName(
                        mergePastedInputText(
                          e.currentTarget.value,
                          e.currentTarget.selectionStart,
                          e.currentTarget.selectionEnd,
                          pasted
                        ).trim()
                      );
                    }
                  }}
                  placeholder={UI_STRINGS.inviteVendors.companyNamePlaceholder}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-950 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-indigo-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                    Contact Person *
                  </label>
                  <input
                    type="text"
                    required
                    value={newVendorContactPerson}
                    onChange={(e) => setNewVendorContactPerson(e.target.value)}
                    onBlur={() => setNewVendorContactPerson((prev) => prev.trim())}
                    onPaste={(e) => {
                      const pasted = e.clipboardData?.getData('text');
                      if (typeof pasted === 'string') {
                        e.preventDefault();
                        setNewVendorContactPerson(
                          mergePastedInputText(
                            e.currentTarget.value,
                            e.currentTarget.selectionStart,
                            e.currentTarget.selectionEnd,
                            pasted
                          ).trim()
                        );
                      }
                    }}
                    placeholder={UI_STRINGS.inviteVendors.contactPersonPlaceholder}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-950 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-indigo-500"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                    Contact Number *
                  </label>
                  <input
                    type="tel"
                    inputMode="numeric"
                    maxLength={10}
                    required
                    value={newVendorPhone}
                    onChange={(e) => handleNewVendorPhoneInput(e.target.value)}
                    onPaste={(e) => {
                      const pasted = e.clipboardData?.getData('text');
                      if (typeof pasted === 'string') {
                        e.preventDefault();
                        handleNewVendorPhoneInput(
                          mergePastedInputText(
                            e.currentTarget.value,
                            e.currentTarget.selectionStart,
                            e.currentTarget.selectionEnd,
                            pasted
                          )
                        );
                      }
                    }}
                    placeholder={UI_STRINGS.inviteVendors.contactNumberPlaceholder}
                    className={`w-full px-3 py-2 rounded-xl border bg-white dark:bg-gray-950 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                      newVendorPhoneError ? 'border-rose-400 dark:border-rose-700' : 'border-slate-200 dark:border-gray-800'
                    }`}
                  />
                  {newVendorPhoneError && (
                    <p className="mt-1 text-[10px] font-medium text-rose-500">{newVendorPhoneError}</p>
                  )}
                </div>
              </div>

              <div>
                <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                  Email Address (Credentials will be sent here) *
                </label>
                <input
                  type="email"
                  required
                  value={newVendorEmail}
                  onChange={(e) => setNewVendorEmail(e.target.value)}
                  onBlur={() => setNewVendorEmail((prev) => prev.trim())}
                  onPaste={(e) => {
                    const pasted = e.clipboardData?.getData('text');
                    if (typeof pasted === 'string') {
                      e.preventDefault();
                      setNewVendorEmail(
                        mergePastedInputText(
                          e.currentTarget.value,
                          e.currentTarget.selectionStart,
                          e.currentTarget.selectionEnd,
                          pasted
                        ).trim()
                      );
                    }
                  }}
                  placeholder={UI_STRINGS.inviteVendors.emailPlaceholder}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-950 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-indigo-500"
                />
              </div>

              <VendorDivisionCategorySelector
                idPrefix="cm-add-vendor"
                availableDivisions={effectiveCategoryOptions}
                selectedDivisions={newVendorMajorCategories}
                onAddDivision={handleAddNewVendorDivision}
                onRemoveDivision={handleRemoveNewVendorDivision}
                categoryGroups={selectorCategoryGroups}
                selectedCategories={newVendorMinorCategories}
                onAddCategory={handleAddNewVendorCategory}
                onRemoveCategory={handleRemoveNewVendorCategory}
                categoryInputValue={newVendorMinorInput}
                onCategoryInputChange={(val) => {
                  setNewVendorMinorInput(val);
                  setAddVendorError(null);
                }}
                divisionRequired={true}
                categoryRequired={false}
                requireDivisionBeforeCategorySearch={true}
                divisionSelectValueMode="primary"
                categoryPlaceholder={UI_STRINGS.inviteVendors.minorCategoryPlaceholder}
                uppercaseLabels={true}
                labelClassName="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1"
                selectClassName="w-full px-2 py-2 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-950 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-indigo-500"
                inputClassName="w-full pl-8 pr-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-950 text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:ring-1 focus:ring-indigo-500 disabled:opacity-60 disabled:cursor-not-allowed"
              />

              <div className="grid grid-cols-3 gap-2">
                <PincodeAutoFillField
                  inputId="cm-add-vendor-pincode"
                  placeholder={UI_STRINGS.inviteVendors.pincodePlaceholder}
                  uppercaseLabel={true}
                  labelClassName="text-[10px] font-bold uppercase tracking-wider text-slate-400 block"
                  inputClassName={`w-full px-2.5 py-1.5 rounded-xl border font-mono text-xs text-slate-900 dark:text-white bg-white dark:bg-gray-950 ${
                    newVendorPincodeError ? 'border-rose-400 dark:border-rose-700' : 'border-slate-200 dark:border-gray-800'
                  }`}
                  value={newVendorPincode}
                  onChange={handleNewVendorPincodeChange}
                  validating={newVendorPincodeValidating}
                  verified={isNewVendorPincodeVerified}
                  error={newVendorPincodeError}
                  notice={newVendorPincodeNotice}
                />
                <div>
                  <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">State</label>
                  <input
                    type="text"
                    value={newVendorState}
                    onChange={(e) => setNewVendorState(e.target.value)}
                    onBlur={() => setNewVendorState((prev) => prev.trim())}
                    placeholder={UI_STRINGS.inviteVendors.statePlaceholder}
                    className="w-full px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-950 text-xs text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">City</label>
                  <input
                    type="text"
                    value={newVendorCity}
                    onChange={(e) => setNewVendorCity(e.target.value)}
                    onBlur={() => setNewVendorCity((prev) => prev.trim())}
                    placeholder={UI_STRINGS.inviteVendors.cityPlaceholder}
                    className="w-full px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-950 text-xs text-slate-900 dark:text-white"
                  />
                </div>
              </div>

              <div className="pt-3 border-t border-slate-100 dark:border-gray-800 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowAddVendorModal(false)}
                  disabled={creatingVendor}
                  className="btn btn-secondary text-xs px-3 py-1.5 font-bold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creatingVendor}
                  className="btn btn-primary text-xs px-4 py-1.5 font-bold inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  {creatingVendor ? <Loader2 size={13} className="animate-spin" /> : <UserPlus size={13} />}
                  <span>{creatingVendor ? 'Creating...' : 'Create & Select Vendor'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
