'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');

const marker = '.pocket-test-owner';
const required = 'TEST_SANDBOX_REQUIRED 请在 app 下使用 npm run test:… 或 npm test。';

function inside(root, dir) {
  if (!dir || !path.isAbsolute(dir)) return false;
  const rel = path.relative(root, fs.realpathSync(dir));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function checkOwner(root, id) {
  if (!root || !path.isAbsolute(root) || !/^pocket-test-run-[\w-]+$/.test(path.basename(root)) ||
      !id || fs.lstatSync(root).isSymbolicLink() ||
      fs.readFileSync(path.join(root, marker), 'utf8') !== id) throw new Error(required);
}

// 在测试进程内额外拦住误用 Node HTTP、fetch 或 TCP 直连。原生外壳仍做各自的身份检查。
let guarded = false;
function guardConnections() {
  if (guarded) return;
  const { Socket } = require('node:net');
  const connect = Socket.prototype.connect;
  Socket.prototype.connect = function (...args) {
    const [first, host] = Array.isArray(args[0]) ? args[0] : args;
    const target = typeof first === 'object' ? first : { host, port: first };
    const { min, max } = require('../src/main/env-config').ISOLATED_PORT_RANGE;
    const port = Number(target?.port);
    if (!['127.0.0.1', '::1'].includes(target?.host) || !Number.isInteger(port) ||
        port < min || port > max || target.path) {
      throw Object.assign(new Error('只允许连接本机隔离端口'), { code: 'TEST_NETWORK_BLOCKED' });
    }
    return connect.apply(this, args);
  };
  guarded = true;
}

function assertTestSandbox() {
  const env = process.env;
  const root = env.POCKET_TEST_SANDBOX;
  if (env.POCKET_ENV !== 'test' || env.POCKET_ISOLATED_MODE !== '1') throw new Error(required);
  checkOwner(root, env.POCKET_TEST_RUN_ID);
  const dirs = [os.homedir(), os.tmpdir(), env.HOME, env.USERPROFILE, env.APPDATA,
    env.LOCALAPPDATA, env.TEMP, env.TMP, env.TMPDIR];
  for (const key of ['POCKET_TEST_DATA_DIR', 'POCKET_TEST_USER_DATA_DIR']) {
    if (env[key]) dirs.push(env[key]);
  }
  if (!dirs.every(dir => inside(root, dir)) ||
      // 隔离窗口启动后 main.js 显式设置 NO_PROXY=* 以停用所有代理。
      Object.keys(env).some(k => !(process.versions.electron && k === 'NO_PROXY' && env[k] === '*') &&
        /^(?:NODE_OPTIONS|NODE_PATH|PI_.*|DOUYIN_.*|POCKET_(?:DATA_DIR|USER_DATA_DIR|PORT))$|(?:KEY|TOKEN|SECRET|PASSWORD|PROXY|CREDENTIALS?)$/i.test(k))) {
    throw new Error(required);
  }
  guardConnections();
}

// 不继承父进程的账号、代理、旧实例地址、测试目录、Node 预加载或 npm 配置。
function childEnvironment(home, temp = home, root = process.env.POCKET_TEST_SANDBOX, id = process.env.POCKET_TEST_RUN_ID) {
  checkOwner(root, id);
  if (!inside(root, home) || !inside(root, temp)) throw new Error(required);
  const env = {
    POCKET_ENV: 'test', POCKET_ISOLATED_MODE: '1', POCKET_TEST_SANDBOX: root, POCKET_TEST_RUN_ID: id,
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'appdata'), LOCALAPPDATA: path.join(home, 'localappdata'),
    TEMP: temp, TMP: temp, TMPDIR: temp, PYTHONIOENCODING: 'utf-8', PYTHONNOUSERSITE: '1'
  };
  for (const key of ['SystemRoot', 'WINDIR', 'SystemDrive', 'ComSpec', 'PATHEXT', 'PATH']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const dir of [env.APPDATA, env.LOCALAPPDATA]) fs.mkdirSync(dir, { recursive: true });
  return env;
}

