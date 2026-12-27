'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTransactions } = require('../src/main/ingest-transactions');
const { createSummaryRecovery } = require('../src/main/ingest-summary');

function fixture() {
  let rows = [{ id: 'one', ingestSummary: 'queued' }, { id: 'old', aiStatus: 'summarizing' }];
  const store = { isWritable: () => true, load: () => structuredClone(rows),
    save(next) { rows = structuredClone(next); return true; } };
  return { store, open: () => createSummaryRecovery(createTransactions(store)), rows: () => rows };
}

test('先持久标记待确认再提交，重复消费与重启都不能再次调用模型', async () => {
  const f = fixture();
  let calls = 0;
  const queue = f.open();
  const observations = [];
  async function model(id) {
    calls++;
    observations.push([id, f.rows()[0].ingestSummary]);
    await new Promise(resolve => setImmediate(resolve));
    throw new Error('mock result unknown');
  }
  await Promise.all([queue.drain(model), queue.drain(model)]);
  const restarted = f.open();
  const result = await restarted.drain(model);
  assert.equal(calls, 1);
  assert.deepEqual(observations, [['one', 'pending']]);
  assert.equal(result.state, 'pending');
  assert.equal(result.submitted, 0);
  assert.equal(f.rows()[0].ingestSummary, 'pending');
  assert.deepEqual(await restarted.pending(), ['one']);
  assert.equal(await restarted.confirm('old'), 'unchanged');
  assert.equal(await restarted.confirm('one'), 'committed');
  assert.equal(await restarted.confirm('one'), 'unchanged');
  assert.equal(f.rows()[0].ingestSummary, 'confirmed');
  assert.deepEqual(await restarted.pending(), []);
  await f.open().drain(model);
  assert.equal(calls, 1);
});

test('提交得到明确成功才确认，空结果、失败和非布尔回执都保持待核对', async () => {
  for (const result of [true, false, null, undefined, { ok: true }]) {
    const f = fixture();
    let calls = 0;
    const send = () => { calls++; return result; };
    await f.open().drain(send);
    await f.open().drain(send);
    assert.equal(calls, 1);
    assert.equal(f.rows()[0].ingestSummary, result === true ? 'confirmed' : 'pending');
    assert.deepEqual(f.rows()[1], { id: 'old', aiStatus: 'summarizing' });
  }
});

test('待确认标记写入失败或写入结果未知时零调用，断在标记后只待核对', async () => {
  for (const committed of [false, true]) {
    const f = fixture();
    const save = f.store.save;
    f.store.save = next => { if (committed) save(next); throw new Error('lost'); };
    let calls = 0;
    const send = () => { calls++; return true; };
    await f.open().drain(send);
    assert.equal(calls, 0);
    f.store.save = save;
    await f.open().drain(send);
    assert.equal(calls, committed ? 0 : 1);
    assert.equal(f.rows()[0].ingestSummary, committed ? 'pending' : 'confirmed');
  }
});

test('提交后保存确认失败，重开不再计费；只读状态不能核销', async () => {
  const f = fixture();
  let calls = 0;
  await f.open().drain(() => { calls++; f.store.isWritable = () => false; return true; });
  assert.equal(await f.open().confirm('one'), 'failed');
  f.store.isWritable = () => true;
  await f.open().drain(() => { calls++; });
  assert.equal(calls, 1);
  assert.deepEqual(await f.open().pending(), ['one']);
});

test('旧状态、未知状态、已完成、无任务及读取失败均不会自动发出请求', async () => {
  const f = fixture();
  f.rows()[0].done = true;
  f.rows().push({ id: 'wrong', ingestSummary: 'other' }, { id: 'finished', ingestSummary: 'confirmed' });
  let calls = 0;
  const send = () => { calls++; };
  assert.deepEqual(await f.open().drain(send), { state: 'complete', submitted: 0 });
  f.store.load = () => { throw new Error('mock corruption'); };
  assert.deepEqual(await f.open().drain(send), { state: 'failed', submitted: 0 });
  assert.equal(await f.open().pending(), null);
  assert.equal(calls, 0);
});

test('明确未核销与核销后丢回执分开报告，用重读确认最终结果', async () => {
  const f = fixture();
  f.rows()[0].ingestSummary = 'pending';
  const save = f.store.save;
  f.store.save = () => false;
  assert.equal(await f.open().confirm('one'), 'failed');
  assert.deepEqual(await f.open().pending(), ['one']);
  f.store.save = next => { save(next); throw new Error('mock lost'); };
  assert.equal(await f.open().confirm('one'), 'pending');
  assert.deepEqual(await f.open().pending(), []);
  assert.equal(f.rows()[0].ingestSummary, 'confirmed');
});
