'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import api from '@/lib/api';
import { readApiFailure } from '@/lib/guestHold';
import { useAuthStore } from '@/store/auth.store';
import { ScreenSkeleton } from '@/components/ScreenState';
import SlowHandoff from '@/components/SlowHandoff';
import { signOutEverywhere } from '@/lib/signOut';

type ClaimState =
  | 'loading'
  | 'signin'
  | 'claiming'
  | 'done'
  | 'invalid'
  | 'incomplete'
  | 'mismatch'
  | 'has-order'
  | 'taken'
  | 'retry';

const STORAGE_KEY = 'axon_claim_fragment';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** The secret from `#t=…`, moved out of the address bar early by instrumentation-client.ts. */
function readStoredToken(): string | null {
  let fragment = (window as unknown as { __axonClaimFragment?: string }).__axonClaimFragment ?? null;
  try {
    fragment = fragment ?? window.sessionStorage.getItem(STORAGE_KEY);
  } catch {
    // Storage blocked: the window global (this page view only) is all there is.
  }
  if (!fragment && window.location.hash) fragment = window.location.hash;
  const token = fragment ? new URLSearchParams(fragment.replace(/^#/, '')).get('t') : null;
  return token && TOKEN_PATTERN.test(token) ? token : null;
}

function forgetToken() {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to remove.
  }
  (window as unknown as { __axonClaimFragment?: string }).__axonClaimFragment = undefined;
}

/**
 * Opened from the organizer's "Open my order" email. The buyer signs in with the email the link
 * was sent to (the server checks it), and the guest order is attached to their account.
 * Spec: docs/specs/guest-order-recovery.md (organizer-assisted recovery).
 */
export default function ClaimOrderPage() {
  const router = useRouter();
  const { isAuthenticated, isHydrating, user } = useAuthStore();
  const headingRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<ClaimState>('loading');
  const [target, setTarget] = useState<{ registrationId: string; referenceNumber: string } | null>(null);
  const token = useRef<string | null>(null);
  const started = useRef(false);

  const claim = useCallback(async () => {
    if (!token.current) {
      setState('incomplete');
      return;
    }
    setState('claiming');
    try {
      const response = await api.post('/registrations/claim-ownership-link', { token: token.current });
      const body = (response.data?.data ?? response.data) as { registrationId: string; referenceNumber: string };
      forgetToken();
      setTarget({ registrationId: body.registrationId, referenceNumber: body.referenceNumber });
      setState('done');
    } catch (err) {
      const failure = readApiFailure(err);
      if (failure.code === 'OWNERSHIP_LINK_EMAIL_MISMATCH') setState('mismatch');
      else if (failure.code === 'OWNERSHIP_LINK_ACCOUNT_HAS_ORDER') {
        // This link can never work for this account while its other order is active.
        forgetToken();
        setState('has-order');
      } else if (failure.status === 404 || failure.status === 400) {
        forgetToken();
        setState('invalid');
      } else if (failure.status === 409) {
        forgetToken();
        setState('taken');
      } else setState('retry');
    }
  }, []);

  useEffect(() => {
    if (isHydrating || started.current) return;
    started.current = true;
    token.current = readStoredToken();
    if (!token.current) {
      setState('incomplete');
      return;
    }
    if (!isAuthenticated) {
      setState('signin');
      return;
    }
    void claim();
  }, [claim, isAuthenticated, isHydrating]);

  useEffect(() => {
    if (state !== 'loading' && state !== 'claiming') headingRef.current?.focus();
  }, [state]);

  const signIn = () => router.push(`/auth/login?redirect=${encodeURIComponent('/claim-order')}`);

  const card = (title: string, body: React.ReactNode, actions?: React.ReactNode, testId?: string) => (
    <section className="rounded-2xl border border-gray-200 bg-white p-6 text-left" data-testid={testId}>
      <h2 className="text-xl font-bold text-gray-900">{title}</h2>
      <div className="mt-3 space-y-3 text-base leading-relaxed text-gray-700">{body}</div>
      {actions && <div className="mt-5 flex flex-col gap-2 sm:flex-row">{actions}</div>}
    </section>
  );
  const primary = 'axon-pill min-h-[44px] bg-primary text-xs text-white';
  const secondary = 'axon-pill min-h-[44px] border-2 border-primary bg-white text-xs text-primary';

  let content: React.ReactNode;
  if (state === 'loading' || state === 'claiming') {
    content = (
      <div>
        <ScreenSkeleton compact rows={3} />
        <p role="status" className="mt-2 text-sm text-gray-600">Opening your order…</p>
      </div>
    );
  } else if (state === 'signin') {
    content = card(
      'Sign in to open your order',
      <>
        <p>The organizer sent you this link so you can open your order on any phone or browser.</p>
        <p>
          Sign in with <strong>the email address that received this link</strong>. We send a short code to that inbox. If
          you don&apos;t have an account yet, you&apos;ll create one there, and your order is added to it.
        </p>
      </>,
      <button type="button" onClick={signIn} className={primary} data-testid="claim-sign-in">
        Sign in to continue
      </button>,
      'claim-signin',
    );
  } else if (state === 'done' && target) {
    content = (
      <SlowHandoff
        redirect
        message={`Order ${target.referenceNumber} is now on your account. Opening it…`}
        continueHref={`/registrations/${target.registrationId}`}
        refreshHref={`/registrations/${target.registrationId}`}
        continueLabel="Open my order"
      />
    );
  } else if (state === 'mismatch') {
    content = card(
      'This link was sent to a different email',
      <>
        {user?.email && (
          <p>
            You&apos;re signed in as <strong className="break-all">{user.email}</strong>.
          </p>
        )}
        <p>Sign out, then sign in with the email address that received the organizer&apos;s link. The link still works.</p>
      </>,
      <button
        type="button"
        data-testid="claim-other-email"
        className={primary}
        onClick={async () => {
          await signOutEverywhere();
          signIn();
        }}
      >
        Sign in with a different email
      </button>,
      'claim-mismatch',
    );
  } else if (state === 'retry') {
    content = card(
      "We couldn't open your order",
      <p>Check your connection and try again. Your link still works.</p>,
      <button type="button" onClick={() => void claim()} className={primary}>
        Try again
      </button>,
      'claim-retry',
    );
  } else if (state === 'has-order') {
    content = card(
      'Your account already has an order for this event',
      <>
        {user?.email && (
          <p>
            You&apos;re signed in as <strong className="break-all">{user.email}</strong>.
          </p>
        )}
        <p>Each account can hold one order per event, so this order can&apos;t be added to this account.</p>
        <p>
          <strong>Your payment is safe. Don&apos;t pay again.</strong> Ask the organizer to send the link to a different
          email address you own, then sign in with that email.
        </p>
        <p>If you don&apos;t have another email address, message the organizer with your reference number.</p>
      </>,
      <button type="button" onClick={() => router.push('/account/tickets')} className={secondary}>
        Go to my events
      </button>,
      'claim-has-order',
    );
  } else if (state === 'taken') {
    content = card(
      'This order is already on another account',
      <p>Please message the organizer with your reference number. Don&apos;t pay again.</p>,
      <button type="button" onClick={() => router.push('/account/tickets')} className={secondary}>
        Go to my events
      </button>,
      'claim-taken',
    );
  } else {
    // invalid or incomplete
    content = card(
      state === 'incomplete' ? 'This link looks incomplete' : 'This link is no longer valid',
      <p>
        {state === 'incomplete'
          ? 'Open the link from the organizer’s email again, without changing it.'
          : 'Links work once and expire after 72 hours. Ask the organizer to send you a new one. If you already opened it, your order is in My Events.'}
      </p>,
      <button type="button" onClick={() => router.push('/account/tickets')} className={secondary}>
        Go to my events
      </button>,
      'claim-invalid',
    );
  }

  return (
    <main className="min-h-screen bg-gray-50 py-10">
      <h1 className="sr-only">Open your order</h1>
      <div className="mx-auto max-w-lg px-4 outline-none" ref={headingRef} tabIndex={-1} aria-label="Order status">
        {content}
      </div>
    </main>
  );
}
