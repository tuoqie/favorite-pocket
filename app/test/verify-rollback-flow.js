'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { assertSyncRollbackReady } = require('../scripts/check-sync-rollback');

const ID_BASE = 7700000000000000000n;
function favorite(offset, opts = {}) {
  const videoId = opts.videoId || String(ID_BASE + BigInt(offset));
  return { aweme_id: videoId, desc: opts.title || `离线收藏 ${offset}`, author: { nickname: '隔离测试作者' } };
}
function page(items, { hasMore = false, cursor = '' } = {}) {
  return { ok: true, data: { open_id: 'offline-account', data: { Items: items, HasMore: hasMore, Cursor: cursor } } };
}
function readCursor(args) {
  const marker = args.find((arg) => String(arg).startsWith('@'));
  if (!marker) return '';
  return fs.readFileSync(marker.slice(1), 'utf8').match(/"MaxTime":(\d+)/)?.[1] || '';
}
function harness(appDir, dataDir, state) {
  const { PocketStore } = require(path.join(appDir, 'src', 'main', 'store'));
  const { DouyinAutoSyncManager } = require(path.join(appDir, 'src', 'main', 'douyin-sync'));
  const envConfig = { envMode: 'test', isolated: true, dataDir, workspaceRoot: path.dirname(dataDir), dataReadOnly: false };
  const store = new PocketStore(dataDir, { envConfig });
  const calls = [];
  const manager = new DouyinAutoSyncManager({
    store, envConfig,
    cliRunner: async (args) => {
      if (args[0] === 'auth') return { ok: true, data: { logged_in: true, credential_status: 'valid', open_id: 'offline-account' } };
      const cursor = readCursor(args);
      state.cursors.push(cursor);
      const index = cursor ? Number(cursor) : 0;
      const rows = state.rows.slice(index * 30, index * 30 + 30);
      return page(rows, { hasMore: index * 30 + rows.length < state.rows.length, cursor: index * 30 + rows.length < state.rows.length ? String(index + 1) : '' });
    },
    imageDownloader: async () => null,
    enqueueSummarize: (taskIds) => calls.push([...taskIds]),
    onChanged: () => {}
  });
  return { store, manager, calls };
}

