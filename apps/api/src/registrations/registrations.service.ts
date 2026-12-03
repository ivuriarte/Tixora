import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  ServiceUnavailableException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { AuditService } from '../audit/audit.service';
import { FunnelService } from '../funnel/funnel.service';
import { RedisService } from '../redis/redis.service';
import {
  generateReferenceNumber,
  generateAttendeeQrToken,
} from '@axon-tickets/utils';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import { AttendeeDto, CreateRegistrationDto } from './dto/create-registration.dto';
import { UpdateRegistrationAttendeesDto } from './dto/update-registration-attendees.dto';
import { ConfirmGuestCheckoutDto } from './dto/checkout-confirmation.dto';
import { ValidateReferralCodeDto } from '../admin/dto/referral-code.dto';
import { getAgendaSubEvents, resolveAgendaSubEvent } from '../events/agenda-sub-events';
import { OptionalInclusionsService } from '../optional-inclusions/optional-inclusions.service';
import { GuestHoldService } from './guest-hold.service';
import { RegistrationHoldService } from './registration-hold.service';
import { anonymousBuyerLabel } from './registration-labels';
import {
  DETAILS_MISSING_STATUS,
  detailsMissingWhere,
  isDetailsMissing,
  isVerificationQueueStatus,
} from './details-missing';
import { ACTIVE_REGISTRATION_STATUSES, VALID_TICKET_STATUSES } from '../common/seats/seat-usage';
import { admissionOrderFee } from '../common/pricing/admission-fee';
import {
  CLAIMABLE_BY_EMAIL_STATUSES,
  OWNERSHIP_LINK_STATUSES,
  OWNERSHIP_LINK_TTL_SECONDS,
  OWNERSHIP_LINKS_PER_ORDER_PER_DAY,
  OWNERSHIP_LINK_ACCOUNT_HAS_ORDER,
  OWNERSHIP_LINK_ORDER_TAKEN,
  latePaymentWindowOpen,
  readLatePaymentFacts,
} from './guest-order-recovery';

const DUPLICATE_SUCCESSFUL_REGISTRATION_MESSAGE =
  'You have already successfully registered for this event. You cannot register twice for the same event.';
const GUEST_CHECKOUT_OTP_TTL_SECONDS = 300;
const GUEST_CHECKOUT_OTP_MAX_ATTEMPTS = 5;
/** Wait between two codes to the SAME address for the same order. */
const GUEST_CHECKOUT_OTP_COOLDOWN_SECONDS = 60;
/** Most codes one order may request per hour, across every address it tries. */
const GUEST_CHECKOUT_OTP_MAX_SENDS_PER_HOUR = 6;
/** Details-first: most codes one email address may receive per day before any payment. */
const GUEST_CHECKOUT_CODES_PER_RECIPIENT_PER_DAY = 18;
// One connection may use only part of an address's daily allowance, so a stranger who knows
// someone's email cannot use it all up and lock the real buyer out.
const GUEST_CHECKOUT_CODES_PER_RECIPIENT_PER_SOURCE_PER_DAY = 6;
/**
 * How long the request waits for the mail server before giving the buyer an answer. Below the
 * platform's 30 s function limit, so a slow mail server never turns into a gateway timeout.
 */
const GUEST_CHECKOUT_OTP_SEND_BUDGET_MS = 20_000;
/** Same reply whether or not an email was actually sent (no oracle for limits or addresses). */
const SAVE_FOR_LATER_MESSAGE = 'If the address is right, your link is on its way.';
const LEGACY_HOLD_MS = 24 * 60 * 60 * 1000;
/** An organizer's ownership link token: 32 random bytes, base64url. */
const OWNERSHIP_LINK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

type SelectedSubEvent = {
  id: string;
  title: string;
  time?: string;
};

@Injectable()
export class RegistrationsService {
  private readonly logger = new Logger(RegistrationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    private readonly funnel: FunnelService,
    private readonly redis: RedisService,
    @Optional() private readonly optionalInclusions?: OptionalInclusionsService,
    // Trailing and TS-optional so older specs that build the service by hand keep
    // compiling; Nest still injects both (GuestHoldModule) and fails at boot if absent.
    private readonly guestHold?: GuestHoldService,
    private readonly holds?: RegistrationHoldService,
  ) {}

  private requireGuestHold(): GuestHoldService {
    if (!this.guestHold) throw new Error('GuestHoldService is not configured');
    return this.guestHold;
  }

  private requireHolds(): RegistrationHoldService {
    if (!this.holds) throw new Error('RegistrationHoldService is not configured');
    return this.holds;
  }

  /** Deadline for a logged-in customer's unpaid checkout (MEMBER_HOLD_MINUTES, default 60). */
  private memberDeadline(now = new Date()): Date {
    const minutes = this.config.get<number>('memberHold.minutes') ?? 60;
    return new Date(now.getTime() + minutes * 60_000);
  }

  /**
   * A logged-in customer whose own hold passed its deadline (cleanup has not run yet) must be
   * able to start again at once. Releases such holds through the shared release helper
   * (seats, add-on stock, audit), re-checking the deadline under the row lock.
   */
  private async releaseExpiredMemberHolds(userId: string, eventId: string): Promise<void> {
    if (!this.holds) return;
    const now = new Date();
    const expired = await this.prisma.registration.findMany({
      where: { userId, eventId, status: 'pending_payment', holdExpiresAt: { lt: now } },
      select: { id: true },
      take: 5,
    });
    for (const row of expired) {
      await this.holds.releasePendingHold(row.id, {
        reason: 'Hold expired before a new registration was started',
        auditAction: 'REGISTRATION_AUTO_CANCELLED',
        inclusionMovement: 'expire',
        onlyIfExpired: { now, legacyCutoff: new Date(now.getTime() - 24 * 3_600_000) },
      });
    }
  }

  async create(dto: CreateRegistrationDto, userId: string, ip?: string) {
    try {
      return await this.createImpl(dto, userId, ip);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      this.logger.error(
        `Registration create failed user=${userId} event=${dto.eventId} tier=${dto.tierId}: ${msg}`,
        stack,
      );
      throw err;
    }
  }

  async createGuest(dto: CreateRegistrationDto, ip?: string) {
    if (!dto.guestEmail?.trim()) {
      throw new BadRequestException('Guest email is required.');
    }
    if (dto.accountConsent === true) {
      throw new BadRequestException('Use account activation when account consent is granted.');
    }
    const guestAccessToken = randomBytes(32).toString('base64url');
    const guestAccessTokenHash = createHash('sha256').update(guestAccessToken).digest('hex');
    const registration = await this.createImpl(
      dto,
      null,
      ip,
      dto.guestEmail.trim().toLowerCase(),
      guestAccessTokenHash,
    );
    return { ...registration, guestAccessToken };
  }

  async createGuestIntent(dto: CreateRegistrationDto, ip?: string) {
    if (dto.guestEmail || dto.attendees?.length) {
      throw new BadRequestException('Guest contact and attendee details are collected after payment proof.');
    }
    if (dto.accountConsent === true) {
      throw new BadRequestException('Account consent is collected after payment proof.');
    }
    // A guest hold never carries add-ons: add-on stock has its own hold policy, and
    // a deadline here must never coexist with it.
    if (dto.quoteToken || (dto.inclusionSelections?.length ?? 0) > 0) {
      throw new BadRequestException('Add-ons are chosen after attendee details, not at this step.');
    }

    const policy = this.requireGuestHold();
    const slot = await policy.acquireCreateSlot(dto.eventId, ip);
    if (!slot.allowed) {
      throw new ConflictException({
        message:
          'Too many reservations from this connection. Finish or cancel one you already started, or try again in about an hour.',
        code: 'GUEST_HOLD_LIMIT',
      });
    }

    const guestAccessToken = randomBytes(32).toString('base64url');
    const guestAccessTokenHash = createHash('sha256').update(guestAccessToken).digest('hex');
    let registration: Awaited<ReturnType<RegistrationsService['createImpl']>>;
    try {
      registration = await this.createImpl(
        { ...dto, accountConsent: false },
        null,
        ip,
        undefined,
        guestAccessTokenHash,
        true,
        policy.initialDeadline(),
      );
    } catch (err) {
      await policy.undoSlot(slot.counterKey);
      throw err;
    }
    await policy.bindSlot(registration.id, slot.counterKey);
    return { ...registration, guestAccessToken };
  }

  private async createImpl(
    dto: CreateRegistrationDto,
    userId: string | null,
    ip?: string,
    guestEmail?: string,
    guestAccessTokenHash?: string,
    requirePaid = false,
    holdExpiresAt?: Date,
  ) {
    const attendees = dto.attendees ?? [];
    this.validateAttendeeDemographics(attendees);
    const event = await this.prisma.event.findUnique({
      where: { id: dto.eventId },
      include: { tiers: { where: { id: dto.tierId } } },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (!['published', 'on_sale'].includes(event.status)) {
      throw new BadRequestException('Event is not open for registration');
    }
    this.validateRunningAttendees(event, attendees);
    const selectedSubEvents = this.selectedSubEventsFromAgenda(event.agenda, dto.subEventIds, dto.subEventId);
    if (attendees.length > 0 && getAgendaSubEvents(event.agenda).length > 0 && selectedSubEvents.length === 0) {
      throw new BadRequestException('Please choose at least one sub-event to attend.');
    }
    const primarySubEvent = selectedSubEvents[0] ?? null;

    const tier = event.tiers[0];
    if (!tier) throw new NotFoundException('Ticket tier not found');

    const attendeeCount = attendees.length || dto.attendeeCount || 0;
    if (attendeeCount < 1) {
      throw new BadRequestException('At least one attendee is required.');
    }
    if (attendeeCount > tier.maxPerOrder) {
      throw new BadRequestException(
        `Maximum ${tier.maxPerOrder} attendees per registration for this tier`,
      );
    }
    if (dto.quoteToken && attendees.length !== attendeeCount) {
      throw new BadRequestException(
        'Optional add-on checkout requires attendee details before payment.',
      );
    }

    if ((dto.inclusionSelections?.length ?? 0) > 0 && !dto.quoteToken) {
      throw new BadRequestException('An authoritative quote is required for optional add-ons');
    }
    const quote = dto.quoteToken
      ? await this.optionalInclusions!.getConsumableQuote(
          dto.quoteToken,
          userId ?? '',
          dto.eventId,
          dto.tierId,
          attendeeCount,
        )
      : null;
    const quotedReferral = quote?.referralCode?.trim().toUpperCase() ?? null;
    const submittedReferral = dto.referralCode?.trim().toUpperCase() ?? null;
    if (quote && quotedReferral !== submittedReferral) {
      throw new BadRequestException('Referral code does not match the checkout quote');
    }

    const unitPrice = event.isFree ? 0 : Number(tier.price);
    const admissionSubtotal = quote ? Number(quote.admissionSubtotal) : unitPrice * attendeeCount;
    // Preserve the established meaning of Registration.subtotal as admission
    // subtotal. Optional products are represented by immutable line items and
    // are included only in the authoritative basket total.
    const subtotal = admissionSubtotal;
    const fees = quote
      ? Number(quote.fees)
      : admissionOrderFee({ isFree: event.isFree, unitPrice, platformFee: event.platformFee });
    const isFreeEvent = quote
      ? quote.total.eq(0)
      : event.isFree || (unitPrice === 0 && fees === 0);

    if (requirePaid && isFreeEvent) {
      throw new BadRequestException('Use the free-event registration flow for this ticket.');
    }
    if (!isFreeEvent && !event.allowManualPayment) {
      throw new BadRequestException('Manual payment is not enabled for this event');
    }
    const referenceNumber = generateReferenceNumber();
    const maxPerUser = event.maxPerUser ?? 0;
    // Logged-in, paid, no add-ons: same short hold as guests. A caller-supplied deadline wins
    // (guest intent), and guest pay-later, free events and add-on checkouts get none.
    const effectiveHoldExpiresAt =
      holdExpiresAt ??
      (userId && !isFreeEvent && !quote && (dto.inclusionSelections?.length ?? 0) === 0
        ? this.memberDeadline()
        : undefined);
    if (userId) {
      // Housekeeping must never block a customer from registering; cleanup will catch up.
      await this.releaseExpiredMemberHolds(userId, dto.eventId).catch((err: unknown) =>
        this.logger.warn(`Could not release expired holds before registering: ${(err as Error).message}`),
      );
    }

    const registration = await this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        // Serialize all registration attempts for this (user, event) pair —
        // closes the race window where two near-simultaneous requests (double
        // click, auto-submit firing twice, network retry) could both pass the
        // duplicate-registration check below before either one commits.
        // pg_advisory_xact_lock auto-releases when this transaction ends.
        const ownerKey = userId ?? guestEmail ?? guestAccessTokenHash!;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${ownerKey}), hashtext(${dto.eventId}))`;

        // Duplicate registration guard: block if user already has an active
        // registration for this event.
        // Now inside the lock above, so a concurrent request can't slip
        // through before this one commits.
        const activeRegistration =
          userId || guestEmail
            ? await tx.registration.findFirst({
                where: {
                  ...(userId
                    ? { userId }
                    : { guestEmail: { equals: guestEmail! } }), // exact: stored lower-cased; ILIKE would treat _ and % as wildcards
                  eventId: dto.eventId,
                  status: { in: [...ACTIVE_REGISTRATION_STATUSES] as any[] },
                },
                select: { id: true, status: true },
              })
            : null;
        if (activeRegistration) {
          throw new BadRequestException(
            activeRegistration.status === 'verified'
              ? DUPLICATE_SUCCESSFUL_REGISTRATION_MESSAGE
              : activeRegistration.status === 'pending_approval'
              ? 'You already have a registration awaiting review for this event.'
              : activeRegistration.status === 'proof_submitted'
              ? 'You already have a registration awaiting review for this event.'
              : 'You already have an incomplete registration for this event. Please complete your existing registration or wait for it to expire.',
          );
        }

        const rejectedRegistrationHoldingAddOns = await tx.registration.findFirst({
          where: {
            userId,
            eventId: dto.eventId,
            status: 'rejected',
            inclusionReservations: { some: { status: 'reserved' } },
          },
          select: { id: true },
        });
        if (rejectedRegistrationHoldingAddOns) {
          throw new BadRequestException(
            'Your rejected registration still holds add-on stock. Resubmit its payment proof or cancel it before starting a new registration.',
          );
        }

        // Anti-scalper #1: per-account cap across the WHOLE event (not just
        // this registration). Sums attendees from all non-cancelled /
        // non-rejected registrations this user already has for the event.
        if (maxPerUser > 0 && (userId || guestEmail)) {
          const existing = await tx.registration.aggregate({
            where: {
              ...(userId
                ? { userId }
                : { guestEmail: { equals: guestEmail! } }), // exact: stored lower-cased; ILIKE would treat _ and % as wildcards
              eventId: dto.eventId,
              status: { notIn: ['cancelled', 'rejected'] },
            },
            _sum: { attendeeCount: true },
          });
          const alreadyBooked = existing._sum.attendeeCount ?? 0;
          if (alreadyBooked + attendeeCount > maxPerUser) {
            const remaining = Math.max(maxPerUser - alreadyBooked, 0);
            throw new BadRequestException(
              remaining === 0
                ? `You have already reached the limit of ${maxPerUser} ticket(s) for this event.`
                : `You can only register ${remaining} more ticket(s) for this event (limit ${maxPerUser} per attendee, you already have ${alreadyBooked}).`,
            );
          }
        }

        const locked = await tx.$queryRaw<
          Array<{ sold_quantity: number; total_quantity: number }>
        >`
          SELECT sold_quantity, total_quantity
          FROM ticket_tiers
          WHERE id = ${dto.tierId}
          FOR UPDATE
        `;

        if (!locked[0]) throw new NotFoundException('Ticket tier not found');
        const registrationUsage = await tx.registration.aggregate({
          where: {
            tierId: dto.tierId,
            status: { in: [...ACTIVE_REGISTRATION_STATUSES] as any[] },
          },
          _sum: { attendeeCount: true },
        });
        const ticketUsage = await tx.ticket.count({
          where: {
            ticketTierId: dto.tierId,
            status: { in: [...VALID_TICKET_STATUSES] as any[] },
          },
        });
        const occupied = Number(registrationUsage._sum.attendeeCount ?? 0) + ticketUsage;
        const available = locked[0].total_quantity - occupied;
        if (available < attendeeCount) {
          throw new BadRequestException(
            `Only ${available} seat(s) available — requested ${attendeeCount}`,
          );
        }

        await tx.ticketTier.update({
          where: { id: dto.tierId },
          data: { soldQuantity: occupied + attendeeCount },
        });

        let discount = quote ? Number(quote.discount) : 0;
        let referral: Awaited<ReturnType<typeof tx.referralCode.findFirst>> = null;
        const referralCode = quote?.referralCode ?? dto.referralCode;
        if (referralCode?.trim()) {
          const normalizedCode = referralCode.trim().toUpperCase();
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${dto.eventId}), hashtext(${normalizedCode}))`;
          referral = await tx.referralCode.findFirst({
            where: { eventId: dto.eventId, code: normalizedCode },
          });
          const validation = await this.evaluateReferral(tx, referral, dto.tierId, admissionSubtotal);
          if (quote && !new Prisma.Decimal(validation.discount).toDecimalPlaces(2).eq(quote.discount)) {
            throw new BadRequestException('Referral availability changed; request a new quote');
          }
          discount = quote ? Number(quote.discount) : validation.discount;
        }
        const total = quote ? Number(quote.total) : Math.max(0, subtotal - discount) + fees;

