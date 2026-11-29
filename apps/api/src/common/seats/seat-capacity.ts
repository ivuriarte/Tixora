import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ACTIVE_REGISTRATION_STATUSES, VALID_TICKET_STATUSES } from './seat-usage';

/** Error code returned when an order cannot take its seats back because the tier is full. */
export const SEATS_UNAVAILABLE_CODE = 'SEATS_UNAVAILABLE';

/**
 * Takes `seats` seats on a tier for an order that is NOT currently counted (a rejected or a
 * released order coming back into review). Same rule and lock as registration creation: the tier
 * row is locked, seats in use are active registrations plus valid tickets, and `sold_quantity`
 * is refreshed to the new total. Must run inside the caller's transaction.
 */
export async function takeSeatsTx(
  tx: Prisma.TransactionClient,
  tierId: string,
  seats: number,
): Promise<void> {
  const locked = await tx.$queryRaw<Array<{ total_quantity: number }>>(
    Prisma.sql`SELECT total_quantity FROM ticket_tiers WHERE id = ${tierId} FOR UPDATE`,
  );
  if (!locked[0]) {
    throw new BadRequestException({
      message: 'This ticket type is no longer available. Please contact the organizer.',
      code: SEATS_UNAVAILABLE_CODE,
    });
  }
  const registrationUsage = await tx.registration.aggregate({
    where: { tierId, status: { in: [...ACTIVE_REGISTRATION_STATUSES] as any[] } },
    _sum: { attendeeCount: true },
  });
  const ticketUsage = await tx.ticket.count({
    where: { ticketTierId: tierId, status: { in: [...VALID_TICKET_STATUSES] as any[] } },
  });
  const occupied = Number(registrationUsage._sum.attendeeCount ?? 0) + ticketUsage;
  if (locked[0].total_quantity - occupied < seats) {
    throw new BadRequestException({
      message:
        'Your seats were released and this ticket type is now full. If you already paid, please message the organizer with your reference number and payment receipt.',
      code: SEATS_UNAVAILABLE_CODE,
    });
  }
  await tx.ticketTier.update({ where: { id: tierId }, data: { soldQuantity: occupied + seats } });
}
