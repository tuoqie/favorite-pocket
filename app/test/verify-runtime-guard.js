'use strict';
require('../scripts/test-sandbox').assertTestSandbox();
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

// 原样加载业务模块。虚拟进程不继承主机环境，所有文件、CLI、Python 都只记录调用。
async function observe({
  env = {}, packaged = false, config, inherited, change, summary, resource,
  publicStatus = false, customFailure = false, oauthFailure = false, oauthSuccess = false,
  storedAuth = false
}) {
  const calls = { home: 0, imported: 0, cli: 0, python: 0, cdn: 0, timers: 0 };
  const progress = [];
  const runtime = {
    env, execPath: path.resolve('virtual', 'pocket.exe'), platform: 'win32',
    versions: packaged ? { electron: 'simulated' } : {}, type: packaged ? 'browser' : undefined
  };
  const modules = {
    path, os: { homedir: () => '/virtual/home', tmpdir: () => '/virtual/tmp' },
    fs: {
      existsSync(file) {
        if (file.endsWith('fixture.txt') || file.endsWith('fixture.png')) return true;
        if (!file.includes('.pi')) return false;
        calls.home++;
        return true;
      },
      readFileSync(file) {
        if (file.endsWith('fixture.txt')) { calls.doc++; return '模拟文档'; }
        if (file.endsWith('fixture.png')) { calls.image++; return Buffer.alloc(1); }
        return '{"fixture":"offline-only"}';
      },
      writeFileSync() { calls.request++; }, unlinkSync() {},
      mkdtempSync: () => '/virtual/tmp', rmSync() {}
    },
    child_process: {
      execFile(_bin, _args, _opts, done) { calls.cli++; done(null, '{"ok":true}', ''); },
      spawn() { calls.python++; throw new Error('simulated-python'); }
    },
    electron: { app: { isPackaged: packaged } },
    string_decoder: require('node:string_decoder'),
    crypto: { randomBytes: () => Buffer.alloc(6), randomUUID: () => 'fixture-install-id' },
    http: {}, https: { get() { calls.cdn++; throw new Error('simulated-cdn'); } }, './favorite-window': {},
    './transcription-policy.json': require('../src/main/transcription-policy.json')
  };
  function load(name) {
    const file = path.resolve(__dirname, '../src/main', name + '.js');
    const entry = { exports: {} };
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
      module: entry, process: runtime, __dirname: path.dirname(file), Buffer, URL,
      AbortController, fetch: async () => ({
        ok: false, status: 401,
        text: async () => 'Authorization: Bearer sk-upstream-secret https://api-user:api-pass@fixture.invalid/v1?token=query-secret'
      }),
      setInterval() { calls.timers++; return 1; },
      require(id) {
        id = id.replace(/^node:/, '');
        assert.ok(Object.hasOwn(modules, id), '缺少离线替身 ' + id);
        return modules[id];
      }
    }, { filename: file, timeout: 2000 });
    return modules['./' + name] = entry.exports;
  }
  const policy = load('env-config');
  if (resource) return policy.checkReadableResourceInEnv(resource, config).allowed;
  const { DouyinAutoSyncManager, downloadBufferDirect } = load('douyin-sync');
  load('douyin-url');
  load('transcription-retry');
  const video = load('video-transcriber');
  const { PocketAiEngine } = load('ai-engine');
  if (packaged) {
    config = policy.resolveRuntimeEnvConfig({ isPackaged: true, execPath: runtime.execPath, env });
    if (inherited === undefined) inherited = config;
    if (change) config = change(config, env);
  }
  const store = {
    envConfig: inherited, dataDir: '/virtual/tasks', readJsonSafe: () => ({}),
    settings: {
      ai: {
        mode: 'custom-openai', provider: 'openai-codex', modelId: '', autoSummarize: true,
        proxyUrl: 'http://proxy-user:proxy-pass@127.0.0.1:7890/?token=proxy-secret',
        asrProvider: 'siliconflow', asrApiKey: 'sk-asr-secret',
        customBaseUrl: 'https://api-user:api-pass@fixture.invalid/v1?token=query-secret',
        customApiKey: 'sk-custom-secret', customModel: 'fixture-model'
      }
    },
    loadAuthMap: () => storedAuth ? { 'openai-codex': { type: 'oauth', access: 'fixture-pocket-token' } } : {},
    saveAuthMap: () => calls.imported++,
    updateSettings: patch => {
      store.settings = { ...store.settings, ...patch, ai: { ...store.settings.ai, ...(patch.ai || {}) } };
      return store.settings;
    }
  };
  const engine = new PocketAiEngine({
    store, envConfig: config, onProgress: event => progress.push(event),
    mockTranscriber: async (_, ai, __, opts) => {
    calls.transcriber = { isolated: policy.isRuntimeIsolated(opts.envConfig), key: ai.asrApiKey };
    return { missingAsrKey: true };
    }
  });
  if (publicStatus) {
    engine.models = {
      getProvider: () => ({ auth: { oauth: true } }),
      getModels: () => []
    };
    calls.status = await engine.getStatusSnapshot();
  }
  if (customFailure) {
    await assert.rejects(
      engine.callCustomOpenAI('system', 'user', [], store.settings.ai),
      err => {
        calls.customError = err.message;
        return true;
      }
    );
  }
  if (oauthFailure) {
    engine.models = {
      getProvider: () => ({ name: 'Fixture OAuth', auth: { oauth: true } }),
      login: async () => {
        throw new Error('OAuth failed token=oauth-secret https://oauth-user:oauth-pass@fixture.invalid/callback?code=secret-code');
      }
    };
    await assert.rejects(engine.startOAuthLogin('fixture-oauth'), err => {
      calls.oauthError = err.message;
      return true;
    });
    calls.oauthProgress = progress.at(-1);
  }
  if (oauthSuccess) {
    engine.models = {
      getProvider: () => ({ name: 'Fixture OAuth', auth: { oauth: true } }),
      login: async () => { calls.explicitLogin = (calls.explicitLogin || 0) + 1; }
    };
    calls.oauthResult = await engine.startOAuthLogin('fixture-oauth');
    calls.oauthProgress = progress.at(-1);
  }
  const manager = new DouyinAutoSyncManager({ store, envConfig: config });
  if (summary) {
    Object.assign(calls, { request: 0, doc: 0, image: 0 });
    store.settings = { ai: { asrApiKey: 'offline-canary' } };
    store.tasks = [
      { id: 'video', kind: 'video', videoId: '7777777777777777777', filePath: path.resolve('outside', 'fixture.txt') },
      { id: 'image', kind: 'note', imageUrl: path.resolve('outside', 'fixture.png') }
    ];
    store.applyAiSummaryResult = (_, result) => result;
    for (const task of store.tasks) assert.equal((await engine.summarizeOneTask(task.id)).aiStatus, 'error');
  }
  await manager.defaultCliRunner(['auth', 'status']);
  manager.scheduleIntervalTimer(15);
  await assert.rejects(downloadBufferDirect('https://fixture.invalid/offline.png', manager.envConfig),
    /simulated-cdn|ISOLATED_ENV_BLOCKED/);
  video.setTranscriberEnvConfig(inherited);
  try {
    const result = await video.runPythonAudioTranscribe({ envConfig: config });
    assert.equal(result.isolatedBlocked, true);
  } catch (err) {
    assert.equal(err.message, 'simulated-python');
  }
  return { ai: engine.isIsolated(), sync: manager.isIsolated(), ...calls };
}

