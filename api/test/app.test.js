import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const SECRET = 'super_secret_pw';
const TEST_CONFIG = loadConfig({
  MONGO_URI: `mongodb://stackpulse:${SECRET}@mongodb:27017/stackpulse?authSource=admin`,
  MONGO_DATABASE: 'stackpulse',
  APP_VERSION: '1.0.0-test',
  NODE_ENV: 'test',
  PORT: '5000',
});

function createFakeDatabase({ connected = true, pingMs = 4.2 } = {}) {
  let isConnected = connected;
  return {
    isConnected: () => isConnected,
    readyState: () => (isConnected ? 1 : 0),
    stateName: () => (isConnected ? 'connected' : 'disconnected'),
    async ping() {
      if (!isConnected) throw new Error('not connected');
      return pingMs;
    },
    setConnected(value) {
      isConnected = value;
    },
  };
}

function createMemoryStore(initial = []) {
  let sequence = 0;
  let docs = initial.map((item, index) => ({
    id: (++sequence).toString(16).padStart(24, '0'),
    description: '',
    category: 'General',
    passed: false,
    position: index,
    ...item,
  }));

  return {
    async list() {
      return [...docs].sort((a, b) => a.position - b.position);
    },
    async create(data) {
      const nextPosition = docs.length === 0 ? 0 : Math.max(...docs.map((doc) => doc.position)) + 1;
      const doc = { id: (++sequence).toString(16).padStart(24, '0'), ...data, position: nextPosition };
      docs.push(doc);
      return doc;
    },
    async update(id, patch) {
      const index = docs.findIndex((doc) => doc.id === id);
      if (index === -1) return null;
      docs[index] = { ...docs[index], ...patch };
      return docs[index];
    },
    async remove(id) {
      const index = docs.findIndex((doc) => doc.id === id);
      if (index === -1) return null;
      return docs.splice(index, 1)[0];
    },
  };
}

