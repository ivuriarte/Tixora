'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { getAccessToken } from '@/lib/auth';
import { useAuthStore } from '@/store/auth.store';
import api from '@/lib/api';
import ReservationEndState from '@/components/guest-hold/ReservationEndState';
import Link from 'next/link';
import { ErrorState, ScreenSkeleton } from '@/components/ScreenState';
import { forgetHold, readApiFailure, readRememberedHold, rememberHold } from '@/lib/guestHold';
import RegistrationForm from '@/components/RegistrationForm';
import CheckoutStepper from '@/components/CheckoutStepper';
import StayInAppNote from '@/components/StayInAppNote';
import OrderNotOpenHere from '@/components/guest-hold/OrderNotOpenHere';
import { trackPixelCustomEvent } from '@/lib/metaPixel';
import { trackInternalFunnelEvent, getOrCreateFunnelSessionId } from '@/lib/funnel';
import { DEFAULT_OTP_WAIT_SECONDS, canResumeCode, readOtpCooldown } from '@/lib/otpCooldown';
import toast from 'react-hot-toast';
import { formatPHP } from '@axon-tickets/utils';
import type { EventOptionalInclusion } from '@axon-tickets/types';
import HoldBanner from '@/components/guest-hold/HoldBanner';
import SlowHandoff from '@/components/SlowHandoff';
import { claimGuestOrder } from '@/lib/guestOrderClaim';

const RESEND_COOLDOWN = DEFAULT_OTP_WAIT_SECONDS;

// ── Types ─────────────────────────────────────────────────────────────────────

interface Tier {
  id: string;
  name: string;
  price: number;
  inclusions?: Array<{ id?: string; label: string; stubEnabled?: boolean; sortOrder?: number }>;
  available: number;
  maxPerOrder: number;
}

interface PaymentMethod {
  name: string;
  type?: string;
  accountName?: string;
  accountNumber?: string;
  instructions?: string;
}

interface AgendaSubEvent {
  id: string;
  title: string;
  time?: string;
}

interface EventData {
  id: string;
  slug: string;
  title: string;
  venue: string;
  startsAt: string;
  tiers: Tier[];
  isFree?: boolean;
  platformFee?: number;
  allowManualPayment?: boolean;
  paymentMethods?: PaymentMethod[] | null;
  bankName?: string | null;
  bankAccountName?: string | null;
  bankAccountNumber?: string | null;
  paymentInstructions?: string | null;
  agenda?: Array<{ id?: string; title?: string; time?: string; isSubEvent?: boolean }> | null;
  eventType?: 'standard' | 'running';
  runningConfig?: {
    distances?: Array<{ name: string; code: string }>;
    raceDivisions?: string[];
    genderIdentityOptions?: string[];
    merchandiseSizes?: string[];
    claimMethods?: Array<'self_claim' | 'delivery'>;
  } | null;
  optionalInclusions?: EventOptionalInclusion[];
  /** Public organizer page, used by the "We couldn't open this registration" screen. */
  organizerName?: string | null;
  organizerSlug?: string | null;
  /** Guest order recovery pilot: guests give details (and confirm their email) before paying. */
  guestDetailsFirst?: boolean;
}

interface AttendeeFields {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  company: string;
  jobTitle: string;
  birthday: string;
  gender: string;
  city: string;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function Spinner() {
  return (
    <svg className="animate-spin w-4 h-4" viewBox="0 0 24 24" fill="none">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
    </svg>
  );
}

// ── Guest Wizard (unauthenticated path) ──────────────────────────────────────

interface OtpVerifiedPayload {
  isExistingAccount: boolean;
  attendees: AttendeeFields[];
  notes: string;
  user: { id: string; email: string; firstName: string | null; lastName: string | null; isAdmin: boolean; isVerified: boolean };
  accessToken: string;
  refreshToken: string;
}

interface GuestAccessChoiceProps {
  onContinueAsGuest: () => void;
  onActivateAccount: () => void;
}

function GuestAccessChoice({ onContinueAsGuest, onActivateAccount }: GuestAccessChoiceProps) {
  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-gray-200 bg-white p-6">
        <h2 className="text-lg font-bold text-gray-900">Choose how to continue</h2>
        <p className="mt-1 text-sm text-gray-500">Creating an Axon account is optional. We never activate one without your consent.</p>
      </div>
      <button type="button" onClick={onContinueAsGuest} className="w-full rounded-2xl border-2 border-primary/30 bg-white p-5 text-left transition hover:border-primary">
        <h3 className="font-semibold text-gray-900">Continue as guest</h3>
        <p className="mt-1 text-sm text-gray-500">Provide your attendee details without creating an Axon account. Your email is retained only for this registration, its status, and event updates.</p>
      </button>
      <button type="button" onClick={onActivateAccount} className="w-full rounded-2xl border border-gray-200 bg-white p-5 text-left transition hover:border-primary/40">
        <span className="font-semibold text-gray-900">Sign in or activate an account</span>
        <span className="mt-1 block text-sm text-gray-500">Choose this only if you consent to Axon creating or linking your account.</span>
      </button>
    </div>
  );
}

function PaidGuestIdentityChoice({
  onContinueAsGuest,
  onUseAccount,
}: {
  onContinueAsGuest: () => void;
  onUseAccount: () => void;
}) {
  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-5">
        <h2 className="font-semibold text-emerald-950">Payment proof received</h2>
        <p className="mt-1 text-sm text-emerald-800">
          Next, provide the attendee details for this order. You will review everything before
          the transaction is confirmed.
        </p>
      </div>
      <button
        type="button"
        onClick={onContinueAsGuest}
        className="w-full rounded-2xl border-2 border-primary/30 bg-white p-5 text-left transition hover:border-primary"
      >
        <span className="font-semibold text-gray-900">Continue as Guest</span>
        <span className="mt-1 block text-sm text-gray-500">
          No Axon account or profile will be created. Your confirmed attendee email is retained
          only as the contact for this transaction.
        </span>
      </button>
      <button
        type="button"
        onClick={onUseAccount}
        className="w-full rounded-2xl border border-gray-200 bg-white p-5 text-left transition hover:border-primary/40"
      >
        <span className="font-semibold text-gray-900">Sign In or Activate an Account</span>
        <span className="mt-1 block text-sm text-gray-500">
          Verify your email at final confirmation, then link this order and save your editable
          attendee details to your profile.
        </span>
      </button>
    </div>
  );
}

interface GuestWizardProps {
  event: EventData;
  tier: Tier;
  qty: number;
  onOtpVerified: (payload: OtpVerifiedPayload) => void;
  skipGate?: boolean;
}

type WizardStep = 'gate' | 'details' | 'verify';

function emptyAttendee(): AttendeeFields {
  return { firstName: '', lastName: '', email: '', phone: '', company: '', jobTitle: '', birthday: '', gender: '', city: '' };
}

