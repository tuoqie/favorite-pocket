'use strict';

const { randomBytes, timingSafeEqual } = require('node:crypto');
const { performance } = require('node:perf_hooks');

const MANAGEMENT = new Set(['update', 'delete', 'clearCompleted', 'summarize', 'sync']);
const UNAUTHORIZED = Object.freeze({ allowed: false, code: 'UNAUTHORIZED' });
const FORBIDDEN = Object.freeze({ allowed: false, code: 'FORBIDDEN' });

function createApiAccess({ envMode, isolated, instanceId }, {
  ttlMs, now = () => performance.now(), enabledManagement = []
}) {
  if (!['development', 'test', 'drill', 'production'].includes(envMode) ||
      isolated !== (envMode !== 'production') || typeof instanceId !== 'string' || !instanceId.trim() ||
      !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || typeof now !== 'function' ||
      !Array.isArray(enabledManagement)) {
    throw new TypeError('Invalid access configuration');
  }
  const enabled = new Set(['ingest', 'read']);
  for (const action of enabledManagement) {
    if (!MANAGEMENT.has(action)) throw new TypeError('Invalid management permission');
    enabled.add(action);
  }
  const clients = new Map();
  let closed = false;

  function readTime() {
    try { return now(); } catch { return NaN; }
  }

  function grant(clientId, actions) {
    if (closed || typeof clientId !== 'string' || !clientId.trim() ||
        !Array.isArray(actions) || !actions.length) throw new TypeError('Invalid access grant');
    const grantState = { actions: new Set(actions) };
    for (const action of grantState.actions) {
      if (!enabled.has(action)) throw new TypeError('Invalid access grant');
    }
    clients.set(clientId, grantState);
    return function issue() {
      if (clients.get(clientId) !== grantState) return null;
      grantState.secret = null;
      const time = readTime();
      if (!Number.isFinite(time) || time < 0) return null;
      grantState.secret = randomBytes(32);
      grantState.expiresAt = time + ttlMs;
      return Object.defineProperty({ clientId }, 'token', { value: grantState.secret.toString('hex') });
    };
  }

  function authorize(request) {
    if (!request || request.envMode !== envMode || request.isolated !== isolated ||
        request.instanceId !== instanceId) return UNAUTHORIZED;
    if (request.origin !== undefined) return FORBIDDEN;
    const { clientId, token, action } = request;
    const current = clients.get(clientId);
    if (!current?.secret || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) ||
        !timingSafeEqual(current.secret, Buffer.from(token, 'hex'))) return UNAUTHORIZED;
    const time = readTime();
    if (!Number.isFinite(time) || time < 0 || time >= current.expiresAt) {
      current.secret = null;
      return UNAUTHORIZED;
    }
    if (!current.actions.has(action)) return FORBIDDEN;
    return { allowed: true, clientId };
  }

  return {
    grant,
    authorize,
    revoke(clientId) { clients.delete(clientId); },
    close() { closed = true; clients.clear(); }
  };
}

module.exports = { createApiAccess };
