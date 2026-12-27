'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');
const { assertWritablePathInDir } = require('./env-config');

const FILES = Object.freeze({ ingest: 'api-ingest.json', read: 'api-read.json' });

function credentialPaths(store) {
  const base = path.resolve(path.dirname(store.endpointFile));
  if (base !== path.resolve(store.dataDir)) throw new Error('API credential directory must equal data directory');
  return Object.fromEntries(Object.entries(FILES).map(([key, name]) => [key, path.join(base, name)]));
}

function credentialsFromRequest(req) {
  const auth = String(req.headers?.authorization || '');
  const match = auth.match(/^Bearer ([a-f0-9]{64})$/);
  const out = { clientId: String(req.headers?.['x-pocket-client'] || ''), token: match?.[1] || '' };
  if (req.headers && Object.prototype.hasOwnProperty.call(req.headers, 'origin')) out.origin = req.headers.origin;
  return out;
}

function isLoopbackHost(req, port) {
  const raw = String(req.headers?.host || '');
  try {
    const parsed = new URL(`http://${raw}`);
    return !parsed.username && !parsed.password && parsed.port === String(port) &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
  } catch { return false; }
}

function writeCredentialFiles(store, context, credentials) {
  const paths = credentialPaths(store);
  for (const action of Object.keys(FILES)) {
    const value = credentials[action];
    if (!value?.clientId || !value?.token) throw new Error(`Missing ${action} credential`);
    assertWritablePathInDir(paths[action], store.dataDir, store.envConfig, 'api-credential-write');
    store.writeJsonAtomic(paths[action], {
      clientId: value.clientId, token: value.token, instanceId: context.instanceId,
      envMode: context.envMode, isolated: context.isolated
    });
    try { fs.chmodSync(paths[action], 0o600); } catch {}
  }
  return paths;
}

function removeCredentialFiles(store) {
  const paths = credentialPaths(store);
  for (const file of Object.values(paths)) {
    try {
      assertWritablePathInDir(file, store.dataDir, store.envConfig, 'api-credential-remove');
      fs.unlinkSync(file);
    } catch (err) {
      if (err?.code !== 'ENOENT') continue;
    }
  }
}

module.exports = { credentialPaths, credentialsFromRequest, isLoopbackHost, writeCredentialFiles, removeCredentialFiles };
