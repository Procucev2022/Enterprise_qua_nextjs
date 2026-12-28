'use client';

import React, { Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import SharedBidComparisonMatrix from '@/app/components/SharedBidComparisonMatrix';
import { QuoteMatrixErrorBoundary } from '@/app/components/QuoteMatrixErrorBoundary';
import { LoadingState } from '@/app/components/LoadingIndicators';
import { UI_STRINGS } from '@/lib/uiStrings';

function BuyerQuoteMatrixView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const fromParam = searchParams?.get('from');
  const backHref = fromParam === 'dashboard' ? '/buyer/dashboard' : '/buyer/rfq-summary';

  const handleBack = () => {
    if (fromParam === 'rfq-summary') {
      router.push('/buyer/rfq-summary');
      return;
    }
    if (window.history.length > 1) {
      router.back();
    } else {
      router.push(backHref);
    }
  };

  return (
    <QuoteMatrixErrorBoundary onBack={handleBack}>
      <SharedBidComparisonMatrix
        portal="buyer"
        backHref={backHref}
        onBackToDashboard={handleBack}
        scopeToOwnBuyerAccount
      />
    </QuoteMatrixErrorBoundary>
  );
}

export default function BuyerQuoteMatrixPage() {
  return (
    <Suspense fallback={<LoadingState message={UI_STRINGS.screens.quoteMatrix.loadingTitle} />}>
      <BuyerQuoteMatrixView />
    </Suspense>
  );
}
