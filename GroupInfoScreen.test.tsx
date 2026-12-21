/**
 * PROJECT DREXDEL - GroupInfoScreen realtime group lifecycle tests
 * FILE: __tests__/GroupInfoScreen.test.tsx
 *
 * The roster screen reacts to `groupEvent` (the provider's union of the six
 * backend group lifecycle broadcasts): same-conversation membership/metadata
 * changes refetch the roster, while dissolution or removal-of-self navigates
 * back instead of refetching a conversation that no longer exists.
 */
import React from 'react';
import { render, waitFor } from '@testing-library/react-native';
import { GroupInfoScreen } from '../src/screens/Chat/GroupInfoScreen';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useUser } from '../src/state/UserContext';
import { useLiveChat } from '../src/state/LiveChatContext';
import { conversationApi } from '../src/services/api/conversationApi';

jest.mock('expo-router');
jest.mock('../src/state/UserContext');
// Factory mock: the real module pulls in native WebRTC through the socket layer.
jest.mock('../src/state/LiveChatContext', () => ({
  useLiveChat: jest.fn(),
}));
jest.mock('../src/services/api/conversationApi');

const mockedParams = useLocalSearchParams as jest.Mock;
const mockedRouter = useRouter as jest.Mock;
const mockedUseUser = useUser as jest.Mock;
const mockedUseLiveChat = useLiveChat as jest.Mock;
const mockedApi = conversationApi as jest.Mocked<typeof conversationApi>;

const groupSummary = {
  id: 'g1', type: 'GROUP', title: 'Crew', description: null, avatarUrl: null,
  isPublic: false, createdBy: 'admin-me', lastMessageAt: null,
  lastMessagePreview: null, muted: false, lastReadAt: null, unreadHint: 0,
  peers: [],
  members: [
    { userId: 'admin-me', role: 'ADMIN', user: { id: 'admin-me', name: 'Me', username: 'me', avatarUrl: null, isVerified: false } },
    { userId: 'member1', role: 'MEMBER', user: { id: 'member1', name: 'Sam', username: 'sam', avatarUrl: null, isVerified: false } },
  ],
};

let liveChatValue: { groupEvent: any };

beforeEach(() => {
  jest.clearAllMocks();
  mockedParams.mockReturnValue({ id: 'g1', title: 'Crew' });
  mockedRouter.mockReturnValue({ back: jest.fn(), push: jest.fn(), replace: jest.fn() });
  mockedUseUser.mockReturnValue({ user: { id: 'admin-me', username: 'me' } });
  liveChatValue = { groupEvent: null };
  mockedUseLiveChat.mockImplementation(() => liveChatValue);
  mockedApi.listInbox = jest.fn().mockResolvedValue({ success: true, data: { conversations: [groupSummary] } } as any);
});

describe('GroupInfoScreen realtime group lifecycle handling', () => {
  it('loads the roster on mount', async () => {
    const { findByText } = await render(<GroupInfoScreen />);
    await findByText('Sam');
    expect(mockedApi.listInbox).toHaveBeenCalledTimes(1);
  });

  it('refetches when a group event for THIS conversation arrives', async () => {
    const view = await render(<GroupInfoScreen />);
    await view.findByText('Sam');
    expect(mockedApi.listInbox).toHaveBeenCalledTimes(1);

    liveChatValue.groupEvent = { type: 'member_added', conversationId: 'g1', seq: 1 };
    await view.rerender(<GroupInfoScreen />);
    await waitFor(() => expect(mockedApi.listInbox).toHaveBeenCalledTimes(2));
  });

  it('navigates back (not refetch) when the group is dissolved', async () => {
    const router = { back: jest.fn(), push: jest.fn(), replace: jest.fn() };
    mockedRouter.mockReturnValue(router as any);
    const view = await render(<GroupInfoScreen />);
    await view.findByText('Sam');

    liveChatValue.groupEvent = { type: 'group_dissolved', conversationId: 'g1', seq: 1 };
    await view.rerender(<GroupInfoScreen />);
    await waitFor(() => expect(router.back).toHaveBeenCalledTimes(1));
    expect(mockedApi.listInbox).toHaveBeenCalledTimes(1);
  });

  it('navigates back when THIS user is removed from the group', async () => {
    const router = { back: jest.fn(), push: jest.fn(), replace: jest.fn() };
    mockedRouter.mockReturnValue(router as any);
    const view = await render(<GroupInfoScreen />);
    await view.findByText('Sam');

    liveChatValue.groupEvent = { type: 'member_removed', conversationId: 'g1', userId: 'admin-me', seq: 2 };
    await view.rerender(<GroupInfoScreen />);
    await waitFor(() => expect(router.back).toHaveBeenCalledTimes(1));
    expect(mockedApi.listInbox).toHaveBeenCalledTimes(1);
  });

  it('ignores lifecycle events for a different conversation', async () => {
    const router = { back: jest.fn(), push: jest.fn(), replace: jest.fn() };
    mockedRouter.mockReturnValue(router as any);
    const view = await render(<GroupInfoScreen />);
    await view.findByText('Sam');

    liveChatValue.groupEvent = { type: 'group_dissolved', conversationId: 'OTHER', seq: 3 };
    await view.rerender(<GroupInfoScreen />);
    await waitFor(() => expect(mockedApi.listInbox).toHaveBeenCalledTimes(1));
    expect(router.back).not.toHaveBeenCalled();
  });
});
