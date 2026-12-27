'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const assert = require('node:assert/strict');
const test = require('node:test');
const { sample, range, id } = require('./favorite-sample');

test('300 条建档后取消第 15 条，历史导入和总结均为零', async t => {
  const s = sample(t);
  await s.start();
  s.rows.splice(14, 1);
  const results = await s.rounds(4);
  t.diagnostic('新增数 ' + results.map(r => r.syncedCount) + '，排队 ' + s.queued.length);
  assert(results.every(r => r.ok));
  assert.equal(s.ids().length - 10, 0);
  assert.equal(s.queued.length, 0);
});

test('失效、取消、重复及跨页新增混合后只导入新增，保留已删记录的去重信息', async t => {
  const s = sample(t);
  await s.start();
  s.store.deleteTask(s.store.tasks[0].id);
  s.rows[6] = {};
  s.rows.splice(14, 1);
  s.rows.splice(0, 0, ...range(500, 170), 600, 601);
  const results = await s.rounds(8);
  t.diagnostic('每轮导入 ' + results.map(r => r.syncedCount));
  assert.equal(s.queued.length, 170);
  assert.deepEqual(new Set(s.ids()), new Set([...range(2, 9), ...range(500, 170)].map(id)));
  assert.equal(s.manager.state.pendingPage, undefined);
});

test('跨轮超过 3000 条仍保留旧边界，不复活已删任务或将历史误收', async t => {
  const s = sample(t, 30);
  await s.start();
  s.rows.unshift(...range(1000, 3150));
  const first = await s.manager.syncNow();
  assert.equal(first.syncedCount, 120);
  s.store.deleteTask(s.store.tasks.find(x => x.videoId === id(1003)).id);
  s.rows.splice(3150 + 14, 1);
  const rest = await s.rounds(55);
  t.diagnostic('应有 3150 个新作品，实际排队 ' + s.queued.length + '，最末次导入 ' + rest.at(-1).syncedCount);
  assert(rest.every(r => r.ok));
  assert.equal(s.queued.length, 3150);
  assert.equal(s.manager.state.pendingPage, undefined);
  assert(s.manager.state.knownIds.length <= 3000);
  const ids = s.ids();
  assert.equal(ids.length, 3159);
  assert.deepEqual(new Set(ids), new Set([...range(1, 10), ...range(1000, 3150).filter(n => n !== 1003)].map(id)));
});

test('旧列表已全部建档后全部取消，跨过 3000 条且每轮重新打开也要收齐 3150 条', async t => {
  const s = sample(t, 30);
  await s.start();
  s.rows = range(1000, 3150);
  const results = await s.rounds(60);
  t.diagnostic('逐轮重开 60 次，累计导入 ' + s.queued.length + '，末次消息 ' + results.at(-1).message);
  assert.equal(s.queued.length, 3150);
  assert.deepEqual(new Set(s.ids()), new Set([...range(1, 10), ...s.rows].map(id)));
  assert(results.every(r => r.ok));
  assert.equal(s.manager.state.pendingPage, undefined);
  assert.equal(s.manager.state.resumeScan, undefined);
  assert(s.manager.state.knownIds.length <= 3000);
  s.rows.unshift(5000);
  await s.rounds(2);
  assert.equal(s.queued.length, 3151);
  assert(s.ids().includes(id(5000)));
});

test('老账本失去全部参照时不能盲猜历史是新增，参照恢复后正常收齐', async t => {
  const s = sample(t);
  await s.start();
  s.rows = range(31, 270);
  const results = await s.rounds(4);
  assert.equal(s.queued.length, 0);
  assert.equal(s.ids().length, 10);
  assert(results.some(r => !r.ok));
  s.rows.unshift(400, 29);
  // 恢复前可能还要读完旧的探查，随后从顶部确认并回放。每轮不超过四页。
  await s.rounds(8);
  assert.equal(s.queued.length, 1);
  assert.deepEqual(new Set(s.ids()), new Set([400, ...range(1, 10)].map(id)));
});

