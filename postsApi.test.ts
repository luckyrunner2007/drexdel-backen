/**
 * PROJECT DREXDEL - POSTS API SERVICE TESTS
 * Mocks global.fetch and validates endpoint URLs/methods + response wrapping.
 */

import { postsApi } from '../src/services/api/postsApi';

const okJson = (body: any) =>
  Promise.resolve({
    text: () => Promise.resolve(JSON.stringify(body)),
    json: () => Promise.resolve(body),
    status: 200,
    ok: true,
    headers: new Map(),
  } as any);

const errJson = (status: number, body: any) =>
  Promise.resolve({
    text: () => Promise.resolve(JSON.stringify(body)),
    json: () => Promise.resolve(body),
    status,
    ok: status >= 200 && status < 300,
    headers: new Map(),
  } as any);

describe('postsApi', () => {
  beforeEach(() => {
    (global.fetch as jest.Mock)?.mockReset();
  });

    describe('createUploadSession', () => {
    it('calls POST /media/upload-session', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ uploadUrl: 'https://up', token: 'tok-1', fileKey: 'me/1.jpg', bucket: 'drexdel-media' }));
      const res = await postsApi.createUploadSession('IMAGE', 'photo.jpg', 'image/jpeg');
      expect(res.success).toBe(true);
      expect(res.data?.uploadUrl).toBe('https://up');
      expect(res.data?.token).toBe('tok-1');
      expect(res.data?.fileKey).toBe('me/1.jpg');
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/media/upload-session'), expect.objectContaining({ method: 'POST' }));
    });
  });

  describe('uploadToPresignedUrl', () => {
    // The signed UPLOAD url is paired with a path-scoped JWT that must travel as
    // `Authorization: Bearer <token>`; Supabase rejects a PUT that carries only
    // the URL. This client used to omit it, so media never uploaded.
    it('PUTs the bytes with the path-scoped token as an Authorization bearer', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(Promise.resolve({ ok: true, status: 200 } as any));
      const blob = { type: 'image/jpeg' } as unknown as Blob;

      await postsApi.uploadToPresignedUrl('https://up/x', blob, 'tok-1');

      expect(global.fetch).toHaveBeenCalledWith(
        'https://up/x',
        expect.objectContaining({
          method: 'PUT',
          headers: expect.objectContaining({
            'Content-Type': 'image/jpeg',
            Authorization: 'Bearer tok-1',
          }),
        })
      );
    });

    it('omits the Authorization header when no token is supplied (the signed URL carries its own JWT)', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(Promise.resolve({ ok: true, status: 200 } as any));
      await postsApi.uploadToPresignedUrl('https://up/x', {} as Blob);
      const headers = (global.fetch as jest.Mock).mock.calls[0][1].headers;
      expect(headers.Authorization).toBeUndefined();
    });

    it('surfaces a rejected PUT with its status', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(Promise.resolve({ ok: false, status: 403 } as any));
      await expect(
        postsApi.uploadToPresignedUrl('https://up/x', {} as Blob, 'tok-1')
      ).rejects.toThrow(/403/);
    });
  });

  describe('createPost', () => {
    it('calls POST /posts with payload', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, data: { id: 'p1', caption: 'hi', mediaType: 'IMAGE' } }));
      const res = await postsApi.createPost({ mediaUrl: 'k', mediaType: 'IMAGE', caption: 'hi' });
      expect(res.success).toBe(true);
      expect(res.data?.data?.caption).toBe('hi');
    });
  });

  describe('fetchFeed', () => {
    it('calls GET /posts/feed', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({
        success: true,
        data: [],
        pagination: { page: 1, limit: 20, total: 0, totalPages: 0, hasMore: false },
      }));
      const res = await postsApi.fetchFeed({ page: 1, limit: 20 });
      expect(res.success).toBe(true);
      expect(Array.isArray(res.data?.data)).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/posts/feed?page=1&limit=20'), expect.objectContaining({ method: 'GET' }));
    });
  });

  describe('toggleLike', () => {
    it('calls POST /posts/:id/like', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, data: { liked: true } }));
      const res = await postsApi.toggleLike('p1');
      expect(res.success).toBe(true);
      expect(res.data?.data?.liked).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/posts/p1/like'), expect.objectContaining({ method: 'POST' }));
    });
  });

  describe('sharePost', () => {
    it('calls POST /posts/:id/share with ids array', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, data: [{ id: 's1' }] }));
      const res = await postsApi.sharePost('p1', { sharedToIds: ['u1'] });
      expect(res.success).toBe(true);
      expect(Array.isArray(res.data?.data)).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/posts/p1/share'), expect.objectContaining({ method: 'POST', body: JSON.stringify({ sharedToIds: ['u1'] }) }));
    });
  });

  describe('fetchComments', () => {
    it('calls GET /posts/:id/comments', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({
        success: true,
        data: [],
        pagination: { page: 1, limit: 20, total: 0, totalPages: 0, hasMore: false },
      }));
      const res = await postsApi.fetchComments('p1', { page: 1, limit: 20 });
      expect(res.success).toBe(true);
      expect(Array.isArray(res.data?.data)).toBe(true);
            expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/posts/p1/comments?page=1&limit=20'), expect.objectContaining({ method: 'GET' }));
    });
  });

  describe('editPost', () => {
    it('calls PATCH /posts/:id with patch payload', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, data: { id: 'p1', caption: 'new caption', isEdited: true } }));
      const res = await postsApi.editPost('p1', { caption: 'new caption' });
      expect(res.success).toBe(true);
      expect(res.data?.data?.caption).toBe('new caption');
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/posts/p1'), expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ caption: 'new caption' }) }));
    });
  });

  describe('reportPost', () => {
    it('calls POST /posts/:id/report with reason', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, data: { reported: true, id: 'rep1' } }));
      const res = await postsApi.reportPost('p1', { reason: 'SPAM' });
      expect(res.success).toBe(true);
      expect(res.data?.data?.reported).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/posts/p1/report'), expect.objectContaining({ method: 'POST', body: JSON.stringify({ reason: 'SPAM' }) }));
    });
  });

  describe('savePost', () => {
    it('calls POST /posts/:id/save', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, data: { saved: true, savesCount: 3 } }));
      const res = await postsApi.savePost('p1');
      expect(res.success).toBe(true);
      expect(res.data?.data?.saved).toBe(true);
      expect(res.data?.data?.savesCount).toBe(3);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/posts/p1/save'), expect.objectContaining({ method: 'POST' }));
    });
  });

  describe('listSaves', () => {
    it('calls GET /posts/:id/saves with query', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({
        success: true,
        data: [{ id: 'me', name: 'Me', username: 'me', avatarUrl: null, isVerified: false }],
        pagination: { page: 1, limit: 20, total: 1, totalPages: 1, hasMore: false },
      }));
      const res = await postsApi.listSaves('p1', { page: 1, limit: 20 });
      expect(res.success).toBe(true);
      expect(Array.isArray(res.data?.data)).toBe(true);
      expect(res.data?.data?.[0]?.id).toBe('me');
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/posts/p1/saves?page=1&limit=20'), expect.objectContaining({ method: 'GET' }));
    });
  });

  describe('listSavedPosts', () => {
    it('calls GET /posts/saved with query', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({
        success: true,
        data: [{ id: 'p1', caption: 'hi', mediaType: 'IMAGE', user: { id: 'me', name: 'Me', username: 'me', avatarUrl: null, isVerified: false } }],
        pagination: { page: 1, limit: 20, total: 1, totalPages: 1, hasMore: false },
      }));
      const res = await postsApi.listSavedPosts({ page: 1, limit: 20 });
      expect(res.success).toBe(true);
      expect(Array.isArray(res.data?.data)).toBe(true);
      expect(res.data?.data?.[0]?.id).toBe('p1');
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/posts/saved?page=1&limit=20'), expect.objectContaining({ method: 'GET' }));
    });
  });
});

