'use client';

import { useEffect, useId, useRef } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ErrorState } from '@/components/ScreenState';

interface OrderNotOpenHereProps {
  /** `guest`: the address says this is a guest order (`guest=1`); `account`: an account's order. */
  kind: 'guest' | 'account';
  slug: string;
  /** The event's public organizer page; when present, contacting them is the main action. */
  organizer?: { name: string; slug: string } | null;
}

/**
 * Shown on the attendee-details step when the address names an order that this tab cannot open:
 * no private key here and not signed in (for example the order was paid inside the Facebook app,
 * then the page was opened in Safari). Replaces the new-order form, which could only fail at the
 * end. The buyer may already have paid, so the copy says "don't pay again" and the way back to the
 * event page is the quieter button. Spec: docs/specs/in-app-lost-order.md (change 2).
 */
export default function OrderNotOpenHere({ kind, slug, organizer = null }: OrderNotOpenHereProps) {
  const router = useRouter();
  const ref = useRef<HTMLDivElement>(null);
  const helpId = useId();
  const hasOrganizer = Boolean(organizer?.slug && organizer?.name);

  useEffect(() => {
    ref.current?.focus();
  }, []);

  const secondary =
    'axon-pill h-auto min-h-[44px] border-2 border-primary bg-white py-2.5 text-base normal-case tracking-normal text-primary';

  const contact =
    hasOrganizer && organizer ? (
      <>
        <Link
          href={`/organizers/${organizer.slug}#official-links`}
          aria-describedby={helpId}
          data-testid="order-not-open-contact"
          className="axon-pill h-auto min-h-[44px] max-w-full break-words bg-primary py-2 text-center text-base normal-case tracking-normal text-white"
        >
          Contact {organizer.name}
        </Link>
        <p id={helpId} className="text-base leading-relaxed text-red-900">
          Opens their page. Look for &quot;Official links&quot; to reach them.
        </p>
      </>
    ) : null;

  return (
    <div ref={ref} tabIndex={-1} className="outline-none" data-testid={kind === 'guest' ? 'order-not-open-here' : 'order-sign-in-needed'}>
      {kind === 'guest' ? (
        <ErrorState
          title="Your order is in another app"
          className="rounded-lg border border-red-200 bg-red-50 px-4 py-8 text-left sm:px-6"
          messageClassName="mt-3 max-w-prose space-y-4 text-base leading-relaxed text-red-900"
          message={
            <>
              <p>
                Your order can only be opened on the screen where you started it (for example inside Facebook or
                Messenger). If that screen is still open, go back to it to finish.
              </p>
              <p>
                <strong>Already paid? Don&apos;t pay again.</strong>
              </p>
              <p>
                If you closed that screen, message the organizer with your email and the time you paid.{' '}
                {hasOrganizer
                  ? 'They can send you a link that opens your order anywhere.'
                  : 'Use the page or post where you first found this event. They can send you a link that opens your order anywhere.'}
              </p>
            </>
          }
          action={
            <div className="flex flex-col items-start gap-3">
              {contact}
              <Link href={`/events/${slug}`} data-testid="order-not-open-back" className={secondary}>
                Back to event
              </Link>
            </div>
          }
        />
      ) : (
        <ErrorState
          title="Sign in to continue"
          className="rounded-lg border border-red-200 bg-red-50 px-4 py-8 text-left sm:px-6"
          messageClassName="mt-3 max-w-prose space-y-4 text-base leading-relaxed text-red-900"
          message={
            <>
              <p>This order belongs to an account. Sign in with that account to continue.</p>
              <p>
                <strong>Already paid? Don&apos;t pay again.</strong>
              </p>
            </>
          }
          action={
            <div className="flex flex-col items-start gap-3">
              <button
                type="button"
                data-testid="order-sign-in"
                onClick={() => {
                  const here = `${window.location.pathname}${window.location.search}`;
                  router.push(`/auth/access?redirect=${encodeURIComponent(here)}`);
                }}
                className="axon-pill h-auto min-h-[44px] bg-primary py-2.5 text-base normal-case tracking-normal text-white"
              >
                Sign in to continue
              </button>
              {contact}
              <Link href={`/events/${slug}`} data-testid="order-not-open-back" className={secondary}>
                Back to event
              </Link>
            </div>
          }
        />
      )}
    </div>
  );
}
