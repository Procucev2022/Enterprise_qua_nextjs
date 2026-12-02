'use client';

import React from 'react';
import SharedBidComparisonMatrix from '@/app/components/SharedBidComparisonMatrix';
import type { SharedBidComparisonMatrixProps } from '@/lib/types';

export default function QuoteMatrix(props: SharedBidComparisonMatrixProps) {
  return <SharedBidComparisonMatrix {...props} />;
}
