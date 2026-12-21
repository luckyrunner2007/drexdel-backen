/**
 * PROJECT DREXDEL - POSTS / MEDIA UPLOAD INTEGRATION TESTS
 * FILE: __tests__/posts.test.ts
 *
 * Exercises the new postController against the real Express app with
 * Prisma mocked out. Auth is real (JWT).
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('../src/config/db', () => ({
  prisma: {
    $transaction: jest.fn(async (arg: any) => Array.isArray(arg) ? Promise.all(arg) : arg(prisma)),
    post: { findFirst: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), count: jest.fn() },
    comment: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), count: jest.fn(), groupBy: jest.fn() },
    like: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), delete: jest.fn(), count: jest.fn(), groupBy: jest.fn() },
    share: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), delete: jest.fn() },
    postReport: { findFirst: jest.fn(), create: jest.fn(), findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
    savedPost: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), delete: jest.fn(), count: jest.fn() },
    user: { findUnique: jest.fn(), findMany: jest.fn() },
    event: { findFirst: jest.fn() },
    // Social-graph block filtering runs on the post surfaces (feed, comments,
    // likes) via services/blockGuard, so the model must exist in this mock.
    // Default to "nobody is blocked" here; individual tests override as needed.
    userFollow: { findMany: jest.fn().mockResolvedValue([]) },
  },
  checkDBHealth: jest.fn().mockResolvedValue(true),
  disconnectDB: jest.fn().mockResolvedValue(undefined),
  connectDB: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/config/redis', () => ({
  cacheGet: jest.fn().mockResolvedValue(null),
  cacheSet: jest.fn().mockResolvedValue(undefined),
  getRedisClient: jest.fn(),
  getRedisConnection: jest.fn().mockReturnValue({ on: jest.fn(), once: jest.fn() }),
}));
jest.mock('bullmq', () => ({
  Queue: jest.fn(() => ({ add: jest.fn().mockResolvedValue(undefined), close: jest.fn() })),
  Worker: jest.fn(() => ({ close: jest.fn(), on: jest.fn() })),
}));
// The REAL config/supabase module runs in this suite — key derivation from
// mimeType, ownership/extension checks, object existence verification and
// read-time URL signing are all production code under test. Only the
// supabase-js client factory is faked so the suite never touches the network.
// Env is forced here, BEFORE ../src/app (which pulls config/supabase) loads.
process.env.SUPABASE_URL = 'http://supabase.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test-key';
process.env.SUPABASE_BUCKET = 'drexdel-media';
jest.mock('@supabase/supabase-js', () => {
  const storageApi = {
    createSignedUploadUrl: jest.fn(),
    info: jest.fn(),
    createSignedUrls: jest.fn(),
  };
  (globalThis as any).__mediaStorageApi = storageApi;
  return {
    createClient: jest.fn(() => ({ storage: { from: jest.fn(() => storageApi) } })),
  };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require('../src/app');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { prisma } = require('../src/config/db');

// Fake storage API created by the @supabase/supabase-js mock above (available
// only after ../src/app pulled config/supabase in).
const storageApi: {
  createSignedUploadUrl: jest.Mock;
  info: jest.Mock;
  createSignedUrls: jest.Mock;
} = (globalThis as any).__mediaStorageApi;

const JWT_SECRET = process.env.JWT_SECRET || 'test-secret-32-chars-long-xxxxxx';
const me = { sub: 'me', role: 'CASUAL' };
const token = jwt.sign(me, JWT_SECRET, { expiresIn: '1h' });
const auth = { Authorization: 'Bearer ' + token };
const basePost = { id: 'p1', userId: 'me', user: { id: 'me', name: 'Me', username: 'me', avatarUrl: null, isVerified: false }, eventId: null, event: null, mediaUrl: 'me/p1.jpg', mediaType: 'IMAGE', thumbnailUrl: null, durationSeconds: null, caption: 'hello', status: 'PUBLISHED', isPastEventMemory: false, isUpcomingEventReel: false, isSoftDeleted: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };

beforeEach(() => {
  jest.clearAllMocks();
  // mockReset + re-programming (not just clearAllMocks) so no queued
  // mockResolvedValueOnce from a previous test can leak into this one.
  storageApi.createSignedUploadUrl.mockReset();
  storageApi.createSignedUploadUrl.mockResolvedValue({ data: { signedUrl: 'https://signed.example.com/x', token: 'tok', path: 'me/123.jpg' }, error: null });
  storageApi.info.mockReset();
  storageApi.info.mockResolvedValue({ data: { id: 'object', size: 1024, mimetype: 'image/jpeg' }, error: null });
  // Mirrors the real storage-js contract: createSignedUrls resolves
  // { data: [{ path, signedUrl, error }], error } — NOT a bare array.
  storageApi.createSignedUrls.mockReset();
  storageApi.createSignedUrls.mockImplementation(async (paths: string[]) => ({
    data: paths.map((p: string) => ({ path: p, signedUrl: 'https://storage.signed/' + p + '?sig=test', error: null })),
    error: null,
  }));
  (prisma.user.findUnique as jest.Mock).mockImplementation(async (args: any) => {
    if (args.where.id === 'me') return { id: 'me', name: 'Me', username: 'me', role: 'CASUAL' };
    return null;
  });
});

describe('POST /v1/media/upload-session', () => {
  it('returns 401 without auth', async () => {
    const res = await request(app).post('/v1/media/upload-session').send({ mediaType: 'IMAGE', filename: 'a.jpg', mimeType: 'image/jpeg' });
    expect(res.status).toBe(401);
  });
  it('creates a signed upload url with valid payload', async () => {
    const res = await request(app).post('/v1/media/upload-session').set(auth).send({ mediaType: 'IMAGE', filename: 'a.jpg', mimeType: 'image/jpeg' });
    expect(res.status).toBe(200);
    expect(res.body.uploadUrl).toBeDefined();
    expect(res.body.fileKey).toBeDefined();
    expect(res.body.bucket).toBe('drexdel-media');
    // Path-scoped upload token: the client must send it as an Authorization
    // bearer on the PUT, so it is part of the session contract (not optional).
    expect(res.body.token).toBe('tok');
  });
  it('still succeeds when Supabase omits the optional token (the signed URL carries its own)', async () => {
    const { supabaseAdmin } = require('../src/config/supabase');
    const storageApi = supabaseAdmin.storage.from();
    storageApi.createSignedUploadUrl.mockResolvedValueOnce({
      data: { signedUrl: 'https://signed.example.com/x', path: 'me/123.jpg' },
      error: null,
    });
    const res = await request(app).post('/v1/media/upload-session').set(auth).send({ mediaType: 'IMAGE', filename: 'a.jpg', mimeType: 'image/jpeg' });
    // Verified in the live rehearsal: Storage accepts a plain PUT against the
    // signed URL (it embeds its own scope:"upload" JWT), so a missing `token`
    // field must NOT fail the session - that would break uploads outright.
    expect(res.status).toBe(200);
    expect(res.body.uploadUrl).toBeDefined();
    expect(res.body.token).toBeUndefined();
  });
  it('rejects invalid mime type', async () => {
    const res = await request(app).post('/v1/media/upload-session').set(auth).send({ mediaType: 'IMAGE', filename: 'a.exe', mimeType: 'application/x-msdownload', fileSize: 1024 });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid file type/);
  });

  it('rejects oversized file', async () => {
    const res = await request(app).post('/v1/media/upload-session').set(auth).send({ mediaType: 'IMAGE', filename: 'a.jpg', mimeType: 'image/jpeg', fileSize: 20 * 1024 * 1024 });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/File too large/);
  });
  it('rejects non-image/video mime', async () => {
    const res = await request(app).post('/v1/media/upload-session').set(auth).send({ mediaType: 'IMAGE', filename: 'a.pdf', mimeType: 'application/pdf' });
    expect([400, 500]).toContain(res.status);
  });
});

describe('POST /v1/posts', () => {
  it('creates a post', async () => {
    (prisma.post.create as jest.Mock).mockResolvedValue(basePost);
    const res = await request(app).post('/v1/posts').set(auth).send({ mediaUrl: 'me/p1.jpg', mediaType: 'IMAGE', caption: 'hello' });
    expect(res.status).toBe(201);
    expect(res.body.data.caption).toBe('hello');
    // Upload-completion verification ran (object exists) and the response
    // carries a signed URL the client can render directly.
    expect(storageApi.info).toHaveBeenCalledWith('me/p1.jpg');
    expect(res.body.data.mediaUrl).toContain('https://storage.signed/');
  });
});

describe('GET /v1/posts/feed', () => {
  it('returns paginated posts', async () => {
    (prisma.post.findMany as jest.Mock).mockResolvedValue([basePost]);
    (prisma.post.count as jest.Mock).mockResolvedValue(1);
    (prisma.like.groupBy as jest.Mock).mockResolvedValue([]);
    (prisma.comment.groupBy as jest.Mock).mockResolvedValue([]);
    (prisma.like.findMany as jest.Mock).mockResolvedValue([]);
    const res = await request(app).get('/v1/posts/feed').set(auth).query({ page: '1', limit: '10' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
  });
  it('requires auth', async () => {
    const res = await request(app).get('/v1/posts/feed');
    expect(res.status).toBe(401);
  });
});

describe('POST /v1/posts/:id/comments', () => {
  it('creates a comment', async () => {
    (prisma.post.findFirst as jest.Mock).mockResolvedValue(basePost);
    (prisma.comment.create as jest.Mock).mockResolvedValue({ id: 'c1', postId: 'p1', userId: 'me', content: 'nice', isSoftDeleted: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), user: { id: 'me', name: 'Me', username: 'me', avatarUrl: null, isVerified: false } });
    const res = await request(app).post('/v1/posts/p1/comments').set(auth).send({ content: 'nice' });
    expect(res.status).toBe(201);
    expect(res.body.data.content).toBe('nice');
  });
});

describe('POST /v1/posts/:id/like', () => {
  it('toggles like on then off', async () => {
    (prisma.post.findFirst as jest.Mock).mockResolvedValue(basePost);
    (prisma.like.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.like.create as jest.Mock).mockResolvedValue({ id: 'l1', postId: 'p1', userId: 'me', createdAt: new Date().toISOString() });
    const on = await request(app).post('/v1/posts/p1/like').set(auth);
    expect(on.status).toBe(200);
    expect(on.body.data.liked).toBe(true);
    (prisma.like.findFirst as jest.Mock).mockResolvedValue({ id: 'l1' });
    const off = await request(app).post('/v1/posts/p1/like').set(auth);
    expect(off.status).toBe(200);
    expect(off.body.data.liked).toBe(false);
  });
});

describe('POST /v1/posts/:id/share', () => {
  it('shares a post to a friend', async () => {
    (prisma.post.findFirst as jest.Mock).mockResolvedValue(basePost);
    (prisma.share.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.share.create as jest.Mock).mockResolvedValue({ id: 's1', postId: 'p1', sharedById: 'me', sharedToId: 'friend1', sharedTo: { id: 'friend1', name: 'F', username: 'f', avatarUrl: null, isVerified: false }, createdAt: new Date().toISOString() });
        const res = await request(app).post('/v1/posts/p1/share').set(auth).send({ sharedToIds: ['friend1'] });
    expect(res.status).toBe(201);
    expect(Array.isArray(res.body.data)).toBe(true);
  });
});

describe('PATCH /v1/posts/:id (editPost)', () => {
  it('returns 403 when a non-owner edits', async () => {
    (prisma.post.findFirst as jest.Mock).mockResolvedValue({ ...basePost, userId: 'someone-else' });
    const res = await request(app).patch('/v1/posts/p1').set(auth).send({ caption: 'hacked' });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Not authorized' });
  });

  it('returns 404 when the post does not exist', async () => {
    (prisma.post.findFirst as jest.Mock).mockResolvedValue(null);
    const res = await request(app).patch('/v1/posts/p1').set(auth).send({ caption: 'hi' });
    expect(res.status).toBe(404);
  });

  it('rejects an empty caption (400)', async () => {
    (prisma.post.findFirst as jest.Mock).mockResolvedValue({ ...basePost, userId: 'me' });
    const res = await request(app).patch('/v1/posts/p1').set(auth).send({ caption: '' });
    expect(res.status).toBe(400);
  });

  it('updates caption and stamps isEdited/editedAt for the owner', async () => {
    (prisma.post.findFirst as jest.Mock).mockResolvedValue({ ...basePost, userId: 'me' });
    const edited = { ...basePost, userId: 'me', caption: 'new caption', isEdited: true, editedAt: new Date().toISOString() };
    (prisma.post.update as jest.Mock).mockResolvedValue(edited);
    const res = await request(app).patch('/v1/posts/p1').set(auth).send({ caption: 'new caption' });
    expect(res.status).toBe(200);
    expect(res.body.data.caption).toBe('new caption');
    expect(res.body.data.isEdited).toBe(true);
    expect(res.body.data.editedAt).toBeTruthy();
    expect(prisma.post.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ isEdited: true, editedAt: expect.any(Date), caption: 'new caption' }) }),
    );
  });
});

describe('POST /v1/posts/:id/report (reportPost)', () => {
  it('reports a post and flags isReported (201)', async () => {
    (prisma.post.findFirst as jest.Mock).mockResolvedValue(basePost);
    (prisma.postReport.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.postReport.create as jest.Mock).mockResolvedValue({ id: 'rep1', postId: 'p1', userId: 'me', reason: 'SPAM', details: null });
    const res = await request(app).post('/v1/posts/p1/report').set(auth).send({ reason: 'SPAM' });
    expect(res.status).toBe(201);
    expect(res.body.data.reported).toBe(true);
  });

  it('is idempotent when already reported (200)', async () => {
    (prisma.post.findFirst as jest.Mock).mockResolvedValue(basePost);
    (prisma.postReport.findFirst as jest.Mock).mockResolvedValue({ id: 'rep1', postId: 'p1', userId: 'me', reason: 'SPAM' });
    const res = await request(app).post('/v1/posts/p1/report').set(auth).send({ reason: 'SPAM' });
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe('rep1');
  });

  it('404s a missing post', async () => {
    (prisma.post.findFirst as jest.Mock).mockResolvedValue(null);
    const res = await request(app).post('/v1/posts/p1/report').set(auth).send({ reason: 'SPAM' });
    expect(res.status).toBe(404);
  });
});

describe('POST /v1/posts/:id/save (savePost)', () => {
  it('saves a post when not saved yet (toggled on)', async () => {
    (prisma.post.findFirst as jest.Mock).mockResolvedValue(basePost);
    (prisma.savedPost.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.savedPost.create as jest.Mock).mockResolvedValue({ id: 's1', postId: 'p1', userId: 'me' });
    (prisma.savedPost.count as jest.Mock).mockResolvedValue(3);
    const res = await request(app).post('/v1/posts/p1/save').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.data.saved).toBe(true);
    expect(res.body.data.savesCount).toBe(3);
  });

  it('removes a save when already saved (toggled off)', async () => {
    (prisma.post.findFirst as jest.Mock).mockResolvedValue(basePost);
    (prisma.savedPost.findFirst as jest.Mock).mockResolvedValue({ id: 's1', postId: 'p1', userId: 'me' });
    (prisma.savedPost.delete as jest.Mock).mockResolvedValue({ id: 's1' });
    (prisma.savedPost.count as jest.Mock).mockResolvedValue(2);
    const res = await request(app).post('/v1/posts/p1/save').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.data.saved).toBe(false);
    expect(res.body.data.savesCount).toBe(2);
  });

  it('404s a missing post', async () => {
    (prisma.post.findFirst as jest.Mock).mockResolvedValue(null);
    const res = await request(app).post('/v1/posts/p1/save').set(auth);
    expect(res.status).toBe(404);
  });
});

describe('GET /v1/posts/:id/saves (listSaves)', () => {
  it('returns paginated saver users', async () => {
    (prisma.post.findFirst as jest.Mock).mockResolvedValue(basePost);
    (prisma.savedPost.findMany as jest.Mock).mockResolvedValue([
      { id: 's1', postId: 'p1', userId: 'me', createdAt: new Date().toISOString(), user: { id: 'me', name: 'Me', username: 'me', avatarUrl: null, isVerified: false } },
    ]);
    (prisma.savedPost.count as jest.Mock).mockResolvedValue(1);
    const res = await request(app).get('/v1/posts/p1/saves').set(auth);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data[0].id).toBe('me');
  });
});

describe('GET /v1/posts/saved (listSavedPosts)', () => {
  it('returns the viewer saved posts', async () => {
    (prisma.savedPost.findMany as jest.Mock).mockResolvedValue([
      { id: 'sb1', postId: 'p1', userId: 'me', createdAt: new Date().toISOString(), post: basePost },
    ]);
    (prisma.savedPost.count as jest.Mock).mockResolvedValue(1);
    const res = await request(app).get('/v1/posts/saved').set(auth);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data[0].id).toBe('p1');
    expect(res.body.pagination.total).toBe(1);
  });
});

describe('upload session: object key derivation', () => {
  it('derives the extension from the validated mimeType, not the filename', async () => {
    const res = await request(app)
      .post('/v1/media/upload-session')
      .set(auth)
      .send({ mediaType: 'IMAGE', filename: 'media', mimeType: 'image/jpeg' });
    expect(res.status).toBe(200);
    // The mobile client literally sends filename "media" (no extension).
    expect(res.body.fileKey).toMatch(/^me\/[A-Za-z0-9-]+\.jpg$/);
    expect(storageApi.createSignedUploadUrl).toHaveBeenCalledWith(res.body.fileKey, { upsert: false });
    expect(res.body.bucket).toBe('drexdel-media');
  });

  it('ignores a spoofed .html extension while declaring an image mime', async () => {
    const res = await request(app)
      .post('/v1/media/upload-session')
      .set(auth)
      .send({ mediaType: 'IMAGE', filename: 'payload.html', mimeType: 'image/png' });
    expect(res.status).toBe(200);
    expect(res.body.fileKey).toMatch(/\.png$/);
    expect(res.body.fileKey).not.toMatch(/\.html/);
  });

  it('maps video mimes to their canonical extensions', async () => {
    const res = await request(app)
      .post('/v1/media/upload-session')
      .set(auth)
      .send({ mediaType: 'VIDEO', filename: 'clip', mimeType: 'video/quicktime' });
    expect(res.status).toBe(200);
    expect(res.body.fileKey).toMatch(/^me\/[A-Za-z0-9-]+\.mov$/);
  });
});

describe('POST /v1/posts upload-completion verification', () => {
  const send = (payload: Record<string, unknown>) =>
    request(app).post('/v1/posts').set(auth).send(payload);

  it('rejects an external URL — only completed uploads may be posted', async () => {
    const res = await send({ mediaUrl: 'https://evil.example.com/x.jpg', mediaType: 'IMAGE', caption: 'hi' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/storage key/);
    expect(prisma.post.create).not.toHaveBeenCalled();
  });

  it('rejects a storage key owned by another user', async () => {
    const res = await send({ mediaUrl: 'someone-else/p1.jpg', mediaType: 'IMAGE', caption: 'hi' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/storage key/);
    expect(prisma.post.create).not.toHaveBeenCalled();
  });

  it('rejects path traversal inside the key', async () => {
    const res = await send({ mediaUrl: 'me/../secret.jpg', mediaType: 'IMAGE', caption: 'hi' });
    expect(res.status).toBe(400);
    expect(prisma.post.create).not.toHaveBeenCalled();
  });

  it('rejects a key whose extension contradicts the mediaType', async () => {
    const res = await send({ mediaUrl: 'me/p1.jpg', mediaType: 'VIDEO', caption: 'hi' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/does not match mediaType/);
    expect(prisma.post.create).not.toHaveBeenCalled();
  });

  it('rejects when the object was never actually uploaded', async () => {
    storageApi.info.mockResolvedValue({ data: null, error: { message: 'Object not found' } });
    const res = await send({ mediaUrl: 'me/p1.jpg', mediaType: 'IMAGE', caption: 'hi' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not found in storage/);
    expect(prisma.post.create).not.toHaveBeenCalled();
  });

  it('rejects when the stored object exceeds the size ceiling (fileSize was optional)', async () => {
    storageApi.info.mockResolvedValue({ data: { id: 'me/p1.jpg', size: 16 * 1024 * 1024, mimetype: 'image/jpeg' }, error: null });
    const res = await send({ mediaUrl: 'me/p1.jpg', mediaType: 'IMAGE', caption: 'hi' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/File too large/);
    expect(prisma.post.create).not.toHaveBeenCalled();
  });
});

describe('media resolution on read surfaces', () => {
  const stubFeed = () => {
    (prisma.post.findMany as jest.Mock).mockResolvedValue([basePost]);
    (prisma.post.count as jest.Mock).mockResolvedValue(1);
    (prisma.like.groupBy as jest.Mock).mockResolvedValue([]);
    (prisma.comment.groupBy as jest.Mock).mockResolvedValue([]);
    (prisma.like.findMany as jest.Mock).mockResolvedValue([]);
  };

  it('signs storage keys in the feed so <Image uri> can render them', async () => {
    stubFeed();
    const res = await request(app).get('/v1/posts/feed').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.data[0].mediaUrl).toContain('https://storage.signed/');
    expect(storageApi.createSignedUrls).toHaveBeenCalledWith(['me/p1.jpg'], expect.any(Number));
  });

  it('passes legacy absolute URLs through untouched (never re-signed)', async () => {
    stubFeed();
    (prisma.post.findMany as jest.Mock).mockResolvedValue([
      { ...basePost, id: 'legacy1', mediaUrl: 'https://cdn.example.com/old.jpg' },
    ]);
    const res = await request(app).get('/v1/posts/feed').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.data[0].mediaUrl).toBe('https://cdn.example.com/old.jpg');
    expect(storageApi.createSignedUrls).not.toHaveBeenCalled();
  });

  it('degrades to the raw key instead of failing the feed when signing errors', async () => {
    storageApi.createSignedUrls.mockRejectedValueOnce(new Error('signing backend down'));
    stubFeed();
    const res = await request(app).get('/v1/posts/feed').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.data[0].mediaUrl).toBe('me/p1.jpg');
  });

  it('resolves media on GET /v1/posts/:id', async () => {
    (prisma.post.findFirst as jest.Mock).mockResolvedValue(basePost);
    (prisma.like.count as jest.Mock).mockResolvedValue(0);
    (prisma.comment.count as jest.Mock).mockResolvedValue(0);
    (prisma.like.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.savedPost.count as jest.Mock).mockResolvedValue(4);
    (prisma.savedPost.findFirst as jest.Mock).mockResolvedValue({ id: 'save-1' });
    const res = await request(app).get('/v1/posts/p1').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.data.mediaUrl).toContain('https://storage.signed/');
    expect(res.body.data.savesCount).toBe(4);
    expect(res.body.data.isSaved).toBe(true);
  });
});

describe('PATCH /v1/posts/:id media re-verification', () => {
  it('rejects replacing the media with an external URL', async () => {
    (prisma.post.findFirst as jest.Mock).mockResolvedValue(basePost);
    const res = await request(app).patch('/v1/posts/p1').set(auth).send({ mediaUrl: 'https://evil.example.com/x.jpg' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/storage key/);
    expect(prisma.post.update).not.toHaveBeenCalled();
  });

  it('rejects pointing the post at another user\'s object', async () => {
    (prisma.post.findFirst as jest.Mock).mockResolvedValue(basePost);
    const res = await request(app).patch('/v1/posts/p1').set(auth).send({ mediaUrl: 'someone-else/p1.jpg' });
    expect(res.status).toBe(400);
    expect(prisma.post.update).not.toHaveBeenCalled();
  });
});

describe('GET /health media storage visibility', () => {
  it('reports the storage configuration status', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    // 'ok' when SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY are present (this suite
    // forces them), 'not_configured' otherwise — never absent, so monitoring
    // can alert on uploads 503ing.
    expect(res.body.storage).toBe('ok');
  });
describe('CORS preflight (browser parity)', () => {
  // Regression guard, found by driving the real Expo web build: the client sends
  // `X-Drexdel-Client-Time` on EVERY call, which forces a browser preflight. The
  // header was missing from Access-Control-Allow-Headers, so every browser call
  // was blocked before reaching a handler and surfaced as a misleading
  // "Network error: API unreachable" — while native calls worked fine, because
  // native apps are not subject to CORS. Nothing else would have caught this.
  it('allows the client custom header in the preflight response', async () => {
    const res = await request(app)
      .options('/v1/posts/feed')
      .set('Origin', 'http://localhost:3000')
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'content-type, x-drexdel-client-time');

    expect(res.status).toBe(204);
    const allowed = String(res.headers['access-control-allow-headers'] || '');
    expect(allowed).toMatch(/x-drexdel-client-time/i);
    expect(allowed).toMatch(/authorization/i);
    expect(allowed).toMatch(/content-type/i);
  });

  it('still refuses an untrusted origin in production (403, not a silent pass)', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const res = await request(app)
        .options('/v1/posts/feed')
        .set('Origin', 'https://evil.example.com')
        .set('Access-Control-Request-Method', 'GET');
      expect(res.status).toBe(403);
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});
});

describe('GET /v1/admin/posts/reports (report moderation queue)', () => {
  const adminAuth = {
    Authorization: 'Bearer ' + jwt.sign({ sub: 'admin1', role: 'ADMIN' }, JWT_SECRET, { expiresIn: '1h' }),
  };
  const report = {
    id: 'rep1', postId: 'p1', userId: 'reporter1', reason: 'HARMFUL', details: 'offensive',
    createdAt: new Date().toISOString(), post: basePost,
  };

  it('is forbidden for a non-admin', async () => {
    const res = await request(app).get('/v1/admin/posts/reports').set(auth);
    expect(res.status).toBe(403);
    expect(prisma.postReport.findMany).not.toHaveBeenCalled();
  });

  it('requires auth', async () => {
    const res = await request(app).get('/v1/admin/posts/reports');
    expect(res.status).toBe(401);
  });

  it('returns reported posts with their media signed so they are reviewable', async () => {
    (prisma.postReport.findMany as jest.Mock).mockResolvedValue([report]);
    (prisma.postReport.count as jest.Mock).mockResolvedValue(1);
    const res = await request(app).get('/v1/admin/posts/reports').set(adminAuth);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].reason).toBe('HARMFUL');
    expect(res.body.data[0].post.caption).toBe('hello');
    // A moderator must be able to SEE the reported media, so the embedded post
    // gets the same signed-URL treatment as every other read surface.
    expect(res.body.data[0].post.mediaUrl).toContain('https://storage.signed/');
    expect(res.body.pagination.total).toBe(1);
  });

  it('filters to a single post when postId is supplied', async () => {
    (prisma.postReport.findMany as jest.Mock).mockResolvedValue([report]);
    (prisma.postReport.count as jest.Mock).mockResolvedValue(1);
    const res = await request(app).get('/v1/admin/posts/reports?postId=p1').set(adminAuth);
    expect(res.status).toBe(200);
    expect(prisma.postReport.findMany).toHaveBeenCalledWith(
      // C3: the queue now defaults to OPEN reports only (resolvedAt: null).
      expect.objectContaining({ where: { postId: 'p1', resolvedAt: null } }),
    );
  });
});