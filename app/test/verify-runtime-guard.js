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
  storedAuth = false, codex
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
      realpathSync: file => file, mkdirSync() {}, readdirSync: () => [],
      lstatSync: () => ({ isDirectory: () => true }),
      mkdtempSync: prefix => prefix + 'abc123', rmSync() {}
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
      AbortController, AbortSignal, fetch: codex?.fetch || (async () => ({
        ok: false, status: 401,
        text: async () => 'Authorization: Bearer sk-upstream-secret https://api-user:api-pass@fixture.invalid/v1?token=query-secret'
      })),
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
  load('codex-models');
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
  if (codex) return codex.run(engine, store);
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

test('Codex 自动选项显示真实候选，隔离预览不读取订阅也不发起请求', async () => {
  const { PocketAiEngine } = require('../src/main/ai-engine');
  const store = { settings: { ai: { provider: 'openai-codex', mode: 'pi-oauth' } }, loadAuthMap: () => ({}) };
  const engine = new PocketAiEngine({ store });
  const status = await engine.getStatusSnapshot();
  const codex = status.providers.find(p => p.id === 'openai-codex');
  assert.ok(codex.models.length);
  assert.ok(codex.models.some(m => m.id === codex.recommendedModel), '推荐模型不在实际候选列表中');
  assert.equal(status.isolatedMode, true);
  assert.equal((await engine.refreshCodexModels()).ok, false);
});

const nextId = 'gpt-6.3-astra';
const oldId = 'gpt-6.2-astra';
const entry = (slug, priority = 1) => ({
  slug, visibility: 'list', display_name: slug, input_modalities: ['text', 'image'], priority
});

// 真实 SDK + 模拟打包进程，授权仅在内存中，目录与总结均不向外发包。
async function withCatalog(fetch, check) {
  const { registerLazyOAuthFlows } = await import('@earendil-works/pi-ai/lazy-oauth');
  const { builtinModels } = await import('@earendil-works/pi-ai/providers/all');
  registerLazyOAuthFlows();
  return observe({ packaged: true, codex: { fetch, async run(engine, store) {
    const payload = { 'https://api.openai.com/auth': { chatgpt_account_id: 'sample-account' } };
    const access = 'sample.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.sample';
    const auth = { type: 'oauth', accountId: 'sample-account', access, expires: Date.now() + 3600000 };
    let credentials = { 'openai-codex': auth };
    store.loadAuthMap = () => ({ ...credentials });
    store.saveAuthMap = map => { credentials = map; };
    store.settings.ai = { mode: 'pi-oauth', provider: 'openai-codex', modelId: oldId };
    store.tasks = [{ id: 'task', title: '试用摘要', kind: 'text', rawText: '模拟文字' }];
    store.applyAiSummaryResult = (_, patch) => Object.assign(store.tasks[0], patch);
    engine.models = builtinModels({ credentials: engine.credStore });
    return check(engine, store, auth);
  } } });
}

test('Codex 读取账号目录，超过 12 项仍显示新模型，保留原来的选择', async () => {
  const requests = [];
  const models = [entry(oldId), ...Array.from({length: 12}, (_, i) => entry('sample-' + i)), entry(nextId, 0),
    entry(nextId), { ...entry('hidden'), visibility: 'hide' }, entry('../invalid'), null];
  await withCatalog(async (url, options) => {
    requests.push({ url: new URL(url), options });
    return Response.json({ models });
  }, async (engine, store, auth) => {
    await engine.getStatusSnapshot();
    assert.equal(requests.length, 0, '启动只应读取本地状态');
    const refresh = await engine.refreshCodexModels();
    assert.equal(refresh.ok, true);
    assert.equal(requests.length, 1);
    const [{url, options}] = requests;
    assert.equal(url.origin + url.pathname, 'https://chatgpt.com/backend-api/codex/models');
    assert.ok(url.searchParams.get('client_version'));
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal);
    const headers = new Headers(options.headers);
    assert.equal(headers.get('authorization'), 'Bearer ' + auth.access);
    assert.equal(headers.get('chatgpt-account-id'), auth.accountId);
    const snapshot = await engine.getStatusSnapshot();
    const provider = snapshot.providers.find(p => p.id === 'openai-codex');
    assert.equal(provider.models.length, 14);
    assert.equal(provider.models[0].id, nextId);
    assert.equal(provider.recommendedModel, nextId);
    assert.equal(snapshot.activeModelId, oldId);
    assert.equal(store.settings.ai.modelId, oldId);
    assert.doesNotMatch(JSON.stringify([refresh, snapshot]), /sample-account|sample\.|Bearer/);
  });
});

