'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApiAccess } = require('../src/main/api-access');
const { createTransactions } = require('../src/main/ingest-transactions');
const { createDelivery } = require('../src/main/ingest-delivery');

const context = { envMode: 'test', isolated: true, instanceId: 'delivery' };
const work = i => ({ videoId: String(7300000000000000000n + BigInt(i)), title: 'mock-' + i, summarize: true });
function fixture(rows = []) {
  const access = createApiAccess(context, { ttlMs: 10000 });
  const ticket = access.grant('writer', ['ingest'])();
  const store = { rows, reads: 0, saves: 0, isWritable: () => true,
    async load() { this.reads++; return this.rows; },
    async save(next) { this.saves++; this.rows = next; return true; } };
  const service = createDelivery({ access, context, transact: createTransactions(store) });
  return { access, ticket, store, post: payload => service.post(ticket, payload), receive: service.receive, service };
}

test('10 条逐项对账，新增 6、重复 3、拒绝 1，不向投递者返回旧任务内容或总量', async () => {
  const privateRow = { ...work(0), id: 'private-id', done: true, note: { text: 'private-note' },
    imageUrls: ['private-url'], title: 'private-title' };
  const f = fixture([structuredClone(privateRow)]);
  const receipt = await f.post({ source: 'my-local-agent', tasks: [
    ...[1, 2, 3, 4, 5, 6].map(work), work(0), work(1), work(1), { id: 'private-id', title: 'attack' }
  ] });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.statusCode, 207);
  assert.equal(receipt.ingestedCount, 6);
  assert.equal(receipt.queuedSummarizeCount, 6);
  assert.equal(receipt.duplicateCount, 3);
  assert.equal(receipt.rejectedCount, 1);
  assert.equal(receipt.failedCount + receipt.pendingCount, 0);
  assert.deepEqual(receipt.items.map(r => r.index), Array.from({ length: 10 }, (_, i) => i));
  assert.deepEqual(receipt.items.map(r => r.status), [
    ...Array(6).fill('added'), 'duplicate', 'duplicate', 'duplicate', 'rejected'
  ]);
  for (const item of receipt.items) {
    assert.ok(Object.keys(item).every(name => ['index', 'status', 'summary', 'code'].includes(name)));
    assert.equal(item.summary, item.status === 'added' ? 'queued' : 'none');
  }
  assert.doesNotMatch(JSON.stringify(receipt), /private|mock-|73000|remaining|overdueCount/);
  assert.equal(f.store.rows.length, 7);
  assert.deepEqual(f.store.rows.find(t => t.id === privateRow.id), privateRow);
  assert.equal(f.store.saves, 1);
});

test('投递前及等候写入期间核验 B1 权限，不能伪造角色、来源或混用凭据', async () => {
  const f = fixture();
  const reader = f.access.grant('reader', ['read'])();
  const other = createApiAccess({ ...context, instanceId: 'another' }, { ttlMs: 1000 });
  for (const ticket of [null, reader, other.grant('writer', ['ingest'])(),
    { clientId: f.ticket.clientId, token: f.ticket.token, origin: 'null' }]) {
    const result = await f.service.post(ticket, { ...work(1), role: 'admin' });
    assert.ok([401, 403].includes(result.statusCode));
    assert.equal(result.items.length, 0);
  }
  assert.equal(f.store.reads, 0);
  const queued = f.post(work(1));
  f.access.revoke('writer');
  assert.equal((await queued).statusCode, 401);
  assert.equal(f.store.saves, 0);
});

test('同时 30 次投递和丢回执后的重投只新增一次，同批与文件均不重排总结', async () => {
  const f = fixture();
  const receipts = await Promise.all(Array.from({ length: 30 }, (_, i) =>
    i % 2 ? f.receive([work(1), work(1)]) : f.post(work(1))));
  assert.equal(receipts.reduce((n, r) => n + r.ingestedCount, 0), 1);
  assert.equal(receipts.reduce((n, r) => n + r.queuedSummarizeCount, 0), 1);
  assert.equal(receipts.reduce((n, r) => n + r.duplicateCount, 0), 44);
  const duplicate = await f.post([work(1), work(1)]);
  assert.equal(duplicate.statusCode, 200);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicateCount, 2);
  assert.equal(f.store.saves, 1);
  assert.equal(f.store.rows[0].ingestSummary, 'queued');
});

