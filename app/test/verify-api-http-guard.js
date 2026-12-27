'use strict';
require('../scripts/test-sandbox').assertTestSandbox();
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { LocalAgentServer } = require('../src/main/server');

function request(port, method, route, { headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: route, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
        json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
const auth = value => ({ authorization: `Bearer ${value.token}`, 'x-pocket-client': value.clientId });

function makeStore(root, readOnly = false) {
  const envConfig = { envMode: 'test', isolated: true, dataDir: root, dataReadOnly: readOnly,
    instanceId: `guard-${path.basename(root)}`, portRange: { min: 17990, max: 18000 } };
  const store = { dataDir: root, envConfig, endpointFile: path.join(root, 'endpoint.json'),
    inboxDir: path.join(root, 'inbox'), processedDir: path.join(root, 'inbox', 'processed'),
    tasksFile: path.join(root, 'tasks.json'), settings: { port: 17990 }, readOnly, tasks: [],
    getProtectionStatus: () => ({ readOnly: store.readOnly, code: store.readOnly ? 'STORE_READ_ONLY' : '', message: store.readOnly ? 'read only' : '' }),
    getSnapshot: () => ({ today: '2026-12-26', total: 3, remaining: 2, doneCount: 1,
      overdueCount: 0, tasks: [], protection: { readOnly: store.readOnly } }),
    writeJsonAtomic(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); },
    assertWritable() { if (store.readOnly) throw Object.assign(new Error('read only'), { code: 'STORE_READ_ONLY' }); }
  };
  return store;
}

async function main() {
  const roots = ['pocket-http-guard-', 'pocket-http-guard-ro-', 'pocket-http-guard-fail-']
    .map(prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  let server, roServer, failServer;
  try {
    const store = makeStore(roots[0]);
    const delivered = [];
    const restricted = { async post(credentials, payload) { delivered.push({ credentials, payload });
      return { ok: true, statusCode: 201, items: [], ingestedCount: 1 }; }, resume() {}, stop() {}, scanInbox() {} };
    let shutdownRequested = false;
    server = new LocalAgentServer({ store, envConfig: store.envConfig, restrictedIngest: restricted,
      getAiStatus: () => ({ connected: true }), onInspectRuntime: async () => ({ testOnly: true }),
      onRequestShutdown: () => { shutdownRequested = true; } });
    const endpoint = await server.start();
    const ingestPath = path.join(roots[0], 'api-ingest.json');
    const readPath = path.join(roots[0], 'api-read.json');
    const ingest = JSON.parse(fs.readFileSync(ingestPath, 'utf8'));
    const read = JSON.parse(fs.readFileSync(readPath, 'utf8'));
    const endpointText = fs.readFileSync(store.endpointFile, 'utf8');
    assert.equal(endpointText.includes(ingest.token) || endpointText.includes(read.token), false);

    const anonymous = await request(endpoint.port, 'GET', '/api/health');
    assert.deepEqual(Object.keys(anonymous.json).sort(), ['authorizationRequired', 'envMode', 'isolated', 'ok', 'port', 'readOnly', 'service'].sort());
    assert.equal(anonymous.headers['access-control-allow-origin'], undefined);
    assert.equal((await request(endpoint.port, 'GET', '/api/health', { headers: { host: `evil:${endpoint.port}` } })).status, 400);
    assert.equal((await request(endpoint.port, 'OPTIONS', '/api/tasks')).status, 403);
    assert.equal((await request(endpoint.port, 'GET', '/api/tasks', { headers: { ...auth(read), origin: 'null' } })).status, 403);
    assert.equal((await request(endpoint.port, 'GET', '/api/tasks')).status, 401);
    assert.equal((await request(endpoint.port, 'GET', '/api/tasks', { headers: auth(ingest) })).status, 403);
    assert.equal((await request(endpoint.port, 'GET', '/api/tasks', { headers: auth(read) })).status, 200);
    const ingestHealth = await request(endpoint.port, 'GET', '/api/health', { headers: auth(ingest) });
    assert.equal(ingestHealth.json.instanceId, endpoint.instanceId);
    assert.equal(ingestHealth.json.pid, process.pid);
    assert.equal(ingestHealth.json.dataDir, roots[0]);
    assert.equal(ingestHealth.json.total, undefined);
    const readHealth = await request(endpoint.port, 'GET', '/api/health', { headers: auth(read) });
    assert.equal(readHealth.json.pid, process.pid);
    assert.equal(readHealth.json.total, 3);

    const payload = { tasks: [{ title: 'offline' }] };
    assert.equal((await request(endpoint.port, 'POST', '/api/tasks', { headers: auth(read), body: JSON.stringify(payload) })).status, 403);
    assert.equal((await request(endpoint.port, 'POST', '/api/tasks', { headers: auth(ingest), body: JSON.stringify(payload) })).status, 201);
    assert.deepEqual(delivered[0].payload, payload);
    assert.equal((await request(endpoint.port, 'POST', '/api/sync-douyin-favorites', { headers: auth(ingest) })).status, 403);
    assert.equal((await request(endpoint.port, 'GET', '/api/dev/runtime-inspect')).json.testOnly, true);
    assert.equal((await request(endpoint.port, 'POST', '/api/dev/runtime-inspect?uiAction=x')).status, 403);
    assert.equal((await request(endpoint.port, 'POST', '/api/dev/shutdown', {
      headers: { 'x-pocket-test-instance': endpoint.instanceId }
    })).status, 200);
    server.renewApiCredentials();
    const renewedRead = JSON.parse(fs.readFileSync(readPath, 'utf8'));
    assert.equal((await request(endpoint.port, 'GET', '/api/tasks', { headers: auth(read) })).status, 401);
    assert.equal((await request(endpoint.port, 'GET', '/api/tasks', { headers: auth(renewedRead) })).status, 200);

    const roStore = makeStore(roots[1], true);
    roServer = new LocalAgentServer({ store: roStore, envConfig: roStore.envConfig, restrictedIngest: restricted });
    const roEndpoint = await roServer.start();
    assert.equal(fs.existsSync(path.join(roots[1], 'api-ingest.json')), false);
    const processCredential = roServer.issueTestCredentialsForProcess('ingest');
    const roWrite = await request(roEndpoint.port, 'POST', '/api/tasks', { headers: auth(processCredential), body: '{}' });
    assert.equal(roWrite.status, 423);

    const failStore = makeStore(roots[2]);
    const normalWrite = failStore.writeJsonAtomic;
    failStore.writeJsonAtomic = (file, value) => {
      if (file === failStore.endpointFile) {
        failStore.readOnly = true;
        throw Object.assign(new Error('simulated endpoint failure'), { code: 'STORE_READ_ONLY' });
      }
      normalWrite.call(failStore, file, value);
    };
    failServer = new LocalAgentServer({ store: failStore, envConfig: failStore.envConfig, restrictedIngest: restricted });
    const failEndpoint = await failServer.start();
    assert.equal(failStore.readOnly, true);
    assert.equal(fs.existsSync(path.join(roots[2], 'api-ingest.json')), false);
    const failCredential = failServer.issueTestCredentialsForProcess('ingest');
    assert.equal((await request(failEndpoint.port, 'POST', '/api/tasks', {
      headers: auth(failCredential), body: '{}'
    })).status, 423);
    await server.stop(); server = null;
    assert.equal(fs.existsSync(ingestPath) || fs.existsSync(readPath), false);
    console.log('PASS HTTP auth: anonymous, host, origin, scope, identity, renewal, read-only, cleanup');
  } finally {
    if (server) await server.stop();
    if (roServer) await roServer.stop();
    if (failServer) await failServer.stop();
    for (const dir of roots) if (path.dirname(dir) === os.tmpdir() && path.basename(dir).startsWith('pocket-http-guard-')) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
require('node:test')('本机 HTTP 鉴权、续期、只读降级和停止清理', main);
