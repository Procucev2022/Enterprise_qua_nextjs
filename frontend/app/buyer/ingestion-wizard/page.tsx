'use client';

import React, { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import IngestionWizard from '@/app/buyer/ingestion-wizard';
import CreatePrPage from '@/app/buyer/purchase-requisitions/new/page';
import { prClient, type PurchaseRequisition } from '@/lib/prClient';

function BuyerIngestionWizardContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const prId = searchParams.get('prId') || '';
  const [pr, setPr] = useState<PurchaseRequisition | null>(null);
  const [loading, setLoading] = useState(Boolean(prId));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!prId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    prClient
      .get(prId)
      .then((data) => setPr(data))
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load PR.'))
      .finally(() => setLoading(false));
  }, [prId]);

  if (!prId) {
    return (
      <div className="space-y-2">
        <div className="mx-6 mt-4 p-3 rounded-lg bg-blue-50 border border-blue-200 text-xs text-blue-800 flex items-center justify-between gap-3">
          <span>
            <b>PR-First Procurement:</b> Create and submit a Purchase Requisition for approval first. Once approved, you can convert it into an RFQ.
          </span>
          <Link href="/buyer/purchase-requisitions" className="font-bold underline shrink-0">
            View My PRs
          </Link>
        </div>
        <CreatePrPage />
      </div>
    );
  }

  if (loading) {
    return <div className="p-6 text-sm text-slate-500">Verifying PR approval status...</div>;
  }

  if (error || !pr) {
    return (
      <div className="p-6 max-w-2xl mx-auto space-y-3">
        <div className="p-4 rounded-lg bg-rose-50 border border-rose-200 text-sm text-rose-700">
          {error}
        </div>
        <Link href="/buyer/purchase-requisitions" className="text-sm font-semibold text-blue-600 hover:underline">
          ← Back to Purchase Requisitions
        </Link>
      </div>
    );
  }

  if (pr.status !== 'Approved' && pr.status !== 'Partially Converted') {
    return (
      <div className="p-6 max-w-2xl mx-auto space-y-3">
        <div className="p-4 rounded-lg bg-amber-50 border border-amber-200 text-sm text-amber-800">
          <b>Approval Required:</b> {pr.prNumber} is currently <b>{pr.status}</b>. Only <b>Approved</b> PRs can be converted to an RFQ.
        </div>
        <Link
          href={`/buyer/purchase-requisitions/detail?id=${encodeURIComponent(pr.id)}`}
          className="inline-block text-sm font-semibold text-blue-600 hover:underline"
        >
          ← Open {pr.prNumber} Details
        </Link>
      </div>
    );
  }

  const backToDashboard = () => router.push('/buyer/dashboard');
  return <IngestionWizard onComplete={backToDashboard} onCancel={backToDashboard} />;
}

export default function BuyerIngestionWizardPage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm text-slate-500">Loading...</div>}>
      <BuyerIngestionWizardContent />
    </Suspense>
  );
}
