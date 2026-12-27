'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { PocketStore } = require('../src/main/store');
const { createApiAccess } = require('../src/main/api-access');
const { createRestrictedIngest } = require('../src/main/restricted-ingest');
const { canResumeTask } = require('../src/main/transcription-retry');

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-bridge-'));
  const context = { dataDir, isolated: true, envMode: 'test', instanceId: 'fixture' };
  const access = createApiAccess(context, { ttlMs: 60000 });
  const ticket = access.grant('sender', ['ingest'])();
  const calls = [];
  const open = () => {
    const store = new PocketStore(dataDir, { envConfig: context });
    const service = createRestrictedIngest({ store, context, access,
      enqueueSummarize: ids => {
        for (const id of ids) {
          store.applyAiSummaryResult(id, { aiStatus: 'summarizing' });
          calls.push(id);
        }
      }, onChanged: () => {} });
    return { store, service, post: payload => service.post(ticket, payload) };
  };
  t.after(() => { access.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return { ...open(), open, calls };
}

const work = { videoUrl: 'https://www.douyin.com/video/7310000000000111111', summarize: true };
const retry = { autoSummarize: true, hasAsrKey: true, isolated: false, readOnly: false };

test('HTTP 与收件箱同步投递只提交一次，修改笔记和重新打开保留去重标记', async t => {
  const { store, service, post, open, calls } = fixture(t);
  const file = path.join(store.inboxDir, 'work.json');
  fs.writeFileSync(file, JSON.stringify(work));
  await service.scanInbox();
  const [a, b] = await Promise.all([post(work), post(work), service.scanInbox()]);
  assert.equal(a.ingestedCount + b.ingestedCount + Number(a.duplicateCount && b.duplicateCount), 1);
  assert.equal(calls.length, 1);
  assert.equal(store.tasks.filter(x => x.videoId === '7310000000000111111').length, 1);
  assert.equal(fs.existsSync(path.join(store.processedDir, 'work.json')), true);
  const id = calls[0];
  store.saveNote(id, '这条笔记不能被覆盖');
  store.applyAiSummaryResult(id, { aiStatus: 'ready', summary: '已验证的摘要' });
  store.setDone(id, true);
  service.stop();
  const next = open();
  assert.equal((await next.post(work)).duplicateCount, 1);
  const item = next.store.tasks.find(x => x.id === id);
  assert.equal(item.ingestSummary, 'confirmed');
  assert.equal(item.note.text, '这条笔记不能被覆盖');
  assert.equal(item.done, true);
  assert.equal(item.summary, '已验证的摘要');
  assert.equal(calls.length, 1);
});

test('待确认结果跨重启、自动同步和旧重试入口均不再发，笔记和已获逐字稿保留', async t => {
  const { store, service, post, open, calls } = fixture(t);
  await post(work);
  assert.equal(calls.length, 1);
  const id = calls[0];
  store.saveNote(id, '视频笔记');
  store.applyAiSummaryResult(id, { aiStatus: 'summarizing', transcript: '这是一份已落盘的完整逐字稿' });
  service.stop();
  const next = open();
  await next.service.resume();
  const item = next.store.tasks.find(x => x.id === id);
  assert.equal(item.ingestSummary, 'pending');
  assert.equal(item.aiStatus, 'error');
  assert.equal(canResumeTask({ ...item, aiStatus: 'summarizing' }, retry), false);
  assert.equal(canResumeTask({ ...item, kind: 'text', aiStatus: 'summarizing' }, retry), false);
  const incoming = next.store.ingestTasks([{ ...work, forceSummarize: true }], 'douyin-cli');
  assert.deepEqual(incoming.needSummarizeIds, []);
  const saved = open().store.tasks.find(x => x.id === id);
  assert.equal(saved.note.text, '视频笔记');
  assert.equal(saved.transcript, '这是一份已落盘的完整逐字稿');
  assert.equal(saved.ingestSummary, 'pending');
  assert.equal(calls.length, 1);
});

test('停用接口、收件、只读保护与恢复，原件不丢，未提交队列只恢复一次', async t => {
  const { service, store, post, open, calls } = fixture(t);
  const task = { id: 'queued-id', ingestSummary: 'queued', aiStatus: 'summarizing', kind: 'text', rawText: '待处理' };
  store.tasks.push(task);
  store.persistTasks();
  service.stop();
  const file = path.join(store.inboxDir, 'paused.txt');
  fs.writeFileSync(file, '暂停期间保留');
  await service.scanInbox();
  await service.resume();
  assert.notEqual((await post(work)).ok, true);
  assert.equal(calls.length, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), '暂停期间保留');
  assert.equal(canResumeTask(task, retry), false);
  const next = open();
  await next.service.resume();
  assert.deepEqual(calls, [task.id]);
  assert.equal(next.store.tasks.find(x => x.id === task.id).ingestSummary, 'pending');
  next.store.protect('TEST_ONLY', '只读测试');
  assert.notEqual((await next.post(work)).ok, true);
  assert.equal(fs.existsSync(file), true);
});

