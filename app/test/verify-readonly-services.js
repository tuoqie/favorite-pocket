require('../scripts/test-sandbox').assertTestSandbox();
const assert = require('assert');

const {
  PocketAiEngine,
  FileBackedCredentialStore,
  readTaskImageBlocks
} = require('../src/main/ai-engine');
const { DouyinAutoSyncManager } = require('../src/main/douyin-sync');
const {
  extractRealVideoTranscript,
  runPythonAudioTranscribe
} = require('../src/main/video-transcriber');

function readOnlyError() {
  const err = new Error('数据处于只读保护状态');
  err.code = 'STORE_READ_ONLY';
  return err;
}

function createReadOnlyStore() {
  const calls = {
    authReads: 0,
    writes: 0,
    taskWrites: 0
  };
  const store = {
    readOnly: true,
    dataDir: 'C:\\readonly-fake-data',
    envConfig: { envMode: 'test', isolated: true, auditEvents: [] },
    settings: {
      ai: {
        mode: 'pi-oauth',
        provider: 'openai-codex',
        modelId: '',
        autoSummarize: true,
        proxyUrl: '',
        asrProvider: 'siliconflow',
        asrApiKey: '',
        customBaseUrl: '',
        customApiKey: '',
        customModel: ''
      },
      douyinSync: { enabled: true, intervalMinutes: 15 }
    },
    tasks: [{ id: 'readonly-task', kind: 'text', title: '保留的任务', aiStatus: 'ready', done: false }],
    getProtectionStatus() {
      return {
        readOnly: store.readOnly,
        code: store.readOnly ? 'TASKS_UNRECOVERABLE' : '',
        message: store.readOnly ? '数据读取异常，写入已暂停' : '',
        recovered: []
      };
    },
    assertWritable() {
      if (store.readOnly) throw readOnlyError();
    },
    loadAuthMap() {
      calls.authReads++;
      throw new Error('只读保护时不应读取或导入授权状态');
    },
    saveAuthMap() {
      calls.writes++;
      throw new Error('只读保护时不应写授权状态');
    },
    readJsonSafe() {
      return {};
    },
    writeJsonAtomic() {
      calls.writes++;
      throw new Error('只读保护时不应写同步状态');
    },
    applyAiSummaryResult() {
      calls.taskWrites++;
      if (store.readOnly) throw new Error('只读保护时不应更新任务');
      return store.tasks[0];
    },
    ingestTasks() {
      calls.taskWrites++;
      throw new Error('只读保护时不应新增任务');
    },
    deleteTask() {
      calls.taskWrites++;
      throw new Error('只读保护时不应删除任务');
    }
  };
  return { store, calls };
}

async function expectReadOnly(action, label) {
  let thrown = null;
  try {
    await action();
  } catch (err) {
    thrown = err;
  }
  assert(thrown, `${label} 应被只读保护拦截`);
  assert.strictEqual(thrown.code, 'STORE_READ_ONLY', `${label} 应返回统一的 STORE_READ_ONLY 错误码`);
}

