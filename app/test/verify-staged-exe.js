'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

// 第四阶段旁路打包产物验收。只接受本项目 release/.staging-* 下带完成标记的程序。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const STAGE_MARKER = Object.freeze({
  format: 1,
  executable: '收藏口袋-win32-x64/收藏口袋.exe'
});
const TEST_PORT_MIN = 17990;
const TEST_PORT_MAX = 18000;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

function canonicalExisting(target, label) {
  if (!target || !fs.existsSync(target)) throw new UsageError(`${label}不存在: ${target || '(空)'}`);
  try {
    return fs.realpathSync(target);
  } catch (err) {
    throw new UsageError(`${label}无法解析: ${err.message}`);
  }
}

function samePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function assertNoLinksBetween(target, stopAt) {
  let cursor = path.resolve(target);
  const boundary = path.resolve(stopAt);
  while (true) {
    if (fs.lstatSync(cursor).isSymbolicLink()) throw new UsageError(`验收路径中不允许链接: ${cursor}`);
    if (samePath(cursor, boundary)) return;
    const parent = path.dirname(cursor);
    if (parent === cursor || !path.relative(boundary, cursor) || path.relative(boundary, cursor).startsWith('..')) {
      throw new UsageError('验收程序不在允许的旁路打包目录中');
    }
    cursor = parent;
  }
}

function validateArtifact(rawExe) {
  if (!rawExe) {
    throw new UsageError('用法: npm run test:staged -- <release/.staging-*/收藏口袋-win32-x64/收藏口袋.exe>');
  }
  const workspaceRoot = path.resolve(__dirname, '..', '..');
  const releaseInput = path.join(workspaceRoot, 'release');
  if (fs.existsSync(releaseInput) && fs.lstatSync(releaseInput).isSymbolicLink()) {
    throw new UsageError('release 目录不允许是链接');
  }
  const releaseRoot = canonicalExisting(releaseInput, 'release 目录');
  const requestedExe = path.resolve(rawExe);
  const exe = canonicalExisting(requestedExe, '待验收程序');
  if (!samePath(requestedExe, exe)) throw new UsageError('待验收程序路径不允许经过链接');
  if (!fs.statSync(exe).isFile()) throw new UsageError('待验收程序必须是普通文件');
  const stageRoot = path.dirname(path.dirname(exe));
  const relativeStage = path.relative(releaseRoot, stageRoot);
  if (!/^\.staging-[^\\/]+$/.test(relativeStage)) {
    throw new UsageError('只允许验收本项目 release/.staging-<唯一名>/ 下的旁路产物');
  }
  const expectedExe = path.join(stageRoot, ...STAGE_MARKER.executable.split('/'));
  if (!samePath(exe, expectedExe) || path.basename(exe) !== '收藏口袋.exe') {
    throw new UsageError('程序位置必须严格匹配旁路产物中的收藏口袋.exe');
  }
  assertNoLinksBetween(exe, releaseRoot);
  const markerFile = path.join(stageRoot, 'stage-ready.json');
  const markerPath = canonicalExisting(markerFile, 'stage-ready.json');
  if (!samePath(markerFile, markerPath)) throw new UsageError('stage-ready.json 路径不允许经过链接');
  if (!fs.statSync(markerPath).isFile()) throw new UsageError('stage-ready.json 必须是普通文件');
  assertNoLinksBetween(markerPath, releaseRoot);
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch (err) {
    throw new UsageError(`stage-ready.json 无法读取: ${err.message}`);
  }
  if (marker?.format !== STAGE_MARKER.format || marker.executable !== STAGE_MARKER.executable) {
    throw new UsageError('stage-ready.json 内容与第四阶段约定不符');
  }
  return { exe, stageRoot, workspaceRoot };
}

function requestJson(port, pathname, { method = 'GET', body, instanceId, credentials } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      hostname: '127.0.0.1', port, path: pathname, method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        ...(instanceId ? { 'X-Pocket-Test-Instance': instanceId } : {}),
        ...(credentials ? require('../scripts/test-sandbox').testCredentialHeaders(credentials) : {})
      }
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: res.statusCode, value: raw ? JSON.parse(raw) : null }); }
        catch (err) { reject(new Error(`本地接口返回了无法解析的内容 (${pathname}): ${err.message}`)); }
      });
    });
    req.setTimeout(12000, () => req.destroy(new Error('loopback timeout')));
    req.once('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function readEndpoint(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch { return null; }
}