const denied = { ai: true, sync: true, home: 0, imported: 0, cli: 0, python: 0, cdn: 0, timers: 0 };
const testEnv = { POCKET_ENV: 'test', POCKET_ISOLATED_MODE: '1' };
const fakeProd = {
  envMode: 'production', isolated: false,
  allowRealCredentials: true, allowExternalNetwork: true, allowDouyinAutoSync: true
};

test('错误或不完整的测试配置不能探测主机凭据、拉起 CLI 或启动 Python', async () => {
  for (const config of [{ envMode: 'test', isolated: false }, { envMode: 'test' }, fakeProd]) {
    assert.deepEqual(await observe({ env: testEnv, config }), denied);
  }
});

test('缺配置的 Node 和仿造的正式配置均默认隔离', async () => {
  for (const config of [null, fakeProd]) {
    assert.deepEqual(await observe({ config }), denied);
  }
  assert.deepEqual(await observe({ config: fakeProd, inherited: { isolated: true } }), denied);
});

test('模拟正式包正向对照确实走到凭据、CLI 和转写调用点', async () => {
  assert.deepEqual(await observe({ packaged: true }), {
    ai: false, sync: false, home: 0, imported: 0, cli: 1, python: 1, cdn: 1, timers: 1
  });
});

test('公开 AI 状态与失败提示不回传密钥、上游正文或 URL 凭据参数', async () => {
  const result = await observe({
    packaged: true, publicStatus: true, customFailure: true, oauthFailure: true
  });
  assert.equal(result.status.proxyUrl, 'http://127.0.0.1:7890/');
  assert.equal(result.status.customBaseUrl, 'https://fixture.invalid/v1');
  assert.equal(result.status.hasAsrKey, true);
  assert.equal(result.status.hasCustomKey, true);
  assert.match(result.customError, /自定义 AI 接口返回 HTTP 401/);
  assert.match(result.oauthError, /登录未完成/);
  assert.equal(result.oauthProgress.status, 'error');
  const exposed = JSON.stringify({
    status: result.status,
    customError: result.customError,
    oauthError: result.oauthError,
    oauthProgress: result.oauthProgress
  });
  for (const secret of [
    'proxy-user', 'proxy-pass', 'proxy-secret', 'api-user', 'api-pass', 'query-secret',
    'sk-asr-secret', 'sk-custom-secret', 'sk-upstream-secret', 'oauth-secret', 'secret-code'
  ]) {
    assert.equal(exposed.includes(secret), false, '公开状态或提示泄露了 ' + secret);
  }
});

