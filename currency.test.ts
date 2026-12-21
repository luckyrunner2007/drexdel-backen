/**
 * PROJECT DREXDEL - CURRENCY FORMATTING TESTS
 * FILE: __tests__/currency.test.ts
 *
 * A hardcoded '$' made a 5,000 RWF ticket tier render as "$5000". These pin
 * per-currency formatting so that regression cannot quietly come back.
 */

import { formatPrice, cheapestPaidTier, toAmount } from '../src/utils/currency';

describe('formatPrice', () => {
  it('renders RWF with its ISO code, never a dollar sign', () => {
    expect(formatPrice(5000, 'RWF')).toBe('RWF 5,000');
    expect(formatPrice('15000', 'RWF')).toBe('RWF 15,000');
  });

  it('uses the real symbol for USD and EUR', () => {
    expect(formatPrice(25, 'USD')).toBe('$25');
    expect(formatPrice(1234.5, 'EUR')).toBe('€1,234.50');
  });

  it('treats a zero price as FREE', () => {
    expect(formatPrice(0, 'RWF')).toBe('FREE');
    expect(formatPrice('0', 'USD')).toBe('FREE');
  });

  it('defaults to RWF and refuses to print NaN', () => {
    expect(formatPrice(1000)).toBe('RWF 1,000');
    expect(formatPrice('not-a-price', 'RWF')).toBe('');
    expect(formatPrice(undefined)).toBe('');
    expect(formatPrice(null, 'USD')).toBe('');
  });

  it('accepts the Decimal-as-string the API actually serialises', () => {
    expect(toAmount('5000')).toBe(5000);
    expect(formatPrice('5000.25', 'USD')).toBe('$5,000.25');
  });

  it('falls back to the currency code when an unknown one arrives', () => {
    expect(formatPrice(100, 'XYZ')).toBe('XYZ 100');
  });
});

describe('cheapestPaidTier', () => {
  const tiers = [
    { name: 'VIP Balcony', price: 15000, currency: 'RWF' },
    { name: 'Free Entry', price: 0, currency: 'RWF' },
    { name: 'Early Bird', price: 5000, currency: 'RWF' },
  ];

  it('picks the lowest tier that actually costs money', () => {
    expect(cheapestPaidTier(tiers)?.name).toBe('Early Bird');
  });

  it('returns null when nothing costs money', () => {
    expect(cheapestPaidTier([{ name: 'Free Entry', price: 0, currency: 'RWF' }])).toBeNull();
    expect(cheapestPaidTier(undefined)).toBeNull();
    expect(cheapestPaidTier([])).toBeNull();
  });
});