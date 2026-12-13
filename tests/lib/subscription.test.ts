import { describe, it, expect } from 'vitest';
import { numberToWords, formatAmount, MIN_SHARES, MIN_YEARS, MAX_YEARS, PAR_VALUE, PAID_WITH_APPLICATION, ageOn, monthlyDeduction } from '~/lib/subscription';

describe('share subscription', () => {
  it('subscription is at least 500 shares over 2 to 3 years; 50 of them paid with the application (owner ruling 2026-12-13)', () => {
    expect(MIN_SHARES).toBe(500);
    expect(MIN_YEARS).toBe(2);
    expect(MAX_YEARS).toBe(3);
    expect(PAR_VALUE).toBe(50);
    expect(PAID_WITH_APPLICATION).toBe(50);
    expect(formatAmount(MIN_SHARES * PAR_VALUE)).toBe('25,000.00');
    expect(formatAmount(PAID_WITH_APPLICATION * PAR_VALUE)).toBe('2,500.00');
  });
  it('salary deduction matches the Worker: unpaid shares over the months, PHP 200 welfare for ages 18-55', () => {
    expect(monthlyDeduction(MIN_SHARES, 2, 40)).toEqual({ months: 24, capital: 937.5, welfare: 200, total: 1137.5 });
    expect(monthlyDeduction(50, 2, 40)).toEqual({ months: 24, capital: 0, welfare: 200, total: 200 });
    expect(monthlyDeduction(100, 2, 56)).toEqual({ months: 24, capital: 104.17, welfare: 0, total: 104.17 });
    expect(ageOn('1970-11-17', '2026-11-16')).toBe(55);
  });
  it('writes numbers in words', () => {
    expect(numberToWords(5)).toBe('Five');
    expect(numberToWords(500)).toBe('Five Hundred');
    expect(numberToWords(25_000)).toBe('Twenty-Five Thousand');
    expect(numberToWords(123_450)).toBe('One Hundred Twenty-Three Thousand Four Hundred Fifty');
    expect(numberToWords(1_005_000)).toBe('One Million Five Thousand');
  });
});
