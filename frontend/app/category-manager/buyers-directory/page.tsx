'use client';

import React from 'react';
import { useRouter } from 'next/navigation';
import { useApp } from '@/lib/store';
import type { RFQItem } from '@/lib/types';
import { useWorkspaceBasePath } from '@/lib/useWorkspaceBasePath';
import BuyersDirectory from '@/app/category-manager/buyers-directory';

export default function CategoryManagerBuyersDirectoryPage() {
  const router = useRouter();
  const basePath = useWorkspaceBasePath();
  const { setSelectedRFQForMatrix } = useApp();

  return (
    <BuyersDirectory
      onSelectRFQ={(rfq: RFQItem) => {
        setSelectedRFQForMatrix(rfq);
        router.push(rfq?.rfqNumber ? `${basePath}/quote-matrix?rfq=${encodeURIComponent(rfq.rfqNumber)}` : `${basePath}/quote-matrix`);
      }}
    />
  );
}
