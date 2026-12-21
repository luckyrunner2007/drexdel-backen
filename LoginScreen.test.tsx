/**
 * LOGIN SCREEN FAILURE COPY TESTS
 *
 * Regression guard for the bug that hid a backend outage, a dead API port, a CORS
 * preflight failure and a failed local session save behind one sentence:
 *   "Invalid credentials. Please try again."
 * Every non-credential failure must say what is actually wrong — and must never
 * tell a successfully-authenticated user their password is wrong.
 */

import React from 'react';
import { render, fireEvent, waitFor, act, cleanup, screen } from '@testing-library/react-native';
import { LoginScreen } from '../src/screens/Auth/LoginScreen';
import { useUser } from '../src/state/UserContext';
import { useRouter } from 'expo-router';

jest.mock('expo-router');
jest.mock('../src/state/UserContext');

const mockedUseUser = useUser as jest.Mock;
const mockedRouter = useRouter as jest.Mock;
const mockedLoginUser = jest.fn();
const mockedReplace = jest.fn();

const identityInput = () => screen.getByPlaceholderText('Enter email or phone');
const passwordInput = () => screen.getByPlaceholderText('Enter secure password');

const submit = async (identity = 'nina@x.drexdel', password = 'Str0ng!pass') => {
  // RNTL 14 renders concurrently: the tree only exists once the act scope drains,
  // so render must be flushed inside act before any query/waitFor (otherwise
  // waitFor reports "render function has not been called").
  await act(async () => {
    render(<LoginScreen />);
  });
  await waitFor(() => expect(identityInput()).toBeTruthy());
  await fireEvent.changeText(identityInput(), identity);
  await fireEvent.changeText(passwordInput(), password);
  await fireEvent.press(screen.getByText('Sign In'));
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  mockedUseUser.mockReturnValue({ loginUser: mockedLoginUser });
  mockedRouter.mockReturnValue({ replace: mockedReplace, push: jest.fn() });
});

afterEach(() => {
  cleanup();
  (console.warn as jest.Mock).mockRestore();
});

describe('LoginScreen failure messaging', () => {
  it('does not blame the credentials when the API is unreachable', async () => {
    mockedLoginUser.mockResolvedValue({ ok: false, reason: 'unreachable', detail: 'fetch failed' });

    await submit();

    expect(await screen.findByText(/Cannot reach the Drexdel servers/)).toBeTruthy();
    expect(screen.queryByText(/Invalid credentials/)).toBeNull();
    expect(mockedReplace).not.toHaveBeenCalled();
  });

  it('does not blame the credentials when the server is rate limiting', async () => {
    mockedLoginUser.mockResolvedValue({ ok: false, reason: 'busy' });

    await submit();

    expect(await screen.findByText(/servers are busy/i)).toBeTruthy();
    expect(screen.queryByText(/Invalid credentials/)).toBeNull();
  });

  it('does not blame the credentials after a SUCCESSFUL authentication whose session save failed', async () => {
    mockedLoginUser.mockResolvedValue({ ok: false, reason: 'session', detail: "Cannot read properties of null" });

    await submit();

    expect(await screen.findByText(/could not save your session/i)).toBeTruthy();
    expect(screen.queryByText(/Invalid credentials/)).toBeNull();
  });

  it('still reports genuinely rejected credentials', async () => {
    mockedLoginUser.mockResolvedValue({ ok: false, reason: 'invalid', detail: 'Invalid credentials' });

    await submit();

    expect(await screen.findByText(/Invalid credentials\. Please try again\./)).toBeTruthy();
  });

  it('routes to the app on success and shows no error', async () => {
    mockedLoginUser.mockResolvedValue({ ok: true });

    await submit();

    await waitFor(() => expect(mockedReplace).toHaveBeenCalledWith('/(tabs)'));
    await waitFor(() => expect(screen.queryByText(/⚠️/)).toBeNull());
  });

  it('validates locally without calling the API', async () => {
    await submit('   ', '');

    expect(await screen.findByText(/Please enter both your credentials and password/)).toBeTruthy();
    expect(mockedLoginUser).not.toHaveBeenCalled();
  });
});
