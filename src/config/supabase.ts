import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { logger } from './logger';

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const SUPABASE_BUCKET = process.env.SUPABASE_BUCKET || 'drexdel-media';

/**
 * Media allowlists — the SINGLE source of truth for both upload-session
 * endpoints (posts + chat) and post-creation verification. The bucket SQL in
 * `supabase/bucket-setup.sql` mirrors these lists as defense in depth.
 */
export const IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic'];
export const VIDEO_MIME_TYPES = ['video/mp4', 'video/quicktime', 'video/webm', 'video/3gpp'];
export const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15MB
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024; // 100MB

/**
 * Canonical storage extension per accepted mime type. The extension stored in
 * the object key is ALWAYS derived from the validated mimeType — never from the
 * client-supplied filename — so a caller cannot upload `payload.html` (or any
 * other executable/script extension) while declaring `image/jpeg`.
 */
const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'video/3gpp': '3gp',
};

export const extForMime = (mimeType: string): string | null => MIME_TO_EXT[mimeType] || null;

const IMAGE_EXTS = ['jpg', 'png', 'webp', 'heic'];
const VIDEO_EXTS = ['mp4', 'mov', 'webm', '3gp'];

/**
 * Lazy, nullable Supabase admin client.
 *
 * The client is only initialised when BOTH `SUPABASE_URL` and
 * `SUPABASE_SERVICE_ROLE_KEY` are present. When they are absent the module
 * exports `null` instead of throwing — this prevents a hard crash during
 * server startup (which previously killed the entire process before any
 * auth endpoint could serve a request). Callers must guard against `null`.
 */
export const supabaseAdmin: SupabaseClient | null = (() => {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    logger.warn('[supabase] Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY — media upload endpoints will return 503 until env is set.');
    return null;
  }
  return createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });
})();

export const getSupabaseBucket = (): string => SUPABASE_BUCKET;

const sanitizeSegment = (segment: string): string => segment.replace(/[^A-Za-z0-9_-]/g, '');

/**
 * Builds the deterministic object key `<owner>/<postId>.<ext>`.
 *
 * `owner` may be a single segment (`<userId>`) or a prefix path
 * (`chat/<userId>`). Every component is sanitized and the extension is derived
 * from the validated mimeType — the original filename never reaches the key,
 * so path traversal (`.`, `..`, separators) and extension spoofing are
 * impossible by construction.
 */
export const buildStoragePath = (owner: string, postId: string, mimeType: string): string => {
  const ext = extForMime(mimeType);
  if (!ext) throw new Error('Unsupported media mimeType: ' + mimeType);
  const ownerSegments = owner.split('/').map(sanitizeSegment);
  const safePostId = sanitizeSegment(postId);
  if (ownerSegments.some((s) => !s) || !safePostId) {
    throw new Error('Invalid storage path components');
  }
  return ownerSegments.join('/') + '/' + safePostId + '.' + ext;
};

export const isImageMime = (mime: string): boolean => mime.startsWith('image/');
export const isVideoMime = (mime: string): boolean => mime.startsWith('video/');

/**
 * True when `value` has the shape of an object key in our bucket
 * (`<owner>/<name>.<ext>`, optionally one prefix level deeper like
 * `chat/<user>/file.jpg`) and contains no scheme, `..`, or backslash.
 * Used to distinguish storage keys from legacy absolute URLs.
 */
const KEY_SEGMENT_RE = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9]+)?$/;
export const looksLikeStorageKey = (value: unknown): value is string => {
  if (typeof value !== 'string' || !value || value.includes(':') || value.includes('..') || value.includes('\\')) {
    return false;
  }
  const parts = value.split('/');
  return (parts.length === 2 || parts.length === 3) && parts.every((p) => KEY_SEGMENT_RE.test(p));
};

/**
 * Ownership + shape check for a post's `mediaUrl`: it must be a storage key
 * rooted at the uploader's own id folder with no nested directories and no
 * scheme — i.e. `<userId>/<fileId>.<ext>` produced by
 * `buildStoragePath(userId, ...)`.
 */
export const isOwnedStorageKey = (ownerId: string, value: unknown): value is string => {
  if (!looksLikeStorageKey(value)) return false;
  const prefix = ownerId + '/';
  if (!value.startsWith(prefix)) return false;
  const rest = value.slice(prefix.length);
  return rest.length > 0 && !rest.includes('/');
};

/** Extension must be consistent with the declared media type (a VIDEO post
 * cannot point at a .jpg object and vice versa). */
export const keyMatchesMediaType = (value: string, mediaType: 'IMAGE' | 'VIDEO'): boolean => {
  const ext = value.split('.').pop()?.toLowerCase() || '';
  return mediaType === 'IMAGE' ? IMAGE_EXTS.includes(ext) : VIDEO_EXTS.includes(ext);
};

