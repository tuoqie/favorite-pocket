require('../scripts/test-sandbox').assertTestSandbox();
const assert = require('assert');
const { EventEmitter } = require('events');

const { LocalAgentServer } = require('../src/main/server');

function makeRequest(server, method, url, body = '', credentials = null) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: `127.0.0.1:${server.port}` };
  if (credentials) {
    req.headers.authorization = `Bearer ${credentials.token}`;
    req.headers['x-pocket-client'] = credentials.clientId;
  }
  req.destroy = () => {};
  process.nextTick(() => {
    if (body) req.emit('data', Buffer.from(body, 'utf8'));
    req.emit('end');
  });
  return req;
}

function makeResponse() {
  let statusCode = 200;
  let body = '';
  return {
    writeHead(code) { statusCode = code; },
    end(chunk) { body = chunk ? String(chunk) : ''; },
    result() {
      return {
        statusCode,
        body: body ? JSON.parse(body) : null
      };
    }
  };
}

function createReadOnlyStore() {
  const calls = [];
  const protection = {
    readOnly: true,
    code: 'DATA_FILES_UNRECOVERABLE',
    message: '任务数据及健康备份均无法读取，已进入只读保护状态。',
    recovered: []
  };
  return {
    readOnly: true,
    envConfig: { envMode: 'test', isolated: true },
    calls,
    dataDir: 'C:\\fake-readonly-data',
    inboxDir: 'C:\\fake-readonly-data\\inbox',
    processedDir: 'C:\\fake-readonly-data\\inbox\\processed',
    tasksFile: 'C:\\fake-readonly-data\\tasks.json',
    endpointFile: 'C:\\fake-readonly-data\\endpoint.json',
    settings: { port: 17890 },
    tasks: [{ id: 'safe-existing-task', title: '仍可阅读的旧任务' }],
    getProtectionStatus: () => ({ ...protection }),
    getSnapshot: () => ({
      today: '2026-12-19',
      total: 1,
      remaining: 1,
      doneCount: 0,
      overdueCount: 0,
      tasks: [{ id: 'safe-existing-task', title: '仍可阅读的旧任务' }],
      protection: { ...protection }
    }),
    assertWritable() {
      const err = new Error(protection.message);
      err.code = 'STORE_READ_ONLY';
      throw err;
    },
    writeJsonAtomic() { calls.push('writeJsonAtomic'); },
    ingestTasks() { calls.push('ingestTasks'); return { items: [], needSummarizeIds: [] }; },
    clearCompleted() { calls.push('clearCompleted'); return 0; },
    applyAiSummaryResult() { calls.push('applyAiSummaryResult'); },
    deleteTask() { calls.push('deleteTask'); return true; },
    saveNote() { calls.push('saveNote'); },
    setDone() { calls.push('setDone'); },
    decorateTask(task) { return task; }
  };
}

async function invoke(server, method, url, body, credentials) {
  const req = makeRequest(server, method, url, body, credentials);
  const res = makeResponse();
  await server.handleRequest(req, res);
  return res.result();
}

(async () => {
  const store = createReadOnlyStore();
  let enqueueCount = 0;
  let syncCount = 0;
  let changedCount = 0;
  const server = new LocalAgentServer({
    store,
    enqueueSummarize: () => { enqueueCount++; },
    syncDouyinFavorites: async () => { syncCount++; return { ok: true }; },
    onChanged: () => { changedCount++; },
    getAiStatus: () => ({ connected: false })
  });
  server.port = 17990;
  server.activateApiSecurity(false);
  const readCredentials = server.issueTestCredentialsForProcess('read');
  const ingestCredentials = server.issueTestCredentialsForProcess('ingest');

  const anonymousRead = await invoke(server, 'GET', '/api/tasks');
  assert.strictEqual(anonymousRead.statusCode, 401, '匿名调用不能读取已有任务');
  const read = await invoke(server, 'GET', '/api/tasks', '', readCredentials);
  assert.strictEqual(read.statusCode, 200, '只读保护状态仍应允许读取已有任务');
  assert.strictEqual(read.body.protection.readOnly, true, '读取结果必须明确返回保护状态');

  const ingest = await invoke(server, 'POST', '/api/tasks', JSON.stringify({ title: '禁止新增' }), ingestCredentials);
  assert.strictEqual(ingest.statusCode, 423, '已授权投递仍必须服从只读保护');
  assert.strictEqual(ingest.body.code, 'STORE_READ_ONLY');

  for (const request of [
    ['PATCH', '/api/tasks/safe-existing-task', JSON.stringify({ note: '禁止保存' })],
    ['DELETE', '/api/tasks/safe-existing-task', ''],
    ['POST', '/api/tasks/clear-completed', ''],
    ['POST', '/api/tasks/safe-existing-task/summarize', '{}'],
    ['POST', '/api/sync-douyin-favorites', '{}']
  ]) {
    const result = await invoke(server, ...request, ingestCredentials);
    assert.strictEqual(result.statusCode, 403, `${request[0]} ${request[1]} 应因管理操作未开放而拒绝`);
    assert.strictEqual(result.body.code, 'FORBIDDEN');
  }

  assert.deepStrictEqual(store.calls, [], '只读保护状态不能调用任何存储写入口');
  assert.strictEqual(enqueueCount, 0, '只读保护状态不能排队执行 AI 总结');
  assert.strictEqual(syncCount, 0, '只读保护状态不能启动同步');
  assert.strictEqual(changedCount, 0, '只读保护状态不能广播伪造的写入完成事件');

  let watcherStarted = false;
  const startStore = createReadOnlyStore();
  const startServer = new LocalAgentServer({ store: startStore });
  startServer.listenOn = async (port) => {
    startServer.port = port;
    startServer.server = { close: (cb) => cb() };
  };
  startServer.startInboxWatcher = () => { watcherStarted = true; };
  const endpoint = await startServer.start();
  assert.strictEqual(endpoint.protection.readOnly, true, '启动信息必须包含保护状态');
  assert.strictEqual(watcherStarted, false, '只读保护启动时不能启动收件箱导入');
  assert.deepStrictEqual(startStore.calls, [], '只读保护启动时不能写 endpoint.json');

  const transitionStore = createReadOnlyStore();
  transitionStore.readOnly = false;
  transitionStore.assertWritable = () => {};
  transitionStore.writeJsonAtomic = () => {
    transitionStore.readOnly = true;
    const err = new Error('模拟 endpoint.json 写入时磁盘空间不足');
    err.code = 'ENOSPC';
    throw err;
  };
  transitionStore.getProtectionStatus = () => ({
    readOnly: transitionStore.readOnly,
    code: transitionStore.readOnly ? 'ENOSPC' : '',
    message: transitionStore.readOnly ? '磁盘空间不足，已进入只读保护状态。' : '',
    recovered: []
  });
  let transitionWatcherStarted = false;
  const transitionServer = new LocalAgentServer({ store: transitionStore });
  transitionServer.listenOn = async (port) => {
    transitionServer.port = port;
    transitionServer.server = { close: (cb) => cb() };
  };
  transitionServer.startInboxWatcher = () => { transitionWatcherStarted = true; };
  const transitionedEndpoint = await transitionServer.start();
  assert.strictEqual(transitionedEndpoint.protection.readOnly, true, '启动写入失败后应继续以只读保护提供查询');
  assert.strictEqual(transitionWatcherStarted, false, '启动写入失败转为只读后不能启动收件箱导入');

  console.log('[PASS] 只读保护状态保留查询，同时拦截本地接口、收件箱和启动期写入');
})().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
