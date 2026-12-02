'use client';

import React from 'react';
import { useRouter } from 'next/navigation';
import { useApp } from '@/lib/store';
import RFQSummary from '@/app/buyer/rfq-summary';
import type { RFQItem } from '@/lib/types';

export default function BuyerRFQSummaryPage() {
  const router = useRouter();
  const { setSelectedRFQForMatrix } = useApp();

  return (
    <RFQSummary
      onViewQuotes={(rfq: RFQItem) => {
        setSelectedRFQForMatrix(rfq);
        router.push(`/buyer/quote-matrix?rfq=${encodeURIComponent(rfq.rfqNumber)}&from=rfq-summary`);
      }}
      onCreateRFQ={() => router.push('/buyer/ingestion-wizard')}
      onViewDetails={(rfq: RFQItem) => {
        router.push(`/buyer/rfq-details?rfq=${encodeURIComponent(rfq.rfqNumber)}`);
      }}
    />
  );
}
