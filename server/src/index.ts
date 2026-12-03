/**
 * Production bootstrap: single Node process serving the REST API, the
 * campaign WebSocket hub, uploaded assets and the built SPA (spec Section 1).
 *
 * Graceful shutdown closes the Fastify instance on SIGINT/SIGTERM, which runs
 * the `onClose` hook registered in `app.ts` (WebSocket hub terminate + SQLite
 * close), before exiting the process.
 */

import process from 'node:process';
import { buildApp } from './app.js';

async function main(): Promise<void> {
  const { app, config } = await buildApp();

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'shutting down rpg-manager');
    try {
      await app.close();
    } catch (error) {
      app.log.error(error, 'failed to close the server cleanly');
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: config.host || '0.0.0.0', port: config.port });

  const address = app.server.address();
  const listening =
    typeof address === 'string'
      ? address
      : address
        ? `${address.address === '::' ? '0.0.0.0' : address.address}:${address.port}`
        : `${config.host}:${config.port}`;
  app.log.info(`rpg-manager listening on http://${listening}`);
}

main().catch((error: unknown) => {
  console.error('rpg-manager failed to start:', error);
  process.exit(1);
});
