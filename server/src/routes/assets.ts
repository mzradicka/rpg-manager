/**
 * Image asset upload + delivery (spec Section 4 table, Section 7.4).
 *
 * Uploads are keyed by the validated MIME type only; the client-supplied
 * filename never influences the on-disk path: `<campaignId>/<uuid>.<ext>`.
 */

import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, open, unlink } from 'node:fs/promises';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { MultipartFile } from '@fastify/multipart';
import type { AssetDTO } from '@rpg-manager/shared';
import { generateId } from '../auth/crypto.js';
import {
  campaignIdFromRequest,
  requireCampaignMember,
  resolveDisplayOrMemberViewer,
} from '../auth/middleware.js';
import {
  assetDiskPath,
  campaignUploadDir,
  maxUploadBytes,
  type ServerConfig,
} from '../config.js';
import { number, optionalText, text, type Database } from '../db/sqlite.js';

export interface AssetRouteOptions {
  db: Database;
  config: ServerConfig;
}

/** Whitelisted upload types (spec 7.4) mapped to their stored extension. */
export const ALLOWED_IMAGE_TYPES: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

function fail(
  reply: FastifyReply,
  status: number,
  error: string,
  message: string,
) {
  return reply.code(status).send({ error, message });
}

function normalizeMime(raw: string | undefined): string {
  return (raw ?? '').split(';')[0].trim().toLowerCase();
}

function matchesPrefix(header: Uint8Array, prefix: Uint8Array): boolean {
  if (header.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (header[i] !== prefix[i]) return false;
  }
  return true;
}

const ASCII = (literal: string): Uint8Array =>
  Uint8Array.from(Buffer.from(literal, 'latin1'));

const PNG_MAGIC = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]); // \x89PNG
const JPEG_MAGIC = Uint8Array.from([0xff, 0xd8, 0xff]); // SOI + marker start
const GIF87A_MAGIC = ASCII('GIF87a');
const GIF89A_MAGIC = ASCII('GIF89a');
const RIFF_MAGIC = ASCII('RIFF');
const WEBP_MAGIC = ASCII('WEBP');

/**
 * Magic-byte verification (spec 7.4 / #16): the declared MIME type is only a
 * claim; the first bytes of the stored file must actually match the format.
 *
 *  - PNG:  `89 50 4E 47`
 *  - JPEG: `FF D8 FF`
 *  - GIF:  `GIF87a` / `GIF89a`
 *  - WEBP: `RIFF????WEBP` (bytes 0-3 and 8-11)
 */
export function hasValidImageSignature(
  mime: string,
  header: Uint8Array,
): boolean {
  switch (mime) {
    case 'image/png':
      return matchesPrefix(header, PNG_MAGIC);
    case 'image/jpeg':
      return matchesPrefix(header, JPEG_MAGIC);
    case 'image/gif':
      return (
        matchesPrefix(header, GIF87A_MAGIC) || matchesPrefix(header, GIF89A_MAGIC)
      );
    case 'image/webp':
      return (
        matchesPrefix(header, RIFF_MAGIC) &&
        header.length >= 12 &&
        matchesPrefix(header.subarray(8), WEBP_MAGIC)
      );
    default:
      return false;
  }
}

/** Reads up to `bytes` from the start of `path`; always closes the handle. */
async function readFileHeader(path: string, bytes: number): Promise<Uint8Array> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Audit-only display name; never used to build a filesystem path. */
function sanitizeOriginalName(raw: string | undefined): string {
  const base = (raw ?? 'upload').split(/[\\/]/).pop() ?? 'upload';
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned.slice(0, 180) || 'upload';
}

function toAssetDto(row: {
  id: string;
  campaign_id: string;
  uploader_user_id: string | null;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  storage_rel_path: string;
  created_at: string;
}): AssetDTO {
  return {
    id: row.id,
    campaignId: row.campaign_id,
    uploaderUserId: row.uploader_user_id,
    originalName: row.original_name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    storageRelPath: row.storage_rel_path,
    createdAt: row.created_at,
  };
}

