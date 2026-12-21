/**
 * PROJECT DREXDEL - ChatListScreen inbox + group lifecycle refresh tests
 * FILE: __tests__/ChatListScreen.test.tsx
 *
 * Group lifecycle events change the ROW SET of the inbox (created groups
 * appear, dissolved/left/removed groups disappear), so the screen refetches
 * listInbox whenever the provider surfaces a `groupEvent`. REST stays the
 * source of truth — the event only triggers the refetch.
 */
import React from 'react';
import { render, waitFor } from '@testing-library/react-native';
import { ChatListScreen } from '../src/screens/Chat/ChatListScreen';
import { useRouter } from 'expo-router';
import { presenceApi } from '../src/services/api/presenceApi';
import { conversationApi } from '../src/services/api/conversationApi';
import { chatApi } from '../src/services/api/chatApi';
import { useLiveChat } from '../src/state/LiveChatContext';

jest.mock('expo-router');
jest.mock('../src/services/api/presenceApi');
jest.mock('../src/services/api/conversationApi');
jest.mock('../src/services/api/chatApi');
// Factory mock: the real module pulls in native WebRTC through the socket layer.
jest.mock('../src/state/LiveChatContext', () => ({
  useLiveChat: jest.fn(),
}));

const mockedRouter = useRouter as jest.Mock;
const mockedPresence = presenceApi as jest.Mocked<typeof presenceApi>;
const mockedConversation = conversationApi as jest.Mocked<typeof conversationApi>;
const mockedChat = chatApi as jest.Mocked<typeof chatApi>;
const mockedUseLiveChat = useLiveChat as jest.Mock;

const dmThread = {
  id: 'c1', type: 'DIRECT', title: 'Sam',
  lastMessageAt: '2026-01-01T00:00:00.000Z', lastMessagePreview: 'hello',
  peers: [{ id: 'peer1', name: 'Sam', username: 'sam', avatarUrl: null, isVerified: false }],
};

let liveChatValue: { groupEvent: any; dmInboxUpdates: Record<string, any> };

beforeEach(() => {
  jest.clearAllMocks();
  mockedRouter.mockReturnValue({ back: jest.fn(), push: jest.fn(), replace: jest.fn() });
  liveChatValue = { groupEvent: null, dmInboxUpdates: {} };
  mockedUseLiveChat.mockImplementation(() => liveChatValue);
  // Every mount-time fetch must resolve a promise (the effects call .then).
  (mockedPresence.fetchLiveEvents as jest.Mock) = jest.fn().mockResolvedValue({ success: true, data: { events: [] } });
  (mockedPresence.fetchFriendArrivals as jest.Mock) = jest.fn().mockResolvedValue({ success: true, data: { arrivals: [] } });
  (mockedChat.listRooms as jest.Mock) = jest.fn().mockResolvedValue({ success: true, data: { rooms: [] } });
  (mockedConversation.listInbox as jest.Mock) = jest.fn().mockResolvedValue({ success: true, data: { conversations: [dmThread] } });
});

describe('ChatListScreen inbox + group lifecycle refresh', () => {
  it('loads the DM inbox once on mount', async () => {
    await render(<ChatListScreen />);
    await waitFor(() => expect(mockedConversation.listInbox).toHaveBeenCalledTimes(1));
  });

  it('refetches the inbox when a group lifecycle event arrives', async () => {
    const view = await render(<ChatListScreen />);
    await waitFor(() => expect(mockedConversation.listInbox).toHaveBeenCalledTimes(1));

    liveChatValue.groupEvent = { type: 'group_created', conversationId: 'g1', title: 'Crew', seq: 1 };
    await view.rerender(<ChatListScreen />);
    await waitFor(() => expect(mockedConversation.listInbox).toHaveBeenCalledTimes(2));
  });

  it('refetches again for a follow-up event (seq bumps re-fire the effect)', async () => {
    const view = await render(<ChatListScreen />);
    await waitFor(() => expect(mockedConversation.listInbox).toHaveBeenCalledTimes(1));

    liveChatValue.groupEvent = { type: 'group_dissolved', conversationId: 'g1', seq: 1 };
    await view.rerender(<ChatListScreen />);
    await waitFor(() => expect(mockedConversation.listInbox).toHaveBeenCalledTimes(2));

    liveChatValue.groupEvent = { type: 'group_dissolved', conversationId: 'g1', seq: 2 };
    await view.rerender(<ChatListScreen />);
    await waitFor(() => expect(mockedConversation.listInbox).toHaveBeenCalledTimes(3));
  });
});
