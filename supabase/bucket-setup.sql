-- PROJECT DREXDEL — Supabase Storage bucket setup (media)
--
-- Run ONCE against a Supabase project, using the SQL editor or `psql` as the
-- `postgres` role:
--     psql "$SUPABASE_DB_URL" -f supabase/bucket-setup.sql
--
-- The application talks to Storage exclusively through the service-role client
-- (src/config/supabase.ts). These policies are DEFENSE IN DEPTH: they are what
-- actually stops a client-supplied token from writing an executable file or
-- overwriting somebody else's object, even if the API layer has a bug.
--
-- Every list below MUST stay in sync with the application allowlists in
-- src/config/supabase.ts:
--     IMAGE_MIME_TYPES = image/jpeg, image/png, image/webp, image/heic
--     VIDEO_MIME_TYPES = video/mp4, video/quicktime, video/webm, video/3gpp
--     MAX_IMAGE_BYTES  = 15MB
--     MAX_VIDEO_BYTES  = 100MB
-- A bucket-side limit that is looser than the app is a silent bypass; a bucket
-- limit that is TIGHTER rejects legitimate uploads. Verify both directions.

-- ---------------------------------------------------------------------------
-- 1. Bucket
-- ---------------------------------------------------------------------------
-- public = false: every read goes through a short-lived signed URL
-- (MEDIA_SIGNED_URL_TTL_SECONDS). A public bucket would silently defeat the
-- signed-read design, so this must stay false.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'drexdel-media',
  'drexdel-media',
  false,
  104857600, -- 100MB: the largest ceiling the API enforces (MAX_VIDEO_BYTES)
  array[
    'image/jpeg', 'image/png', 'image/webp', 'image/heic',
    'video/mp4', 'video/quicktime', 'video/webm', 'video/3gpp'
  ]
)
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- ---------------------------------------------------------------------------
-- 2. Policies
-- ---------------------------------------------------------------------------
-- Uploads reach Storage directly from the client through a signed upload URL
-- minted by POST /v1/media/upload-session, so `storage.objects` needs an
-- INSERT policy. The API layer is what enforces ownership/traversal/extension.
--
-- HONEST SCOPE (from the 2026-09-30 live rehearsal against this project):
-- the signed UPLOAD url embeds its own JWT (`?token=…`, claims `{url, upsert,
-- scope:"upload"}` — note: NO `role` and NO `sub`), and Storage accepted a
-- plain PUT of a real PNG with **no** Authorization header. That upload landed
-- in the bucket even though `auth.uid()` is NULL for such a token, which
-- proves this policy was NOT what allowed it — the signed-upload path is not
-- gated by `auth.uid()`. The REAL containment is that the signed URL is bound
-- to one exact object path: a client (or a leaked token) cannot write anywhere
-- else, and cannot choose its own key.
--
-- So the prefix rule below is defense-in-depth for any future flow that DOES
-- present a user-scoped token (e.g. if uploads are later switched to TUS with
-- an authenticated JWT). Keep it — it costs nothing — but do not mistake it for
-- the control that is actually protecting you today.
--
-- Object keys are built as:
--     <userId>/<postId>.<ext>                 (posts)
--     chat/<userId>/<postId>.<ext>            (chat attachments)
-- so the first folder must equal auth.uid() for both shapes.

drop policy if exists "drexdel media: upload into own prefix" on storage.objects;
create policy "drexdel media: upload into own prefix"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'drexdel-media'
    and (
      (storage.foldername(name))[1] = auth.uid()::text
      or (
        (storage.foldername(name))[1] = 'chat'
        and (storage.foldername(name))[2] = auth.uid()::text
      )
    )
  );

-- UPDATE/DELETE are NOT granted to end users. Media is immutable after upload
-- and removed only via the service-role client (or object lifecycle), so there
-- is no legitimate reason for a client to overwrite or delete an object.
-- Removing a SELECT policy is deliberate: reads are served by signed URLs from
-- the service-role client, never by direct anon/authenticated listing.
