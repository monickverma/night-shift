export function calculateDiscount(subtotal: number, discountPercent: number): number {
  if (subtotal < 0) {
    throw new RangeError('Subtotal must be non-negative');
  }
  return subtotal - (subtotal * discountPercent) / 100;
}

export function calculateTax(amount: number, ratePercent: number): number {
  if (amount < 0 || !Number.isFinite(amount)) {
    throw new RangeError('Amount must be non-negative and finite');
  }
  if (ratePercent < 0 || ratePercent > 100 || !Number.isFinite(ratePercent)) {
    throw new RangeError('Tax rate must be between 0 and 100 and finite');
  }
  return Number(((amount * ratePercent) / 100).toFixed(2));
}
