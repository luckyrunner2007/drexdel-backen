/**
 * PROJECT DREXDEL - Admin CS console tests
 * FILE: __tests__/AdminConsoleScreen.test.tsx
 *
 * These pin the behaviours that make the console safe to put in a phone:
 *  - a non-admin cannot even load a queue (no API calls at all)
 *  - every destructive action requires an explicit confirmation + a reason
 *  - the reason is what gets sent to the server, and the server's refusal
 *    message is shown rather than a generic failure
 *  - acting on a row refetches so it leaves the OPEN queue
 *  - the payments tab defaults to DISPUTED (what needs attention), not all
 */
import React from 'react';
import { render, waitFor, fireEvent, act } from '@testing-library/react-native';
import AdminConsoleScreen, { isAdminRole } from '../src/screens/Admin/AdminConsoleScreen';
import { useRouter } from 'expo-router';
import { adminApi } from '../src/services/api/adminApi';
import { useUser } from '../src/state/UserContext';

jest.mock('expo-router');
jest.mock('../src/services/api/adminApi');
jest.mock('../src/state/UserContext');

const mockedRouter = useRouter as jest.Mock;
const mockedAdmin = adminApi as jest.Mocked<typeof adminApi>;
const mockedUseUser = useUser as jest.Mock;

const page = (rows: any[]) => ({
  success: true,
  data: { success: true, data: rows, pagination: { page: 1, limit: 20, total: rows.length, totalPages: 1, hasMore: false } },
  status: 200,
  message: 'OK',
});

const setRole = (role: string | undefined) =>
  mockedUseUser.mockReturnValue({ user: role ? { id: 'u1', role } : null } as any);

beforeEach(() => {
  jest.resetAllMocks();
  mockedRouter.mockReturnValue({ back: jest.fn(), push: jest.fn() });
  (mockedAdmin.listPostReports as jest.Mock).mockResolvedValue(page([]));
  (mockedAdmin.listUserReports as jest.Mock).mockResolvedValue(page([]));
  (mockedAdmin.listPayments as jest.Mock).mockResolvedValue(page([]));
  (mockedAdmin.moderatePost as jest.Mock).mockResolvedValue({ success: true, data: null, status: 200, message: 'OK' });
  (mockedAdmin.banUser as jest.Mock).mockResolvedValue({ success: true, data: null, status: 200, message: 'OK' });
  (mockedAdmin.unbanUser as jest.Mock).mockResolvedValue({ success: true, data: null, status: 200, message: 'OK' });
  (mockedAdmin.refundPayment as jest.Mock).mockResolvedValue({ success: true, data: null, status: 200, message: 'OK' });
});

describe('isAdminRole', () => {
  it('accepts the backend ADMIN role and its variants', () => {
    expect(isAdminRole('admin')).toBe(true);
    expect(isAdminRole('ADMIN')).toBe(true);
    expect(isAdminRole('  Admin  ')).toBe(true);
    expect(isAdminRole('admin_user')).toBe(true);
  });

  it('rejects everyone else, including undefined', () => {
    expect(isAdminRole('casual_user')).toBe(false);
    expect(isAdminRole('promoter_admin')).toBe(false); // starts with 'promoter', not 'admin'
    expect(isAdminRole('gate_staff')).toBe(false);
    expect(isAdminRole(undefined)).toBe(false);
    expect(isAdminRole(null)).toBe(false);
    expect(isAdminRole(7)).toBe(false);
  });
});

describe('AdminConsoleScreen access control', () => {
  it('shows an admins-only message to a non-admin and calls no admin API', async () => {
    setRole('casual_user');
    const view = await render(<AdminConsoleScreen />);
    expect(view.getByText('Admins only')).toBeTruthy();
    expect(mockedAdmin.listPostReports).not.toHaveBeenCalled();
    expect(mockedAdmin.listPayments).not.toHaveBeenCalled();
  });

  it('does not call any admin API when signed out', async () => {
    setRole(undefined);
    const view = await render(<AdminConsoleScreen />);
    expect(view.getByText('Admins only')).toBeTruthy();
    expect(mockedAdmin.listPostReports).not.toHaveBeenCalled();
  });
});


