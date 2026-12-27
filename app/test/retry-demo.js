'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TASK_ID = 'retry-demo-task';
const ROOT_PREFIX = 'pocket-test-retry-demo-';
const CHILD_FLAG = 'POCKET_RETRY_DEMO_CHILD';
const ROOT_ENV = 'POCKET_RETRY_DEMO_ROOT';
const PROOF_ENV = 'POCKET_RETRY_DEMO_PROOF';
const STAGE_ENV = 'POCKET_RETRY_DEMO_STAGE';
const RESULT_PREFIX = 'RETRY_DEMO_STAGE_JSON:';
const FINAL_PREFIX = '演示结果JSON:';

function isPathInside(candidate, root, allowEqual = false) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return (allowEqual && relative === '') || (relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative));
}

function assertOwnedTempRoot(root, proof) {
  const resolved = path.resolve(root || '');
  assert.ok(isPathInside(resolved, process.env.POCKET_TEST_SANDBOX));
  assert.ok(path.basename(resolved).startsWith(ROOT_PREFIX), '演示目录名称不符合固定前缀');
  const marker = JSON.parse(fs.readFileSync(path.join(resolved, '.retry-demo-owner.json'), 'utf8'));
  assert.equal(marker.proof, proof, '演示目录所有权标记不匹配');
  return resolved;
}

function assertSandboxEnvironment(root) {
  const sandbox = path.join(root, 'host-sandbox');
  const expected = {
    HOME: sandbox,
    USERPROFILE: sandbox,
    APPDATA: path.join(sandbox, 'appdata'),
    LOCALAPPDATA: path.join(sandbox, 'localappdata'),
    TEMP: path.join(sandbox, 'temp'),
    TMP: path.join(sandbox, 'temp')
  };
  for (const [name, value] of Object.entries(expected)) {
    assert.equal(path.resolve(process.env[name] || ''), path.resolve(value), `${name} 必须绑定演示沙箱`);
  }
  assert.equal(process.env.POCKET_ISOLATED_MODE, '1', '子进程必须启用隔离模式');
  assert.equal(process.env.POCKET_ENV, 'test', '子进程必须使用测试环境');
  const forbidden = Object.keys(process.env).filter(name =>
    /(?:API_?KEY|ACCESS_?TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|PROXY)/i.test(name)
  );
  assert.deepEqual(forbidden, [], `子进程不得继承主机密钥或代理变量：${forbidden.join(', ')}`);
}

function createStore(root) {
  const envConfig = {
    envMode: 'test',
    isolated: true,
    dataDir: root,
    dataReadOnly: false,
    auditEvents: []
  };
  const { PocketStore } = require('../src/main/store');
  return { envConfig, store: new PocketStore(root, { envConfig }) };
}

function createIsolatedEngine(root, store, envConfig) {
  const appRoot = path.resolve(__dirname, '..');
  const probes = [];
  const originalExistsSync = fs.existsSync;
  const originalReadFileSync = fs.readFileSync;
  fs.existsSync = function monitoredExistsSync(target, ...args) {
    if (typeof target === 'string' && path.isAbsolute(target)) probes.push(path.resolve(target));
    return originalExistsSync.call(this, target, ...args);
  };
  fs.readFileSync = function monitoredReadFileSync(target, ...args) {
    if (typeof target === 'string' && path.isAbsolute(target)) probes.push(path.resolve(target));
    return originalReadFileSync.call(this, target, ...args);
  };
  let engine;
  try {
    const { PocketAiEngine } = require('../src/main/ai-engine');
    engine = new PocketAiEngine({
      store,
      envConfig,
      mockTranscriber: makeOfflineTranscriber(root)
    });
  } finally {
    fs.existsSync = originalExistsSync;
    fs.readFileSync = originalReadFileSync;
  }
  assert.equal(engine.isIsolated(), true, '真实引擎必须始终保持隔离态');
  const outsideProbes = probes.filter(item =>
    !isPathInside(item, root, true) && !isPathInside(item, appRoot, true)
  );
  assert.deepEqual(outsideProbes, [], `引擎加载或构造探测了沙箱与项目源码外路径：${outsideProbes.join(', ')}`);
  return { engine, probeCount: probes.length, outsideProbeCount: outsideProbes.length };
}

