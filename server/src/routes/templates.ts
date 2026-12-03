/**
 * Entity template routes (spec Section 4: `GET|POST|PATCH|DELETE
 * /api/campaigns/:id/templates...`).
 *
 * Reading templates is a member privilege (players render their own sheets);
 * every mutation is GM-only, because a template silently rewrites how every
 * linked entity looks.
 */

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { EntityTemplateDTO } from '@rpg-manager/shared';
import {
  campaignIdFromRequest,
  requireCampaignGm,
  requireCampaignMember,
} from '../auth/middleware.js';
import type { ServerConfig } from '../config.js';
import {
  createTemplate,
  deleteTemplate,
  listTemplates,
  TemplateError,
  updateTemplate,
  type UpdateTemplateInput,
} from '../services/templates.js';
import type { Database } from '../db/sqlite.js';

export interface TemplateRouteOptions {
  db: Database;
  config: ServerConfig;
}

function fail(reply: FastifyReply, status: number, error: string, message: string) {
  return reply.code(status).send({ error, message });
}

function readBody(body: unknown): Record<string, unknown> {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  return {};
}

function campaignIdOf(req: FastifyRequest): string {
  return req.campaignId ?? campaignIdFromRequest(req) ?? '';
}

function templateIdOf(req: FastifyRequest): string {
  const params = (req.params ?? {}) as Record<string, unknown>;
  return typeof params.templateId === 'string'
    ? params.templateId
    : typeof params.id === 'string'
      ? params.id
      : '';
}

/** Maps a service error to an HTTP reply; anything else bubbles up as a 500. */
function serviceError(error: unknown, reply: FastifyReply) {
  if (error instanceof TemplateError) {
    return fail(reply, error.status, error.code, error.message);
  }
  throw error;
}

export const templateRoutes: FastifyPluginAsync<TemplateRouteOptions> = async (
  app,
  { db, config },
) => {
  const secret = config.sessionSecret;

  app.get(
    '/api/campaigns/:id/templates',
    { preHandler: requireCampaignMember(db, secret) },
    async (req) => {
      const templates: EntityTemplateDTO[] = listTemplates(db, campaignIdOf(req));
      return { templates };
    },
  );

  app.post(
    '/api/campaigns/:id/templates',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const body = readBody(req.body);
      try {
        const template = createTemplate(db, campaignIdOf(req), {
          name: body.name,
          category: body.category,
          description: body.description,
          schema: body.schema,
          isPreset: body.isPreset,
          cloneFromTemplateId: body.cloneFromTemplateId,
        });
        return reply.code(201).send({ template });
      } catch (error) {
        return serviceError(error, reply);
      }
    },
  );

  app.patch(
    '/api/campaigns/:id/templates/:templateId',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const body = readBody(req.body);
      const patch: UpdateTemplateInput = {};
      if ('name' in body) patch.name = body.name;
      if ('category' in body) patch.category = body.category;
      if ('description' in body) patch.description = body.description;
      if ('schema' in body) patch.schema = body.schema;

      try {
        const template = updateTemplate(db, campaignIdOf(req), templateIdOf(req), patch);
        return { template };
      } catch (error) {
        return serviceError(error, reply);
      }
    },
  );

  app.delete(
    '/api/campaigns/:id/templates/:templateId',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdOf(req);
      const templateId = templateIdOf(req);
      if (!deleteTemplate(db, campaignId, templateId)) {
        return fail(reply, 404, 'template_not_found', 'Template not found');
      }
      return { ok: true, id: templateId };
    },
  );
};