const postReport = {
  id: 'r1', postId: 'p1', userId: 'reporter1', reason: 'spam', details: 'Bought ticket spam',
  createdAt: '2026-01-01T00:00:00.000Z', resolvedAt: null, resolution: null, resolutionNote: null, resolvedByUserId: null,
  post: { id: 'p1', mediaUrl: 'https://x/y.png', mediaType: 'IMAGE', caption: 'BUY CHEAP', isSoftDeleted: false, isReported: true, createdAt: '2026-01-01T00:00:00.000Z', user: { id: 'a1', name: 'Spammer', username: 'spam', avatarUrl: null, isVerified: false } },
};

const userReport = {
  id: 'ur1', userId: 'reporter1', targetId: 't1', reason: 'harassment', details: 'Threatening me',
  createdAt: '2026-01-01T00:00:00.000Z', resolvedAt: null, resolution: null, resolutionNote: null, resolvedByUserId: null,
  user: { id: 'reporter1', name: 'Reporter', username: 'rep', avatarUrl: null, isVerified: false },
  target: { id: 't1', name: 'Troublemaker', username: 'bad', avatarUrl: null, isVerified: false, role: 'casual_user', isAccountLocked: false, bannedAt: null, bannedReason: null },
};

const disputedPayment = {
  id: 'pay1', transactionId: 'tx1', eventId: 'e1', userId: 't1', amount: '5000', currency: 'RWF',
  paymentMethod: 'card', provider: 'stripe', gatewayReference: 'ch_1', status: 'DISPUTED',
  errorMessage: null, refundedAmount: null, refundedAt: null, refundedByUserId: null,
  refundReason: null, disputeReason: 'fraudulent', disputedAt: '2026-01-02T00:00:00.000Z',
  customerEmail: 't1@example.com', customerPhone: null, webhookReceivedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  user: { id: 't1', name: 'Troublemaker', username: 'bad', email: 't1@example.com', isAccountLocked: false },
  event: { id: 'e1', title: 'Karaoke', date: '2026-01-05T00:00:00.000Z' },
};

describe('AdminConsoleScreen queues', () => {
  it('opens on the OPEN post queue and passes the status through', async () => {
    setRole('admin');
    await render(<AdminConsoleScreen />);
    await waitFor(() => expect(mockedAdmin.listPostReports).toHaveBeenCalledWith({ status: 'open' }));
  });

  it('refetches with the selected queue status when the filter changes', async () => {
    setRole('admin');
    const view = await render(<AdminConsoleScreen />);
    await waitFor(() => expect(mockedAdmin.listPostReports).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.press(view.getByTestId('admin-filter-all'));
    });
    await waitFor(() => expect(mockedAdmin.listPostReports).toHaveBeenCalledWith({ status: 'all' }));
  });

  it('defaults the payments tab to DISPUTED — only what needs attention', async () => {
    setRole('admin');
    const view = await render(<AdminConsoleScreen />);
    await waitFor(() => expect(mockedAdmin.listPostReports).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.press(view.getByTestId('admin-tab-payments'));
    });
    await waitFor(() =>
      expect(mockedAdmin.listPayments).toHaveBeenCalledWith({ status: 'DISPUTED', limit: 50 })
    );
  });

  it('drops the status filter when "All" payments is selected', async () => {
    setRole('admin');
    const view = await render(<AdminConsoleScreen />);
    await waitFor(() => expect(mockedAdmin.listPostReports).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.press(view.getByTestId('admin-tab-payments'));
    });
    await waitFor(() => expect(mockedAdmin.listPayments).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.press(view.getByTestId('admin-payments-all'));
    });
    await waitFor(() => expect(mockedAdmin.listPayments).toHaveBeenCalledWith({ status: '', limit: 50 }));
  });

  it('surfaces the server message when a queue fails to load', async () => {
    setRole('admin');
    (mockedAdmin.listPostReports as jest.Mock).mockResolvedValue({
      success: false, data: null, status: 500, message: 'Moderation queue unavailable',
    });
    const view = await render(<AdminConsoleScreen />);
    await waitFor(() => expect(view.getByText('Moderation queue unavailable')).toBeTruthy());
  });
});

