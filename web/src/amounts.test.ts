import { describe, expect, it } from 'vitest';
import { parseHundredths } from './amounts';
import { parseInput } from './simulation/fields';

/** Text that must never be saved as a different amount, in a dollar or a percent field. */
const MISREAD = ['1e5', '1E2', '0x10', '0b11', 'Infinity', '12,50', '1,2345', '1234,567', '1,23,456', '0,125', ',500', '1,234,', '1.234,50', '12 50', '1.2.3', '--5', '+5', '$', '%', '.', 'abc'];

describe('parseHundredths', () => {
  it('reads dollars as cents', () => {
    const typed: Array<[string, number]> = [
      ['1234.56', 123_456], ['$1,234.56', 123_456], [' $ 15,000 ', 1_500_000], ['1,234,567', 123_456_700],
      ['.5', 50], ['12.', 1200], ['0', 0], ['-0', 0], ['-$5', -500], ['1.15', 115],
    ];
    for (const [text, cents] of typed) expect(parseHundredths('dollars', text), text).toBe(cents);
  });

  it('reads percentages as basis points, with or without the sign', () => {
    const typed: Array<[string, number]> = [['24.99', 2499], ['24.99%', 2499], ['4 %', 400], ['-1.5%', -150], ['1,000%', 100_000]];
    for (const [text, bps] of typed) expect(parseHundredths('percent', text), text).toBe(bps);
  });

  it('reads blank as null', () => {
    for (const text of ['', '  ']) {
      expect(parseHundredths('dollars', text)).toBeNull();
      expect(parseHundredths('percent', text)).toBeNull();
    }
  });

  it('refuses the sign of the other unit', () => {
    expect(parseHundredths('dollars', '2%')).toBeNaN();
    expect(parseHundredths('percent', '$2')).toBeNaN();
  });

  it('refuses exponents, hex and commas that are not thousands separators', () => {
    for (const text of MISREAD) {
      expect(parseHundredths('dollars', text), text).toBeNaN();
      expect(parseHundredths('percent', text), text).toBeNaN();
    }
  });
});

describe('simulation fields', () => {
  it('refuse the same text', () => {
    for (const text of ['2%', ...MISREAD]) expect(parseInput('money', text), text).toEqual({ error: 'Enter a dollar amount.' });
    for (const text of ['$2', ...MISREAD]) expect(parseInput('rate', text), text).toEqual({ error: 'Enter a percentage.' });
  });
});
