/**
 * Fastify application builder (spec Sections 2, 4 and 7).
 *
 * `buildApp` is the single composition root shared by production (`index.ts`)
 * and every integration test: it loads config, prepares the data directory,
 * opens + migrates SQLite, registers auth/multipart plugins, wires the
 * WebSocket hub, mounts all `/api/...` route families with their broadcast
 * hooks, and (when a built SPA exists on disk) serves it statically with an
 * SPA fallback so deep links like `/display/:campaignId?token=...` and
 * `/campaigns/:id` survive a hard refresh.
 */

import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { loadConfig, type ServerConfig } from './config.js';
import { initSchema } from './db/schema.js';
import { openDatabase, type Database } from './db/sqlite.js';
import { aiRoutes } from './routes/ai.js';
import { assetRoutes } from './routes/assets.js';
import { authRoutes } from './routes/auth.js';
import { campaignRoutes } from './routes/campaigns.js';
import { entityRoutes } from './routes/entities.js';
import { exportImportRoutes } from './routes/exportImport.js';
import { sceneRoutes } from './routes/scenes.js';
import { templateRoutes } from './routes/templates.js';
import { attachWebSocketHub, type CampaignWsHub } from './ws/hub.js';

export interface BuildAppOptions extends Partial<ServerConfig> {
  /**
   * Reuse an already-open database handle (tests). When provided, `buildApp`
   * never closes it on shutdown.
   */
  db?: Database;
  /**
   * Upstream HTTP client used by the BYOK AI routes. Defaults to the global
   * `fetch`; integration tests stub the provider through this hook.
   */
  aiFetch?: typeof fetch;
}

export interface BuiltApp {
  app: FastifyInstance;
  db: Database;
  config: ServerConfig;
  hub: CampaignWsHub;
}

export async function buildApp(
  options: BuildAppOptions = {},
): Promise<BuiltApp> {
  const config = loadConfig(options);

  // DATA_DIR + upload storage root must exist before the first request.
  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(path.join(config.dataDir, 'uploads'), { recursive: true });
  mkdirSync(config.uploadsRoot, { recursive: true });

  const db =
    options.db ?? openDatabase(path.join(config.dataDir, 'rpg-manager.db'));
  initSchema(db);

  const app = Fastify({
    logger: process.env.NODE_ENV !== 'test',
    trustProxy: config.trustProxy,
  });

  app.addHook('onSend', async (_request, reply) => {
    if (!reply.hasHeader('X-Content-Type-Options')) {
      reply.header('X-Content-Type-Options', 'nosniff');
    }
    if (!reply.hasHeader('X-Frame-Options')) {
      reply.header('X-Frame-Options', 'SAMEORIGIN');
    }
    if (!reply.hasHeader('Referrer-Policy')) {
      reply.header('Referrer-Policy', 'same-origin');
    }
    if (!reply.hasHeader('Permissions-Policy')) {
      reply.header(
        'Permissions-Policy',
        'camera=(), microphone=(), geolocation=()',
      );
    }
  });

  await app.register(cookie);
  await app.register(multipart, {
    limits: { fileSize: config.maxUploadMb * 1024 * 1024 },
  });

  const hub = attachWebSocketHub(app, db, config);

  /* -- API routes (plugins register absolute `/api/...` paths) ------------ */

  await app.register(authRoutes, { db, config });

  await app.register(campaignRoutes, {
    db,
    config,
    onCampaignUpdated: (campaignId) => {
      hub.broadcastCampaignSnapshot(campaignId);
    },
  });

  await app.register(assetRoutes, { db, config });
  await app.register(templateRoutes, { db, config });

  await app.register(entityRoutes, {
    db,
    config,
    onEntityUpdated: (campaignId, entityId) => {
      hub.broadcastEntityUpdated(campaignId, entityId);
    },
    onVisibilityUpdated: (campaignId) => {
      hub.broadcastCampaignSnapshot(campaignId);
    },
  });

  await app.register(exportImportRoutes, { db, config });
  await app.register(sceneRoutes, { db, config, hub });
  await app.register(aiRoutes, { db, config, fetchFn: options.aiFetch });

  /* -- Static SPA + fallback (spec Section 7.7) --------------------------- */

  const spaInstalled = existsSync(config.clientDistDir);
  if (spaInstalled) {
    await app.register(fastifyStatic, {
      root: config.clientDistDir,
      wildcard: false,
    });
  }

  app.setNotFoundHandler((req, reply) => {
    if (
      spaInstalled &&
      req.method === 'GET' &&
      !req.url.startsWith('/api') &&
      !req.url.startsWith('/ws')
    ) {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: 'not_found', message: 'Not found' });
  });

  app.addHook('onClose', async () => {
    hub.close();
    if (!options.db) db.close();
  });

  return { app, db, config, hub };
}