async function waitForEndpoint(endpointFile, child, expectedDataDir, startedAfter) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`旁路程序提前退出，退出码 ${child.exitCode}`);
    const endpoint = readEndpoint(endpointFile);
    if (endpoint && endpoint.pid === child.pid && endpoint.service === 'favorite-pocket-desktop' &&
        endpoint.isolated === true && endpoint.envMode === 'test' &&
        samePath(endpoint.dataDir, expectedDataDir) &&
        Number.isInteger(endpoint.port) && endpoint.port >= TEST_PORT_MIN && endpoint.port <= TEST_PORT_MAX &&
        Date.parse(endpoint.startedAt) >= startedAfter) {
      let readCredentials = null;
      let ingestCredentials = null;
      try {
        const sandbox = require('../scripts/test-sandbox');
        readCredentials = sandbox.readTestCredentials(expectedDataDir, 'read', endpoint, 'test');
        ingestCredentials = sandbox.readTestCredentials(expectedDataDir, 'ingest', endpoint, 'test');
      } catch {}
      const health = readCredentials
        ? await requestJson(endpoint.port, '/api/health', { credentials: readCredentials }).catch(() => null)
        : null;
      if (health?.status === 200 && health.value?.pid === child.pid &&
          health.value?.instanceId === endpoint.instanceId && health.value?.isolated === true &&
          health.value?.envMode === 'test' && samePath(health.value?.dataDir, expectedDataDir)) {
        return { endpoint, health: health.value, credentials: { read: readCredentials, ingest: ingestCredentials } };
      }
    }
    await delay(120);
  }
  throw new Error('未能在限定时间内确认旁路程序的独立实例身份');
}

function sanitizedEnvironment(testRoot, dataDir, profileDir) {
  return {
    ...require('../scripts/test-sandbox').childEnvironment(testRoot),
    POCKET_HEADLESS_TEST: '1',
    POCKET_TEST_DATA_DIR: dataDir,
    POCKET_TEST_USER_DATA_DIR: profileDir,
    NO_PROXY: '127.0.0.1,localhost,::1',
    HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: ''
  };
}

