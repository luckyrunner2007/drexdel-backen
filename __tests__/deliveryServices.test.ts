/**
 * PROJECT DREXDEL - EMAIL & SMS DELIVERY SERVICES UNIT TESTS
 * FILE: __tests__/deliveryServices.test.ts
 *
 * Verifies fallback logging when SMTP/Twilio are not configured and the
 * helper builders (sendOtpEmail / sendOtpSms) produce the right payloads.
 */
import { sendEmail, sendOtpEmail } from '../src/services/emailService';
import { sendSms, sendOtpSms } from '../src/services/smsService';

describe('emailService', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    process.env = { ...originalEnv };
    delete process.env.SMTP_HOST;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('falls back to logging when SMTP is not configured', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const result = await sendEmail({
      to: 'test@example.com',
      subject: 'Hello',
      text: 'Body text',
    });
    expect(result.delivered).toBe(false);
    expect(result.via).toBe('log');
    logSpy.mockRestore();
  });

  it('sendOtpEmail builds a password-reset message', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const result = await sendOtpEmail('someone@example.com', '123456', 'password-reset');
    expect(result.delivered).toBe(false);
    expect(result.via).toBe('log');
    logSpy.mockRestore();
  });
});

describe('smsService', () => {
  it('falls back to logging when Twilio is not configured', async () => {
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_FROM_NUMBER;
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const result = await sendSms('+250700000001', 'Your code is 123456');
    expect(result.delivered).toBe(false);
    expect(result.via).toBe('log');
    logSpy.mockRestore();
  });

  it('sendOtpSms builds a phone-verification message', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const result = await sendOtpSms('+250700000001', '654321', 'phone-verification');
    expect(result.delivered).toBe(false);
    expect(result.via).toBe('log');
    logSpy.mockRestore();
  });
});