test('有收藏时间下界时按微秒过滤，旧参照全部取消后仍可发现新增', async t => {
  const s = sample(t);
  const page = s.response;
  const floor = '1745000000000000';
  let phase = 'initial';
  s.response = (cursor, raw, args) => {
    if (phase === 'initial') {
      const first = page('');
      first.data.data.Cursor = floor;
      return first;
    }
    if (!cursor) {
      assert.equal(args[args.indexOf('--min-time') + 1], floor);
      return { ok: true, data: { open_id: s.account, Items: range(501, 30).map(n => ({ aweme_id: id(n) })),
        HasMore: true, Cursor: '1746000000000000' } };
    }
    assert(raw.includes('"MinTime":' + floor));
    return { ok: true, data: { open_id: s.account, Items: [{ aweme_id: id(531) }], HasMore: false } };
  };
  await s.start();
  phase = 'new';
  const result = await s.manager.syncNow();
  assert.equal(result.ok, true, result.message);
  assert.equal(result.syncedCount, 31);
  assert.equal(s.queued.length, 31);
});

test('旧账本探查后又有 60 条新增，不能提前提高收藏时间下界', async t => {
  const s = sample(t, 300);
  await s.start();
  const base = 1760000000000000n;
  // 收藏时刻以服务端为准，固定窗口取 [MinTime, MaxTime)，每页最多 30 条。
  let rows = range(1, 300).map(n => ({ n, time: base - BigInt(n) }));
  const add = (from, count) => {
    const first = rows[0].time + BigInt(count);
    rows.unshift(...range(from, count).map((n, i) => ({ n, time: first - BigInt(i) })));
  };
  s.response = (cursor, raw, args) => {
    const lower = raw.match(/"MinTime":(\d+)/)?.[1] || (args.includes('--min-time') ? args[args.indexOf('--min-time') + 1] : '0');
    const selected = rows.filter(row => row.time >= BigInt(lower) && (!cursor || row.time < BigInt(cursor)));
    const data = selected.slice(0, 30);
    return { ok: true, data: { open_id: s.account,
      Items: data.map(row => ({ aweme_id: id(row.n) })),
      HasMore: selected.length > 30, Cursor: String(data.at(-1)?.time || 0)
    } };
  };
  add(501, 150);
  await s.rounds(2);
  add(801, 60);
  const result = await s.rounds(8);
  t.diagnostic('各轮新增 ' + result.map(r => r.syncedCount));
  assert.equal(s.queued.length, 210);
  assert.deepEqual(new Set(s.ids()), new Set([...range(1, 10), ...range(501, 150), ...range(801, 60)].map(id)));
});

test('上一版补页把 3000 条账本挤得只剩 10 个旧编号时不能误收后面的历史', async t => {
  const s = sample(t, 30);
  await s.start();
  s.manager.state.knownIds = [...range(1000, 2990), ...range(1, 10)].map(id);
  s.manager.state.pendingPage = { openId: 'A', cursor: '2990', addedCount: 2990, knownTail: [] };
  delete s.manager.state.historyComplete;
  s.manager.persistState();
  s.rows = [...range(1000, 2990), ...range(11, 30)];
  s.reopen();
  const result = await s.manager.syncNow();
  t.diagnostic('旧边界受损时登记 ' + result.syncedCount);
  assert.equal(result.ok, false);
  assert.equal(s.queued.length, 0);
  assert.equal(s.ids().length, 10);
  assert.equal(s.manager.loadState().pendingPage.cursor, '2990');
});

test('旧作品重新收藏置顶，不漏掉它和后续旧作品之间的 40 个新增', async t => {
  const s = sample(t);
  await s.start();
  s.rows.splice(1, 0, ...range(901, 40));
  await s.rounds(4);
  assert.equal(s.queued.length, 40);
  assert.deepEqual(new Set(s.ids()), new Set([...range(1, 10), ...range(901, 40)].map(id)));
});

