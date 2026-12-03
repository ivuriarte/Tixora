'use client';

import { useIsInAppBrowser } from '@/lib/useIsInAppBrowser';

/**
 * Shown on the payment page and the attendee-details step to visitors inside an app's built-in
 * browser (Facebook, Messenger, Instagram, ...). A guest order's private key lives only in the
 * browser where checkout started, so switching apps mid-checkout loses the order (Dec 2026
 * incident, docs/specs/in-app-lost-order.md). Informational only: it has no button that opens
 * another browser, so it can never cause the switch it warns about.
 */
export default function StayInAppNote() {
  const isInApp = useIsInAppBrowser();
  if (!isInApp) return null;
  return (
    <div
      className="mb-5 flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
      data-testid="stay-in-app-note"
    >
      <svg className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
        <path
          fillRule="evenodd"
          d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z"
          clipRule="evenodd"
        />
      </svg>
      <p>
        <span className="font-semibold">You&apos;re checking out inside an app.</span> Please finish here. If you open
        this page in another browser, your order won&apos;t come with you.
      </p>
    </div>
  );
}
