import { admissionOrderFee } from './admission-fee';

describe('admissionOrderFee (one rule for checkout and the event page)', () => {
  it('is the flat event fee once per order on a paid event', () => {
    expect(admissionOrderFee({ isFree: false, unitPrice: 500, platformFee: 50 })).toBe(50);
    expect(admissionOrderFee({ isFree: false, unitPrice: 500, platformFee: '75.00' })).toBe(75);
    expect(admissionOrderFee({ isFree: false, unitPrice: 500, platformFee: null })).toBe(50);
  });
  it('is zero on a free event, and for a free ticket when the event fee is zero', () => {
    expect(admissionOrderFee({ isFree: true, unitPrice: 500, platformFee: 50 })).toBe(0);
    expect(admissionOrderFee({ isFree: false, unitPrice: 0, platformFee: 0 })).toBe(0);
  });
  it('still charges the fee for a free ticket on a paid event with a fee (as checkout does)', () => {
    expect(admissionOrderFee({ isFree: false, unitPrice: 0, platformFee: 50 })).toBe(50);
  });
});