(async () => {
  const { store, calls } = createReadOnlyStore();
  const credStore = new FileBackedCredentialStore(store, store.envConfig);
  assert.strictEqual(calls.authReads, 0, '构造凭据存储时不应在只读保护状态读取或导入凭据');
  await expectReadOnly(() => credStore.modify('openai-codex', async () => ({ type: 'oauth' })), '保存 AI 授权');
  await expectReadOnly(() => credStore.delete('openai-codex'), '删除 AI 授权');

  const ai = new PocketAiEngine({ store, envConfig: store.envConfig });
  assert.strictEqual(calls.authReads, 0, '构造 AI 引擎时不应在只读保护状态读取或导入凭据');
  assert.throws(() => ai.enqueueSummarize(['readonly-task']), (err) => err?.code === 'STORE_READ_ONLY');
  await expectReadOnly(() => ai.summarizeOneTask('readonly-task'), 'AI 总结');
  await expectReadOnly(() => ai.summarizeDraftInput({ title: '草稿', rawText: '内容', videoInput: '' }), '草稿提炼');
  await expectReadOnly(() => ai.startOAuthLogin('openai-codex'), 'AI 登录');
  await expectReadOnly(() => ai.logoutProvider('openai-codex'), 'AI 退出登录');
  assert.strictEqual(ai.queue.length, 0, '只读保护时不得残留 AI 队列任务');
  const readOnlyTranscriberEnv = { envMode: 'test', isolated: true, dataReadOnly: true };
  await expectReadOnly(
    () => runPythonAudioTranscribe({ mediaUrl: 'https://example.invalid/video', envConfig: readOnlyTranscriberEnv }),
    'Python 转写启动'
  );
  await expectReadOnly(
    () => extractRealVideoTranscript('https://www.douyin.com/video/1234567890123456789', {}, () => {}, { envConfig: readOnlyTranscriberEnv }),
    '视频解析启动'
  );

  store.readOnly = false;
  let transcriberCalls = 0;
  const transitionAi = new PocketAiEngine({
    store,
    envConfig: { isolated: true },
    mockTranscriber: async () => {
      transcriberCalls++;
      store.readOnly = true;
      return { transcript: '模拟转写文本，足以进入下一步总结。', videoId: '1234567890123456789' };
    }
  });
  store.tasks[0] = {
    id: 'readonly-task',
    kind: 'video',
    title: '运行中进入只读保护',
    videoUrl: 'https://example.invalid/video',
    aiStatus: 'ready',
    done: false
  };
  await expectReadOnly(() => transitionAi.summarizeOneTask('readonly-task'), 'AI 运行中转入只读保护');
  assert.strictEqual(transcriberCalls, 1);
  assert.strictEqual(calls.taskWrites, 1, '进入只读保护后不得继续写回 AI 结果');
  calls.taskWrites = 0;

  let cliCalls = 0;
  let downloadCalls = 0;
  let enqueueCalls = 0;
  const sync = new DouyinAutoSyncManager({
    store,
    envConfig: store.envConfig,
    cliRunner: async () => {
      cliCalls++;
      return { ok: true, data: {} };
    },
    imageDownloader: async () => {
      downloadCalls++;
      return null;
    },
    enqueueSummarize: () => { enqueueCalls++; }
  });
  sync.start();
  assert(!store.envConfig.auditEvents.some(item => item.action === 'douyin-auto-sync-schedule-blocked'),
    '同步定时器必须先命中只读保护');
  assert.strictEqual(sync.startupTimer, null, '只读保护时不得启动首轮同步定时器');
  assert.strictEqual(sync.intervalTimer, null, '只读保护时不得启动周期同步定时器');
  await expectReadOnly(() => sync.getDetailedStatus(), '抖音状态探测');
  await expectReadOnly(() => sync.beginQrLogin(), '抖音扫码登录');
  await expectReadOnly(() => sync.completeQrLogin(), '抖音扫码确认');
  await expectReadOnly(() => sync.syncNow({ reason: 'manual' }), '抖音同步');
  assert.strictEqual(cliCalls, 0, '只读保护时不得调用抖音 CLI');
  assert.strictEqual(downloadCalls, 0, '只读保护时不得下载图片');
  assert.strictEqual(enqueueCalls, 0, '只读保护时不得将同步结果加入 AI 队列');
  assert.deepStrictEqual(calls, { authReads: 0, writes: 0, taskWrites: 0 });

  store.readOnly = false;
  let statusCliCalls = 0;
  const transitionStatus = new DouyinAutoSyncManager({
    store,
    envConfig: store.envConfig,
    cliRunner: async () => {
      statusCliCalls++;
      store.readOnly = true;
      return { ok: true, data: { logged_in: true, open_id: 'mock-open-id' } };
    }
  });
  await expectReadOnly(() => transitionStatus.getDetailedStatus(), '状态探测运行中转入只读保护');
  assert.strictEqual(statusCliCalls, 1, '状态探测转入只读后不得继续执行服务操作');

  store.readOnly = false;
  const transitionSync = new DouyinAutoSyncManager({
    store,
    envConfig: store.envConfig,
    cliRunner: async () => {
      cliCalls++;
      store.readOnly = true;
      return { ok: true, data: { logged_in: true, open_id: 'mock-open-id' } };
    }
  });
  await expectReadOnly(() => transitionSync.syncNow({ reason: 'manual' }), '同步运行中转入只读保护');
  assert.strictEqual(cliCalls, 1, '只读切换后不得继续调用同步服务');
  assert.strictEqual(calls.writes, 0, '只读切换后不得写同步状态');

  const writableAuth = { existing: { type: 'oauth', access: 'old' } };
  const writableStore = {
    readOnly: false,
    dataDir: 'C:\\writable-fake-data',
    envConfig: { isolated: true },
    settings: { douyinSync: { enabled: false, intervalMinutes: 15 } },
    tasks: [],
    loadAuthMap: () => ({ ...writableAuth }),
    saveAuthMap: (next) => {
      for (const key of Object.keys(writableAuth)) delete writableAuth[key];
      Object.assign(writableAuth, next);
    },
    readJsonSafe: () => ({ openId: 'normal-open-id', baselineInitialized: true, knownIds: [] }),
    writeJsonAtomic: () => {},
    assertWritable: () => {}
  };
  const writableCredentials = new FileBackedCredentialStore(writableStore, writableStore.envConfig);
  await writableCredentials.modify('existing', async () => ({ type: 'oauth', access: 'new' }));
  assert.strictEqual(writableAuth.existing.access, 'new', '非只读凭据更新应保持原行为');
  await writableCredentials.delete('existing');
  assert.strictEqual(writableAuth.existing, undefined, '非只读凭据删除应保持原行为');

  const writableSync = new DouyinAutoSyncManager({
    store: writableStore,
    envConfig: writableStore.envConfig,
    cliRunner: async () => ({ ok: true, data: { logged_in: true, open_id: 'normal-open-id' } })
  });
  const writableStatus = await writableSync.getDetailedStatus();
  assert.strictEqual(writableStatus.loggedIn, true, '非只读状态探测应保持原行为');
  assert.strictEqual(writableStatus.openId, 'normal-open-id');

  const queueStore = {
    ...writableStore,
    tasks: [{ id: 'queue-failure', kind: 'text', title: '队列异常', aiStatus: 'ready' }],
    applyAiSummaryResult: () => {
      const err = new Error('模拟磁盘拒绝写入');
      err.code = 'EACCES';
      throw err;
    }
  };
  const queueAi = new PocketAiEngine({ store: queueStore, envConfig: queueStore.envConfig });
  queueAi.summarizeOneTask = async () => { throw new Error('模拟 AI 失败'); };
  queueAi.queue.push({ id: 'queue-failure', deep: false, lowPriority: false });
  await queueAi.drainQueue();
  assert.strictEqual(queueAi.running, false, '错误状态写入失败后队列应正常收尾');
  assert.strictEqual(queueAi.queue.length, 0, '错误状态写入失败后不应继续处理队列');

  let publicFailure = null;
  const publicFailureStore = {
    ...writableStore,
    applyAiSummaryResult: (_id, result) => { publicFailure = result; }
  };
  const publicFailureAi = new PocketAiEngine({ store: publicFailureStore, envConfig: publicFailureStore.envConfig });
  publicFailureAi.summarizeOneTask = async () => {
    const err = new Error('Authorization: Bearer sk-upstream-secret https://api-user:api-pass@fixture.invalid/v1?token=query-secret');
    err.code = 'CUSTOM_AI_HTTP_ERROR';
    throw err;
  };
  publicFailureAi.queue.push({ id: 'queue-failure', deep: false, lowPriority: false });
  await publicFailureAi.drainQueue();
  assert.strictEqual(publicFailure?.aiStatus, 'error');
  assert.match(publicFailure?.summary || '', /自定义 AI 接口请求失败/);
  assert(!JSON.stringify(publicFailure).includes('sk-upstream-secret'), '任务错误摘要不得保存上游响应中的凭据');
  assert(!JSON.stringify(publicFailure).includes('api-pass'), '任务错误摘要不得保存 URL 用户信息');
  assert(!JSON.stringify(publicFailure).includes('query-secret'), '任务错误摘要不得保存 URL 查询参数');

  const enqueueAi = new PocketAiEngine({ store: queueStore, envConfig: queueStore.envConfig });
  enqueueAi.drainQueue = async () => { throw new Error('模拟队列执行异常'); };
  let unhandled = null;
  const onUnhandled = (err) => { unhandled = err; };
  process.once('unhandledRejection', onUnhandled);
  enqueueAi.enqueueSummarize('queue-failure');
  await new Promise((resolve) => setImmediate(resolve));
  process.removeListener('unhandledRejection', onUnhandled);
  assert.strictEqual(unhandled, null, 'enqueueSummarize 不应产生未处理 Promise rejection');
  assert.strictEqual(enqueueAi.queue.length, 0, '队列执行异常后应清空待处理任务');
  assert.strictEqual(enqueueAi.running, false, '队列执行异常后应恢复非运行状态');

  assert.strictEqual(typeof readTaskImageBlocks, 'function', '图片兼容验证接口应可供离线测试复用');
  console.log('[PASS] 只读保护会阻止 AI、授权、抖音状态探测、定时器、同步与本地写入');
})().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
