'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

/**
 * An automatic hand-off to the next step (redirect, resume, post-upload) that can never leave a
 * buyer on a blank page or an endless spinner: after a few seconds it says so and offers Refresh
 * (the server decides where the buyer lands) and a direct link to the next step.
 * Spec: docs/specs/guest-order-recovery.md ("Never stuck").
 */
export default function SlowHandoff({
  message,
  continueHref,
  continueLabel = 'Continue',
  slowAfterMs = 5000,
  redirect = false,
  refreshHref,
}: {
  message: string;
  continueHref: string;
  continueLabel?: string;
  slowAfterMs?: number;
  /** Also start the hand-off: replace the page with `continueHref` right away. */
  redirect?: boolean;
  /**
   * Where Refresh goes. Pages that have already used a one-time secret (resume link, ownership
   * link) must not reload themselves, or they would show "link no longer valid" after success.
   */
  refreshHref?: string;
}) {
  const router = useRouter();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (redirect) router.replace(continueHref);
  }, [redirect, continueHref, router]);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), slowAfterMs);
    return () => window.clearTimeout(timer);
  }, [slowAfterMs]);

  return (
    <div
      className="rounded-2xl border border-gray-200 bg-white p-6 text-center"
      data-testid="slow-handoff"
      role="status"
      aria-live="polite"
    >
      <p className="flex items-center justify-center gap-2 text-sm text-gray-700">
        <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
        </svg>
        {message}
      </p>
      {slow && (
        <div className="mt-4 space-y-3" data-testid="slow-handoff-actions">
          <p className="text-sm text-gray-600">This is taking longer than usual. Your order is safe.</p>
          <div className="flex flex-col items-center gap-2 sm:flex-row sm:justify-center">
            <button
              type="button"
              onClick={() => (refreshHref ? window.location.assign(refreshHref) : window.location.reload())}
              className="axon-pill min-h-[44px] bg-primary text-xs text-white"
            >
              Refresh
            </button>
            <Link
              href={continueHref}
              className="axon-pill min-h-[44px] border-2 border-primary bg-white text-xs text-primary"
            >
              {continueLabel}
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
