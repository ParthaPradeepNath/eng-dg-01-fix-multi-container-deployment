import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isLoopbackHost, loadConfig, parseMongoTarget } from '../src/config.js';

const BASE_ENV = {
  MONGO_URI: 'mongodb://stackpulse:super_secret_pw@mongodb:27017/stackpulse?authSource=admin',
  MONGO_DATABASE: 'stackpulse',
  APP_VERSION: '1.2.3',
  NODE_ENV: 'production',
  PORT: '5000',
};

describe('parseMongoTarget', () => {
  it('extracts the Compose service host, port, database, and auth source', () => {
    const target = parseMongoTarget(BASE_ENV.MONGO_URI, 'stackpulse');

    assert.equal(target.protocol, 'mongodb');
    assert.equal(target.host, 'mongodb');
    assert.equal(target.port, 27017);
    assert.equal(target.database, 'stackpulse');
    assert.equal(target.authSource, 'admin');
    assert.equal(target.hasCredentials, true);
  });

  it('masks credentials in the display URI', () => {
    const target = parseMongoTarget(BASE_ENV.MONGO_URI, 'stackpulse');

    assert.equal(target.maskedUri, 'mongodb://***:***@mongodb:27017/stackpulse?authSource=admin');
    assert.equal(target.maskedUri.includes('super_secret_pw'), false);
    assert.equal(target.maskedUri.includes('stackpulse:'), false);
  });

  it('mentions localhost only as a literal host, never rewriting it', () => {
    const target = parseMongoTarget('mongodb://stackpulse:pw@localhost:27017/stackpulse?authSource=admin');

    assert.equal(target.host, 'localhost');
    assert.equal(isLoopbackHost(target.host), true);
  });

  it('rejects a missing URI, a wrong scheme, and an invalid port', () => {
    assert.throws(() => parseMongoTarget(''), /MONGO_URI is required/);
    assert.throws(() => parseMongoTarget('http://mongodb:27017/stackpulse'), /must start with mongodb/);
    assert.throws(() => parseMongoTarget('mongodb://mongodb:99999/stackpulse'), /MONGO_URI/);
  });

  it('falls back to the database in the URI path and port 27017', () => {
    const target = parseMongoTarget('mongodb://stackpulse@mongodb/stackpulse');

    assert.equal(target.port, 27017);
    assert.equal(target.database, 'stackpulse');
    assert.equal(target.authSource, 'stackpulse');
  });
});

describe('isLoopbackHost', () => {
  it('flags every common loopback alias', () => {
    for (const host of ['localhost', 'LOCALHOST', '127.0.0.1', '::1', '[::1]', '0.0.0.0']) {
      assert.equal(isLoopbackHost(host), true, `${host} should be treated as loopback`);
    }
  });

  it('accepts a Compose service name', () => {
    assert.equal(isLoopbackHost('mongodb'), false);
    assert.equal(isLoopbackHost('mongo'), false);
  });
});

describe('loadConfig', () => {
  it('builds an immutable config with retry defaults', () => {
    const config = loadConfig(BASE_ENV);

    assert.equal(config.port, 5000);
    assert.equal(config.nodeEnv, 'production');
    assert.equal(config.version, '1.2.3');
    assert.equal(config.mongoDatabase, 'stackpulse');
    assert.deepEqual(config.retry, { initialDelayMs: 1000, maxDelayMs: 10000 });
    assert.equal(Object.isFrozen(config), true);
  });

  it('rejects a non-numeric port', () => {
    assert.throws(() => loadConfig({ ...BASE_ENV, PORT: 'abc' }), /PORT must be a positive integer/);
  });
});