describe('AdminConsoleScreen destructive actions', () => {
  it('refuses to moderate without a reason and never calls the API', async () => {
    setRole('admin');
    (mockedAdmin.listPostReports as jest.Mock).mockResolvedValue(page([postReport]));
    const view = await render(<AdminConsoleScreen />);
    await waitFor(() => expect(view.getByTestId('admin-remove-r1')).toBeTruthy());

    await act(async () => {
      fireEvent.press(view.getByTestId('admin-remove-r1'));
    });
    // The modal is seeded with a suggested reason; clear it to test the guard.
    await act(async () => {
      fireEvent.changeText(view.getByTestId('admin-reason-input'), 'x');
    });
    await act(async () => {
      fireEvent.press(view.getByTestId('admin-confirm'));
    });

    expect(mockedAdmin.moderatePost).not.toHaveBeenCalled();
    expect(view.getByText(/at least 3 characters/)).toBeTruthy();
  });

  it('sends the operator reason on remove and refetches so the row leaves OPEN', async () => {
    setRole('admin');
    (mockedAdmin.listPostReports as jest.Mock)
      .mockResolvedValueOnce(page([postReport]))
      .mockResolvedValue(page([]));
    const view = await render(<AdminConsoleScreen />);
    await waitFor(() => expect(view.getByTestId('admin-remove-r1')).toBeTruthy());
    const loadCount = (mockedAdmin.listPostReports as jest.Mock).mock.calls.length;

    await act(async () => {
      fireEvent.press(view.getByTestId('admin-remove-r1'));
    });
    await act(async () => {
      fireEvent.changeText(view.getByTestId('admin-reason-input'), 'Repeated scam ticket sales');
    });
    await act(async () => {
      fireEvent.press(view.getByTestId('admin-confirm'));
    });

    await waitFor(() =>
      expect(mockedAdmin.moderatePost).toHaveBeenCalledWith('p1', 'remove', 'Repeated scam ticket sales')
    );
    // Refetched — this is what makes the acted-on row disappear.
    await waitFor(() =>
      expect((mockedAdmin.listPostReports as jest.Mock).mock.calls.length).toBeGreaterThan(loadCount)
    );
  });

  it('dismiss sends the dismiss decision, not remove', async () => {
    setRole('admin');
    (mockedAdmin.listPostReports as jest.Mock).mockResolvedValue(page([postReport]));
    const view = await render(<AdminConsoleScreen />);
    await waitFor(() => expect(view.getByTestId('admin-dismiss-r1')).toBeTruthy());

    await act(async () => {
      fireEvent.press(view.getByTestId('admin-dismiss-r1'));
    });
    await act(async () => {
      fireEvent.press(view.getByTestId('admin-confirm'));
    });

    await waitFor(() =>
      expect(mockedAdmin.moderatePost).toHaveBeenCalledWith('p1', 'dismiss', expect.any(String))
    );
  });


describe('AdminConsoleScreen bans and refunds', () => {
  it('shows the server refusal (e.g. 409 already banned) instead of a generic error', async () => {
    setRole('admin');
    (mockedAdmin.listUserReports as jest.Mock).mockResolvedValue(page([userReport]));
    (mockedAdmin.banUser as jest.Mock).mockRejectedValue(new Error('This account is already banned.'));

    const view = await render(<AdminConsoleScreen />);
    await waitFor(() => expect(view.getByTestId('admin-tab-users')).toBeTruthy());
    await act(async () => {
      fireEvent.press(view.getByTestId('admin-tab-users'));
    });
    await waitFor(() => expect(view.getByTestId('admin-ban-ur1')).toBeTruthy());

    await act(async () => {
      fireEvent.press(view.getByTestId('admin-ban-ur1'));
    });
    await act(async () => {
      fireEvent.press(view.getByTestId('admin-confirm'));
    });

    await waitFor(() => expect(view.getByText('This account is already banned.')).toBeTruthy());
    // The modal stays open so the operator can read the reason.
    expect(view.getByTestId('admin-confirm')).toBeTruthy();
  });

  it('offers Unban (not Ban) for an already-locked target', async () => {
    setRole('admin');
    (mockedAdmin.listUserReports as jest.Mock).mockResolvedValue(
      page([{ ...userReport, target: { ...userReport.target, isAccountLocked: true, bannedAt: '2026-01-03T00:00:00.000Z' } }])
    );
    const view = await render(<AdminConsoleScreen />);
    await waitFor(() => expect(view.getByTestId('admin-tab-users')).toBeTruthy());
    await act(async () => {
      fireEvent.press(view.getByTestId('admin-tab-users'));
    });

    await waitFor(() => expect(view.getByTestId('admin-unban-ur1')).toBeTruthy());
    expect(view.queryByTestId('admin-ban-ur1')).toBeNull();

    await act(async () => {
      fireEvent.press(view.getByTestId('admin-unban-ur1'));
    });
    await act(async () => {
      fireEvent.press(view.getByTestId('admin-confirm'));
    });
    await waitFor(() => expect(mockedAdmin.unbanUser).toHaveBeenCalledWith('t1'));
    expect(mockedAdmin.banUser).not.toHaveBeenCalled();
  });

  it('renders the dispute amount in the payment currency, not a hardcoded $', async () => {
    setRole('admin');
    (mockedAdmin.listPayments as jest.Mock).mockResolvedValue(page([disputedPayment]));
    const view = await render(<AdminConsoleScreen />);
    await waitFor(() => expect(view.getByTestId('admin-tab-payments')).toBeTruthy());
    await act(async () => {
      fireEvent.press(view.getByTestId('admin-tab-payments'));
    });

    await waitFor(() => expect(view.getByText(/RWF 5,000/)).toBeTruthy());
    expect(view.getByText('Dispute: fraudulent')).toBeTruthy();
  });

  it('shows the amount in the refund confirmation before committing', async () => {
    setRole('admin');
    (mockedAdmin.listPayments as jest.Mock).mockResolvedValue(page([disputedPayment]));
    const view = await render(<AdminConsoleScreen />);
    await waitFor(() => expect(view.getByTestId('admin-tab-payments')).toBeTruthy());
    await act(async () => {
      fireEvent.press(view.getByTestId('admin-tab-payments'));
    });
    await waitFor(() => expect(view.getByTestId('admin-refund-pay1')).toBeTruthy());

    await act(async () => {
      fireEvent.press(view.getByTestId('admin-refund-pay1'));
    });
    expect(view.getByText('RWF 5,000')).toBeTruthy();

    await act(async () => {
      fireEvent.press(view.getByTestId('admin-confirm'));
    });
    await waitFor(() => expect(mockedAdmin.refundPayment).toHaveBeenCalledWith('tx1', expect.any(String)));
  });

  it('does not offer a refund for a FAILED payment', async () => {
    setRole('admin');
    (mockedAdmin.listPayments as jest.Mock).mockResolvedValue(
      page([{ ...disputedPayment, status: 'FAILED', disputeReason: null }])
    );
    const view = await render(<AdminConsoleScreen />);
    await waitFor(() => expect(view.getByTestId('admin-tab-payments')).toBeTruthy());
    await act(async () => {
      fireEvent.press(view.getByTestId('admin-tab-payments'));
    });

    await waitFor(() => expect(view.getByTestId('admin-payments-list')).toBeTruthy());
    expect(view.queryByTestId('admin-refund-pay1')).toBeNull();
  });
});

  it('cancel closes the modal without acting', async () => {
    setRole('admin');
    (mockedAdmin.listPostReports as jest.Mock).mockResolvedValue(page([postReport]));
    const view = await render(<AdminConsoleScreen />);
    await waitFor(() => expect(view.getByTestId('admin-remove-r1')).toBeTruthy());

    await act(async () => {
      fireEvent.press(view.getByTestId('admin-remove-r1'));
    });
    await act(async () => {
      fireEvent.press(view.getByTestId('admin-cancel'));
    });

    expect(mockedAdmin.moderatePost).not.toHaveBeenCalled();
    expect(view.queryByTestId('admin-confirm')).toBeNull();
  });
});
