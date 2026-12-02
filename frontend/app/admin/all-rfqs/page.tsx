'use client';

import React from 'react';
import { useRouter } from 'next/navigation';
import { useApp } from '@/lib/store';
import type { RFQItem } from '@/lib/types';
import { useWorkspaceBasePath } from '@/lib/useWorkspaceBasePath';
import AllRFQsConsole from '@/app/category-manager/all-rfqs';

export default function AdminAllRFQsPage() {
  const router = useRouter();
  const basePath = useWorkspaceBasePath('/admin');
  const { setSelectedRFQForMatrix } = useApp();

  return (
    <AllRFQsConsole
      onNavigateToMatrix={(rfq: RFQItem) => {
        setSelectedRFQForMatrix(rfq);
        router.push(`${basePath}/quote-matrix?rfq=${encodeURIComponent(rfq.rfqNumber)}`);
      }}
      onViewDetails={(rfq: RFQItem) => {
        router.push(`${basePath}/rfq-details?rfq=${encodeURIComponent(rfq.rfqNumber)}`);
      }}
    />
  );
}
