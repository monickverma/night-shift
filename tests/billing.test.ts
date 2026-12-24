import { describe, it, expect } from 'vitest';
import { calculateTax } from '../demo-target/src/billing';

describe('calculateTax', () => {
  describe('valid inputs', () => {
    it('calculates tax for a positive amount', () => {
      expect(calculateTax(100, 10)).toBe(10);
    });

    it('returns 0 tax for a 0% rate', () => {
      expect(calculateTax(200, 0)).toBe(0);
    });

    it('returns 0 tax for a 0 amount', () => {
      expect(calculateTax(0, 15)).toBe(0);
    });

    it('returns 0 tax for 0 amount and 0 rate', () => {
      expect(calculateTax(0, 0)).toBe(0);
    });

    it('rounds tax to 2 decimal places (round down)', () => {
      expect(calculateTax(100, 8.333)).toBe(8.33);
    });

    it('rounds tax to 2 decimal places (round up)', () => {
      expect(calculateTax(100, 8.888)).toBe(8.89);
    });

    it('handles a 100% rate', () => {
      expect(calculateTax(50, 100)).toBe(50);
    });
  });

  describe('invalid amount', () => {
    it('throws RangeError for negative amount', () => {
      expect(() => calculateTax(-1, 10)).toThrow(RangeError);
    });

    it('throws RangeError for NaN amount', () => {
      expect(() => calculateTax(NaN, 10)).toThrow(RangeError);
    });

    it('throws RangeError for Infinity amount', () => {
      expect(() => calculateTax(Infinity, 10)).toThrow(RangeError);
    });

    it('throws RangeError for -Infinity amount', () => {
      expect(() => calculateTax(-Infinity, 10)).toThrow(RangeError);
    });
  });

  describe('invalid ratePercent', () => {
    it('throws RangeError for negative rate', () => {
      expect(() => calculateTax(100, -5)).toThrow(RangeError);
    });

    it('throws RangeError for rate above 100', () => {
      expect(() => calculateTax(100, 101)).toThrow(RangeError);
    });

    it('throws RangeError for NaN rate', () => {
      expect(() => calculateTax(100, NaN)).toThrow(RangeError);
    });

    it('throws RangeError for Infinity rate', () => {
      expect(() => calculateTax(100, Infinity)).toThrow(RangeError);
    });

    it('throws RangeError for -Infinity rate', () => {
      expect(() => calculateTax(100, -Infinity)).toThrow(RangeError);
    });
  });
});