'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { PocketStore } = require('../src/main/store');
const { DouyinAutoSyncManager } = require('../src/main/douyin-sync');

const ID_BASE = 7700000000000000000n;

function favorite(offset, opts = {}) {
  const videoId = opts.videoId || String(ID_BASE + BigInt(offset));
  const row = {
    aweme_id: videoId,
    desc: opts.title || `收藏 ${offset}`,
    author: { nickname: opts.author || '隔离测试作者' }
  };
  if (opts.imageCount) {
    row.images = Array.from({ length: opts.imageCount }, (_, index) => ({
      url_list: [`https://example.invalid/${videoId}/${index + 1}.webp`]
    }));
  }
  return row;
}

function page(items, { hasMore = false, cursor = '' } = {}) {
  return {
    ok: true,
    data: { data: { Items: items, HasMore: hasMore, Cursor: cursor } }
  };
}

function readCursorArgument(args) {
  const marker = args.find((arg) => String(arg).startsWith('@'));
  if (!marker) return '';
  const raw = fs.readFileSync(marker.slice(1), 'utf8');
  return raw.match(/"MaxTime":(\d+)/)?.[1] || '';
}

function createHarness(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-favorites-'));
  const envConfig = {
    envMode: 'test',
    isolated: true,
    dataDir,
    workspaceRoot: path.dirname(dataDir),
    dataReadOnly: false
  };
  const store = new PocketStore(dataDir, { envConfig });
  store.tasks = [];
  store.persistTasks();
  store.settings.ai.autoSummarize = options.autoSummarize !== false;
  store.settings.douyinSync = { enabled: true, intervalMinutes: 30 };
  store.writeJsonAtomic(store.settingsFile, store.settings);

  store.writeJsonAtomic(path.join(dataDir, 'douyin-sync.json'), {
    openId: 'account-a', baselineInitialized: false, knownIds: []
  });
  const calls = { cli: [], downloads: [], enqueues: [], changes: [] };
  const manager = new DouyinAutoSyncManager({
    store,
    envConfig,
    cliRunner: async (args, cliOptions) => {
      calls.cli.push({ args: [...args], options: cliOptions });
      if (args[0] === 'auth') {
        return {
          ok: true,
          data: {
            logged_in: true,
            credential_status: 'valid',
            open_id: options.openId || 'account-a'
          }
        };
      }
      return options.favorites(args, readCursorArgument(args), calls);
    },
    imageDownloader: async (urlList, imagesDir, baseName) => {
      calls.downloads.push({ urlList: [...urlList], imagesDir, baseName });
      if (options.imageDownloader) {
        return options.imageDownloader(urlList, imagesDir, baseName, calls);
      }
      return `file:///${baseName}.jpg`;
    },
    enqueueSummarize: (ids, enqueueOptions) => {
      calls.enqueues.push({ ids: [...ids], options: enqueueOptions });
    },
    onChanged: (reason) => calls.changes.push(reason)
  });

  t.after(() => {
    const base = path.basename(dataDir);
    assert.match(base, /^pocket-test-favorites-/);
    assert.equal(path.dirname(dataDir), os.tmpdir());
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { store, manager, calls };
}

function taskVideoIds(store) {
  return store.tasks.map((task) => task.videoId).filter(Boolean);
}

test('首次同步断网时不保存半截基线，恢复后从首页重新建立', async (t) => {
  let attempt = 0;
  const cursors = [];
  const { manager } = createHarness(t, {
    favorites: async (_args, cursor) => {
      cursors.push(cursor);
      if (attempt === 0) {
        if (!cursor) return page(Array.from({ length: 10 }, (_, i) => favorite(i + 1)), { hasMore: true, cursor: '8888888888888888888' });
        attempt++;
        throw new Error('模拟断网');
      }
      return page(Array.from({ length: 30 }, (_, i) => favorite(i + 1)));
    }
  });

  const failed = await manager.syncNow({ reason: 'scheduled' });
  const recovered = await manager.syncNow({ reason: 'manual' });

  assert.equal(failed.ok, false);
  assert.equal(failed.baselineInitialized, false);
  assert.equal(recovered.ok, true);
  assert.deepEqual(cursors, ['', '8888888888888888888', '']);
});

test('增量同步保留 19 位作品编号和翻页游标原文', async (t) => {
  const longId = '7000000000000000101';
  const longCursor = '9223372036854775807';
  const { store, manager } = createHarness(t, {
    favorites: async (_args, cursor) => cursor
      ? page([favorite(2, { videoId: longId })])
      : page([favorite(1)], { hasMore: true, cursor: longCursor })
  });
  manager.state.baselineInitialized = true;
  manager.state.openId = 'account-a';
  manager.state.knownIds = [String(ID_BASE - 1n)];
  manager.persistState();

  const result = await manager.syncNow({ reason: 'manual' });

  assert.equal(result.ok, true);
  assert(taskVideoIds(store).includes(longId));
  assert(manager.state.knownIds.includes(longId));
});

test('手动与定时同步同时触发时只执行一次同步和一次总结入队', async (t) => {
  let releaseFavorites;
  let favoritesCalls = 0;
  const gate = new Promise((resolve) => { releaseFavorites = resolve; });
  const { manager, calls } = createHarness(t, {
    favorites: async () => {
      favoritesCalls++;
      await gate;
      return page(Array.from({ length: 30 }, (_, i) => favorite(i + 1)));
    }
  });

  const manual = manager.syncNow({ reason: 'manual' });
  const scheduled = manager.syncNow({ reason: 'scheduled' });
  releaseFavorites();
  const [manualResult, scheduledResult] = await Promise.all([manual, scheduled]);

  assert.deepEqual(scheduledResult, manualResult);
  assert.equal(favoritesCalls, 1);
  assert.equal(calls.enqueues.length, 1);
  assert.equal(new Set(calls.enqueues[0].ids).size, 10);
});

test('切换账号时保留原基线，新账号不能接管账本', async (t) => {
  const { manager, store, calls } = createHarness(t, {
    openId: 'account-b',
    favorites: async () => page(Array.from({ length: 30 }, (_, i) => favorite(i + 101)))
  });
  manager.state.openId = 'account-a';
  manager.state.baselineInitialized = true;
  manager.state.knownIds = [favorite(1).aweme_id];
  manager.persistState();
  const before = manager.loadState();
  const result = await manager.syncNow({ reason: 'manual' });
  assert.equal(result.status, 'account_unverified');
  assert.equal(calls.cli.some(call => call.args[0] === 'user'), false);
  assert.equal(store.tasks.length + calls.enqueues.length, 0);
  assert.deepEqual(manager.loadState(), before);
});

test('图文同步按原顺序尝试前 6 张，跳过失败图片且只总结一次', async (t) => {
  const imagePost = favorite(500, { imageCount: 7 });
  const { store, manager, calls } = createHarness(t, {
    favorites: async () => page([imagePost]),
    imageDownloader: async (_urls, _dir, baseName) => baseName.endsWith('-2') ? null : `file:///${baseName}.jpg`
  });
  manager.state.baselineInitialized = true;
  manager.state.openId = 'account-a';
  manager.state.knownIds = [favorite(1).aweme_id];
  manager.persistState();

  const result = await manager.syncNow({ reason: 'manual' });
  const task = store.tasks.find((item) => item.videoId === imagePost.aweme_id);

  assert.equal(result.syncedCount, 1);
  assert.equal(task.kind, 'note');
  assert.equal(calls.downloads.length, 6);
  assert.deepEqual(calls.downloads.map((item) => item.baseName), [1, 2, 3, 4, 5, 6].map((n) => `dy-${imagePost.aweme_id}-${n}`));
  assert.deepEqual(task.imageUrls, [1, 3, 4, 5, 6].map((n) => `file:///dy-${imagePost.aweme_id}-${n}.jpg`));
  assert.equal(calls.enqueues.length, 1);
  assert.deepEqual(calls.enqueues[0].ids, [task.id]);
});

test('重复作品保留原笔记、完成状态、图片和总结，不再次入队', async (t) => {
  const duplicate = favorite(700, { imageCount: 3 });
  const { store, manager, calls } = createHarness(t, {
    favorites: async () => page([duplicate])
  });
  store.ingestTasks([{
    kind: 'note',
    videoId: duplicate.aweme_id,
    title: '原题目',
    summary: '已经完成的总结',
    imageUrls: ['file:///original-1.jpg'],
    note: '不能丢失的笔记',
    done: true,
    summarize: false
  }], 'manual');
  const original = store.tasks.find((item) => item.videoId === duplicate.aweme_id);
  original.aiStatus = 'ready';
  store.persistTasks();
  manager.state.baselineInitialized = true;
  manager.state.openId = 'account-a';
  manager.state.knownIds = [favorite(1).aweme_id];
  manager.persistState();

  const result = await manager.syncNow({ reason: 'manual' });
  const after = store.tasks.find((item) => item.videoId === duplicate.aweme_id);

  assert.equal(result.syncedCount, 0);
  assert.equal(after.note.text, '不能丢失的笔记');
  assert.equal(after.done, true);
  assert.equal(after.summary, '已经完成的总结');
  assert.deepEqual(after.imageUrls, ['file:///original-1.jpg']);
  assert.equal(calls.downloads.length, 0);
  assert.equal(calls.enqueues.length, 0);
});

test('首次同步只从原列表前 10 个位置导入，不用第 11 个位置补足重复项', async (t) => {
  const firstTen = [favorite(1), favorite(1), ...Array.from({ length: 8 }, (_, i) => favorite(i + 2))];
  const remaining = Array.from({ length: 22 }, (_, i) => favorite(i + 10));
  const { store, manager } = createHarness(t, {
    favorites: async () => page([...firstTen, ...remaining])
  });

  const result = await manager.syncNow({ reason: 'manual' });

  assert.equal(result.ok, true);
  assert.equal(result.syncedCount, 9);
  assert.deepEqual(taskVideoIds(store), [...new Set(firstTen.map((item) => item.aweme_id))]);
});

test('首次同步只登记最近 30 个不同作品编号', async (t) => {
  const pageOne = Array.from({ length: 29 }, (_, i) => favorite(i + 1));
  const pageTwo = Array.from({ length: 30 }, (_, i) => favorite(i + 30));
  const { manager } = createHarness(t, {
    favorites: async (_args, cursor) => cursor
      ? page(pageTwo)
      : page(pageOne, { hasMore: true, cursor: '9999999999999999999' })
  });

  const result = await manager.syncNow({ reason: 'manual' });

  assert.equal(result.ok, true);
  assert.equal(result.knownCount, 30);
  assert.equal(manager.state.knownIds.length, 30);
});

test('首次同步遇到有下一页但缺少有效游标时保留未完成状态', async (t) => {
  const { manager } = createHarness(t, {
    favorites: async () => page(Array.from({ length: 10 }, (_, i) => favorite(i + 1)), { hasMore: true })
  });

  const result = await manager.syncNow({ reason: 'manual' });

  assert.equal(result.ok, false);
  assert.equal(result.baselineInitialized, false);
  assert.equal(manager.state.knownIds.length, 0);
});

test('首次同步遇到重复游标时保留未完成状态', async (t) => {
  let pageNumber = 0;
  const repeatedCursor = '8111111111111111111';
  const { manager } = createHarness(t, {
    favorites: async () => {
      pageNumber++;
      return page(
        Array.from({ length: 10 }, (_, i) => favorite((pageNumber - 1) * 10 + i + 1)),
        { hasMore: true, cursor: repeatedCursor }
      );
    }
  });

  const result = await manager.syncNow({ reason: 'manual' });

  assert.equal(result.ok, false);
  assert.equal(result.baselineInitialized, false);
  assert.equal(manager.state.knownIds.length, 0);
});

test('首轮不足 30 条且确实到底时，跨页按原位置计算前十，忽略无效编号', async (t) => {
  const { store, manager } = createHarness(t, {
    favorites: async (_args, cursor) => cursor
      ? page(Array.from({ length: 7 }, (_, i) => favorite(i + 6)))
      : page([favorite(1), {}, favorite(3), favorite(4), favorite(5)], { hasMore: true, cursor: '123' })
  });
  const result = await manager.syncNow();
  assert.equal(result.ok, true);
  assert.equal(result.knownCount, 11);
  assert.deepEqual(taskVideoIds(store), [1, 3, 4, 5, 6, 7, 8, 9, 10].map(i => favorite(i).aweme_id));
});

test('缺作品列表或缺翻页标记时不把异常响应当空末页', async t => {
  for (const data of [{}, { Items: [favorite(2)] }, { HasMore: false }]) {
    const { manager, store } = createHarness(t, { favorites: async () => ({ ok: true, data }) });
    assert.equal((await manager.syncNow()).ok, false);
    assert.equal(manager.loadState().baselineInitialized, false);
    assert.equal(store.tasks.length, 0);
  }
});

test('首次同步遇到已完成作品时，重开后保留原笔记和完成状态，只总结新作品', async t => {
  const { manager, store, calls } = createHarness(t, { favorites: async () => page([favorite(1), favorite(2)]) });
  const [old] = store.ingestTasks([{ title: '原任务', videoId: favorite(1).aweme_id, done: true, note: '保留原文' }]).items;
  assert.equal((await manager.syncNow()).syncedCount, 1);
  const reopened = new PocketStore(store.dataDir, { envConfig: store.envConfig });
  const saved = reopened.tasks.find(item => item.id === old.id);
  assert.equal(saved.note.text, '保留原文');
  assert.equal(saved.done, true);
  assert.equal(reopened.tasks.length, 2);
  assert.deepEqual(calls.enqueues.map(c => c.ids), [[reopened.tasks.find(item => item.id !== old.id).id]]);
});

test('超过四页的增量收藏可以在后续同步继续补齐', async (t) => {
  const pages = Array.from({ length: 5 }, (_, pageIndex) =>
    Array.from({ length: 30 }, (_, itemIndex) => favorite(pageIndex * 30 + itemIndex + 1))
  );
  const cursors = ['1000000000000000001', '1000000000000000002', '1000000000000000003', '1000000000000000004'];
  const { store, manager } = createHarness(t, {
    autoSummarize: false,
    favorites: async (_args, cursor) => {
      const pageIndex = cursor ? cursors.indexOf(cursor) + 1 : 0;
      return page(pages[pageIndex], {
        hasMore: pageIndex < pages.length - 1,
        cursor: cursors[pageIndex] || ''
      });
    }
  });
  manager.state.baselineInitialized = true;
  manager.state.openId = 'account-a';
  manager.state.knownIds = [String(ID_BASE - 1n)];
  manager.persistState();

  const first = await manager.syncNow({ reason: 'scheduled' });
  const second = await manager.syncNow({ reason: 'scheduled' });

  assert.equal(first.syncedCount, 120);
  assert.equal(second.syncedCount, 30);
  assert.equal(new Set(taskVideoIds(store)).size, 150);
});

test('增量翻页中断或游标停滞时不提交半截结果，恢复后从首页重扫', async t => {
  const visited = [];
  let attempt = 0;
  const { manager, store, calls } = createHarness(t, {
    favorites: async (_, cursor) => {
      visited.push(cursor);
      if (!cursor) return page([favorite(1)], { hasMore: true, cursor: '501' });
      if (++attempt === 1) throw new Error('网络中断');
      if (attempt === 2) return page([favorite(2)], { hasMore: true, cursor });
      return page([favorite(1), favorite(2)]);
    }
  });
  manager.state.baselineInitialized = true;
  manager.state.openId = 'account-a';
  manager.state.knownIds = [favorite(10).aweme_id];
  manager.persistState();
  const before = manager.loadState();
  for (let i = 0; i < 2; i++) {
    assert.equal((await manager.syncNow()).ok, false);
    assert.deepEqual(manager.loadState().knownIds, [favorite(10).aweme_id]);
    assert.deepEqual(manager.loadState(), before);
    assert.deepEqual(store.tasks, []);
  }
  assert.equal((await manager.syncNow()).syncedCount, 2);
  assert.deepEqual(visited, ['', '501', '', '501', '', '501']);
  assert.equal(calls.enqueues.length, 1);
  assert.equal(new Set(calls.enqueues[0].ids).size, 2);
});

test('补页重开后仍保留已知作品的连续计数，不越过原有 30 条导入历史收藏', async t => {
  const old = Array.from({ length: 30 }, (_, i) => favorite(i + 300));
  const cursors = [];
  const { manager, store } = createHarness(t, {
    favorites: async (_, cursor) => {
      cursors.push(cursor);
      const index = Number(cursor);
      if (index < 3) return page([favorite(index + 1)], { hasMore: true, cursor: String(index + 1) });
      if (index === 3) return page(old.slice(0, 20), { hasMore: true, cursor: '4' });
      return page([...old.slice(19), favorite(999)]);
    }
  });
  manager.state.baselineInitialized = true;
  manager.state.openId = 'account-a';
  manager.state.knownIds = old.map(item => item.aweme_id);
  assert.equal((await manager.syncNow()).syncedCount, 3);
  manager.state = manager.loadState();
  assert.equal((await manager.syncNow()).syncedCount, 0);
  assert.deepEqual(cursors, ['', '1', '2', '3', '4']);
  assert.equal(store.tasks.length, 3);
});

test('补页中断后能继续，换号时暂停，原账号回来后从原进度续读', async t => {
  const cursors = [];
  let failOnce = true;
  const options = {
    openId: 'account-a',
    favorites: async (_, cursor) => {
      cursors.push(cursor);
      if (options.openId === 'account-b') return page([favorite(80)]);
      if (cursor === '4' && failOnce) {
        failOnce = false;
        throw new Error('网络中断');
      }
      return page([favorite(Number(cursor) + 1)], { hasMore: true, cursor: String(Number(cursor) + 1) });
    }
  };
  const { manager } = createHarness(t, options);
  manager.state.baselineInitialized = true;
  manager.state.openId = 'account-a';
  assert.equal((await manager.syncNow()).syncedCount, 4);
  assert.equal((await manager.syncNow()).ok, false);
  manager.state = manager.loadState();
  assert.equal((await manager.syncNow()).syncedCount, 4);
  options.openId = 'account-b';
  const before = manager.loadState();
  assert.equal((await manager.syncNow()).status, 'account_unverified');
  assert.deepEqual(cursors, ['', '1', '2', '3', '4', '4', '5', '6', '7']);
  assert.deepEqual(manager.loadState(), before);
  options.openId = 'account-a';
  assert.equal((await manager.syncNow()).syncedCount, 4);
  assert.deepEqual(cursors.slice(-4), ['8', '9', '10', '11']);
  assert.equal(manager.state.knownIds.includes(favorite(80).aweme_id), false);
});

test('跨轮遇重复页仍继续补齐，重开后按收藏顺序展示，随后从顶部发现新收藏', async t => {
  const rows = Array.from({ length: 150 }, (_, i) => favorite(i + 1));
  const pages = [rows.slice(0, 30), rows.slice(30, 60), rows.slice(60, 90), rows.slice(90, 120),
    rows.slice(90, 120), rows.slice(120)];
  let newArrival = false;
  const { manager, store, calls } = createHarness(t, {
    favorites: async (_, cursor) => {
      const ix = Number(cursor);
      if (newArrival && !ix) return page([favorite(777), ...rows.slice(0, 30)]);
      return page(pages[ix], { hasMore: ix < 5, cursor: String(ix + 1) });
    }
  });
  manager.state.baselineInitialized = true;
  manager.state.openId = 'account-a';
  assert.equal((await manager.syncNow()).syncedCount, 120);
  manager.state = manager.loadState();
  assert.equal((await manager.syncNow()).syncedCount, 30);
  const reopened = new PocketStore(store.dataDir, { envConfig: store.envConfig });
  assert.deepEqual(reopened.getSnapshot().tasks.map(t => t.videoId), rows.map(it => it.aweme_id));
  newArrival = true;
  assert.equal((await manager.syncNow()).syncedCount, 1);
  assert.deepEqual(calls.enqueues.map(c => c.ids.length), [120, 30, 1]);
});
