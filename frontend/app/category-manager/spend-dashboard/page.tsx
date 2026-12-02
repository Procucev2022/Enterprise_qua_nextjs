'use client';

import React from 'react';
import { useRouter } from 'next/navigation';
import { useWorkspaceBasePath } from '@/lib/useWorkspaceBasePath';
import SpendDashboard from '@/app/category-manager/spend-dashboard';

export default function CategoryManagerSpendPage() {
  const router = useRouter();
  const basePath = useWorkspaceBasePath();
  return (
    <SpendDashboard
      onBackToKanban={() => router.push(`${basePath}/kanban-board`)}
      onNavigateToAllRfqs={() => router.push(`${basePath}/all-rfqs`)}
      onNavigateToVendorConsole={() => router.push(`${basePath}/vendor-console`)}
      onNavigateToKanban={() => router.push(`${basePath}/kanban-board`)}
    />
  );
}