        const created = await tx.registration.create({
          data: {
            referenceNumber,
            userId,
            guestEmail: guestEmail ?? null,
            guestAccessTokenHash: guestAccessTokenHash ?? null,
            holdExpiresAt: effectiveHoldExpiresAt ?? null,
            eventId: dto.eventId,
            tierId: dto.tierId,
            tierName: tier.name,
            unitPrice,
            attendeeCount,
            subtotal,
            fees,
            discount,
            total,
            status: isFreeEvent ? 'pending_approval' : 'pending_payment',
            ...(referral && {
              referralCodeId: referral.id,
              referralCodeSnapshot: {
                code: referral.code,
                name: referral.name,
                discountType: referral.discountType,
                discountValue: Number(referral.discountValue),
                discountAmount: discount,
              },
            }),
            currency: tier.currency,
            notes: dto.notes,
            accountConsent: dto.accountConsent === true,
            accountConsentAt: dto.accountConsent === true ? new Date() : null,
            partnerConsent: dto.partnerConsent === true,
            partnerConsentAt: dto.partnerConsent === true ? new Date() : null,
            attendeesCompletedAt: attendees.length > 0 ? new Date() : null,
            ...(attendees.length > 0 && {
              attendees: {
                create: attendees.map((a, i) => ({
                  ...this.toAttendeeData(a, i, event),
                  subEventId: primarySubEvent?.id ?? null,
                  subEventTitle: this.summarizeSubEvents(selectedSubEvents),
                  subEventTime: selectedSubEvents.length === 1 ? primarySubEvent?.time ?? null : null,
                  selectedSubEvents: selectedSubEvents.length > 0
                    ? (selectedSubEvents as unknown as Prisma.InputJsonValue)
                    : Prisma.JsonNull,
                  event: { connect: { id: dto.eventId } },
                })),
              },
            }),
          },
          include: { attendees: true, event: true },
        });
        if (referral) {
          await tx.referralCodeUsage.create({
            data: {
              referralCodeId: referral.id,
              registrationId: created.id,
              discountAmount: discount,
              attendeeCount,
            },
          });
        }
        if (quote && dto.quoteToken) {
          await this.optionalInclusions!.consumeQuoteTx(
            tx,
            dto.quoteToken,
            userId ?? '',
            created.id,
            dto.eventId,
            dto.tierId,
            created.attendees.map((attendee) => attendee.id),
          );
          if (isFreeEvent) {
            await this.optionalInclusions!.markProofSubmittedReviewTx(tx, created.id);
          }
        } else {
          await this.createAdmissionLineItemsTx(tx, created.id, tier.id, tier.name, attendeeCount, unitPrice, fees, discount);
        }
        const leadAttendee = attendees[0];
        const profileDemographics: { birthday?: Date; gender?: string; city?: string } = {};
        if (leadAttendee?.birthday) profileDemographics.birthday = new Date(`${leadAttendee.birthday}T00:00:00.000Z`);
        if (leadAttendee?.gender) profileDemographics.gender = leadAttendee.gender;
        if (leadAttendee?.city?.trim()) profileDemographics.city = leadAttendee.city.trim();
        if (userId && Object.keys(profileDemographics).length > 0) {
          await tx.user.update({
            where: { id: userId },
            data: profileDemographics,
          });
        }
        return tx.registration.findUniqueOrThrow({
          where: { id: created.id },
          include: {
            attendees: true,
            event: true,
            lineItems: { include: { fulfillments: true }, orderBy: { createdAt: 'asc' } },
          },
        });
      },
      { isolationLevel: 'ReadCommitted' },
    );

    const lead = registration.attendees.find((a) => a.isLead) ?? registration.attendees[0];
    if (lead?.email) {
      const webBase = this.config.get<string>('webUrl') ?? 'https://axontickets.online';
      const registrationUrl = `${webBase}/registrations/${registration.id}`;
      try {
        if (isFreeEvent) {
          await this.emailService.sendFreeRegistrationConfirmation(
            lead.email ?? '',
            lead.firstName,
            referenceNumber,
            event.title,
            registrationUrl,
          );
        } else if (event.bankName && event.bankAccountNumber && event.bankAccountName) {
          await this.emailService.sendRegistrationConfirmation(
            lead.email ?? '',
            lead.firstName,
            referenceNumber,
            event.title,
            event.bankName,
            event.bankAccountNumber,
            event.bankAccountName,
            registrationUrl,
          );
        }
      } catch (e: unknown) {
        const err = e as Error;
        this.logger.warn({
          msg: 'Registration confirmation email failed',
          regId: registration.id,
          err: err.message,
        });
      }
    }

    await this.audit.log({
      action: 'REGISTRATION_CREATED',
      entityType: 'Registration',
      entityId: registration.id,
      registrationId: registration.id,
      performedById: userId ?? undefined,
      ipAddress: ip,
      metadata: {
        referralCode: (registration.referralCodeSnapshot as any)?.code ?? null,
        discount: Number(registration.discount),
        attendeeCount: registration.attendeeCount,
      },
    });

    this.logger.log({
      msg: 'Registration created',
      registrationId: registration.id,
      eventId: registration.eventId,
      userId,
    });

    return {
      id: registration.id,
      referenceNumber: registration.referenceNumber,
      eventId: registration.eventId,
      eventTitle: (registration.event as { title: string }).title,
      tierId: registration.tierId,
      tierName: registration.tierName,
      unitPrice: registration.unitPrice ? Number(registration.unitPrice) : null,
      attendeeCount: registration.attendeeCount,
      subtotal: Number(registration.subtotal),
      fees: Number(registration.fees),
      discount: Number(registration.discount),
      total: Number(registration.total),
      isFree: Number(registration.total) === 0,
      currency: registration.currency,
      status: registration.status,
      createdAt: registration.createdAt.toISOString(),
      holdExpiresAt: registration.holdExpiresAt?.toISOString() ?? null,
      lineItems: registration.lineItems.map((item) => ({
        id: item.id,
        kind: item.kind,
        name: item.nameSnapshot,
        variantName: item.variantSnapshot,
        quantity: item.quantity,
        unitPrice: Number(item.unitPrice),
        total: Number(item.total),
        currency: registration.currency,
        attendeeId: item.assignedAttendeeId,
        fulfillmentMethod: item.fulfillmentMethodSnapshot,
        fulfillmentInstructions: item.fulfillmentInstructionsSnapshot,
        fulfillmentStatus: item.fulfillments[0]?.status ?? null,
      })),
    };
  }

  private async assertGuestAccess(id: string, token?: string) {
    if (!token) throw new NotFoundException('Registration not found');
    const registration = await this.prisma.registration.findFirst({
      where: { id, userId: null, guestAccessTokenHash: { not: null } },
      select: { id: true, guestAccessTokenHash: true },
    });
    if (!registration?.guestAccessTokenHash) {
      throw new NotFoundException('Registration not found');
    }
    const supplied = Buffer.from(createHash('sha256').update(token).digest('hex'));
    const stored = Buffer.from(registration.guestAccessTokenHash);
    if (supplied.length !== stored.length || !timingSafeEqual(supplied, stored)) {
      throw new NotFoundException('Registration not found');
    }
  }

  async findGuestById(id: string, token?: string) {
    await this.assertGuestAccess(id, token);
    const registration = await this.prisma.registration.findUnique({
      where: { id },
      include: {
        event: {
          select: {
            id: true,
            slug: true,
            title: true,
            startsAt: true,
            venue: true,
            isFree: true,
            platformFee: true,
            paymentMethods: true,
            bankName: true,
            bankAccountName: true,
            bankAccountNumber: true,
            runningConfig: true,
            eventType: true,
          },
        },
        tier: { select: { id: true, name: true } },
        attendees: { orderBy: [{ isLead: 'desc' }, { createdAt: 'asc' }] },
        proofs: {
          select: { id: true, status: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
    if (!registration) throw new NotFoundException('Registration not found');
    // Never return the token hash or the unverified resume email; expose only
    // what the page needs (a boolean and the deadline).
    const { guestAccessTokenHash: _secret, guestResumeEmail, holdExpiresAt, ...safe } = registration;
    return {
      ...safe,
      holdExpiresAt: holdExpiresAt?.toISOString() ?? null,
      resumeEmailSaved: Boolean(guestResumeEmail),
      latePaymentAllowed: registration.status === 'cancelled' ? await this.latePaymentAllowed(id) : false,
    };
  }

  /**
   * "I will pay later": the guest leaves an email, we send a resume link and (within
   * the extended-hold cap) extend the hold. The email is an unverified contact, never
   * an identity: it is stored in `guestResumeEmail`, never in `guestEmail`, and is not
   * used to look up, merge or block registrations.
   *
   * The reply has one shape in every case (sent, limit hit, Redis down, hold not
   * extended) and always carries the real current deadline.
   */
  async saveGuestForLater(
    id: string,
    token: string | undefined,
    rawEmail: string,
    ip?: string,
  ) {
    await this.assertGuestAccess(id, token);
    const policy = this.requireGuestHold();
    const email = rawEmail.trim().toLowerCase();

    const registration = await this.prisma.registration.findUnique({
      where: { id },
      select: {
        status: true,
        total: true,
        eventId: true,
        createdAt: true,
        holdExpiresAt: true,
        referenceNumber: true,
        guestResumeEmail: true,
        event: { select: { slug: true, title: true } },
      },
    });
    if (!registration || registration.status !== 'pending_payment' || Number(registration.total) <= 0) {
      throw new BadRequestException('This reservation is no longer on hold.');
    }

    // Rows created before this release have no stored deadline: they follow the 24 h rule.
    const currentDeadline =
      registration.holdExpiresAt ?? new Date(registration.createdAt.getTime() + LEGACY_HOLD_MS);
    // An already-ended hold waiting for the next cleanup run cannot be extended.
    if (currentDeadline.getTime() <= Date.now()) {
      throw new BadRequestException('This reservation is no longer on hold.');
    }

    const allowed = await policy.allowResumeEmail({ registrationId: id, email, ip });
    if (!allowed) {
      return { message: SAVE_FOR_LATER_MESSAGE, holdExpiresAt: currentDeadline.toISOString() };
    }

    const alreadyExtended = Boolean(registration.guestResumeEmail) || !registration.holdExpiresAt;
    let nextDeadline = currentDeadline;
    let extend = false;
    if (!alreadyExtended) {
      extend = await policy.acquireExtendedSlot(registration.eventId, ip);
      if (extend) nextDeadline = policy.laterOf(currentDeadline, policy.extendedDeadline());
    }

    const webBase = this.config.get<string>('webUrl') ?? 'https://axontickets.online';
    const resumeUrl =
      `${webBase}/events/${registration.event.slug}/register/resume` +
      `#t=${policy.signResumeToken(id, nextDeadline)}`;
    const sent = await this.emailService.sendGuestResumeEmail(email, {
      eventTitle: registration.event.title,
      referenceNumber: registration.referenceNumber,
      resumeUrl,
      holdExpiresAt: nextDeadline,
    });
    if (!sent) {
      // The hold is NOT extended when the email did not go out, and the extended-hold slot
      // taken for it is given back so two provider failures cannot lock the guest out.
      if (extend) await policy.refundExtendedSlot(registration.eventId, ip);
      throw new ServiceUnavailableException(
        'We could not send the email right now. Your seats are still held for now.',
      );
    }

    if (extend || registration.guestResumeEmail) {
      // Conditional on still being an unpaid guest hold, so a concurrent cancel,
      // cleanup or proof upload always wins over this write.
      const updated = await this.prisma.registration.updateMany({
        where: { id, userId: null, status: 'pending_payment' },
        data: {
          guestResumeEmail: email,
          ...(extend ? { holdExpiresAt: nextDeadline } : {}),
        },
      });
      if (updated.count !== 1) {
        throw new BadRequestException('This reservation is no longer on hold.');
      }
    }

    await this.audit.log({
      action: 'GUEST_HOLD_EMAIL_SAVED',
      entityType: 'Registration',
      entityId: id,
      registrationId: id,
      metadata: { extended: extend },
    });

    return { message: SAVE_FOR_LATER_MESSAGE, holdExpiresAt: nextDeadline.toISOString() };
  }

  /**
   * Exchanges a signed resume link for a fresh access token. Every failure returns the
   * same 404. The signature and expiry are checked before any database access.
   */
  async resumeGuest(token: string, ip?: string) {
    const policy = this.requireGuestHold();
    const notValid = () => new NotFoundException('This link is no longer valid.');

    const verified = policy.verifyResumeToken(token);
    if (!verified) throw notValid();
    if (!(await policy.allowResumeExchange(ip))) {
      throw new HttpException(
        'Too many attempts. Please wait a minute and try again.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const registration = await this.prisma.registration.findFirst({
      where: {
        id: verified.registrationId,
        userId: null,
        status: { in: ['pending_payment', 'cancelled'] },
        guestAccessTokenHash: { not: null },
      },
      select: {
        id: true,
        status: true,
        guestAccessTokenHash: true,
        holdExpiresAt: true,
        event: { select: { slug: true } },
      },
    });
    if (!registration?.guestAccessTokenHash) throw notValid();
    // A hold that ran out can still take a late payment within the retention window (the payment
    // page then says the seats were released and offers the upload). Any other cancel: not valid.
    if (registration.status === 'cancelled' && !(await this.latePaymentAllowed(registration.id))) {
      throw notValid();
    }

    // Rotate the access token. The server only keeps a hash, so it cannot hand back
    // the old token. The update is conditional on the hash just read, so parallel
    // exchanges cannot both succeed.
    const guestAccessToken = randomBytes(32).toString('base64url');
    const rotated = await this.prisma.registration.updateMany({
      where: {
        id: registration.id,
        userId: null,
        status: registration.status,
        guestAccessTokenHash: registration.guestAccessTokenHash,
      },
      data: { guestAccessTokenHash: createHash('sha256').update(guestAccessToken).digest('hex') },
    });
    if (rotated.count !== 1) throw notValid();

    await this.audit.log({
      action: 'GUEST_HOLD_RESUMED',
      entityType: 'Registration',
      entityId: registration.id,
      registrationId: registration.id,
    });

    return {
      registrationId: registration.id,
      eventSlug: registration.event.slug,
      guestAccessToken,
      holdExpiresAt: registration.holdExpiresAt?.toISOString() ?? null,
    };
  }

  /** A guest cancels their own unpaid hold. Seats go back immediately. */
  async cancelGuest(id: string, token: string | undefined) {
    await this.assertGuestAccess(id, token);
    const result = await this.requireHolds().releasePendingHold(id, {
      reason: 'Guest cancelled reservation',
      auditAction: 'REGISTRATION_CANCELLED',
      guestOnly: true,
      metadata: { by: 'guest' },
    });
    if (!result.released) {
      if (result.why === 'not_found' || result.why === 'not_guest') {
        throw new NotFoundException('Registration not found');
      }
      throw new BadRequestException({
        message:
          result.why === 'has_proof'
            ? 'This reservation already has a payment proof and can no longer be cancelled here.'
            : 'This reservation can no longer be cancelled.',
        code: result.why === 'has_proof' ? 'HAS_PROOF' : 'NOT_PENDING',
      });
    }
    return { message: 'Reservation cancelled' };
  }

  /**
   * An admin or organizer releases an unpaid hold that is blocking seats. The caller
   * must already have passed `assertRegistrationAccess`. Only unpaid holds with no
   * payment proof can be released this way.
   */
  async releaseHoldByAdmin(id: string, adminUserId: string, note?: string) {
    const trimmed = note?.trim();
    const result = await this.requireHolds().releasePendingHold(id, {
      reason: 'Hold released by organizer',
      auditAction: 'REGISTRATION_HOLD_RELEASED',
      actorUserId: adminUserId,
      metadata: { by: 'admin', ...(trimmed ? { note: trimmed } : {}) },
    });
    if (!result.released) {
      if (result.why === 'not_found') throw new NotFoundException('Registration not found');
      throw new BadRequestException('This registration is not an unpaid hold that can be released.');
    }
    return { message: 'Hold released' };
  }

  async updateGuestAttendees(
    id: string,
    token: string | undefined,
    dto: UpdateRegistrationAttendeesDto,
  ) {
    await this.assertGuestAccess(id, token);
    const registration = await this.prisma.registration.findUnique({
      where: { id },
      select: { guestEmail: true, total: true },
    });
    if (registration && !registration.guestEmail && Number(registration.total) > 0) {
      throw new BadRequestException(
        'Paid guest checkout must be finalized with the email confirmation code.',
      );
    }
    return this.updateAttendeesForRegistration(id, null, dto);
  }

  async requestGuestConfirmationCode(
    id: string,
    token: string | undefined,
    email: string,
    ip = '',
  ) {
    await this.assertGuestAccess(id, token);
    const registration = await this.prisma.registration.findUnique({
      where: { id },
      select: {
        status: true,
        total: true,
        attendeesCompletedAt: true,
        eventId: true,
        holdExpiresAt: true,
      },
    });
    if (
      !registration ||
      !(registration.status === 'proof_submitted' || this.isDetailsFirstHold(registration)) ||
      Number(registration.total) <= 0 ||
      registration.attendeesCompletedAt
    ) {
      throw new BadRequestException('This checkout is not ready for guest confirmation.');
    }

    const normalizedEmail = email.trim().toLowerCase();
    const emailHash = this.hashGuestEmail(normalizedEmail);
    const otpKey = `guest-checkout-otp:${id}`;
    // The cooldown belongs to this order AND this address. Fixing a typo in the address must
    // not wait out the cooldown of the wrong one; the hourly cap below stops address-hopping.
    const cooldownKey = this.guestOtpCooldownKey(id, emailHash);
    const sendsKey = `guest-checkout-otp-sends:${id}`;
    const attemptsKey = `guest-checkout-otp-attempts:${id}`;
    // Cheap early answer from Redis alone, before the duplicate query. The atomic
    // setIfNotExists below stays the authority.
    const waiting = await this.redis.ttl(cooldownKey);
    if (waiting > 0) throw await this.guestCooldownError(waiting, otpKey, emailHash);
    const conflicts = await this.findGuestDuplicateConflicts(id, [normalizedEmail]);
    if (conflicts.length > 0) {
      throw new ConflictException({
        message: 'This guest transaction is blocked because the email already has an active registration for this event.',
        conflicts,
      });
    }
    const accepted = await this.redis.setIfNotExists(
      cooldownKey,
      '1',
      GUEST_CHECKOUT_OTP_COOLDOWN_SECONDS,
    );
    if (!accepted) {
      throw await this.guestCooldownError(await this.redis.ttl(cooldownKey), otpKey, emailHash);
    }
    let code: string;
    // Counters charged for this request; all are given back when no code goes out.
    const charged: string[] = [];
    const refund = () => Promise.all(charged.map((key) => this.redis.decrementIfPositive(key)));
    try {
      const sends = await this.redis.incrementWithTtl(sendsKey, 3600);
      if (sends.count > GUEST_CHECKOUT_OTP_MAX_SENDS_PER_HOUR) {
        throw new HttpException(
          {
            message: 'Too many codes were requested for this order. Please try again in about an hour.',
            code: 'OTP_SEND_LIMIT',
            retryAfterSeconds: sends.ttlSeconds,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      charged.push(sendsKey);

      if (registration.status === 'pending_payment') {
        // Before payment a hold costs nothing, so code emails are also capped per recipient.
        await this.chargeRecipientCodeCaps(registration.eventId, emailHash, ip, charged);
      }

      code = randomInt(0, 1_000_000).toString().padStart(6, '0');
      const codeHash = await bcrypt.hash(code, 10);
      const record = JSON.stringify({ codeHash, emailHash });
      await this.redis.set(otpKey, record, GUEST_CHECKOUT_OTP_TTL_SECONDS);
      // A new code starts with a fresh attempts counter. The cooldown and the hourly send cap
      // above already bound how many guesses an order gets per hour.
      await this.redis.del(attemptsKey);
    } catch (error) {
      // Nothing was sent, so the wait must not outlive this request (a Redis or hashing failure
      // would otherwise block this address for a minute with no code on its way).
      await this.redis.del(cooldownKey).catch(() => undefined);
      await refund().catch(() => undefined);
      throw error;
    }

    const outcome = await this.sendGuestOtp(normalizedEmail, code);
    if (outcome === 'failed') {
      await Promise.all([
        this.redis.del(otpKey),
        this.redis.del(cooldownKey),
        refund(),
      ]);
      throw new BadRequestException('Could not send code right now. Please try again.');
    }
    if (outcome === 'timeout') {
      // The mail may still arrive, so the stored code stays valid; only the wait is released so
      // the buyer can ask again at once (a second code replaces the first).
      this.logger.warn({ msg: 'Guest checkout code send exceeded its time budget', regId: id });
      await this.redis.del(cooldownKey);
      throw new BadRequestException(
        'The code is taking longer than usual to send. Please try again in a moment.',
      );
    }

    return {
      message: 'If the address is valid, a confirmation code has been sent.',
      retryAfterSeconds: GUEST_CHECKOUT_OTP_COOLDOWN_SECONDS,
    };
  }

  /**
   * Daily code caps for an address on one event: a tighter one per connection, then one overall.
   * Every key charged is pushed onto `charged` so the caller can give it back.
   */
  private async chargeRecipientCodeCaps(
    eventId: string,
    emailHash: string,
    ip: string,
    charged: string[],
  ) {
    const base = `guest-checkout-otp-recipient:${eventId}:${emailHash}`;
    const caps = [
      { key: `${base}:${this.hashGuestEmail(ip || 'unknown')}`, max: GUEST_CHECKOUT_CODES_PER_RECIPIENT_PER_SOURCE_PER_DAY },
      { key: base, max: GUEST_CHECKOUT_CODES_PER_RECIPIENT_PER_DAY },
    ];
    for (const cap of caps) {
      const used = await this.redis.incrementWithTtl(cap.key, 86_400);
      charged.push(cap.key);
      if (used.count > cap.max) {
        throw new HttpException(
          { message: 'Too many codes were sent to this email today. Please try again tomorrow.', code: 'OTP_SEND_LIMIT', retryAfterSeconds: used.ttlSeconds },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }
  }

  private async guestCooldownError(remaining: number, otpKey: string, emailHash: string) {
    const retryAfterSeconds = remaining > 0 ? remaining : GUEST_CHECKOUT_OTP_COOLDOWN_SECONDS;
    return new BadRequestException({
      message: `Please wait ${retryAfterSeconds} seconds before requesting a new code.`,
      code: 'OTP_COOLDOWN',
      retryAfterSeconds,
      // True when the code already sent to this address can still be entered.
      codeActive: await this.guestCodeIsActive(otpKey, emailHash),
    });
  }

  private guestOtpCooldownKey(id: string, emailHash: string) {
    return `guest-checkout-otp-cooldown:${id}:${emailHash.slice(0, 16)}`;
  }

  /** Whether a not-yet-expired code for exactly this address is stored for the order. */
  private async guestCodeIsActive(otpKey: string, emailHash: string): Promise<boolean> {
    try {
      const raw = await this.redis.get(otpKey);
      if (!raw) return false;
      const stored = JSON.parse(raw) as { emailHash?: string };
      return typeof stored.emailHash === 'string' && this.safeHashEquals(stored.emailHash, emailHash);
    } catch {
      return false;
    }
  }

  /** Sends the code, but never waits longer than the time budget for the mail server. */
  private async sendGuestOtp(email: string, code: string): Promise<'sent' | 'failed' | 'timeout'> {
    const send = this.emailService
      .sendOtpEmail(email, code)
      .then((ok) => (ok ? 'sent' : 'failed') as 'sent' | 'failed')
      .catch(() => 'failed' as const);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), GUEST_CHECKOUT_OTP_SEND_BUDGET_MS);
    });
    try {
      return await Promise.race([send, budget]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async confirmGuestCheckout(
    id: string,
    token: string | undefined,
    dto: ConfirmGuestCheckoutDto,
  ) {
    await this.assertGuestAccess(id, token);
    const before = await this.prisma.registration.findUnique({
      where: { id },
      select: { status: true, eventId: true, holdExpiresAt: true },
    });
    // Details-first (pilot): details are confirmed BEFORE payment, but only while the hold is live.
    // Checked before the code is touched, so a code is never used up on an order that cannot save.
    const detailsBeforePayment = before?.status === 'pending_payment';
    if (detailsBeforePayment && !this.isDetailsFirstHold(before)) {
      throw new BadRequestException('This reservation is no longer on hold. Please start again.');
    }
    const normalizedEmail = dto.email.trim().toLowerCase();
    const otpKey = `guest-checkout-otp:${id}`;
    const attemptsKey = `guest-checkout-otp-attempts:${id}`;
    const rawRecord = await this.redis.get(otpKey);
    if (!rawRecord) {
      throw new BadRequestException('Code expired or invalid. Request a new one.');
    }

    let record: { codeHash: string; emailHash: string };
    try {
      record = JSON.parse(rawRecord) as { codeHash: string; emailHash: string };
    } catch {
      await this.redis.del(otpKey);
      throw new BadRequestException('Code expired or invalid. Request a new one.');
    }

    // Cheap early exit from a plain read. It is only a shortcut: the atomic count below is what
    // actually enforces the limit.
    const attempts = Number.parseInt((await this.redis.get(attemptsKey)) ?? '0', 10);
    if (attempts >= GUEST_CHECKOUT_OTP_MAX_ATTEMPTS) {
      throw new BadRequestException('Too many failed attempts. Request a new code.');
    }

    // Count this attempt atomically BEFORE comparing. Reading the counter, comparing and only
    // then writing it back loses updates under concurrency: a burst of parallel guesses would
    // all read the same low number and every one of them would get its own compare. Each
    // request now gets its own number here, and only the first MAX of them go on to compare.
    const { count } = await this.redis.incrementWithTtl(attemptsKey, GUEST_CHECKOUT_OTP_TTL_SECONDS);
    if (count > GUEST_CHECKOUT_OTP_MAX_ATTEMPTS) {
      throw new BadRequestException('Too many failed attempts. Request a new code.');
    }

    const emailMatches = this.safeHashEquals(
      record.emailHash,
      this.hashGuestEmail(normalizedEmail),
    );
    const codeMatches = emailMatches && (await bcrypt.compare(dto.otp, record.codeHash));
    if (!codeMatches) {
      if (count >= GUEST_CHECKOUT_OTP_MAX_ATTEMPTS) {
        await this.redis.del(otpKey);
        throw new BadRequestException('Too many failed attempts. Request a new code.');
      }
      throw new BadRequestException('Incorrect code. Please try again.');
    }
    // A right code is not a failed guess. Give the try back, so a buyer who fixes a mistake in the
    // attendee form and submits again is not locked out by the validation errors below.
    await this.redis.decrementIfPositive(attemptsKey);

    const leadEmail = dto.attendees[0]?.email?.trim().toLowerCase();
    if (!leadEmail || leadEmail !== normalizedEmail) {
      throw new BadRequestException('The confirmation email must match Attendee 1.');
    }

    const conflicts = await this.findGuestDuplicateConflicts(
      id,
      dto.attendees.map((attendee) => attendee.email),
    );
    if (conflicts.length > 0) {
      throw new ConflictException({
        message: 'This guest transaction is blocked because one or more attendee emails already have an active registration for this event.',
        conflicts,
      });
    }

    // Single use: deleting the code is the claim. It is a compare-and-delete on the exact record
    // verified above, so of two parallel requests carrying the right code exactly one sees 1 and
    // goes on; the other sees 0 and is refused here, before anything is written. (Claiming only
    // after the attendee writes let both through.) Comparing the record, not just deleting the
    // key, also means a request holding a code that was replaced while it ran cannot consume the
    // buyer's newer code.
    const remainingTtl = await this.redis.ttl(otpKey);
    const claimed = await this.redis.deleteIfEquals(otpKey, rawRecord);
    if (claimed !== 1) {
      throw new BadRequestException('This code was already used. Request a new one.');
    }

    const result = await this.updateAttendeesForRegistration(id, null, dto, true).catch(
      async (error: unknown) => {
        // The save failed, so give the code back for the rest of its life: the buyer fixes the
        // attendee form and submits again with the same code. Only if no code is stored, so it
        // never overwrites a newer one. If the save had in fact committed (the request died after
        // it), a repeat is refused by the registration's own status check in
        // updateAttendeesForRegistration: a committed save moves the order out of the statuses it
        // accepts (pending_payment / proof_submitted, or a free guest order not yet completed).
        await this.redis
          .setIfNotExists(
            otpKey,
            rawRecord,
            remainingTtl > 0 ? remainingTtl : GUEST_CHECKOUT_OTP_TTL_SECONDS,
          )
          .catch(() => {
            // The buyer will have to ask for a new code; say so for whoever is looking at the logs
            // (never the code, its hash or the address).
            this.logger.warn({ msg: 'Could not give a guest checkout code back after a failed save', regId: id });
          });
        throw error;
      },
    );
    await Promise.all([
      this.redis.del(attemptsKey),
      this.redis.del(this.guestOtpCooldownKey(id, record.emailHash)),
      this.redis.del(`guest-checkout-otp-sends:${id}`),
    ]);
    await this.audit.log({
      action: 'GUEST_REGISTRATION_CONFIRMED',
      entityType: 'Registration',
      entityId: id,
      registrationId: id,
      metadata: { emailStoredAsAttendeeContactOnly: true, beforePayment: detailsBeforePayment },
    });
    if (detailsBeforePayment) {
      const holdExpiresAt = await this.afterDetailsConfirmedBeforePayment(id, normalizedEmail);
      return { ...result, holdExpiresAt: holdExpiresAt?.toISOString() ?? null };
    }
    return result;
  }

  /** A live guest hold on a details-first (pilot) event, still unpaid. */
  private isDetailsFirstHold(
    registration: { status: string; eventId: string; holdExpiresAt: Date | null } | null,
  ): boolean {
    if (!registration || registration.status !== 'pending_payment') return false;
    if (!this.guestHold?.isDetailsFirstEvent(registration.eventId)) return false;
    return Boolean(registration.holdExpiresAt && registration.holdExpiresAt.getTime() > Date.now());
  }

  /**
   * Details-first (pilot): the buyer's details and email are confirmed, payment comes next.
   * The 60-minute payment window starts now (never shortened), and the buyer gets an email with a
   * link back to the payment page that works in any browser. Neither step may fail the request:
   * the details are already saved.
   */
  private async afterDetailsConfirmedBeforePayment(id: string, email: string): Promise<Date | null> {
    const policy = this.requireGuestHold();
    const now = new Date();
    const current = await this.prisma.registration.findUnique({
      where: { id },
      select: {
        holdExpiresAt: true,
        referenceNumber: true,
        event: { select: { slug: true, title: true } },
      },
    });
    if (!current?.holdExpiresAt) return null;
    const deadline = policy.laterOf(current.holdExpiresAt, policy.initialDeadline(now));
    // Conditional on still being a live unpaid guest hold, so a cleanup or upload always wins.
    const moved = await this.prisma.registration.updateMany({
      where: { id, userId: null, status: 'pending_payment', holdExpiresAt: { gt: now } },
      data: { holdExpiresAt: deadline },
    });
    if (moved.count !== 1) return current.holdExpiresAt;
    try {
      const webBase = this.config.get<string>('webUrl') ?? 'https://axontickets.online';
      // The link outlives the hold by the retention window: a buyer who pays a little late can
      // still open the order and upload (resumeGuest decides what a released order allows).
      const linkExpiresAt = new Date(deadline.getTime() + policy.unpaidRetentionHours * 3_600_000);
      const resumeUrl =
        `${webBase}/events/${current.event.slug}/register/resume` +
        `#t=${policy.signResumeToken(id, linkExpiresAt)}`;
      const sent = await this.emailService.sendGuestDetailsSavedEmail(email, {
        eventTitle: current.event.title,
        referenceNumber: current.referenceNumber,
        resumeUrl,
        holdExpiresAt: deadline,
      });
      if (!sent) this.logger.warn({ msg: 'Details-first payment link email was not sent', regId: id });
    } catch (err: unknown) {
      // Only the error type: a provider message can contain the recipient address.
      this.logger.warn({ msg: 'Details-first payment link email failed', regId: id, errType: (err as Error)?.name ?? 'Error' });
    }
    return deadline;
  }

  // ── Guest order recovery: claim by verified email and organizer ownership link ──

  /**
   * A signed-in buyer whose account email equals the lead attendee email of guest orders gets
   * those orders attached to the account. Signing in proved control of that inbox, and the inbox
   * already receives every email (and the ticket) for those orders, so this reveals nothing new.
   * Never touches orders that already have an owner.
   *
   * Two guards (security review): the match is EXACT (never ILIKE, where `_` and `%` are
   * wildcards, so `a_b@x` must not pick up `a.b@x`'s orders), and only orders whose lead email was
   * itself proven with the guest email code (`GUEST_REGISTRATION_CONFIRMED`) are claimable. Orders
   * whose lead email nobody verified (on-site walk-ins, the legacy guest path) need the organizer's
   * ownership link instead, so nobody can plant an order on someone else's account.
   */
  async claimGuestOrdersByEmail(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, isVerified: true },
    });
    const email = user?.email?.trim().toLowerCase();
    if (!email || !user?.isVerified) return { claimed: [] as Array<{ id: string; referenceNumber: string }> };

    // Lead emails are stored trimmed and lower-cased (toAttendeeData), so an exact `=` is right.
    // `pending_payment` is never auto-claimed: a guest tab may be mid-checkout with its token,
    // and claiming would cut it off. An unpaid order that needs rescuing uses the organizer link.
    const autoClaimStatuses = [...CLAIMABLE_BY_EMAIL_STATUSES, 'cancelled'].filter((status) => status !== 'pending_payment');
    const candidates = await this.prisma.registration.findMany({
      where: {
        userId: null,
        status: { in: autoClaimStatuses as any[] },
        attendees: { some: { isLead: true, email: { equals: email } } },
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: {
        id: true,
        eventId: true,
        referenceNumber: true,
        status: true,
        attendees: { where: { isLead: true }, select: { email: true }, take: 1 },
      },
    });
    const exact = candidates.filter((candidate) => candidate.attendees[0]?.email?.trim().toLowerCase() === email);
    if (exact.length === 0) return { claimed: [] as Array<{ id: string; referenceNumber: string }> };
    const proven = await this.prisma.auditLog.findMany({
      where: { registrationId: { in: exact.map((candidate) => candidate.id) }, action: 'GUEST_REGISTRATION_CONFIRMED' },
      select: { registrationId: true },
    });
    const provenIds = new Set(proven.map((row) => row.registrationId));

    const claimed: Array<{ id: string; referenceNumber: string }> = [];
    for (const candidate of exact) {
      if (!provenIds.has(candidate.id)) continue;
      if (candidate.status === 'cancelled' && !(await this.latePaymentAllowed(candidate.id))) continue;
      // One account, one active registration per event (same rule as claimCompletedGuest).
      if (await this.hasOtherActiveRegistration(userId, candidate.eventId, candidate.id)) continue;
      const linked = await this.linkGuestOrderToUser(candidate.id, userId, 'REGISTRATION_CLAIMED_BY_EMAIL', {
        status: candidate.status,
      });
      if (linked) claimed.push({ id: candidate.id, referenceNumber: candidate.referenceNumber });
    }
    if (claimed.length > 0) {
      this.logger.log({ msg: 'Guest orders claimed by verified email', userId, count: claimed.length });
    }
    return { claimed };
  }

  /** Whether a released order may still take a late payment proof (see guest-order-recovery.ts). */
  async latePaymentAllowed(id: string): Promise<boolean> {
    const facts = await readLatePaymentFacts(this.prisma, id);
    if (!facts) return false;
    return latePaymentWindowOpen(facts, this.guestHold?.unpaidRetentionHours ?? 72);
  }

  /** Attaches an unowned order to an account. Conditional on still having no owner. */
  private async linkGuestOrderToUser(
    id: string,
    userId: string,
    auditAction: string,
    metadata: Record<string, unknown>,
    performedById: string = userId,
  ): Promise<boolean> {
    // The owner change and its audit row commit together, or not at all.
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.registration.updateMany({
        where: { id, userId: null },
        data: {
          userId,
          guestEmail: null,
          guestAccessTokenHash: null,
          accountConsent: true,
          accountConsentAt: new Date(),
        },
      });
      if (updated.count !== 1) return false;
      await this.audit.logWith(tx, {
        action: auditAction,
        entityType: 'Registration',
        entityId: id,
        registrationId: id,
        performedById,
        metadata: { ...metadata, linkedUserId: userId },
      });
      return true;
    });
  }

  /** True when this account already has another active registration for the event. */
  private async hasOtherActiveRegistration(userId: string, eventId: string, exceptId: string): Promise<boolean> {
    const other = await this.prisma.registration.findFirst({
      where: {
        id: { not: exceptId },
        userId,
        eventId,
        status: { in: [...ACTIVE_REGISTRATION_STATUSES] as any[] },
      },
      select: { id: true },
    });
    return Boolean(other);
  }

  /**
   * The organizer (event access already checked by the caller) sends the buyer a one-time link.
   * The buyer opens it, signs in with THAT email, and the order is attached to their account.
   * Two separate proofs: the organizer confirmed the payment, the buyer proves the inbox.
   */
  async sendOwnershipLink(id: string, actorUserId: string, rawEmail: string, actorIsPlatformAdmin = false) {
    const email = rawEmail.trim().toLowerCase();
    const registration = await this.prisma.registration.findUnique({
      where: { id },
      select: {
        id: true,
        userId: true,
        status: true,
        referenceNumber: true,
        eventId: true,
        event: { select: { title: true } },
        attendees: { where: { isLead: true }, select: { email: true }, take: 1 },
      },
    });
    if (!registration) throw new NotFoundException('Registration not found');
    // An order that already names its buyer goes only to that address. Sending it anywhere else
    // (a typo in the order, a lost inbox) is a platform-admin decision, so no organizer team member
    // can move a customer's order to an address of their choosing.
    const leadEmail = registration.attendees?.[0]?.email?.trim().toLowerCase();
    if (leadEmail && leadEmail !== email && !actorIsPlatformAdmin) {
      throw new ForbiddenException(
        "This order's email is different. Send the link to the email on the order, or ask Axon support to send it to another address.",
      );
    }
    if (registration.userId) {
      throw new BadRequestException('This order is already linked to an account. The buyer can sign in to see it.');
    }
    const statusAllowed =
      (OWNERSHIP_LINK_STATUSES as readonly string[]).includes(registration.status) ||
      (registration.status === 'cancelled' && (await this.latePaymentAllowed(id)));
    if (!statusAllowed) {
      throw new BadRequestException('This order can no longer be linked to an account.');
    }
    // Only the account with this email can use the link, and the claim refuses an account that
    // already has an active order for the event (one order per account per event). Say so now,
    // before any link is sent or counted, instead of sending a link that cannot work. This tells
    // the organizer nothing new: they can already see the orders for their own event.
    const recipientAccount = await this.prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (recipientAccount && (await this.hasOtherActiveRegistration(recipientAccount.id, registration.eventId, id))) {
      throw new ConflictException({
        message:
          "This email's account already has an order for this event, so the link would not work. Ask the buyer for a different email address they own.",
        code: OWNERSHIP_LINK_ACCOUNT_HAS_ORDER,
      });
    }

    const sends = await this.redis.incrementWithTtl(`ownership-link-sends:${id}`, 86_400);
    if (sends.count > OWNERSHIP_LINKS_PER_ORDER_PER_DAY) {
      throw new HttpException(
        { message: 'Too many links were sent for this order today. Please try again tomorrow.', retryAfterSeconds: sends.ttlSeconds },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const token = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const pointerKey = `ownership-link-current:${id}`;
    const previous = await this.redis.get(pointerKey);
    if (previous) await this.redis.del(`ownership-link:${previous}`);
    await this.redis.set(
      `ownership-link:${tokenHash}`,
      JSON.stringify({ registrationId: id, email, issuedBy: actorUserId }),
      OWNERSHIP_LINK_TTL_SECONDS,
    );
    await this.redis.set(pointerKey, tokenHash, OWNERSHIP_LINK_TTL_SECONDS);

    const webBase = this.config.get<string>('webUrl') ?? 'https://axontickets.online';
    const sent = await this.emailService.sendOwnershipLinkEmail(email, {
      eventTitle: registration.event.title,
      referenceNumber: registration.referenceNumber,
      claimUrl: `${webBase}/claim-order#t=${token}`,
      expiresInHours: OWNERSHIP_LINK_TTL_SECONDS / 3600,
    });
    if (!sent) {
      await Promise.all([this.redis.del(`ownership-link:${tokenHash}`), this.redis.del(pointerKey)]);
      await this.redis.decrementIfPositive(`ownership-link-sends:${id}`);
      throw new ServiceUnavailableException('We could not send the email right now. Please try again.');
    }

    await this.audit.log({
      action: 'REGISTRATION_OWNERSHIP_LINK_SENT',
      entityType: 'Registration',
      entityId: id,
      registrationId: id,
      performedById: actorUserId,
      // Only the domain: enough to recognise a typo, without copying the address into the log.
      metadata: { recipientDomain: email.split('@')[1] ?? null },
    });
    return { message: 'Link sent', expiresInHours: OWNERSHIP_LINK_TTL_SECONDS / 3600 };
  }

  /** The buyer, signed in, uses the organizer's link. Single use; the link email must match. */
  async claimByOwnershipLink(rawToken: string, userId: string) {
    const notValid = () =>
      new NotFoundException('This link is no longer valid. Ask the organizer to send you a new one.');
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!OWNERSHIP_LINK_TOKEN_PATTERN.test(token)) throw notValid();
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const key = `ownership-link:${tokenHash}`;
    const raw = await this.redis.get(key);
    if (!raw) throw notValid();
    let record: { registrationId?: string; email?: string };
    try {
      record = JSON.parse(raw) as { registrationId?: string; email?: string };
    } catch {
      throw notValid();
    }
    if (!record.registrationId || !record.email) throw notValid();

    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true, isVerified: true } });
    if (!user?.isVerified) throw notValid();
    if (!user.email || user.email.trim().toLowerCase() !== record.email) {
      throw new BadRequestException({
        message: 'This link was sent to a different email address. Sign out, then sign in with the email that received the link.',
        code: 'OWNERSHIP_LINK_EMAIL_MISMATCH',
      });
    }

    const registration = await this.prisma.registration.findUnique({
      where: { id: record.registrationId },
      select: { id: true, userId: true, eventId: true, referenceNumber: true, event: { select: { slug: true } } },
    });
    if (!registration) throw notValid();
    if (registration.userId === userId) {
      await this.redis.deleteIfEquals(key, raw);
      return { registrationId: registration.id, referenceNumber: registration.referenceNumber, eventSlug: registration.event.slug };
    }
    if (registration.userId) {
      throw new ConflictException({
        message: 'This order is already linked to another account. Please contact the organizer.',
        code: OWNERSHIP_LINK_ORDER_TAKEN,
      });
    }
    // The link stays stored: it is not used up, but it cannot work for this account while the
    // other order is active. The buyer needs a new link sent to a different email they own.
    if (await this.hasOtherActiveRegistration(userId, registration.eventId, registration.id)) {
      throw new ConflictException({
        message:
          "Your account already has an order for this event, so this order can't be added to it. Ask the organizer to send the link to a different email address you own.",
        code: OWNERSHIP_LINK_ACCOUNT_HAS_ORDER,
      });
    }
    // Single use: removing the stored link is the claim, so two tabs cannot both use it.
    if ((await this.redis.deleteIfEquals(key, raw)) !== 1) throw notValid();
    const linked = await this.linkGuestOrderToUser(
      registration.id,
      userId,
      'REGISTRATION_OWNERSHIP_LINK_CLAIMED',
      {},
    );
    if (!linked) {
      // Attached a moment ago by the email claim for this same account: that is a success.
      const now = await this.prisma.registration.findUnique({ where: { id: registration.id }, select: { userId: true } });
      if (now?.userId === userId) {
        return { registrationId: registration.id, referenceNumber: registration.referenceNumber, eventSlug: registration.event.slug };
      }
      throw new ConflictException({
        message: 'This order is already linked to another account. Please contact the organizer.',
        code: OWNERSHIP_LINK_ORDER_TAKEN,
      });
    }
    await this.redis.del(`ownership-link-current:${registration.id}`);
    return { registrationId: registration.id, referenceNumber: registration.referenceNumber, eventSlug: registration.event.slug };
  }

  async claimAndComplete(
    id: string,
    token: string | undefined,
    userId: string,
    dto: UpdateRegistrationAttendeesDto,
  ) {
    await this.assertGuestAccess(id, token);
    this.validateAttendeeDemographics(dto.attendees);

    const [registration, user] = await Promise.all([
      this.prisma.registration.findUnique({
        where: { id },
        include: {
          attendees: { orderBy: { isLead: 'desc' } },
          event: { select: { id: true, title: true, slug: true, eventType: true, runningConfig: true, startsAt: true } },
        },
      }),
      this.prisma.user.findUnique({ where: { id: userId } }),
    ]);
    if (!registration || !user) throw new NotFoundException('Registration not found');
    if (
      registration.userId !== null ||
      registration.status !== 'proof_submitted' ||
      registration.attendeesCompletedAt
    ) {
      throw new BadRequestException('This checkout can no longer be linked to an account.');
    }
    if (dto.attendees.length !== registration.attendeeCount) {
      throw new BadRequestException(
        `Expected ${registration.attendeeCount} attendee(s) — cannot change quantity`,
      );
    }
    const lead = dto.attendees[0];
    if (lead.email.trim().toLowerCase() !== user.email.toLowerCase()) {
      throw new BadRequestException('Attendee 1 email must match the verified account email.');
    }
    this.validateRunningAttendees(registration.event, dto.attendees);

    const duplicate = await this.prisma.registration.findFirst({
      where: {
        id: { not: id },
        userId,
        eventId: registration.eventId,
        status: { in: [...ACTIVE_REGISTRATION_STATUSES] as any[] },
      },
      select: { id: true },
    });
    if (duplicate) {
      throw new BadRequestException(
        'This account already has an active registration for the event.',
      );
    }

    const profileUpdate: Prisma.UserUpdateInput = {
      firstName: lead.firstName.trim(),
      lastName: lead.lastName.trim(),
      phone: lead.phone?.trim() || null,
      company: lead.company?.trim() || null,
      jobTitle: lead.jobTitle?.trim() || null,
      city: lead.city?.trim() || null,
      birthday: lead.birthday ? new Date(`${lead.birthday}T00:00:00.000Z`) : null,
      gender: lead.gender || null,
    };

    await this.prisma.$transaction(async (tx) => {
      if (registration.attendees.length > 0) {
        await tx.attendee.deleteMany({ where: { registrationId: id } });
      }
      await tx.attendee.createMany({
        data: dto.attendees.map((attendee, index) => ({
          ...this.toAttendeeData(attendee, index, registration.event),
          registrationId: id,
          eventId: registration.eventId,
        })),
      });
      await tx.registration.update({
        where: { id },
        data: {
          userId,
          guestEmail: null,
          guestAccessTokenHash: null,
          accountConsent: true,
          accountConsentAt: new Date(),
          attendeesCompletedAt: new Date(),
          status: 'pending_approval',
          ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
        },
      });
      await tx.user.update({ where: { id: userId }, data: profileUpdate });
    });

    await this.audit.log({
      action: 'REGISTRATION_LINKED_TO_VERIFIED_ACCOUNT',
      entityType: 'Registration',
      entityId: id,
      registrationId: id,
      performedById: userId,
    });
    await this.sendSubmissionEmails(
      registration.referenceNumber,
      registration.event.title,
      registration.event.slug,
      dto.attendees,
      id,
      'activated',
    );
    return {
      message: 'Registration confirmed and account updated.',
      registrationId: id,
      referenceNumber: registration.referenceNumber,
      status: 'pending_approval',
    };
  }

  async checkGuestDuplicates(
    id: string,
    token: string | undefined,
    emails: string[],
  ) {
    await this.assertGuestAccess(id, token);
    return { conflicts: await this.findGuestDuplicateConflicts(id, emails) };
  }

  async claimCompletedGuest(id: string, token: string | undefined, userId: string) {
    await this.assertGuestAccess(id, token);
    const [registration, user] = await Promise.all([
      this.prisma.registration.findUnique({
        where: { id },
        include: { attendees: { where: { isLead: true }, take: 1 } },
      }),
      this.prisma.user.findUnique({ where: { id: userId } }),
    ]);
    if (!registration || !user) throw new NotFoundException('Registration not found');
    if (
      registration.userId !== null
      || registration.status !== 'pending_approval'
      || !registration.attendeesCompletedAt
    ) {
      throw new BadRequestException('This guest registration can no longer be linked.');
    }
    const leadEmail = registration.attendees[0]?.email?.toLowerCase();
    if (!leadEmail || leadEmail !== user.email.toLowerCase()) {
      throw new BadRequestException('Verify the lead registrant email before linking this registration.');
    }
    const duplicate = await this.prisma.registration.findFirst({
      where: {
        id: { not: id },
        userId,
        eventId: registration.eventId,
        status: { in: [...ACTIVE_REGISTRATION_STATUSES] as any[] },
      },
      select: { id: true },
    });
    if (duplicate) throw new ConflictException('This account already has an active registration for the event.');

    await this.prisma.registration.update({
      where: { id },
      data: {
        userId,
        guestEmail: null,
        guestAccessTokenHash: null,
        accountConsent: true,
        accountConsentAt: new Date(),
      },
    });
    await this.audit.log({
      action: 'COMPLETED_GUEST_REGISTRATION_LINKED',
      entityType: 'Registration',
      entityId: id,
      registrationId: id,
      performedById: userId,
    });
    return { registrationId: id, referenceNumber: registration.referenceNumber };
  }

  private async findGuestDuplicateConflicts(id: string, emails: string[]) {
    const normalizedEmails = [...new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))];
    if (normalizedEmails.length === 0) return [];
    const current = await this.prisma.registration.findUnique({
      where: { id },
      select: { eventId: true },
    });
    if (!current) throw new NotFoundException('Registration not found');
    const matches = await this.prisma.registration.findMany({
      where: {
        id: { not: id },
        eventId: current.eventId,
        status: { in: [...ACTIVE_REGISTRATION_STATUSES] as any[] },
        OR: [
          { guestEmail: { in: normalizedEmails, mode: 'insensitive' } },
          { attendees: { some: { email: { in: normalizedEmails, mode: 'insensitive' } } } },
        ],
      },
      select: {
        referenceNumber: true,
        createdAt: true,
        guestEmail: true,
        attendees: {
          where: { email: { in: normalizedEmails, mode: 'insensitive' } },
          select: { firstName: true, lastName: true, email: true },
          take: 10,
        },
      },
      take: 10,
    });
    return matches.flatMap((registration) => {
      if (registration.attendees.length > 0) {
        return registration.attendees.map((attendee) => ({
          email: attendee.email ?? '',
          attendeeName: `${attendee.firstName.slice(0, 1)}*** ${attendee.lastName.slice(0, 1)}***`,
          transactionDate: registration.createdAt.toISOString(),
          referenceNumber: `••••${registration.referenceNumber.slice(-4)}`,
        }));
      }
      return [{
        email: registration.guestEmail ?? '',
        attendeeName: 'Previous guest registrant',
        transactionDate: registration.createdAt.toISOString(),
        referenceNumber: `••••${registration.referenceNumber.slice(-4)}`,
      }];
    });
  }

  private hashGuestEmail(email: string) {
    return createHash('sha256').update(email).digest('hex');
  }

  /**
   * Guest email claims are unique per (event, email) and were never released, so an email used
   * by an order that was later rejected or cancelled stayed blocked for the event: the buyer paid,
   * passed the code check, then hit a conflict at the very last step. A claim now counts only
   * while its order is still in an active status; anything else is dropped before claiming.
   * A claim left by this same order (a retry) is dropped and made again.
   */
  private async releaseStaleGuestEmailClaimsTx(
    tx: Prisma.TransactionClient,
    eventId: string,
    registrationId: string,
    emailHashes: string[],
  ) {
    if (emailHashes.length === 0) return;
    const existing = await tx.guestRegistrationEmailClaim.findMany({
      where: { eventId, emailHash: { in: emailHashes } },
      select: { id: true, registrationId: true },
    });
    if (existing.length === 0) return;

    const otherOrderIds = [
      ...new Set(existing.map((claim) => claim.registrationId).filter((owner) => owner !== registrationId)),
    ];
    const stillActive =
      otherOrderIds.length > 0
        ? await tx.registration.findMany({
            where: { id: { in: otherOrderIds }, status: { in: [...ACTIVE_REGISTRATION_STATUSES] as any[] } },
            select: { id: true },
          })
        : [];
    const activeIds = new Set(stillActive.map((order) => order.id));
    const staleClaimIds = existing
      .filter((claim) => !activeIds.has(claim.registrationId))
      .map((claim) => claim.id);
    if (staleClaimIds.length > 0) {
      await tx.guestRegistrationEmailClaim.deleteMany({ where: { id: { in: staleClaimIds } } });
    }
  }

  private safeHashEquals(left: string, right: string) {
    const leftBuffer = Buffer.from(left);
    const rightBuffer = Buffer.from(right);
    return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
  }

  private toAttendeeData(
    attendee: AttendeeDto,
    index: number,
    event?: { eventType: string; runningConfig: Prisma.JsonValue; startsAt: Date },
  ) {
    const ageGroup = event ? this.runningAgeGroupSnapshot(event, attendee) : null;
    return {
      firstName: attendee.firstName.trim(),
      lastName: attendee.lastName.trim(),
      email: attendee.email.trim().toLowerCase(),
      phone: attendee.phone?.trim() || null,
      company: attendee.company?.trim() || null,
      jobTitle: attendee.jobTitle?.trim() || null,
      birthday: attendee.birthday ? new Date(`${attendee.birthday}T00:00:00.000Z`) : null,
      ageAtEvent: ageGroup?.age ?? null,
      ageGroupName: ageGroup?.name ?? null,
      gender: attendee.gender || null,
      city: attendee.city?.trim() || null,
      raceDistance: attendee.raceDistance?.trim() || null,
      raceDivision: attendee.raceDivision?.trim() || null,
      genderIdentity: attendee.genderIdentity?.trim() || null,
      emergencyContactName: attendee.emergencyContactName?.trim() || null,
      emergencyContactPhone: attendee.emergencyContactPhone?.trim() || null,
      emergencyContactRelationship: attendee.emergencyContactRelationship?.trim() || null,
      merchandiseSize: attendee.merchandiseSize?.trim() || null,
      claimMethod: attendee.claimMethod ?? null,
      deliveryAddress: attendee.deliveryAddress
        ? (attendee.deliveryAddress as unknown as Prisma.InputJsonValue)
        : Prisma.JsonNull,
      isLead: index === 0,
    };
  }

  private async createAdmissionLineItemsTx(
    tx: Prisma.TransactionClient,
    registrationId: string,
    tierId: string,
    tierName: string,
    attendeeCount: number,
    unitPrice: number,
    fees: number,
    discount: number,
  ) {
    const lines: Prisma.RegistrationLineItemUncheckedCreateInput[] = [
      {
        registrationId,
        kind: 'admission',
        sourceId: tierId,
        nameSnapshot: tierName,
        quantity: attendeeCount,
        unitPrice: new Prisma.Decimal(unitPrice),
        total: new Prisma.Decimal(unitPrice).mul(attendeeCount).toDecimalPlaces(2),
      },
    ];
    if (discount > 0) {
      lines.push({
        registrationId,
        kind: 'discount',
        nameSnapshot: 'Referral discount',
        quantity: 1,
        unitPrice: new Prisma.Decimal(discount).neg(),
        total: new Prisma.Decimal(discount).neg(),
      });
    }
    if (fees > 0) {
      lines.push({
        registrationId,
        kind: 'fee',
        nameSnapshot: 'Platform fee',
        quantity: 1,
        unitPrice: new Prisma.Decimal(fees),
        total: new Prisma.Decimal(fees),
      });
    }
    await tx.registrationLineItem.createMany({ data: lines });
  }

  private selectedSubEventsFromAgenda(agenda: Prisma.JsonValue, ids?: string[], fallbackId?: string): SelectedSubEvent[] {
    const requestedIds = [
      ...new Set(
        [...(ids ?? []), fallbackId]
          .filter((id): id is string => Boolean(id?.trim()))
          .map((id) => id.trim()),
      ),
    ];
    if (requestedIds.length === 0) return [];

    return requestedIds.map((id) => {
      const item = resolveAgendaSubEvent(agenda, id);
      if (!item) {
        throw new BadRequestException('One or more selected sub-events are no longer available. Please refresh the form and choose again.');
      }
      return {
        id: item.id,
        title: item.title,
        ...(item.time ? { time: item.time } : {}),
      };
    });
  }

  private summarizeSubEvents(items: SelectedSubEvent[]) {
    if (items.length === 0) return null;
    if (items.length === 1) return items[0].time ? `${items[0].time} - ${items[0].title}` : items[0].title;
    return `${items.length} sub-events selected`;
  }

  async validateReferralCode(dto: ValidateReferralCodeDto) {
    const tier = await this.prisma.ticketTier.findFirst({
      where: { id: dto.tierId, eventId: dto.eventId },
      select: { price: true, event: { select: { isFree: true } } },
    });
    if (!tier) throw new NotFoundException('Ticket tier not found');
    const referral = await this.prisma.referralCode.findFirst({
      where: { eventId: dto.eventId, code: dto.code.trim().toUpperCase() },
    });
    const subtotal = (tier.event.isFree ? 0 : Number(tier.price)) * dto.attendeeCount;
    const result = await this.evaluateReferral(this.prisma, referral, dto.tierId, subtotal);
    return {
      valid: true,
      code: referral!.code,
      name: referral!.name,
      discount: result.discount,
      subtotal,
      discountedSubtotal: Math.max(0, subtotal - result.discount),
    };
  }

  private async evaluateReferral(
    db: Pick<Prisma.TransactionClient, 'referralCodeUsage'>,
    referral: { id: string; code: string; isActive: boolean; validFrom: Date | null; validUntil: Date | null; maxUses: number | null; applicableTierIds: Prisma.JsonValue; discountType: string; discountValue: Prisma.Decimal } | null,
    tierId: string,
    subtotal: number,
  ) {
    if (!referral || !referral.isActive) throw new BadRequestException('Referral code is invalid or inactive.');
    const now = new Date();
    if (referral.validFrom && referral.validFrom > now) throw new BadRequestException('Referral code is not active yet.');
    if (referral.validUntil && referral.validUntil < now) throw new BadRequestException('Referral code has expired.');
    const tierIds = Array.isArray(referral.applicableTierIds) ? referral.applicableTierIds.filter((v): v is string => typeof v === 'string') : [];
    if (tierIds.length > 0 && !tierIds.includes(tierId)) throw new BadRequestException('Referral code does not apply to this ticket tier.');
    if (referral.maxUses) {
      const used = await db.referralCodeUsage.count({ where: { referralCodeId: referral.id } });
      if (used >= referral.maxUses) throw new BadRequestException('Referral code usage limit has been reached.');
    }
    const value = Number(referral.discountValue);
    const raw = referral.discountType === 'percentage' ? subtotal * (value / 100) : value;
    return { discount: Math.max(0, Math.min(subtotal, Math.round(raw * 100) / 100)) };
  }

  private validateAttendeeDemographics(attendees: Array<{ birthday?: string; city?: string }>) {
    const today = new Date();
    const earliest = new Date(Date.UTC(today.getUTCFullYear() - 120, today.getUTCMonth(), today.getUTCDate()));
    for (const attendee of attendees) {
      if (!attendee.birthday && !attendee.city?.trim()) continue;
      if (!attendee.birthday) continue;
      const birthday = new Date(`${attendee.birthday}T00:00:00.000Z`);
      if (!Number.isFinite(birthday.getTime()) || birthday > today || birthday < earliest) {
        throw new BadRequestException('Birthday must be a valid past date within the last 120 years.');
      }
    }
  }

  private validateRunningAttendees(
    event: { eventType: string; runningConfig: Prisma.JsonValue; startsAt: Date },
    attendees: CreateRegistrationDto['attendees'],
  ) {
    if (event.eventType !== 'running' || !attendees?.length) return;
    if (!event.runningConfig || typeof event.runningConfig !== 'object' || Array.isArray(event.runningConfig)) {
      throw new BadRequestException('This running event is missing its registration configuration.');
    }
    const config = event.runningConfig as Record<string, unknown>;
    const distances = Array.isArray(config.distances)
      ? config.distances
          .flatMap((item) =>
            item && typeof item === 'object' && !Array.isArray(item)
              ? [
                  String((item as Record<string, unknown>).name ?? ''),
                  String((item as Record<string, unknown>).code ?? ''),
                ]
              : [],
          )
          .filter(Boolean)
      : [];
    const divisions = Array.isArray(config.raceDivisions)
      ? config.raceDivisions.filter((item): item is string => typeof item === 'string')
      : [];
    const identities = Array.isArray(config.genderIdentityOptions)
      ? config.genderIdentityOptions.filter((item): item is string => typeof item === 'string')
      : [];
    const sizes = Array.isArray(config.merchandiseSizes)
      ? config.merchandiseSizes.filter((item): item is string => typeof item === 'string')
      : [];
    const claimMethods = Array.isArray(config.claimMethods)
      ? config.claimMethods.filter((item): item is string => typeof item === 'string')
      : [];

    attendees.forEach((attendee, index) => {
      const label = `Attendee ${index + 1}`;
      if (!attendee.birthday) {
        throw new BadRequestException(`${label} requires a birthday for event-day age classification.`);
      }
      this.runningAgeGroupSnapshot(event, attendee, label);
      if (!attendee.raceDistance || !distances.includes(attendee.raceDistance)) {
        throw new BadRequestException(`${label} must select a configured race distance.`);
      }
      if (!attendee.raceDivision || !divisions.includes(attendee.raceDivision)) {
        throw new BadRequestException(`${label} must select a configured race division.`);
      }
      if (attendee.genderIdentity && !identities.includes(attendee.genderIdentity)) {
        throw new BadRequestException(`${label} selected an unsupported gender identity option.`);
      }
      if (!attendee.emergencyContactName || !attendee.emergencyContactPhone) {
        throw new BadRequestException(`${label} requires an emergency contact name and phone number.`);
      }
      if (!attendee.merchandiseSize || !sizes.includes(attendee.merchandiseSize)) {
        throw new BadRequestException(`${label} must select a configured merchandise size.`);
      }
      if (!attendee.claimMethod || !claimMethods.includes(attendee.claimMethod)) {
        throw new BadRequestException(`${label} must select a supported claim method.`);
      }
      if (attendee.claimMethod === 'delivery' && !attendee.deliveryAddress) {
        throw new BadRequestException(`${label} requires a delivery address.`);
      }
    });
  }

  private runningAgeGroupSnapshot(
    event: { eventType: string; runningConfig: Prisma.JsonValue; startsAt: Date },
    attendee: Pick<AttendeeDto, 'birthday'>,
    label = 'Attendee',
  ) {
    if (event.eventType !== 'running' || !attendee.birthday) return null;
    const birthdayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(attendee.birthday);
    const birthday = new Date(`${attendee.birthday}T00:00:00.000Z`);
    if (!birthdayMatch || !Number.isFinite(birthday.getTime())) {
      throw new BadRequestException(`${label} must provide a valid birthday.`);
    }
    const eventParts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Manila',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(event.startsAt);
    const eventYear = Number(eventParts.find((part) => part.type === 'year')?.value);
    const eventMonth = Number(eventParts.find((part) => part.type === 'month')?.value);
    const eventDay = Number(eventParts.find((part) => part.type === 'day')?.value);
    const birthdayYear = Number(birthdayMatch[1]);
    const birthdayMonth = Number(birthdayMatch[2]);
    const birthdayDay = Number(birthdayMatch[3]);
    let age = eventYear - birthdayYear;
    const birthdayHasNotOccurred =
      eventMonth < birthdayMonth ||
      (eventMonth === birthdayMonth && eventDay < birthdayDay);
    if (birthdayHasNotOccurred) age -= 1;

    const config = event.runningConfig as Record<string, unknown> | null;
    const groups = Array.isArray(config?.ageGroups)
      ? config.ageGroups.filter(
          (item): item is { name: string; minAge: number; maxAge: number } =>
            Boolean(item) && typeof item === 'object' && !Array.isArray(item) &&
            typeof (item as Record<string, unknown>).name === 'string' &&
            typeof (item as Record<string, unknown>).minAge === 'number' &&
            typeof (item as Record<string, unknown>).maxAge === 'number',
        )
      : [];
    const group = groups.find((item) => age >= item.minAge && age <= item.maxAge);
    if (!group) {
      throw new BadRequestException(
        `${label}'s age on the event date (${age}) is not covered by a configured age group.`,
      );
    }
    return { age, name: group.name };
  }

  private distanceCode(runningConfig: Prisma.JsonValue, distanceName: string) {
    if (!runningConfig || typeof runningConfig !== 'object' || Array.isArray(runningConfig)) {
      return distanceName.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 12) || 'RACE';
    }
    const distances = (runningConfig as Record<string, unknown>).distances;
    if (!Array.isArray(distances)) return 'RACE';
    const match = distances.find((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      return String((item as Record<string, unknown>).name ?? '') === distanceName;
    });
    if (!match || typeof match !== 'object' || Array.isArray(match)) return 'RACE';
    return String((match as Record<string, unknown>).code ?? 'RACE')
      .replace(/[^A-Za-z0-9]/g, '')
      .toUpperCase()
      .slice(0, 12) || 'RACE';
  }

  async findMine(userId: string, page = 1, limit = 20) {
    const safePage = Math.max(1, page);
    const safeLimit = Math.min(limit, 50);
    const skip = (safePage - 1) * safeLimit;

    const [total, items] = await Promise.all([
      this.prisma.registration.count({ where: { userId } }),
      this.prisma.registration.findMany({
        where: { userId },
        skip,
        take: safeLimit,
        orderBy: { createdAt: 'desc' },
        include: {
          event: {
            select: {
              title: true,
              slug: true,
              startsAt: true,
              venue: true,
              imageUrl: true,
            },
          },
          lineItems: { where: { kind: 'inclusion' }, select: { quantity: true, total: true } },
        },
      }),
    ]);

    return {
      data: items.map((r) => ({
        id: r.id,
        referenceNumber: r.referenceNumber,
        eventTitle: r.event.title,
        eventSlug: r.event.slug,
        eventStartsAt: r.event.startsAt.toISOString(),
        eventVenue: r.event.venue,
        eventImageUrl: r.event.imageUrl,
        tierName: r.tierName,
        attendeeCount: r.attendeeCount,
        total: Number(r.total),
        isFree: Number(r.total) === 0,
        currency: r.currency,
        status: r.status,
        createdAt: r.createdAt.toISOString(),
        inclusionCount: r.lineItems.reduce((sum, item) => sum + item.quantity, 0),
        inclusionSubtotal: r.lineItems.reduce((sum, item) => sum + Number(item.total), 0),
      })),
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  /**
   * Check whether the current user already has an active (non-cancelled / non-rejected)
   * registration for a given event. Used to prevent duplicate registrations.
   */
  async checkForEvent(userId: string, eventId: string) {
    const reg = await this.prisma.registration.findFirst({
      where: {
        userId,
        eventId,
        status: { notIn: ['cancelled', 'rejected'] },
      },
      select: {
        id: true,
        referenceNumber: true,
        status: true,
        tierName: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    return {
      hasRegistration: !!reg,
      registration: reg
        ? {
            id: reg.id,
            referenceNumber: reg.referenceNumber,
            status: reg.status,
            tierName: reg.tierName,
          }
        : null,
    };
  }

  /**
   * The owner is looking at an unpaid hold whose deadline has passed (the 5-minute cleanup has
   * not run yet): release it now so the page can say so truthfully. The shared helper re-checks
   * the deadline and the absence of a payment proof under the row lock.
   */
  private async releaseIfHoldExpired(id: string, userId: string): Promise<void> {
    if (!this.holds) return;
    const current = await this.prisma.registration.findFirst({
      where: { id, userId, status: 'pending_payment', holdExpiresAt: { lt: new Date() } },
      select: { id: true },
    });
    if (!current) return;
    const now = new Date();
    await this.holds.releasePendingHold(current.id, {
      reason: 'Hold expired',
      auditAction: 'REGISTRATION_AUTO_CANCELLED',
      inclusionMovement: 'expire',
      onlyIfExpired: { now, legacyCutoff: new Date(now.getTime() - 24 * 3_600_000) },
    });
  }

  async findById(id: string, userId: string) {
    // A read must never fail because of housekeeping; cleanup will catch up.
    await this.releaseIfHoldExpired(id, userId).catch((err: unknown) =>
      this.logger.warn(`Could not release expired hold on read: ${(err as Error).message}`),
    );
    const reg = await this.prisma.registration.findFirst({
      where: { id, userId },
      include: {
        event: {
          select: {
            title: true,
            slug: true,
            startsAt: true,
            endsAt: true,
            venue: true,
            address: true,
            imageUrl: true,
            bankName: true,
            bankAccountNumber: true,
            bankAccountName: true,
            gcashNumber: true,
            paymentMethods: true,
            landmark: true,
          },
        },
        attendees: { orderBy: [{ isLead: 'desc' }, { createdAt: 'asc' }] },
        proofs: {
          select: {
            id: true,
            status: true,
            imageUrl: true,
            rejectionReason: true,
            reviewedAt: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
        },
        lineItems: {
          include: { attendee: true, fulfillments: true },
          orderBy: { createdAt: 'asc' },
        },
        inclusionReservations: {
          where: { status: 'reserved' },
          select: { expiresAt: true },
          orderBy: { expiresAt: 'asc' },
          take: 1,
        },
      },
    });
    if (!reg) throw new NotFoundException('Registration not found');

    return {
      id: reg.id,
      eventId: reg.eventId,
      referenceNumber: reg.referenceNumber,
      status: reg.status,
      // The payment page puts this in the link to the attendee-details step. Leaving it out made
      // that link carry an empty tierId, and logged-in buyers were bounced to the event page.
      tierId: reg.tierId,
      tierName: reg.tierName,
      unitPrice: reg.unitPrice ? Number(reg.unitPrice) : null,
      attendeeCount: reg.attendeeCount,
      subtotal: Number(reg.subtotal),
      fees: Number(reg.fees),
      total: Number(reg.total),
      discount: Number(reg.discount),
      referralCode: (reg.referralCodeSnapshot as any)?.code ?? null,
      currency: reg.currency,
      notes: reg.notes,
      rejectionReason: reg.rejectionReason,
      // Only an unpaid hold has a countdown; null for everything else.
      holdExpiresAt: reg.status === 'pending_payment' ? reg.holdExpiresAt?.toISOString() ?? null : null,
      // Null while the buyer still has to give the attendee details (the page shows that step).
      attendeesCompletedAt: reg.attendeesCompletedAt?.toISOString() ?? null,
      // A hold that ran out within the retention window can still take a late payment proof.
      latePaymentAllowed: reg.status === 'cancelled' ? await this.latePaymentAllowed(reg.id) : false,
      isFree: Number(reg.total) === 0,
      createdAt: reg.createdAt.toISOString(),
      updatedAt: reg.updatedAt.toISOString(),
      event: {
        title: reg.event.title,
        slug: reg.event.slug,
        startsAt: reg.event.startsAt.toISOString(),
        endsAt: reg.event.endsAt?.toISOString() ?? null,
        venue: reg.event.venue,
        address: reg.event.address,
        imageUrl: reg.event.imageUrl,
        bankName: reg.event.bankName,
        bankAccountNumber: reg.event.bankAccountNumber,
        bankAccountName: reg.event.bankAccountName,
        gcashNumber: reg.event.gcashNumber,
        paymentMethods: reg.event.paymentMethods ?? null,
        landmark: reg.event.landmark,
      },
      attendees: reg.attendees.map((a) => ({
        id: a.id,
        firstName: a.firstName,
        lastName: a.lastName,
        email: a.email,
        phone: a.phone,
        company: a.company,
        jobTitle: a.jobTitle,
        birthday: a.birthday?.toISOString().slice(0, 10) ?? null,
        gender: a.gender,
        city: a.city,
        isLead: a.isLead,
        hasQr: !!a.qrToken,
        checkedInAt: a.checkedInAt?.toISOString() ?? null,
      })),
      proofs: reg.proofs.map((p) => ({
        id: p.id,
        status: p.status,
        uploadedAt: p.createdAt.toISOString(),
        imageUrl: p.imageUrl,
        rejectionReason: p.rejectionReason,
        reviewedAt: p.reviewedAt?.toISOString() ?? null,
      })),
      lineItems: reg.lineItems.map((item) => ({
        id: item.id,
        kind: item.kind,
        name: item.nameSnapshot,
        variantName: item.variantSnapshot,
        quantity: item.quantity,
        unitPrice: Number(item.unitPrice),
        total: Number(item.total),
        currency: reg.currency,
        attendeeId: item.assignedAttendeeId,
        attendeeName: item.attendee
          ? `${item.attendee.firstName} ${item.attendee.lastName}`
          : null,
        fulfillmentMethod: item.fulfillmentMethodSnapshot,
        fulfillmentInstructions: item.fulfillmentInstructionsSnapshot,
        fulfillmentStatus: item.fulfillments[0]?.status ?? null,
      })),
      inclusionSubtotal: reg.lineItems
        .filter((item) => item.kind === 'inclusion')
        .reduce((sum, item) => sum + Number(item.total), 0),
      inclusionHoldExpiresAt: reg.inclusionReservations[0]?.expiresAt.toISOString() ?? null,
    };
  }

  async updateAttendees(id: string, userId: string, dto: UpdateRegistrationAttendeesDto) {
    return this.updateAttendeesForRegistration(id, userId, dto);
  }

  private async updateAttendeesForRegistration(
    id: string,
    userId: string | null,
    dto: UpdateRegistrationAttendeesDto,
    claimGuestEmails = false,
  ) {
    this.validateAttendeeDemographics(dto.attendees);
    const reg = await this.prisma.registration.findFirst({
      where: { id, userId },
      include: {
        attendees: { orderBy: { isLead: 'desc' } },
        event: { select: { id: true, title: true, slug: true, eventType: true, runningConfig: true, startsAt: true } },
      },
    });
    if (!reg) throw new NotFoundException('Registration not found');
    const canCompleteFreeGuestIntent =
      reg.status === 'pending_approval' &&
      reg.userId === null &&
      !reg.attendeesCompletedAt &&
      Number(reg.total) === 0;
    if (!['pending_payment', 'proof_submitted'].includes(reg.status) && !canCompleteFreeGuestIntent) {
      throw new BadRequestException(
        'Attendee details can only be completed before final approval review',
      );
    }
    this.validateRunningAttendees(reg.event, dto.attendees);
    if (dto.attendees.length !== reg.attendeeCount) {
      throw new BadRequestException(
        `Expected ${reg.attendeeCount} attendee(s) — cannot change quantity`,
      );
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        if (claimGuestEmails) {
          const emailHashes = [
            ...new Set(dto.attendees.map((attendee) => attendee.email.trim().toLowerCase())),
          ].map((email) => this.hashGuestEmail(email));
          // A claim only protects an email while the order that made it is still active.
          await this.releaseStaleGuestEmailClaimsTx(tx, reg.event.id, reg.id, emailHashes);
          await tx.guestRegistrationEmailClaim.createMany({
            data: emailHashes.map((emailHash) => ({
              eventId: reg.event.id,
              registrationId: reg.id,
              emailHash,
            })),
          });
        }
        if (reg.attendees.length === 0) {
          await tx.attendee.createMany({
            data: dto.attendees.map((attendee, index) => ({
              ...this.toAttendeeData(attendee, index, reg.event),
              registrationId: reg.id,
              eventId: reg.event.id,
            })),
          });
        } else {
          await Promise.all(
            reg.attendees.map((attendee, index) =>
              tx.attendee.update({
                where: { id: attendee.id },
                data: this.toAttendeeData(dto.attendees[index], index, reg.event),
              }),
            ),
          );
        }
        const completion = {
          ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
          attendeesCompletedAt: new Date(),
          ...(reg.status === 'proof_submitted' ? { status: 'pending_approval' as const } : {}),
          ...(dto.partnerConsent === true
            ? { partnerConsent: true, partnerConsentAt: new Date() }
            : {}),
        };
        if (userId === null && reg.status === 'pending_payment' && reg.holdExpiresAt) {
          // Details-first: only while the hold is still live. If the cleanup released it a moment
          // ago, roll everything back (the caller gives the code back) instead of saving details
          // onto a released order.
          const saved = await tx.registration.updateMany({
            where: { id, userId: null, status: 'pending_payment', holdExpiresAt: { gt: new Date() } },
            data: completion,
          });
          if (saved.count !== 1) {
            throw new BadRequestException('This reservation is no longer on hold. Please start again.');
          }
        } else {
          await tx.registration.update({ where: { id }, data: completion });
        }
      });
    } catch (transactionError: unknown) {
      if (transactionError instanceof Prisma.PrismaClientKnownRequestError && transactionError.code === 'P2002' && claimGuestEmails) {
        throw new ConflictException('This guest transaction is blocked because an attendee email was just used for another active registration.');
      }
      throw transactionError;
    }

    // A guest who gave details before paying (details-first) has submitted nothing yet: the
    // "we received your transaction" email goes out when the payment proof arrives instead.
    if (!(userId === null && reg.status === 'pending_payment')) {
      await this.sendSubmissionEmails(
        reg.referenceNumber,
        reg.event.title,
        reg.event.slug,
        dto.attendees,
        userId ? id : undefined,
        userId ? 'authenticated' : 'guest',
      );
    }
    return {
      message: 'Attendees updated',
      registrationId: id,
      referenceNumber: reg.referenceNumber,
      status: reg.status === 'proof_submitted' ? 'pending_approval' : reg.status,
    };
  }

  private async sendSubmissionEmails(
    referenceNumber: string,
    eventTitle: string,
    eventSlug: string,
    attendees: AttendeeDto[],
    registrationId?: string,
    scenario: 'guest' | 'authenticated' | 'activated' = 'guest',
  ) {
    const webBase = this.config.get<string>('webUrl') ?? 'https://axontickets.online';
    const registrationUrl = registrationId
      ? `${webBase}/registrations/${registrationId}`
      : undefined;
    const recipients = new Map<string, string>();
    for (const attendee of attendees) {
      const email = attendee.email.trim().toLowerCase();
      if (!recipients.has(email)) recipients.set(email, `${attendee.firstName} ${attendee.lastName}`.trim());
    }
    await Promise.all(
      [...recipients.entries()].map(([email, name]) =>
        this.emailService.sendRegistrationSubmittedEmail(
          email,
          name,
          eventTitle,
          referenceNumber,
          scenario,
          registrationUrl,
        ),
      ),
    );
  }

  async cancel(id: string, userId: string) {
    const reg = await this.prisma.registration.findFirst({
      where: { id, userId },
      include: {
        attendees: { where: { isLead: true }, take: 1 },
        event: { select: { title: true, slug: true } },
      },
    });
    if (!reg) throw new NotFoundException('Registration not found');
    if (!['pending_payment', 'proof_submitted', 'pending_approval', 'rejected'].includes(reg.status)) {
      throw new BadRequestException(
        'Only pending or awaiting-approval registrations can be cancelled',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT id FROM registrations WHERE id = ${id} FOR UPDATE`);
      const current = await tx.registration.findUnique({ where: { id }, select: { status: true } });
      if (!current || !['pending_payment', 'proof_submitted', 'pending_approval', 'rejected'].includes(current.status)) {
        throw new BadRequestException('Registration is no longer cancellable');
      }
      await this.releaseAdmissionCapacityTx(tx, reg.tierId, reg.attendeeCount);
      await this.optionalInclusions?.releaseRegistrationReservationsTx(
        tx,
        id,
        'Customer cancelled registration',
        'release',
        userId,
      );
      await tx.registration.update({ where: { id }, data: { status: 'cancelled' } });
      await this.audit.logWith(tx, {
        action: 'REGISTRATION_CANCELLED',
        entityType: 'Registration',
        entityId: id,
        registrationId: id,
        performedById: userId,
      });
    });

    const lead = reg.attendees[0];
    if (lead?.email) {
      const webBase =
        this.config.get<string>('webUrl') ?? 'https://axontickets.online';
      try {
        await this.emailService.sendCancellationEmail(
          lead.email ?? '',
          lead.firstName,
          reg.referenceNumber,
          reg.event.title,
          'You cancelled your registration.',
          `${webBase}/events/${reg.event.slug}`,
        );
      } catch (e: unknown) {
        this.logger.warn({ msg: 'Cancellation email failed', regId: id, err: (e as Error).message });
      }
    }

    return { message: 'Registration cancelled' };
  }

  async findByEvent(eventId: string, status?: string, page = 1, limit = 50) {
    const safePage = Math.max(1, page);
    const safeLimit = Math.min(limit, 100);
    const skip = (safePage - 1) * safeLimit;

    const where: Prisma.RegistrationWhereInput = { eventId };
    if (status) {
      where.status = status as Prisma.EnumRegistrationStatusFilter;
    }

    const [total, items] = await Promise.all([
      this.prisma.registration.count({ where }),
      this.prisma.registration.findMany({
        where,
        skip,
        take: safeLimit,
        orderBy: { createdAt: 'desc' },
        include: {
          attendees: { where: { isLead: true }, take: 1 },
          proofs: { select: { id: true, status: true } },
          user: { select: { email: true, firstName: true, lastName: true } },
        },
      }),
    ]);

    return {
      data: items.map((r) => ({
        id: r.id,
        referenceNumber: r.referenceNumber,
        status: r.status,
        tierName: r.tierName,
        attendeeCount: r.attendeeCount,
        total: Number(r.total),
        currency: r.currency,
        leadName: r.attendees[0]
          ? `${r.attendees[0].firstName} ${r.attendees[0].lastName}`
          : r.user
            ? `${r.user.firstName} ${r.user.lastName}`
            : anonymousBuyerLabel(r),
        leadEmail: r.attendees[0]?.email ?? r.user?.email ?? '',
        hasProof: r.proofs.length > 0,
        proofStatus: r.proofs[0]?.status ?? null,
        createdAt: r.createdAt.toISOString(),
      })),
      meta: { total, page: safePage, limit: safeLimit, totalPages: Math.ceil(total / safeLimit) },
    };
  }

  async findByIdAdmin(id: string) {
    const reg = await this.prisma.registration.findUnique({
      where: { id },
      include: {
        event: { select: { title: true, slug: true, startsAt: true, venue: true, address: true, landmark: true } },
        attendees: { orderBy: [{ isLead: 'desc' }, { createdAt: 'asc' }] },
        proofs: { orderBy: { createdAt: 'desc' } },
        user: { select: { id: true, email: true, firstName: true, lastName: true } },
        verifiedBy: { select: { firstName: true, lastName: true } },
        lineItems: { include: { attendee: true, fulfillments: true }, orderBy: { createdAt: 'asc' } },
      },
    });
    if (!reg) throw new NotFoundException('Registration not found');
    // Organizers must never receive the guest token hash or the unverified resume email.
    const { guestAccessTokenHash: _secret, guestResumeEmail, holdExpiresAt, ...rest } = reg;
    return {
      ...rest,
      holdExpiresAt: holdExpiresAt?.toISOString() ?? null,
      resumeEmailSaved: Boolean(guestResumeEmail),
      lineItems: reg.lineItems.map((item) => ({
        id: item.id,
        kind: item.kind,
        name: item.nameSnapshot,
        variantName: item.variantSnapshot,
        quantity: item.quantity,
        unitPrice: Number(item.unitPrice),
        total: Number(item.total),
        currency: reg.currency,
        attendeeId: item.assignedAttendeeId,
        attendeeName: item.attendee
          ? `${item.attendee.firstName} ${item.attendee.lastName}`
          : null,
        fulfillmentMethod: item.fulfillmentMethodSnapshot,
        fulfillmentInstructions: item.fulfillmentInstructionsSnapshot,
        fulfillmentStatus: item.fulfillments[0]?.status ?? null,
      })),
    };
  }

  async approve(id: string, adminUserId: string, ip?: string) {
    const reg = await this.prisma.registration.findUnique({
      where: { id },
      include: {
        proofs: { orderBy: { createdAt: 'desc' }, take: 1 },
        attendees: { orderBy: [{ isLead: 'desc' }, { createdAt: 'asc' }] },
        event: {
          select: {
            id: true,
            title: true,
            startsAt: true,
            venue: true,
            maxCapacity: true,
            eventType: true,
            runningConfig: true,
          },
        },
      },
    });
    if (!reg) throw new NotFoundException('Registration not found');
    if (reg.status !== 'proof_submitted' && reg.status !== 'pending_approval') {
      throw new BadRequestException(
        `Only pending_approval or proof_submitted registrations can be approved (current: ${reg.status})`,
      );
    }
    const isFreeRegistration = Number(reg.total) === 0;
    const latestProof = reg.proofs[0];
    if (!isFreeRegistration && !latestProof) {
      throw new BadRequestException('No payment proof found on this registration');
    }
    if (reg.attendees.length !== reg.attendeeCount || !reg.attendeesCompletedAt) {
      throw new BadRequestException('Attendee details must be completed before approval.');
    }

    const qrSecret = this.config.get<string>('qr.hmacSecret') ?? '';

    // Generate QR tokens for any attendees missing one
    const attendeeUpdates = reg.attendees.map((a) => {
      const qrToken =
        a.qrToken ??
        generateAttendeeQrToken(
          { attendeeId: a.id, registrationId: reg.id, eventId: reg.event.id },
          qrSecret,
        );
      return { id: a.id, qrToken };
    });

    const bibAssignments: Array<{ attendeeId: string; bibNumber: string; distance: string }> = [];
    let approvalAuditWrittenInTransaction = false;
    await this.prisma.$transaction(async (tx) => {
      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw(Prisma.sql`SELECT id FROM registrations WHERE id = ${id} FOR UPDATE`);
      }
      await this.optionalInclusions?.confirmRegistrationReservationsTx(tx, id, adminUserId);
      const updated = await tx.registration.updateMany({
        where: { id, status: { in: ['proof_submitted', 'pending_approval'] } },
        data: {
          status: 'verified',
          verifiedById: adminUserId,
          verifiedAt: new Date(),
          rejectionReason: null,
        },
      });
      if (updated.count !== 1) {
        throw new BadRequestException('This registration was already reviewed by another administrator.');
      }
      if (latestProof) {
        await tx.paymentProof.update({
          where: { id: latestProof.id },
          data: {
            status: 'approved',
            reviewedById: adminUserId,
            reviewedAt: new Date(),
            rejectionReason: null,
          },
        });
      }

      for (const attendee of reg.attendees) {
        const qr = attendeeUpdates.find((item) => item.id === attendee.id)!;
        let bibData: {
          bibNumber?: string;
          bibSequence?: number;
          bibAssignedAt?: Date;
        } = {};
        if (
          reg.event.eventType === 'running' &&
          attendee.raceDistance &&
          !attendee.bibNumber
        ) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${reg.event.id}), hashtext(${attendee.raceDistance}))`;
          const counter = await tx.raceBibCounter.upsert({
            where: {
              eventId_distance: {
                eventId: reg.event.id,
                distance: attendee.raceDistance,
              },
            },
            create: {
              eventId: reg.event.id,
              distance: attendee.raceDistance,
              nextValue: 2,
            },
            update: { nextValue: { increment: 1 } },
            select: { nextValue: true },
          });
          const allocated = counter.nextValue - 1;
          const code = this.distanceCode(reg.event.runningConfig, attendee.raceDistance);
          const bibNumber = `${code}-${String(allocated).padStart(4, '0')}`;
          bibData = {
            bibNumber,
            bibSequence: allocated,
            bibAssignedAt: new Date(),
          };
          bibAssignments.push({
            attendeeId: attendee.id,
            bibNumber,
            distance: attendee.raceDistance,
          });
        }
        await tx.attendee.update({
          where: { id: attendee.id },
          data: { qrToken: qr.qrToken, ...bibData },
        });
      }
      if (typeof this.audit.logWith === 'function') {
        await this.audit.logWith(tx, {
          action: 'REGISTRATION_APPROVED',
          entityType: 'Registration',
          entityId: id,
          registrationId: id,
          performedById: adminUserId,
          ipAddress: ip,
          metadata: { proofId: latestProof?.id ?? null, attendeeCount: reg.attendees.length, isFree: isFreeRegistration },
        });
        approvalAuditWrittenInTransaction = true;
      }
    });
    if (!approvalAuditWrittenInTransaction) {
      await this.audit.log({
        action: 'REGISTRATION_APPROVED',
        entityType: 'Registration',
        entityId: id,
        registrationId: id,
        performedById: adminUserId,
        ipAddress: ip,
        metadata: { proofId: latestProof?.id ?? null, attendeeCount: reg.attendees.length, isFree: isFreeRegistration },
      });
    }
    await Promise.all(
      bibAssignments.map((assignment) =>
        this.audit.log({
          action: 'BIB_ASSIGNED',
          entityType: 'Attendee',
          entityId: assignment.attendeeId,
          registrationId: id,
          performedById: adminUserId,
          ipAddress: ip,
          metadata: {
            eventId: reg.event.id,
            distance: assignment.distance,
            bibNumber: assignment.bibNumber,
          },
        }),
      ),
    );

    await this.funnel.track({
      eventId: reg.event.id,
      userId: reg.userId,
      step: 'ticket_issued',
      status: 'success',
      metadata: {
        registrationId: reg.id,
        attendeeCount: reg.attendees.length,
      },
    });

    // Send QR delivery email to lead attendee.
    // Awaited (not fire-and-forget) so Vercel Lambda does not terminate before flush.
    try {
      await this.sendQrEmail(reg.id);
    } catch (e: unknown) {
      const err = e as Error;
      this.logger.warn({ msg: 'QR email failed', regId: reg.id, err: err.message });
    }

    this.logger.log({ msg: 'Registration approved', id, adminUserId });

    // Auto sold-out: if the event has a capacity limit, check if we've now reached it
    if (reg.event.maxCapacity) {
      const verifiedAttendees = await this.prisma.attendee.count({
        where: { registration: { eventId: reg.event.id, status: 'verified' } },
      });
      if (verifiedAttendees >= reg.event.maxCapacity) {
        await this.prisma.event.updateMany({
          where: { id: reg.event.id, status: 'on_sale' as any },
          data: { status: 'sold_out' as any },
        });
      }
    }

    return { message: 'Registration approved', id, status: 'verified' };
  }

  async reject(id: string, adminUserId: string, reason: string, ip?: string) {
    const reg = await this.prisma.registration.findUnique({
      where: { id },
      include: {
        proofs: { orderBy: { createdAt: 'desc' }, take: 1 },
        attendees: { where: { isLead: true }, take: 1 },
        event: { select: { title: true } },
      },
    });
    if (!reg) throw new NotFoundException('Registration not found');
    if (reg.status !== 'proof_submitted' && reg.status !== 'pending_approval') {
      throw new BadRequestException(
        `Only pending_approval or proof_submitted registrations can be rejected (current: ${reg.status})`,
      );
    }
    const latestProof = reg.proofs[0];

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT id FROM registrations WHERE id = ${id} FOR UPDATE`);
      const current = await tx.registration.findUnique({ where: { id }, select: { status: true } });
      if (!current || !['proof_submitted', 'pending_approval'].includes(current.status)) {
        throw new BadRequestException('Registration is no longer awaiting review');
      }
      await tx.registration.update({
        where: { id },
        data: { status: 'rejected', rejectionReason: reason },
      });
      if (latestProof) {
        await tx.paymentProof.update({
          where: { id: latestProof.id },
          data: {
            status: 'rejected',
            reviewedById: adminUserId,
            reviewedAt: new Date(),
            rejectionReason: reason,
          },
        });
      }
      await this.optionalInclusions?.markProofRejectedGraceTx(tx, id);
      await this.audit.logWith(tx, {
        action: 'REGISTRATION_REJECTED',
        entityType: 'Registration',
        entityId: id,
        registrationId: id,
        performedById: adminUserId,
        ipAddress: ip,
        metadata: { reason, proofId: latestProof?.id ?? null },
      });
    });

    // Send rejection email (await for Lambda reliability)
    const lead = reg.attendees[0];
    if (lead?.email) {
      const webBase =
        this.config.get<string>('web.baseUrl') ??
        'https://axontickets.online';
      try {
        await this.emailService.sendRejectionEmail(
          lead.email ?? '',
          lead.firstName,
          reg.referenceNumber,
          reg.event.title,
          reason,
          `${webBase}/registrations/${reg.id}`,
          {
            total: Number(reg.total),
            // A guest order opens only after signing in with this same email (it is then attached
            // to that account automatically), so the email says so.
            signInEmail: reg.userId ? undefined : lead.email,
          },
        );
      } catch (e: unknown) {
        const err = e as Error;
        this.logger.warn({ msg: 'Rejection email failed', regId: reg.id, err: err.message });
      }
    }

    this.logger.log({ msg: 'Registration rejected', id, adminUserId });
    return { message: 'Registration rejected', id, status: 'rejected' };
  }

  async bulkApprove(ids: string[], adminUserId: string, ip?: string) {
    if (!ids.length) {
      throw new BadRequestException('No registration ids provided');
    }
    if (ids.length > 20) {
      throw new BadRequestException('Maximum 20 registrations per bulk action');
    }
    // Parallel with allSettled to avoid 30s Vercel timeout when serial-awaiting emails.
    const settled = await Promise.allSettled(
      ids.map((id) => this.approve(id, adminUserId, ip)),
    );
    const results = settled.map((s, i) => {
      if (s.status === 'fulfilled') {
        return { id: ids[i], ok: true };
      }
      const err = s.reason as Error;
      return { id: ids[i], ok: false, error: err.message };
    });
    const successCount = results.filter((r) => r.ok).length;
    return {
      message: `Bulk approve completed: ${successCount}/${ids.length} succeeded`,
      results,
    };
  }

  async bulkReject(
    ids: string[],
    adminUserId: string,
    reason: string,
    ip?: string,
  ) {
    if (!ids.length) {
      throw new BadRequestException('No registration ids provided');
    }
    if (ids.length > 20) {
      throw new BadRequestException('Maximum 20 registrations per bulk action');
    }
    if (!reason || reason.trim().length < 5) {
      throw new BadRequestException('Rejection reason must be at least 5 characters');
    }
    const settled = await Promise.allSettled(
      ids.map((id) => this.reject(id, adminUserId, reason, ip)),
    );
    const results = settled.map((s, i) => {
      if (s.status === 'fulfilled') {
        return { id: ids[i], ok: true };
      }
      const err = s.reason as Error;
      return { id: ids[i], ok: false, error: err.message };
    });
    const successCount = results.filter((r) => r.ok).length;
    return {
      message: `Bulk reject completed: ${successCount}/${ids.length} succeeded`,
      results,
    };
  }

  async resend(id: string, adminUserId: string, ip?: string) {
    const reg = await this.prisma.registration.findUnique({
      where: { id },
      select: { id: true, status: true },
    });
    if (!reg) throw new NotFoundException('Registration not found');
    if (reg.status !== 'verified') {
      throw new BadRequestException(
        'Only verified registrations support resend',
      );
    }

    await this.sendQrEmail(id);

    await this.audit.log({
      action: 'RESEND_QR',
      entityType: 'Registration',
      entityId: id,
      registrationId: id,
      performedById: adminUserId,
      ipAddress: ip,
    });

    return { message: 'QR email resent' };
  }

  async listPendingVerifications(
    eventId?: string,
    status: string = 'pending_approval',
    page = 1,
    limit = 50,
    dateFrom?: string,
    dateTo?: string,
    q?: string,
  ) {
    const safePage = Math.max(1, page);
    const safeLimit = Math.min(limit, 100);
    const skip = (safePage - 1) * safeLimit;

    // An unknown status is the caller's mistake (400), never a Prisma validation error (500).
    if (status && !isVerificationQueueStatus(status)) {
      throw new BadRequestException('Unknown verification status');
    }
    const where: Prisma.RegistrationWhereInput = {};
    if (eventId) where.eventId = eventId;
    if (status === DETAILS_MISSING_STATUS) {
      // Paid, attendee details never saved: listed so the organizer can send the buyer a link.
      Object.assign(where, detailsMissingWhere());
    } else {
      if (status) where.status = status as Prisma.RegistrationWhereInput['status'];
      where.attendeesCompletedAt = { not: null };
      where.attendees = { some: {} };
    }

    const term = q?.trim();
    if (term) {
      const parts = term.split(/\s+/).filter(Boolean);
      const orClauses: Prisma.RegistrationWhereInput[] = [
        { attendees: { some: { firstName: { contains: term, mode: 'insensitive' } } } },
        { attendees: { some: { lastName: { contains: term, mode: 'insensitive' } } } },
        { attendees: { some: { email: { contains: term, mode: 'insensitive' } } } },
        { user: { email: { contains: term, mode: 'insensitive' } } },
        { guestEmail: { contains: term, mode: 'insensitive' } },
        { referenceNumber: { contains: term, mode: 'insensitive' } },
      ];
      if (parts.length >= 2) {
        orClauses.push({
          attendees: {
            some: {
              AND: [
                { firstName: { contains: parts[0], mode: 'insensitive' } },
                { lastName: { contains: parts.slice(1).join(' '), mode: 'insensitive' } },
              ],
            },
          },
        });
        orClauses.push({
          attendees: {
            some: {
              AND: [
                { firstName: { contains: parts.slice(0, -1).join(' '), mode: 'insensitive' } },
                { lastName: { contains: parts[parts.length - 1], mode: 'insensitive' } },
              ],
            },
          },
        });
      }
      where.OR = orClauses;
    }

    const created: Prisma.DateTimeFilter = {};
    const parseFrom = (s?: string): Date | undefined => {
      if (!s) return undefined;
      const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00+08:00`) : new Date(s);
      return isNaN(d.getTime()) ? undefined : d;
    };
    const parseTo = (s?: string): Date | undefined => {
      if (!s) return undefined;
      const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T23:59:59.999+08:00`) : new Date(s);
      return isNaN(d.getTime()) ? undefined : d;
    };
    const gte = parseFrom(dateFrom);
    const lte = parseTo(dateTo);
    if (gte) created.gte = gte;
    if (lte) created.lte = lte;
    if (gte || lte) where.createdAt = created;

    const [total, items] = await Promise.all([
      this.prisma.registration.count({ where }),
      this.prisma.registration.findMany({
        where,
        skip,
        take: safeLimit,
        orderBy: { createdAt: 'desc' },
        include: {
          event: { select: { title: true, slug: true } },
          attendees: { where: { isLead: true }, take: 1 },
          proofs: { select: { id: true, status: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 1 },
          user: { select: { email: true, firstName: true, lastName: true } },
        },
      }),
    ]);

    return {
      data: items.map((r) => ({
        id: r.id,
        referenceNumber: r.referenceNumber,
        status: r.status,
        tierName: r.tierName,
        attendeeCount: r.attendeeCount,
        total: Number(r.total),
        currency: r.currency,
        eventTitle: r.event.title,
        eventSlug: r.event.slug,
        leadName: r.attendees[0]
          ? `${r.attendees[0].firstName} ${r.attendees[0].lastName}`
          : r.user
            ? `${r.user.firstName} ${r.user.lastName}`
            : anonymousBuyerLabel(r),
        leadEmail: r.attendees[0]?.email ?? r.user?.email ?? r.guestEmail ?? '',
        hasProof: r.proofs.length > 0,
        proofStatus: r.proofs[0]?.status ?? null,
        detailsMissing: isDetailsMissing({
          status: r.status,
          attendeesCompletedAt: r.attendeesCompletedAt,
          latestProofAt: r.proofs[0]?.createdAt ?? null,
        }),
        createdAt: r.createdAt.toISOString(),
      })),
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async pendingCount(organizerUserId?: string) {
    // Work waiting for the organizer: orders ready for review, plus paid orders whose attendee
    // details are missing (they need the organizer to send the buyer a link; they never expire).
    const where: Prisma.RegistrationWhereInput = {
      OR: [
        {
          status: { in: ['pending_approval', 'proof_submitted'] },
          attendeesCompletedAt: { not: null },
          attendees: { some: {} },
        },
        detailsMissingWhere(),
      ],
    };
    if (organizerUserId) {
      where.event = {
        organization: {
          approvalStatus: 'approved',
          members: { some: { userId: organizerUserId } },
        },
      };
    }
    const count = await this.prisma.registration.count({ where });
    return { count };
  }

  private async sendQrEmail(registrationId: string): Promise<void> {
    const reg = await this.prisma.registration.findUnique({
      where: { id: registrationId },
      include: {
        attendees: { orderBy: [{ isLead: 'desc' }, { createdAt: 'asc' }] },
        lineItems: { where: { kind: 'inclusion' }, orderBy: { createdAt: 'asc' } },
        event: {
          select: {
            id: true,
            title: true,
            startsAt: true,
            venue: true,
            city: true,
            organization: { select: { name: true } },
          },
        },
      },
    });
    if (!reg) return;
    if (reg.attendees.length === 0) return;

    const qrSecret = this.config.get<string>('qr.hmacSecret') ?? '';
    const eventDate = reg.event.startsAt.toISOString().slice(0, 10);

    const isFreeRegistration = Number(reg.total) === 0;
    const receipt = {
      referenceNumber: reg.referenceNumber,
      transactionDate: reg.createdAt.toISOString().slice(0, 10),
      paymentMethod: reg.paymentMethod ?? undefined,
      tierName: reg.tierName ?? undefined,
      quantity: reg.attendeeCount,
      unitPrice: reg.unitPrice ? Number(reg.unitPrice) : undefined,
      subtotal: Number(reg.subtotal),
      fees: Number(reg.fees),
      discount: Number(reg.discount),
      referralCode: (reg.referralCodeSnapshot as any)?.code,
      total: Number(reg.total),
      organizerName: reg.event.organization?.name ?? undefined,
      eventCity: reg.event.city,
      isFree: isFreeRegistration,
      inclusions: reg.lineItems.map((item) => ({
        name: item.nameSnapshot,
        variantName: item.variantSnapshot,
        quantity: item.quantity,
        total: Number(item.total),
      })),
    };

    // Send an individual QR email to every attendee at their own email address.
    // If qrToken is unexpectedly null after approval (e.g. replica lag), regenerate on the fly.
    // Using allSettled so a single bad address does not block the rest of the group.
    const results = await Promise.allSettled(
      reg.attendees.map((a) => {
        let qrToken = a.qrToken;
        if (!qrToken) {
          qrToken = generateAttendeeQrToken(
            { attendeeId: a.id, registrationId: reg.id, eventId: reg.event.id },
            qrSecret,
          );
          this.logger.warn({
            msg: 'QR token was null at email send time — regenerated on the fly',
            regId: registrationId,
            attendeeId: a.id,
          });
          // Persist the recovered token (fire-and-forget — do not block the email)
          this.prisma.attendee.update({ where: { id: a.id }, data: { qrToken } }).catch(() => void 0);
        }
        this.logger.log({
          msg: 'Sending QR email to attendee',
          regId: registrationId,
          attendeeId: a.id,
          hasQrToken: !!qrToken,
        });
        if (!a.email) return undefined;
        return this.emailService.sendQrCodeEmail(
          a.email ?? '',
          a.firstName,
          reg.event.title,
          eventDate,
          reg.event.venue,
          [{ firstName: a.firstName, lastName: a.lastName, email: a.email ?? '', qrToken }],
          receipt,
        );
      }),
    );

    results.forEach((r, i) => {
      if (r.status === 'rejected') {
        const a = reg.attendees[i];
        this.logger.warn({
          msg: 'QR email failed for attendee',
          regId: registrationId,
          attendeeId: a.id,
          err: (r.reason as Error)?.message,
        });
      }
    });
  }

  private async releaseAdmissionCapacityTx(
    tx: Prisma.TransactionClient,
    tierId: string | null,
    attendeeCount: number,
  ) {
    if (!tierId) return;
    await tx.$queryRaw(Prisma.sql`SELECT id FROM ticket_tiers WHERE id = ${tierId} FOR UPDATE`);
    const tier = await tx.ticketTier.findUnique({ where: { id: tierId }, select: { soldQuantity: true } });
    if (!tier) return;
    await tx.ticketTier.update({
      where: { id: tierId },
      data: { soldQuantity: Math.max(0, tier.soldQuantity - attendeeCount) },
    });
  }
}
