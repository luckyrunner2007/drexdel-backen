/**
 * PROJECT DREXDEL - ERROR API SERVICE TESTS
 * Mocks global.fetch and validates the POST /errors/report envelope + failure
 * handling for the client-side crash reporter used by RootErrorBoundary.
 */
import { errorApi } from '../src/services/api/errorApi';

const okJson = (body: any) =>
  Promise.resolve({
    text: () => Promise.resolve(JSON.stringify(body)),
    json: () => Promise.resolve(body),
    status: 201,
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

describe('errorApi', () => {
  beforeEach(() => {
    (global.fetch as jest.Mock)?.mockReset();
  });

  describe('reportError', () => {
    it('posts a crash report to /errors/report (201)', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(
        okJson({ success: true, errorId: 'err_1' }),
      );
      const res = await errorApi.reportError({
        message: 'boom',
        stack: 'TypeError: read error',
        componentStack: 'in Flaky',
        platform: 'web',
        appVersion: '1.0.0',
      });
      expect(res.success).toBe(true);
      expect(res.data?.errorId).toBe('err_1');

      expect(global.fetch).toHaveBeenCalledTimes(1);
      const [url, opts] = (global.fetch as jest.Mock).mock.calls[0];
      expect(url).toEqual(expect.stringContaining('/errors/report'));
      expect(opts.method).toBe('POST');
      const body = JSON.parse(opts.body);
      expect(body.message).toBe('boom');
      expect(body.stack).toBe('TypeError: read error');
      expect(body.componentStack).toBe('in Flaky');
      expect(body.platform).toBe('web');
    });

    it('surfaces failure on a server error', async () => {
      (global.fetch as jest.Mock).mockResolvedValue(errJson(500, { error: 'nope' }));
      const res = await errorApi.reportError({ message: 'boom' });
      expect(res.success).toBe(false);
      // 5xx is classified as a transient server condition and retried, then
      // escalated through handleNetworkFailure — which deliberately reports
      // status 500 with no body, since a body only survives on a direct
      // (non-retried) response. The contract callers rely on is
      // success === false plus an explanatory message.
      expect(res.status).toBe(500);
      expect(res.data).toBeNull();
      expect(res.message).toMatch(/Network error/);
    });

    it('surfaces the server body for a non-retried client error (400)', async () => {
      (global.fetch as jest.Mock).mockResolvedValue(errJson(400, { error: 'bad report' }));
      const res = await errorApi.reportError({ message: 'boom' });
      expect(res.success).toBe(false);
      expect(res.status).toBe(400);
      expect(res.data).toEqual({ error: 'bad report' });
    });
  });
});
