export function calculateDiscount(subtotal: number, discountPercent: number): number {
  if (subtotal < 0) {
    throw new RangeError('Subtotal must be non-negative');
  }
  return subtotal - (subtotal * discountPercent) / 100;
}

export function calculateTax(amount: number, ratePercent: number): number {
  return Number(((amount * ratePercent) / 100).toFixed(2));
}
