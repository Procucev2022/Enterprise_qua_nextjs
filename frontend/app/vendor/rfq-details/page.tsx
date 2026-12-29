'use client';

import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { AlertCircle, Loader2, RefreshCw } from 'lucide-react';
import { fetchRFQById } from '@/lib/rfqClient';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LoadingState } from '@/app/components/LoadingIndicators';
import { useApp } from '@/lib/store';
import RFQDetails from '@/app/buyer/rfq-details';
import { authClient } from '@/lib/authClient';
import { isRfqAwardedToVendor, isVendorQuoteMatch, resolveVendorBuyerVisibility } from '@/lib/vendorBuyerVisibility';
import type { RFQItem } from '@/lib/types';

const DETAILS = UI_STRINGS.rfqDetails;

/** Query parameter carrying the RFQ number to display. */
const RFQ_PARAM = 'rfq';

type LoadState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'loaded'; rfq: RFQItem }
  | { status: 'error'; message: string; canRetry: boolean };

function StatusPanel({
  icon,
  title,
  message,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  message: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="max-w-2xl mx-auto py-16 px-4 text-center space-y-3">
      <div className="flex justify-center text-slate-400 dark:text-gray-500">{icon}</div>
      <h1 className="text-lg font-bold text-slate-900 dark:text-white">{title}</h1>
      <p className="text-sm text-slate-500 dark:text-gray-400">{message}</p>
      {action}
    </div>
  );
}

function scopeVendorRfq(
  rfq: RFQItem,
  currentUserSession: { email?: string; name?: string; orgName?: string } | null | undefined,
  myVendorId: string | null
): RFQItem {
  const sessionEmail = (currentUserSession?.email || '').toLowerCase().trim();
  const myVendorName = (currentUserSession?.orgName || currentUserSession?.name || '').toLowerCase().trim();
  const scopedQuotes = (rfq.quotes || []).filter((quote) => {
    if (
      isVendorQuoteMatch(quote as any, {
        vendorId: myVendorId,
        email: sessionEmail,
        names: [myVendorName],
      })
    ) {
      return true;
    }
    return !myVendorId && !sessionEmail;
  });

  const rfqMode = String(rfq.sourcingMode || '').toLowerCase().trim();
  const isPublic =
    rfqMode === 'mode_0' ||
    rfqMode === 'v0' ||
    rfqMode === 'version_0' ||
    rfqMode === 'mode_3' ||
    rfqMode === 'v3' ||
    rfqMode === 'version_3' ||
    Boolean((rfq as any).isPublic);

  const isAwarded = isRfqAwardedToVendor({
    awardedVendorId: (rfq as any).awardedVendorId,
    awardedVendor: (rfq as any).awardedVendor,
    quotes: scopedQuotes as any,
    vendorId: myVendorId,
    email: sessionEmail,
    vendorName: myVendorName,
  });

  const { canViewBuyerDetails } = resolveVendorBuyerVisibility({
    buyerDetailsHidden: rfq.buyerDetailsHidden,
    quotes: scopedQuotes as any,
    sourcingMode: rfq.sourcingMode,
    isAwarded,
  });

  return {
    ...rfq,
    buyerAccountName: canViewBuyerDetails ? rfq.buyerAccountName : undefined,
    buyerCompany: canViewBuyerDetails ? (rfq as any).buyerCompany : undefined,
    buyerName: canViewBuyerDetails ? (rfq as any).buyerName : undefined,
    buyerEmail: canViewBuyerDetails ? (rfq as any).buyerEmail : undefined,
    sourceEmail: canViewBuyerDetails ? (rfq as any).sourceEmail : undefined,
    contactEmail: canViewBuyerDetails ? (rfq as any).contactEmail : undefined,
    corporateEmail: canViewBuyerDetails ? (rfq as any).corporateEmail : undefined,
    raisedByEmail: canViewBuyerDetails ? rfq.raisedByEmail : undefined,
    raisedByName: canViewBuyerDetails ? (rfq as any).raisedByName : undefined,
    requestedBy: canViewBuyerDetails ? (rfq as any).requestedBy : undefined,
    contactPerson: canViewBuyerDetails ? (rfq as any).contactPerson : undefined,
    userName: canViewBuyerDetails ? (rfq as any).userName : undefined,
    userEmail: canViewBuyerDetails ? (rfq as any).userEmail : undefined,
    buyerContact: canViewBuyerDetails ? (rfq as any).buyerContact : undefined,
    buyerPhone: canViewBuyerDetails ? (rfq as any).buyerPhone : undefined,
    buyerContactPerson: canViewBuyerDetails ? (rfq as any).buyerContactPerson : undefined,
    buyerDetailsHidden: !canViewBuyerDetails ? true : rfq.buyerDetailsHidden,
    sourcingMode: rfq.sourcingMode,
    isPublic: isPublic,
    quotes: scopedQuotes,
    viewerVendorId: myVendorId || undefined,
  } as any;
}

/**
 * Vendor read-only view of one RFQ, reached from the Bid Quotes ("View
 * Details") action.
 *
 * Renders the same detail component the buyer and category manager see, with
 * no edit/delete affordances — a vendor is never the owner of an RFQ. The RFQ
 * is fetched by number through `GET /api/rfqs/:id`, which for the vendor role
 * is scoped server-side by `canAccessRfq`/`vendorCoversRFQ` (only RFQs the
 * vendor was directly added for, or was invited to by a category manager) —
 * the same 404-for-out-of-scope behaviour as the buyer/CM routes, so this
 * page cannot be used to browse another vendor's RFQs.
 *
 * The RFQ record itself still carries every vendor's quote (the buyer/CM need
 * that), so before handing it to the shared RFQDetails component the quotes
 * list is narrowed to this vendor's own submission only — otherwise a vendor
 * would see every competitor's price, lead time and terms on the same RFQ.
 *
 * Addressable by RFQ number so the page survives a reload and can be linked to.
 */
