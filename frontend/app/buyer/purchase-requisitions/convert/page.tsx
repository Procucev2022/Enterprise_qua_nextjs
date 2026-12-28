'use client';

import React, { Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { prClient, type PurchaseRequisition } from '@/lib/prClient';

function ConvertPrContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const prId = searchParams.get('id') || '';
  const [pr, setPr] = useState<PurchaseRequisition | null>(null);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [title, setTitle] = useState('');
  const [deliveryDate, setDeliveryDate] = useState('');
  const [deliveryLocation, setDeliveryLocation] = useState('');
  const [sourcingMode, setSourcingMode] = useState('mode_2');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!prId) {
      setError('Missing PR ID.');
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const data = await prClient.get(prId);
      setPr(data);
      setTitle(`${data.purchaseCategory} — ${data.prNumber}`);
      setDeliveryDate(data.requiredDeliveryDate);
      setDeliveryLocation(data.plantLocation);
      const sel: Record<string, boolean> = {};
      const qty: Record<string, number> = {};
      for (const item of data.items || []) {
        sel[item.id] = item.availableQuantity > 0;
        qty[item.id] = item.availableQuantity;
      }
      setSelected(sel);
      setQuantities(qty);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load PR.');
    } finally {
      setLoading(false);
    }
  }, [prId]);

  useEffect(() => {
    load();
  }, [load]);

  const handleConvert = async () => {
    if (!pr) return;
    setSubmitting(true);
    setError(null);
    try {
      const items = (pr.items || [])
        .filter((it) => selected[it.id] && Number(quantities[it.id]) > 0)
        .map((it) => ({ prItemId: it.id, quantity: Number(quantities[it.id]) }));

      await prClient.convertToRfq(pr.id, {
        title,
        deliveryDate,
        deliveryLocation,
        sourcingMode,
        items,
        idempotencyKey: `pr-conv-${pr.id}-${Date.now()}`,
      });
      router.push('/buyer/rfq-summary');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Conversion failed.');
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) return <div className="p-6 text-sm text-slate-500">Loading approved PR...</div>;
  if (!pr) return <div className="p-6 text-sm text-rose-600">{error}</div>;

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      <div>
        <Link
          href={`/buyer/purchase-requisitions/detail?id=${encodeURIComponent(pr.id)}`}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-600 hover:underline mb-1"
        >
          <ArrowLeft size={14} /> Back to {pr.prNumber}
        </Link>
        <h1 className="text-2xl font-extrabold text-slate-900 dark:text-white">Convert Approved PR to RFQ</h1>
        <p className="text-sm text-slate-500 dark:text-gray-400">
          Select approved quantities from {pr.prNumber} and pass them into the QUA AI RFQ workflow.
        </p>
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-sm text-rose-700">{error}</div>
      )}

      <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-xl p-5 space-y-4">
        <h2 className="text-sm font-bold text-slate-900 dark:text-white">Select Quantities to Convert</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-200 dark:border-gray-800 text-left text-xs font-bold uppercase text-slate-500">
                <th className="py-2 px-2">Select</th>
                <th className="py-2 px-2">Description / Specification</th>
                <th className="py-2 px-2">Approved</th>
                <th className="py-2 px-2">Converted</th>
                <th className="py-2 px-2">Available</th>
                <th className="py-2 px-2 w-28">Convert Now</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
              {(pr.items || []).map((item) => (
                <tr key={item.id}>
                  <td className="py-2.5 px-2">
                    <input
                      type="checkbox"
                      disabled={item.availableQuantity <= 0}
                      checked={!!selected[item.id]}
                      onChange={(e) => setSelected((prev) => ({ ...prev, [item.id]: e.target.checked }))}
                    />
                  </td>
                  <td className="py-2.5 px-2">
                    <div className="font-semibold text-slate-900 dark:text-white">{item.itemDescription}</div>
                    <div className="text-xs text-slate-500">{item.specification}</div>
                  </td>
                  <td className="py-2.5 px-2">{item.quantity} {item.unit}</td>
                  <td className="py-2.5 px-2">{item.convertedQuantity} {item.unit}</td>
                  <td className="py-2.5 px-2 font-semibold">{item.availableQuantity} {item.unit}</td>
                  <td className="py-2.5 px-2">
                    <input
                      type="number"
                      min={0}
                      max={item.availableQuantity}
                      disabled={!selected[item.id]}
                      value={quantities[item.id]}
                      onChange={(e) => setQuantities((prev) => ({ ...prev, [item.id]: Number(e.target.value) }))}
                      className="w-24 px-2 py-1 border border-slate-200 dark:border-gray-700 rounded-md bg-white dark:bg-gray-950"
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <h2 className="text-sm font-bold text-slate-900 dark:text-white pt-2">RFQ Setup</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-bold text-slate-600 mb-1">RFQ Title *</label>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-950"
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-slate-600 mb-1">Target Delivery Date *</label>
            <input
              type="date"
              value={deliveryDate}
              onChange={(e) => setDeliveryDate(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-950"
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-slate-600 mb-1">Delivery Location</label>
            <input
              value={deliveryLocation}
              onChange={(e) => setDeliveryLocation(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-950"
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-slate-600 mb-1">Sourcing Mode</label>
            <select
              value={sourcingMode}
              onChange={(e) => setSourcingMode(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-950"
            >
              <option value="mode_1">Private Vendor Roster (Mode 1)</option>
              <option value="mode_2">Hybrid Sourcing (Mode 2)</option>
              <option value="mode_3">Full Network + Roster (Mode 3)</option>
            </select>
          </div>
        </div>

        <div className="flex justify-end gap-3 pt-3 border-t border-slate-200 dark:border-gray-800">
          <button
            type="button"
            disabled={submitting}
            onClick={handleConvert}
            className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold disabled:opacity-60"
          >
            {submitting ? 'Creating RFQ...' : 'Create RFQ from Approved PR →'}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function ConvertPrPage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm text-slate-500">Loading conversion...</div>}>
      <ConvertPrContent />
    </Suspense>
  );
}
