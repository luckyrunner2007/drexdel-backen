/**
 * PROJECT DREXDEL - MediaFeedPost tests
 * Verifies the Save + Report + Edit wiring alongside the existing like interaction.
 */
import React from 'react';
import { render, fireEvent, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';
import { MediaFeedPost } from '../src/components/Discovery/MediaFeedPost';
import { postsApi } from '../src/services/api/postsApi';

jest.mock('../src/services/api/postsApi');
const mockedPostsApi = postsApi as jest.Mocked<typeof postsApi>;

const basePost = {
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
  likesCount: 10,
  commentsCount: 2,
  isLiked: false,
  isSaved: false,
  savesCount: 0,
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-01T00:00:00.000Z',
};

let alertSpy: any;
let promptSpy: any;

beforeEach(() => {
  mockedPostsApi.toggleLike.mockResolvedValue({ success: true, data: { liked: true }, status: 200, message: '' } as any);
  mockedPostsApi.savePost.mockResolvedValue({ success: true, data: { saved: true, savesCount: 1 }, status: 200, message: '' } as any);
  mockedPostsApi.reportPost.mockResolvedValue({ success: true, data: { reported: true, id: 'rep1' }, status: 201, message: '' } as any);
  mockedPostsApi.editPost.mockResolvedValue({ success: true, data: { id: 'p1', caption: 'new caption', isEdited: true }, status: 200, message: '' } as any);
  alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  promptSpy = jest.fn((_title: string, _message: string, cb: (text?: string) => void) => cb?.('new caption'));
  (Alert as any).prompt = promptSpy;
});

afterEach(() => {
  alertSpy.mockRestore();
  (Alert as any).prompt = undefined;
});

describe('MediaFeedPost', () => {
  it('toggles save when the save button is pressed', async () => {
    const { getByTestId } = await render(<MediaFeedPost post={basePost as any} />);
    fireEvent.press(getByTestId('save-post'));
    await waitFor(() => expect(mockedPostsApi.savePost).toHaveBeenCalledWith('p1'));
  });

  it('reports the post when the report button is pressed', async () => {
    const { getByTestId } = await render(<MediaFeedPost post={basePost as any} />);
    fireEvent.press(getByTestId('report-post'));
    await waitFor(() => expect(mockedPostsApi.reportPost).toHaveBeenCalledWith('p1', { reason: 'SPAM' }));
  });

  it('shows edit button only for the post owner', async () => {
    const { getByTestId, queryByTestId } = await render(<MediaFeedPost post={basePost as any} currentUserId="me" />);
    expect(getByTestId('edit-post')).toBeTruthy();
    const { queryByTestId: q2 } = await render(<MediaFeedPost post={{ ...basePost, userId: 'other' } as any} currentUserId="me" />);
    expect(q2('edit-post')).toBeNull();
  });

  it('edits the post when the owner presses edit', async () => {
    const { getByTestId } = await render(<MediaFeedPost post={basePost as any} currentUserId="me" />);
    fireEvent.press(getByTestId('edit-post'));
    await waitFor(() => expect(mockedPostsApi.editPost).toHaveBeenCalledWith('p1', { caption: 'new caption' }));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith('Updated', 'Your caption has been updated.'));
  });

  it('shows an error alert when like fails', async () => {
    mockedPostsApi.toggleLike.mockResolvedValueOnce({ success: false, message: 'Like failed', status: 500 } as any);
    const { getByTestId } = await render(<MediaFeedPost post={basePost as any} />);
    fireEvent.press(getByTestId('like-post'));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith('Error', 'Like failed'));
  });

  it('shows an error alert when save fails', async () => {
    mockedPostsApi.savePost.mockResolvedValueOnce({ success: false, message: 'Save failed', status: 500 } as any);
    const { getByTestId } = await render(<MediaFeedPost post={basePost as any} />);
    fireEvent.press(getByTestId('save-post'));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith('Error', 'Save failed'));
  });
});