export interface MediaVerification {
  ok: boolean;
  httpStatus: number;
  message?: string;
}

/**
 * Verifies a post's `mediaUrl` end-to-end BEFORE the row is written:
 *
 *  1. shape + ownership (pure string checks, always enforced);
 *  2. extension/mediaType consistency;
 *  3. the object actually EXISTS in the bucket (upload completion) and is
 *     within the size ceiling — this closes the gap where `fileSize` is
 *     optional on the upload session and `mediaUrl` previously accepted any
 *     string (including external URLs).
 *
 * Returns 503 when storage is unconfigured so a post can never reference
 * media that could not have been uploaded in the first place (the
 * upload-session endpoint 503s for the same reason).
 */
export const verifyOwnedUpload = async (
  ownerId: string,
  mediaUrl: string,
  mediaType: 'IMAGE' | 'VIDEO',
): Promise<MediaVerification> => {
  if (!isOwnedStorageKey(ownerId, mediaUrl)) {
    return {
      ok: false,
      httpStatus: 400,
      message: 'mediaUrl must be a storage key in your own folder (<userId>/<fileId>.<ext>)',
    };
  }
  if (!keyMatchesMediaType(mediaUrl, mediaType)) {
    return { ok: false, httpStatus: 400, message: 'mediaUrl extension does not match mediaType ' + mediaType };
  }
  if (!supabaseAdmin) {
    return {
      ok: false,
      httpStatus: 503,
      message: 'Media storage is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.',
    };
  }
  const maxBytes = mediaType === 'IMAGE' ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;
  try {
    const { data, error } = await supabaseAdmin.storage.from(getSupabaseBucket()).info(mediaUrl);
    if (error || !data) {
      logger.warn({ mediaUrl, err: error }, 'Post references a storage object that does not exist');
      return { ok: false, httpStatus: 400, message: 'Media upload incomplete: file not found in storage' };
    }
    const size = typeof data.size === 'number' ? data.size : 0;
    if (size > maxBytes) {
      return {
        ok: false,
        httpStatus: 400,
        message: 'File too large. Max size: ' + Math.round(maxBytes / 1024 / 1024) + 'MB',
      };
    }
    return { ok: true, httpStatus: 200 };
  } catch (err) {
    logger.error({ err, mediaUrl }, 'Supabase object verification failed');
    return { ok: false, httpStatus: 502, message: 'Failed to verify media upload' };
  }
};

/**
 * How long read-time media URLs stay valid. Long enough for a browsing
 * session, short enough that leaked URLs expire; every refetch re-signs.
 */
export const MEDIA_SIGNED_URL_TTL_SECONDS = 3600;

/**
 * Batch-signs storage keys into temporary HTTPS URLs. NEVER throws: on any
 * failure it returns an empty map so feeds degrade to raw keys (broken image)
 * instead of a 500.
 */
export const signStorageKeys = async (keys: string[]): Promise<Map<string, string>> => {
  const signed = new Map<string, string>();
  const unique = Array.from(new Set(keys));
  if (!unique.length || !supabaseAdmin) return signed;
  try {
    const { data, error } = await supabaseAdmin.storage
      .from(getSupabaseBucket())
      .createSignedUrls(unique, MEDIA_SIGNED_URL_TTL_SECONDS);
    if (error || !data) {
      logger.warn({ err: error }, 'Signed URL batch failed; serving raw storage keys');
      return signed;
    }
    for (const row of data) {
      if (row.path && row.signedUrl) signed.set(row.path, row.signedUrl);
    }
  } catch (err) {
    logger.warn({ err }, 'Signed URL batch failed; serving raw storage keys');
  }
  return signed;
};

/**
 * Resolves `mediaUrl`/`thumbnailUrl` storage keys on post objects into
 * temporary signed URLs so clients (which render `mediaUrl` directly as an
 * `<Image uri>`) actually display the media. Legacy rows that already store
 * absolute URLs pass through untouched. Read surfaces (feed, get post, saved
 * posts) and post create/edit responses call this before responding.
 */
export const resolvePostMedia = async <
  T extends { mediaUrl?: string | null; thumbnailUrl?: string | null },
>(
  posts: T[],
): Promise<T[]> => {
  if (!posts.length) return posts;
  const keys: string[] = [];
  for (const post of posts) {
    if (looksLikeStorageKey(post.mediaUrl)) keys.push(post.mediaUrl);
    if (looksLikeStorageKey(post.thumbnailUrl)) keys.push(post.thumbnailUrl);
  }
  if (!keys.length) return posts;
  const signed = await signStorageKeys(keys);
  if (!signed.size) return posts;
  return posts.map((post) => ({
    ...post,
    mediaUrl: (post.mediaUrl && signed.get(post.mediaUrl)) || post.mediaUrl,
    thumbnailUrl: (post.thumbnailUrl && signed.get(post.thumbnailUrl)) || post.thumbnailUrl,
  }));
};
