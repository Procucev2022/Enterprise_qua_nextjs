'use client';

import React, { Suspense } from 'react';
import { useRouter } from 'next/navigation';
import SharedBidComparisonMatrix from '@/app/components/SharedBidComparisonMatrix';
import { QuoteMatrixErrorBoundary } from '@/app/components/QuoteMatrixErrorBoundary';
import { useWorkspaceBasePath } from '@/lib/useWorkspaceBasePath';
import { LoadingState } from '@/app/components/LoadingIndicators';
import { UI_STRINGS } from '@/lib/uiStrings';
import type { WorkspaceViewProps } from '@/lib/types';

function QuoteMatrixInner({ basePath }: WorkspaceViewProps) {
  const router = useRouter();
  const resolvedBasePath = useWorkspaceBasePath(basePath);

  const handleBack = () => {
    if (window.history.length > 1) {
      router.back();
    } else {
      router.push(`${resolvedBasePath}/all-rfqs`);
    }
  };

  return (
    <QuoteMatrixErrorBoundary onBack={handleBack}>
      <SharedBidComparisonMatrix
        portal="category_manager"
        backHref={`${resolvedBasePath}/all-rfqs`}
        onBackToDashboard={handleBack}
      />
    </QuoteMatrixErrorBoundary>
  );
}

/**
 * Shared Quote Matrix wrapper used by both Category Manager and Admin portals.
 */
export default function QuoteMatrixView({ basePath }: WorkspaceViewProps) {
  return (
    <Suspense fallback={<LoadingState message={UI_STRINGS.screens.quoteMatrix.loadingTitle} />}>
      <QuoteMatrixInner basePath={basePath} />
    </Suspense>
  );
}
