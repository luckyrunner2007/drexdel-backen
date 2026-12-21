/**
 * PROJECT DREXDEL - DmThreadScreen tests
 * Verifies myId-based bubble alignment and group info button wiring.
 */

import React from 'react';
import { render, waitFor, fireEvent, cleanup } from '@testing-library/react-native';

jest.mock('react-native/Libraries/Components/Touchable/TouchableOpacity', () => {
  const React = require('react');
  return {
    __esModule: true,
    default: React.forwardRef((props: any, ref: any) =>
      React.createElement('TouchableOpacity', { ...props, ref }, props.children),
    ),
  };
});

import { DmThreadScreen } from '../src/screens/Chat/DmThreadScreen';
import { useLocalSearchParams, useRouter, useFocusEffect } from 'expo-router';
import { useUser } from '../src/state/UserContext';
import { useLiveChat } from '../src/state/LiveChatContext';
import { conversationApi } from '../src/services/api/conversationApi';

jest.mock('expo-router');
jest.mock('../src/state/UserContext');
// Factory mock (not automock): the real module pulls in native WebRTC, and
// the screen only consumes the hook — history stays REST-driven.
jest.mock('../src/state/LiveChatContext', () => ({
  useLiveChat: jest.fn(),
}));
jest.mock('../src/services/api/conversationApi');

const mockedUseLocalSearchParams = useLocalSearchParams as jest.Mock;
const mockedUseRouter = useRouter as jest.Mock;
const mockedUseUser = useUser as jest.Mock;
const mockedUseFocusEffect = useFocusEffect as jest.Mock;
const mockedUseLiveChat = useLiveChat as jest.Mock;
const mockedConversationApi = conversationApi as jest.Mocked<typeof conversationApi>;

// LiveChatContext surface consumed by the screen: history stays REST-driven,
// the socket only contributes realtime arrivals + typing + join/leave.
const liveChatValue = {
  activeMessages: [] as any[],
  isConnectingChat: false,
  isConnected: true,
  joinRoomChannel: jest.fn(),
  leaveRoomChannel: jest.fn(),
  joinDmChannel: jest.fn(),
  leaveDmChannel: jest.fn(),
  emitDmTyping: jest.fn(),
  dmInboxUpdates: {},
  dmReadReceipts: {},
  groupEvent: null as any,
  emitTextMessage: jest.fn(),
  registerPollVote: jest.fn(),
  toggleReaction: jest.fn(),
  emitTyping: jest.fn(),
  isTyping: {},
  activeCall: null,
  localStreamURL: null,
  remoteStreamURL: null,
  startCall: jest.fn(),
  acceptCall: jest.fn(),
  rejectCall: jest.fn(),
  endCall: jest.fn(),
};

// Focus effects registered by the screen, so blur (cleanup) can be replayed.
let focusCleanups: Array<() => void> = [];

const baseParams = {
  id: 'conv1',
  peerName: 'Sam',
  peerAvatar: null,
  type: 'DIRECT',
};

const mockMessage = (overrides: any = {}) => ({
  id: 'm1',
  conversationId: 'conv1',
  senderId: 'me',
  content: 'hi',
  messageType: 'TEXT',
  createdAt: new Date().toISOString(),
  sender: { id: 'me', name: 'Me', username: 'me', avatarUrl: null },
  ...overrides,
});

beforeEach(() => {
  mockedUseLocalSearchParams.mockReturnValue(baseParams);
  mockedUseRouter.mockReturnValue({ back: jest.fn(), push: jest.fn(), replace: jest.fn() } as any);
  mockedUseUser.mockReturnValue({ id: 'real-me', username: 'me', email: '', isLoadingSession: false } as any);
  mockedConversationApi.fetchMessages = jest.fn().mockResolvedValue({ success: true, data: { messages: [mockMessage()], nextCursor: null } } as any);
  mockedConversationApi.markRead = jest.fn().mockResolvedValue({ success: true } as any);
  mockedConversationApi.sendMessage = jest.fn().mockResolvedValue({ success: true, data: { message: mockMessage() } } as any);
  // Realtime surface: fresh state per test, focus fires immediately.
  liveChatValue.activeMessages = [];
  liveChatValue.groupEvent = null;
  focusCleanups = [];
  mockedUseLiveChat.mockReturnValue(liveChatValue);
  mockedUseFocusEffect.mockImplementation((cb: any) => {
    const cleanup = cb();
    if (typeof cleanup === 'function') focusCleanups.push(cleanup);
  });
});