test('已授权请求仍执行整批非法日期检查，前面有拒绝项也不能掩盖日期错误', async () => {
  const f = fixture();
  for (const value of [{ createdDate: 123 }, { createdDate: '2023-02-29' },
    { createdAt: 1_800_000_000_000_000 }, { createdAt: 1e18 }]) {
    const r = await f.post([{ ...work(1), id: 'external' }, work(2), { ...work(3), ...value }]);
    assert.equal(r.code, 'INVALID_TASK_DATE');
    assert.equal(r.statusCode, 400);
    assert.equal(r.rejectedCount, 3);
    assert.equal(r.queuedSummarizeCount, 0);
  }
  assert.equal(f.store.saves, 0);
  assert.equal(f.store.reads, 0);
  const good = await f.post([{ ...work(4), createdDate: '2024-02-29' }, work(5)]);
  assert.equal(good.statusCode, 201);
  assert.equal(good.ingestedCount, 2);
});

test('已知未写入可以重试，落盘后丢回执和同批关联项一律待确认', async () => {
  const f = fixture();
  f.store.save = () => false;
  const input = [work(1), work(1), { filePath: 'not-allowed' }];
  const failed = await f.post(input);
  assert.equal(failed.failedCount, 2);
  assert.equal(failed.rejectedCount, 1);
  assert.equal(failed.queuedSummarizeCount, 0);
  f.store.save = next => { f.store.rows = next; throw new Error('private detail'); };
  const lost = await f.post(input);
  assert.equal(lost.pendingCount, 2);
  assert.equal(lost.ingestedCount, 0);
  assert.equal(lost.queuedSummarizeCount, 0);
  assert.doesNotMatch(JSON.stringify(lost), /private detail/);
  const retry = await f.post(input);
  assert.equal(retry.duplicateCount, 2);
  assert.equal(f.store.rows.length, 1);
});

test('独立收件重试只处理指定原下标，显式不总结时不入队，来源固定', async () => {
  const f = fixture();
  const payload = { source: 'codex-favorites', tasks: [work(1), { ...work(2), summarize: false }] };
  const answer = await f.receive(payload, { retryIndexes: [1] });
  assert.deepEqual(answer.items, [{ index: 1, status: 'added', summary: 'none' }]);
  assert.equal(f.store.rows[0].source, 'inbox');
  assert.equal(f.store.rows[0].videoId, work(2).videoId);
  assert.equal(f.store.rows.length, 1);
  const first = await f.post(work(1));
  assert.equal(first.ingestedCount, 1);
  assert.equal(f.store.rows.find(t => t.videoId === work(1).videoId).source, 'api');
});

test('无证据的短链与作品 ID 不能绑定别名，前后顺序和跨入口重投一致', async () => {
  const byId = work(7);
  const link = { videoUrl: 'https://v.douyin.com/mock-a/' };
  const ambiguous = { ...byId, ...link };
  for (const batch of [[byId, ambiguous, link], [ambiguous, link, byId]]) {
    const f = fixture();
    const first = await f.post(batch);
    assert.equal(first.ingestedCount, 2);
    assert.equal(first.rejectedCount, 1);
    const again = await fixture(f.store.rows).receive(batch);
    assert.equal(again.rejectedCount, 1);
    assert.equal(again.duplicateCount, 2);
  }
});

test('已存记录带短链仍按已有作品编号识别，禁止修改笔记和完成状态', async () => {
  const old = { ...work(5), id: 'legacy', videoUrl: 'https://v.douyin.com/mock-short/',
    done: true, note: { text: 'private' }, imageUrls: ['mock'] };
  const f = fixture([structuredClone(old)]);
  const receipt = await f.post([work(5), { videoUrl: old.videoUrl }]);
  assert.equal(receipt.duplicateCount, 2);
  assert.equal(receipt.queuedSummarizeCount, 0);
  assert.deepEqual(f.store.rows, [old]);
  assert.equal(f.store.saves, 0);
});
