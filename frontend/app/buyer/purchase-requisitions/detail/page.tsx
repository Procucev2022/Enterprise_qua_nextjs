'use client';

import React, { Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { prClient, type PurchaseRequisition } from '@/lib/prClient';

function PrDetailContent() {
  const searchParams = useSearchParams();
  const prId = searchParams.get('id') || '';
  const [pr, setPr] = useState<PurchaseRequisition | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [acting, setActing] = useState(false);

  const load = useCallback(async () => {
    if (!prId) {
      setError('Missing PR ID.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      setPr(await prClient.get(prId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load PR.');
    } finally {
      setLoading(false);
    }
  }, [prId]);

  useEffect(() => {
    load();
  }, [load]);

  const runAction = async (fn: () => Promise<PurchaseRequisition>) => {
    setActing(true);
    setError(null);
    try {
      const updated = await fn();
      setPr(updated);
      setComment('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed.');
    } finally {
      setActing(false);
    }
  };

  if (loading) return <div className="p-6 text-sm text-slate-500">Loading PR details...</div>;
  if (!pr) return <div className="p-6 text-sm text-rose-600">{error || 'PR not found.'}</div>;

  const isPendingApproval = pr.status === 'Pending Approval' || pr.status === 'Partially Approved';
  const canConvert = pr.status === 'Approved' || pr.status === 'Partially Converted';

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <Link
            href="/buyer/purchase-requisitions"
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-600 hover:underline mb-1"
          >
            <ArrowLeft size={14} /> Back to Purchase Requisitions
          </Link>
          <h1 className="text-2xl font-extrabold text-slate-900 dark:text-white">
            {pr.prNumber} · Details &amp; Tracking
          </h1>
          <p className="text-sm text-slate-500 dark:text-gray-400">
            {pr.requesterName} ({pr.department}) · {pr.plantLocation}
          </p>
        </div>
        <span className="px-3 py-1.5 rounded-full text-xs font-bold bg-blue-50 text-blue-700 border border-blue-200 w-fit">
          {pr.status}
        </span>
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-sm text-rose-700">{error}</div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <div className="lg:col-span-2 bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-xl p-5 space-y-4">
          <h2 className="text-sm font-bold text-slate-900 dark:text-white">Requisition Header &amp; Line Items</h2>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
            <div><span className="text-slate-500 block">Cost Centre</span><b>{pr.costCentre}</b></div>
            <div><span className="text-slate-500 block">Category</span><b>{pr.purchaseCategory}</b></div>
            <div><span className="text-slate-500 block">Required Date</span><b>{pr.requiredDeliveryDate}</b></div>
            <div><span className="text-slate-500 block">Estimated Total</span><b>₹{Number(pr.estimatedTotal || 0).toLocaleString('en-IN')}</b></div>
          </div>
          <div className="text-xs bg-slate-50 dark:bg-gray-800/50 p-3 rounded-lg">
            <span className="font-bold text-slate-600 dark:text-gray-300">Justification: </span>
            {pr.justification}
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-gray-800 text-left text-xs font-bold uppercase text-slate-500">
                  <th className="py-2 px-2">#</th>
                  <th className="py-2 px-2">Item / Spec</th>
                  <th className="py-2 px-2">Requested</th>
                  <th className="py-2 px-2">Converted</th>
                  <th className="py-2 px-2">Available</th>
                  <th className="py-2 px-2">Est. Value</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                {(pr.items || []).map((item) => (
                  <tr key={item.id}>
                    <td className="py-2.5 px-2 text-slate-500">{item.lineNumber}</td>
                    <td className="py-2.5 px-2">
                      <div className="font-semibold text-slate-900 dark:text-white">{item.itemDescription}</div>
                      <div className="text-xs text-slate-500">{item.specification}</div>
                    </td>
                    <td className="py-2.5 px-2">{item.quantity} {item.unit}</td>
                    <td className="py-2.5 px-2">{item.convertedQuantity} {item.unit}</td>
                    <td className="py-2.5 px-2 font-semibold">{item.availableQuantity} {item.unit}</td>
                    <td className="py-2.5 px-2">₹{Number(item.estimatedLineTotal || 0).toLocaleString('en-IN')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="space-y-4">
          <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-xl p-5 space-y-3">
            <h2 className="text-sm font-bold text-slate-900 dark:text-white">Approval History</h2>
            {(pr.approvals || []).length === 0 ? (
              <p className="text-xs text-slate-500">Not submitted for approval yet.</p>
            ) : (
              (pr.approvals || []).map((a) => (
                <div key={a.id} className="border-b border-slate-100 dark:border-gray-800 pb-2 last:border-0 text-xs">
                  <div className="flex justify-between items-center">
                    <span className="font-bold">L{a.levelNo} · {a.levelName}</span>
                    <span className="px-2 py-0.5 rounded-full font-bold bg-slate-100 text-slate-700">{a.status}</span>
                  </div>
                  {a.approverName && <div className="text-slate-500 mt-0.5">By {a.approverName}</div>}
                  {a.comments && <div className="text-slate-600 mt-0.5 italic">“{a.comments}”</div>}
                </div>
              ))
            )}
          </div>

          <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-xl p-5 space-y-3">
            <h2 className="text-sm font-bold text-slate-900 dark:text-white">Linked RFQs</h2>
            {(pr.conversions || []).length === 0 ? (
              <p className="text-xs text-slate-500">No RFQs generated from this PR yet.</p>
            ) : (
              (pr.conversions || []).map((c) => (
                <div key={c.id} className="text-xs flex justify-between py-1 border-b border-slate-100 last:border-0">
                  <span className="font-bold text-blue-600">{c.rfqNumber}</span>
                  <span>{c.convertedQuantity} converted</span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-xl p-5 space-y-3">
        {isPendingApproval && (
          <div>
            <label className="block text-xs font-bold text-slate-600 dark:text-gray-300 mb-1">
              Approval / Rejection Comments (mandatory for Reject or Return)
            </label>
            <textarea
              rows={2}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-950"
            />
          </div>
        )}
        <div className="flex flex-wrap justify-end gap-3">
          {(pr.status === 'Draft' || pr.status === 'Returned for Clarification') && (
            <button
              type="button"
              disabled={acting}
              onClick={() => runAction(() => prClient.submit(pr.id))}
              className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold"
            >
              Submit for Approval
            </button>
          )}
          {isPendingApproval && (
            <>
              <button
                type="button"
                disabled={acting}
                onClick={() => runAction(() => prClient.reject(pr.id, comment))}
                className="px-4 py-2 rounded-lg bg-rose-50 text-rose-700 border border-rose-200 text-sm font-semibold"
              >
                Reject
              </button>
              <button
                type="button"
                disabled={acting}
                onClick={() => runAction(() => prClient.returnForClarification(pr.id, comment))}
                className="px-4 py-2 rounded-lg border border-slate-200 text-sm font-semibold"
              >
                Return for Clarification
              </button>
              <button
                type="button"
                disabled={acting}
                onClick={() => runAction(() => prClient.approve(pr.id, comment))}
                className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold"
              >
                Approve Current Level
              </button>
            </>
          )}
          {canConvert && (
            <Link
              href={`/buyer/purchase-requisitions/convert?id=${encodeURIComponent(pr.id)}`}
              className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold"
            >
              Convert to RFQ →
            </Link>
          )}
        </div>
      </div>
    </div>
  );
}

export default function PrDetailPage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm text-slate-500">Loading PR...</div>}>
      <PrDetailContent />
    </Suspense>
  );
}