function startArtifact(exe, env, profileDir) {
  const child = spawn(exe, [
    `--user-data-dir=${profileDir}`,
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--no-proxy-server'
  ], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  const collect = chunk => { logs = (logs + chunk.toString()).slice(-12000); };
  child.on('error', err => collect(err.message));
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  return { child, logs: () => logs };
}

async function stopVerifiedInstance(run, identity) {
  if (run.child.exitCode !== null) return;
  if (identity?.endpoint?.pid !== run.child.pid) throw new Error('拒绝退出未核实身份的进程');
  const response = await requestJson(identity.endpoint.port, '/api/dev/shutdown', { method: 'POST', instanceId:identity.endpoint.instanceId });
  assert.equal(response.status, 200, '测试实例应接受正常退出请求');
  assert.equal(response.value.pid, run.child.pid);
  if (run.child.exitCode === null) {
    await new Promise((resolve,reject) => {
      const timeout = setTimeout(() => reject(new Error('测试实例未在正常退出请求后结束')), 6000);
      run.child.once('exit', () => { clearTimeout(timeout); resolve(); });
    });
  }
  assert.equal(run.child.exitCode, 0, '验收程序应正常退出');
}

async function runOnce(artifact, testRoot, dataDir, profileDir, action) {
  const env = sanitizedEnvironment(testRoot, dataDir, profileDir);
  for (const dir of [profileDir, env.APPDATA, env.LOCALAPPDATA, env.TEMP]) fs.mkdirSync(dir, { recursive: true });
  const startedAfter = Date.now() - 1000;
  const run = startArtifact(artifact.exe, env, profileDir);
  let identity = null;
  try {
    identity = await waitForEndpoint(path.join(dataDir, 'endpoint.json'), run.child, dataDir, startedAfter);
    const inspect = await requestJson(identity.endpoint.port, '/api/dev/runtime-inspect');
    assert.equal(inspect.status, 200);
    assert.equal(inspect.value.pid, run.child.pid);
    assert.equal(inspect.value.isolated, true);
    assert.equal(inspect.value.envMode, 'test');
    assert.equal(inspect.value.listenPort, identity.endpoint.port);
    assert(samePath(inspect.value.dataDir, dataDir));
    assert(samePath(inspect.value.userDataPath, profileDir));
    assert(samePath(inspect.value.sessionDataPath, path.join(profileDir, 'session')));
    assert.match(String(inspect.value.windowTitle), /自动测试隔离版/);
    assert.match(String(inspect.value.domInspect?.badgeText), /自动测试隔离版/);
    assert.match(String(inspect.value.domInspect?.docTitle), /收藏口袋/);
    const result = await action(identity.endpoint.port, identity, inspect.value);
    await stopVerifiedInstance(run, identity);
    return result;
  } catch (err) {
    err.message += `\n旁路程序日志:\n${run.logs() || '(无输出)'}`;
    if (run.child.exitCode === null) run.child.kill();
    throw err;
  }
}

async function verifyArtifact(artifact) {
  const tempBase = canonicalExisting(os.tmpdir(), '系统临时目录');
  const testRoot = fs.mkdtempSync(path.join(tempBase, 'pocket-test-staged-exe-'));
  const dataDir = path.join(testRoot, 'pocket-test-data');
  const profileDir = path.join(testRoot, 'pocket-test-profile');
  assert.equal(path.dirname(testRoot), tempBase);
  assert.match(path.basename(testRoot), /^pocket-test-staged-exe-/);
  fs.mkdirSync(dataDir);
  const original = [{ id: 'seed', kind: 'note', title: '旁路程序启动前的模拟任务', note: { text: '初始模拟笔记' }, points: [] }];
  fs.writeFileSync(path.join(dataDir, 'tasks.json'), JSON.stringify(original), 'utf8');
  let createdId = '';
  try {
    const first = await runOnce(artifact, testRoot, dataDir, profileDir, async (port, identity) => {
      assert.equal(identity.health.total, 1);
      const denied = await requestJson(port, '/api/dev/runtime-inspect?uiAction=pick-image-and-create');
      assert.equal(denied.status, 403, '普通查看不能触发新增任务');
      const action = { method:'POST', instanceId:identity.endpoint.instanceId };
      const image = await requestJson(port, '/api/dev/runtime-inspect?uiAction=pick-image-and-create', action);
      assert.equal(image.status, 200);
      assert.equal(image.value.domInspect?.uiActionResult?.previewReady, true);
      assert(image.value.domInspect?.uiActionResult?.createdTaskId);
      assert.equal(image.value.domInspect?.imgLoaded, true);
      assert(image.value.domInspect?.imgNaturalWidth > 0);
      assert.equal(image.value.domInspect?.lightboxOpened, true);
      const created = await requestJson(port, '/api/tasks', {
        method: 'POST', credentials: identity.credentials.ingest,
        body: { kind: 'note', title: '旁路程序新增的模拟任务', summarize: false }
      });
      assert.equal(created.status, 201);
      assert.equal(created.value.ingestedCount, 1);
      assert.deepEqual(Object.keys(created.value.items[0]).sort(), ['index', 'status', 'summary']);
      const list = await requestJson(port, '/api/tasks', { credentials: identity.credentials.read });
      createdId = list.value.tasks.find(item => item.title === '旁路程序新增的模拟任务')?.id || '';
      assert(createdId, '授权读取应能核对脱敏回执对应的新任务');
      const deniedPatch = await requestJson(port, `/api/tasks/${encodeURIComponent(createdId)}`, {
        method: 'PATCH', credentials: identity.credentials.read, body: { note: '外部接口不应保存笔记' }
      });
      assert.equal(deniedPatch.status, 403, '候选程序不得重新开放外部管理写接口');
      const selected = await requestJson(port, `/api/dev/runtime-inspect?selectId=${encodeURIComponent(createdId)}`, action);
      assert.equal(selected.status, 200);
      assert.match(String(selected.value.domInspect?.displayedEndpointText), new RegExp(String(port)));
      return { imageTaskId: image.value.domInspect.uiActionResult.createdTaskId, port };
    });
    const second = await runOnce(artifact, testRoot, dataDir, profileDir, async (port, identity) => {
      const tasks = await requestJson(port, '/api/tasks', { credentials: identity.credentials.read });
      assert.equal(tasks.status, 200);
      assert.equal(tasks.value.tasks.find(item => item.id === 'seed')?.note?.text, '初始模拟笔记');
      const noteTask = tasks.value.tasks.find(item => item.id === createdId);
      assert(noteTask, '重启后应保留新建任务');
      assert.equal(noteTask.note, null, '被拒绝的外部 PATCH 不得写入笔记');
      const imageTask = tasks.value.tasks.find(item => item.id === first.imageTaskId);
      assert(imageTask, '重启后应保留界面创建的模拟图片任务');
      assert(imageTask.imageUrl || imageTask.imageUrls?.length, '模拟图片任务应保留本地图片');
      const view = await requestJson(port, '/api/dev/runtime-inspect?selectId=' + encodeURIComponent(first.imageTaskId), {
        method:'POST', instanceId:identity.endpoint.instanceId
      });
      assert.equal(view.value.domInspect?.imgLoaded, true, '重启后必须能重新显示模拟图片');
      assert(view.value.domInspect.imgNaturalWidth > 0);
      return { total: tasks.value.total, port };
    });
    assert.equal(second.total, 3, '含初始记录、图片和新笔记，不能多出重复任务');
    console.log('[PASS] 旁路打包程序通过隔离启动、窗口、图片、受限创建、管理接口拒绝和重启持久化验收');
    console.log(JSON.stringify({ executable: artifact.exe, firstPort: first.port, secondPort: second.port, totalAfterRestart: second.total }, null, 2));
  } finally {
    if (samePath(path.dirname(testRoot), tempBase) && /^pocket-test-staged-exe-/.test(path.basename(testRoot))) {
      fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
  }
}

(async () => {
  try {
    const artifact = validateArtifact(process.argv[2]);
    await verifyArtifact(artifact);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`[STAGED-EXE-REJECTED] ${err.message}`);
      process.exitCode = 2;
    } else {
      console.error(`[STAGED-EXE-FAIL] ${err.stack || err}`);
      process.exitCode = 1;
    }
  }
})();
