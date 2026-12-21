'use client';
import type { PincodeNoticeProps } from '@/lib/types';

/**
 * Amber note under a PIN code field when the postal records service could not check the PIN.
 * Unlike a field error it never blocks the form: the user continues and enters the location by hand.
 */
export default function PincodeNotice({ message }: PincodeNoticeProps) {
  if (!message) return null;
  return (
    <p role="status" className="text-[10px] text-amber-700 dark:text-amber-400 mt-1 font-medium">
      {message}
    </p>
  );
}
