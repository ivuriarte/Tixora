/**
 * Login codes must never reach the server logs. The code sits in the email subject, so no
 * log line written while sending it may carry the subject.
 */
import { Logger } from '@nestjs/common';
import { EmailService } from './email.service';

const CODE = '483920';

function build(sendMail?: jest.Mock) {
  const config = { get: jest.fn(() => undefined) }; // SMTP off: nothing leaves the test
  const service = new EmailService(config as never, {} as never);
  if (sendMail) (service as unknown as { transporter: unknown }).transporter = { sendMail };
  return service;
}

describe('login code emails and the logs', () => {
  let lines: unknown[];

  beforeEach(() => {
    lines = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        lines.push(args);
      });
    }
  });

  afterEach(() => jest.restoreAllMocks());

  const expectLoggedWithoutCode = () => {
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.stringify(lines)).not.toContain(CODE);
  };

  it('keeps the code out of the log when the email is sent', async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: 'm1' });

    await expect(build(sendMail).sendOtpEmail('buyer@example.com', CODE)).resolves.toBe(true);

    expect(sendMail.mock.calls[0][0].subject).toBe(`${CODE} is your Axon Tickets code`);
    expectLoggedWithoutCode();
  });

  it('keeps the code out of the log when every attempt fails', async () => {
    const sendMail = jest.fn().mockRejectedValue(new Error('connection refused'));

    await expect(build(sendMail).sendOtpEmail('buyer@example.com', CODE)).resolves.toBe(false);

    expect(sendMail).toHaveBeenCalledTimes(2);
    expectLoggedWithoutCode();
  });

  it('keeps the code out of the log when email is switched off', async () => {
    lines = [];

    await expect(build().sendOtpEmail('buyer@example.com', CODE)).resolves.toBe(false);

    expectLoggedWithoutCode();
  });
});
