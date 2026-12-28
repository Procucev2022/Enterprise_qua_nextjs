'use client';

import { Suspense, useEffect } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { LoadingState } from '@/app/components/LoadingIndicators';
import { UI_STRINGS } from '@/lib/uiStrings';

function LoginBuyerRfqsRedirect() {
  const router = useRouter();
  const searchParams = useSearchParams();

  useEffect(() => {
    const rfq = searchParams?.get('rfq');
    if (rfq) {
      router.replace(`/login?redirect=${encodeURIComponent(`/buyer/rfq-details?rfq=${rfq}`)}`);
    } else {
      router.replace('/login?redirect=/buyer/rfq-summary');
    }
  }, [router, searchParams]);

  return null;
}

export default function LoginBuyerRfqsPage() {
  return (
    <Suspense fallback={<LoadingState message={UI_STRINGS.loadingStates.fetching} />}>
      <LoginBuyerRfqsRedirect />
    </Suspense>
  );
}
