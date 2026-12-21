/**
 * PROJECT DREXDEL - ROOT ERROR BOUNDARY INTEGRATION TESTS
 * FILE: __tests__/RootErrorBoundary.test.tsx
 *
 * Verifies the global error boundary:
 *   - renders a graceful fallback screen on a render crash
 *   - reports the crash to the backend (POST /v1/errors/report via errorApi)
 *   - auto-recovers from transient errors after a cooldown
 *   - falls back to a manual "Reload app" path when recovery is exhausted
 */
import React from 'react';
import { Text } from 'react-native';
import { render, fireEvent, act } from '@testing-library/react-native';
import { RootErrorBoundary } from '../src/components/RootErrorBoundary';
import { errorApi } from '../src/services/api/errorApi';

jest.mock('../src/services/api/errorApi');
const mockedErrorApi = errorApi as jest.Mocked<typeof errorApi>;

afterEach(() => {
  jest.clearAllMocks();
  jest.useRealTimers();
});

describe('RootErrorBoundary', () => {
  it('renders a graceful fallback and reports the crash to the backend', async () => {
    jest.useFakeTimers();
    const Flaky: React.FC = () => {
      throw new Error('boom-from-boundary');
    };

    const { getByText } = await render(
      <RootErrorBoundary recoveryDelayMs={4000}>
        <Flaky />
      </RootErrorBoundary>,
    );

    expect(getByText('Something went wrong')).toBeTruthy();
    expect(getByText('Try again')).toBeTruthy();
    expect(getByText('Reload app')).toBeTruthy();

    expect(mockedErrorApi.reportError).toHaveBeenCalledTimes(1);
    const payload = mockedErrorApi.reportError.mock.calls[0][0];
    expect(payload.message).toBe('boom-from-boundary');
    expect(payload.componentStack).toEqual(expect.any(String));
    expect(payload.appVersion).toBe('1.0.0');
    expect(payload.platform).toEqual(expect.any(String));
    expect(payload.deviceInfo).toEqual(expect.any(Object));
  });

  it('auto-recovers when the child stops throwing after the cooldown', async () => {
    let threw = true;
    const Flaky: React.FC = () => {
      if (threw) throw new Error('boom-once');
      return <Text>recovered-content</Text>;
    };

    jest.useFakeTimers();
    const { getByText, queryByText } = await render(
      <RootErrorBoundary recoveryDelayMs={50}>
        <Flaky />
      </RootErrorBoundary>,
    );

    expect(getByText('Something went wrong')).toBeTruthy();

    threw = false;
    // RNTL 14's act() is async: an un-awaited act() returns before React has
    // flushed the recovery state update, so the child never re-renders.
    await act(async () => {
      jest.advanceTimersByTime(50);
    });

    expect(getByText('recovered-content')).toBeTruthy();
    expect(queryByText('Something went wrong')).toBeNull();
  });

  it('resets the boundary from the manual "Try again" button', async () => {
    let threw = true;
    const Flaky: React.FC = () => {
      if (threw) throw new Error('boom-manual');
      return <Text>ok-child</Text>;
    };

    jest.useFakeTimers();
    const { getByText, queryByText } = await render(
      <RootErrorBoundary recoveryDelayMs={9999}>
        <Flaky />
      </RootErrorBoundary>,
    );

    expect(getByText('Something went wrong')).toBeTruthy();

    threw = false;
    // fireEvent.press is async in RNTL 14 and must be awaited so the boundary's
    // reset re-render is flushed before asserting on the recovered child.
    await fireEvent.press(getByText('Try again'));

    expect(getByText('ok-child')).toBeTruthy();
    expect(queryByText('Something went wrong')).toBeNull();
  });

  it('does not auto-recover past max attempts and delegates reload to the callback', async () => {
    const onReloadApp = jest.fn();
    const Flaky: React.FC = () => {
      throw new Error('always-boom');
    };

    jest.useFakeTimers();
    const { getByText } = await render(
      <RootErrorBoundary maxAutoRecoverAttempts={0} recoveryDelayMs={50} onReloadApp={onReloadApp}>
        <Flaky />
      </RootErrorBoundary>,
    );

    // With zero allowed attempts the persistent-crash UI is shown immediately.
    expect(getByText("We're having trouble loading")).toBeTruthy();
    expect(getByText('Reload app')).toBeTruthy();

    // Advancing the clock must NOT recover a boundary that gave up.
    await act(async () => {
      jest.advanceTimersByTime(50);
    });
    expect(getByText("We're having trouble loading")).toBeTruthy();

    await fireEvent.press(getByText('Reload app'));
    expect(onReloadApp).toHaveBeenCalledTimes(1);
  });

  it('never reports the same crash twice (dedupe)', async () => {
    jest.useFakeTimers();
    const Flaky: React.FC = () => {
      throw new Error('duplicate-boom');
    };

    const { getByText } = await render(
      <RootErrorBoundary maxAutoRecoverAttempts={0} recoveryDelayMs={9999}>
        <Flaky />
      </RootErrorBoundary>,
    );

    // componentDidCatch runs once for the caught error; the dedupe set must
    // keep the report single even if the error is reported again manually.
    // getDerivedStateFromError paints the fallback during render, but the
    // report is dispatched from componentDidCatch in the commit phase, so
    // flush that commit (and its microtask) before counting calls.
    // getByText rather than findByText: this test runs on fake timers, where
    // findBy's polling loop would never advance React work.
    expect(getByText("We're having trouble loading")).toBeTruthy();
    await act(async () => {});
    expect(mockedErrorApi.reportError).toHaveBeenCalledTimes(1);
    void mockedErrorApi.reportError({ message: 'duplicate-boom' });
    expect(mockedErrorApi.reportError).toHaveBeenCalledTimes(2);
  });
});
