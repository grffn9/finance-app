import { describe, expect, it } from 'vitest';
import { parseManualDebt } from './AddDebtForm';
import { parseTerms } from './EditTermsForm';
import { parseDollarsInput, parsePercentBpsInput } from './profileForm';

const terms = { apr: '', minimum: '', dueDay: '', paymentMatch: '' };
const card = { ...terms, name: 'Store card', balance: '100', limit: '' };
const NOT_DOLLARS = ['2%', '1e5', '0x10', '12,50', '12 50'];
const NOT_PERCENT = ['$2', '1e1', '0x10', '12,50', '1 5'];

describe('money and percent fields', () => {
  it('refuse misread dollar amounts in the debt forms', () => {
    for (const text of NOT_DOLLARS) {
      expect(parseTerms({ ...terms, minimum: text }).errors.minimum, text).toMatch(/dollar amount/);
      expect(parseManualDebt({ ...card, balance: text }, 'credit card').errors.balance, text).toMatch(/dollar amount/);
      expect(parseManualDebt({ ...card, limit: text }, 'credit card').errors.limit, text).toMatch(/dollar amount/);
    }
  });

  it('refuse a misread APR or due day in the debt forms', () => {
    for (const text of NOT_PERCENT) expect(parseTerms({ ...terms, apr: text }).errors.apr, text).toMatch(/percentage/);
    for (const text of ['1e1', '0x1F', '1,5', '1 5', '5%', '0', '32']) expect(parseTerms({ ...terms, dueDay: text }).errors.dueDay, text).toMatch(/1 to 31/);
  });

  it('refuse the same text in the profile, which most other dollar fields share', () => {
    for (const text of NOT_DOLLARS) expect(parseDollarsInput(text), text).toEqual({ value: null, error: 'Enter a dollar amount.' });
    for (const text of NOT_PERCENT) expect(parsePercentBpsInput(text), text).toEqual({ value: null, error: 'Enter a percentage.' });
  });

  it('still take ordinary amounts', () => {
    expect(parseTerms({ ...terms, apr: '24.99%', minimum: '$1,234.50', dueDay: '15' })).toEqual({
      terms: { aprBps: 2499, minimumPaymentCents: 123_450, paymentDueDay: 15, paymentMatch: null },
      errors: {},
    });
    expect(parseManualDebt({ ...card, balance: '15,000', limit: '$20,000' }, 'credit card').debt).toMatchObject({ balanceCents: 1_500_000, creditLimitCents: 2_000_000 });
    expect(parseDollarsInput('$6,400.25')).toEqual({ value: 640_025, error: null });
    expect(parsePercentBpsInput('7.5%')).toEqual({ value: 750, error: null });
  });

  it('keep refusing negative and oversized values', () => {
    expect(parseTerms({ ...terms, apr: '-1', minimum: '-5' }).errors).toEqual({ apr: 'APR must be between 0 and 100.', minimum: 'Minimum payment must be a dollar amount.' });
    expect(parseManualDebt({ ...card, balance: '-5', limit: '-5' }, 'credit card').errors).toEqual({ balance: 'Balance must be a dollar amount.', limit: 'Credit limit must be a dollar amount.' });
    expect(parseDollarsInput('-5').error).toBe('Must not be negative.');
    expect(parseDollarsInput('9'.repeat(400)).error).toMatch(/at most/);
  });
});
