'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { formatPHP } from '@axon-tickets/utils';
import { trackPixelCustomEvent } from '@/lib/metaPixel';
import { trackInternalFunnelEvent } from '@/lib/funnel';
import type { EventOptionalInclusion } from '@axon-tickets/types';
import { orderTotal } from '@/lib/orderTotal';

/** Privacy: keep first letter of each word, mask the rest. "Ian Uriarte" -> "I•• U••••••" */
function maskAccountName(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (w.length <= 1 ? w : w[0] + '•'.repeat(Math.max(1, w.length - 1))))
    .join(' ');
}

/** Privacy: keep last 4 digits of an account/phone number. "09254626315" -> "•••••••6315" */
function maskAccountNumber(num: string): string {
  const digits = num.replace(/\D/g, '');
  if (digits.length <= 4) return num;
  return '•'.repeat(digits.length - 4) + digits.slice(-4);
}

interface Tier {
  id: string;
  name: string;
  price: number;
  /** Server-computed service fee for one order of this tier (same rule as checkout). */
  orderFee?: number;
  inclusions?: Array<{ id?: string; label: string; stubEnabled?: boolean; sortOrder?: number }>;
  availableQuantity: number;
  totalQuantity: number;
  maxPerOrder: number;
  saleStartsAt?: string | null;
  saleEndsAt?: string | null;
}

interface Props {
  eventId: string;
  eventTitle: string;
  eventSlug: string;
  tiers: Tier[];
  optionalInclusions?: EventOptionalInclusion[];
  bankName: string | null;
  gcashNumber: string | null;
  paymentMethods?: Array<{
    type: string;
    name?: string;
    accountName?: string;
    accountNumber?: string;
    qrImageUrl?: string;
  }> | null;
  disabled?: boolean;
  /** Guest order recovery pilot: this visitor enters details before paying. */
  detailsFirst?: boolean;
}

