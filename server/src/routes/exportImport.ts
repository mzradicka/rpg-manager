/**
 * Campaign export / import routes (spec Section 4 table, Section 7.5).
 *
 * `GET  /api/campaigns/:id/export` answers a ZIP download for GMs.
 * `POST /api/campaigns/import`   accepts a multipart `.zip` upload and rebuilds
 * the campaign under fresh ids owned by the importing GM.
 */

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { MultipartFile } from '@fastify/multipart';
import {
  campaignIdFromRequest,
  requireCampaignGm,
  requireGmUser,
  type AuthedRequest,
} from '../auth/middleware.js';
import { maxUploadBytes, type ServerConfig } from '../config.js';
import {
  exportCampaignZip,
  ExportImportError,
  importCampaignZip,
} from '../services/exportImport.js';
import type { Database } from '../db/sqlite.js';

export interface ExportImportRouteOptions {
  db: Database;
  config: ServerConfig;
}

/** MIME types browsers use for ZIP files (plus the generic octet-stream). */
const ZIP_MIME_TYPES: ReadonlySet<string> = new Set([
  'application/zip',
  'application/x-zip',
  'application/x-zip-compressed',
  'application/octet-stream',
  'multipart/x-zip',
]);

const TOO_LARGE_CODES: ReadonlySet<string> = new Set([
  'FST_REQ_FILE_TOO_LARGE',
  'FST_PARTS_LIMIT',
  'FST_FILES_LIMIT',
  'FST_FIELDS_LIMIT',
]);

function fail(reply: FastifyReply, status: number, error: string, message: string) {
  return reply.code(status).send({ error, message });
}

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

function serviceError(error: unknown, reply: FastifyReply) {
  if (error instanceof ExportImportError) {
    return fail(reply, error.status, error.code, error.message);
  }
  throw error;
}

function campaignIdOf(req: FastifyRequest): string {
  return req.campaignId ?? campaignIdFromRequest(req) ?? '';
}

export const exportImportRoutes: FastifyPluginAsync<ExportImportRouteOptions> =
  async (app, { db, config }) => {
    const secret = config.sessionSecret;
    const limit = maxUploadBytes(config);

    app.get(
      '/api/campaigns/:id/export',
      { preHandler: requireCampaignGm(db, secret) },
      async (req, reply) => {
        try {
          const { filename, buffer } = await exportCampaignZip(
            db,
            config.dataDir,
            campaignIdOf(req),
          );
          return reply
            .code(200)
            .header('Content-Type', 'application/zip')
            .header(
              'Content-Disposition',
              `attachment; filename="${filename.replace(/["\\\r\n]/g, '')}"`,
            )
            .header('Content-Length', buffer.byteLength)
            .send(buffer);
        } catch (error) {
          return serviceError(error, reply);
        }
      },
    );

    app.post(
      '/api/campaigns/import',
      { preHandler: requireGmUser(db, secret) },
      async (req, reply) => {
        const user = (req as AuthedRequest).authUser;

        if (!req.isMultipart || !req.isMultipart()) {
          return fail(
            reply,
            400,
            'expected_multipart',
            'Import expects a multipart .zip upload',
          );
        }

        let part: MultipartFile | undefined;
        try {
          part = await req.file({ limits: { fileSize: limit }, throwFileSizeLimit: false });
        } catch (error) {
          if (isTooLarge(error)) {
            return fail(reply, 413, 'file_too_large', 'The archive is too large');
          }
          req.log?.error({ err: error }, 'zip upload parse failed');
          return fail(reply, 400, 'malformed_upload', 'The upload could not be parsed');
        }

        if (!part) {
          return fail(reply, 400, 'no_file', 'A .zip file part is required');
        }

        const filename = (part.filename ?? '').trim().toLowerCase();
        const mime = (part.mimetype ?? '').split(';')[0].trim().toLowerCase();
        if (!filename.endsWith('.zip') && !ZIP_MIME_TYPES.has(mime)) {
          await drain(part, limit);
          return fail(
            reply,
            400,
            'expected_zip',
            'Only ZIP campaign archives can be imported',
          );
        }

        let buffer: Buffer;
        try {
          buffer = await part.toBuffer();
        } catch (error) {
          if (isTooLarge(error) || part.file.truncated) {
            return fail(reply, 413, 'file_too_large', 'The archive is too large');
          }
          req.log?.error({ err: error }, 'zip read failed');
          return fail(reply, 400, 'malformed_upload', 'The archive could not be read');
        }

        if (buffer.byteLength === 0) {
          return fail(reply, 400, 'empty_file', 'Uploaded archive is empty');
        }

        try {
          const campaign = await importCampaignZip(db, config.dataDir, user.id, buffer);
          return reply.code(201).send({ campaign });
        } catch (error) {
          return serviceError(error, reply);
        }
      },
    );
  };

/** Consumes a rejected upload so the socket is not left half-read. */
async function drain(part: MultipartFile, limit: number): Promise<void> {
  let read = 0;
  try {
    for await (const chunk of part.file as AsyncIterable<Uint8Array>) {
      read += chunk.byteLength;
      if (read > limit) {
        part.file.destroy();
        return;
      }
    }
  } catch {
    part.file.destroy();
  }
}
