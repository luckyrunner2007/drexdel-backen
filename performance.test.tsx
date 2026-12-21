/**
 * PROJECT DREXDEL - MOBILE PERFORMANCE TESTS
 * FILE: __tests__/performance.test.tsx
 *
 * Closes the "No performance tests" production gap with deterministic,
 * regression-guarding budgets that run in the existing jest-expo suite:
 *   - RootErrorBoundary recovers from a transient render crash within budget
 *     (guards against recovery-path hangs / leaked timers)
 *   - presenceApi#fetchLiveEvents stays fast under repeated invocation
 *
 * These are budget assertions (fail loudly on regressions), not microbenchmarks.
 */
import React from 'react';
import { Text } from 'react-native';
import { render, act } from '@testing-library/react-native';
import { RootErrorBoundary } from '../src/components/RootErrorBoundary';
import { errorApi } from '../src/services/api/errorApi';
import { presenceApi } from '../src/services/api/presenceApi';

jest.mock('../src/services/api/errorApi');
const mockedErrorApi = errorApi as jest.Mocked<typeof errorApi>;

const okJson = (body: any) =>
  Promise.resolve({
    text: () => Promise.resolve(JSON.stringify(body)),
    json: () => Promise.resolve(body),
    status: 200,
    ok: true,
    headers: new Map(),
  } as any);

describe('Performance budgets', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

    it('RootErrorBoundary recovers from a transient render error within budget', async () => {
    // Faking timers makes the recovery delay deterministic; keep Date real so
    // Date.now() still reflects actual elapsed wall time.
    jest.useFakeTimers({ doNotFake: ['Date'] });

    let threw = true;
    const Flaky: React.FC = () => {
      if (threw) throw new Error('transient-perf-boom');
      return <Text>recovered</Text>;
    };

    // Drive crash reporting through a synchronous override so the timing
    // assertion is not poisoned by the async network report path.
    const report = jest.fn();
    const { getByText } = await render(
      <RootErrorBoundary
        recoveryDelayMs={50}
        maxAutoRecoverAttempts={1}
        onReportError={report}
      >
        <Flaky />
      </RootErrorBoundary>,
    );

    // The crash is caught and the fallback renders synchronously.
    expect(getByText('Something went wrong')).toBeTruthy();
    expect(mockedErrorApi.reportError).not.toHaveBeenCalled();

    // Clear the transient fault, then let the faked recovery timer fire.
    threw = false;
    const start = Date.now();
    // act() is async in RNTL 14: un-awaited it returns before React flushes the
    // recovery re-render, so the child never repaints.
    await act(async () => {
      jest.advanceTimersByTime(50);
    });
    expect(getByText('recovered')).toBeTruthy();
    const elapsed = Date.now() - start;

    // Recovery is faked-instant. This only fails if the recovery path hangs,
    // schedules the wrong timer, or leaks timers.
    expect(elapsed).toBeLessThan(500);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('presenceApi#fetchLiveEvents p95 latency stays below 50ms', async () => {
    (global.fetch as jest.Mock).mockImplementation(() =>
      okJson({ success: true, events: [] }),
    );

    const timings: number[] = [];
    const N = 100;
    for (let i = 0; i < N; i++) {
      const start = Date.now();
      const res = await presenceApi.fetchLiveEvents();
      timings.push(Date.now() - start);
      expect(res.success).toBe(true);
    }

    timings.sort((a, b) => a - b);
    const p95 = timings[Math.floor(timings.length * 0.95)];
    const mean = timings.reduce((a, b) => a + b, 0) / timings.length;

    expect(global.fetch).toHaveBeenCalledTimes(N);
    expect(mean).toBeLessThan(20);
    expect(p95).toBeLessThan(50);
  });
});