import mongoose from 'mongoose';

const STATE_NAMES = new Map([
  [0, 'disconnected'],
  [1, 'connected'],
  [2, 'connecting'],
  [3, 'disconnecting'],
]);

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function describeMongoError(error) {
  const message = String(error?.message || error || 'Unknown MongoDB error').replace(/\s+/g, ' ').trim();
  return message.length > 240 ? `${message.slice(0, 240)}…` : message;
}

/**
 * Small wrapper around the default Mongoose connection. It keeps trying to
 * connect with capped exponential backoff, so the API recovers even if it is
 * started before MongoDB or the database restarts later.
 */
export function createMongoClient({ uri, dbName, logger = console, retry = {} }) {
  const initialDelayMs = retry.initialDelayMs ?? 1000;
  const maxDelayMs = retry.maxDelayMs ?? 10000;
  const mongooseInstance = retry.mongooseInstance ?? mongoose;

  async function connectWithRetry({ signal } = {}) {
    let attempt = 0;
    let delay = initialDelayMs;

    while (!signal?.aborted) {
      attempt += 1;
      try {
        await mongooseInstance.connect(uri, {
          dbName,
          serverSelectionTimeoutMS: 5000,
          connectTimeoutMS: 5000,
          socketTimeoutMS: 20000,
          maxPoolSize: 10,
          bufferCommands: false,
        });
        logger.info(`[db] Connected to MongoDB database "${dbName}" on attempt ${attempt}.`);
        return true;
      } catch (error) {
        logger.error(`[db] Connection attempt ${attempt} failed: ${describeMongoError(error)}. Retrying in ${delay} ms.`);
        await sleep(delay, signal);
        delay = Math.min(delay * 2, maxDelayMs);
      }
    }

    return false;
  }

  return {
    connectWithRetry,
    isConnected: () => mongooseInstance.connection.readyState === 1,
    readyState: () => mongooseInstance.connection.readyState,
    stateName: () => STATE_NAMES.get(mongooseInstance.connection.readyState) ?? 'unknown',
    onEvent(event, handler) {
      mongooseInstance.connection.on(event, handler);
    },
    async ping() {
      const startedAt = performance.now();
      await mongooseInstance.connection.db.admin().command({ ping: 1 });
      return Math.round((performance.now() - startedAt) * 10) / 10;
    },
    async close() {
      await mongooseInstance.disconnect();
    },
  };
}
