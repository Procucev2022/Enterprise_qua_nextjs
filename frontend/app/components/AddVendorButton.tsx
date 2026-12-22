'use client';

import React, { useEffect, useState } from 'react';
import { AlertCircle, Check, Plus, Search, Tag, Users, X } from 'lucide-react';
import { useApp } from '@/lib/store';
import { authClient } from '@/lib/authClient';
import {
  createBackdropClickHandler,
  findMajorCategoryForMinor,
  getAvailableVendorDivisions,
  isBuyerUploadedVendor,
  isPlaceholderVendorCategory,
  isVendorInactive,
  normalizeVendorCategoryList,
  parseVendorPhoneInput,
  resolveVendorSubmittedCategories,
} from '@/lib/constants';
import {
  EMAIL_PATTERN,
  EXACT_10_DIGIT_MOBILE_PATTERN,
  sanitize10DigitMobile,
  validateGstin,
} from '@/lib/validationSchemas';
import { UI_STRINGS } from '@/lib/uiStrings';
import { usePincodeAutoFill } from '@/lib/usePincodeAutoFill';
import PincodeAutoFillField from '@/app/components/PincodeAutoFillField';
import VendorDivisionCategorySelector from '@/app/components/VendorDivisionCategorySelector';
import type { AddVendorButtonProps } from '@/lib/types';

/**
 * Shared "+ Add Vendor" trigger button and self-contained Add Vendor modal.
 * Reused across Buyer Vendor Directory (`/buyer/vendor-summary`) and Buyer RFQ Details (`/buyer/rfq-details`).
 */
