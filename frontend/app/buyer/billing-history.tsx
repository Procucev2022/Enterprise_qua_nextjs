'use client';

import React, { useEffect, useState } from 'react';
import { useApp } from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LoadingState } from '@/app/components/LoadingIndicators';
import { Receipt, Download, AlertCircle } from 'lucide-react';

interface PaymentLinkRecord {
  id: string;
  planId: string;
  amount: number;
  status: string;
  activated: boolean;
  createdAt: string;
  updatedAt: string;
}

const PLAN_LABEL: Record<string, string> = {
  version_1: 'Version 1 Plan',
  version_2: 'Version 2 Plan',
  version_3: 'Version 3 Plan',
};

/**
 * Read-only billing history for the signed-in buyer — mirrors
 * vendor/billing-history.tsx exactly, scoped to the buyer's own account
 * (resolved server-side from the session email, same as
 * createBuyerPaymentLink already does) instead of a vendor record.
 */
export default function BuyerBillingHistory() {
  const { activeBuyerAccount, showToast, isLoadingActiveBuyerAccount } = useApp();
  const [links, setLinks] = useState<PaymentLinkRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  const buyerAccountId = activeBuyerAccount?.id;

  useEffect(() => {
    if (!buyerAccountId) {
      // Without the account the page shows its loading or not-found state instead of the list. The list
      // stays in its loading state, so it does not flash "No payments yet" when the account arrives.
      setLoading(true);
      return;
    }
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const token = authClient.getToken();
        const res = await fetch(`/api/buyer-accounts/${encodeURIComponent(buyerAccountId)}/payment-links`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || 'Could not load your billing history.');
        }
        if (!cancelled) setLinks(data.data || []);
      } catch (err: any) {
        if (!cancelled) setError(err?.message || 'Could not load your billing history.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buyerAccountId]);

  const handleDownload = async (link: PaymentLinkRecord) => {
    if (!buyerAccountId) return;
    setDownloadingId(link.id);
    try {
      const token = authClient.getToken();
      const res = await fetch(
        `/api/buyer-accounts/${encodeURIComponent(buyerAccountId)}/payment-links/${encodeURIComponent(link.id)}/invoice`,
        { headers: token ? { Authorization: `Bearer ${token}` } : {} }
      );
      if (!res.ok) throw new Error('Could not generate the receipt.');
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = `receipt-${link.id}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
    } catch (err: any) {
      showToast('Download Failed', err?.message || 'Could not generate the receipt.', 'warning');
    } finally {
      setDownloadingId(null);
    }
  };

  if (!buyerAccountId) {
    // The account comes from the store. Until its first load has finished it is not missing yet, so the
    // page shows the same loading state the payment list uses next.
    if (isLoadingActiveBuyerAccount) {
      return (
        <div className="max-w-4xl mx-auto p-2 sm:p-3 animate-fade-in pb-4">
          <LoadingState message={UI_STRINGS.loadingStates.messages.billingHistory} />
        </div>
      );
    }
    return (
      <div className="max-w-3xl mx-auto p-8 text-center rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80">
        <AlertCircle size={28} className="mx-auto text-amber-500 mb-2" />
        <p className="text-sm text-slate-600 dark:text-gray-300">Could not find your buyer account.</p>
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto p-2 sm:p-3 space-y-2.5 animate-fade-in pb-4">

      {loading && <LoadingState message={UI_STRINGS.loadingStates.messages.billingHistory} />}

      {!loading && error && (
        <div className="p-3 rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-xs text-rose-700 dark:text-rose-300">
          {error}
        </div>
      )}

      {!loading && !error && links.length === 0 && (
        <div className="p-6 text-center rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80">
          <p className="text-xs text-slate-500 dark:text-gray-400">No payments yet. Upgrade your plan from Sourcing Subscriptions to see receipts here.</p>
        </div>
      )}

      {!loading && !error && links.length > 0 && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 overflow-hidden">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 dark:bg-gray-800/60 text-slate-500 dark:text-gray-400">
              <tr>
                <th className="text-left font-semibold px-3 py-2">Plan</th>
                <th className="text-left font-semibold px-3 py-2">Amount</th>
                <th className="text-left font-semibold px-3 py-2">Status</th>
                <th className="text-left font-semibold px-3 py-2">Date</th>
                <th className="text-right font-semibold px-3 py-2">Receipt</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
              {links.map((link) => (
                <tr key={link.id}>
                  <td className="px-3 py-2 font-medium text-slate-900 dark:text-white">
                    {PLAN_LABEL[link.planId] || link.planId}
                  </td>
                  <td className="px-3 py-2 text-slate-700 dark:text-gray-300">₹{Number(link.amount || 0).toFixed(2)}</td>
                  <td className="px-4 py-2.5">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                        link.activated
                          ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400'
                          : 'bg-slate-100 text-slate-600 dark:bg-gray-800 dark:text-gray-400'
                      }`}
                    >
                      {link.activated ? 'Paid & Activated' : link.status || 'Pending'}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-slate-500 dark:text-gray-400">
                    {link.updatedAt ? new Date(link.updatedAt).toLocaleDateString('en-IN') : '—'}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <button
                      onClick={() => void handleDownload(link)}
                      disabled={downloadingId === link.id}
                      className="btn btn-ghost btn-sm inline-flex items-center gap-1 disabled:opacity-50"
                    >
                      <Download size={13} /> {downloadingId === link.id ? 'Preparing…' : 'Download'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