function VendorRFQDetailsView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const rfqNumber = searchParams.get(RFQ_PARAM);
  const { currentUserSession, rfqs, buyerVendors } = useApp();

  const vendorCacheRef = React.useRef<Map<string, string | null>>(new Map());

  const cachedRfq = React.useMemo(() => {
    if (!rfqNumber || !Array.isArray(rfqs)) return null;
    return rfqs.find((r) => r.rfqNumber === rfqNumber || r.id === rfqNumber) || null;
  }, [rfqNumber, rfqs]);

  const [state, setState] = useState<LoadState>(() => {
    if (cachedRfq) {
      const email = currentUserSession?.email?.toLowerCase().trim();
      const cachedVendorId = (email && buyerVendors?.find((v) => v.email?.toLowerCase() === email)?.id) || null;
      return { status: 'loaded', rfq: scopeVendorRfq(cachedRfq, currentUserSession, cachedVendorId) };
    }
    return { status: 'idle' };
  });

  const lookupVendor = useCallback(
    async (email: string | undefined): Promise<{ ok: boolean; vendorId: string | null }> => {
      if (!email) return { ok: true, vendorId: null };
      const normalizedEmail = email.toLowerCase().trim();
      if (vendorCacheRef.current.has(normalizedEmail)) {
        return { ok: true, vendorId: vendorCacheRef.current.get(normalizedEmail) || null };
      }
      try {
        const token = authClient.getToken();
        const res = await fetch(`/api/vendors/${encodeURIComponent(email)}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (res.status !== 404) {
          const data = res.ok ? await res.json() : null;
          if (res.ok && data?.success && data.data) {
            const vId = data.data.id || null;
            vendorCacheRef.current.set(normalizedEmail, vId);
            return { ok: true, vendorId: vId };
          }
          return { ok: false, vendorId: null };
        }
        vendorCacheRef.current.set(normalizedEmail, null);
        return { ok: true, vendorId: null };
      } catch {
        return { ok: false, vendorId: null };
      }
    },
    []
  );

  const load = useCallback(
    async (identifier: string) => {
      setState((prev) => {
        if (prev.status === 'loaded' && (prev.rfq.rfqNumber === identifier || prev.rfq.id === identifier)) {
          return prev;
        }
        return { status: 'loading' };
      });

      const [result, vendorResult] = await Promise.all([
        fetchRFQById(identifier),
        lookupVendor(currentUserSession?.email),
      ]);

      if (!result.success) {
        setState({
          status: 'error',
          message: result.error,
          canRetry: result.reason !== 'NOT_FOUND',
        });
        return;
      }

      if (!vendorResult.ok) {
        setState({
          status: 'error',
          message: UI_STRINGS.vendorWorkspace.rfqProfileLoadFailed,
          canRetry: true,
        });
        return;
      }

      const scopedRfq = scopeVendorRfq(result.rfq, currentUserSession, vendorResult.vendorId);
      setState({ status: 'loaded', rfq: scopedRfq });
    },
    [currentUserSession, lookupVendor]
  );

  useEffect(() => {
    if (!rfqNumber) {
      setState({ status: 'idle' });
      return;
    }
    void load(rfqNumber);
  }, [rfqNumber, load]);

  useEffect(() => {
    if (!cachedRfq || !rfqNumber) return;
    const email = currentUserSession?.email?.toLowerCase().trim();
    const cachedVendorId = (email && buyerVendors?.find((v) => v.email?.toLowerCase() === email)?.id) || null;
    setState({ status: 'loaded', rfq: scopeVendorRfq(cachedRfq, currentUserSession, cachedVendorId) });
  }, [cachedRfq, rfqNumber, currentUserSession, buyerVendors]);

  const onBack = () => router.push('/vendor/quotation-form');

  if (!rfqNumber) {
    return (
      <StatusPanel
        icon={<AlertCircle size={28} />}
        title={DETAILS.missingReferenceTitle}
        message={DETAILS.missingReferenceMessage}
        action={
          <button onClick={onBack} className="btn btn-secondary btn-sm font-bold">
            {DETAILS.backAction}
          </button>
        }
      />
    );
  }

  if (state.status === 'loading' || state.status === 'idle') {
    return (
      <StatusPanel
        icon={<Loader2 size={28} className="animate-spin" />}
        title={DETAILS.loadingTitle}
        message={DETAILS.loadingMessage}
      />
    );
  }

  if (state.status === 'error') {
    return (
      <StatusPanel
        icon={<AlertCircle size={28} className="text-rose-500" />}
        title={state.canRetry ? DETAILS.loadFailedTitle : DETAILS.notFoundTitle}
        message={state.message}
        action={
          <div className="flex items-center justify-center gap-2">
            {state.canRetry && (
              <button
                onClick={() => void load(rfqNumber)}
                className="btn btn-primary btn-sm font-bold inline-flex items-center gap-1.5"
              >
                <RefreshCw size={13} /> {DETAILS.retryAction}
              </button>
            )}
            <button onClick={onBack} className="btn btn-secondary btn-sm font-bold">
              {DETAILS.backAction}
            </button>
          </div>
        }
      />
    );
  }

  return <RFQDetails rfq={state.rfq} onBack={onBack} isVendorView={true} />;
}

export default function VendorRFQDetailsPage() {
  // useSearchParams suspends during prerender, so the boundary is required for
  // `next build` to statically render this route.
  return (
    <Suspense fallback={<LoadingState message={DETAILS.loadingTitle} />}>
      <VendorRFQDetailsView />
    </Suspense>
  );
}