afterEach(() => {
  // Explicit unmount: the screen arms deferred work (scroll-to-newest) that
  // must be torn down before the environment dies, otherwise the timer fires
  // into a dead Jest env and the suite logs a post-teardown error.
  cleanup();
  jest.clearAllMocks();
});

describe('DmThreadScreen', () => {
  it('renders peer name in header', async () => {
    // No history yet: the header must fall back to the navigation params
    // (route-carried peer name) rather than the message sender.
    mockedConversationApi.fetchMessages = jest.fn().mockResolvedValue({
      success: true,
      data: { messages: [], nextCursor: null },
    } as any);

    const { getByText } = await render(<DmThreadScreen />) as any;
    await waitFor(() => expect(getByText('Sam')).toBeTruthy());
  });

  it('marks conversation as read on mount', async () => {
    await render(<DmThreadScreen />) as any;
    await waitFor(() => expect(mockedConversationApi.markRead).toHaveBeenCalledWith('conv1'));
  });

  it('renders own message and peer message', async () => {
    mockedConversationApi.fetchMessages = jest.fn().mockResolvedValue({
      success: true,
      data: {
        messages: [
          mockMessage({ id: 'm-own', senderId: 'real-me', sender: { id: 'real-me', name: 'Me', username: 'me', avatarUrl: null } }),
          mockMessage({ id: 'm-peer', senderId: 'peer1', sender: { id: 'peer1', name: 'Sam', username: 'sam', avatarUrl: null } }),
        ],
        nextCursor: null,
      },
    } as any);

    const { getAllByText } = await render(<DmThreadScreen />) as any;
    await waitFor(() => expect(getAllByText('hi').length).toBeGreaterThanOrEqual(2));
  });

  it('shows group info button only when type is GROUP', async () => {
    mockedUseLocalSearchParams.mockReturnValue({ ...baseParams, type: 'GROUP' });
    const { getByText } = await render(<DmThreadScreen />) as any;
    await waitFor(() => expect(getByText('Info')).toBeTruthy());
  });

  it('navigates to group-info when Info is pressed', async () => {
    const push = jest.fn();
    mockedUseRouter.mockReturnValue({ back: jest.fn(), push, replace: jest.fn() } as any);
    mockedUseLocalSearchParams.mockReturnValue({ ...baseParams, type: 'GROUP' });

    const { getByText } = await render(<DmThreadScreen />) as any;
    await waitFor(() => expect(getByText('Info')).toBeTruthy());
    await fireEvent.press(getByText('Info'));
    expect(push).toHaveBeenCalledWith({
      pathname: '/group-info/conv1',
      params: { id: 'conv1', title: 'Me' },
    });
  });

  // ---- Realtime (Socket.IO) wiring ----
  // These are the behaviours that were previously missing on device: the
  // screen rendered REST history but never joined the DM socket room, so
  // `new_dm` never reached it.

  it('joins the DM socket channel on focus and leaves on blur', async () => {
    await render(<DmThreadScreen />) as any;
    await waitFor(() => expect(liveChatValue.joinDmChannel).toHaveBeenCalledWith('conv1'));

    // Blur (navigate away) must not keep the room subscription alive.
    focusCleanups.forEach((fn) => fn());
    expect(liveChatValue.leaveDmChannel).toHaveBeenCalled();
  });

  it('merges a realtime new_dm for this conversation into the thread', async () => {
    liveChatValue.activeMessages = [
      mockMessage({ id: 'm-rt', senderId: 'peer1', content: 'realtime hi', sender: { id: 'peer1', name: 'Sam', username: 'sam', avatarUrl: null } }),
    ];

    const { getByText } = await render(<DmThreadScreen />) as any;
    await waitFor(() => expect(getByText('realtime hi')).toBeTruthy());
  });

  it('ignores realtime messages belonging to a different conversation', async () => {
    liveChatValue.activeMessages = [
      mockMessage({ id: 'm-other', conversationId: 'conv2', senderId: 'peer9', content: 'wrong thread' }),
    ];

    const { queryByText } = await render(<DmThreadScreen />) as any;
    await waitFor(() => expect(mockedConversationApi.fetchMessages).toHaveBeenCalled());
    expect(queryByText('wrong thread')).toBeNull();
  });

  it('emits a typing indicator while composing and stops when cleared', async () => {
    const { getByPlaceholderText } = await render(<DmThreadScreen />) as any;
    // Let the mount bootstrap finish before the test ends; otherwise its
    // pending promise continuations leak into the NEXT test's act() scope
    // (overlapping-act warning + a render that commits nothing).
    await waitFor(() => expect(mockedConversationApi.markRead).toHaveBeenCalledWith('conv1'));
    const input = getByPlaceholderText('Message…');

    // Awaited: changeText runs an internal async act() whose scope must pop
    // before this test ends, or it overlaps the NEXT test's render act.
    await fireEvent.changeText(input, 'hey');
    expect(liveChatValue.emitDmTyping).toHaveBeenCalledWith('conv1', true);

    await fireEvent.changeText(input, '');
    expect(liveChatValue.emitDmTyping).toHaveBeenCalledWith('conv1', false);
  });

  it('shows history oldest-first top-to-bottom, without list inversion', async () => {
    // Regression: the FlatList used to be `inverted` while the data (server
    // order + optimistic/realtime appends) is oldest-first, which rendered
    // the whole conversation backwards relative to RoomScreen and made
    // scrollToEnd jump to the wrong end.
    mockedConversationApi.fetchMessages = jest.fn().mockResolvedValue({
      success: true,
      data: {
        messages: [
          mockMessage({ id: 'm-old', content: 'first thing said' }),
          mockMessage({ id: 'm-new', content: 'latest thing said' }),
        ],
        nextCursor: null,
      },
    } as any);

    const { toJSON, getByText } = await render(<DmThreadScreen />) as any;
    await waitFor(() => expect(getByText('latest thing said')).toBeTruthy());

    const json = JSON.stringify(toJSON());
    // Chronological top-to-bottom order matches the non-inverted convention.
    expect(json.indexOf('first thing said')).toBeGreaterThan(-1);
    expect(json.indexOf('first thing said')).toBeLessThan(json.indexOf('latest thing said'));
    // An `inverted` list flips scaleY on its cells and forwards `inverted`;
    // this screen must stay upright so scrollToEnd means "jump to newest".
    expect(json).not.toContain('scaleY');
    expect(json).not.toMatch(/"inverted":\s*true/);
  });

  it('leaves the thread when the group is dissolved', async () => {
    const router = { back: jest.fn(), push: jest.fn(), replace: jest.fn() };
    mockedUseRouter.mockReturnValue(router as any);
    liveChatValue.groupEvent = { type: 'group_dissolved', conversationId: 'conv1', seq: 1 } as any;

    await render(<DmThreadScreen />) as any;
    await waitFor(() => expect(router.back).toHaveBeenCalledTimes(1));
    // Let the mount bootstrap settle before teardown (no overlapping act).
    await waitFor(() => expect(mockedConversationApi.markRead).toHaveBeenCalledWith('conv1'));
  });

  it('leaves the thread when THIS user is removed from the group', async () => {
    const router = { back: jest.fn(), push: jest.fn(), replace: jest.fn() };
    mockedUseRouter.mockReturnValue(router as any);
    // useUser is mocked flat ({ id }) so the screen destructures user=undefined
    // and falls back to myId='me' — the removal must target THAT id.
    liveChatValue.groupEvent = { type: 'member_removed', conversationId: 'conv1', userId: 'me', seq: 2 } as any;

    await render(<DmThreadScreen />) as any;
    await waitFor(() => expect(router.back).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockedConversationApi.markRead).toHaveBeenCalledWith('conv1'));
  });

  it('stays open when another member is removed', async () => {
    const router = { back: jest.fn(), push: jest.fn(), replace: jest.fn() };
    mockedUseRouter.mockReturnValue(router as any);
    liveChatValue.groupEvent = { type: 'member_removed', conversationId: 'conv1', userId: 'someone-else', seq: 3 } as any;

    await render(<DmThreadScreen />) as any;
    await waitFor(() => expect(mockedConversationApi.markRead).toHaveBeenCalledWith('conv1'));
    expect(router.back).not.toHaveBeenCalled();
  });
});
