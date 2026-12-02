'use client';

import React from 'react';
import { useRouter } from 'next/navigation';
import { useApp } from '@/lib/store';
import type { RFQItem } from '@/lib/types';
import { useWorkspaceBasePath } from '@/lib/useWorkspaceBasePath';
import KanbanBoard from '@/app/category-manager/kanban-board';

export default function CategoryManagerKanbanPage() {
  const router = useRouter();
  const basePath = useWorkspaceBasePath();
  const { setSelectedRFQForMatrix } = useApp();

  return (
    <KanbanBoard
      onNavigateToMatrix={(rfq?: RFQItem) => {
        if (rfq) setSelectedRFQForMatrix(rfq);
        router.push(rfq?.rfqNumber ? `${basePath}/quote-matrix?rfq=${encodeURIComponent(rfq.rfqNumber)}` : `${basePath}/quote-matrix`);
      }}
      onNavigateToSpend={(rfq?: RFQItem) => {
        if (rfq) setSelectedRFQForMatrix(rfq);
        router.push(`${basePath}/spend-dashboard`);
      }}
      onNavigateToAllRfqs={() => router.push(`${basePath}/all-rfqs`)}
      onNavigateToVendorConsole={() => router.push(`${basePath}/vendor-console`)}
    />
  );
}