async function withServer({ database = createFakeDatabase(), store = createMemoryStore() } = {}, run) {
  const logger = { error() {}, info() {}, warn() {} };
  const app = createApp({
    config: TEST_CONFIG,
    database,
    checkStore: store,
    logger,
    startedAt: 1_700_000_000_000,
    now: () => 1_700_000_012_345,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await run({ baseUrl, database, store });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const jsonHeaders = { 'content-type': 'application/json' };

describe('GET /api/health', () => {
  it('reports a live, proxied handshake with MongoDB and never leaks credentials', async () => {
    await withServer({}, async ({ baseUrl }) => {
      const response = await fetch(`${baseUrl}/api/health`, {
        headers: { 'x-stackpulse-proxy': 'web' },
      });
      const body = await response.json();

      assert.equal(response.status, 200);
      assert.equal(body.status, 'ok');
      assert.equal(body.service, 'stackpulse-api');
      assert.equal(body.version, '1.0.0-test');
      assert.equal(body.uptimeSeconds, 12);
      assert.deepEqual(body.database, {
        status: 'connected',
        engine: 'MongoDB',
        name: 'stackpulse',
        host: 'mongodb',
        port: 27017,
        authSource: 'admin',
        pingMs: 4.2,
        readyState: 'connected',
        error: null,
      });
      assert.equal(body.connection.maskedUri, 'mongodb://***:***@mongodb:27017/stackpulse?authSource=admin');
      assert.equal(JSON.stringify(body).includes(SECRET), false);
      assert.equal(body.proxy.reachedViaWeb, true);
      assert.deepEqual(
        body.checks.map((check) => [check.id, check.passed]),
        [
          ['service-discovery', true],
          ['authentication', true],
          ['database-ping', true],
          ['web-proxy', true],
        ],
      );
    });
  });

  it('marks the proxy check as not passed for direct API requests', async () => {
    await withServer({}, async ({ baseUrl }) => {
      const response = await fetch(`${baseUrl}/api/health`);
      const body = await response.json();

      assert.equal(response.status, 200);
      assert.equal(body.proxy.reachedViaWeb, false);
      assert.equal(body.checks.find((check) => check.id === 'web-proxy').passed, false);
      assert.equal(body.checks.find((check) => check.id === 'database-ping').passed, true);
    });
  });

  it('returns 503 with a degraded status when MongoDB is disconnected', async () => {
    const database = createFakeDatabase({ connected: false });
    await withServer({ database }, async ({ baseUrl }) => {
      const response = await fetch(`${baseUrl}/api/health`);
      const body = await response.json();

      assert.equal(response.status, 503);
      assert.equal(body.status, 'degraded');
      assert.equal(body.database.status, 'disconnected');
      assert.equal(body.database.pingMs, null);
      assert.equal(body.checks.every((check) => check.passed === false), true);
    });
  });
});

describe('/api/checks', () => {
  it('lists checks with a summary computed from stored records', async () => {
    const store = createMemoryStore([
      { title: 'First', passed: true },
      { title: 'Second', passed: false },
      { title: 'Third', passed: true },
    ]);

    await withServer({ store }, async ({ baseUrl }) => {
      const response = await fetch(`${baseUrl}/api/checks`);
      const body = await response.json();

      assert.equal(response.status, 200);
      assert.equal(body.items.length, 3);
      assert.equal(body.items[0].title, 'First');
      assert.deepEqual(body.summary, { total: 3, passed: 2, pending: 1 });
    });
  });

  it('creates, updates, and deletes a check (a real write path to MongoDB)', async () => {
    await withServer({}, async ({ baseUrl }) => {
      const createdResponse = await fetch(`${baseUrl}/api/checks`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ title: '  Restart the stack  ', description: 'Data is still there.' }),
      });
      const createdBody = await createdResponse.json();

      assert.equal(createdResponse.status, 201);
      assert.equal(createdBody.item.title, 'Restart the stack');
      assert.equal(createdBody.item.description, 'Data is still there.');
      assert.equal(createdBody.item.category, 'General');
      assert.equal(createdBody.item.passed, false);
      const { id } = createdBody.item;

      const updateResponse = await fetch(`${baseUrl}/api/checks/${id}`, {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ passed: true }),
      });
      const updateBody = await updateResponse.json();
      assert.equal(updateResponse.status, 200);
      assert.equal(updateBody.item.passed, true);

      const listBody = await (await fetch(`${baseUrl}/api/checks`)).json();
      assert.equal(listBody.summary.total, 1);
      assert.equal(listBody.summary.passed, 1);

      const deleteResponse = await fetch(`${baseUrl}/api/checks/${id}`, { method: 'DELETE' });
      assert.equal(deleteResponse.status, 204);

      const afterDelete = await (await fetch(`${baseUrl}/api/checks`)).json();
      assert.deepEqual(afterDelete, { items: [], summary: { total: 0, passed: 0, pending: 0 } });
    });
  });

  it('validates input and returns precise error codes', async () => {
    await withServer({}, async ({ baseUrl }) => {
      const emptyTitle = await fetch(`${baseUrl}/api/checks`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ title: '   ' }),
      });
      const emptyTitleBody = await emptyTitle.json();
      assert.equal(emptyTitle.status, 400);
      assert.equal(emptyTitleBody.error.code, 'VALIDATION_ERROR');
      assert.equal(emptyTitleBody.error.details[0].field, 'title');

      const badCategory = await fetch(`${baseUrl}/api/checks`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ title: 'Valid', category: 'Made up' }),
      });
      assert.equal(badCategory.status, 400);

      const emptyPatch = await fetch(`${baseUrl}/api/checks/${'a'.repeat(24)}`, {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(emptyPatch.status, 400);

      const badId = await fetch(`${baseUrl}/api/checks/not-an-object-id`, {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ passed: true }),
      });
      assert.equal(badId.status, 400);
      assert.equal((await badId.json()).error.code, 'INVALID_ID');

      const missing = await fetch(`${baseUrl}/api/checks/${'f'.repeat(24)}`, {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ passed: true }),
      });
      assert.equal(missing.status, 404);

      const invalidJson = await fetch(`${baseUrl}/api/checks`, {
        method: 'POST',
        headers: jsonHeaders,
        body: '{"title": ',
      });
      assert.equal(invalidJson.status, 400);
      assert.equal((await invalidJson.json()).error.code, 'INVALID_JSON');

      const unknownRoute = await fetch(`${baseUrl}/api/does-not-exist`);
      assert.equal(unknownRoute.status, 404);
    });
  });

  it('returns 503 for check routes when MongoDB is unavailable', async () => {
    const database = createFakeDatabase({ connected: false });
    await withServer({ database }, async ({ baseUrl }) => {
      const list = await fetch(`${baseUrl}/api/checks`);
      assert.equal(list.status, 503);
      assert.equal((await list.json()).error.code, 'DATABASE_UNAVAILABLE');

      const create = await fetch(`${baseUrl}/api/checks`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ title: 'Should not be written' }),
      });
      assert.equal(create.status, 503);
    });
  });
});
