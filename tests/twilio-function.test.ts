import { describe, test, expect } from 'vitest';
import { isValidE164, sanitizeOrigin } from '../twilio-function.helpers';

describe('Twilio function helpers', () => {
  test('isValidE164 accepts valid numbers', () => {
    expect(isValidE164('+17581234567')).toBe(true);
    expect(isValidE164('+14155238886')).toBe(true);
  });

  test('isValidE164 rejects malformed numbers', () => {
    expect(isValidE164('7581234567')).toBe(false);
    expect(isValidE164('+1 758 123 4567')).toBe(false);
    expect(isValidE164('')).toBe(false);
    expect(isValidE164('+0123')).toBe(false);
    expect(isValidE164('+123456789012345678')).toBe(false); // too long
  });

  test('sanitizeOrigin allows configured origins', () => {
    const allowed = ['https://docqline.example', 'http://localhost:5173'];
    expect(sanitizeOrigin('https://docqline.example', allowed)).toBe('https://docqline.example');
    expect(sanitizeOrigin('http://localhost:5173', allowed)).toBe('http://localhost:5173');
  });

  test('sanitizeOrigin rejects unknown origins', () => {
    const allowed = ['https://docqline.example'];
    expect(sanitizeOrigin('https://evil.example', allowed)).toBe(null);
    expect(sanitizeOrigin(undefined, allowed)).toBe(null);
  });
});