function readCallCount(root) {
  const file = path.join(root, 'offline-transcriber-calls.json');
  if (!fs.existsSync(file)) return 0;
  return JSON.parse(fs.readFileSync(file, 'utf8')).count;
}

function makeOfflineTranscriber(root) {
  return async () => {
    const count = readCallCount(root) + 1;
    fs.writeFileSync(
      path.join(root, 'offline-transcriber-calls.json'),
      JSON.stringify({ count }, null, 2),
      'utf8'
    );
    return {
      transcript: '',
      reason: '离线模拟：转写暂时失败',
      errorCode: 'TRANSCRIPTION_IDLE_TIMEOUT',
      retryable: true
    };
  };
}

async function drainQueued(engine, ids, options) {
  engine.running = true;
  engine.enqueueSummarize(ids, options);
  assert.equal(engine.queue.length, ids.length, '任务必须真实进入产品队列');
  engine.running = false;
  await engine.drainQueue();
}

function createSimulatedEligibilityInput() {
  return {
    autoSummarize: true,
    hasAsrKey: true,
    isolated: false,
    readOnly: false
  };
}

async function runChildStage() {
  const root = assertOwnedTempRoot(process.env[ROOT_ENV], process.env[PROOF_ENV]);
  assertSandboxEnvironment(root);
  const stage = Number(process.env[STAGE_ENV]);
  assert.ok([1, 2, 3].includes(stage), '只允许三个固定演示阶段');

  const { envConfig, store } = createStore(root);
  const { engine, probeCount, outsideProbeCount } = createIsolatedEngine(root, store, envConfig);
  const { selectStartupRetryTaskIds } = require('../src/main/transcription-retry');
  const simulatedEligibilityInput = createSimulatedEligibilityInput();
  let selected = [];

  if (stage === 1) {
    store.tasks = [{
      id: TASK_ID,
      kind: 'video',
      title: '离线模拟转写任务',
      videoUrl: 'https://test.invalid/retry-demo',
      aiStatus: 'idle',
      note: { text: '演示前的原始记录' },
      done: false,
      createdAt: Date.now()
    }];
    store.persistTasks();
    await drainQueued(engine, [TASK_ID], { deep: true });
  } else {
    selected = selectStartupRetryTaskIds(store.tasks, simulatedEligibilityInput);
    if (stage === 2) {
      assert.deepEqual(selected, [TASK_ID], '首次重启必须选择 1 条补试任务');
      await drainQueued(engine, selected, { startupRetry: () => simulatedEligibilityInput });
    } else {
      assert.deepEqual(selected, [], '二次重启不得再次选择已耗尽补试的任务');
    }
  }

  const reopened = createStore(root).store;
  const task = reopened.tasks.find(item => item.id === TASK_ID);
  assert.ok(task, '重开后必须读回同一条任务');
  assert.equal(task.note.text, '演示前的原始记录', '重开后必须保留原始记录');
  assert.equal(task.transcriptionErrorCode, 'TRANSCRIPTION_IDLE_TIMEOUT', '必须保存模拟失败类型');
  assert.deepEqual(reopened.loadAuthMap(), {}, '隔离演示不得回填任何主机凭据');
  assert.equal(reopened.settings.ai.asrApiKey, '', '隔离演示不得回填 ASR 密钥');
  assert.equal(reopened.settings.ai.customApiKey, '', '隔离演示不得回填自定义模型密钥');
  assert.equal(reopened.settings.ai.proxyUrl, '', '隔离演示不得回填主机代理');
  const persisted = JSON.stringify({ tasks: reopened.tasks, settings: reopened.settings, auth: reopened.loadAuthMap() });
  for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) {
    assert.equal(persisted.includes(process.env[name]), false, `持久化内容不得包含 ${name} 路径`);
  }

  const result = {
    stage,
    pid: process.pid,
    selected: selected.length,
    calls: readCallCount(root),
    retryCount: task.transcriptionAutoRetryCount || 0,
    note: task.note.text,
    engineIsolated: engine.isIsolated(),
    engineProbeCount: probeCount,
    outsideProbeCount,
    credentialsEmpty: Object.keys(reopened.loadAuthMap()).length === 0
  };
  console.log(`${RESULT_PREFIX}${JSON.stringify(result)}`);
}