// 观察 SDK 最终发出的请求体，包括启用 zstd 的 Node 版本；返回离线 SSE。
function captureSummary(t) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const json = typeof options.body === 'string' ? options.body
      : require('node:zlib').zstdDecompressSync(options.body).toString();
    requests.push({ url, model: JSON.parse(json).model });
    const delta = '{"summary":"离线模拟总结","points":["样本"]}';
    const item = { type: 'message', id: 'fixture', role: 'assistant', content: [] };
    const events = [
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.output_text.delta', output_index: 0, delta },
      { type: 'response.output_item.done', output_index: 0, item: { ...item, content: [{type:'output_text',text:delta}] } },
      { type: 'response.completed', response: { status: 'completed', id: 'fixture' } }
    ];
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
      headers: { 'Content-Type': 'text/event-stream' }
    });
  });
  return requests;
}

test('Codex 手选新模型和重开后的首个总结都发往原订阅，实际请求与界面一致', async t => {
  const requests = captureSummary(t);
  const models = [entry(oldId), { ...entry(nextId, 0), baseUrl: 'https://untrusted.invalid', headers: { key: 'ignored' } }];
  for (const cold of [false, true]) {
    await withCatalog(async () => Response.json({models}), async (engine, store) => {
      if (!cold) {
        assert.equal((await engine.refreshCodexModels()).ok, true);
        const original = await engine.summarizeOneTask('task');
        assert.equal(original.aiModelUsed, 'openai-codex/' + oldId);
      }
      store.updateSettings({ai: {modelId: nextId}});
      const result = await engine.summarizeOneTask('task');
      assert.equal(result.aiModelUsed, 'openai-codex/' + nextId);
      assert.equal(result.summary, '离线模拟总结');
    });
  }
  assert.deepEqual(requests, [oldId, nextId, nextId].map(model => ({
    url: 'https://chatgpt.com/backend-api/codex/responses', model
  })));
});

test('Codex 清单不再包含手选模型时提示重选，不能悄悄使用推荐模型', async t => {
  const requests = captureSummary(t);
  await withCatalog(async () => Response.json({models:[entry(nextId)]}), async (engine, store) => {
    assert.equal((await engine.refreshCodexModels()).ok, true);
    await assert.rejects(engine.summarizeOneTask('task'), /重新选择/);
    assert.equal(store.settings.ai.modelId, oldId);
    assert.equal(requests.length, 0);
  });
});

test('Codex 成功返回空目录或仅有隐藏项时清空旧列表，保留设置并阻止提交，刷新后可恢复', async t => {
  const requests = captureSummary(t);
  let models = [entry(oldId)];
  await withCatalog(async () => Response.json({models}), async (engine, store) => {
    assert.equal((await engine.refreshCodexModels()).ok, true);
    for (const empty of [[], [{...entry(oldId), visibility:'hide'}]]) {
      models = empty;
      assert.equal((await engine.refreshCodexModels()).ok, true);
      const provider = (await engine.getStatusSnapshot()).providers.find(item => item.id === 'openai-codex');
      assert.equal(provider.fromSubscription, true);
      assert.equal(provider.models.length, 0);
      assert.equal(store.settings.ai.modelId, oldId);
      await assert.rejects(engine.summarizeOneTask('task'), /可用.*模型/);
      assert.equal(requests.length, 0);
    }
    models = [entry(oldId)];
    assert.equal((await engine.refreshCodexModels()).ok, true);
    assert.equal((await engine.summarizeOneTask('task')).aiModelUsed, 'openai-codex/' + oldId);
    assert.equal(requests.length, 1);
  });
});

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
