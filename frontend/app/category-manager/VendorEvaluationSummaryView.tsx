'use client';

import React from 'react';
import VendorEvaluationSummary from '@/app/buyer/vendor-evaluation-summary';
import type { WorkspaceViewProps } from '@/lib/types';

/**
 * Shared Vendor Evaluation Summary wrapper used by both Category Manager and Admin portals.
 */
export default function VendorEvaluationSummaryView(_props: WorkspaceViewProps) {
  return <VendorEvaluationSummary portalMode="management" />;
}