function createTestSandbox() {
  // 展开 Windows 临时目录的 8.3 短名，让 Git 和运行时校验使用同一条真实路径。
  const temp = fs.realpathSync.native(os.tmpdir());
  if (/(?:^|[\\/])(?:data|release|backups|runtime|\.pi|\.codex)(?:[\\/]|$)/i.test(temp)) {
    throw new Error('TEST_TEMP_FORBIDDEN 临时目录位于受保护路径。');
  }
  const root = fs.mkdtempSync(path.join(temp, 'pocket-test-run-'));
  const id = randomUUID();
  fs.writeFileSync(path.join(root, marker), id, { flag: 'wx' });
  return {
    env: childEnvironment(root, root, root, id),
    cleanup() {
      checkOwner(root, id);
      if (path.dirname(fs.realpathSync(root)) !== temp) throw new Error(required);
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  };
}

function readTestCredentials(dataDir, action, endpoint, envMode) {
  const assert = require('node:assert/strict');
  assertTestSandbox();
  assert.ok(inside(process.env.POCKET_TEST_SANDBOX, dataDir));
  assert.ok(['ingest', 'read'].includes(action));
  assert.ok(['test', 'development', 'drill'].includes(envMode));
  const value = JSON.parse(fs.readFileSync(path.join(dataDir, `api-${action}.json`), 'utf8'));
  assert.equal(value.instanceId, endpoint.instanceId);
  assert.equal(value.envMode, envMode);
  assert.equal(value.isolated, true);
  assert.match(value.clientId, /^[\w.-]+$/);
  assert.match(value.token, /^[a-f0-9]{64}$/);
  return value;
}

function testCredentialHeaders(credentials) {
  return {
    Authorization: `Bearer ${credentials.token}`,
    'X-Pocket-Client': credentials.clientId
  };
}

// 只对测试进程自己启动的服务使用。只读启动不会写登记文件，此时核对同进程的启动回执。
async function verifyTestEndpoint(endpoint, dataDir, envMode, readOnly = false) {
  const assert = require('node:assert/strict');
  const { ISOLATED_PORT_RANGE } = require('../src/main/env-config');
  assertTestSandbox();
  assert.ok(inside(process.env.POCKET_TEST_SANDBOX, dataDir));
  assert.ok(['test', 'development', 'drill'].includes(envMode));
  assert.ok(endpoint.instanceId && Number.isInteger(endpoint.port));
  assert.ok(endpoint.port >= ISOLATED_PORT_RANGE.min && endpoint.port <= ISOLATED_PORT_RANGE.max);
  const url = 'http://127.0.0.1:' + endpoint.port;
  assert.equal(endpoint.url, url);
  assert.equal(endpoint.tasksEndpoint, url + '/api/tasks');
  function match(info) {
    assert.equal(info.service, 'favorite-pocket-desktop');
    assert.equal(info.pid, process.pid);
    assert.equal(info.instanceId, endpoint.instanceId);
    assert.equal(info.port, endpoint.port);
    assert.equal(info.isolated, true);
    assert.equal(info.envMode, envMode);
    assert.equal(path.relative(dataDir, info.dataDir), '');
  }
  match(endpoint);
  if (!readOnly) match(JSON.parse(fs.readFileSync(path.join(dataDir, 'endpoint.json'), 'utf8')));
  const response = await fetch(url + '/api/health', { headers: { Connection: 'close' }, redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const anonymousHealth = await response.json();
  assert.equal(anonymousHealth.ok, true);
  assert.equal(anonymousHealth.service, 'favorite-pocket-desktop');
  assert.equal(anonymousHealth.port, endpoint.port);
  assert.equal(anonymousHealth.envMode, envMode);
  assert.equal(anonymousHealth.isolated, true);
  assert.equal(anonymousHealth.authorizationRequired, true);
  for (const privateField of ['instanceId', 'pid', 'dataDir', 'total', 'ai']) {
    assert.equal(Object.hasOwn(anonymousHealth, privateField), false, `匿名健康检查不应包含 ${privateField}`);
  }
  if (readOnly) return anonymousHealth;
  const credentials = readTestCredentials(dataDir, 'read', endpoint, envMode);
  const fullResponse = await fetch(url + '/api/health', {
    headers: { ...testCredentialHeaders(credentials), Connection: 'close' }, redirect: 'error', signal: AbortSignal.timeout(5000)
  });
  assert.equal(fullResponse.status, 200);
  const fullHealth = await fullResponse.json();
  assert.equal(fullHealth.ok, true);
  match(fullHealth);
  return fullHealth;
}

module.exports = {
  assertTestSandbox,
  childEnvironment,
  createTestSandbox,
  readTestCredentials,
  testCredentialHeaders,
  verifyTestEndpoint
};
