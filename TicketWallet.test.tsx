/**
 * PROJECT DREXDEL - TicketWallet screen tests
 */

import React from 'react';
import { act, render, waitFor, fireEvent } from '@testing-library/react-native';
import { TicketWallet } from '../src/screens/Wallet/TicketWallet';
import { drexdelApiClient } from '../src/services/api/client';

jest.mock('../src/services/api/client');

const mockedApi = drexdelApiClient as any;

const ticket = {
  id: 't1',
  eventId: 'e1',
  userId: 'u1',
  tierId: 'tier1',
  qrCodeString: 'DREXDEL_SECURE_AUTH_abc',
  status: 'booked',
  purchaseTimestamp: '2026-06-15T20:00:00.000Z',
  event: { title: 'Test Event', date: '2026-06-15T20:00:00.000Z', location: 'Kigali', coverImageUrl: null },
  tier: { name: 'VIP', price: 10, currency: 'RWF' },
} as const;

beforeEach(() => {
  jest.useFakeTimers();
  mockedApi.getMyTickets = jest.fn();
  mockedApi.getTicket = jest.fn();
  mockedApi.getTicketQr = jest.fn();
});

afterEach(() => {
  jest.useRealTimers();
  jest.clearAllMocks();
});

describe('TicketWallet', () => {
  it('shows loading state initially', async () => {
    mockedApi.getMyTickets = jest.fn().mockImplementation(() => new Promise(() => {}));
    const { getByText } = await render(<TicketWallet />);
    expect(getByText('Loading your secure passes...')).toBeTruthy();
  });

  it('renders tickets after load', async () => {
    mockedApi.getMyTickets = jest.fn().mockResolvedValue({ success: true, data: { tickets: [ticket] } } as any);
    mockedApi.getTicketQr = jest.fn().mockResolvedValue({ success: true, data: { qrCodeString: ticket.qrCodeString } } as any);
    const { getByText } = await render(<TicketWallet />);
    await waitFor(() => expect(getByText('Kigali')).toBeTruthy());
    expect(mockedApi.getMyTickets).toHaveBeenCalled();
  });

  it('shows empty state when no tickets', async () => {
    mockedApi.getMyTickets = jest.fn().mockResolvedValue({ success: true, data: { tickets: [] } } as any);
    const { getByText } = await render(<TicketWallet />);
    await waitFor(() => expect(getByText('Your Ticket Vault is Empty')).toBeTruthy());
  });

  it('shows error state with retry', async () => {
    mockedApi.getMyTickets = jest.fn().mockResolvedValue({ success: false, message: 'boom' } as any);
    const { getByText } = await render(<TicketWallet />);
    await waitFor(() => expect(getByText('Unable to load tickets')).toBeTruthy());
    fireEvent.press(getByText('Retry'));
    expect(mockedApi.getMyTickets).toHaveBeenCalledTimes(2);
  });

  it('rotates QR every 30s when activeTicketId is set', async () => {
    mockedApi.getMyTickets = jest.fn().mockResolvedValue({ success: true, data: { tickets: [ticket] } } as any);
    mockedApi.getTicketQr = jest.fn().mockResolvedValue({ success: true, data: { qrCodeString: ticket.qrCodeString } } as any);
    const { getByText } = await render(<TicketWallet />);
    await waitFor(() => expect(getByText('Kigali')).toBeTruthy());
    expect(mockedApi.getTicketQr).toHaveBeenCalledWith('t1');
    await act(async () => {
      jest.advanceTimersByTime(30000);
    });
    expect(mockedApi.getTicketQr).toHaveBeenCalledTimes(2);
  });

  it('checks status through the owner-readable ticket endpoint, not gate redemption', async () => {
    mockedApi.getMyTickets = jest.fn().mockResolvedValue({ success: true, data: { tickets: [ticket] } } as any);
    mockedApi.getTicket = jest.fn().mockResolvedValue({
      success: true,
      data: { ticket: { ...ticket, status: 'booked' } },
    } as any);
    mockedApi.getTicketQr = jest.fn().mockResolvedValue({ success: true, data: { qrCodeString: ticket.qrCodeString } } as any);

    const { getByText } = await render(<TicketWallet />);
    await waitFor(() => expect(getByText('Check Ticket Status')).toBeTruthy());
    await act(async () => {
      fireEvent.press(getByText('Check Ticket Status'));
      await Promise.resolve();
    });

    await waitFor(() => expect(mockedApi.getTicket).toHaveBeenCalledWith('t1'));
    expect(mockedApi.validateTicket).not.toHaveBeenCalled();
  });
});
