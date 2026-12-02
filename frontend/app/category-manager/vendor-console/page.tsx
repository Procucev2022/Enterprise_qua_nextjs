'use client';

import React from 'react';
import { useRouter } from 'next/navigation';
import { useApp } from '@/lib/store';
import type { RFQItem } from '@/lib/types';
import { useWorkspaceBasePath } from '@/lib/useWorkspaceBasePath';
import VendorConsole from '@/app/category-manager/vendor-console';

export default function CategoryManagerVendorConsolePage() {
  const router = useRouter();
  const basePath = useWorkspaceBasePath();
  const { setSelectedRFQForMatrix } = useApp();

  return (
    <VendorConsole
      onNavigateToMatrix={(rfq?: RFQItem) => {
        if (rfq) setSelectedRFQForMatrix(rfq);
        router.push(rfq?.rfqNumber ? `${basePath}/quote-matrix?rfq=${encodeURIComponent(rfq.rfqNumber)}` : `${basePath}/quote-matrix`);
      }}
    />
  );
}