function buildChildEnvironment(root, proof, stage) {
  const sandbox = path.join(root, 'host-sandbox');
  for (const dir of [sandbox, path.join(sandbox, 'appdata'), path.join(sandbox, 'localappdata'), path.join(sandbox, 'temp')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return {
    ...require('../scripts/test-sandbox').childEnvironment(sandbox, path.join(sandbox, 'temp')),
    [CHILD_FLAG]: '1',
    [ROOT_ENV]: root,
    [PROOF_ENV]: proof,
    [STAGE_ENV]: String(stage)
  };
}

function runStage(root, proof, stage) {
  const child = spawnSync(process.execPath, [__filename], {
    cwd: __dirname,
    encoding: 'utf8',
    timeout: 10000,
    maxBuffer: 1024 * 1024,
    env: buildChildEnvironment(root, proof, stage)
  });
  if (child.error) throw child.error;
  assert.equal(child.signal, null, `第 ${stage} 个进程不得超时或被终止`);
  assert.equal(child.status, 0, `第 ${stage} 个进程失败：\n${child.stderr || child.stdout}`);
  const line = child.stdout.split(/\r?\n/).find(item => item.startsWith(RESULT_PREFIX));
  assert.ok(line, `第 ${stage} 个进程没有给出结构化结果，禁止空跑假绿`);
  const result = JSON.parse(line.slice(RESULT_PREFIX.length));
  const descriptions = {
    1: '首次转写失败',
    2: '首次重启选中 1 条补试任务，补试再次失败',
    3: '二次重启选中 0 条任务，没有再次补试'
  };
  console.log(`第 ${stage} 个独立 Node 进程（PID ${result.pid}）：${descriptions[stage]}；实际调用累计 ${result.calls} 次，补试计数 ${result.retryCount}。`);
  return result;
}

function runDemo() {
  assert.equal(process.argv.length, 2, '本演示不接受路径或其他命令行参数');
  const systemTemp = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(systemTemp, ROOT_PREFIX));
  assert.ok(isPathInside(root, systemTemp), '演示目录必须新建在系统临时目录内');
  const proof = randomUUID();
  fs.writeFileSync(path.join(root, '.retry-demo-owner.json'), JSON.stringify({ proof }), 'utf8');

  console.log('这是离线模拟演示：不会启动 Electron、Python、真实账号、API 或转写子进程。');
  console.log('演示只在新建的系统临时目录运行；产品的实际隔离环境变量和拦截逻辑没有修改。');
  try {
    const results = [1, 2, 3].map(stage => runStage(root, proof, stage));
    assert.deepEqual(results.map(item => item.calls), [1, 2, 2], '实际调用累计次数必须是 1 → 2 → 2');
    assert.deepEqual(results.map(item => item.retryCount), [0, 1, 1], '补试计数必须是 0 → 1 → 1');
    assert.deepEqual(results.map(item => item.selected), [0, 1, 0], '重启选择数必须是 0 → 1 → 0');
    assert.equal(new Set(results.map(item => item.pid)).size, 3, '三个阶段必须由三个不同的 Node 进程执行');

    const finalResult = {
      simulated: true,
      childPids: results.map(item => item.pid),
      callsByStage: results.map(item => item.calls),
      retryCountByStage: results.map(item => item.retryCount),
      selectedByStage: results.map(item => item.selected),
      notePreserved: results.every(item => item.note === '演示前的原始记录'),
      safetyChecksPassed: results.every(item =>
        item.engineIsolated === true
        && item.outsideProbeCount === 0
        && item.credentialsEmpty === true
      )
    };
    console.log('安全断言通过：三个真实引擎均保持隔离，未探测临时目录与项目源码以外路径，未回填主机凭据。');
    console.log('演示通过：首次失败 1 次；首次重启补试后累计 2 次；二次重启没有再调用，仍为 2 次。');
    console.log(`${FINAL_PREFIX}${JSON.stringify(finalResult)}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (process.env[CHILD_FLAG] === '1') {
  runChildStage().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  runDemo();
}