/** `@fastify/multipart` errors that mean "the body is bigger than we allow". */
const TOO_LARGE_CODES: ReadonlySet<string> = new Set([
  'FST_REQ_FILE_TOO_LARGE',
  'FST_PARTS_LIMIT',
  'FST_FILES_LIMIT',
  'FST_FIELDS_LIMIT',
]);

/**
 * Duck-types a thrown parse error: `throwFileSizeLimit` surfaces a
 * `RequestFileTooLargeError`, but a busboy limit abort shows up as a plain
 * 413, so accept either signal.
 */
function isTooLarge(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, name, statusCode } = error as {
    code?: unknown;
    name?: unknown;
    statusCode?: unknown;
  };
  if (typeof code === 'string' && TOO_LARGE_CODES.has(code)) return true;
  return statusCode === 413 || name === 'RequestFileTooLargeError';
}

/** Uniform 413 payload for uploads that exceed `MAX_UPLOAD_MB`. */
function tooLargeReply(reply: FastifyReply, config: ServerConfig) {
  return fail(
    reply,
    413,
    'file_too_large',
    `Images must be ${config.maxUploadMb}MB or smaller`,
  );
}

/** Drains a rejected upload so the request body is fully consumed. */
async function drain(stream: MultipartFile['file'], limit: number): Promise<void> {
  let read = 0;
  for await (const chunk of stream as AsyncIterable<Uint8Array>) {
    read += chunk.byteLength;
    if (read > limit) {
      stream.destroy();
      return;
    }
  }
}

/**
 * Pipes `source` to `targetPath`, refusing files larger than `limit` bytes.
 * Returns the number of bytes written, or `null` when the limit was hit.
 */
async function writeCapped(
  source: MultipartFile['file'],
  targetPath: string,
  limit: number,
): Promise<number | null> {
  const out = createWriteStream(targetPath);
  let written = 0;
  let overflow = false;

  const settled = new Promise<{ error?: unknown }>((resolve) => {
    out.on('error', (error) => resolve({ error }));
    out.on('close', () => resolve({}));
    source.on('error', (error) => {
      if (!overflow) resolve({ error });
    });
  });

  source.on('data', (chunk: Uint8Array) => {
    written += chunk.byteLength;
    if (written > limit && !overflow) {
      overflow = true;
      source.destroy();
      out.end();
    }
  });

  source.pipe(out);
  const { error } = await settled;

  if (overflow) return null;
  if (error) throw error;
  return written;
}