export default function AddVendorButton({
  onVendorAdded,
  onSuccess,
  rfqId,
  assignedVendors,
  buttonClassName = 'btn btn-primary btn-sm flex items-center gap-1.5 shadow-sm',
  iconSize = 14,
  testId = 'open-add-vendor-modal',
  disabled = false,
  disabledTitle,
}: AddVendorButtonProps) {
  const app = useApp();
  const showToast = app?.showToast;
  const addBuyerVendor = app?.addBuyerVendor;
  const allStoredVendors = Array.isArray(app?.buyerVendors) ? app.buyerVendors : [];
  const buyerVendors = allStoredVendors.filter((v) => isBuyerUploadedVendor(v));
  const ensureVendors = app?.ensureVendors;
  const updateBuyerVendor = app?.updateBuyerVendor;
  const categoryTaxonomy = app?.categoryTaxonomy;
  const ensureCategoryTaxonomy = app?.ensureCategoryTaxonomy;

  const [addModalOpen, setAddModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<'existing' | 'new'>('new');
  const [existingVendorSearch, setExistingVendorSearch] = useState('');
  const [selectedExistingVendorIds, setSelectedExistingVendorIds] = useState<string[]>([]);
  const [isSubmittingExisting, setIsSubmittingExisting] = useState(false);
  const [assigningCategoryVendor, setAssigningCategoryVendor] = useState<any | null>(null);
  const [assignCatMajor, setAssignCatMajor] = useState('');
  const [assignCatMajors, setAssignCatMajors] = useState<string[]>([]);
  const [assignCatMinors, setAssignCatMinors] = useState<string[]>([]);
  const [assignCatInput, setAssignCatInput] = useState('');
  const [isSavingCategory, setIsSavingCategory] = useState(false);
  const [isSubmittingAdd, setIsSubmittingAdd] = useState(false);

  const [formName, setFormName] = useState('');
  const [formMajorCategory, setFormMajorCategory] = useState('');
  const [formMajorCategories, setFormMajorCategories] = useState<string[]>([]);
  const [formMinorCategories, setFormMinorCategories] = useState<string[]>([]);
  const [formMinorInput, setFormMinorInput] = useState('');
  const [formContactPerson, setFormContactPerson] = useState('');
  const [formEmail, setFormEmail] = useState('');
  const [formPhone, setFormPhone] = useState('');
  const [formValidationError, setFormValidationError] = useState<string | null>(null);
  const [phoneFieldError, setPhoneFieldError] = useState<string | null>(null);
  const [emailFieldError, setEmailFieldError] = useState<string | null>(null);
  const [formCity, setFormCity] = useState('');
  const [formState, setFormState] = useState('');
  const [formGst, setFormGst] = useState('');
  const [formGstError, setFormGstError] = useState<string | null>(null);
  const [formRating, setFormRating] = useState<number | null>(null);

  const {
    pincode: formPincode,
    handlePincodeChange: handleFormPincodeChange,
    resetPincode: resetFormPincode,
    pincodeError: formPincodeError,
    pincodeValidating: formPincodeValidating,
    pincodeNotice: formPincodeNotice,
    isPincodeVerified: isFormPincodeVerified,
  } = usePincodeAutoFill({
    initialFillLocationOnMatch: false,
    city: formCity,
    state: formState,
    onLocationResolved: ({ city, state }) => {
      if (city) setFormCity(city);
      if (state) setFormState(state);
    },
  });

  useEffect(() => {
    const raw = formGst.trim().toUpperCase();
    if (!raw) {
      setFormGstError(null);
      return;
    }
    const validation = validateGstin(raw);
    setFormGstError(validation.isValid ? null : validation.error || UI_STRINGS.addVendorModal.invalidGstinTitle);
  }, [formGst]);

  const availableMajorCategories = getAvailableVendorDivisions(categoryTaxonomy);

  const clearModalErrors = () => {
    setFormValidationError(null);
    setPhoneFieldError(null);
    setEmailFieldError(null);
    setFormGstError(null);
  };

  const reportModalError = (title: string, message: string) => {
    setFormValidationError(message);
    showToast?.(title, message, 'warning');
  };

  const handleOpenAddModal = () => {
    if (disabled) return;
    if (typeof ensureCategoryTaxonomy === 'function') {
      void ensureCategoryTaxonomy();
    }
    if (rfqId && buyerVendors.length === 0 && typeof ensureVendors === 'function') {
      void ensureVendors();
    }
    clearModalErrors();
    setExistingVendorSearch('');
    setSelectedExistingVendorIds([]);
    setAssigningCategoryVendor(null);
    setModalMode(rfqId && buyerVendors.length > 0 ? 'existing' : 'new');
    setFormName('');
    setFormMajorCategory('');
    setFormMajorCategories([]);
    setFormMinorCategories([]);
    setFormMinorInput('');
    setFormContactPerson('');
    setFormEmail('');
    setFormPhone('');
    setFormCity('');
    setFormState('');
    resetFormPincode('', true);
    setFormGst('');
    setFormRating(null);
    setAddModalOpen(true);
  };

  const closeAddModal = () => setAddModalOpen(false);
  const isModalBusy = isSubmittingAdd || isSubmittingExisting || isSavingCategory;

  const hasVendorCategory = (v: any): boolean => {
    const major = String(v?.majorCategory || '').trim();
    if (major && !isPlaceholderVendorCategory(major)) return true;
    if (normalizeVendorCategoryList(v?.minorCategories).length > 0) return true;
    if (Array.isArray(v?.vendorSelectedCategories) && normalizeVendorCategoryList(v.vendorSelectedCategories).length > 0) {
      return true;
    }
    if (Array.isArray(v?.clientMappedCategories) && normalizeVendorCategoryList(v.clientMappedCategories).length > 0) {
      return true;
    }
    return false;
  };

  const openAssignCategoryForVendor = (vendor: any) => {
    setFormValidationError(null);
    const existingMajor = String(vendor?.majorCategory || '').trim();
    const validMajor = existingMajor && !isPlaceholderVendorCategory(existingMajor) ? existingMajor : '';
    const existingMinors = normalizeVendorCategoryList(vendor?.minorCategories);
    setAssignCatMajor(validMajor);
    setAssignCatMajors(validMajor ? [validMajor] : []);
    setAssignCatMinors(existingMinors);
    setAssignCatInput('');
    setAssigningCategoryVendor(vendor);
  };

  const handleAddAssignCategoryTag = (tag: string) => {
    const trimmed = tag.trim();
    if (!trimmed) {
      setAssignCatInput('');
      return;
    }
    if (isPlaceholderVendorCategory(trimmed)) {
      reportModalError(UI_STRINGS.addVendorModal.categoryRequiredTitle, UI_STRINGS.addVendorModal.invalidDivisionError);
      return;
    }
    if (assignCatMinors.some((c) => c.toLowerCase() === trimmed.toLowerCase())) {
      setAssignCatInput('');
      return;
    }
    const inferredMajor = findMajorCategoryForMinor(trimmed, categoryTaxonomy);
    if (inferredMajor && !assignCatMajors.includes(inferredMajor)) {
      setAssignCatMajors((prev) => [...prev, inferredMajor]);
      if (!assignCatMajor) setAssignCatMajor(inferredMajor);
    }
    setAssignCatMinors((prev) => [...prev, trimmed]);
    setAssignCatInput('');
    setFormValidationError(null);
  };

  const handleSaveVendorCategory = async () => {
    if (!assigningCategoryVendor) return;
    const resolved = resolveVendorSubmittedCategories({
      minorInput: assignCatInput,
      minorCategories: assignCatMinors,
      majorCategory: assignCatMajor,
      majorCategories: assignCatMajors,
      categoryTaxonomy,
    });
    if (!resolved.ok) {
      reportModalError(resolved.title, resolved.message);
      return;
    }
    if (typeof updateBuyerVendor !== 'function') return;

    setIsSavingCategory(true);
    const targetId = assigningCategoryVendor.id;
    const ok = await updateBuyerVendor(targetId, {
      majorCategory: resolved.majorCategory,
      minorCategories: resolved.minorCategories,
    });
    setIsSavingCategory(false);
    if (ok) {
      setAssigningCategoryVendor(null);
      setSelectedExistingVendorIds((prev) => (prev.includes(targetId) ? prev : [...prev, targetId]));
    }
  };

  const assignedVendorIdSet = new Set(
    (Array.isArray(assignedVendors) ? assignedVendors : [])
      .map((v) => String(v?.id || v?.vendorId || '').trim())
      .filter(Boolean)
  );
  const assignedVendorEmailSet = new Set(
    (Array.isArray(assignedVendors) ? assignedVendors : [])
      .map((v) => String(v?.email || v?.vendorEmail || '').trim().toLowerCase())
      .filter(Boolean)
  );

  const isVendorAlreadyAssigned = (v: any) => {
    const vid = String(v?.id || '').trim();
    const vEmail = String(v?.email || '').trim().toLowerCase();
    return Boolean((vid && assignedVendorIdSet.has(vid)) || (vEmail && assignedVendorEmailSet.has(vEmail)));
  };

  const filteredExistingVendors = buyerVendors.filter((v) => {
    const q = existingVendorSearch.trim().toLowerCase();
    if (!q) return true;
    const haystack = [
      v.name,
      v.email,
      v.majorCategory,
      v.city,
      v.location,
      ...(Array.isArray(v.minorCategories) ? v.minorCategories : []),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });

  const toggleExistingVendorSelection = (vendorId: string) => {
    setFormValidationError(null);
    setSelectedExistingVendorIds((prev) =>
      prev.includes(vendorId) ? prev.filter((id) => id !== vendorId) : [...prev, vendorId]
    );
  };

  const handleAssignExistingVendors = async () => {
    if (!rfqId) return;
    if (selectedExistingVendorIds.length === 0) {
      reportModalError('No Vendors Selected', 'Please select at least one vendor from your directory to add to this RFQ.');
      return;
    }

    setIsSubmittingExisting(true);
    try {
      const token = authClient.getToken();
      const res = await fetch(`/api/rfqs/${encodeURIComponent(rfqId)}/assign-buyer-vendors`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ vendorIds: selectedExistingVendorIds }),
      });
      const body: {
        success?: boolean;
        error?: string;
        invitedCount?: number;
        excludedVendors?: Array<{ name?: string; reason?: string }>;
      } = await res.json().catch(() => ({}));
      if (!res.ok || !body.success) {
        reportModalError('Could Not Add Vendors', body.error || 'Failed to add selected vendors to this RFQ.');
        return;
      }
      if (body.invitedCount === 0 && Array.isArray(body.excludedVendors) && body.excludedVendors.length > 0) {
        reportModalError('Could Not Add Vendors', body.excludedVendors[0].reason || 'Selected vendors could not be invited.');
        return;
      }

      const addedCount = typeof body.invitedCount === 'number' ? body.invitedCount : selectedExistingVendorIds.length;
      showToast?.('Vendors Added', `${addedCount} vendor(s) added to this RFQ.`, 'success');
      const firstVendor =
        buyerVendors.find((v) => selectedExistingVendorIds.includes(v.id)) || buyerVendors[0];
      setAddModalOpen(false);
      if (firstVendor) {
        await onVendorAdded?.(firstVendor);
        await onSuccess?.(firstVendor);
      }
    } catch {
      reportModalError('Could Not Add Vendors', 'Network error while assigning vendors — please try again.');
    } finally {
      setIsSubmittingExisting(false);
    }
  };

  const handleVendorPhoneChange = (rawValue: string) => {
    const { sanitized, isInvalid } = parseVendorPhoneInput(rawValue);
    setFormPhone(sanitized);
    setFormValidationError(null);
    setPhoneFieldError(isInvalid ? UI_STRINGS.addVendorModal.invalidPhoneError : null);
  };

  const validateVendorPhoneOnSubmit = (): string | null => {
    const normalized = sanitize10DigitMobile(formPhone);
    if (!EXACT_10_DIGIT_MOBILE_PATTERN.test(normalized)) {
      setPhoneFieldError(UI_STRINGS.addVendorModal.invalidPhoneError);
      reportModalError(
        UI_STRINGS.addVendorModal.invalidPhoneTitle,
        UI_STRINGS.addVendorModal.invalidPhoneError
      );
      return null;
    }
    setPhoneFieldError(null);
    return normalized;
  };

  const handleVendorEmailChange = (rawValue: string) => {
    setFormEmail(rawValue);
    setFormValidationError(null);
    const trimmed = rawValue.trim();
    setEmailFieldError(trimmed && !EMAIL_PATTERN.test(trimmed) ? UI_STRINGS.addVendorModal.invalidEmailError : null);
  };

  const validateVendorEmailOnSubmit = (): string | null => {
    const normalized = formEmail.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(normalized)) {
      setEmailFieldError(UI_STRINGS.addVendorModal.invalidEmailError);
      reportModalError(
        UI_STRINGS.addVendorModal.invalidEmailTitle,
        UI_STRINGS.addVendorModal.invalidEmailError
      );
      return null;
    }
    setEmailFieldError(null);
    return normalized;
  };

  const handleAddMinorCategoryTag = (tag: string) => {
    const trimmed = tag.trim();
    if (!trimmed) {
      setFormMinorInput('');
      return;
    }
    if (isPlaceholderVendorCategory(trimmed)) {
      reportModalError(
        UI_STRINGS.addVendorModal.categoryRequiredTitle,
        UI_STRINGS.addVendorModal.invalidDivisionError
      );
      return;
    }
    if (!formMinorCategories.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())) {
      setFormMinorCategories([...formMinorCategories, trimmed]);
      if (!formMajorCategory || isPlaceholderVendorCategory(formMajorCategory)) {
        const inferredMajor = findMajorCategoryForMinor(trimmed, categoryTaxonomy);
        if (inferredMajor) {
          setFormMajorCategory(inferredMajor);
        }
      }
    }
    setFormMinorInput('');
  };

  const handleRemoveMinorCategoryTag = (tagToRemove: string) => {
    setFormMinorCategories(formMinorCategories.filter((t) => t !== tagToRemove));
  };

  const handleAddVendorSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    clearModalErrors();
    if (
      !formName.trim() ||
      !formEmail.trim() ||
      !formContactPerson.trim() ||
      !formPhone.trim() ||
      !formCity.trim() ||
      !formState.trim() ||
      !formPincode.trim() ||
      !formGst.trim() ||
      formRating === null
    ) {
      if (!formPhone.trim()) {
        setPhoneFieldError(UI_STRINGS.addVendorModal.invalidPhoneError);
      }
      if (!formEmail.trim()) {
        setEmailFieldError(UI_STRINGS.addVendorModal.invalidEmailError);
      }
      reportModalError(
        UI_STRINGS.addVendorModal.validationErrorTitle,
        UI_STRINGS.addVendorModal.requiredFieldsError
      );
      return;
    }

    const normalizedPhone = validateVendorPhoneOnSubmit();
    if (!normalizedPhone) return;

    const normalizedEmail = validateVendorEmailOnSubmit();
    if (!normalizedEmail) return;

    if (formRating < 1 || formRating > 5) {
      reportModalError(
        UI_STRINGS.addVendorModal.invalidRatingTitle,
        UI_STRINGS.addVendorModal.invalidRatingError
      );
      return;
    }

    if (formPincodeError) {
      reportModalError(UI_STRINGS.addVendorModal.invalidPincodeTitle, formPincodeError);
      return;
    }

    if (formGstError) {
      reportModalError(UI_STRINGS.addVendorModal.invalidGstinTitle, formGstError);
      return;
    }

    const resolvedCategories = resolveVendorSubmittedCategories({
      minorInput: formMinorInput,
      minorCategories: formMinorCategories,
      majorCategory: formMajorCategory,
      majorCategories: formMajorCategories,
      categoryTaxonomy,
    });
    if (!resolvedCategories.ok) {
      reportModalError(resolvedCategories.title, resolvedCategories.message);
      return;
    }

    if (typeof addBuyerVendor !== 'function') {
      return;
    }

    setIsSubmittingAdd(true);
    const created = await addBuyerVendor({
      name: formName.trim(),
      brandName: formName.trim(),
      majorCategory: resolvedCategories.majorCategory,
      minorCategories: resolvedCategories.minorCategories,
      contactPerson: formContactPerson.trim(),
      contactDesignation: '',
      email: formEmail.trim().toLowerCase(),
      phone: normalizedPhone,
      location: `${formCity.trim()}, ${formState.trim()}`,
      city: formCity.trim(),
      state: formState.trim(),
      country: 'India',
      pincode: formPincode.trim(),
      gst: formGst.trim().toUpperCase(),
      gstin: formGst.trim().toUpperCase(),
      pan: '',
      msme: '',
      annualTurnover: '',
      rating: formRating,
      score: Math.round(formRating * 20),
      source: 'buyer_manual',
      ...(rfqId ? { rfqId } : {}),
    });
    setIsSubmittingAdd(false);

    if (created) {
      setAddModalOpen(false);
      await onVendorAdded?.(created);
      await onSuccess?.(created);
    }
  };

  return (
    <>
      <button
        type="button"
        data-testid={testId}
        disabled={disabled}
        title={disabled ? (disabledTitle || 'Cannot add vendors to a closed RFQ') : undefined}
        onClick={handleOpenAddModal}
        className={`${buttonClassName} disabled:opacity-50 disabled:cursor-not-allowed`}
      >
        <Plus size={iconSize} /> {UI_STRINGS.addVendorModal.heading}
      </button>

      {addModalOpen && (
        <div
          className="modal-overlay !z-[1100]"
          data-testid="add-vendor-modal-backdrop"
          onClick={createBackdropClickHandler(closeAddModal, undefined, isModalBusy)}
        >
          <div className="modal-content max-w-lg p-6 bg-white dark:bg-gray-900 text-slate-900 dark:text-white rounded-2xl shadow-2xl border border-indigo-200 dark:border-indigo-800 animate-fade-in max-h-[92vh] flex flex-col">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-gray-800 shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="p-2.5 rounded-xl bg-indigo-50 dark:bg-indigo-950 text-indigo-600 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-800/60">
                  <Plus size={22} />
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-900 dark:text-white">
                    {UI_STRINGS.addVendorModal.heading}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-gray-400">
                    {UI_STRINGS.addVendorModal.description}
                  </p>
                </div>
              </div>
              <button
                type="button"
                data-testid="close-add-vendor-modal"
                onClick={closeAddModal}
                disabled={isModalBusy}
                className="text-slate-400 hover:text-slate-900 dark:hover:text-white p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-gray-800 disabled:opacity-40"
              >
                <X size={20} />
              </button>
            </div>

            {rfqId && (
              <div className="mt-3 flex gap-1.5 p-1 rounded-xl bg-slate-100 dark:bg-gray-800 shrink-0">
                <button
                  type="button"
                  data-testid="tab-select-existing-vendors"
                  onClick={() => {
                    setFormValidationError(null);
                    setModalMode('existing');
                  }}
                  className={`flex-1 py-1.5 px-2.5 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors ${
                    modalMode === 'existing'
                      ? 'bg-white dark:bg-gray-900 text-indigo-600 dark:text-indigo-400 shadow-xs'
                      : 'text-slate-600 dark:text-gray-300 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <Users size={13} />
                  <span>Select Existing Vendors ({buyerVendors.length})</span>
                </button>
                <button
                  type="button"
                  data-testid="tab-add-new-vendor"
                  onClick={() => {
                    setFormValidationError(null);
                    setModalMode('new');
                  }}
                  className={`flex-1 py-1.5 px-2.5 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors ${
                    modalMode === 'new'
                      ? 'bg-white dark:bg-gray-900 text-indigo-600 dark:text-indigo-400 shadow-xs'
                      : 'text-slate-600 dark:text-gray-300 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <Plus size={13} />
                  <span>Add New Vendor</span>
                </button>
              </div>
            )}

            {formValidationError ? (
              <div
                role="alert"
                data-testid="vendor-modal-error-banner"
                className="mt-3 shrink-0 flex items-start justify-between gap-2.5 rounded-xl border border-rose-300 dark:border-rose-700 bg-rose-50 dark:bg-rose-950/60 px-3.5 py-2.5 text-xs text-rose-800 dark:text-rose-200 shadow-sm"
              >
                <div className="flex items-start gap-2">
                  <AlertCircle size={15} className="shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
                  <p className="font-medium leading-relaxed">{formValidationError}</p>
                </div>
                <button
                  type="button"
                  aria-label={UI_STRINGS.addVendorModal.dismissErrorAria}
                  onClick={() => setFormValidationError(null)}
                  className="shrink-0 rounded-md p-0.5 text-rose-600 hover:bg-rose-100 dark:text-rose-300 dark:hover:bg-rose-900/60"
                >
                  <X size={14} />
                </button>
              </div>
            ) : null}

            {rfqId && modalMode === 'existing' ? (
              assigningCategoryVendor ? (
                <div className="my-3 flex flex-col gap-3 min-h-0 flex-1 text-xs" data-testid="assign-existing-vendor-category-panel">
                  <div className="p-2.5 rounded-xl bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800">
                    <div className="font-semibold text-slate-900 dark:text-white">
                      Assign Category for {assigningCategoryVendor.name}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-gray-400">
                      A category is required before this vendor can be invited to an RFQ.
                    </div>
                  </div>
                  <div className="overflow-y-auto max-h-64 pr-1">
                    <VendorDivisionCategorySelector
                      idPrefix="assign-existing-vendor"
                      availableDivisions={availableMajorCategories}
                      selectedDivisions={assignCatMajors}
                      onAddDivision={(selectedDivision) => {
                        if (!assignCatMajors.includes(selectedDivision)) {
                          setAssignCatMajors([...assignCatMajors, selectedDivision]);
                          if (assignCatMajors.length === 0) setAssignCatMajor(selectedDivision);
                        }
                        setFormValidationError(null);
                      }}
                      onRemoveDivision={(division) => {
                        const updated = assignCatMajors.filter((d) => d !== division);
                        setAssignCatMajors(updated);
                        if (updated.length === 0) {
                          setAssignCatMajor('');
                          setAssignCatMinors([]);
                        } else if (assignCatMajor === division) {
                          setAssignCatMajor(updated[0]);
                        }
                      }}
                      categoryGroups={categoryTaxonomy || []}
                      selectedCategories={assignCatMinors}
                      onAddCategory={handleAddAssignCategoryTag}
                      onRemoveCategory={(tag) => setAssignCatMinors((prev) => prev.filter((c) => c !== tag))}
                      categoryInputValue={assignCatInput}
                      onCategoryInputChange={(value) => {
                        setAssignCatInput(value);
                        setFormValidationError(null);
                      }}
                      categoryPlaceholder={UI_STRINGS.vendorCategorySelect.searchPlaceholder}
                    />
                  </div>
                  <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-gray-800">
                    <button
                      type="button"
                      data-testid="cancel-assign-category"
                      disabled={isSavingCategory}
                      onClick={() => {
                        setFormValidationError(null);
                        setAssigningCategoryVendor(null);
                      }}
                      className="btn btn-secondary btn-sm"
                    >
                      Back
                    </button>
                    <button
                      type="button"
                      data-testid="save-assign-category"
                      disabled={isSavingCategory}
                      onClick={handleSaveVendorCategory}
                      className="btn btn-primary btn-sm inline-flex items-center gap-1.5 disabled:opacity-50"
                    >
                      {isSavingCategory ? 'Saving...' : 'Save Category'}
                    </button>
                  </div>
                </div>
              ) : (
              <div className="my-3 flex flex-col gap-3 min-h-0 flex-1 text-xs">
                <div className="relative">
                  <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    data-testid="existing-vendor-search"
                    value={existingVendorSearch}
                    onChange={(e) => setExistingVendorSearch(e.target.value)}
                    placeholder="Search your vendors by name, email, category, or city..."
                    className="w-full pl-8 pr-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900"
                  />
                </div>

                {filteredExistingVendors.length === 0 ? (
                  <div className="p-4 text-center rounded-xl border border-dashed border-slate-200 dark:border-gray-700 text-slate-500 dark:text-gray-400">
                    {buyerVendors.length === 0
                      ? 'No existing vendors in your directory yet. Switch to "Add New Vendor" to add one.'
                      : 'No existing vendors match your search.'}
                  </div>
                ) : (
                  <div className="overflow-y-auto max-h-64 space-y-1.5 pr-1">
                    {filteredExistingVendors.map((v) => {
                      const alreadyAssigned = isVendorAlreadyAssigned(v);
                      const inactive = isVendorInactive(v);
                      const missingCategory = !hasVendorCategory(v);
                      const disabledRow = alreadyAssigned || inactive || missingCategory;
                      const isSelected = selectedExistingVendorIds.includes(v.id);
                      return (
                        <label
                          key={v.id}
                          data-testid={`existing-vendor-row-${v.id}`}
                          className={`flex items-start gap-2.5 p-2.5 rounded-xl border transition-colors ${
                            disabledRow
                              ? 'border-slate-200 dark:border-gray-800 bg-slate-50 dark:bg-gray-800/40 opacity-75 cursor-not-allowed'
                              : isSelected
                              ? 'border-indigo-400 dark:border-indigo-600 bg-indigo-50/70 dark:bg-indigo-950/40 cursor-pointer'
                              : 'border-slate-200 dark:border-gray-800 hover:border-indigo-300 dark:hover:border-indigo-700 cursor-pointer'
                          }`}
                        >
                          <input
                            type="checkbox"
                            disabled={disabledRow || isSubmittingExisting}
                            checked={alreadyAssigned || isSelected}
                            onChange={() => !disabledRow && toggleExistingVendorSelection(v.id)}
                            className="mt-0.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-slate-900 dark:text-white truncate">{v.name}</span>
                              {alreadyAssigned ? (
                                <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 shrink-0 inline-flex items-center gap-1">
                                  <Check size={10} /> Already Assigned
                                </span>
                              ) : inactive ? (
                                <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-rose-50 dark:bg-rose-950 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800 shrink-0">
                                  Inactive
                                </span>
                              ) : missingCategory ? (
                                <button
                                  type="button"
                                  data-testid={`add-category-existing-vendor-${v.id}`}
                                  onClick={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    openAssignCategoryForVendor(v);
                                  }}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800 hover:bg-amber-100 dark:hover:bg-amber-900/60 transition-colors shrink-0 cursor-pointer"
                                  title="Add category before assigning to RFQ"
                                >
                                  <Tag size={10} />
                                  <span>+ Add Category</span>
                                </button>
                              ) : v.majorCategory ? (
                                <span className="text-[10px] text-indigo-600 dark:text-indigo-400 font-medium truncate shrink-0">
                                  {v.majorCategory}
                                </span>
                              ) : null}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-gray-400 truncate">
                              {[v.email, v.city || v.location].filter(Boolean).join(' • ')}
                            </div>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}

                <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-gray-800">
                  <button
                    type="button"
                    onClick={closeAddModal}
                    disabled={isSubmittingExisting}
                    className="btn btn-secondary btn-sm"
                  >
                    {UI_STRINGS.addVendorModal.cancelLabel}
                  </button>
                  <button
                    type="button"
                    data-testid="submit-assign-existing-vendors"
                    disabled={isSubmittingExisting}
                    onClick={handleAssignExistingVendors}
                    className="btn btn-primary btn-sm inline-flex items-center gap-1.5 disabled:opacity-50"
                  >
                    {isSubmittingExisting
                      ? 'Assigning...'
                      : `Assign Selected (${selectedExistingVendorIds.length})`}
                  </button>
                </div>
              </div>
              )
            ) : (
            <form onSubmit={handleAddVendorSubmit} noValidate className="overflow-y-auto my-3 space-y-3 pr-1 text-xs">
              <div>
                <label htmlFor="add-vendor-name" className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                  {UI_STRINGS.addVendorModal.companyNameLabel} <span className="text-rose-500">*</span>
                </label>
                <input
                  id="add-vendor-name"
                  type="text"
                  required
                  placeholder={UI_STRINGS.addVendorModal.companyNamePlaceholder}
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="add-vendor-contact" className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                    {UI_STRINGS.addVendorModal.contactPersonLabel} <span className="text-rose-500">*</span>
                  </label>
                  <input
                    id="add-vendor-contact"
                    type="text"
                    required
                    placeholder={UI_STRINGS.addVendorModal.contactPersonPlaceholder}
                    value={formContactPerson}
                    onChange={(e) => setFormContactPerson(e.target.value)}
                    className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900"
                  />
                </div>
                <div>
                  <label htmlFor="add-vendor-phone" className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                    {UI_STRINGS.addVendorModal.phoneLabel} <span className="text-rose-500">*</span>
                  </label>
                  <input
                    id="add-vendor-phone"
                    type="tel"
                    inputMode="numeric"
                    required
                    placeholder={UI_STRINGS.addVendorModal.phonePlaceholder}
                    value={formPhone}
                    onChange={(e) => handleVendorPhoneChange(e.target.value)}
                    aria-invalid={Boolean(phoneFieldError)}
                    aria-describedby={phoneFieldError ? 'add-vendor-phone-error' : undefined}
                    className={`w-full text-xs p-2 rounded-lg border bg-white dark:bg-gray-900 ${
                      phoneFieldError
                        ? 'border-rose-400 dark:border-rose-600 focus:outline-none focus:ring-2 focus:ring-rose-500/30'
                        : 'border-slate-200 dark:border-gray-700'
                    }`}
                  />
                  {phoneFieldError && (
                    <p id="add-vendor-phone-error" className="mt-1 text-[11px] font-medium text-rose-600 dark:text-rose-400">
                      {phoneFieldError}
                    </p>
                  )}
                </div>
              </div>

              <div>
                <label htmlFor="add-vendor-email" className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                  {UI_STRINGS.addVendorModal.emailLabel} <span className="text-rose-500">*</span>
                </label>
                <input
                  id="add-vendor-email"
                  type="email"
                  required
                  placeholder={UI_STRINGS.addVendorModal.emailPlaceholder}
                  value={formEmail}
                  onChange={(e) => handleVendorEmailChange(e.target.value)}
                  aria-invalid={Boolean(emailFieldError)}
                  aria-describedby={emailFieldError ? 'add-vendor-email-error' : undefined}
                  className={`w-full text-xs p-2 rounded-lg border bg-white dark:bg-gray-900 ${
                    emailFieldError
                      ? 'border-rose-400 dark:border-rose-600 focus:outline-none focus:ring-2 focus:ring-rose-500/30'
                      : 'border-slate-200 dark:border-gray-700'
                  }`}
                />
                {emailFieldError && (
                  <p id="add-vendor-email-error" className="mt-1 text-[11px] font-medium text-rose-600 dark:text-rose-400">
                    {emailFieldError}
                  </p>
                )}
              </div>

              <VendorDivisionCategorySelector
                idPrefix="add-vendor"
                availableDivisions={availableMajorCategories}
                selectedDivisions={formMajorCategories}
                onAddDivision={(selectedDivision) => {
                  if (!formMajorCategories.includes(selectedDivision)) {
                    setFormMajorCategories([...formMajorCategories, selectedDivision]);
                    if (formMajorCategories.length === 0) {
                      setFormMajorCategory(selectedDivision);
                    }
                  }
                  setFormValidationError(null);
                }}
                onRemoveDivision={(division) => {
                  const updated = formMajorCategories.filter((d) => d !== division);
                  setFormMajorCategories(updated);
                  if (updated.length === 0) {
                    setFormMajorCategory('');
                    setFormMinorCategories([]);
                  } else if (formMajorCategory === division) {
                    setFormMajorCategory(updated[0]);
                  }
                }}
                categoryGroups={categoryTaxonomy || []}
                selectedCategories={formMinorCategories}
                onAddCategory={handleAddMinorCategoryTag}
                onRemoveCategory={handleRemoveMinorCategoryTag}
                categoryInputValue={formMinorInput}
                onCategoryInputChange={(value) => {
                  setFormMinorInput(value);
                  setFormValidationError(null);
                }}
                categoryPlaceholder={UI_STRINGS.vendorCategorySelect.searchPlaceholder}
              />

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label htmlFor="add-vendor-city" className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                    {UI_STRINGS.addVendorModal.cityLabel} <span className="text-rose-500">*</span>
                  </label>
                  <input
                    id="add-vendor-city"
                    type="text"
                    required
                    placeholder={UI_STRINGS.addVendorModal.cityPlaceholder}
                    value={formCity}
                    onChange={(e) => setFormCity(e.target.value)}
                    className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900"
                  />
                </div>
                <div>
                  <label htmlFor="add-vendor-state" className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                    {UI_STRINGS.addVendorModal.stateLabel} <span className="text-rose-500">*</span>
                  </label>
                  <input
                    id="add-vendor-state"
                    type="text"
                    required
                    placeholder={UI_STRINGS.addVendorModal.statePlaceholder}
                    value={formState}
                    onChange={(e) => setFormState(e.target.value)}
                    className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900"
                  />
                </div>
                <PincodeAutoFillField
                  inputId="add-vendor-pincode"
                  required={true}
                  value={formPincode}
                  onChange={handleFormPincodeChange}
                  validating={formPincodeValidating}
                  verified={isFormPincodeVerified}
                  error={formPincodeError}
                  notice={formPincodeNotice}
                />
              </div>

              <div>
                <label htmlFor="add-vendor-rating" className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                  {UI_STRINGS.addVendorModal.ratingLabel} <span className="text-rose-500">*</span>
                </label>
                <input
                  id="add-vendor-rating"
                  type="number"
                  required
                  min="1"
                  max="5"
                  step="0.1"
                  placeholder={UI_STRINGS.addVendorModal.ratingPlaceholder}
                  value={formRating ?? ''}
                  onChange={(e) => setFormRating(e.target.value === '' ? null : Number(e.target.value))}
                  className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 font-mono"
                />
              </div>

              <div>
                <label htmlFor="add-vendor-gstin" className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                  {UI_STRINGS.addVendorModal.gstinLabel} <span className="text-rose-500">*</span>
                </label>
                <input
                  id="add-vendor-gstin"
                  type="text"
                  required
                  placeholder={UI_STRINGS.addVendorModal.gstinPlaceholder}
                  maxLength={15}
                  value={formGst}
                  onChange={(e) => setFormGst(e.target.value.toUpperCase())}
                  className={`w-full text-xs p-2 rounded-lg border uppercase font-mono ${
                    formGstError ? 'border-rose-400 dark:border-rose-700' : 'border-slate-200 dark:border-gray-700'
                  } bg-white dark:bg-gray-900`}
                />
                {formGstError && formGst.trim().length > 0 && (
                  <p className="text-[10px] text-rose-500 mt-0.5 font-medium">{formGstError}</p>
                )}
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-gray-800">
                <button
                  type="button"
                  onClick={closeAddModal}
                  disabled={isSubmittingAdd}
                  className="btn btn-secondary btn-sm"
                >
                  {UI_STRINGS.addVendorModal.cancelLabel}
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingAdd}
                  data-testid="submit-add-vendor"
                  className="btn btn-primary btn-sm inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  {isSubmittingAdd
                    ? UI_STRINGS.addVendorModal.submittingLabel
                    : UI_STRINGS.addVendorModal.heading}
                </button>
              </div>
            </form>
            )}
          </div>
        </div>
      )}
    </>
  );
}
