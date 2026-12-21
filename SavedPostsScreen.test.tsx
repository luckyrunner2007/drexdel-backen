/**
 * PROJECT DREXDEL - SavedPostsScreen tests
 * Mirrors the DmThreadScreen pattern: mock expo-router + postsApi and assert render.
 */
import React from 'react';
import { render, waitFor, fireEvent } from '@testing-library/react-native';
import { useRouter } from 'expo-router';
import { SavedPostsScreen } from '../src/screens/Discovery/SavedPostsScreen';
import { postsApi } from '../src/services/api/postsApi';
import { useUser } from '../src/state/UserContext';

jest.mock('expo-router');
jest.mock('../src/services/api/postsApi');
jest.mock('../src/state/UserContext');

const mockedUseRouter = useRouter as jest.MockedFunction<typeof useRouter>;
const mockedPostsApi = postsApi as jest.Mocked<typeof postsApi>;
const mockedUseUser = useUser as jest.MockedFunction<typeof useUser>;

const savedPost = {
  id: 'p1',
  userId: 'me',
  user: { id: 'me', name: 'Me', username: 'me', avatarUrl: null, isVerified: false },
  eventId: null,
  event: null,
  mediaUrl: 'https://cdn/x.jpg',
  mediaType: 'IMAGE' as const,
  thumbnailUrl: null,
  durationSeconds: null,
  caption: 'hello',
  status: 'PUBLISHED',
  isPastEventMemory: false,
  isUpcomingEventReel: false,
  isSoftDeleted: false,
  likesCount: 1,
  commentsCount: 0,
  isLiked: false,
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-01T00:00:00.000Z',
};

const pageResponse = (data: any[]) => ({
  success: true,
  status: 200,
  message: '',
  data: {
    success: true,
    data,
    pagination: { page: 1, limit: 20, total: data.length, totalPages: 1, hasMore: false },
  },
} as any);

beforeEach(() => {
  mockedUseRouter.mockReturnValue({ push: jest.fn() } as any);
  mockedUseUser.mockReturnValue({ user: { id: 'me', username: 'me', email: '', isLoadingSession: false } } as any);
});

describe('SavedPostsScreen', () => {
  it('renders saved posts', async () => {
    mockedPostsApi.listSavedPosts.mockResolvedValue(pageResponse([savedPost]));
    const { getByText } = await render(<SavedPostsScreen />);
    await waitFor(() => expect(getByText('Saved Posts')).toBeTruthy());
    expect(getByText(/hello/)).toBeTruthy();
  });

  it('renders the empty state when there are no saved posts', async () => {
    mockedPostsApi.listSavedPosts.mockResolvedValue(pageResponse([]));
    const { getByText } = await render(<SavedPostsScreen />);
    await waitFor(() => expect(getByText('No saved posts yet.')).toBeTruthy());
  });

  it('refreshes saved posts when pulled', async () => {
    mockedPostsApi.listSavedPosts.mockResolvedValue(pageResponse([savedPost]));
    const { getByTestId } = await render(<SavedPostsScreen />);
    await waitFor(() => expect(getByTestId('saved-posts-list')).toBeTruthy());

    mockedPostsApi.listSavedPosts.mockClear();
    const flatList = getByTestId('saved-posts-list');
    flatList.props.onRefresh?.();

    await waitFor(() => expect(mockedPostsApi.listSavedPosts).toHaveBeenCalledWith({ page: 1, limit: 20 }));
  });
});
