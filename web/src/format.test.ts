import { describe, expect, it } from 'vitest';
import { formatApr, formatCategory, formatCents, formatDueDate } from './format';

describe('formatCents', () => {
  it.each([
    [123456, '$1,234.56'],
    [0, '$0.00'],
    [-1250, '-$12.50'],
    [null, '—'],
  ])('%s → %s', (cents, expected) => {
    expect(formatCents(cents)).toBe(expected);
  });

  it.each([
    [123456, 'USD', '$1,234.56'],
    [123456, null, '$1,234.56'],
    [123456, 'CAD', '1,234.56 CAD'],
    [-1250, 'CAD', '-12.50 CAD'],
    [100, 'USDT', '1.00 USDT'], // unofficial codes aren't always three letters
    [null, 'CAD', '—'],
  ])('%s in %s → %s', (cents, currency, expected) => {
    expect(formatCents(cents, currency)).toBe(expected);
  });
});

describe('formatApr', () => {
  it.each([
    [2499, '24.99%'],
    [0, '0.00%'],
    [null, '—'],
  ])('%s → %s', (bps, expected) => {
    expect(formatApr(bps)).toBe(expected);
  });
});

describe('formatDueDate', () => {
  const today = new Date(2026, 10, 5, 15, 30); // Nov 5 2026, local afternoon

  it.each([
    ['2026-11-20', 'Nov 20 · in 15 days'],
    ['2026-11-06', 'Nov 6 · tomorrow'],
    ['2026-11-05', 'Nov 5 · today'],
    ['2026-11-02', 'Nov 2 · 3 days ago'],
    ['2026-11-04', 'Nov 4 · 1 day ago'],
    ['2027-01-03', 'Jan 3, 2027 · in 59 days'],
  ])('%s → %s', (date, expected) => {
    expect(formatDueDate(date, today)).toBe(expected);
  });

  it('shows a dash when there is no date', () => {
    expect(formatDueDate(null, today)).toBe('—');
  });
});

describe('formatCategory', () => {
  it('spells out a bank category code and leaves typed names alone', () => {
    expect(formatCategory('FOOD_AND_DRINK')).toBe('Food and drink');
    expect(formatCategory('MEDICAL')).toBe('Medical');
    expect(formatCategory('Date night')).toBe('Date night');
  });
});
