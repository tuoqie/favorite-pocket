'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTransactions } = require('../src/main/ingest-transactions');

test('串行读取权威快照，提交完成前后来的请求不能抢读', async () => {
  const log = [];
  let saved = [];
  const transact = createTransactions({
    isWritable: () => true,
    load: () => { log.push('load'); return saved; },
    save: async (next, before) => {
      assert.equal(before, saved);
      log.push('start');
      await new Promise(resolve => setImmediate(resolve));
      saved = next;
      log.push('finish');
      return true;
    }
  });
  const add = () => transact(rows => rows.length ? { value: 'seen' } : { next: [{ id: 'test' }], value: 'new' });
  assert.deepEqual(await Promise.all([add(), add()]), [
    { state: 'committed', value: 'new' }, { state: 'unchanged', value: 'seen' }
  ]);
  assert.deepEqual(log, ['load', 'start', 'finish', 'load']);
});

test('主文件可能已提交、回执丢失和未确认都不能当成明确失败或成功', async () => {
  for (const result of [new Error('mock private detail'), undefined, null, false, true]) {
    const transact = createTransactions({
      isWritable: () => true, load: () => [],
      save() { if (result instanceof Error) throw result; return result; }
    });
    const state = result === true ? 'committed' : result === false ? 'failed' : 'pending';
    assert.deepEqual(await transact(() => ({ next: [{ id: 'test' }], value: 1 })), { state, value: 1 });
  }
});

test('只读、读取损坏、计划错误、读取后切为只读都零写入，恢复后仍能使用同一队列', async () => {
  let mode = 'readonly', saves = 0;
  const transact = createTransactions({
    isWritable: () => mode !== 'readonly',
    load: () => {
      if (mode === 'broken') throw new Error('fixture');
      if (mode === 'invalid') return null;
      if (mode === 'switch') mode = 'readonly';
      return [];
    },
    save: () => { saves++; return true; }
  });
  const add = () => transact(() => {
    if (mode === 'throw') throw new Error('fixture');
    return { next: [{ id: 'sample' }] };
  });
  for (mode of ['readonly', 'broken', 'invalid', 'switch', 'throw']) {
    assert.equal((await add()).state, 'failed');
  }
  assert.equal(saves, 0);
  mode = 'ready';
  assert.equal((await add()).state, 'committed');
  assert.equal(saves, 1);
});
