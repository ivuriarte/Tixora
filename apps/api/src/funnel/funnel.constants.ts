export const FUNNEL_STEPS = [
  'event_page_viewed',
  'register_cta_clicked',
  'email_submitted',
  'otp_send_requested',
  'otp_sent',
  'otp_send_failed',
  'otp_verified',
  'otp_verification_failed',
  'profile_started',
  'profile_completed',
  'ticket_selection_started',
  'payment_started',
  'payment_submitted',
  'registration_submitted_for_review',
  'ticket_issued',
  // Guest checkout hold (payloads carry no email, token or registration id).
  'hold_email_saved',
  'hold_resumed',
  'hold_expired_seen',
  'hold_cancelled',
  // Checkout confirm step and blocked registrations. Our own metadata fields are a fixed
  // shape: mode, httpStatus, code (fixed list, never an error message), where.
  'details_confirm_started',
  'details_confirm_succeeded',
  'details_confirm_failed',
  'order_not_owned_seen',
  // A paid registration could not reach the attendee-details form (the buyer is shown a message
  // instead of being sent away). The web sends fixed fields of its own: where, and reason
  // ('tier_missing' | 'event_load_failed' | 'key_missing'); with 'key_missing' (the order is not
  // open in this tab and nobody is signed in) also guestLink (boolean). The tracker also stores
  // the page address and referrer.
  // Nothing on this public endpoint enforces that shape; read the metadata as untrusted.
  'details_step_unavailable',
] as const;

export const FUNNEL_STATUSES = [
  'started',
  'success',
  'failed',
  'abandoned',
  'blocked',
] as const;

export type FunnelStep = (typeof FUNNEL_STEPS)[number];
export type FunnelStatus = (typeof FUNNEL_STATUSES)[number];
