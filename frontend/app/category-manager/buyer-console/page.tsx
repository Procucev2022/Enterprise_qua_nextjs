'use client';

import React from 'react';
import { useRouter } from 'next/navigation';
import { useApp } from '@/lib/store';
import type { RFQItem } from '@/lib/types';
import { useWorkspaceBasePath } from '@/lib/useWorkspaceBasePath';
import BuyerConsole from '@/app/category-manager/buyer-console';

export default function CategoryManagerBuyerConsolePage() {
  const router = useRouter();
  const basePath = useWorkspaceBasePath();
  const { setSelectedRFQForMatrix } = useApp();

  return (
    <BuyerConsole
      onNavigateToMatrix={(rfq?: RFQItem) => {
        if (rfq) setSelectedRFQForMatrix(rfq);
        router.push(rfq?.rfqNumber ? `${basePath}/quote-matrix?rfq=${encodeURIComponent(rfq.rfqNumber)}` : `${basePath}/quote-matrix`);
      }}
      onNavigateToEvaluation={() => router.push(`${basePath}/vendor-evaluation-summary`)}
    />
  );
}