function GuestWizard({ event, tier, qty, onOtpVerified, skipGate = false }: GuestWizardProps) {
  const router = useRouter();
  const funnelSessionId = getOrCreateFunnelSessionId();
  const [step, setStep] = useState<WizardStep>(skipGate ? 'details' : 'gate');
  const [accountConsent, setAccountConsent] = useState(false);
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [extraAttendees, setExtraAttendees] = useState<AttendeeFields[]>(() =>
    Array.from({ length: Math.max(0, qty - 1) }, emptyAttendee),
  );
  const [notes, setNotes] = useState('');
  const [otp, setOtp] = useState('');
  const [pendingUserId, setPendingUserId] = useState('');
  const [secondsLeft, setSecondsLeft] = useState(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const otpInputRef = useRef<HTMLInputElement>(null);
  const [loading, setLoading] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const verifyingRef = useRef(false);

  const inputCls =
    'w-full rounded-xl border border-gray-300 px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary focus:border-primary bg-white';

  useEffect(() => () => { if (timerRef.current) clearInterval(timerRef.current); }, []);

  useEffect(() => {
    if (otp.length === 6 && step === 'verify') void handleVerify();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [otp]);

  function startResendTimer() {
    setSecondsLeft(RESEND_COOLDOWN);
    timerRef.current = setInterval(() => {
      setSecondsLeft((s) => {
        if (s <= 1) { clearInterval(timerRef.current!); return 0; }
        return s - 1;
      });
    }, 1000);
  }

  function updateExtra(index: number, field: keyof AttendeeFields, value: string) {
    setExtraAttendees((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], [field]: value };
      return next;
    });
  }

  async function handleSendCode(e: React.FormEvent) {
    e.preventDefault();
    setFieldError(null);
    const normalizedEmail = email.trim().toLowerCase();
    const normalizedPhone = phone.trim().startsWith('+')
      ? phone.trim()
      : phone.trim().length === 10
        ? `+63${phone.trim()}`
        : phone.trim();

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      setFieldError('Please enter a valid email address.');
      return;
    }
    if (normalizedPhone.length < 7) {
      setFieldError('Please enter your mobile number.');
      return;
    }
    if (!accountConsent) {
      setFieldError('Confirm your consent before Axon activates or links an account.');
      return;
    }

    setLoading(true);
    try {
      const res = await api.post<{ data: { userId: string } }>(
        '/auth/request-access',
        {
          email: normalizedEmail,
          firstName: firstName.trim(),
          lastName: lastName.trim(),
          phone: normalizedPhone,
          eventId: event.id,
          eventSlug: event.slug,
          eventName: event.title,
          sessionId: funnelSessionId,
        },
        { timeout: 15_000 },
      );
      setEmail(normalizedEmail);
      setPendingUserId(res.data.data.userId);
      setStep('verify');
      startResendTimer();
      setTimeout(() => otpInputRef.current?.focus(), 50);

      trackPixelCustomEvent('OTP_Requested', { event_id: event.id, event_name: event.title });
      void trackInternalFunnelEvent({
        eventId: event.id,
        email: normalizedEmail,
        step: 'otp_send_requested',
        status: 'started',
        metadata: { eventSlug: event.slug, eventTitle: event.title },
      });
    } catch (err: any) {
      // Asked again within the wait: the code sent a moment ago still works, so carry on to the
      // screen where it is entered instead of leaving an error that outlives the wait.
      const cooldown = readOtpCooldown(err);
      if (canResumeCode(cooldown)) {
        setEmail(normalizedEmail);
        setPendingUserId(cooldown.userId);
        setStep('verify');
        startResendTimer();
        setTimeout(() => otpInputRef.current?.focus(), 50);
        toast('A code was already sent to this address a moment ago. Enter it below.');
        return;
      }
      const msg = err?.response?.data?.message ?? 'Could not send your code. Please try again.';
      setFieldError(Array.isArray(msg) ? msg.join(' ') : msg);
    } finally {
      setLoading(false);
    }
  }

  async function handleVerify() {
    if (!pendingUserId || otp.length !== 6 || verifyingRef.current) return;
    verifyingRef.current = true;
    setLoading(true);
    setFieldError(null);
    try {
      const verifyRes = await api.post<{
        data: {
          user: { id: string; email: string; firstName: string | null; lastName: string | null; isAdmin: boolean; isVerified: boolean };
          accessToken: string;
          refreshToken: string;
          isExistingAccount: boolean;
        };
      }>('/auth/verify-access', {
        userId: pendingUserId,
        otp,
        eventId: event.id,
        eventSlug: event.slug,
        sessionId: funnelSessionId,
      });

      const { user: verifiedUser, accessToken, refreshToken, isExistingAccount } = verifyRes.data.data;
      const normalizedPhone = phone.trim().startsWith('+') ? phone.trim() : `+63${phone.trim()}`;
      const leadAttendee: AttendeeFields = {
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        email: email.trim().toLowerCase(),
        phone: normalizedPhone,
        company: '',
        jobTitle: '',
        birthday: '',
        gender: '',
        city: '',
      };
      const extraList: AttendeeFields[] = extraAttendees.map((a) => ({
        firstName: a.firstName.trim(),
        lastName: a.lastName.trim(),
        email: a.email.trim(),
        phone: a.phone.trim().startsWith('+') ? a.phone.trim() : `+63${a.phone.trim()}`,
        company: a.company.trim(),
        jobTitle: a.jobTitle.trim(),
        birthday: a.birthday,
        gender: a.gender,
        city: a.city.trim(),
      }));

      trackPixelCustomEvent('OTP_Verified', { event_id: event.id, event_name: event.title });
      void trackInternalFunnelEvent({
        eventId: event.id,
        email: verifiedUser.email,
        step: 'otp_verified',
        status: 'success',
        metadata: { eventSlug: event.slug, isExistingAccount },
      });

      onOtpVerified({
        isExistingAccount,
        attendees: [leadAttendee, ...extraList],
        notes,
        user: verifiedUser,
        accessToken,
        refreshToken,
      });
    } catch (err: any) {
      const msg = err?.response?.data?.message ?? 'Something went wrong. Please try again.';
      setFieldError(Array.isArray(msg) ? msg.join(' ') : msg);
      setOtp('');
      otpInputRef.current?.focus();
      verifyingRef.current = false;
    } finally {
      setLoading(false);
    }
  }

  async function handleResend() {
    if (secondsLeft > 0 || !pendingUserId) return;
    setLoading(true);
    try {
      await api.post('/auth/request-access', {
        email: email.trim().toLowerCase(),
        eventId: event.id,
        eventSlug: event.slug,
        sessionId: funnelSessionId,
      });
      setOtp('');
      startResendTimer();
      toast.success('A new code has been sent to your email.');
      setTimeout(() => otpInputRef.current?.focus(), 50);
    } catch (err: any) {
      const msg = err?.response?.data?.message ?? 'Could not resend. Please wait and try again.';
      toast.error(Array.isArray(msg) ? msg.join(' ') : msg);
    } finally {
      setLoading(false);
    }
  }

  if (step === 'gate') {
    const returnUrl = `/events/${event.slug}/register?tierId=${tier.id}&qty=${qty}`;
    return (
      <div className="space-y-4">
        <div className="bg-white border border-gray-200 rounded-2xl p-6 space-y-1">
          <h2 className="font-bold text-gray-900 text-lg">Do you already have an account?</h2>
          <p className="text-sm text-gray-500">
            If you have registered for an Axon Tickets event before, you already have an account.
          </p>
        </div>

        <button
          type="button"
          onClick={() => router.push(`/auth/access?redirect=${encodeURIComponent(returnUrl)}`)}
          className="w-full bg-primary text-white rounded-2xl p-5 text-left hover:bg-primary/90 transition-colors group"
        >
          <div className="flex items-start gap-4">
            <div className="flex-shrink-0 w-10 h-10 rounded-xl bg-white/20 flex items-center justify-center mt-0.5">
              <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
              </svg>
            </div>
            <div className="flex-1">
              <p className="font-semibold text-white">Yes, I have an account</p>
              <p className="text-sm text-white/75 mt-0.5">
                Sign in with your email — no password needed.
              </p>
            </div>
            <svg className="w-5 h-5 text-white/60 mt-2.5 group-hover:translate-x-0.5 transition-transform" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
            </svg>
          </div>
        </button>

        <button
          type="button"
          onClick={() => setStep('details')}
          className="w-full bg-white border-2 border-gray-200 hover:border-primary/40 rounded-2xl p-5 text-left transition-colors group"
        >
          <div className="flex items-start gap-4">
            <div className="flex-shrink-0 w-10 h-10 rounded-xl bg-gray-100 flex items-center justify-center mt-0.5">
              <svg className="w-5 h-5 text-gray-600" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M18 9v3m0 0v3m0-3h3m-3 0h-3m-2-5a4 4 0 11-8 0 4 4 0 018 0zM3 20a6 6 0 0112 0v1H3v-1z" />
              </svg>
            </div>
            <div className="flex-1">
              <p className="font-semibold text-gray-900">No, I&apos;m new here</p>
              <p className="text-sm text-gray-500 mt-0.5">
                Create your account in seconds — just fill in your details.
              </p>
            </div>
            <svg className="w-5 h-5 text-gray-400 mt-2.5 group-hover:translate-x-0.5 transition-transform" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
            </svg>
          </div>
        </button>

        <p className="text-center text-xs text-gray-400 pt-1">
          Not sure? Try &ldquo;Yes, I have an account&rdquo; first — if your email is not found, you can register fresh.
        </p>
      </div>
    );
  }

  if (step === 'details') {
    return (
      <form onSubmit={handleSendCode} className="space-y-5">
        <div className="bg-white border border-gray-200 rounded-2xl p-5 space-y-4">
          <div>
            <h2 className="font-semibold text-gray-900">Your Details</h2>
            <p className="text-xs text-gray-500 mt-0.5">
              We use these to send your registration and QR ticket.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">
                First Name <span className="text-red-500">*</span>
              </label>
              <input
                required
                autoFocus
                autoComplete="given-name"
                value={firstName}
                onChange={(e) => setFirstName(e.target.value)}
                placeholder="Juan"
                className={inputCls}
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">
                Last Name <span className="text-red-500">*</span>
              </label>
              <input
                required
                autoComplete="family-name"
                value={lastName}
                onChange={(e) => setLastName(e.target.value)}
                placeholder="dela Cruz"
                className={inputCls}
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">
              Email Address <span className="text-red-500">*</span>
            </label>
            <input
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className={inputCls}
            />
            <p className="text-[11px] text-gray-400 mt-1">
              We will send your ticket and updates here.
            </p>
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1">
              Mobile Number <span className="text-red-500">*</span>
            </label>
            <div className="flex">
              <span className="inline-flex items-center px-3 rounded-l-xl border border-r-0 border-gray-300 bg-gray-50 text-sm text-gray-500 select-none">
                +63
              </span>
              <input
                type="tel"
                required
                inputMode="numeric"
                autoComplete="tel-national"
                maxLength={10}
                value={phone}
                onChange={(e) => setPhone(e.target.value.replace(/\D/g, '').slice(0, 10))}
                placeholder="9171234567"
                className="flex-1 rounded-r-xl border border-gray-300 px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary focus:border-primary bg-white"
              />
            </div>
          </div>
        </div>

        {extraAttendees.map((att, i) => (
          <div key={i} className="bg-white border border-gray-200 rounded-2xl p-5 space-y-4">
            <h3 className="font-semibold text-gray-900">
              Attendee {i + 2}
            </h3>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">First Name <span className="text-red-500">*</span></label>
                <input required value={att.firstName} onChange={(e) => updateExtra(i, 'firstName', e.target.value)} className={inputCls} />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Last Name <span className="text-red-500">*</span></label>
                <input required value={att.lastName} onChange={(e) => updateExtra(i, 'lastName', e.target.value)} className={inputCls} />
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Email Address <span className="text-red-500">*</span></label>
              <input type="email" required value={att.email} onChange={(e) => updateExtra(i, 'email', e.target.value)} className={inputCls} />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Mobile Number <span className="text-red-500">*</span></label>
              <div className="flex">
                <span className="inline-flex items-center px-3 rounded-l-xl border border-r-0 border-gray-300 bg-gray-50 text-sm text-gray-500 select-none">+63</span>
                <input
                  type="tel"
                  required
                  inputMode="numeric"
                  maxLength={10}
                  value={att.phone}
                  onChange={(e) => updateExtra(i, 'phone', e.target.value.replace(/\D/g, '').slice(0, 10))}
                  placeholder="9171234567"
                  className="flex-1 rounded-r-xl border border-gray-300 px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary bg-white"
                />
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Company (optional)</label>
              <input value={att.company} onChange={(e) => updateExtra(i, 'company', e.target.value)} className={inputCls} />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Job Title (optional)</label>
              <input value={att.jobTitle} onChange={(e) => updateExtra(i, 'jobTitle', e.target.value)} className={inputCls} />
            </div>
          </div>
        ))}

        <div className="bg-white border border-gray-200 rounded-2xl p-5">
          <label className="block text-xs font-medium text-gray-700 mb-1">
            Notes (optional)
          </label>
          <textarea
            rows={2}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Anything we should know? e.g. dietary needs, accessibility requirements"
            className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary resize-none"
          />
        </div>

        {fieldError && <div className="bg-red-50 border border-red-200 text-red-700 text-sm rounded-xl px-4 py-3">{fieldError}</div>}

        <div className="rounded-xl border border-gray-100 bg-gray-50 px-4 py-3 text-xs text-gray-500 space-y-1">
          <p>After you fill in your details, we will send a 6-digit code to your email.</p>
          <p>Enter the code to confirm and your spot will be saved.</p>
          <p>No password needed — ever.</p>
        </div>

        <label className="flex items-start gap-3 rounded-xl border border-primary/20 bg-primary/5 p-4 text-sm text-gray-700">
          <input
            type="checkbox"
            checked={accountConsent}
            onChange={(e) => setAccountConsent(e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary"
          />
          <span>
            I consent to Axon activating a new account or linking this registration to my
            existing account. Guest checkout remains available without an account.
          </span>
        </label>

        <button
          type="submit"
          disabled={loading || !firstName || !lastName || !email || phone.length < 10 || !accountConsent}
          className="w-full py-3 rounded-xl bg-primary text-white font-semibold text-sm hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center justify-center gap-2"
        >
          {loading ? <><Spinner /> Sending your code…</> : 'Continue — Send My Code'}
        </button>
      </form>
    );
  }

  return (
    <div className="space-y-5">
      <div className="bg-white border border-gray-200 rounded-2xl p-6 space-y-5">
        <div className="text-center">
          <div className="w-14 h-14 rounded-2xl bg-primary/10 flex items-center justify-center mx-auto mb-3">
            <svg className="w-7 h-7 text-primary" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
            </svg>
          </div>
          <h2 className="text-lg font-bold text-gray-900">Check your email</h2>
          <p className="text-sm text-gray-500 mt-1">
            We sent a 6-digit code to{' '}
            <span className="font-semibold text-gray-700">{email}</span>
          </p>
          <p className="text-xs text-gray-400 mt-1">
            Check your inbox and spam folder. The code is valid for 5 minutes.
          </p>
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-700 mb-2 text-center">
            Enter the 6-digit code
          </label>
          <input
            ref={otpInputRef}
            type="text"
            inputMode="numeric"
            pattern="\d{6}"
            maxLength={6}
            autoFocus
            autoComplete="one-time-code"
            value={otp}
            onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
            disabled={loading}
            placeholder="000000"
            className="w-full text-center text-3xl font-mono tracking-[0.5em] rounded-xl border border-gray-300 px-4 py-4 focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-50"
          />
        </div>

        {loading && (
          <div className="flex items-center justify-center gap-2 text-sm text-gray-500">
            <Spinner /> Verifying your code and saving your spot…
          </div>
        )}

        {fieldError && (
          <div className="bg-red-50 border border-red-200 text-red-700 text-sm rounded-xl px-4 py-3 text-center">
            {fieldError}
          </div>
        )}

        <div className="text-center space-y-2">
          {secondsLeft > 0 ? (
            <p className="text-xs text-gray-400">
              Send a new code in{' '}
              <span className="font-semibold tabular-nums">{secondsLeft}s</span>
            </p>
          ) : (
            <button
              type="button"
              onClick={handleResend}
              disabled={loading}
              className="text-xs text-primary font-medium hover:underline disabled:opacity-50"
            >
              Did not get the code? Send it again
            </button>
          )}
          <div>
            <button
              type="button"
              onClick={() => { setStep('details'); setOtp(''); setFieldError(null); }}
              className="text-xs text-gray-400 hover:text-gray-600"
            >
              ← Go back and change my details
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Tier of an existing order ─────────────────────────────────────────────────

/** The ticket tier an existing order was bought on, as the order itself reports it. */
interface OrderTier {
  id: string;
  name: string;
  price: number;
}

function readOrderTier(registration: unknown): OrderTier | null {
  const r = registration as { tierId?: unknown; tierName?: unknown; unitPrice?: unknown } | null | undefined;
  if (!r || typeof r.tierId !== 'string' || !r.tierId) return null;
  const price = Number(r.unitPrice ?? 0);
  return {
    id: r.tierId,
    name: typeof r.tierName === 'string' && r.tierName ? r.tierName : 'Ticket',
    price: Number.isFinite(price) ? price : 0,
  };
}

/**
 * Which tier the page shows.
 *
 * A new checkout uses the tier in the address (or the first one). An EXISTING order always uses its
 * own tier: the address value is only a fallback, and an empty "tierId=" counts as missing. The old
 * code treated "" as a real tier id, found nothing, and sent logged-in buyers back to the event page
 * before the attendee-details step (the order stayed paid but unapprovable). A tier the organizer
 * has since hidden is still the buyer's tier, so it is rebuilt from the order, never guessed.
 */
function resolveTier(
  event: EventData,
  existingRegistrationId: string | undefined,
  urlTierId: string | undefined,
  orderTier: OrderTier | null,
  qty: number,
): Tier | undefined {
  if (!existingRegistrationId) {
    const id = urlTierId ?? event.tiers[0]?.id;
    return event.tiers.find((t) => t.id === id);
  }
  const id = orderTier?.id ?? (urlTierId || undefined);
  if (!id) return undefined;
  const listed = event.tiers.find((t) => t.id === id);
  if (listed) return listed;
  if (orderTier && orderTier.id === id) {
    // Display only: shows the order's own tier when the public list no longer has it. `available`
    // and `maxPerOrder` are placeholders and must not be read as stock on this path.
    return { id, name: orderTier.name, price: orderTier.price, available: 0, maxPerOrder: qty };
  }
  return undefined;
}

/**
 * Shown instead of a silent redirect when a registration that already exists cannot reach the
 * attendee-details step. Plain words, no promise that anyone can fix it, and it says not to pay again.
 */
function DetailsUnavailable({ slug, organizer }: { slug: string; organizer: { name: string; slug: string } | null }) {
  const helpId = useId();
  const screenRef = useRef<HTMLDivElement>(null);
  // Move focus to the message when it appears, so keyboard and screen-reader users land on it
  // (same as the "We couldn't open this registration" screen).
  useEffect(() => {
    screenRef.current?.focus();
  }, []);
  // Same look as the "We couldn't open this registration" screen: 16 px, left-aligned, buttons that
  // wrap safely around a long organizer name.
  const primary =
    'axon-pill h-auto min-h-[44px] max-w-full break-words bg-primary py-2 text-center text-base normal-case tracking-normal text-white';
  const quiet =
    'axon-pill h-auto min-h-[44px] max-w-full break-words border-2 border-primary bg-white py-2 text-center text-base normal-case tracking-normal text-primary';
  return (
    <main className="min-h-screen bg-gray-50 py-10">
      <div ref={screenRef} tabIndex={-1} className="max-w-2xl mx-auto px-4 outline-none sm:px-6" data-testid="details-unavailable">
        <h1 className="sr-only">Your registration</h1>
        <ErrorState
          title="We couldn't open the last step"
          className="rounded-lg border border-red-200 bg-red-50 px-4 py-8 text-left sm:px-6"
          messageClassName="mt-3 max-w-prose space-y-4 text-base leading-relaxed text-red-900"
          message={
            <>
              <p>
                <strong>Your registration is saved, so please don&apos;t pay again.</strong>
              </p>
              <p>
                This last step is where you add the name of each person who is attending. Until it is done, your
                tickets can&apos;t be confirmed.
              </p>
              <p>
                Please try again in a moment. If it still doesn&apos;t open,{' '}
                {organizer
                  ? "contact the organizer and tell them you couldn't finish this step."
                  : 'get in touch with the people who run this event, using the page or post where you first found it.'}{' '}
                Please keep your payment receipt (a screenshot is fine), and note the amount, the time you paid, and
                the reference number on it.
              </p>
            </>
          }
          action={
            <div className="flex flex-col items-start gap-3">
              <button type="button" className={primary} data-testid="details-unavailable-retry" onClick={() => window.location.reload()}>
                Try again
              </button>
              {organizer && (
                <>
                  <Link
                    href={`/organizers/${organizer.slug}#official-links`}
                    aria-describedby={helpId}
                    className={quiet}
                    data-testid="details-unavailable-contact"
                  >
                    Contact {organizer.name}
                  </Link>
                  <p id={helpId} className="text-base leading-relaxed text-red-900">
                    Opens their page. Look for &quot;Official links&quot; to reach them.
                  </p>
                </>
              )}
              <Link href={`/events/${slug}`} className={quiet} data-testid="details-unavailable-back">
                Back to event
              </Link>
            </div>
          }
        />
      </div>
    </main>
  );
}

// ── Main page ─────────────────────────────────────────────────────────────────

export default function RegisterPage() {
  const router = useRouter();
  const params = useParams<{ slug: string }>();
  const query = useSearchParams();
  const searchParams = useMemo(
    () => ({
      tierId: query.get('tierId') ?? undefined,
      qty: query.get('qty') ?? undefined,
      registrationId: query.get('registrationId') ?? undefined,
      eventId: query.get('eventId') ?? undefined,
      eventSlug: query.get('eventSlug') ?? undefined,
      eventName: query.get('eventName') ?? undefined,
      guest: query.get('guest') ?? undefined,
      partnerConsent: query.get('partnerConsent') ?? undefined,
    }),
    [query],
  );
  const { isAuthenticated, isHydrating, setAuth } = useAuthStore();

  const [event, setEvent] = useState<EventData | null>(null);
  const [pageLoading, setPageLoading] = useState(true);
  const [initialAttendees, setInitialAttendees] = useState<AttendeeFields[] | undefined>(undefined);
  const [initialNotes, setInitialNotes] = useState<string | undefined>(undefined);
  const [initialIsFree, setInitialIsFree] = useState<boolean | undefined>(undefined);
  const [initialTotal, setInitialTotal] = useState<number | undefined>(undefined);
  const [orderTier, setOrderTier] = useState<OrderTier | null>(null);
  // The event could not be loaded for an order that already exists: show a message, do not redirect.
  const [loadFailed, setLoadFailed] = useState(false);
  const unavailableTrackedRef = useRef(false);
  const [inclusionCheckoutStage, setInclusionCheckoutStage] = useState<'attendees' | 'addons'>('attendees');
  const [guestAccessToken, setGuestAccessToken] = useState<string | null>(null);
  const [showAccountActivation, setShowAccountActivation] = useState(false);
  const [freeGuestMode, setFreeGuestMode] = useState(false);
  const [paidGuestMode, setPaidGuestMode] = useState<'guest' | 'account' | null>(null);
  const [paidCheckoutStage, setPaidCheckoutStage] = useState<'details' | 'confirmation' | 'otp'>('details');
  const [intentError, setIntentError] = useState<string | null>(null);
  const [intentAttempt, setIntentAttempt] = useState(0);
  // 'limit' = too many unpaid holds from this connection (409); 'throttled' = too many requests (429).
  const [intentProblem, setIntentProblem] = useState<'limit' | 'throttled' | null>(null);
  const intentStartedRef = useRef(false);

  // Is this registration the logged-in account's? 'idle' until a login, a registration id in the
  // address and no guest token are all present. 404 means it belongs to someone else (checkout dead end).
  // 'unverified' = the check could not be completed (network, rate limit): offer Try again.
  const [ownership, setOwnership] = useState<'idle' | 'checking' | 'ok' | 'notyours' | 'unverified'>('idle');
  const ownershipCheckedRef = useRef<string | null>(null);
  const notOwnedTrackedRef = useRef(false);
  const [proofUploaded, setProofUploaded] = useState(false);
  // The existing order's state, for the details-first flow (details before payment).
  const [orderStatus, setOrderStatus] = useState<string | null>(null);
  const [orderDetailsDone, setOrderDetailsDone] = useState(false);
  const [orderHoldExpiresAt, setOrderHoldExpiresAt] = useState<string | null>(null);
  // The order's real total from the server (service fee included), for the summary strip.
  const [orderTotalPesos, setOrderTotalPesos] = useState<number | null>(null);
  // The guest read of an existing order failed (details-first shows "Try again", not a wrong screen).
  const [guestReadFailed, setGuestReadFailed] = useState(false);
  const [orderReference, setOrderReference] = useState('');
  // The order id whose read has finished (with or without a result), so "still reading" and
  // "there is nothing to read here" are never confused.
  const [readOrderId, setReadOrderId] = useState<string | null>(null);
  // The order id that has been read successfully: a later failed re-read keeps what is on screen.
  const loadedOrderIdRef = useRef<string | null>(null);

  // Holds attendee data collected by GuestWizard so RegistrationForm can pre-fill after OTP success.
  const pendingGuestData = useRef<{
    attendees: AttendeeFields[];
    notes: string;
    existingAccountDetected: boolean;
  } | null>(null);

  // Duplicate-registration check — only runs for users already authenticated on page load
  const [dupCheck, setDupCheck] = useState<'idle' | 'checking' | 'duplicate' | 'clear'>('idle');
  const dupCheckRanRef = useRef(false);

  // A missing or garbled ?qty= means one ticket (Math.max(1, NaN) would be NaN).
  const parsedQty = parseInt(searchParams.qty ?? '1', 10);
  const qty = Number.isFinite(parsedQty) ? Math.max(1, parsedQty) : 1;
  const existingRegistrationId = searchParams.registrationId;

  const handleOtpVerified = useCallback(
    (payload: OtpVerifiedPayload) => {
      pendingGuestData.current = {
        attendees: payload.attendees,
        notes: payload.notes,
        existingAccountDetected: payload.isExistingAccount,
      };
      setAuth(
        {
          id: payload.user.id,
          email: payload.user.email,
          firstName: payload.user.firstName ?? payload.attendees[0]?.firstName ?? '',
          lastName: payload.user.lastName ?? payload.attendees[0]?.lastName ?? '',
          isAdmin: payload.user.isAdmin,
          isVerified: payload.user.isVerified,
        },
        payload.accessToken,
        payload.refreshToken,
      );
    },
    [setAuth],
  );

  // ── Data loading ──────────────────────────────────────────────────────────

  const loadPage = useCallback(async () => {
    const baseUrl = process.env.NEXT_PUBLIC_API_URL || 'https://api.axontickets.online/api/v1';

    const eventFetch = fetch(`${baseUrl}/events/${params.slug}`)
      .then((r) => (r.ok ? r.json() : null));

    const scopedGuestToken =
      existingRegistrationId && searchParams.guest === '1'
        ? window.sessionStorage.getItem(`axon_guest_registration_${existingRegistrationId}`)
        : null;
    setGuestAccessToken(scopedGuestToken);
    const regFetch = existingRegistrationId
      ? scopedGuestToken
        ? api
            .get(`/registrations/guest/${existingRegistrationId}`, {
              headers: { 'x-registration-token': scopedGuestToken },
            })
            .then((r) => {
              setGuestReadFailed(false);
              return r.data?.data ?? r.data;
            })
            .catch(() => {
              setGuestReadFailed(true);
              return null;
            })
        : getAccessToken()
          ? (() => {
              // This request is also the ownership check: the effect below must not repeat it.
              ownershipCheckedRef.current = existingRegistrationId;
              setOwnership('checking');
              return api
                .get(`/registrations/${existingRegistrationId}`)
                .then((r) => {
                  setOwnership('ok');
                  return r.data?.data ?? r.data;
                })
                .catch(async (err: unknown) => {
                  // 404 = not on this account. It may be a guest order made with this same email:
                  // ask the server to attach it, then read it again. Otherwise "not yours".
                  if (readApiFailure(err).status !== 404) {
                    setOwnership('ok');
                    return null;
                  }
                  const claim = await claimGuestOrder(existingRegistrationId);
                  if (claim === 'claimed') {
                    try {
                      const again = await api.get(`/registrations/${existingRegistrationId}`);
                      setOwnership('ok');
                      return again.data?.data ?? again.data;
                    } catch {
                      setOwnership('unverified');
                      return null;
                    }
                  }
                  // A failed claim (network, rate limit) is not "not yours".
                  setOwnership(claim === 'failed' ? 'unverified' : 'notyours');
                  return null;
                });
            })()
          : Promise.resolve(null)
      : Promise.resolve(null);

    // A re-read of an order already on screen (the hold timer ran out) that fails changes
    // nothing, so what the buyer has typed is never thrown away.
    const isReRead = Boolean(existingRegistrationId) && loadedOrderIdRef.current === existingRegistrationId;
    try {
      const [eventJson, regData] = await Promise.all([eventFetch, regFetch]);
      if (isReRead && (!eventJson || !regData)) return;
      if (!eventJson) {
        if (existingRegistrationId) setLoadFailed(true);
        else router.replace(`/events/${params.slug}`);
        return;
      }
      setLoadFailed(false);
      setEvent(eventJson.data);
      setProofUploaded(Array.isArray(regData?.proofs) && regData.proofs.length > 0);
      setOrderTier(readOrderTier(regData));
      setOrderStatus(typeof regData?.status === 'string' ? regData.status : null);
      setOrderDetailsDone(Boolean(regData?.attendeesCompletedAt));
      setOrderHoldExpiresAt(typeof regData?.holdExpiresAt === 'string' ? regData.holdExpiresAt : null);
      setOrderTotalPesos(regData && Number.isFinite(Number(regData.total)) ? Number(regData.total) : null);
      setOrderReference(typeof regData?.referenceNumber === 'string' ? regData.referenceNumber : '');
      if (regData && existingRegistrationId) loadedOrderIdRef.current = existingRegistrationId;

      if (Array.isArray(regData?.attendees) && regData.attendees.length > 0) {
        const sorted = [...regData.attendees].sort(
          (a: { isLead: boolean }, b: { isLead: boolean }) => (b.isLead ? 1 : 0) - (a.isLead ? 1 : 0),
        );
        setInitialAttendees(
          sorted.map((a: {
            firstName: string; lastName: string; email: string; phone?: string | null;
            company?: string | null; jobTitle?: string | null; birthday?: string | null;
            gender?: string | null; city?: string | null;
          }) => ({
            firstName: a.firstName,
            lastName: a.lastName,
            email: a.email,
            phone: a.phone ?? '',
            company: a.company ?? '',
            jobTitle: a.jobTitle ?? '',
            birthday: a.birthday?.slice(0, 10) ?? '',
            gender: a.gender ?? '',
            city: a.city ?? '',
          })),
        );
        setInitialNotes(regData.notes ?? '');
        setInitialIsFree(regData.isFree ?? false);
        setInitialTotal(Number(regData.total ?? 0));
      }
    } catch {
      if (isReRead) return;
      if (existingRegistrationId) setLoadFailed(true);
      else router.replace(`/events/${params.slug}`);
    } finally {
      setReadOrderId(existingRegistrationId ?? null);
      setPageLoading(false);
    }
  }, [params.slug, existingRegistrationId, router, searchParams.guest]);

  useEffect(() => {
    if (!isHydrating) void loadPage();
  }, [isHydrating, loadPage]);

  // The page may load before the visitor logs in (the case in the production logs). Once there is a
  // login, a registration id in the address and no guest token, ask once whether it is this
  // account's before any form is shown. 404 = someone else's; any other failure: carry on.
  useEffect(() => {
    if (!isAuthenticated) {
      ownershipCheckedRef.current = null;
      setOwnership('idle');
      return;
    }
    if (isHydrating || !existingRegistrationId) return;
    const scopedGuestToken =
      searchParams.guest === '1'
        ? window.sessionStorage.getItem(`axon_guest_registration_${existingRegistrationId}`)
        : null;
    if (scopedGuestToken) return;
    if (ownershipCheckedRef.current === existingRegistrationId) return;
    ownershipCheckedRef.current = existingRegistrationId;
    setOwnership('checking');
    api
      .get(`/registrations/${existingRegistrationId}`)
      .then((r) => {
        const registration = r.data?.data ?? r.data;
        setProofUploaded(Array.isArray(registration?.proofs) && registration.proofs.length > 0);
        setOrderTier(readOrderTier(registration));
        setOwnership('ok');
      })
      .catch(async (err: unknown) => {
        if (readApiFailure(err).status !== 404) {
          setOwnership('ok');
          return;
        }
        // Same as on load: a guest order made with this account's email is attached, then read.
        const claim = await claimGuestOrder(existingRegistrationId);
        if (claim === 'failed') {
          setOwnership('unverified');
          return;
        }
        if (claim === 'claimed') {
          try {
            const again = await api.get(`/registrations/${existingRegistrationId}`);
            const registration = again.data?.data ?? again.data;
            setProofUploaded(Array.isArray(registration?.proofs) && registration.proofs.length > 0);
            setOrderTier(readOrderTier(registration));
            setOwnership('ok');
            return;
          } catch {
            setOwnership('unverified');
            return;
          }
        }
        setOwnership('notyours');
      });
  }, [isAuthenticated, isHydrating, existingRegistrationId, searchParams.guest]);

  useEffect(() => {
    if (ownership !== 'notyours' || !event || notOwnedTrackedRef.current) return;
    notOwnedTrackedRef.current = true;
    void trackInternalFunnelEvent({
      step: 'order_not_owned_seen',
      status: 'blocked',
      eventId: event.id,
      metadata: { where: 'register' },
    });
  }, [ownership, event]);

  // A registration that already exists could not reach the attendee-details step. Record why
  // (our own fields are fixed values only, never messages; the tracker adds the page address and referrer), once per page view, so this can never go unseen again.
  // The order was (or is being) read only for a signed-in buyer or a guest holding the order's
  // private token. A visitor with neither never had the order read, so we do not claim it is saved.
  const orderWasRead = isAuthenticated || Boolean(guestAccessToken);
  const tierLookupId = orderWasRead ? existingRegistrationId : undefined;
  // Signed in, but the ownership check has not started yet (one render after login/hydration).
  const ownershipPending =
    Boolean(existingRegistrationId) && isAuthenticated && !isHydrating && ownership === 'idle' && !guestAccessToken;
  const unavailableReason: 'tier_missing' | 'event_load_failed' | null =
    !existingRegistrationId || pageLoading || isHydrating
      ? null
      : loadFailed
        ? 'event_load_failed'
        : event &&
            orderWasRead &&
            !ownershipPending &&
            ownership !== 'checking' &&
            ownership !== 'notyours' &&
            ownership !== 'unverified' &&
            !resolveTier(event, tierLookupId, searchParams.tierId, orderTier, qty)
          ? 'tier_missing'
          : null;

  // An order named in the address that this tab cannot open: no private key here and not signed in
  // (for example it was paid inside the Facebook app and then opened in Safari). Decided from those
  // facts alone, before any form renders, so a buyer is never offered a new-order form for an order
  // that already exists. Spec: docs/specs/in-app-lost-order.md (change 2).
  // The details-first pilot keeps its own "isn't open in this browser" screen (awaitingGuestOrder).
  const detailsFirstGuestLink = Boolean(
    event && !event.isFree && event.guestDetailsFirst && searchParams.guest === '1',
  );
  const orderNotOpenHere = Boolean(
    existingRegistrationId &&
      readOrderId === existingRegistrationId &&
      !pageLoading &&
      !isHydrating &&
      !loadFailed &&
      !isAuthenticated &&
      !guestAccessToken &&
      !detailsFirstGuestLink,
  );
  const keyMissingTrackedRef = useRef(false);
  useEffect(() => {
    if (!orderNotOpenHere || keyMissingTrackedRef.current) return;
    keyMissingTrackedRef.current = true;
    void trackInternalFunnelEvent({
      step: 'details_step_unavailable',
      status: 'blocked',
      eventId: event?.id,
      metadata: { where: 'register', reason: 'key_missing', guestLink: searchParams.guest === '1' },
    });
  }, [orderNotOpenHere, event, searchParams.guest]);

  useEffect(() => {
    if (!unavailableReason || unavailableTrackedRef.current) return;
    unavailableTrackedRef.current = true;
    void trackInternalFunnelEvent({
      step: 'details_step_unavailable',
      status: 'blocked',
      eventId: event?.id,
      metadata: { where: 'register', reason: unavailableReason },
    });
  }, [unavailableReason, event]);

  // After authentication (either OTP path), check if this user already has an
  // active registration for this event. If so, redirect them to the event page
  // instead of showing the registration form. Skip when editing an existing
  // registration (existingRegistrationId is set).
  useEffect(() => {
    if (!isAuthenticated || !event || dupCheckRanRef.current || existingRegistrationId) return;
    dupCheckRanRef.current = true;
    setDupCheck('checking');
    api
      .get<{ data?: { hasRegistration: boolean }; hasRegistration?: boolean }>(
        `/registrations/check?eventId=${event.id}`,
      )
      .then((res) => {
        const hasReg = res.data?.data?.hasRegistration ?? res.data?.hasRegistration ?? false;
        if (hasReg) {
          setDupCheck('duplicate');
          setTimeout(() => router.replace(`/events/${event.slug}`), 3000);
        } else {
          setDupCheck('clear');
        }
      })
      .catch(() => {
        // Fail open — let them proceed; the server will reject on submit
        setDupCheck('clear');
      });
  }, [isAuthenticated, event, existingRegistrationId, router]);

  // Paid checkout starts with Payment & Proof. Free events intentionally retain
  // the existing attendee-first journey until their separate product decision.
  useEffect(() => {
    if (!event || existingRegistrationId || intentStartedRef.current) return;
    if (event.isFree) return;
    const selectedTierId = searchParams.tierId ?? event.tiers[0]?.id;
    const selectedTier = event.tiers.find((item) => item.id === selectedTierId);
    if (!selectedTier) return;
    const inclusionEnabledForTier = (event.optionalInclusions ?? []).some(
      (inclusion) =>
        !inclusion.eligibleTierIds?.length || inclusion.eligibleTierIds.includes(selectedTier.id),
    );
    // Inclusion-enabled events must collect attendees and add-ons before the
    // authoritative quote creates a registration. UAT payment-first remains
    // unchanged for events without add-ons.
    if (inclusionEnabledForTier) return;
    if (isAuthenticated && dupCheck !== 'clear') return;

    intentStartedRef.current = true;
    setIntentError(null);
    setIntentProblem(null);
    const startPaidCheckout = async () => {
      try {
        const partnerConsentValue = searchParams.partnerConsent === 'true';
        let renewedHold = false;

        if (!isAuthenticated) {
          // A guest's own earlier hold for this event: reuse it when the choice is the
          // same, give its seats back when it changed, and say so when it expired.
          const remembered = readRememberedHold(window.sessionStorage, event.id);
          if (remembered) {
            const rememberedToken = window.sessionStorage.getItem(`axon_guest_registration_${remembered.registrationId}`);
            const headers = rememberedToken ? { 'x-registration-token': rememberedToken } : undefined;
            const sameChoice = remembered.tierId === selectedTier.id && remembered.qty === qty;
            if (sameChoice && headers) {
              try {
                const existing = await api.get(`/registrations/guest/${remembered.registrationId}`, { headers });
                const body = existing.data?.data ?? existing.data;
                const deadline = body?.holdExpiresAt ? Date.parse(body.holdExpiresAt) : NaN;
                if (body?.status === 'pending_payment' && (!Number.isFinite(deadline) || deadline > Date.now())) {
                  // Details-first: back to the details unless they were already confirmed.
                  router.replace(
                    event.guestDetailsFirst && !body?.attendeesCompletedAt
                      ? `/events/${event.slug}/register?registrationId=${remembered.registrationId}&tierId=${encodeURIComponent(selectedTier.id)}&qty=${qty}&guest=1`
                      : `/events/${event.slug}/register/payment/${remembered.registrationId}`,
                  );
                  return;
                }
                renewedHold = true;
              } catch {
                // Could not read it (gone or opened elsewhere): start a fresh hold below.
              }
            } else if (headers) {
              // The guest changed tickets or quantity: release the old seats first.
              await api
                .post(`/registrations/guest/${remembered.registrationId}/cancel`, undefined, { headers })
                .catch(() => undefined);
            }
            forgetHold(window.sessionStorage, event.id);
          }
        }

        const response = isAuthenticated
          ? await api.post('/registrations', {
              eventId: event.id,
              tierId: selectedTier.id,
              attendeeCount: qty,
              accountConsent: true,
              partnerConsent: partnerConsentValue,
            })
          : await api.post('/registrations/guest-intent', {
              eventId: event.id,
              tierId: selectedTier.id,
              attendeeCount: qty,
              accountConsent: false,
              partnerConsent: partnerConsentValue,
            });
        const registration = response.data?.data ?? response.data;
        if (!isAuthenticated) {
          window.sessionStorage.setItem(
            `axon_guest_registration_${registration.id}`,
            registration.guestAccessToken,
          );
          rememberHold(window.sessionStorage, event.id, {
            registrationId: registration.id,
            tierId: selectedTier.id,
            qty,
          });
        }
        if (!isAuthenticated && event.guestDetailsFirst) {
          // Details-first (pilot): the seats are held; details and email come before payment.
          router.replace(
            `/events/${event.slug}/register?registrationId=${registration.id}&tierId=${encodeURIComponent(selectedTier.id)}&qty=${qty}&guest=1`,
          );
          return;
        }
        router.replace(
          `/events/${event.slug}/register/payment/${registration.id}${renewedHold ? '?renewed=1' : ''}`,
        );
      } catch (err: unknown) {
        const failure = readApiFailure(err);
        if (failure.code === 'GUEST_HOLD_LIMIT') {
          setIntentProblem('limit');
          return;
        }
        if (failure.status === 429) {
          setIntentProblem('throttled');
          return;
        }
        const message = failure.message ?? 'Secure checkout could not be started.';
        setIntentError(message);
      }
    };
    void startPaidCheckout();
  }, [dupCheck, event, existingRegistrationId, intentAttempt, isAuthenticated, qty, router, searchParams.partnerConsent, searchParams.tierId]);

  useEffect(() => {
    if (!event) return;
    trackPixelCustomEvent(
      'TicketSelection_Started',
      { event_id: event.id, event_name: event.title },
      `ticket-selection:${event.id}:${searchParams.tierId ?? ''}:${searchParams.qty ?? '1'}`,
    );
  }, [event, searchParams.tierId, searchParams.qty]);

  // ── Loading skeleton ───────────────────────────────────────────────────────

  if (!pageLoading && !isHydrating && loadFailed) {
    return <DetailsUnavailable slug={params.slug} organizer={null} />;
  }

  if (pageLoading || isHydrating || !event) {
    return (
      <main className="min-h-screen bg-gray-50 py-10">
        <div className="max-w-2xl mx-auto px-4 sm:px-6 space-y-4">
          {[1, 2].map((i) => (
            <div key={i} className="h-40 bg-white rounded-2xl border border-gray-200 animate-pulse" />
          ))}
        </div>
      </main>
    );
  }

  if (ownership === 'checking' || ownershipPending) {
    return (
      <main className="min-h-screen bg-gray-50 py-10">
        <div className="max-w-2xl mx-auto px-4 sm:px-6">
          <h1 className="sr-only">Your registration</h1>
          <ScreenSkeleton compact rows={3} />
          <p role="status" className="text-sm text-gray-600">Checking your registration…</p>
        </div>
      </main>
    );
  }

  if (ownership === 'notyours') {
    return (
      <main className="min-h-screen bg-gray-50 py-10">
        <div className="max-w-2xl mx-auto px-4 sm:px-6">
          <ReservationEndState
            variant="notyours"
            slug={event.slug}
            pageHeading
            organizer={
              event.organizerSlug && event.organizerName
                ? { name: event.organizerName, slug: event.organizerSlug }
                : null
            }
          />
        </div>
      </main>
    );
  }

  if (ownership === 'unverified') {
    return (
      <main className="min-h-screen bg-gray-50 py-10">
        <div className="max-w-2xl mx-auto px-4 sm:px-6">
          <h1 className="sr-only">Your registration</h1>
          <ErrorState
            title="We couldn't check your registration"
            message="Check your connection, wait a moment, then try again. If you already paid, don't pay again."
            action={
              <button type="button" onClick={() => window.location.reload()} className="axon-pill min-h-[44px] bg-primary text-xs text-white">
                Try again
              </button>
            }
          />
        </div>
      </main>
    );
  }

  // Before the tier lookup: the order could not be read here, so the address's tier may be hidden by
  // now and nothing about the order (tier, price) is known. Show only the event and the way back.
  if (orderNotOpenHere) {
    return (
      <main className="min-h-screen bg-gray-50 py-10">
        <div className="max-w-2xl mx-auto px-4 sm:px-6">
          <div className="mb-6">
            <h1 className="axon-display text-4xl">{event.title}</h1>
            <p className="text-sm text-gray-500 mt-1">{event.venue}</p>
          </div>
          <OrderNotOpenHere
            kind={searchParams.guest === '1' ? 'guest' : 'account'}
            slug={event.slug}
            organizer={
              event.organizerSlug && event.organizerName
                ? { name: event.organizerName, slug: event.organizerSlug }
                : null
            }
          />
        </div>
      </main>
    );
  }

  const tier = resolveTier(event, tierLookupId, searchParams.tierId, orderTier, qty);
  const subEvents: AgendaSubEvent[] = Array.isArray(event.agenda)
    ? event.agenda
        .filter((item) => item?.isSubEvent === true && typeof item.id === 'string' && item.id.trim() && typeof item.title === 'string' && item.title.trim())
        .map((item) => ({
          id: item.id!.trim(),
          title: item.title!.trim(),
          ...(item.time?.trim() ? { time: item.time.trim() } : {}),
        }))
    : [];

  if (!tier) {
    // An order that already exists is never sent away silently: say so, and say not to pay again.
    if (existingRegistrationId && orderWasRead) {
      return (
        <DetailsUnavailable
          slug={event.slug}
          organizer={event.organizerSlug && event.organizerName ? { name: event.organizerName, slug: event.organizerSlug } : null}
        />
      );
    }
    router.replace(`/events/${event.slug}`);
    return null;
  }

  const eligibleOptionalInclusions = (event.optionalInclusions ?? [])
    .filter((inclusion) =>
      !inclusion.eligibleTierIds?.length || inclusion.eligibleTierIds.includes(tier.id),
    )
    .map((inclusion) => ({
      ...inclusion,
      maxPerRegistration:
        inclusion.tierEligibility?.find((entry) => entry.tierId === tier.id)?.maxQuantityPerRegistration
        ?? inclusion.maxPerRegistration,
    }));
  const hasOptionalInclusions = !existingRegistrationId && eligibleOptionalInclusions.length > 0;

  // ── Shared RegistrationForm props ─────────────────────────────────────────

  const registrationFormProps = {
    eventId: event.id,
    eventSlug: event.slug,
    tierId: tier.id,
    tierName: tier.name,
    unitPrice: event.isFree ? 0 : tier.price,
    qty,
    platformFee: event.isFree ? 0 : event.platformFee ?? 50,
    paymentMethods: event.paymentMethods ?? null,
    bankName: event.bankName ?? null,
    bankAccountName: event.bankAccountName ?? null,
    bankAccountNumber: event.bankAccountNumber ?? null,
    paymentInstructions: event.paymentInstructions ?? null,
    subEvents,
    registrationId: existingRegistrationId,
    initialIsFree,
    eventType: event.eventType ?? 'standard',
    runningConfig: event.runningConfig ?? null,
    initialTotal,
    optionalInclusions: eligibleOptionalInclusions,
    onCheckoutStepChange: setInclusionCheckoutStage,
    initialPartnerConsent: searchParams.partnerConsent === 'true',
    proofUploaded,
    onOrderNotOwned: () => {
      // The form already sent the "confirm" tracking event for this block.
      notOwnedTrackedRef.current = true;
      setOwnership('notyours');
    },
  };
  const isPaidEvent = !event.isFree;
  const isLoggedInSinglePaidCheckout = Boolean(
    isPaidEvent && existingRegistrationId && isAuthenticated && qty === 1,
  );
  // Guest order recovery pilot: a guest gives details (and confirms the email) before paying.
  const guestDetailsFirst = Boolean(isPaidEvent && event.guestDetailsFirst && !isAuthenticated && !hasOptionalInclusions);
  // Where a guest's existing paid order belongs, decided from the order itself so it still holds
  // if the pilot is switched off while someone is half way through.
  const guestPaidOrder = Boolean(isPaidEvent && guestAccessToken && existingRegistrationId);
  const detailsFirstOrder = Boolean(
    guestDetailsFirst && guestPaidOrder && !proofUploaded && !orderDetailsDone && orderStatus === 'pending_payment',
  );
  const paymentHref = `/events/${event.slug}/register/payment/${existingRegistrationId ?? ''}`;
  let guestHandoff: { href: string; message: string; label: string } | null = null;
  if (guestPaidOrder && orderDetailsDone && (orderStatus === 'pending_approval' || orderStatus === 'verified')) {
    // Finished (for example after pressing Back): never ask for payment or details again.
    guestHandoff = {
      href: `/events/${event.slug}/register/complete?registrationId=${existingRegistrationId}&scenario=guest&reference=${encodeURIComponent(orderReference)}`,
      message: 'Opening your confirmation…',
      label: 'Go to the confirmation',
    };
  } else if (
    guestPaidOrder &&
    ((orderDetailsDone && ['pending_payment', 'cancelled', 'rejected'].includes(orderStatus ?? '')) ||
      (!proofUploaded && (orderStatus === 'cancelled' || (orderStatus === 'pending_payment' && !guestDetailsFirst))))
  ) {
    // Nothing to fill in here: the payment page decides what is next (pay, re-upload, ended).
    guestHandoff = { href: paymentHref, message: 'Taking you to the payment page…', label: 'Go to the payment page' };
  }
  // Details-first: the guest's order, before anything about it is known.
  const awaitingGuestOrder = Boolean(
    guestDetailsFirst && existingRegistrationId && searchParams.guest === '1' && orderStatus === null,
  );

  return (
    <main className="min-h-screen bg-gray-50 py-10">

      <div className="max-w-2xl mx-auto px-4 sm:px-6">
        <CheckoutStepper
          current={
            hasOptionalInclusions
              ? inclusionCheckoutStage === 'addons' ? 2 : 1
              : isLoggedInSinglePaidCheckout
                ? 2
                : guestDetailsFirst && !proofUploaded
                  ? 1
                  : isPaidEvent
                    ? paidCheckoutStage === 'details' ? 2 : 3
                    : 1
          }
          flow={
            isLoggedInSinglePaidCheckout
              ? 'paid-single'
              : guestDetailsFirst && !proofUploaded
                ? 'legacy'
                : isPaidEvent
                  ? 'paid-payment-first'
                  : 'legacy'
          }
          includesAddOns={hasOptionalInclusions}
        />

        <div className="mb-6">
          <a href={`/events/${event.slug}`} className="text-sm text-gray-500 hover:text-gray-700">
            ← Back to event
          </a>
          <h1 className="axon-display mt-3 text-4xl">{event.title}</h1>
          <p className="text-sm text-gray-500 mt-1">{event.venue}</p>
        </div>

        {existingRegistrationId && <StayInAppNote />}

        {/* Order summary strip */}
        <div className="mb-5 flex items-center justify-between rounded-lg border border-[#e4dcf4] bg-white p-4">
          <div className="text-sm">
            <span className="font-medium text-gray-900">{tier.name}</span>
            <span className="text-gray-500"> × {qty}</span>
          </div>
          <span className="text-sm font-semibold text-primary">
            {orderTotalPesos !== null
              ? orderTotalPesos === 0 ? 'Free' : `${formatPHP(orderTotalPesos)} total`
              : event.isFree || tier.price === 0 ? 'Free' : formatPHP(tier.price * qty)}
          </span>
        </div>
        {tier.inclusions && tier.inclusions.length > 0 && (
          <div className="mb-5 -mt-2">
            <p className="mb-2 text-[11px] font-bold uppercase tracking-[0.14em] text-emerald-700">Included benefits</p>
            <div className="flex flex-wrap gap-1.5">
            {tier.inclusions.map((item) => (
              <span key={item.id ?? item.label} className="rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700">
                {item.label}
              </span>
            ))}
            </div>
          </div>
        )}
        {hasOptionalInclusions && inclusionCheckoutStage === 'attendees' && (
          <div className="mb-5 rounded-xl border border-[#d8cdee] bg-[#faf8ff] px-4 py-3 text-sm text-[#4f416c]">
            <span className="font-semibold text-[#1a0533]">Optional add-ons are available.</span>{' '}
            Choose variants for each attendee after completing their details.
          </div>
        )}

        {!existingRegistrationId && isPaidEvent && !hasOptionalInclusions ? (
          <div className={intentProblem ? undefined : 'rounded-2xl border border-gray-200 bg-white p-6 text-center'}>
            {intentProblem ? (
              <ReservationEndState
                variant={intentProblem}
                slug={event.slug}
                onRetry={
                  intentProblem === 'throttled'
                    ? () => {
                        intentStartedRef.current = false;
                        setIntentProblem(null);
                        setIntentAttempt((attempt) => attempt + 1);
                      }
                    : undefined
                }
              />
            ) : intentError ? (
              <>
                <p role="alert" className="text-sm text-red-700">{intentError}</p>
                <button
                  type="button"
                  onClick={() => {
                    intentStartedRef.current = false;
                    setIntentError(null);
                    setIntentAttempt((attempt) => attempt + 1);
                  }}
                  className="mt-4 rounded-xl bg-primary px-5 py-3 text-sm font-semibold text-white"
                >
                  Try again
                </button>
              </>
            ) : (
              <div className="flex items-center justify-center gap-2 text-sm text-gray-600">
                <Spinner /> {guestDetailsFirst ? 'Holding your seats…' : 'Preparing secure payment…'}
              </div>
            )}
          </div>
        ) : awaitingGuestOrder ? (
          readOrderId === existingRegistrationId && !guestAccessToken ? (
            // The private key to this order lives only in the browser that started it.
            <div data-testid="guest-order-elsewhere">
              <ErrorState
                title="This reservation isn't open in this browser"
                message="It opens in the browser where you started it. If you already entered your details, use the payment link we emailed you. If you haven't paid, you can start again from the event page. If you already paid, don't pay again."
                action={
                  <Link href={`/events/${event.slug}`} className="axon-pill min-h-[44px] bg-primary text-xs text-white">
                    Back to event
                  </Link>
                }
              />
            </div>
          ) : guestReadFailed ? (
            <ErrorState
              title="We couldn't open your reservation"
              message="Check your connection and try again. Your seats are still held."
              action={
                <button
                  type="button"
                  onClick={() => {
                    setGuestReadFailed(false);
                    void loadPage();
                  }}
                  className="axon-pill min-h-[44px] bg-primary text-xs text-white"
                >
                  Try again
                </button>
              }
            />
          ) : (
            <div>
              <ScreenSkeleton compact rows={3} />
              <p role="status" className="mt-2 text-sm text-gray-600">Opening your reservation…</p>
            </div>
          )
        ) : guestHandoff ? (
          <SlowHandoff redirect message={guestHandoff.message} continueHref={guestHandoff.href} continueLabel={guestHandoff.label} />
        ) : detailsFirstOrder ? (
          <div className="space-y-4">
            <HoldBanner
              deadlineIso={orderHoldExpiresAt}
              onExpired={() => {
                // Ask the server (it may hold the seats a few minutes longer); a released hold
                // then goes to the payment page, which explains what is still possible.
                void loadPage();
              }}
            />
            <RegistrationForm
              {...registrationFormProps}
              initialAttendees={initialAttendees}
              initialNotes={initialNotes}
              guestAccessToken={guestAccessToken ?? undefined}
              checkoutMode="guest"
              detailsFirst
              onCheckoutStageChange={setPaidCheckoutStage}
            />
          </div>
        ) : guestAccessToken && existingRegistrationId ? (
          !isPaidEvent ? (
            <RegistrationForm
              {...registrationFormProps}
              initialAttendees={initialAttendees}
              initialNotes={initialNotes}
              guestAccessToken={guestAccessToken}
              checkoutMode="guest"
            />
          ) : paidGuestMode ? (
            <RegistrationForm
              {...registrationFormProps}
              initialAttendees={initialAttendees}
              initialNotes={initialNotes}
              guestAccessToken={guestAccessToken}
              checkoutMode={paidGuestMode}
              onCheckoutStageChange={setPaidCheckoutStage}
            />
          ) : (
            <PaidGuestIdentityChoice
              onContinueAsGuest={() => setPaidGuestMode('guest')}
              onUseAccount={() => setPaidGuestMode('account')}
            />
          )
        ) : isAuthenticated ? (
          existingRegistrationId ? (
            <RegistrationForm
              {...registrationFormProps}
              initialAttendees={pendingGuestData.current?.attendees ?? initialAttendees}
              initialNotes={pendingGuestData.current?.notes ?? initialNotes}
              existingAccountDetected={pendingGuestData.current?.existingAccountDetected ?? false}
              checkoutMode={isPaidEvent ? 'authenticated' : undefined}
              onCheckoutStageChange={setPaidCheckoutStage}
            />
          ) : dupCheck === 'duplicate' ? (
            <div className="rounded-2xl border border-red-200 bg-red-50 p-5 flex items-start gap-3">
              <svg className="mt-0.5 h-5 w-5 shrink-0 text-red-500" viewBox="0 0 20 20" fill="currentColor">
                <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clipRule="evenodd" />
              </svg>
              <div>
                <p className="font-semibold text-red-900">You&apos;re already registered for this event</p>
                <p className="mt-0.5 text-sm text-red-700">
                  You have an active registration. Redirecting you back to the event page…
                </p>
              </div>
            </div>
          ) : dupCheck === 'idle' || dupCheck === 'checking' ? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-gray-500">
              <svg className="animate-spin w-4 h-4" viewBox="0 0 24 24" fill="none">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
              </svg>
              Checking your registration status…
            </div>
          ) : (
            <RegistrationForm
              {...registrationFormProps}
              initialAttendees={pendingGuestData.current?.attendees ?? initialAttendees}
              initialNotes={pendingGuestData.current?.notes ?? initialNotes}
              existingAccountDetected={pendingGuestData.current?.existingAccountDetected ?? false}
              checkoutMode={isPaidEvent && existingRegistrationId ? 'authenticated' : undefined}
              onCheckoutStageChange={setPaidCheckoutStage}
            />
          )
        ) : (
          hasOptionalInclusions ? (
            <GuestWizard
              event={event}
              tier={tier}
              qty={qty}
              onOtpVerified={handleOtpVerified}
              skipGate
            />
          ) : showAccountActivation ? (
            <GuestWizard
              event={event}
              tier={tier}
              qty={qty}
              onOtpVerified={handleOtpVerified}
              skipGate
            />
          ) : freeGuestMode ? (
            <RegistrationForm
              {...registrationFormProps}
              checkoutMode="guest"
              guestCheckout
            />
          ) : (
            <GuestAccessChoice
              onContinueAsGuest={() => setFreeGuestMode(true)}
              onActivateAccount={() => setShowAccountActivation(true)}
            />
          )
        )}
      </div>
    </main>
  );
}
