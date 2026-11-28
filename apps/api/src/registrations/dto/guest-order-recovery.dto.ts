import { IsEmail, IsString, Matches, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';

/** Body of POST /registrations/claim-ownership-link. The token is the organizer link's secret. */
export class ClaimOwnershipLinkDto {
  @ApiProperty({ description: 'Secret from the ownership link (#t=...)' })
  @IsString()
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9_-]{43}$/, { message: 'This link is no longer valid. Ask the organizer to send you a new one.' })
  token!: string;
}

/** Body of POST /admin/registrations/:id/ownership-link. */
export class SendOwnershipLinkDto {
  @ApiProperty({ description: "The buyer's email. They must sign in with this address to open the order." })
  @IsEmail()
  @MaxLength(254)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  email!: string;
}
