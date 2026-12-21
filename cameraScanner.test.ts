/**
 * PROJECT DREXDEL - GATE SCANNER SERVICE TESTS
 * FILE: __tests__/cameraScanner.test.ts
 *
 * Tests the CameraScannerService contract: gate-code activation, structural
 * rejection of non-Drexdel credentials, and the server-error normalisation.
 * All network calls are mocked via the shared drexdelApiClient mock.
 */

import { cameraScannerService, GateSession, ScanValidationResult } from '../src/services/native/cameraScanner';

// Mock the shared api client so tests never touch the real network.
jest.mock('../src/services/api/client', () => ({
  drexdelApiClient: {
    verifyGateCode: jest.fn(),
    scanValidateTicket: jest.fn(),
  },
}));

const api = (require('../src/services/api/client') as any).drexdelApiClient;

function okGateCodeResponse() {
  return {
    success: true,
    data: {
      valid: true,
      eventId: 'evt-1',
      eventTitle: 'Independence Summit',
      title: 'Gate Staff',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    },
  };
}

function okScanResponse() {
  return {
    success: true,
    data: {
      valid: true,
      attendeeName: 'Umuhoza Diane',
      accessTierName: 'VIP',
      eventTitle: 'Independence Summit',
    },
  };
}

function conflictScanResponse() {
  return {
    success: true,
    status: 409,
    data: {
      valid: false,
      attendeeName: 'Ticket Holder',
      accessTierName: 'Already scanned',
      message: 'Ticket is already used',
    },
  };
}

