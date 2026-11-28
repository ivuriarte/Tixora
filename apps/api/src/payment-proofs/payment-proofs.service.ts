import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { UploadService } from '../upload/upload.service';
import { AuditService } from '../audit/audit.service';
import { FunnelService } from '../funnel/funnel.service';
import { createHash, timingSafeEqual } from 'crypto';
import { OptionalInclusionsService } from '../optional-inclusions/optional-inclusions.service';
import { ConfigService } from '@nestjs/config';
import { EmailService } from '../email/email.service';
import { takeSeatsTx } from '../common/seats/seat-capacity';
import {
  latePaymentWindowOpen,
  readLatePaymentFacts,
} from '../registrations/guest-order-recovery';

/** Same answer as before for a reservation that ended and cannot take a proof any more. */
const holdExpiredError = () =>
  new BadRequestException({
    message: 'This reservation expired or was cancelled. Please start again.',
    code: 'HOLD_EXPIRED',
  });

@Injectable()
export class PaymentProofsService {
  private readonly logger = new Logger(PaymentProofsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly upload: UploadService,
    private readonly audit: AuditService,
    private readonly funnel: FunnelService,
    @Optional() private readonly optionalInclusions?: OptionalInclusionsService,
    @Optional() private readonly email?: EmailService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /** A released hold within the retention window can still take a (late) payment proof. */
  private async latePaymentOpen(registrationId: string, client: unknown = this.prisma): Promise<boolean> {
    const facts = await readLatePaymentFacts(client as any, registrationId);
    if (!facts) return false;
    const hours = this.config?.get<number>('guestHold.unpaidRetentionHours') ?? 72;
    return latePaymentWindowOpen(facts, hours);
  }

  /**
   * Late payment, re-checked under the registration row lock: the window (the 72 h cleanup may
   * have just deleted the details), the sale window and event, and no newer active order for the
   * same attendee emails (the buyer may have started again). Throws a plain error when refused.
   */
  private async assertLatePaymentStillValidTx(tx: Prisma.TransactionClient, registrationId: string) {
    if (!(await this.latePaymentOpen(registrationId, tx))) throw holdExpiredError();
    const order = await tx.registration.findUnique({
      where: { id: registrationId },
      select: {
        eventId: true,
        tier: { select: { saleEndsAt: true } },
        event: { select: { status: true, startsAt: true } },
        attendees: { select: { email: true } },
      },
    });
    const now = new Date();
    if (
      !order ||
      (order.tier?.saleEndsAt && order.tier.saleEndsAt.getTime() < now.getTime()) ||
      !['on_sale', 'sold_out'].includes(String(order.event.status)) ||
      order.event.startsAt.getTime() < now.getTime()
    ) {
      throw new BadRequestException({
        message:
          'Sales for these tickets have closed, so this order can no longer be reopened. If you already paid, please message the organizer with your reference number and payment receipt.',
        code: 'HOLD_EXPIRED',
      });
    }
    const emails = [...new Set(order.attendees.map((a) => a.email?.trim().toLowerCase()).filter((e): e is string => Boolean(e)))];
    if (emails.length > 0) {
      const newer = await tx.registration.findFirst({
        where: {
          id: { not: registrationId },
          eventId: order.eventId,
          status: { in: ['pending_payment', 'proof_submitted', 'pending_approval', 'verified'] },
          attendees: { some: { email: { in: emails } } },
        },
        select: { id: true },
      });
      if (newer) {
        throw new BadRequestException({
          message:
            'You already have a newer order for this event, so this one cannot be reopened. Please upload your payment on the newer order, or message the organizer with both reference numbers.',
          code: 'NEWER_ORDER_EXISTS',
        });
      }
    }
  }

  async create(
    registrationId: string,
    userId: string | null,
    buffer: Buffer,
    mimeType: string,
    ip?: string,
    userAgent?: string,
    referrer?: string,
    guestAccessToken?: string,
  ) {
    this.logger.log({ msg: 'Payment proof submission requested', registrationId, userId });

    const reg = await this.prisma.registration.findUnique({
      where: { id: registrationId },
      select: {
        id: true,
        userId: true,
        guestAccessTokenHash: true,
        status: true,
        eventId: true,
        total: true,
        attendeeCount: true,
        attendeesCompletedAt: true,
        tierId: true,
        referenceNumber: true,
        event: { select: { title: true } },
      },
    });
    if (!reg) throw new NotFoundException('Registration not found');
    if (userId && reg.userId !== userId) {
      throw new ForbiddenException('You do not own this registration');
    }
    if (!userId) {
      if (!guestAccessToken || !reg.guestAccessTokenHash || reg.userId !== null) {
        throw new ForbiddenException('You do not own this registration');
      }
      const supplied = Buffer.from(
        createHash('sha256').update(guestAccessToken).digest('hex'),
      );
      const stored = Buffer.from(reg.guestAccessTokenHash);
      if (supplied.length !== stored.length || !timingSafeEqual(supplied, stored)) {
        throw new ForbiddenException('You do not own this registration');
      }
    }
    // A hold that ran out (not a cancel by the buyer or organizer) can still take a late proof
    // within the retention window, if seats are free (checked under the tier lock below).
    const latePayment = reg.status === 'cancelled' && (await this.latePaymentOpen(registrationId));
    if (reg.status === 'cancelled' && !latePayment) {
      // Hold expired, was cancelled, or was released. The web shows a friendly
      // "start again" state keyed on this code instead of a raw error.
      throw holdExpiredError();
    }
    if (!['pending_payment', 'rejected', 'cancelled'].includes(reg.status)) {
      throw new BadRequestException(
        `Cannot upload proof for a ${reg.status} registration`,
      );
    }
    if (reg.status === 'rejected') {
      await this.optionalInclusions?.assertReservationsCanResubmit(registrationId);
    }

    const { imageUrl, cloudinaryPublicId } =
      await this.upload.uploadPaymentProof(registrationId, buffer, mimeType);

    let auditWrittenInTransaction = false;
    let proof: Awaited<ReturnType<typeof this.prisma.paymentProof.create>>;
    try {
      proof = await this.prisma.$transaction(async (tx) => {
        if (typeof tx.$queryRaw === 'function') {
          await tx.$queryRaw(Prisma.sql`SELECT id FROM registrations WHERE id = ${registrationId} FOR UPDATE`);
        }
        const current = typeof tx.registration.findUnique === 'function'
          ? await tx.registration.findUnique({
              where: { id: registrationId },
              select: { status: true, attendeesCompletedAt: true },
            })
          : { status: reg.status, attendeesCompletedAt: reg.attendeesCompletedAt };
        if (current?.status === 'cancelled' && !latePayment) {
          // Lost a race with the hold cleanup or a cancel after the file was stored.
          throw holdExpiredError();
        }
        if (!current || !['pending_payment', 'rejected', 'cancelled'].includes(current.status)) {
          throw new BadRequestException('Registration is no longer accepting payment proof');
        }
        if (current.status === 'rejected') {
          await this.optionalInclusions?.assertReservationsCanResubmitTx(tx, registrationId);
        }
        if (current.status === 'cancelled') {
          await this.assertLatePaymentStillValidTx(tx, registrationId);
        }
        // A rejected or released order no longer counts against the tier, so coming back into
        // review must take its seats again, under the same lock and rule as a new registration.
        if ((current.status === 'rejected' || current.status === 'cancelled') && reg.tierId) {
          await takeSeatsTx(tx, reg.tierId, reg.attendeeCount);
        }
        if (current.status === 'cancelled' && typeof this.audit.logWith === 'function') {
          await this.audit.logWith(tx, {
            action: 'LATE_PROOF_ACCEPTED',
            entityType: 'Registration',
            entityId: registrationId,
            registrationId,
            performedById: userId ?? undefined,
            ipAddress: ip,
          });
        }
        const created = await tx.paymentProof.create({
          data: {
            registrationId,
            imageUrl,
            cloudinaryPublicId,
            status: 'pending',
          },
        });
        await tx.registration.update({
          where: { id: registrationId },
          data: {
            status: current.attendeesCompletedAt ? 'pending_approval' : 'proof_submitted',
            rejectionReason: null,
            // The unverified "pay later" contact is no longer needed once proof is in.
            guestResumeEmail: null,
          },
        });
        await this.optionalInclusions?.markProofSubmittedReviewTx(tx, registrationId);
        if (typeof this.audit.logWith === 'function') {
          await this.audit.logWith(tx, {
            action: 'PROOF_SUBMITTED',
            entityType: 'PaymentProof',
            entityId: created.id,
            registrationId,
            performedById: userId ?? undefined,
            ipAddress: ip,
            metadata: { imageUrl },
          });
          auditWrittenInTransaction = true;
        }
        return created;
      });
    } catch (err) {
      // The file is already stored but no proof row exists (for example the hold
      // expired mid-upload). Remove it so nothing is orphaned; never mask the error.
      await Promise.resolve()
        .then(() => this.upload.deleteStoredImage(cloudinaryPublicId))
        .catch((cleanupErr: unknown) =>
          this.logger.warn({
            msg: 'Could not remove an orphaned payment proof image',
            registrationId,
            err: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          }),
        );
      throw err;
    }

    if (!auditWrittenInTransaction) {
      await this.audit.log({
        action: 'PROOF_SUBMITTED',
        entityType: 'PaymentProof',
        entityId: proof.id,
        registrationId,
        performedById: userId ?? undefined,
        ipAddress: ip,
        metadata: { imageUrl },
      });
    }

    await this.funnel.track(
      {
        eventId: reg.eventId,
        userId,
        step: 'payment_submitted',
        status: 'success',
        metadata: {
          registrationId,
          amount: Number(reg.total),
          attendeeCount: reg.attendeeCount,
        },
      },
      { userAgent, referrer },
    );

    if (reg.attendeesCompletedAt) {
      await this.funnel.track(
        {
          eventId: reg.eventId,
          userId,
          step: 'registration_submitted_for_review',
          status: 'success',
          metadata: {
            registrationId,
            amount: Number(reg.total),
          },
        },
        { userAgent, referrer },
      );
    }

    this.logger.log({
      msg: 'Payment proof submitted',
      proofId: proof.id,
      registrationId,
    });

    // A guest who gave details before paying (details-first) is told now that the transaction is
    // complete. Other paths already sent this when the details were saved after the proof.
    if (!reg.userId && reg.attendeesCompletedAt && reg.status !== 'rejected') {
      await this.sendGuestSubmittedEmails(registrationId, reg.referenceNumber, reg.event.title);
    }

    return {
      id: proof.id,
      registrationId: proof.registrationId,
      imageUrl: proof.imageUrl,
      status: proof.status,
      uploadedAt: proof.createdAt.toISOString(),
    };
  }

  private async sendGuestSubmittedEmails(registrationId: string, referenceNumber: string, eventTitle: string) {
    if (!this.email) return;
    try {
      const attendees = await this.prisma.attendee.findMany({
        where: { registrationId },
        select: { email: true, firstName: true, lastName: true },
      });
      const recipients = new Map<string, string>();
      for (const attendee of attendees) {
        const address = attendee.email?.trim().toLowerCase();
        if (address && !recipients.has(address)) {
          recipients.set(address, `${attendee.firstName} ${attendee.lastName}`.trim());
        }
      }
      await Promise.all(
        [...recipients.entries()].map(([address, name]) =>
          this.email!.sendRegistrationSubmittedEmail(address, name, eventTitle, referenceNumber, 'guest'),
        ),
      );
    } catch (err: unknown) {
      // The proof is saved; a missing confirmation email must never fail the upload.
      this.logger.warn({
        msg: 'Could not send the submission email after a details-first upload',
        registrationId,
        // Only the error type: a provider message can contain the recipient address.
        errType: err instanceof Error ? err.name : 'Error',
      });
    }
  }

  createForGuest(
    registrationId: string,
    guestAccessToken: string | undefined,
    buffer: Buffer,
    mimeType: string,
    ip?: string,
    userAgent?: string,
    referrer?: string,
  ) {
    return this.create(
      registrationId,
      null,
      buffer,
      mimeType,
      ip,
      userAgent,
      referrer,
      guestAccessToken,
    );
  }
}
