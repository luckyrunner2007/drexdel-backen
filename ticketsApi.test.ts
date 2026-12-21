/**
 * PROJECT DREXDEL - TICKETS API SERVICE TESTS
 * Mocks global.fetch and validates endpoint URLs/methods + response wrapping.
 */

import { drexdelApiClient } from '../src/services/api/client';

const okJson = (body: any) =>
  Promise.resolve({
    text: () => Promise.resolve(JSON.stringify(body)),
    json: () => Promise.resolve(body),
    status: 200,
    ok: true,
    headers: new Map(),
  } as any);

const errJson = (status: number, body: any) =>
  Promise.resolve({
    text: () => Promise.resolve(JSON.stringify(body)),
    json: () => Promise.resolve(body),
    status,
    ok: status >= 200 && status < 300,
    headers: new Map(),
  } as any);

describe('ticketsApi (via drexdelApiClient)', () => {
  beforeEach(() => {
    (global.fetch as jest.Mock)?.mockReset();
  });

  describe('getMyTickets', () => {
    it('calls GET /v1/tickets/me and returns the tickets payload', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(
        okJson({ success: true, tickets: [{ id: 't1', status: 'booked' }] })
      );
      const res = await drexdelApiClient.getMyTickets();
      expect(res.success).toBe(true);
      expect(res.data?.tickets?.[0]?.id).toBe('t1');
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/v1/tickets/me'),
        expect.objectContaining({ method: 'GET' })
      );
    });
  });

  describe('getTicket', () => {
    it('calls GET /v1/tickets/:id', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(
        okJson({ success: true, ticket: { id: 't1', status: 'booked' } })
      );
      const res = await drexdelApiClient.getTicket('t1');
      expect(res.success).toBe(true);
      expect(res.data?.ticket?.id).toBe('t1');
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/v1/tickets/t1'),
        expect.objectContaining({ method: 'GET' })
      );
    });
  });

  describe('getTicketQr', () => {
    it('calls GET /v1/tickets/:id/qr and returns qrCodeString', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(
        okJson({ success: true, qrCodeString: 'DREXDEL_SECURE_AUTH_abc' })
      );
      const res = await drexdelApiClient.getTicketQr('t1');
      expect(res.success).toBe(true);
      expect(res.data?.qrCodeString).toBe('DREXDEL_SECURE_AUTH_abc');
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/v1/tickets/t1/qr'),
        expect.objectContaining({ method: 'GET' })
      );
    });
  });

  describe('validateTicket', () => {
    it('calls POST /v1/tickets/:id/validate with qrCodeString', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(
        okJson({ success: true, valid: true, ticket: { id: 't1', eventId: 'e1', tierId: 'tier1', status: 'used' } })
      );
      const res = await drexdelApiClient.validateTicket('t1', 'DREXDEL_SECURE_AUTH_abc');
      expect(res.success).toBe(true);
      expect(res.data?.valid).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/v1/tickets/t1/validate'),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ qrCodeString: 'DREXDEL_SECURE_AUTH_abc' }),
        })
      );
    });
  });

  describe('error handling', () => {
    it('returns failed ApiResponse on network error', async () => {
      (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('offline'));
      const res = await drexdelApiClient.getMyTickets();
      expect(res.success).toBe(false);
      expect(res.status).toBe(500);
    });
  });
});