test('拒绝本地资源和外部地址代下载，拒绝越权字段和失效票据', async t => {
  const { store, service, post, calls } = fixture(t);
  const before = fs.readFileSync(store.tasksFile);
  for (const payload of [{ ...work, id: 'bad' }, { title: 'x', filePath: 'C:/test.txt' },
    { videoUrl: 'https://example.invalid/test', summarize: true },
    { videoUrl: 'http://127.0.0.1:1234', summarize: true }]) {
    assert.equal((await post(payload)).rejectedCount, 1);
  }
  assert.equal((await service.post({}, work)).statusCode, 401);
  assert.deepEqual(before, fs.readFileSync(store.tasksFile));
  assert.deepEqual(calls, []);
});

test('投递遇到外部文件变化时保护更新原件，不总结未提交的任务', async t => {
  const { store, post, calls } = fixture(t);
  const newer = JSON.stringify([{ id: 'external', title: '外部更新' }]);
  fs.writeFileSync(store.tasksFile, newer);
  const result = await post(work);
  assert.equal(result.ok, false);
  assert.equal(store.readOnly, true);
  assert.equal(fs.readFileSync(store.tasksFile, 'utf8'), newer);
  assert.deepEqual(calls, []);
});

test('串行引擎退出时只把真正开始的一条标为待核对，尚未运行的项目重开后照常处理', async t => {
  const { PocketAiEngine } = require('../src/main/ai-engine');
  const { store, open } = fixture(t);
  const hold = new Promise(() => {});
  const engine = new PocketAiEngine({ store, envConfig: store.envConfig,
    mockTranscriber: () => hold });
  const access = createApiAccess(store.envConfig, { ttlMs: 60000 });
  const ticket = access.grant('sender', ['ingest'])();
  const service = createRestrictedIngest({ store, context: store.envConfig, access,
    enqueueSummarize: (ids, opts) => engine.enqueueSummarize(ids, opts), onChanged: () => {} });
  const result = await service.post(ticket, [work, { ...work, videoUrl: 'https://www.douyin.com/video/7310000000000222222' }]);
  assert.equal(result.queuedSummarizeCount, 2);
  const active = store.tasks.find(x => x.id === engine.activeTaskId);
  const waiting = store.tasks.find(x => x.id === engine.queue[0].id);
  // 模拟进程在首个模型调用处中断，不让旧引擎继续写入重开副本。
  service.stop();
  engine.prepareForShutdown();
  assert.equal(active.ingestSummary, 'pending');
  assert.equal(waiting.ingestSummary, 'queued');
  const reopened = open();
  const submitted = [];
  const next = new PocketAiEngine({ store: reopened.store, envConfig: reopened.store.envConfig,
    mockTranscriber: async url => {
      submitted.push(url);
      return { transcript: '这条尚未开始的视频在重开后获得完整的测试逐字稿。' };
    },
    mockLlmCompleter: async () => ({ rawOutput: JSON.stringify({ summary: '新任务已完成', points: ['要点'] }) })
  });
  const resumed = createRestrictedIngest({ store: reopened.store, context: store.envConfig, access,
    enqueueSummarize: (ids, opts) => next.enqueueSummarize(ids, opts), onChanged: () => {} });
  await resumed.resume();
  for (let i = 0; i < 100 && (next.activeTaskId || next.queue.length); ++i) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const final = open().store;
  assert.equal(final.tasks.find(x => x.id === active.id).aiStatus, 'error');
  assert.equal(final.tasks.find(x => x.id === waiting.id).ingestSummary, 'confirmed');
  assert.deepEqual(submitted, [waiting.videoUrl]);
  next.prepareForShutdown();
  resumed.stop();
  access.close();
});