export const assetRoutes: FastifyPluginAsync<AssetRouteOptions> = async (
  app,
  { db, config },
) => {
  const secret = config.sessionSecret;
  const limit = maxUploadBytes(config);

  app.post(
    '/api/campaigns/:id/assets',
    { preHandler: requireCampaignMember(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdFromRequest(req);
      if (!campaignId) {
        return fail(reply, 404, 'campaign_not_found', 'Campaign not found');
      }

      if (!req.isMultipart || !req.isMultipart()) {
        return fail(reply, 400, 'expected_multipart', 'Expected a multipart upload');
      }

      let part: MultipartFile | undefined;
      try {
        // `throwFileSizeLimit: false` keeps oversized files observable (the
        // stream is truncated) so we can answer 413 with our own payload.
        part = await req.file({
          limits: { fileSize: limit },
          throwFileSizeLimit: false,
        });
      } catch (error) {
        if (isTooLarge(error)) {
          return tooLargeReply(reply, config);
        }
        req.log?.error({ err: error }, 'multipart parse failed');
        return fail(reply, 400, 'malformed_upload', 'The upload could not be parsed');
      }

      if (!part) {
        return fail(reply, 400, 'no_file', 'No file part was provided');
      }

      const mime = normalizeMime(part.mimetype);
      const extension = ALLOWED_IMAGE_TYPES[mime];
      if (!extension) {
        await drain(part.file, limit);
        return fail(
          reply,
          415,
          'unsupported_media_type',
          `Unsupported image type ${JSON.stringify(mime || 'unknown')}. Allowed: ${Object.keys(ALLOWED_IMAGE_TYPES).join(', ')}`,
        );
      }

      const uploaderId = req.authUser?.id ?? null;
      const assetId = generateId();
      const storageRelPath = `${campaignId}/${assetId}.${extension}`;
      const dir = campaignUploadDir(config, campaignId);
      await mkdir(dir, { recursive: true });
      const targetPath = assetDiskPath(config, storageRelPath);

      let written: number | null;
      try {
        written = await writeCapped(part.file, targetPath, limit);
      } catch (error) {
        req.log?.error({ err: error }, 'asset upload failed');
        return fail(reply, 500, 'upload_failed', 'Upload could not be stored');
      }

      if (written === null || part.file.truncated) {
        await unlink(targetPath).catch(() => undefined);
        return tooLargeReply(reply, config);
      }

      if (written === 0) {
        await unlink(targetPath).catch(() => undefined);
        return fail(reply, 400, 'empty_file', 'Uploaded file is empty');
      }

      // Magic-byte verification (#16): reject files whose bytes do not match
      // the claimed MIME type before a DB row exists, and remove the file.
      let header: Uint8Array;
      try {
        header = await readFileHeader(targetPath, 16);
      } catch (error) {
        req.log?.error({ err: error }, 'asset signature read failed');
        await unlink(targetPath).catch(() => undefined);
        return fail(reply, 500, 'upload_failed', 'Upload could not be stored');
      }

      if (!hasValidImageSignature(mime, header)) {
        await unlink(targetPath).catch(() => undefined);
        return fail(
          reply,
          400,
          'invalid_image',
          'Uploaded file does not match a supported image signature',
        );
      }

      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO assets
           (id, campaign_id, uploader_user_id, original_name, mime_type,
            size_bytes, storage_rel_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        assetId,
        campaignId,
        uploaderId,
        sanitizeOriginalName(part.filename),
        mime,
        written,
        storageRelPath,
        now,
      );

      const row = db.get('SELECT * FROM assets WHERE id = ?', assetId);
      if (!row) {
        return fail(reply, 500, 'asset_not_persisted', 'Asset row was not created');
      }

      return reply
        .code(201)
        .header('X-Content-Type-Options', 'nosniff')
        .send({
          asset: toAssetDto({
            id: text(row, 'id'),
            campaign_id: text(row, 'campaign_id'),
            uploader_user_id: optionalText(row, 'uploader_user_id'),
            original_name: text(row, 'original_name'),
            mime_type: text(row, 'mime_type'),
            size_bytes: number(row, 'size_bytes'),
            storage_rel_path: text(row, 'storage_rel_path'),
            created_at: text(row, 'created_at'),
          }),
        });
    },
  );

  app.get('/api/assets/:assetId', async (req, reply) => {
    const params = (req.params ?? {}) as Record<string, unknown>;
    const assetId =
      typeof params.assetId === 'string'
        ? params.assetId
        : typeof params.id === 'string'
          ? params.id
          : '';
    if (!assetId) return fail(reply, 404, 'asset_not_found', 'Asset not found');

    const row = db.get('SELECT * FROM assets WHERE id = ?', assetId);
    if (!row) return fail(reply, 404, 'asset_not_found', 'Asset not found');

    const campaignId = text(row, 'campaign_id');
    const viewer = resolveDisplayOrMemberViewer(req, db, secret, campaignId);
    if (!viewer) {
      return fail(reply, 403, 'not_a_member', 'You cannot view this asset');
    }

    const storageRelPath = text(row, 'storage_rel_path');
    const mimeType = text(row, 'mime_type');
    const absolutePath = assetDiskPath(config, storageRelPath);
    if (!existsSync(absolutePath)) {
      return fail(reply, 404, 'asset_missing', 'Asset file is missing from disk');
    }

    reply
      .type(mimeType)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', 'sandbox')
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .header('Content-Length', number(row, 'size_bytes'));

    return reply.send(createReadStream(absolutePath));
  });
};
