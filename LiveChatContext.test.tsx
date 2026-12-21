/**
 * PROJECT DREXDEL - LiveChatContext group lifecycle listener tests
 * FILE: __tests__/LiveChatContext.test.tsx
 *
 * The provider is the device-side terminus for the backend's group lifecycle
 * fan-out: it must register one socket handler per group event and expose the
 * latest payload (plus a monotonic seq) so inbox/roster/thread screens can
 * refetch or navigate. socket.io-client is mocked; no network escapes.
 */
import React from 'react';
import { render, waitFor, act, cleanup } from '@testing-library/react-native';
import { LiveChatProvider, useLiveChat } from '../src/state/LiveChatContext';

jest.mock('socket.io-client', () => ({ io: jest.fn() }));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { io } = require('socket.io-client');

// The provider only builds its socket once a session exists, and it reads the
// access token out of SecureStore before doing so — both are supplied here as an
// authenticated user with a token present. jest.setup.ts stubs getItemAsync to
// null globally, which would otherwise leave the provider permanently
// socketless: exactly the pre-login bug these tests now guard.
const mockAuth = { isAuthenticated: true };
jest.mock('../src/state/UserContext', () => ({ useUser: () => mockAuth }));
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async () => 'test-access-token'),
  setItemAsync: jest.fn(async () => {}),
  deleteItemAsync: jest.fn(async () => {}),
}));

type Handler = (payload: any) => void;
const handlers: Record<string, Handler> = {};
// Typed explicitly: `on` returns the socket itself for chaining, which makes
// TypeScript unable to infer the type from its own initializer without this.
const socket: {
  on: jest.Mock;
  emit: jest.Mock;
  disconnect: jest.Mock;
} = {
  on: jest.fn((event: string, cb: Handler) => {
    handlers[event] = cb;
    return socket;
  }),
  emit: jest.fn(),
  disconnect: jest.fn(),
};

let latest: any = null;
const Probe: React.FC = () => {
  latest = useLiveChat();
  return null;
};

const GROUP_EVENTS = [
  'group_created', 'group_updated', 'member_added',
  'member_removed', 'admin_transferred', 'group_dissolved',
] as const;

const renderProvider = async () => {
  await render(
    <LiveChatProvider>
      <Probe />
    </LiveChatProvider>,
  );
  // The provider awaits SecureStore before constructing the socket, so both
  // the connection and the handler registration land a tick after render.
  await waitFor(() => expect(io).toHaveBeenCalled());
  await waitFor(() => GROUP_EVENTS.forEach((e) => expect(handlers[e]).toBeDefined()));
};

beforeEach(() => {
  jest.clearAllMocks();
  mockAuth.isAuthenticated = true;
  for (const key of Object.keys(handlers)) delete handlers[key];
  latest = null;
  (io as jest.Mock).mockReturnValue(socket);
});

afterEach(() => cleanup());

describe('LiveChatContext socket lifecycle', () => {
  it('does NOT open a socket before a session exists', async () => {
    // Regression guard: the socket used to be built on mount with `[]` deps, so
    // it captured a null token and every reconnect replayed the empty auth —
    // the server answered "Authentication required" for the life of the app and
    // no realtime ever reached the device.
    mockAuth.isAuthenticated = false;
    await render(
      <LiveChatProvider>
        <Probe />
      </LiveChatProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(io).not.toHaveBeenCalled();
  });

  it('opens the socket WITH the stored access token once authenticated', async () => {
    mockAuth.isAuthenticated = true;
    await renderProvider();
    expect(io).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ auth: { token: 'test-access-token' } }),
    );
  });
});

