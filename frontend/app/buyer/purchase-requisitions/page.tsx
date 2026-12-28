'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Plus, Search, ClipboardList } from 'lucide-react';
import { prClient, type PurchaseRequisition } from '@/lib/prClient';

type PrTab = 'all' | 'mine' | 'pending' | 'approved' | 'converted';

function statusBadgeClass(status: string) {
  if (status === 'Approved' || status === 'Converted to RFQ') {
    return 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800';
  }
  if (status === 'Pending Approval' || status === 'Partially Approved' || status === 'Partially Converted') {
    return 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800';
  }
  if (status === 'Rejected' || status === 'Returned for Clarification' || status === 'Cancelled') {
    return 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800';
  }
  return 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800';
}

export default function PurchaseRequisitionsPage() {
  const [prs, setPrs] = useState<PurchaseRequisition[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<PrTab>('all');
  const [search, setSearch] = useState('');
  const [plantFilter, setPlantFilter] = useState('All');

  const loadPrs = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await prClient.list({ mine: activeTab === 'mine' });
      setPrs(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load purchase requisitions.');
    } finally {
      setLoading(false);
    }
  }, [activeTab]);

  useEffect(() => {
    loadPrs();
  }, [loadPrs]);

  const plants = useMemo(
    () => Array.from(new Set(prs.map((p) => p.plantLocation).filter(Boolean))),
    [prs]
  );

  const metrics = useMemo(() => {
    const total = prs.length;
    const pending = prs.filter((p) => p.status === 'Pending Approval' || p.status === 'Partially Approved').length;
    const approved = prs.filter((p) => p.status === 'Approved').length;
    const returnedOrRejected = prs.filter(
      (p) => p.status === 'Rejected' || p.status === 'Returned for Clarification'
    ).length;
    return { total, pending, approved, returnedOrRejected };
  }, [prs]);

  const filteredPrs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return prs.filter((pr) => {
      if (activeTab === 'pending' && !['Pending Approval', 'Partially Approved'].includes(pr.status)) return false;
      if (activeTab === 'approved' && pr.status !== 'Approved') return false;
      if (activeTab === 'converted' && !['Converted to RFQ', 'Partially Converted'].includes(pr.status)) return false;
      if (plantFilter !== 'All' && pr.plantLocation !== plantFilter) return false;
      if (!q) return true;
      return (
        pr.prNumber.toLowerCase().includes(q) ||
        pr.requesterName.toLowerCase().includes(q) ||
        pr.department.toLowerCase().includes(q) ||
        pr.purchaseCategory.toLowerCase().includes(q)
      );
    });
  }, [prs, activeTab, plantFilter, search]);

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <p className="text-xs font-bold uppercase tracking-wider text-blue-600 dark:text-blue-400">
            Buyer / Procurement
          </p>
          <h1 className="text-2xl font-extrabold text-slate-900 dark:text-white mt-0.5">
            Purchase Requisitions
          </h1>
          <p className="text-sm text-slate-500 dark:text-gray-400">
            Raise, review, approve, and convert internal purchase requirements to RFQs.
          </p>
        </div>
        <Link
          href="/buyer/purchase-requisitions/new"
          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold shadow-xs transition-colors"
        >
          <Plus size={16} /> Create Purchase Requisition
        </Link>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-xl p-4">
          <div className="text-xs font-semibold text-slate-500 dark:text-gray-400">Total PRs</div>
          <div className="text-2xl font-extrabold text-slate-900 dark:text-white mt-1">{metrics.total}</div>
        </div>
        <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-xl p-4">
          <div className="text-xs font-semibold text-slate-500 dark:text-gray-400">Pending Approval</div>
          <div className="text-2xl font-extrabold text-amber-600 dark:text-amber-400 mt-1">{metrics.pending}</div>
        </div>
        <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-xl p-4">
          <div className="text-xs font-semibold text-slate-500 dark:text-gray-400">Approved</div>
          <div className="text-2xl font-extrabold text-emerald-600 dark:text-emerald-400 mt-1">{metrics.approved}</div>
        </div>
        <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-xl p-4">
          <div className="text-xs font-semibold text-slate-500 dark:text-gray-400">Returned / Rejected</div>
          <div className="text-2xl font-extrabold text-rose-600 dark:text-rose-400 mt-1">{metrics.returnedOrRejected}</div>
        </div>
      </div>

      <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-xl p-4 space-y-4">
        <div className="flex flex-wrap gap-2 border-b border-slate-200 dark:border-gray-800 pb-3">
          {([
            ['all', 'All Requisitions'],
            ['mine', 'My PRs'],
            ['pending', 'Pending Approval'],
            ['approved', 'Approved'],
            ['converted', 'Converted / Partially Converted'],
          ] as Array<[PrTab, string]>).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setActiveTab(id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                activeTab === id
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-600 dark:text-gray-300 hover:bg-slate-100 dark:hover:bg-gray-800'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[220px]">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search PR number, requester, department, category..."
              className="w-full pl-9 pr-3 py-2 text-sm border border-slate-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-950 text-slate-900 dark:text-white"
            />
          </div>
          <select
            value={plantFilter}
            onChange={(e) => setPlantFilter(e.target.value)}
            className="px-3 py-2 text-sm border border-slate-200 dark:border-gray-700 rounded-lg bg-white dark:bg-gray-950 text-slate-900 dark:text-white"
          >
            <option value="All">All Plants</option>
            {plants.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </div>

        {error && (
          <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-sm text-rose-700 dark:text-rose-300">
            {error}
          </div>
        )}

        {loading ? (
          <div className="py-12 text-center text-sm text-slate-500">Loading purchase requisitions...</div>
        ) : filteredPrs.length === 0 ? (
          <div className="py-12 text-center space-y-2">
            <ClipboardList className="mx-auto text-slate-300 dark:text-gray-600" size={32} />
            <p className="text-sm font-semibold text-slate-700 dark:text-gray-300">No Purchase Requisitions found</p>
            <p className="text-xs text-slate-500">Create your first PR to initiate internal purchase approval.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-gray-800 text-left text-xs font-bold uppercase text-slate-500 dark:text-gray-400">
                  <th className="py-2.5 px-3">PR Number / Date</th>
                  <th className="py-2.5 px-3">Requester / Dept</th>
                  <th className="py-2.5 px-3">Plant / Cost Centre</th>
                  <th className="py-2.5 px-3">Required By</th>
                  <th className="py-2.5 px-3">Est. Value</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                {filteredPrs.map((pr) => (
                  <tr key={pr.id} className="hover:bg-slate-50/80 dark:hover:bg-gray-800/40">
                    <td className="py-3 px-3">
                      <div className="font-bold text-slate-900 dark:text-white">{pr.prNumber}</div>
                      <div className="text-xs text-slate-500">{new Date(pr.createdAt).toLocaleDateString()}</div>
                    </td>
                    <td className="py-3 px-3">
                      <div className="font-medium text-slate-800 dark:text-gray-200">{pr.requesterName}</div>
                      <div className="text-xs text-slate-500">{pr.department}</div>
                    </td>
                    <td className="py-3 px-3">
                      <div className="text-slate-800 dark:text-gray-200">{pr.plantLocation}</div>
                      <div className="text-xs text-slate-500">{pr.costCentre}</div>
                    </td>
                    <td className="py-3 px-3 text-slate-700 dark:text-gray-300">{pr.requiredDeliveryDate}</td>
                    <td className="py-3 px-3 font-bold text-slate-900 dark:text-white">
                      ₹{Number(pr.estimatedTotal || 0).toLocaleString('en-IN')}
                    </td>
                    <td className="py-3 px-3">
                      <span className={`inline-flex px-2.5 py-1 rounded-full text-xs font-bold border ${statusBadgeClass(pr.status)}`}>
                        {pr.status}
                      </span>
                    </td>
                    <td className="py-3 px-3 text-right space-x-2">
                      {(pr.status === 'Approved' || pr.status === 'Partially Converted') && (
                        <Link
                          href={`/buyer/purchase-requisitions/convert?id=${encodeURIComponent(pr.id)}`}
                          className="inline-flex px-2.5 py-1 rounded-md bg-emerald-50 text-emerald-700 hover:bg-emerald-100 text-xs font-semibold"
                        >
                          Convert to RFQ
                        </Link>
                      )}
                      <Link
                        href={`/buyer/purchase-requisitions/detail?id=${encodeURIComponent(pr.id)}`}
                        className="inline-flex px-2.5 py-1 rounded-md bg-blue-50 text-blue-700 hover:bg-blue-100 text-xs font-semibold"
                      >
                        {pr.status === 'Returned for Clarification' ? 'Update' : 'Open'}
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
