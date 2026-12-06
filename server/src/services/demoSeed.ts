/**
 * Bundled demo campaign seeding (issue #19).
 *
 * Both the first-GM auto-seed inside `POST /api/auth/register` and the
 * on-demand `POST /api/campaigns/seed-demo` endpoint funnel through
 * `seedBundledDemoCampaign`, so "is the bundle present?" logic lives in
 * exactly one place. A missing archive is *not* an error: the function logs
 * a warning and returns `null`, letting deployments strip `server/bundled`
 * (or flip `AUTO_SEED_DEMO=false`) without breaking registration.
 */

import { readFile } from 'node:fs/promises';
import type { CampaignSummaryDTO } from '@rpg-manager/shared';
import type { ServerConfig } from '../config.js';
import type { Database } from '../db/sqlite.js';
import { importCampaignZip } from './exportImport.js';

/**
 * Minimal structural logger (satisfied by pino / Fastify's `req.log`):
 * only the `warn` channel is used for the "bundle unavailable" notice.
 */
export interface DemoSeedLogger {
  warn: (...args: any[]) => void;
}

/**
 * Imports `config.bundledDemoPath` as a fresh campaign owned by `gmUserId`.
 *
 * Returns the new campaign summary, or `null` when the bundled archive is
 * absent (`ENOENT` on read). Corrupt / unreadable bundles throw
 * `ExportImportError`, which callers translate into their own HTTP codes.
 */
export async function seedBundledDemoCampaign(
  db: Database,
  config: ServerConfig,
  gmUserId: string,
  logger?: DemoSeedLogger,
): Promise<CampaignSummaryDTO | null> {
  if (!config.bundledDemoPath) {
    logger?.warn('BUNDLED_DEMO_PATH is empty; skipping bundled demo seed');
    return null;
  }

  let buffer: Buffer;
  try {
    buffer = await readFile(config.bundledDemoPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      logger?.warn(
        { bundledDemoPath: config.bundledDemoPath },
        'Bundled demo campaign archive is missing; skipping demo seed',
      );
      return null;
    }
    throw error;
  }

  return importCampaignZip(db, config.dataDir, gmUserId, buffer);
}
