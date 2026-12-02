'use client';

import React from 'react';
import { useRouter } from 'next/navigation';
import VendorEvaluationSummary from '@/app/buyer/vendor-evaluation-summary';
import { useWorkspaceBasePath } from '@/lib/useWorkspaceBasePath';
import type { WorkspaceViewProps } from '@/lib/types';

/**
 * Shared Vendor Evaluation Summary wrapper used by both Category Manager and Admin portals.
 */
export default function VendorEvaluationSummaryView({ basePath }: WorkspaceViewProps) {
  const router = useRouter();
  const resolvedBasePath = useWorkspaceBasePath(basePath);

  return <VendorEvaluationSummary onBack={() => router.push(`${resolvedBasePath}/kanban-board`)} />;
}