test('已命中过旧边界的游标失效后，不能沿用旧证明误收露出的历史', async t => {
  const s = sample(t);
  await s.start();
  s.rows.unshift(...range(501, 110));
  assert.equal((await s.manager.syncNow()).syncedCount, 110);
  s.rows.splice(110, 30);
  const page = s.response;
  s.response = () => ({ ok: false, data: { open_id: s.account }, error: { code: 'INVALID_CURSOR' } });
  const invalid = await s.manager.syncNow();
  assert.equal(invalid.ok, false);
  assert.match(invalid.message, /从顶部/);
  s.response = page;
  const results = await s.rounds(5);
  assert.equal(s.queued.length, 110);
  assert(results.some(r => !r.ok));
  assert.equal(s.ids().length, 120);
  const pending = s.manager.state.resumeScan || s.manager.state.pendingPage;
  assert.deepEqual(pending?.boundary, range(1, 30).map(id), '不能把本批已收的作品换作原边界');
  s.rows.splice(110, 0, 790, 29);
  await s.rounds(10);
  assert.equal(s.queued.length, 111);
  assert(s.ids().includes(id(790)));
});

test('取消末尾十条后补页遇到重复的旧首页，不能用它确认随后露出的历史', async t => {
  const s = sample(t);
  await s.start();
  s.rows = [...range(1, 20), ...range(31, 200)];
  const page = s.response;
  let replay = true;
  s.response = cursor => {
    if (cursor === '120' && replay) {
      replay = false;
      const result = page('');
      result.data.data.Cursor = '150';
      return result;
    }
    return page(cursor);
  };
  await s.rounds(5);
  assert.equal(s.queued.length, 0);
  assert.equal(s.ids().length, 10);
});

test('旧首尾作品都被重新收藏置顶，不能在第二个位置停止并漏掉 12 条新增', async t => {
  const s = sample(t);
  await s.start();
  const rows = [1, 30, ...range(501, 40), ...range(2, 28), ...range(31, 260)]
    .map((n, i) => ({ n, time: 1760000000000000n - BigInt(i) }));
  s.response = (cursor, raw, args) => {
    const lower = raw.match(/"MinTime":(\d+)/)?.[1] || (args.includes('--min-time') ? args[args.indexOf('--min-time') + 1] : '0');
    const available = rows.filter(r => r.time >= BigInt(lower) && (!cursor || r.time < BigInt(cursor)));
    const data = available.slice(0, 30);
    return { ok: true, data: { open_id: s.account,
      Items: data.map(r => ({ aweme_id: id(r.n) })),
      HasMore: available.length > 30, Cursor: String(data.at(-1)?.time || 0)
    } };
  };
  const results = await s.rounds(5);
  t.diagnostic('首尾重排后各轮导入 ' + results.map(r => r.syncedCount));
  assert.equal(s.queued.length, 40);
  assert.deepEqual(new Set(s.ids()), new Set([...range(1, 10), ...range(501, 40)].map(id)));
});

test('旧账本只有一个置顶参照，无法确认的候选不会被标成已完成', async t => {
  const s = sample(t);
  await s.start();
  const rows = [1, ...range(501, 40), ...range(31, 60)].map((n, i) => ({ n, time: 1760000000000000n - BigInt(i) }));
  s.response = (cursor, raw, args) => {
    const lower = raw.match(/"MinTime":(\d+)/)?.[1] || (args.includes('--min-time') ? args[args.indexOf('--min-time') + 1] : '0');
    const available = rows.filter(r => r.time >= BigInt(lower) && (!cursor || r.time < BigInt(cursor)));
    const data = available.slice(0, 30);
    return { ok: true, data: { open_id: s.account,
      Items: data.map(r => ({ aweme_id: id(r.n) })),
      HasMore: available.length > 30, Cursor: String(data.at(-1)?.time || 0)
    } };
  };
  const results = await s.rounds(5);
  t.diagnostic('单一参照各轮导入 ' + results.map(r => r.syncedCount));
  assert.equal(s.manager.state.historyFloor || '', '');
  assert.equal(s.queued.length, 0);
  assert.match(s.manager.getSnapshot().lastMessage, /无法确认/);
  rows.splice(41, 0, { n: 2, time: rows[41].time });
  await s.rounds(2);
  assert.equal(s.queued.length, 40);
});
