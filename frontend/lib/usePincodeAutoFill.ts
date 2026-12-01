'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  isDummyPincode,
  PINCODE_PATTERN,
  resolveCityAndStateFromPostalResult,
  validatePincode,
  type PostOfficeDetail,
} from './validationSchemas';
import type { UsePincodeAutoFillOptions, UsePincodeAutoFillResult } from './types';
import { UI_STRINGS } from './uiStrings';

const DEFAULT_DEBOUNCE_MS = 350;
const SIX_DIGIT_PINCODE_PATTERN = /^\d{6}$/;

/**
 * Shared debounced Indian PIN code validation and City/State auto-fill hook.
 * Used by both Buyer Portal (Add/Edit Vendor) and Category Manager Portal (Add New Vendor).
 */
export function usePincodeAutoFill({
  initialPincode = '',
  initialFillLocationOnMatch = true,
  city = '',
  state = '',
  onLocationResolved,
  debounceMs = DEFAULT_DEBOUNCE_MS,
}: UsePincodeAutoFillOptions): UsePincodeAutoFillResult {
  const [pincode, setPincodeState] = useState(initialPincode);
  const [pincodeError, setPincodeError] = useState<string | null>(null);
  const [pincodeValidating, setPincodeValidating] = useState(false);
  const [pincodePostOffices, setPincodePostOffices] = useState<PostOfficeDetail[]>([]);
  const [pincodeNotice, setPincodeNotice] = useState<string | null>(null);
  const [lookupSeq, setLookupSeq] = useState(0);

  const latestPincodeRef = useRef(initialPincode.trim());
  const fillsLocationRef = useRef(initialFillLocationOnMatch);
  const locationRef = useRef({ city, state });
  const onLocationResolvedRef = useRef(onLocationResolved);

  locationRef.current = { city, state };
  onLocationResolvedRef.current = onLocationResolved;

  const setPincode = useCallback((next: string) => {
    setPincodeState(next);
  }, []);

  const handlePincodeChange = useCallback((rawInput: string) => {
    const sanitized = rawInput.replace(/\D/g, '').slice(0, 6);
    setPincodeState(sanitized);
  }, []);

  const resetPincode = useCallback((initialValue = '', fillLocationOnMatch = true) => {
    fillsLocationRef.current = fillLocationOnMatch;
    latestPincodeRef.current = initialValue.trim();
    setPincodeNotice(null);
    setPincodeError(null);
    setPincodeValidating(false);
    setPincodePostOffices([]);
    setPincodeState(initialValue);
    if (initialValue.trim()) {
      setLookupSeq((seq) => seq + 1);
    }
  }, []);

  useEffect(() => {
    const raw = pincode.trim();
    latestPincodeRef.current = raw;
    setPincodeNotice(null);

    if (!raw) {
      setPincodeError(null);
      setPincodeValidating(false);
      setPincodePostOffices([]);
      return;
    }

    if (isDummyPincode(raw)) {
      setPincodeError(UI_STRINGS.pincodeVerification.invalidDummyPincode);
      setPincodeValidating(false);
      setPincodePostOffices([]);
      return;
    }

    if (raw.length >= 3 && !PINCODE_PATTERN.test(raw)) {
      setPincodeError(UI_STRINGS.pincodeVerification.invalidPincodeFormat);
      setPincodeValidating(false);
      setPincodePostOffices([]);
      return;
    }

    if (!SIX_DIGIT_PINCODE_PATTERN.test(raw)) {
      setPincodeError(null);
      setPincodeValidating(false);
      setPincodePostOffices([]);
      return;
    }

    setPincodeValidating(true);
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const res = await validatePincode(raw);
        if (cancelled || latestPincodeRef.current !== raw) return;

        if (!res.isValid) {
          if (res.unverified) {
            setPincodeError(null);
            setPincodeNotice(UI_STRINGS.pincodeVerification.unverifiedFillManually);
          } else {
            setPincodeError(res.message || UI_STRINGS.pincodeVerification.invalidPincodeFallback);
          }
          setPincodePostOffices([]);
          return;
        }

        const offices = Array.isArray(res.postOffices) ? res.postOffices : [];
        setPincodeError(null);
        setPincodePostOffices(offices);

        const resolved = resolveCityAndStateFromPostalResult(raw, offices);
        const updates: { city?: string; state?: string } = {};

        if (fillsLocationRef.current) {
          if (resolved.city) updates.city = resolved.city;
          if (resolved.state) updates.state = resolved.state;
        } else {
          if (!locationRef.current.city.trim() && resolved.city) updates.city = resolved.city;
          if (!locationRef.current.state.trim() && resolved.state) updates.state = resolved.state;
        }

        if (updates.city || updates.state) {
          onLocationResolvedRef.current(updates);
        }
      } catch {
        if (cancelled || latestPincodeRef.current !== raw) return;
        setPincodeError(null);
        setPincodePostOffices([]);
      } finally {
        if (!cancelled && latestPincodeRef.current === raw) {
          setPincodeValidating(false);
        }
      }
    }, debounceMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [pincode, debounceMs, lookupSeq]);

  const isPincodeVerified = !pincodeValidating && pincodePostOffices.length > 0 && !pincodeError;

  return {
    pincode,
    setPincode,
    handlePincodeChange,
    resetPincode,
    pincodeError,
    pincodeValidating,
    pincodePostOffices,
    pincodeNotice,
    isPincodeVerified,
  };
}