test('受限接口 → 暂停 → 恢复：同一数据目录保留在途任务、笔记、图片与收件原件，旧票据失效', async t => {
  const { LocalAgentServer } = require('../src/main/server');
  const { verifyTestEndpoint, readTestCredentials, testCredentialHeaders } = require('../scripts/test-sandbox');
  const { store, open } = fixture(t);
  const marker = path.join(store.dataDir, 'disable-ingress.flag');
  const execPath = path.join(store.dataDir, 'fixture.exe');
  const start = owner => LocalAgentServer.createIfEnabled({ store: owner, envConfig: owner.envConfig,
    enqueueSummarize(ids) {
      for (const id of ids) owner.applyAiSummaryResult(id, { aiStatus: 'summarizing' });
    } }, { execPath, isPackaged: true });
  const first = start(store);
  let server = first;
  t.after(async () => { if (server) await server.stop(); });
  const endpoint = await first.start();
  await verifyTestEndpoint(endpoint, store.dataDir, 'test');
  const ticket = readTestCredentials(store.dataDir, 'ingest', endpoint, 'test');
  const send = url => fetch(url, { method: 'POST', redirect: 'error',
    headers: { ...testCredentialHeaders(ticket), Connection: 'close' }, body: JSON.stringify(work), signal: AbortSignal.timeout(5000) });
  assert.equal((await send(endpoint.tasksEndpoint)).status, 201);
  const task = store.tasks.find(x => x.ingestSummary === 'pending');
  assert.ok(task);
  store.saveNote(task.id, '暂停前');
  const img = path.join(store.imagesDir, 'test.png');
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+Zf4LAAAAAElFTkSuQmCC','base64');
  fs.writeFileSync(img, bytes);
  const imageUrl = require('node:url').pathToFileURL(img).href;
  store.applyAiSummaryResult(task.id, { aiStatus: 'summarizing', transcript: '已完成的测试逐字稿', imageUrls: [imageUrl] });
  await first.stop();
  server = null;
  fs.writeFileSync(marker, '');
  const file = path.join(store.inboxDir, 'held.json');
  fs.writeFileSync(file, JSON.stringify({ title: '暂停期间投递', summarize: false }));
  const paused = open().store;
  assert.equal(start(paused), null);
  assert.equal(fs.existsSync(path.join(store.dataDir, 'api-ingest.json')), false);
  assert.equal(paused.tasks.find(x => x.id === task.id).ingestSummary, 'pending');
  paused.saveNote(task.id, '暂停时写下的最新笔记');
  assert.ok(fs.existsSync(file));
  fs.unlinkSync(marker);
  const restored = open().store;
  server = start(restored);
  const second = await server.start();
  await verifyTestEndpoint(second, store.dataDir, 'test');
  assert.equal((await send(second.tasksEndpoint)).status, 401);
  await server.scanInbox();
  await server.scanInbox();
  await server.stop();
  server = null;
  const rows = open().store.tasks;
  const current = rows.find(x => x.id === task.id);
  assert.equal(current.aiStatus, 'error');
  assert.equal(current.ingestSummary, 'pending');
  assert.equal(current.note.text, '暂停时写下的最新笔记');
  assert.equal(current.transcript, '已完成的测试逐字稿');
  assert.deepEqual(current.imageUrls, [imageUrl]);
  assert.deepEqual(fs.readFileSync(img), bytes);
  assert.equal(rows.filter(x => x.title === '暂停期间投递').length, 1);
});
