import { describe, expect, it } from 'vitest';
import { display, parseInput, toText } from './fields';

describe('parseInput', () => {
  it('turns blank into null (use the bank value or default)', () => {
    expect(parseInput('money', '  ')).toEqual({ value: null });
  });

  it('reads dollars as cents, ignoring $ and commas', () => {
    expect(parseInput('money', '$1,234.56')).toEqual({ value: 123_456 });
    expect(parseInput('money', '-5')).toMatchObject({ error: expect.any(String) });
    expect(parseInput('money', 'abc')).toMatchObject({ error: expect.any(String) });
  });

  it('reads percentages as basis points', () => {
    expect(parseInput('percent', '4.25%')).toEqual({ value: 425 });
    expect(parseInput('percent', '-1')).toMatchObject({ error: expect.any(String) });
    expect(parseInput('signedPercent', '-1.5')).toEqual({ value: -150 });
  });

  it('checks whole numbers against their range', () => {
    expect(parseInput('int', '52', { min: 16, max: 100 })).toEqual({ value: 52 });
    expect(parseInput('int', '7', { min: 16, max: 100 })).toEqual({ error: 'Must be between 16 and 100.' });
    expect(parseInput('int', '5.5')).toMatchObject({ error: expect.any(String) });
  });

  it('reads months, dates, state codes and lists of months', () => {
    expect(parseInput('month', '2027-05')).toEqual({ value: '2027-05' });
    expect(parseInput('month', 'May 2027')).toMatchObject({ error: expect.any(String) });
    expect(parseInput('date', '2027-05-01')).toEqual({ value: '2027-05-01' });
    expect(parseInput('state', 'oh')).toEqual({ value: 'OH' });
    expect(parseInput('state', 'Ohio')).toMatchObject({ error: expect.any(String) });
    expect(parseInput('monthList', '3, 12')).toEqual({ value: [3, 12] });
    expect(parseInput('monthList', '13')).toMatchObject({ error: expect.any(String) });
  });
});

describe('toText and display', () => {
  it('round-trips stored values back into what the user typed', () => {
    expect(toText('money', 123_456)).toBe('1234.56');
    expect(toText('money', 100_000)).toBe('1000');
    expect(toText('percent', 425)).toBe('4.25');
    expect(toText('monthList', [3, 12])).toBe('3, 12');
    expect(toText('int', null)).toBe('');
  });

  it('formats values for reading', () => {
    expect(display('money', 455_000)).toBe('$4,550.00');
    expect(display('percent', 2499)).toBe('24.99%');
    expect(display('int', 3)).toBe('3');
  });
});
