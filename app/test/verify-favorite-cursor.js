'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const test = require('node:test');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { sample, range, id } = require('./favorite-sample');

async function backlog(t) {
  const s = sample(t, 30);
  await s.start();
  s.rows.unshift(...range(1000, 150));
  assert.equal((await s.manager.syncNow()).syncedCount, 120);
  s.reopen();
  assert.equal(s.manager.state.pendingPage.cursor, '120');
  return s;
}

function checkAll(s) {
  assert.equal(s.queued.length, 151);
  assert.equal(new Set(s.queued).size, 151);
  assert.deepEqual(new Set(s.ids()), new Set([900, ...range(1000, 150), ...range(1, 10)].map(id)));
  assert.equal(s.manager.state.pendingPage, undefined);
  assert.equal(s.manager.state.resumeScan, undefined);
  const expected = [900, ...range(1000, 150)].map(id);
  const ordered = s.store.getSnapshot().tasks.map(t => t.videoId).filter(v => expected.includes(v));
  assert.deepEqual(ordered, expected, '重开后顶部新收藏在前，尾部补齐的收藏不能插到已导入作品之前');
}

test('保存的游标失效后重开重扫，找齐剩余 30 条及新收藏', async t => {
  const s = await backlog(t);
  const page = s.response;
  let stale = true;
  s.rows.unshift(900);
  s.response = cursor => {
    if (cursor === '120' && stale) return { ok: false, data: { open_id: s.account }, error: { code: 'INVALID_CURSOR', message: '分页凭据失效' } };
    if (!cursor) stale = false;
    return page(cursor);
  };
  const results = await s.rounds(5);
  t.diagnostic('后续导入 ' + results.map(r => r.syncedCount) + '，成功 ' + results.map(r => r.ok));
  assert(results.some(r => !r.ok && /从顶部/.test(r.message)), '真正触发游标重扫');
  checkAll(s);
});

test('暂时断网保留进度，恢复后从原位置接着读', async t => {
  const s = await backlog(t);
  const page = s.response;
  const before = s.manager.loadState().pendingPage;
  s.response = () => { throw new Error('网络中断'); };
  const res = await s.manager.syncNow();
  assert.equal(res.status, 'network_error');
  assert.deepEqual(s.manager.loadState().pendingPage, before);
  s.response = page;
  s.pages.length = 0;
  assert.equal((await s.manager.syncNow()).syncedCount, 30);
  assert.equal(s.pages[0], '120');
  s.rows.unshift(900);
  await s.rounds(2);
  checkAll(s);
});

test('跨轮循环游标不能反复假成功或永久占用进度', async t => {
  const s = await backlog(t);
  const page = s.response;
  let loop = true;
  s.response = cursor => {
    if (!cursor) loop = false;
    if (!loop) return page(cursor);
    const repeat = page('90');
    repeat.data.data.Cursor = String(Number(cursor) % 120 + 30);
    return repeat;
  };
  s.rows.unshift(900);
  await s.rounds(6);
  checkAll(s);
});

test('翻页看似成功但位置偏移，能从顶部核对并找回漏掉的新增', async t => {
  const s = await backlog(t);
  const page = s.response;
  let shifted = true;
  s.response = cursor => {
    if (shifted && cursor === '120') {
      shifted = false;
      return page('130');
    }
    return page(cursor);
  };
  s.rows.unshift(900);
  await s.rounds(6);
  checkAll(s);
});

test('重复内容换新游标时可恢复，不重复总结', async t => {
  const s = await backlog(t);
  const page = s.response;
  let stalled = true;
  s.response = c => {
    if (!c) stalled = false;
    if (!stalled) return page(c);
    const result = page('90');
    result.data.data.Cursor = String(Number(c) + 30);
    return result;
  };
  s.rows.unshift(900);
  await s.rounds(7);
  checkAll(s);
});

