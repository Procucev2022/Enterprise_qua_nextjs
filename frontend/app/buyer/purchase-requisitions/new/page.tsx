'use client';

import React, { useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Plus, Trash2, ArrowLeft, ArrowRight, Check } from 'lucide-react';
import { prClient, type PrItemInput } from '@/lib/prClient';

type WizardStep = 1 | 2 | 3;

function previewApprovalRoute(total: number): string {
  if (total <= 50000) return 'Department Manager';
  if (total <= 500000) return 'Department Manager → HOD → Finance';
  if (total <= 2500000) return 'HOD → Finance → Procurement Head';
  return 'HOD → Finance → Procurement Head → Management';
}

export default function CreatePrPage() {
  const router = useRouter();
  const [step, setStep] = useState<WizardStep>(1);
  const [department, setDepartment] = useState('Production');
  const [plantLocation, setPlantLocation] = useState('Bengaluru Plant');
  const [costCentre, setCostCentre] = useState('');
  const [purchaseCategory, setPurchaseCategory] = useState('Engineering Spares - Mechanical');
  const [requiredDeliveryDate, setRequiredDeliveryDate] = useState('');
  const [justification, setJustification] = useState('');
  const [items, setItems] = useState<PrItemInput[]>([
    { itemCode: '', itemDescription: '', specification: '', quantity: 1, unit: 'Nos', estimatedUnitPrice: 0 },
  ]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const estimatedTotal = useMemo(
    () => items.reduce((sum, it) => sum + (Number(it.quantity) || 0) * (Number(it.estimatedUnitPrice) || 0), 0),
    [items]
  );

  const validateHeader = (): string | null => {
    if (!department.trim() || !plantLocation.trim() || !costCentre.trim() || !purchaseCategory.trim() || !requiredDeliveryDate.trim() || !justification.trim()) {
      return 'Please complete all required Header Details (Department, Plant/Location, Cost Centre, Purchase Category, Required Delivery Date, and Business Justification).';
    }
    return null;
  };

  const validateItems = (): string | null => {
    if (items.length === 0) return 'Add at least one line item.';
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      if (!it.itemDescription.trim()) return `Line ${i + 1}: Item description is required.`;
      if (!Number.isFinite(Number(it.quantity)) || Number(it.quantity) <= 0) return `Line ${i + 1}: Quantity must be greater than zero.`;
      if (!it.unit.trim()) return `Line ${i + 1}: UOM is required.`;
    }
    return null;
  };

  const goToStep = (target: WizardStep) => {
    setError(null);
    if (target > 1) {
      const headerErr = validateHeader();
      if (headerErr) {
        setError(headerErr);
        setStep(1);
        return;
      }
    }
    if (target > 2) {
      const itemsErr = validateItems();
      if (itemsErr) {
        setError(itemsErr);
        setStep(2);
        return;
      }
    }
    setStep(target);
  };

  const addItem = () => {
    setItems((prev) => [
      ...prev,
      { itemCode: '', itemDescription: '', specification: '', quantity: 1, unit: 'Nos', estimatedUnitPrice: 0 },
    ]);
  };

  const updateItem = (idx: number, patch: Partial<PrItemInput>) => {
    setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)));
  };

  const removeItem = (idx: number) => {
    if (items.length <= 1) return;
    setItems((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSave = async (submitForApproval: boolean) => {
    const headerErr = validateHeader();
    if (headerErr) {
      setError(headerErr);
      setStep(1);
      return;
    }
    const itemsErr = validateItems();
    if (itemsErr) {
      setError(itemsErr);
      setStep(2);
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const created = await prClient.create({
        department,
        plantLocation,
        costCentre,
        purchaseCategory,
        requiredDeliveryDate,
        justification,
        items,
        submit: submitForApproval,
      });
      router.push(`/buyer/purchase-requisitions/detail?id=${encodeURIComponent(created.id)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save Purchase Requisition.');
    } finally {
      setSubmitting(false);
    }
  };

  const steps: { id: WizardStep; label: string }[] = [
    { id: 1, label: '1. Header Details' },
    { id: 2, label: '2. Item Details' },
    { id: 3, label: '3. Review & Submit' },
  ];

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div>
          <Link
            href="/buyer/purchase-requisitions"
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-600 hover:underline mb-1"
          >
            <ArrowLeft size={14} /> Back to Purchase Requisitions
          </Link>
          <h1 className="text-2xl font-extrabold text-slate-900 dark:text-white">Create Purchase Requisition</h1>
          <p className="text-sm text-slate-500 dark:text-gray-400">
            Capture business need, line-item details, and submit for approval.
          </p>
        </div>
        <span className="px-3 py-1 rounded-full text-xs font-bold bg-blue-50 text-blue-700 border border-blue-200">
          Draft · Step {step} of 3
        </span>
      </div>

      <div className="grid grid-cols-3 gap-1 rounded-lg overflow-hidden text-xs font-semibold">
        {steps.map((s) => {
          const isActive = step === s.id;
          const isDone = step > s.id;
          return (
            <button
              key={s.id}
              type="button"
              onClick={() => goToStep(s.id)}
              className={`p-2.5 text-left flex items-center gap-2 transition-colors ${
                isActive
                  ? 'bg-blue-50 text-blue-700 border-b-2 border-blue-600'
                  : isDone
                  ? 'bg-emerald-50 text-emerald-700 border-b-2 border-emerald-500'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200/70'
              }`}
            >
              {isDone && <Check size={14} />}
              <span>{s.label}</span>
            </button>
          );
        })}
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-sm text-rose-700">{error}</div>
      )}

      {step === 1 && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          <div className="lg:col-span-2 bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-xl p-5 space-y-4">
            <h2 className="text-sm font-bold text-slate-900 dark:text-white">A. Requisition Information</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-bold text-slate-600 dark:text-gray-300 mb-1">PR Number</label>
                <input
                  disabled
                  value="Auto-generated on save"
                  className="w-full px-3 py-2 text-sm border border-slate-200 dark:border-gray-700 rounded-lg bg-slate-50 dark:bg-gray-800 text-slate-500"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-600 dark:text-gray-300 mb-1">Department *</label>
                <input
                  value={department}
                  onChange={(e) => setDepartment(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-950"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-600 dark:text-gray-300 mb-1">Plant / Location *</label>
                <input
                  value={plantLocation}
                  onChange={(e) => setPlantLocation(e.target.value)}
                  placeholder="e.g. Bengaluru Plant"
                  className="w-full px-3 py-2 text-sm border border-slate-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-950"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-600 dark:text-gray-300 mb-1">Cost Centre *</label>
                <input
                  value={costCentre}
                  onChange={(e) => setCostCentre(e.target.value)}
                  placeholder="e.g. PROD-BLR-014"
                  className="w-full px-3 py-2 text-sm border border-slate-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-950"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-600 dark:text-gray-300 mb-1">Purchase Category *</label>
                <input
                  value={purchaseCategory}
                  onChange={(e) => setPurchaseCategory(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-950"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-600 dark:text-gray-300 mb-1">Required Delivery Date *</label>
                <input
                  type="date"
                  value={requiredDeliveryDate}
                  onChange={(e) => setRequiredDeliveryDate(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-950"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-xs font-bold text-slate-600 dark:text-gray-300 mb-1">Business Justification *</label>
                <textarea
                  rows={3}
                  value={justification}
                  onChange={(e) => setJustification(e.target.value)}
                  placeholder="Explain business purpose, urgency, and consumption context."
                  className="w-full px-3 py-2 text-sm border border-slate-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-950"
                />
              </div>
            </div>

            <div className="flex justify-end pt-3 border-t border-slate-200 dark:border-gray-800">
              <button
                type="button"
                onClick={() => goToStep(2)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold"
              >
                Next: Item Details <ArrowRight size={15} />
              </button>
            </div>
          </div>

          <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-xl p-5 space-y-3 h-fit">
            <h2 className="text-sm font-bold text-slate-900 dark:text-white">Requisition Summary</h2>
            <div className="flex justify-between text-sm py-2 border-b border-slate-100 dark:border-gray-800">
              <span className="text-slate-500">Line items</span>
              <b>{items.length}</b>
            </div>
            <div className="flex justify-between text-sm py-2 border-b border-slate-100 dark:border-gray-800">
              <span className="text-slate-500">Estimated total</span>
              <b>₹{estimatedTotal.toLocaleString('en-IN')}</b>
            </div>
            <div className="text-xs py-2 space-y-1">
              <div className="text-slate-500">Approval route (preview)</div>
              <div className="font-bold text-blue-700 dark:text-blue-400">{previewApprovalRoute(estimatedTotal)}</div>
            </div>
          </div>
        </div>
      )}

      {step === 2 && (
        <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-sm font-bold text-slate-900 dark:text-white">B. Item Details</h2>
              <p className="text-xs text-slate-500">
                Estimated total: <b className="text-slate-900 dark:text-white">₹{estimatedTotal.toLocaleString('en-IN')}</b> · Route:{' '}
                <span className="text-blue-600 font-semibold">{previewApprovalRoute(estimatedTotal)}</span>
              </p>
            </div>
            <button
              type="button"
              onClick={addItem}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-50 text-blue-700 hover:bg-blue-100 text-xs font-bold"
            >
              <Plus size={14} /> Add Item
            </button>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-gray-800 text-left text-xs font-bold uppercase text-slate-500">
                  <th className="py-2 px-2">Item Description *</th>
                  <th className="py-2 px-2">Specification</th>
                  <th className="py-2 px-2 w-24">Qty *</th>
                  <th className="py-2 px-2 w-24">UOM *</th>
                  <th className="py-2 px-2 w-32">Est. Unit Price</th>
                  <th className="py-2 px-2 w-32">Est. Value</th>
                  <th className="py-2 px-2 w-10"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                {items.map((item, idx) => {
                  const lineTotal = (Number(item.quantity) || 0) * (Number(item.estimatedUnitPrice) || 0);
                  return (
                    <tr key={idx}>
                      <td className="py-2 px-2">
                        <input
                          value={item.itemDescription}
                          onChange={(e) => updateItem(idx, { itemDescription: e.target.value })}
                          placeholder="e.g. Corrugated Box – Type A"
                          className="w-full px-2.5 py-1.5 border border-slate-200 dark:border-gray-700 rounded-md bg-white dark:bg-gray-950"
                        />
                      </td>
                      <td className="py-2 px-2">
                        <input
                          value={item.specification}
                          onChange={(e) => updateItem(idx, { specification: e.target.value })}
                          placeholder="e.g. 5-ply, 400x300x250 mm"
                          className="w-full px-2.5 py-1.5 border border-slate-200 dark:border-gray-700 rounded-md bg-white dark:bg-gray-950"
                        />
                      </td>
                      <td className="py-2 px-2">
                        <input
                          type="number"
                          min={1}
                          value={item.quantity}
                          onChange={(e) => updateItem(idx, { quantity: Number(e.target.value) })}
                          className="w-full px-2.5 py-1.5 border border-slate-200 dark:border-gray-700 rounded-md bg-white dark:bg-gray-950"
                        />
                      </td>
                      <td className="py-2 px-2">
                        <input
                          value={item.unit}
                          onChange={(e) => updateItem(idx, { unit: e.target.value })}
                          placeholder="Nos"
                          className="w-full px-2.5 py-1.5 border border-slate-200 dark:border-gray-700 rounded-md bg-white dark:bg-gray-950"
                        />
                      </td>
                      <td className="py-2 px-2">
                        <input
                          type="number"
                          min={0}
                          value={item.estimatedUnitPrice}
                          onChange={(e) => updateItem(idx, { estimatedUnitPrice: Number(e.target.value) })}
                          className="w-full px-2.5 py-1.5 border border-slate-200 dark:border-gray-700 rounded-md bg-white dark:bg-gray-950"
                        />
                      </td>
                      <td className="py-2 px-2 font-semibold text-slate-900 dark:text-white">
                        ₹{lineTotal.toLocaleString('en-IN')}
                      </td>
                      <td className="py-2 px-2 text-right">
                        <button
                          type="button"
                          disabled={items.length <= 1}
                          onClick={() => removeItem(idx)}
                          className="p-1.5 text-slate-400 hover:text-rose-600 disabled:opacity-30"
                          title="Remove line item"
                        >
                          <Trash2 size={15} />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="flex justify-between pt-3 border-t border-slate-200 dark:border-gray-800">
            <button
              type="button"
              onClick={() => goToStep(1)}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-slate-200 dark:border-gray-700 text-sm font-semibold text-slate-700 dark:text-gray-200 hover:bg-slate-50"
            >
              <ArrowLeft size={15} /> Back: Header Details
            </button>
            <button
              type="button"
              onClick={() => goToStep(3)}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold"
            >
              Next: Review &amp; Submit <ArrowRight size={15} />
            </button>
          </div>
        </div>
      )}

      {step === 3 && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
            <div className="lg:col-span-2 bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-xl p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold text-slate-900 dark:text-white">C. Review Requisition</h2>
                <button
                  type="button"
                  onClick={() => goToStep(1)}
                  className="text-xs font-semibold text-blue-600 hover:underline"
                >
                  Edit Header
                </button>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 text-sm">
                <div>
                  <div className="text-xs text-slate-500">Department</div>
                  <div className="font-semibold text-slate-900 dark:text-white">{department}</div>
                </div>
                <div>
                  <div className="text-xs text-slate-500">Plant / Location</div>
                  <div className="font-semibold text-slate-900 dark:text-white">{plantLocation}</div>
                </div>
                <div>
                  <div className="text-xs text-slate-500">Cost Centre</div>
                  <div className="font-semibold text-slate-900 dark:text-white">{costCentre}</div>
                </div>
                <div>
                  <div className="text-xs text-slate-500">Purchase Category</div>
                  <div className="font-semibold text-slate-900 dark:text-white">{purchaseCategory}</div>
                </div>
                <div>
                  <div className="text-xs text-slate-500">Required Delivery Date</div>
                  <div className="font-semibold text-slate-900 dark:text-white">{requiredDeliveryDate}</div>
                </div>
                <div className="col-span-2 sm:col-span-3">
                  <div className="text-xs text-slate-500">Business Justification</div>
                  <div className="font-medium text-slate-800 dark:text-gray-200">{justification}</div>
                </div>
              </div>
            </div>

            <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-xl p-5 space-y-3 h-fit">
              <h2 className="text-sm font-bold text-slate-900 dark:text-white">Approval Summary</h2>
              <div className="flex justify-between text-sm py-2 border-b border-slate-100 dark:border-gray-800">
                <span className="text-slate-500">Line items</span>
                <b>{items.length}</b>
              </div>
              <div className="flex justify-between text-sm py-2 border-b border-slate-100 dark:border-gray-800">
                <span className="text-slate-500">Estimated total</span>
                <b>₹{estimatedTotal.toLocaleString('en-IN')}</b>
              </div>
              <div className="text-xs py-2 space-y-1">
                <div className="text-slate-500">Approval route</div>
                <div className="font-bold text-blue-700 dark:text-blue-400">{previewApprovalRoute(estimatedTotal)}</div>
              </div>
            </div>
          </div>

          <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-slate-900 dark:text-white">Line Items ({items.length})</h2>
              <button
                type="button"
                onClick={() => goToStep(2)}
                className="text-xs font-semibold text-blue-600 hover:underline"
              >
                Edit Items
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-gray-800 text-left text-xs font-bold uppercase text-slate-500">
                    <th className="py-2 px-2">Item Description</th>
                    <th className="py-2 px-2">Specification</th>
                    <th className="py-2 px-2">Qty</th>
                    <th className="py-2 px-2">UOM</th>
                    <th className="py-2 px-2">Est. Unit Price</th>
                    <th className="py-2 px-2">Est. Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                  {items.map((item, idx) => (
                    <tr key={idx}>
                      <td className="py-2 px-2 font-medium text-slate-900 dark:text-white">{item.itemDescription}</td>
                      <td className="py-2 px-2 text-slate-500">{item.specification || '—'}</td>
                      <td className="py-2 px-2">{item.quantity}</td>
                      <td className="py-2 px-2">{item.unit}</td>
                      <td className="py-2 px-2">₹{Number(item.estimatedUnitPrice || 0).toLocaleString('en-IN')}</td>
                      <td className="py-2 px-2 font-semibold text-slate-900 dark:text-white">
                        ₹{((Number(item.quantity) || 0) * (Number(item.estimatedUnitPrice) || 0)).toLocaleString('en-IN')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex justify-between pt-3 border-t border-slate-200 dark:border-gray-800">
              <button
                type="button"
                onClick={() => goToStep(2)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-slate-200 dark:border-gray-700 text-sm font-semibold text-slate-700 dark:text-gray-200 hover:bg-slate-50"
              >
                <ArrowLeft size={15} /> Back: Item Details
              </button>
              <div className="flex gap-3">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => handleSave(false)}
                  className="px-4 py-2 rounded-lg border border-slate-200 dark:border-gray-700 text-sm font-semibold text-slate-700 dark:text-gray-200 hover:bg-slate-50 disabled:opacity-60"
                >
                  Save as Draft
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => handleSave(true)}
                  className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold disabled:opacity-60"
                >
                  {submitting ? 'Submitting...' : 'Submit for Approval →'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
