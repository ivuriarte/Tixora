/**
 * Guest order recovery emails: the rejection email says what to do for the actual reason and
 * how a guest opens the order; the details-first and ownership-link emails are fixed templates
 * that escape everything that came from a person.
 */
import { EmailService } from './email.service';

function build() {
  const config = { get: jest.fn(() => undefined) }; // SMTP off: nothing leaves the test
  const service = new EmailService(config as never, {} as never);
  const sent: Array<{ to: string; subject: string; html: string }> = [];
  jest.spyOn(service, 'send').mockImplementation(async (to: string, subject: string, html: string) => {
    sent.push({ to, subject, html });
  });
  jest
    .spyOn(service as unknown as { sendWithRetry: (...args: unknown[]) => Promise<boolean> }, 'sendWithRetry')
    .mockImplementation(async (...args: unknown[]) => {
      const [to, subject, html] = args as [string, string, string];
      sent.push({ to, subject, html });
      return true;
    });
  return { service, sent };
}

describe('sendRejectionEmail', () => {
  it('for an amount problem, gives the total and asks for the difference (not a clearer picture)', async () => {
    const { service, sent } = build();
    await service.sendRejectionEmail('buyer@example.com', 'Pat', 'AXN-2026-AAAAA', 'Sample Event', 'Amount does not match', 'https://axontickets.online/registrations/r1', { total: 550 });
    const html = sent[0].html;
    expect(html).toContain('₱550');
    expect(html).toContain('send the remaining amount');
    expect(html).toContain('AXN-2026-AAAAA');
    expect(html).not.toContain('clearer screenshot');
    expect(html).toContain('You do not need to register again');
  });

  it('for an unreadable proof, still asks for a clearer screenshot', async () => {
    const { service, sent } = build();
    await service.sendRejectionEmail('buyer@example.com', 'Pat', 'AXN-2026-AAAAA', 'Sample Event', 'Proof is unreadable / blurry', 'https://x', { total: 550 });
    expect(sent[0].html).toContain('clearer screenshot');
  });

  it('tells a guest to sign in with the order email, and says nothing of it to an account holder', async () => {
    const guest = build();
    await guest.service.sendRejectionEmail('buyer@example.com', 'Pat', 'R', 'E', 'Other', 'https://x', { signInEmail: 'buyer@example.com' });
    expect(guest.sent[0].html).toContain('sign in with buyer@example.com');

    const member = build();
    await member.service.sendRejectionEmail('buyer@example.com', 'Pat', 'R', 'E', 'Other', 'https://x', {});
    expect(member.sent[0].html).not.toContain('sign in with');
  });

  it('escapes the event title, name and reason', async () => {
    const { service, sent } = build();
    await service.sendRejectionEmail('b@example.com', '<b>Pat</b>', 'R', '<script>x</script>', '<img src=x>', 'https://x');
    expect(sent[0].html).not.toContain('<script>');
    expect(sent[0].html).not.toContain('<img src=x>');
    expect(sent[0].html).not.toContain('<b>Pat</b>');
  });
});

describe('sendGuestDetailsSavedEmail', () => {
  it('links back to the payment page and states the deadline and the deletion rule', async () => {
    const { service, sent } = build();
    const ok = await service.sendGuestDetailsSavedEmail('buyer@example.com', {
      eventTitle: 'Sample <Event>',
      referenceNumber: 'AXN-2026-PILOT',
      resumeUrl: 'https://axontickets.online/events/sample/register/resume#t=v1.abc',
      holdExpiresAt: new Date('2026-11-29T11:00:00.000Z'),
    });
    expect(ok).toBe(true);
    const html = sent[0].html;
    expect(html).toContain('resume#t=v1.abc');
    expect(html).toContain('AXN-2026-PILOT');
    expect(html).toContain('Sun, Nov 29, 2026 · 7:00 PM');
    expect(html).toContain('within 72 hours');
    expect(html).toContain('Sample &lt;Event&gt;');
  });
});

describe('sendOwnershipLinkEmail', () => {
  it('names the address to sign in with and the expiry', async () => {
    const { service, sent } = build();
    await service.sendOwnershipLinkEmail('buyer@example.com', {
      eventTitle: 'Sample Event',
      referenceNumber: 'AXN-2026-LINK1',
      claimUrl: 'https://axontickets.online/claim-order#t=abc',
      expiresInHours: 72,
    });
    const html = sent[0].html;
    expect(html).toContain('claim-order#t=abc');
    expect(html).toContain('sign in with <strong>buyer@example.com</strong>');
    expect(html).toContain('expires in 72 hours');
  });
});