/** Safe rollback acceptance using only local store and sync modules. */
async function verifyRollback(currentApp, oldApp, assertReady = assertSyncRollbackReady) {
  assert.equal(path.isAbsolute(currentApp), true);
  assert.equal(path.isAbsolute(oldApp), true);
  assert.equal(typeof assertReady, 'function');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-rollback-flow-'));
  const initialRows = Array.from({ length: 30 }, (_, i) => favorite(i + 151));
  const incrementalRows = Array.from({ length: 150 }, (_, i) => favorite(i + 1));
  const state = { rows: initialRows, cursors: [] };
  const baselineIds = new Set(initialRows.map((row) => row.aweme_id));
  const evidence = [];
  try {
    const current = harness(currentApp, dataDir, state);
    current.store.tasks = [];
    current.store.persistTasks();
    current.store.writeJsonAtomic(current.manager.syncFile, {
      openId: 'offline-account', baselineInitialized: false, knownIds: []
    });
    current.manager.state = current.manager.loadState();
    const baseline = await current.manager.syncNow({ reason: 'offline-baseline' });
    assert.equal(baseline.ok, true);
    assert.equal(baseline.knownCount, 30);
    assert.equal(current.store.tasks.length, 10);
    assert.deepEqual(current.manager.state.knownIds, [...baselineIds]);
    state.rows = [...incrementalRows, ...initialRows];
    const first = await current.manager.syncNow({ reason: 'offline-rollback-probe' });
    assert.equal(first.ok, true);
    assert.equal(first.syncedCount, 120);
    assert.equal(current.manager.state.pendingPage?.cursor, '4');
    assert.deepEqual(new Set(incrementalRows.slice(0, 120).map((row) => row.aweme_id)), new Set(current.store.tasks.slice(0, 120).map((task) => task.videoId)));
    evidence.push(`baseline=${baseline.knownCount}/10 tasks; first current sync=${first.syncedCount}, pending=4`);
    assert.throws(() => assertReady(dataDir, dataDir), /未完成/, '未补齐时必须拒绝直接回退');

    let settled = false;
    for (let round = 0; round < 10; round++) {
      const result = await current.manager.syncNow({ reason: 'offline-rollback-complete' });
      assert.equal(result.ok, true);
      const pending = current.manager.state.pendingPage || current.manager.state.resumeScan;
      if (pending) assert.throws(() => assertReady(dataDir, dataDir), /未完成/);
      evidence.push(`current completion round ${round + 1}: synced=${result.syncedCount || 0}, pending=${Boolean(pending)}`);
      if (!pending && (result.syncedCount || 0) === 0) { settled = true; break; }
    }
    assert.equal(settled, true, '当前版未在 10 轮内清空补页状态');
    assert.throws(() => assertReady(dataDir, dataDir), /首页/, '不能复用同一份成功快照充当两次同步');
    const checkpoint = fs.mkdtempSync(path.join(dataDir, 'settled-'));
    for (const suffix of ['', '.bak']) {
      const name = 'douyin-sync.json' + suffix;
      fs.copyFileSync(path.join(dataDir, name), path.join(checkpoint, name));
    }
    const check = await current.manager.syncNow({ reason: 'manual' });
    assert.equal(check.ok, true);
    assert.equal(check.syncedCount, 0);
    assert.deepEqual(new Set(current.calls.flat()), new Set(current.store.tasks.map(task => task.id)));
    assert.equal(current.calls.flat().length, 160, '原版每个作品只应入队一次');
    const allIncrementalIds = new Set(incrementalRows.map((row) => row.aweme_id));
    assert.deepEqual(new Set(current.store.tasks.map((task) => task.videoId).filter(Boolean)), new Set([...allIncrementalIds, ...initialRows.slice(0, 10).map((row) => row.aweme_id)]));
    assert.equal(current.store.tasks.filter((task) => allIncrementalIds.has(task.videoId)).length, 150);

    const imported = current.store.tasks.find((task) => task.videoId === favorite(1).aweme_id);
    const deleted = current.store.tasks.find((task) => task.videoId === favorite(2).aweme_id);
    assert(imported && deleted);
    const imageBytes = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAH/AP/EABQQAQAAAAAAAAAAAAAAAAAAABD/2gAIAQEAAQUCIf/EABQRAQAAAAAAAAAAAAAAAAAAABD/2gAIAQMBAT8BIf/EABQRAQAAAAAAAAAAAAAAAAAAABD/2gAIAQIBAT8BIf/EABQQAQAAAAAAAAAAAAAAAAAAABD/2gAIAQEABj8CIf/Z', 'base64');
    const imageName = 'rollback-preserved.jpg';
    fs.writeFileSync(path.join(current.store.imagesDir, imageName), imageBytes);
    const image = pathToFileURL(path.join(current.store.imagesDir, imageName)).href;
    current.store.applyAiSummaryResult(imported.id, { imageUrl: image, imageUrls: [image] });
    current.store.saveNote(imported.id, '回退前保留的笔记');
    current.store.setDone(imported.id, true);
    current.store.deleteTask(deleted.id);
    const [added] = current.store.ingestTasks([{ kind: 'note', title: '新建手写记录', summarize: false }]).items;
    current.store.saveNote(added.id, '补页之后新增的笔记\n第二行');
    assert.doesNotThrow(() => assertReady(checkpoint, dataDir), '补齐并另查一次后应允许回退');
    const damaged = fs.mkdtempSync(path.join(dataDir, 'bad-'));
    const write = obj => {
      const file = path.join(damaged, 'douyin-sync.json');
      fs.writeFileSync(file, JSON.stringify(obj));
      fs.copyFileSync(file, file + '.bak');
    };
    const synced = current.manager.loadState();
    for (const change of [{ openId: 'other' }, { lastStatus: 'error' }, { knownIds: [] },
      { resumeScan: { openId: synced.openId } }, { pendingPage: { cursor: '4' } }, { historyUncertain: true }, { lastAddedCount: 1 }]) {
      write({ ...synced, ...change });
      assert.throws(() => assertReady(checkpoint, damaged), /未完成|禁止回退|首页/);
    }
    write(synced);
    fs.appendFileSync(path.join(damaged, 'douyin-sync.json'), ' ');
    assert.throws(() => assertReady(checkpoint, damaged), /镜像/);
    evidence.push('blocked while pending, fresh head checked, preserved latest notes/edits/deletion/image');
    const currentStore = require(path.join(currentApp, 'src', 'main', 'store')).PocketStore;
    const reopenedBefore = new currentStore(dataDir, { envConfig: current.store.envConfig });
    assert.equal(reopenedBefore.tasks.find((task) => task.id === imported.id).note.text, '回退前保留的笔记');
    assert.equal(reopenedBefore.tasks.some((task) => task.id === deleted.id), false);

    state.rows = [favorite(999), ...state.rows];
    const old = harness(oldApp, dataDir, state);
    for (let round = 0; round < 3; round++) {
      const result = await old.manager.syncNow({ reason: `offline-old-round-${round + 1}` });
      assert.equal(result.ok, true);
      evidence.push(`old round ${round + 1}: synced=${result.syncedCount || 0}`);
    }
    const oldStore = require(path.join(oldApp, 'src', 'main', 'store')).PocketStore;
    const reopened = new oldStore(dataDir, { envConfig: old.store.envConfig });
    const kept = reopened.tasks.find((task) => task.id === imported.id);
    assert(kept);
    assert.equal(kept.note.text, '回退前保留的笔记');
    assert.equal(kept.done, true);
    assert.equal(kept.imageUrl, image);
    assert.deepEqual(kept.imageUrls, [image]);
    assert.equal(reopened.tasks.find(task => task.id === added.id).note.text, '补页之后新增的笔记\n第二行');
    assert.deepEqual(reopened.tasks.filter(task => task.videoId !== favorite(999).aweme_id), reopenedBefore.tasks);
    assert.equal(reopened.tasks.some((task) => task.id === deleted.id), false);
    assert.deepEqual(fs.readFileSync(path.join(old.store.imagesDir, imageName)), imageBytes);
    assert.equal(reopened.tasks.filter((task) => task.videoId === favorite(999).aweme_id).length, 1);
    const queued = old.calls.flat();
    assert.equal(new Set(queued).size, queued.length, 'AI 入队不得重复');
    assert.equal(queued.filter((id) => id === reopened.tasks.find((task) => task.videoId === favorite(999).aweme_id).id).length, 1);
    assert.equal(queued.length, 1);
    assert.equal(reopened.tasks.length, 161);
    // 不能只证明旧版读得出来。继续在回退版增删、写笔记/图片、改完成状态，再重新加载核对。
    const [after] = reopened.ingestTasks([{ kind: 'note', title: '回退后新增', summarize: false }]).items;
    const [disposable] = reopened.ingestTasks([{ kind: 'note', title: '回退后删除', summarize: false }]).items;
    reopened.saveNote(after.id, '回退后第一行\n回退后第二行');
    reopened.saveNote(added.id, '回退后修改原有笔记');
    reopened.setDone(imported.id, false);
    reopened.setDone(after.id, true);
    const secondImage = path.join(reopened.imagesDir, 'post-rollback.jpg');
    reopened.writeImageFile(secondImage, imageBytes);
    reopened.applyAiSummaryResult(after.id, { imageUrl: pathToFileURL(secondImage).href });
    assert(reopened.deleteTask(disposable.id));
    const final = harness(oldApp, dataDir, state);
    const last = await final.manager.syncNow({ reason: 'manual' });
    assert(last.ok && last.syncedCount === 0);
    assert.equal(final.calls.length, 0);
    const records = new oldStore(dataDir, { envConfig: old.store.envConfig }).tasks;
    assert.equal(records.find(x => x.id === after.id).note.text, '回退后第一行\n回退后第二行');
    assert.equal(records.find(x => x.id === after.id).imageUrl, pathToFileURL(secondImage).href);
    assert.deepEqual(fs.readFileSync(secondImage), imageBytes);
    assert.equal(records.find(x => x.id === added.id).note.text, '回退后修改原有笔记');
    assert.equal(records.find(x => x.id === after.id).done, true);
    assert.equal(records.find(x => x.id === kept.id).done, false);
    assert(!records.some(x => x.id === disposable.id || x.id === deleted.id));
    assert.equal(records.length, 162);
    evidence.push('post-rollback add/edit/delete/done/notes/images, reopen + sync: PASS (162 final tasks)');
    return { evidence, taskCount: records.length };
  } finally {
    if (path.dirname(dataDir) === os.tmpdir() && path.basename(dataDir).startsWith('pocket-test-rollback-flow-')) fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

module.exports = { verifyRollback };

if (require.main === module) {
  const test = require('node:test');
  test('补页中禁止回退，补齐且重新核对后重开仍能同步并保留最新改动', async () => {
    const app = path.resolve(__dirname, '..');
    await verifyRollback(app, app);
  });
}