test('连续失效有上限，自动同步暂停后可手动恢复', async t => {
  const s = await backlog(t);
  const page = s.response;
  s.rows.unshift(900);
  s.response = c => {
    if (c === '120') return { ok: false, data: { open_id: s.account }, error: { message: '旧游标已失效' } };
    return page(c);
  };
  for (let i = 0; i < 7; i++) {
    const before = s.pages.length;
    await s.manager.syncNow({ reason: 'scheduled' });
    assert(s.pages.length - before <= 4);
    s.reopen();
  }
  const stopped = s.pages.length;
  const paused = await s.manager.syncNow({ reason: 'scheduled' });
  assert.equal(paused.ok, false);
  assert.equal(s.pages.length, stopped);
  assert.match(paused.message, /手动/);
  s.response = page;
  assert((await s.manager.syncNow({ reason: 'manual' })).ok);
  await s.rounds(5);
  checkAll(s);
});

test('空页始终返回不同游标时有限重扫，不能永久阻塞顶部', async t => {
  const s = await backlog(t);
  const page = s.response;
  s.rows.unshift(900);
  let empty = true;
  s.response = c => {
    if (!c) empty = false;
    if (!empty) return page(c);
    return { ok: true, data: { open_id: s.account, Items: [], HasMore: true, Cursor: String(Number(c) + 30) } };
  };
  await s.rounds(8);
  assert(s.pages.includes('120') && !empty, '实际补读游标并重回首页');
  checkAll(s);
});

test('错页漏掉 10 条且顶部又加 113 条，重扫跨轮仍按收藏原序展示', async t => {
  const s = await backlog(t);
  const page = s.response;
  let shifted = true;
  s.response = c => {
    if (shifted && c === '120') {
      shifted = false;
      return page('130');
    }
    return page(c);
  };
  assert.equal((await s.manager.syncNow()).syncedCount, 20);
  s.rows.unshift(...range(2000, 113));
  await s.rounds(5);
  const expected = [...range(2000, 113), ...range(1000, 150)].map(id);
  const actual = s.store.getSnapshot().tasks.map(t => t.videoId).filter(v => expected.includes(v));
  assert.equal(s.queued.length, 263);
  assert.deepEqual(actual, expected);
});

function repeatTaskIdCandidate(t) {
  const now = Date.now();
  const bytes = crypto.randomBytes;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(crypto, 'randomBytes', (size, ...args) =>
    size === 3 && !args.length ? Buffer.alloc(3, 0xab) : bytes(size, ...args));
  return `task-${now}-ababab`;
}

test('批量收藏与已有任务撞号，重开后笔记、总结和删除仍各自独立', async t => {
  const s = sample(t, 30);
  await s.start();
  repeatTaskIdCandidate(t);
  const [old] = s.store.ingestTasks({ title: '已有任务' }).items;
  s.reopen();
  s.rows.unshift(...range(1000, 120));
  assert.equal((await s.manager.syncNow()).syncedCount, 120);
  t.mock.reset();
  assert.equal(s.queued.length, 120);
  assert.equal(new Set([old.id, ...s.queued]).size, 121);

  const video = n => s.store.tasks.find(task => task.videoId === id(n));
  const first = video(1000).id;
  s.store.saveNote(first, '第一条笔记');
  s.store.applyAiSummaryResult(video(1001).id, { summary: '第二条总结' });
  assert.equal(s.store.deleteTask(video(1002).id), true);
  s.reopen();
  assert.equal(video(1000).note.text, '第一条笔记');
  assert.equal(video(1001).summary, '第二条总结');
  assert.equal(video(1002), undefined);
  assert.equal(s.store.tasks.find(task => task.id === old.id).title, '已有任务');
  const again = s.store.ingestTasks({ videoId: id(1000) }, 'douyin-cli');
  assert.equal(again.items[0].id, first);
  assert.equal(s.store.tasks.length, 10 + 1 + 120 - 1);
});

test('自动编号给同批后面的指定编号让位，重复指定仍更新原任务', t => {
  const s = sample(t);
  const reserved = repeatTaskIdCandidate(t);
  const { items } = s.store.ingestTasks([{ title: '自动' }, { id: reserved, title: '指定' }], 'api');
  assert.notEqual(items[0].id, reserved);
  assert.equal(items[1].id, reserved);
  s.store.ingestTasks({ id: reserved, summary: '更新总结' }, 'api');
  s.reopen();
  assert.equal(s.store.tasks.length, 2);
  assert.equal(s.store.tasks.find(task => task.id === reserved).summary, '更新总结');
  assert.equal(s.store.tasks.find(task => task.id === items[0].id).title, '自动');
});
