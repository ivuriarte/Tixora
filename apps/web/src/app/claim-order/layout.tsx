import type { Metadata } from 'next';

// A private, token-bearing page (the organizer's one-time ownership link): never indexed, and
// it sends no referrer. Matching response headers are set in next.config.mjs.
export const metadata: Metadata = {
  title: 'Open your order | Axon Tickets',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

export default function ClaimOrderLayout({ children }: { children: React.ReactNode }) {
  return children;
}