test('取消外部登录态导入后仍使用 Pocket 自有授权并允许显式 OAuth 登录', async () => {
  const existing = await observe({ packaged: true, publicStatus: true, storedAuth: true });
  assert.equal(existing.status.providers.find(item => item.id === 'openai-codex')?.connected, true);
  assert.equal(existing.home, 0);
  assert.equal(existing.imported, 0);

  const login = await observe({ packaged: true, oauthSuccess: true });
  assert.equal(login.explicitLogin, 1);
  assert.equal(login.oauthResult.ok, true);
  assert.equal(login.oauthResult.providerId, 'fixture-oauth');
  assert.equal(login.oauthProgress.status, 'connected');
});

test('已核准的模拟正式包与存储冲突，文稿、文件、图片、转写、同步都必须服从隔离', async () => {
  const opts = { packaged: true, summary: true };
  assert.deepEqual(await observe(opts), {
    ai: false, sync: false, home: 0, imported: 0, cli: 2, python: 1, cdn: 1, timers: 1,
    doc: 1, image: 1, request: 1, transcriber: { isolated: false, key: 'offline-canary' }
  });
  assert.deepEqual(await observe({ ...opts, inherited: { envMode: 'test', isolated: true } }), {
    ...denied, doc: 0, image: 0, request: 0, transcriber: { isolated: true, key: '' }
  });
});

test('未登记的隔离配置不能指定任意读取目录，合规的临时样本仍能读取', async () => {
  const privateDir = path.resolve('virtual', 'private');
  const root = path.resolve('virtual', 'pocket-test-run-valid');
  const read = (config, env) => observe({ env, config, resource: path.join(config.dataDir, 'sample.txt') });
  const sample = { isolated: true, envMode: 'test', dataDir: path.join(root, 'pocket-test-good') };
  assert.equal(await read(sample, { ...testEnv, POCKET_TEST_SANDBOX: root }), true);
  assert.equal(await read({ ...sample, dataDir: path.resolve('/virtual/tmp/pocket-test-last-run') }), false);
  assert.equal(await read({ isolated: true, dataDir: privateDir }), false);
  assert.equal(await read({ isolated: true, dataDir: privateDir, envMode: 'test' }), false);
});

test('已解析的正式配置遇隔离标志、能力关闭或被复制后不再放行', async () => {
  for (const change of [
    (cfg, env) => { env.POCKET_ISOLATED_MODE = '1'; return cfg; },
    (cfg, env) => { env.POCKET_ENV = 'drill'; return cfg; },
    cfg => { cfg.allowRealCredentials = false; return cfg; },
    cfg => { cfg.allowExternalNetwork = false; return cfg; },
    cfg => ({ ...cfg })
  ]) {
    assert.deepEqual(await observe({ packaged: true, change }), denied);
  }
});

test('存储初始化先核对目录和隔离配置，错误配置不建文件，正常笔记仍能重开', t => {
  const { PocketStore } = require('../src/main/store');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pocket-test-store-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const envConfig = { envMode: 'test', isolated: true, dataDir };
  for (const bad of [null, { ...envConfig, isolated: false }, { ...envConfig, dataDir: root }]) {
    assert.throws(() => new PocketStore(dataDir, { envConfig: bad }), { code: 'ENV_STORE_UNSAFE' });
    assert.equal(fs.existsSync(dataDir), false);
  }
  const store = new PocketStore(dataDir, { envConfig });
  store.tasks = [{ id: 'safe', title: '模拟任务', note: { text: '只保留这条模拟笔记' } }];
  store.persistTasks();
  assert.equal(new PocketStore(dataDir, { envConfig }).tasks[0].note.text, '只保留这条模拟笔记');
});
