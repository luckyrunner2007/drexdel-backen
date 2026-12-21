/**
 * PROJECT DREXDEL - RoomScreen tests
 * Verifies real-API message loading, sending, reactions and empty states.
 */
import React from 'react';
import { render, waitFor, fireEvent } from '@testing-library/react-native';
import { RoomScreen } from '../src/screens/Chat/RoomScreen';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { chatApi } from '../src/services/api/chatApi';

jest.mock('expo-router');
jest.mock('../src/services/api/chatApi');

const mockedUseLocalSearchParams = useLocalSearchParams as jest.Mock;
const mockedChatApi = chatApi as jest.Mocked<typeof chatApi>;

const mockMessage = (overrides: any = {}) => ({
  id: 'm1',
  senderId: 'user2',
  senderName: 'Sam',
  text: 'hello',
  messageType: 'TEXT',
  reactions: {},
  createdAt: new Date().toISOString(),
  ...overrides,
});

beforeEach(() => {
  mockedUseLocalSearchParams.mockReturnValue({ roomId: 'event_evt1', roomName: 'AI Summit' });
  mockedChatApi.fetchRoomMessages = jest.fn().mockResolvedValue({
    success: true,
    data: { messages: [mockMessage()], nextCursor: null },
  } as any);
  mockedChatApi.submitMessage = jest.fn().mockResolvedValue({
    success: true,
    data: { message: mockMessage({ id: 'm-sent', senderId: 'me', senderName: 'Me', text: 'hi back' }) },
  } as any);
  mockedChatApi.toggleReaction = jest.fn().mockResolvedValue({ success: true, data: { reactions: {} } } as any);
  mockedChatApi.castPollVote = jest.fn().mockResolvedValue({ success: true, data: { updatedPoll: {} } } as any);
});

afterEach(() => {
  jest.clearAllMocks();
});

describe('RoomScreen', () => {
  it('renders the room name in the header', async () => {
    const { getByText } = await render(<RoomScreen />) as any;
    await waitFor(() => expect(getByText(/AI Summit/)).toBeTruthy());
  });

  it('fetches room messages on mount', async () => {
    await render(<RoomScreen />) as any;
    await waitFor(() => expect(mockedChatApi.fetchRoomMessages).toHaveBeenCalledWith('event_evt1'));
  });

  it('renders fetched messages', async () => {
    const { getByText } = await render(<RoomScreen />) as any;
    await waitFor(() => expect(getByText('hello')).toBeTruthy());
    await waitFor(() => expect(getByText('Sam')).toBeTruthy());
  });

  it('sends a message through the API and appends it to the feed', async () => {
    const { getByPlaceholderText, getByText } = await render(<RoomScreen />) as any;
    await waitFor(() => expect(mockedChatApi.fetchRoomMessages).toHaveBeenCalled());

    const input = getByPlaceholderText('Type a message...');
    // RNTL 14's fireEvent is async: an un-awaited call leaves a floating act
    // scope behind, which stops the *next* test's render from committing.
    await fireEvent.changeText(input, 'hi back');
    await fireEvent.press(getByText('➔'));

    await waitFor(() =>
      expect(mockedChatApi.submitMessage).toHaveBeenCalledWith(
        'event_evt1',
        expect.objectContaining({ content: 'hi back', messageType: 'TEXT' }),
      ),
    );
    await waitFor(() => expect(getByText('hi back')).toBeTruthy());
  });

  it('renders reaction badges from message reactions', async () => {
    mockedChatApi.fetchRoomMessages = jest.fn().mockResolvedValue({
      success: true,
      data: {
        messages: [mockMessage({ reactions: { '🔥': ['user2', 'user3'] } })],
        nextCursor: null,
      },
    } as any);
    const { getByText } = await render(<RoomScreen />) as any;
    await waitFor(() => expect(getByText(/🔥 2/)).toBeTruthy());
  });

  it('toggles a reaction when a reaction badge is pressed', async () => {
    mockedChatApi.fetchRoomMessages = jest.fn().mockResolvedValue({
      success: true,
      data: {
        messages: [mockMessage({ reactions: { '🔥': ['user2'] } })],
        nextCursor: null,
      },
    } as any);
    const { getByText } = await render(<RoomScreen />) as any;
    await waitFor(() => expect(getByText(/🔥 1/)).toBeTruthy());
    await fireEvent.press(getByText(/🔥 1/));
    await waitFor(() =>
      expect(mockedChatApi.toggleReaction).toHaveBeenCalledWith('event_evt1', 'm1', '🔥', 'add'),
    );
  });

  it('shows an empty state when the room has no messages', async () => {
    mockedChatApi.fetchRoomMessages = jest.fn().mockResolvedValue({
      success: true,
      data: { messages: [], nextCursor: null },
    } as any);
    const { getByText } = await render(<RoomScreen />) as any;
    await waitFor(() => expect(getByText('No messages yet')).toBeTruthy());
  });

  it('shows a fallback when the room id is missing', async () => {
    mockedUseLocalSearchParams.mockReturnValue({ roomName: 'AI Summit' });
    const { getByText } = await render(<RoomScreen />) as any;
    await waitFor(() => expect(getByText('Room not found')).toBeTruthy());
  });
});