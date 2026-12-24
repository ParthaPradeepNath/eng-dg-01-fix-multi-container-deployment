import express from 'express';
import { CHECK_CATEGORIES } from './checkStore.js';
import { isLoopbackHost } from './config.js';

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;
const TITLE_MAX_LENGTH = 120;
const DESCRIPTION_MAX_LENGTH = 280;
const DATABASE_ERROR_NAMES = new Set([
  'MongoServerSelectionError',
  'MongooseServerSelectionError',
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoNotConnectedError',
  'MongoPoolClearedError',
  'MongoTopologyClosedError',
]);

function sendError(res, status, code, message, details) {
  const body = { error: { code, message } };
  if (details) body.error.details = details;
  return res.status(status).json(body);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateCheckFields(input, { partial }) {
  const source = isPlainObject(input) ? input : {};
  const errors = [];
  const output = {};

  if (!partial || Object.hasOwn(source, 'title')) {
    const title = typeof source.title === 'string' ? source.title.trim() : '';
    if (!title) {
      errors.push({ field: 'title', message: 'Title is required.' });
    } else if (title.length > TITLE_MAX_LENGTH) {
      errors.push({ field: 'title', message: `Title must be ${TITLE_MAX_LENGTH} characters or fewer.` });
    } else {
      output.title = title;
    }
  }

  if (Object.hasOwn(source, 'description')) {
    if (typeof source.description !== 'string') {
      errors.push({ field: 'description', message: 'Description must be a string.' });
    } else if (source.description.trim().length > DESCRIPTION_MAX_LENGTH) {
      errors.push({ field: 'description', message: `Description must be ${DESCRIPTION_MAX_LENGTH} characters or fewer.` });
    } else {
      output.description = source.description.trim();
    }
  } else if (!partial) {
    output.description = '';
  }

  if (Object.hasOwn(source, 'category')) {
    if (!CHECK_CATEGORIES.includes(source.category)) {
      errors.push({ field: 'category', message: `Category must be one of: ${CHECK_CATEGORIES.join(', ')}.` });
    } else {
      output.category = source.category;
    }
  } else if (!partial) {
    output.category = 'General';
  }

  if (Object.hasOwn(source, 'passed')) {
    if (typeof source.passed !== 'boolean') {
      errors.push({ field: 'passed', message: 'Passed must be true or false.' });
    } else {
      output.passed = source.passed;
    }
  } else if (!partial) {
    output.passed = false;
  }

  if (partial && errors.length === 0 && Object.keys(output).length === 0) {
    errors.push({ field: 'body', message: 'Provide at least one of: title, description, category, passed.' });
  }

  return { output, errors };
}

function summarize(items) {
  const passed = items.filter((item) => item.passed).length;
  return { total: items.length, passed, pending: items.length - passed };
}

/**
 * Builds the Express app from injected dependencies so it can be tested without
 * a live MongoDB instance.
 */
export function createApp({
  config,
  database,
  checkStore,
  logger = console,
  startedAt = Date.now(),
  now = () => Date.now(),
}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '32kb' }));

  app.get('/api/health', async (req, res) => {
    const target = config.mongoTarget;
    let connected = database.isConnected();
    let pingMs = null;
    let databaseError = null;

    if (connected) {
      try {
        pingMs = await database.ping();
      } catch (error) {
        connected = false;
        databaseError = 'Database ping failed.';
        logger.error(`[api] Health ping failed: ${error?.message || error}`);
      }
    }

    const healthy = connected && pingMs !== null;
    const proxiedByWeb = req.get('x-stackpulse-proxy') === 'web';

    const checks = [
      {
        id: 'service-discovery',
        label: 'Service discovery',
        detail: `${target.host}:${target.port}`,
        passed: healthy && !isLoopbackHost(target.host),
      },
      {
        id: 'authentication',
        label: 'Authentication',
        detail: `authSource=${target.authSource}`,
        passed: healthy,
      },
      {
        id: 'database-ping',
        label: 'Database ping',
        detail: pingMs === null ? 'unavailable' : `${pingMs} ms`,
        passed: healthy,
      },
      {
        id: 'web-proxy',
        label: 'Web proxy route',
        detail: proxiedByWeb ? 'web:80 -> api:5000' : 'direct API request',
        passed: proxiedByWeb,
      },
    ];

    const checkedAt = now();
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      service: 'stackpulse-api',
      version: config.version,
      environment: config.nodeEnv,
      startedAt: new Date(startedAt).toISOString(),
      uptimeSeconds: Math.max(0, Math.floor((checkedAt - startedAt) / 1000)),
      timestamp: new Date(checkedAt).toISOString(),
      database: {
        status: healthy ? 'connected' : 'disconnected',
        engine: 'MongoDB',
        name: target.database,
        host: target.host,
        port: target.port,
        authSource: target.authSource,
        pingMs,
        readyState: database.stateName(),
        error: databaseError,
      },
      connection: {
        protocol: target.protocol,
        maskedUri: target.maskedUri,
      },
      proxy: {
        reachedViaWeb: proxiedByWeb,
      },
      checks,
    });
  });

  app.use('/api/checks', (req, res, next) => {
    if (!database.isConnected()) {
      return sendError(res, 503, 'DATABASE_UNAVAILABLE', 'MongoDB is not connected. Retry once the database handshake completes.');
    }
    return next();
  });

  app.get('/api/checks', async (req, res) => {
    const items = await checkStore.list();
    res.json({ items, summary: summarize(items) });
  });

  app.post('/api/checks', async (req, res) => {
    const { output, errors } = validateCheckFields(req.body, { partial: false });
    if (errors.length > 0) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'Check one or more fields and try again.', errors);
    }

    const item = await checkStore.create(output);
    return res.status(201).json({ item });
  });

  app.patch('/api/checks/:id', async (req, res) => {
    if (!OBJECT_ID_PATTERN.test(req.params.id)) {
      return sendError(res, 400, 'INVALID_ID', 'Check id must be a 24-character hex string.');
    }

    const { output, errors } = validateCheckFields(req.body, { partial: true });
    if (errors.length > 0) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'Check one or more fields and try again.', errors);
    }

    const item = await checkStore.update(req.params.id, output);
    if (!item) {
      return sendError(res, 404, 'CHECK_NOT_FOUND', 'That deployment check no longer exists.');
    }
    return res.json({ item });
  });

  app.delete('/api/checks/:id', async (req, res) => {
    if (!OBJECT_ID_PATTERN.test(req.params.id)) {
      return sendError(res, 400, 'INVALID_ID', 'Check id must be a 24-character hex string.');
    }

    const removed = await checkStore.remove(req.params.id);
    if (!removed) {
      return sendError(res, 404, 'CHECK_NOT_FOUND', 'That deployment check no longer exists.');
    }
    return res.status(204).end();
  });

  app.use('/api', (req, res) => {
    sendError(res, 404, 'NOT_FOUND', `No API route matches ${req.method} ${req.originalUrl}.`);
  });

  // Central error handler. Express 5 forwards rejected async handlers here.
  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);

    if (error?.type === 'entity.parse.failed') {
      return sendError(res, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
    }
    if (error?.type === 'entity.too.large') {
      return sendError(res, 413, 'PAYLOAD_TOO_LARGE', 'Request body is too large.');
    }
    if (DATABASE_ERROR_NAMES.has(error?.name)) {
      logger.error(`[api] Database error: ${error.message}`);
      return sendError(res, 503, 'DATABASE_UNAVAILABLE', 'MongoDB is temporarily unavailable. Retry shortly.');
    }

    logger.error('[api] Unhandled error:', error);
    return sendError(res, 500, 'INTERNAL_ERROR', 'An unexpected error occurred.');
  });

  return app;
}