export default function RegistrationPanel({
  eventId,
  eventTitle,
  eventSlug,
  tiers,
  optionalInclusions = [],
  bankName,
  gcashNumber,
  paymentMethods,
  disabled = false,
  detailsFirst = false,
}: Props) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const availableTiers = tiers.filter((t) => t.availableQuantity > 0);
  const [selectedId, setSelectedId] = useState<string>(availableTiers[0]?.id ?? '');
  const [qty, setQty] = useState(1);
  const [partnerConsent, setPartnerConsent] = useState(false);

  const selected = tiers.find((t) => t.id === selectedId);
  const maxQty = Math.min(selected?.maxPerOrder ?? 10, selected?.availableQuantity ?? 0);
  const price = selected ? orderTotal({ unitPrice: selected.price, qty, orderFee: selected.orderFee }) : null;
  const paidOrder = Boolean(price && ((price.total ?? price.subtotal) > 0 || (selected?.price ?? 0) > 0));
  const hasAddOns = optionalInclusions.length > 0;
  // Details-first never applies to add-on events (their checkout already starts with attendees).
  const showDetailsFirst = detailsFirst && !hasAddOns;
  // What happens after the button, in the order it really happens for this visitor.
  const howItWorks = hasAddOns
    ? 'How it works: enter the attendee details and choose any add-ons, then pay and upload your payment screenshot. Payment details are shown at the payment step.'
    : showDetailsFirst
      ? 'How it works: enter your details and confirm your email, then pay within 60 minutes and upload your payment screenshot. Payment details are shown on the next step.'
      : 'How it works: you reserve your seats and see the payment details on the next step, pay and upload your screenshot, then enter the attendee details.';

  const handleRegister = () => {
    if (!selectedId) return;

    const nextUrl = `/events/${eventSlug}/register?tierId=${selectedId}&qty=${qty}&eventId=${encodeURIComponent(eventId)}&eventSlug=${encodeURIComponent(eventSlug)}&eventName=${encodeURIComponent(eventTitle)}&partnerConsent=true`;

    trackPixelCustomEvent(
      'RegisterCTA_Clicked',
      {
        event_id: eventId,
        event_name: eventTitle,
        event_slug: eventSlug,
      },
      `register-cta:${eventId}:${selectedId}:${qty}`,
    );

    void trackInternalFunnelEvent({
      eventId,
      step: 'register_cta_clicked',
      status: 'success',
      metadata: {
        eventSlug,
        eventTitle,
        tierId: selectedId,
        qty,
        returnUrl: nextUrl,
      },
    });

    startTransition(() => {
      router.push(nextUrl);
    });
  };

  if (tiers.length === 0) {
    return (
      <div className="sticky top-24 rounded-lg border border-[#e4dcf4] bg-white p-6">
        <p className="text-sm text-gray-500 text-center">No ticket tiers available yet.</p>
      </div>
    );
  }

  return (
    <div className="sticky top-24 space-y-4 rounded-lg border border-[#e4dcf4] bg-white p-5" aria-labelledby="ticket-panel-title">
      <h2 id="ticket-panel-title" className="axon-label text-sm text-[#1a0533]">Select Tickets</h2>

      {optionalInclusions.length > 0 && (
        <div className="rounded-xl border border-[#d8cdee] bg-[#faf8ff] px-3 py-3">
          <p className="text-xs font-bold text-[#1a0533]">Optional add-ons available</p>
          <p className="mt-1 text-xs leading-5 text-[#6b5b8a]">Choose add-ons for each attendee during registration. Admission prices shown below do not include add-ons.</p>
        </div>
      )}

      {/* Tier picker */}
      <div className="space-y-2">
        {tiers.map((tier) => {
          const soldOut = tier.availableQuantity === 0;
          return (
            <button
              key={tier.id}
              type="button"
              disabled={soldOut || disabled}
              onClick={() => { setSelectedId(tier.id); setQty(1); }}
              className={`min-h-[64px] w-full rounded-lg border p-3 text-left transition-colors ${
                selectedId === tier.id
                  ? 'border-primary bg-violet-50'
                  : soldOut || disabled
                  ? 'border-gray-200 bg-gray-50 opacity-50 cursor-not-allowed'
                  : 'border-gray-200 hover:border-primary'
              }`}
            >
              <div className="flex justify-between items-center">
                <span className="font-medium text-sm text-gray-900">{tier.name}</span>
                <span className="text-sm font-semibold text-primary">
                  {tier.price === 0 ? 'Free' : formatPHP(tier.price)}
                </span>
              </div>
              <p className="text-xs text-gray-400 mt-0.5">
                {soldOut ? 'Sold out' : `${tier.availableQuantity} slots left`}
              </p>
              {tier.inclusions && tier.inclusions.length > 0 && (
                <div className="mt-2">
                  <p className="mb-1 text-[10px] font-bold uppercase tracking-wide text-emerald-700">Included benefits</p>
                  <div className="flex flex-wrap gap-1.5">
                  {tier.inclusions.map((item) => (
                    <span key={item.id ?? item.label} className="rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
                      {item.label}
                    </span>
                  ))}
                  </div>
                </div>
              )}
            </button>
          );
        })}
      </div>

      {/* Quantity — hidden when tier only allows 1 per transaction */}
      {selected && !disabled && maxQty > 1 && (
        <div className="flex items-center gap-3">
          <span className="text-sm text-gray-600">Attendees</span>
          <div className="flex items-center gap-2 ml-auto">
            <button
              type="button"
              onClick={() => setQty((q) => Math.max(1, q - 1))}
              className="flex h-11 w-11 items-center justify-center rounded-full border border-[#d8cdee] text-[#6b5b8a] hover:border-primary"
              aria-label="Decrease ticket quantity"
            >
              −
            </button>
            <span className="w-6 text-center font-medium">{qty}</span>
            <button
              type="button"
              onClick={() => setQty((q) => Math.min(maxQty, q + 1))}
              className="flex h-11 w-11 items-center justify-center rounded-full border border-[#d8cdee] text-[#6b5b8a] hover:border-primary"
              aria-label="Increase ticket quantity"
            >
              +
            </button>
          </div>
        </div>
      )}

      {/* Running total: the same amount the payment page asks for (service fee included). */}
      {selected && price && !disabled && qty > 0 && (
        <div className="rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-sm space-y-1.5" data-testid="order-total">
          <div className="flex justify-between text-gray-600">
            <span>{selected.name}</span>
            <span>{selected.price === 0 ? 'Free' : formatPHP(selected.price)}</span>
          </div>
          {qty > 1 && (
            <div className="flex justify-between text-gray-500 text-xs">
              <span>Quantity</span>
              <span>× {qty}</span>
            </div>
          )}
          {price.fee !== null && price.fee > 0 && (
            <div className="flex justify-between text-gray-600" data-testid="order-total-fee">
              <span>Service fee <span className="text-xs text-gray-600">(once per order)</span></span>
              <span>{formatPHP(price.fee)}</span>
            </div>
          )}
          {price.total === null ? (
            <div className="flex justify-between font-semibold text-gray-900 border-t border-gray-200 pt-2">
              <span>Tickets</span>
              <span className="text-primary">{paidOrder ? formatPHP(price.subtotal) : 'Free'}</span>
            </div>
          ) : (
            <div className="flex justify-between font-semibold text-gray-900 border-t border-gray-200 pt-2">
              <span>{hasAddOns ? 'Total before add-ons' : 'Total to pay'}</span>
              <span className="text-primary" data-testid="order-total-amount">
                {price.total > 0 ? formatPHP(price.total) : 'Free'}
              </span>
            </div>
          )}
          {price.total === null && paidOrder && (
            <p className="text-xs text-gray-600">A service fee is added on the next step.</p>
          )}
        </div>
      )}

      {/* Group booking — single-receipt policy notice */}
      {selected && !disabled && qty > 1 && (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-3">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
          >
            <path d="M14 2H6a2 2 0 0 0-2 2v16l3-2 2 2 2-2 2 2 2-2 3 2V4a2 2 0 0 0-2-2z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
          <div>
            <p className="text-xs font-semibold text-amber-800">One receipt covers all attendees</p>
            <p className="mt-0.5 text-xs text-amber-700 leading-relaxed">
              Pay the full amount in a single transfer and upload{' '}
              <span className="font-semibold">one receipt only</span>. Multiple receipts per registration are not accepted.
            </p>
          </div>
        </div>
      )}

      {/* Payment methods — grouped by type, names only */}
      {paymentMethods && paymentMethods.length > 0 && (() => {
        const eWallets = paymentMethods.filter((pm) => pm.type !== 'bank' && pm.name);
        const bankMethods = paymentMethods.filter((pm) => pm.type === 'bank' && pm.name);
        return (
          <div className="space-y-2">
            <p className="font-semibold text-gray-800 text-sm">Payment Options</p>
            <div className="bg-violet-50 rounded-xl p-3 space-y-2.5">
              {eWallets.length > 0 && (
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="shrink-0 text-xs font-bold px-2 py-0.5 rounded-full bg-green-100 text-green-700">
                    E-Wallet
                  </span>
                  {eWallets.map((pm, i) => (
                    <span key={i} className="text-xs font-medium text-gray-800 bg-white border border-gray-200 px-2 py-0.5 rounded-full">
                      {pm.name}
                    </span>
                  ))}
                </div>
              )}
              {bankMethods.length > 0 && (
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="shrink-0 text-xs font-bold px-2 py-0.5 rounded-full bg-blue-100 text-blue-700">
                    Bank Transfer
                  </span>
                  {bankMethods.map((pm, i) => (
                    <span key={i} className="text-xs font-medium text-gray-800 bg-white border border-gray-200 px-2 py-0.5 rounded-full">
                      {pm.name}
                    </span>
                  ))}
                </div>
              )}
            </div>
            {paidOrder && <p className="text-xs leading-5 text-[#756a92]" data-testid="how-it-works">{howItWorks}</p>}
          </div>
        );
      })()}

      {/* Legacy flat fields fallback for old events */}
      {(!paymentMethods || paymentMethods.length === 0) && (bankName || gcashNumber) && (
        <div className="bg-violet-50 rounded-xl p-3 text-xs text-gray-600 space-y-1">
          <p className="font-semibold text-gray-800 text-sm">Payment via bank transfer</p>
          {bankName && <p>{bankName}</p>}
          {gcashNumber && <p>GCash: {gcashNumber}</p>}
          {paidOrder && <p className="text-[#756a92]" data-testid="how-it-works">{howItWorks}</p>}
        </div>
      )}

      {/* Partner data-sharing consent — required before proceeding */}
      <label className="flex items-start gap-3 cursor-pointer select-none">
        <input
          type="checkbox"
          checked={partnerConsent}
          onChange={(e) => setPartnerConsent(e.target.checked)}
          className="mt-0.5 h-4 w-4 shrink-0 rounded border-gray-300 text-primary focus:ring-primary"
        />
        <span className="text-xs text-gray-600 leading-snug">
          I consent to having my registration information shared with{' '}
          <span className="font-medium text-gray-800">event partners and sponsors</span>{' '}
          for purposes related to this event. <span className="text-red-500">*</span>
        </span>
      </label>

      <button
        type="button"
        disabled={!selectedId || disabled || maxQty === 0 || isPending || !partnerConsent}
        onClick={handleRegister}
        className="axon-pill w-full bg-primary text-xs text-white hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-50"
      >
        {isPending && (
          <svg className="animate-spin -ml-1 mr-2 h-4 w-4" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
          </svg>
        )}
        {isPending
          ? 'Loading…'
          : disabled
            ? 'Unavailable'
            : !paidOrder
              ? 'Register Free'
              : showDetailsFirst
                ? 'Continue to your details'
                : 'Proceed to Payment'}
      </button>
    </div>
  );
}
