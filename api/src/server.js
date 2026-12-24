import http from 'node:http';
import { createApp } from './app.js';
import { createCheckStore } from './checkStore.js';
import { loadConfig } from './config.js';
import { createMongoClient, describeMongoError } from './db.js';
import { seedChecks } from './seedChecks.js';

async function main() {
  const startedAt = Date.now();
  const logger = console;

  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    logger.error(`[config] ${error.message}`);
    process.exit(1);
  }

  const database = createMongoClient({
    uri: config.mongoUri,
    dbName: config.mongoDatabase,
    logger,
    retry: config.retry,
  });

  const controller = new AbortController();
  let server = null;
  let shuttingDown = false;

  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`[api] ${signal} received — shutting down gracefully.`);
    controller.abort();

    const forceExit = setTimeout(() => {
      logger.error('[api] Graceful shutdown timed out.');
      process.exit(1);
    }, 10000);
    forceExit.unref();

    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await database.close().catch(() => {});
    process.exit(0);
  }

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  database.onEvent('error', (error) => logger.error(`[db] Driver error: ${describeMongoError(error)}`));
  database.onEvent('disconnected', () => {
    if (!shuttingDown) logger.warn('[db] MongoDB connection lost — the driver will reconnect automatically.');
  });
  database.onEvent('reconnected', () => logger.info('[db] MongoDB connection restored.'));
  database.onEvent('connected', () => logger.info('[db] MongoDB driver reported a connected state.'));

  logger.info(`[api] Starting StackPulse API v${config.version} (${config.nodeEnv}).`);
  logger.info(
    `[api] MongoDB target: ${config.mongoTarget.host}:${config.mongoTarget.port}/${config.mongoTarget.database} ` +
      `(authSource=${config.mongoTarget.authSource})`,
  );

  // Compose already gates startup on MongoDB's healthcheck. This retry loop is a
  // second line of defence for standalone runs and cold database restarts.
  const connected = await database.connectWithRetry({ signal: controller.signal });
  if (!connected || shuttingDown) {
    await database.close().catch(() => {});
    return;
  }

  const checkStore = createCheckStore();
  const seeded = await checkStore.seedIfEmpty(seedChecks);
  if (seeded > 0) {
    logger.info(`[db] Seeded ${seeded} deployment checks into "${config.mongoDatabase}".`);
  }

  const app = createApp({ config, database, checkStore, logger, startedAt });
  server = http.createServer(app);
  server.listen(config.port, '0.0.0.0', () => {
    logger.info(`[api] Listening on http://0.0.0.0:${config.port}.`);
  });
}

main().catch((error) => {
  console.error(`[api] Fatal startup error: ${describeMongoError(error)}`);
  process.exit(1);
});
