'use client';

import React, { useEffect, useState } from 'react';
import { AlertCircle, Plus, X } from 'lucide-react';
import { useApp } from '@/lib/store';
import {
  createBackdropClickHandler,
  findMajorCategoryForMinor,
  getAvailableVendorDivisions,
  isPlaceholderVendorCategory,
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
  buttonClassName = 'btn btn-primary btn-sm flex items-center gap-1.5 shadow-sm',
  iconSize = 14,
  testId = 'open-add-vendor-modal',
}: AddVendorButtonProps) {
  const app = useApp();
  const showToast = app?.showToast;
  const addBuyerVendor = app?.addBuyerVendor;
  const categoryTaxonomy = app?.categoryTaxonomy;
  const ensureCategoryTaxonomy = app?.ensureCategoryTaxonomy;

  const [addModalOpen, setAddModalOpen] = useState(false);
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
    if (typeof ensureCategoryTaxonomy === 'function') {
      void ensureCategoryTaxonomy();
    }
    clearModalErrors();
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
        onClick={handleOpenAddModal}
        className={buttonClassName}
      >
        <Plus size={iconSize} /> {UI_STRINGS.addVendorModal.heading}
      </button>

      {addModalOpen && (
        <div
          className="modal-overlay !z-[1100]"
          data-testid="add-vendor-modal-backdrop"
          onClick={createBackdropClickHandler(closeAddModal, undefined, isSubmittingAdd)}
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
                disabled={isSubmittingAdd}
                className="text-slate-400 hover:text-slate-900 dark:hover:text-white p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-gray-800 disabled:opacity-40"
              >
                <X size={20} />
              </button>
            </div>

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
          </div>
        </div>
      )}
    </>
  );
}