describe('cameraScannerService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // clearAllMocks() clears call records but does NOT drain the
    // mockResolvedValueOnce queue. A response queued by a test that never
    // reaches the network (see the local short-circuit case below) would
    // otherwise leak into the next test and shift every response by one.
    api.scanValidateTicket.mockReset();
    api.verifyGateCode.mockReset();
  });

  describe('verifyGateCode', () => {
    it('throws on an empty code', async () => {
      await expect(cameraScannerService.verifyGateCode('')).rejects.toThrow('Enter the gate code your organiser gave you.');
      await expect(cameraScannerService.verifyGateCode('   ')).rejects.toThrow('Enter the gate code your organiser gave you.');
      expect(api.verifyGateCode).not.toHaveBeenCalled();
    });

    it('throws when the server rejects the code', async () => {
      api.verifyGateCode.mockResolvedValueOnce({ success: false, data: { valid: false }, message: 'Unknown gate code' });
      await expect(cameraScannerService.verifyGateCode('BOGUS123')).rejects.toThrow('Unknown gate code');
      expect(api.verifyGateCode).toHaveBeenCalledWith('BOGUS123');
    });

    it('throws when the server returns an unexpected shape', async () => {
      api.verifyGateCode.mockResolvedValueOnce({ success: false, message: 'Service unavailable' });
      await expect(cameraScannerService.verifyGateCode('BOGUS123')).rejects.toThrow('Service unavailable');
    });

    it('returns a GateSession when the server accepts the code', async () => {
      api.verifyGateCode.mockResolvedValueOnce(okGateCodeResponse());
      const session = await cameraScannerService.verifyGateCode('GATE_ABC123');
      expect(session).toMatchObject({
        staffCode: 'GATE_ABC123',
        eventId: 'evt-1',
        eventTitle: 'Independence Summit',
        title: 'Gate Staff',
      });
      expect(session.expiresAt).toBeTruthy();
      expect(new Date(session.expiresAt).getTime()).toBeGreaterThan(Date.now());
    });
  });

  describe('validateScannedTicket', () => {
    const session: GateSession = {
      staffCode: 'GATE_ABC123',
      eventId: 'evt-1',
      eventTitle: 'Independence Summit',
      title: 'Gate Staff',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    };

    it('rejects a non-Drexdel credential locally without a network call', async () => {
      const result = await cameraScannerService.validateScannedTicket('NOT_A_DREXDEL_CREDENTIAL', session);
      expect(result.isValid).toBe(false);
      expect(result.message).toContain('Not a Drexdel credential');
      expect(api.scanValidateTicket).not.toHaveBeenCalled();
    });

    it('accepts a lowercase credential prefix (case-insensitive match)', async () => {
      // The local structural check is deliberately case-insensitive: the gate
      // hardware lowercases QR payloads, so a lowercase prefix is a legitimate
      // Drexdel credential and must reach the server for signature validation.
      api.scanValidateTicket.mockResolvedValueOnce(okScanResponse());
      const result = await cameraScannerService.validateScannedTicket('drexdel_secure_auth_abcdef123', session);
      expect(api.scanValidateTicket).toHaveBeenCalledWith('drexdel_secure_auth_abcdef123', 'GATE_ABC123');
      expect(result.isValid).toBe(true);
    });

    it('rejects a credential whose prefix is truncated', async () => {
      const result = await cameraScannerService.validateScannedTicket('DREXDEL_SECURE_AUT_fake', session);
      expect(result.isValid).toBe(false);
      expect(api.scanValidateTicket).not.toHaveBeenCalled();
    });

    it('returns ACCESS GRANTED for a valid server response', async () => {
      api.scanValidateTicket.mockResolvedValueOnce(okScanResponse());
      const result = await cameraScannerService.validateScannedTicket('DREXDEL_SECURE_AUTH_abcdef123_tier-vip_t-1', session);
      expect(result.isValid).toBe(true);
      expect(result.attendeeName).toBe('Umuhoza Diane');
      expect(result.accessTierName).toBe('VIP');
      expect(result.message).toContain('ACCESS GRANTED');
      expect(result.message).toContain('Independence Summit');
      expect(api.scanValidateTicket).toHaveBeenCalledWith('DREXDEL_SECURE_AUTH_abcdef123_tier-vip_t-1', 'GATE_ABC123');
    });

    it('returns attendeeName Ticket Holder and 409 status for a used ticket', async () => {
      api.scanValidateTicket.mockResolvedValueOnce(conflictScanResponse());
      const result = await cameraScannerService.validateScannedTicket('DREXDEL_SECURE_AUTH_abcdef_tier-vip_t-1', session);
      expect(result.isValid).toBe(false);
      expect(result.attendeeName).toBe('Ticket Holder');
      expect(result.accessTierName).toBe('Already scanned');
      expect(result.message).toBe('Ticket is already used');
    });

    it('returns Unknown attendeeName when the server reports an invalid credential (non-409)', async () => {
      api.scanValidateTicket.mockResolvedValueOnce({
        success: true,
        status: 401,
        data: { valid: false, message: 'INVALID TICKET: signature mismatch' },
      } as any);
      const result = await cameraScannerService.validateScannedTicket('DREXDEL_SECURE_AUTH_abcdef_tier-vip_t-1', session);
      expect(result.isValid).toBe(false);
      expect(result.attendeeName).toBe('Unknown');
      expect(result.accessTierName).toBe('None');
      expect(result.message).toBe('INVALID TICKET: signature mismatch');
    });

    it('normalises a network error into a friendly message', async () => {
      api.scanValidateTicket.mockRejectedValueOnce(new Error('Network request failed'));
      const result = await cameraScannerService.validateScannedTicket('DREXDEL_SECURE_AUTH_abcdef_tier-vip_t-1', session);
      expect(result.isValid).toBe(false);
      expect(result.attendeeName).toBe('Unknown');
      expect(result.accessTierName).toBe('None');
      expect(result.message).toBe('Network request failed');
    });

    it('trims whitespace from the scanned input', async () => {
      api.scanValidateTicket.mockResolvedValueOnce(okScanResponse());
      await cameraScannerService.validateScannedTicket('  DREXDEL_SECURE_AUTH_abc_tier-vip_t-1  ', session);
      expect(api.scanValidateTicket).toHaveBeenCalledWith('DREXDEL_SECURE_AUTH_abc_tier-vip_t-1', 'GATE_ABC123');
    });

    it('cannot be called without an active session', async () => {
      const result = await cameraScannerService.validateScannedTicket('DREXDEL_SECURE_AUTH_abc_tier-vip_t-1', null as any);
      expect(result.isValid).toBe(false);
      expect(api.scanValidateTicket).not.toHaveBeenCalled();
    });
  });

  describe('end-to-end gate flow (no camera, text input)', () => {
    it('activates a gate code then validates a credential in sequence', async () => {
      api.verifyGateCode.mockResolvedValueOnce(okGateCodeResponse());
      api.scanValidateTicket.mockResolvedValueOnce(okScanResponse());

      const s = await cameraScannerService.verifyGateCode('GATE_ABC123');
      expect(s.staffCode).toBe('GATE_ABC123');

      const r = await cameraScannerService.validateScannedTicket('DREXDEL_SECURE_AUTH_abc_tier-vip_t-1', s);
      expect(r.isValid).toBe(true);
      expect(api.verifyGateCode).toHaveBeenCalledTimes(1);
      expect(api.scanValidateTicket).toHaveBeenCalledTimes(1);
    });

    it('does not attempt to scan before a gate code is activated', async () => {
      api.scanValidateTicket.mockResolvedValueOnce(okScanResponse());
      const r = await cameraScannerService.validateScannedTicket('DREXDEL_SECURE_AUTH_abc_tier-vip_t-1', null as any);
      expect(r.isValid).toBe(false);
      expect(api.scanValidateTicket).not.toHaveBeenCalled();
    });
  });
});