describe('LiveChatContext reaction + poll realtime', () => {
  const baseMessage = {
    id: 'm1',
    senderId: 'u1',
    senderName: 'Sender',
    text: 'hello',
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  it('applies the SERVER reaction map rather than a local guess', async () => {
    await renderProvider();
    await act(async () => { handlers.new_message({ ...baseMessage, reactions: { '🔥': ['u9'] } }); });
    // The server is authoritative: whatever the acting client guessed locally is
    // replaced by the persisted map (here a DIFFERENT emoji set, proving this is
    // not a merge of the local guess).
    await act(async () => {
      handlers.message_reaction({
        messageId: 'm1',
        reactions: { '🔥': ['u2'], '👍': ['u1', 'u3'] },
      });
    });
    expect(latest.activeMessages[0].reactions).toEqual({ '🔥': ['u2'], '👍': ['u1', 'u3'] });
  });

  it('ignores a reaction aimed at a message that is not in this thread', async () => {
    await renderProvider();
    await act(async () => { handlers.new_message({ ...baseMessage, reactions: {} }); });
    await act(async () => { handlers.message_reaction({ messageId: 'other', reactions: { '🔥': ['u2'] } }); });
    expect(latest.activeMessages[0].reactions).toEqual({});
  });

  it('takes the server poll tally but keeps display fields the server does not send', async () => {
    await renderProvider();
    await act(async () => {
      handlers.new_message({
        id: 'm2',
        senderId: 'u1',
        senderName: 'Sender',
        createdAt: '2026-01-01T00:00:00.000Z',
        messageType: 'POLL',
        attachedPoll: {
          id: 'p1',
          question: 'Which night?',
          expiresAt: '2030-01-01T00:00:00.000Z',
          options: [
            { eventId: 'o1', eventTitle: 'Option One', votesCount: 0, votedUserIds: [] },
            { eventId: 'o2', eventTitle: 'Option Two', votesCount: 5, votedUserIds: [] },
          ],
        },
      });
    });
    // The persisted tally wins (o1 up, o2 down), while eventTitle/expiresAt -
    // which the server does not carry - are preserved from what we already had.
    await act(async () => {
      handlers.poll_voted({
        messageId: 'm2',
        poll: {
          id: 'p1',
          question: 'Which night?',
          options: [
            { eventId: 'o1', votesCount: 3, votedUserIds: ['u1', 'u2', 'u3'] },
            { eventId: 'o2', votesCount: 0, votedUserIds: [] },
          ],
        },
      });
    });
    const poll = latest.activeMessages[0].attachedPoll;
    expect(poll.options[0].votesCount).toBe(3);
    expect(poll.options[0].votedUserIds).toEqual(['u1', 'u2', 'u3']);
    expect(poll.options[1].votesCount).toBe(0);
    expect(poll.options[0].eventTitle).toBe('Option One');
    expect(poll.options[1].eventTitle).toBe('Option Two');
    expect(poll.expiresAt).toBe('2030-01-01T00:00:00.000Z');
  });
});

describe('LiveChatContext group lifecycle events', () => {
  it('registers a socket handler for every group lifecycle event', async () => {
    await renderProvider();
    GROUP_EVENTS.forEach((e) => expect(socket.on).toHaveBeenCalledWith(e, expect.any(Function)));
  });

  it('exposes the latest group event with an incrementing seq', async () => {
    await renderProvider();
    await act(async () => { handlers.member_added({ conversationId: 'g1', members: [] }); });
    expect(latest.groupEvent).toMatchObject({ type: 'member_added', conversationId: 'g1', seq: 1 });
    await act(async () => { handlers.group_dissolved({ conversationId: 'g1' }); });
    expect(latest.groupEvent).toMatchObject({ type: 'group_dissolved', conversationId: 'g1', seq: 2 });
  });

  it('ignores payloads without a conversationId', async () => {
    await renderProvider();
    await act(async () => { handlers.member_removed({ userId: 'u1' }); });
    expect(latest.groupEvent).toBeNull();
  });

  it('keeps the existing dm_inbox_update listener working alongside', async () => {
    await renderProvider();
    await act(async () => handlers.dm_inbox_update({
      conversationId: 'c1',
      lastMessageAt: '2026-01-01T00:00:00.000Z',
      lastMessagePreview: 'hi',
      from: { id: 'peer1' },
    }));
    expect(latest.dmInboxUpdates.c1).toMatchObject({ lastMessagePreview: 'hi', fromUserId: 'peer1' });
  });
});
