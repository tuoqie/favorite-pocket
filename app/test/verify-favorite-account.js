'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { sample, auth, id, range } = require('./favorite-sample');

function progress(s) {
  const { openId, knownIds, pendingPage, baselineInitialized } = s.manager.loadState();
  return { openId, knownIds, pendingPage, baselineInitialized };
}

test('账号查询失败、缺编号或登录无效时，一次收藏请求也不能发出', async t => {
  for (const status of [
    () => { throw new Error('网络中断'); },
    () => ({ ok: false, data: auth('B').data }),
    () => auth(''),
    () => ({ ok: true, data: { open_id: 'A', logged_in: false, credential_status: 'token_missing' } })
  ]) {
    const s = sample(t);
    await s.start();
    const before = progress(s);
    s.rows = range(400, 30);
    s.status = status;
    const res = await s.manager.syncNow();
    t.diagnostic('身份不明时，拉取 ' + s.pages.length + ' 页，写入 ' + res.syncedCount);
    assert.equal(res.ok, false);
    assert.equal(s.pages.length, 0);
    assert.deepEqual(progress(s), before);
    assert.equal(s.ids().length, 10);
    assert.equal(s.queued.length, 0);
  }
});

test('首次同步请求未返回时切换到 B，A 的响应不写入 B 的账本', async t => {
  const s = sample(t);
  const page = s.response;
  s.response = cursor => {
    const reply = page(cursor);
    s.account = 'B';
    s.manager.handleOpenIdCheck('B');
    return reply;
  };
  const result = await s.manager.syncNow();
  t.diagnostic('切换后账本账号 ' + s.manager.state.openId + '，登记 ' + s.manager.state.knownIds.length + '，导入 ' + result.syncedCount);
  assert.equal(result.ok, false);
  s.reopen();
  assert.deepEqual(progress(s), { openId: 'A', knownIds: [], baselineInitialized: false, pendingPage: undefined });
  assert.equal(s.queued.length + s.ids().length, 0);
  s.rows = range(500, 30);
  s.response = page;
  await expectNoWrite(s);
  s.account = 'A';
  assert.equal((await s.manager.syncNow()).syncedCount, 10);
  assert.deepEqual(s.ids(), range(500, 10).map(id));
});

test('外部换号、账号来回切换、写入前身份丢失均不会登记、入队或导入', async t => {
  for (const change of ['external', 'aba', 'unknown']) {
    const s = sample(t);
    await s.start();
    s.rows = [{ aweme_id: id(500), images: [{ url_list: ['https://example.invalid/1.jpg'] }] }, ...s.rows];
    const before = progress(s);
    s.onImage = () => {
      if (change === 'aba') {
        s.manager.handleOpenIdCheck('B');
        s.manager.handleOpenIdCheck('A');
      } else if (change === 'external') s.account = 'B';
      else s.status = () => { throw new Error('timeout'); };
    };
    const result = await s.manager.syncNow();
    assert.equal(s.downloaded.length, 1);
    assert.equal(result.ok, false, change);
    s.reopen();
    assert.equal(s.ids().length, 10);
    assert.equal(s.queued.length, 0);
    assert.deepEqual(progress(s), before);
  }
});

test('并发导入同一作品时已有的笔记、完成状态和总结队列不被覆盖', async t => {
  const s = sample(t);
  await s.start();
  s.rows = [{ aweme_id: id(501), images: [{ url_list: ['https://example.invalid/1.jpg'] }] }, ...s.rows];
  s.onImage = () => s.store.ingestTasks([{ videoId: id(501), title: '本地', note: '并发笔记', done: true, summarize: false }]);
  const result = await s.manager.syncNow();
  assert.equal(result.syncedCount, 0);
  s.reopen();
  const current = s.store.tasks.filter(x => x.videoId === id(501));
  assert.equal(current.length, 1);
  assert.equal(current[0].note.text, '并发笔记');
  assert.equal(current[0].done, true);
  assert.equal(s.queued.length, 0);
});

test('身份探测失败后快照不能继续显示成功，旧账本不改，恢复后清除提示', async t => {
  const s = sample(t);
  await s.start();
  const saved = s.manager.loadState();
  s.status = () => auth('');
  assert.equal((await s.manager.syncNow()).ok, false);
  assert.deepEqual(s.manager.loadState(), saved);
  assert.equal(s.manager.getSnapshot().lastStatus, 'account_unverified');
  assert.match(s.manager.getSnapshot().lastMessage, /账号/);
  const expired = () => ({ ok: true, data: { open_id: 'A', logged_in: false, credential_status: 'token_expired' } });
  s.status = expired;
  await expectNoWrite(s);
  let checks = 0;
  s.status = () => checks++ === 0 ? expired() : auth('A');
  assert.equal((await s.manager.syncNow()).ok, true);
  assert.equal(s.manager.getSnapshot().lastStatus, 'ok');
});

test('图片到达后先确认账号，取消不落盘，同名坏图经确认后可恢复', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  for (const mode of ['switch', 'broken', 'fresh', 'concurrent']) {
    const s = sample(t);
    await s.start();
    s.rows.unshift({ aweme_id: id(503), images: [{ url_list: ['https://example.invalid/1.png'] }] });
    const file = path.join(s.store.imagesDir, 'dy-' + id(503) + '-1.png');
    if (mode === 'broken') fs.writeFileSync(file, 'bad');
    s.manager.imageDownloader = async (_, dir, name, stage) => {
      assert.equal(path.join(dir, name + '.png'), file);
      stage(file, png);
      if (mode === 'switch') s.account = 'B';
      if (mode === 'concurrent') {
        s.store.writeImageFile(file, Buffer.from('other image'));
        s.store.ingestTasks([{ videoId: id(503), title: '并发添加', summarize: false }]);
      }
      return 'file:///' + file.replace(/\\/g, '/');
    };
    const result = await s.manager.syncNow();
    assert.equal(result.ok, mode !== 'switch', mode);
    if (mode === 'switch') assert(!fs.existsSync(file));
    else if (mode === 'concurrent') assert.equal(fs.readFileSync(file, 'utf8'), 'other image');
    else assert.deepEqual(fs.readFileSync(file), png);
  }
});

test('翻页中途、开始时的身份查询返回前换号，旧请求不推进进度', async t => {
  for (const when of ['start', 'page']) {
    const s = sample(t);
    await s.start();
    if (when === 'start') {
      s.status = () => { s.manager.handleOpenIdCheck('B'); return auth('A'); };
    } else {
      s.rows.unshift(...range(501, 160));
      const page = s.response;
      s.response = cursor => {
        if (cursor) s.account = 'B';
        return page(cursor);
      };
    }
    const r = await s.manager.syncNow();
    assert.equal(r.ok, false);
    assert.equal(s.pages.length, when === 'start' ? 0 : 2);
    s.reopen();
    assert.equal(s.queued.length, 0);
    assert.equal(s.ids().length, 10);
    assert.equal(s.manager.state.pendingPage, undefined);
    assert.equal(s.manager.state.openId, 'A');
  }
});

test('收藏页明确属于另一账号或票据在两次查询之间变化，均停止本轮', async t => {
  for (const mode of ['wrong-owner', 'renewed']) {
    const s = sample(t, 30);
    await s.start();
    const before = progress(s);
    const page = s.response;
    let reads = 0;
    s.status = () => {
      const current = auth('A');
      current.data.expires_at = mode === 'renewed' && reads ? 2000000010 : 2000000000;
      return current;
    };
    s.response = cursor => {
      reads++;
      const result = page(cursor);
      result.data.data.Items = [{ aweme_id: id(990) }];
      if (mode === 'wrong-owner') result.data.open_id = 'B';
      return result;
    };
    const result = await s.manager.syncNow();
    s.reopen();
    t.diagnostic(mode + ' 同步结果 ' + result.ok + '，混入 ' + Number(s.ids().includes(id(990))));
    assert.equal(result.ok, false);
    assert.deepEqual(progress(s), before);
    assert.equal(s.queued.length, 0);
    assert.equal(s.ids().length, 10);
    s.response = page;
    s.rows.unshift(991);
    assert.equal((await s.manager.syncNow()).syncedCount, 1);
    assert(s.ids().includes(id(991)));
  }
});

test('已确认所属账号的稳定分页继续补页，两次同步请求共享同一轮', async t => {
  const s = sample(t, 30);
  await s.start();
  s.rows.unshift(...range(500, 150));
  const [first, concurrent] = await Promise.all([s.manager.syncNow(), s.manager.syncNow()]);
  assert.equal(first.syncedCount, 120);
  assert.deepEqual(concurrent, first);
  assert.deepEqual(s.pages, ['', '30', '60', '90']);
  await s.rounds(5);
  assert.equal(s.queued.length, 150);
  assert.deepEqual(new Set(s.ids()), new Set([...range(1, 10), ...range(500, 150)].map(id)));
});

function protectedState(s) {
  const fs = require('node:fs');
  const path = require('node:path');
  const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'base64') : null;
  const files = [s.manager.syncFile, s.store.tasksFile].flatMap(file => [file, file + '.bak']);
  return {
    files: files.map(read),
    images: fs.readdirSync(s.store.imagesDir).sort().map(file => [file, read(path.join(s.store.imagesDir, file))]),
    ledger: structuredClone(s.manager.state), tasks: structuredClone(s.store.tasks), queued: [...s.queued]
  };
}

function keepNoteAndImage(s) {
  const path = require('node:path');
  s.store.tasks[0].note = { text: '原笔记\n第二行' };
  s.store.tasks[0].done = true;
  s.store.persistTasks();
  s.store.writeImageFile(path.join(s.store.imagesDir, 'saved.png'), Buffer.from('original-image'));
  s.manager.persistState();
}

async function expectNoWrite(s, action = () => s.manager.syncNow()) {
  const before = protectedState(s);
  const result = await action();
  assert.equal(result.ok, false, result.message);
  assert.equal(result.syncedCount, 0);
  assert.equal(result.queuedSummarizeCount, 0);
  assert.deepEqual(protectedState(s), before);
  s.reopen();
  const reloaded = protectedState(s);
  assert.deepEqual(reloaded.files, before.files);
  assert.deepEqual(reloaded.images, before.images);
  assert.deepEqual(reloaded.queued, before.queued);
  return result;
}

for (const [label, inject] of [
  ['外 A 内 B', p => { p.data.data.open_id = 'B'; }],
  ['外 B 内 A', p => { p.data.open_id = 'B'; p.data.data.open_id = 'A'; }],
  ['顶层 B 外 A', p => { p.open_id = 'B'; }],
  ['内层别名矛盾', p => { p.data.data.openId = 'B'; }],
  ['顶层声明冲突', p => { p.owner = 'B'; }],
  ['外层空值不可回落内层', p => { p.data.open_id = null; p.data.data.open_id = 'A'; }],
  ['内层空字符串', p => { p.data.data.open_id = ''; }],
  ['仅空白', p => { p.data.data.open_id = '  '; }],
  ['原始类型错误', p => { p.data.data.open_id = 123; }],
  ['非字符串数组', p => { p.data.data.open_id = ['A']; }],
  ['非字符串对象', p => { p.data.data.open_id = { id: 'A' }; }],
  ['字段存在但值缺失', p => { p.data.open_id = undefined; }],
  ['错误字段不能给匿名成功页提供归属', p => { delete p.data.open_id; p.error = { open_id: 'A' }; }],
  ['响应成功字段缺失', p => { delete p.ok; }]
]) {
  test('收藏响应拒写并保护任务、备份、图片和队列 / ' + label, async t => {
    const s = sample(t, 30);
    await s.start();
    keepNoteAndImage(s);
    s.rows.unshift(901);
    const page = s.response;
    s.response = c => { const p = page(c); inject(p); return p; };
    await expectNoWrite(s);
    assert.equal(s.pages.length, 1);
    assert.equal(s.downloaded.length, 0);
  });
}

test('身份声明冲突、空值、错误类型及查询失败都不先发收藏请求', async t => {
  const s = sample(t);
  await s.start();
  keepNoteAndImage(s);
  for (const reply of [
    { ...auth('A'), open_id: 'B' },
    { ok: true, data: { ...auth('A').data, data: { open_id: 'B' } } },
    { ok: true, data: { ...auth('A').data, logged_in: 'true' } },
    { ok: true, data: { ...auth('A').data, credential_status: 'credentials_missing' } },
    { ok: true, data: { ...auth('A').data, expires_at: {} } },
    auth(null), auth(undefined), auth(' A '), auth(['A']), auth(12), auth(false), auth({})
  ]) {
    s.status = () => reply;
    await expectNoWrite(s);
  }
  assert.equal(s.pages.length, 0);
});

test('已知限制：始终显示 A，连续两轮返回同一匿名 B 页时会误收一次', async t => {
  const s = sample(t, 30);
  await s.start();
  keepNoteAndImage(s);
  const reply = { ok: true, data: { data: { Items: [{ aweme_id: id(990) }], HasMore: false } } };
  s.response = () => structuredClone(reply);
  s.status = () => auth('A');
  const results = await s.rounds(2);
  assert.deepEqual(results.map(r => r.syncedCount), [1, 0]);
  assert.equal(s.pages.length, 2);
  assert.equal(s.ids().filter(n => n === id(990)).length, 1);
  assert.equal(s.queued.length, 1);
  assert.equal(s.manager.state.openId, 'A');
  t.diagnostic('仅模拟，实际发生概率未知。外部工具隐瞒归属时，误收 1 条，入队 1 次，第二轮去重。');
});

test('普通 CLI 同号声明可以同步，外部自称已验证不能豁免账号冲突', async t => {
  const { DouyinAutoSyncManager } = require('../src/main/douyin-sync');
  const s = sample(t, 30);
  await s.start();
  keepNoteAndImage(s);
  let statusCalls = 0;
  let pageCalls = 0;
  let owner = 'B';
  s.manager = new DouyinAutoSyncManager({
    store: s.store, envConfig: s.store.envConfig, enqueueSummarize: ids => s.queued.push(...ids),
    cliRunner: async args => {
      if (args[0] === 'auth') { statusCalls++; return auth('A'); }
      pageCalls++;
      return { ok: true, ownerVerified: true, open_id: owner, data: {
        open_id: 'A', Items: [{ aweme_id: id(990) }], HasMore: false
      } };
    }
  });
  const manager = s.manager;
  assert.equal((await expectNoWrite(s)).status, 'account_unverified');
  owner = 'A';
  assert.equal((await manager.syncNow()).syncedCount, 1);
  assert.equal(pageCalls, 2);
  assert.ok(statusCalls >= 4);
  assert.equal(s.queued.length, 1);
  s.reopen();
  assert.equal(s.ids()[0], id(990));
});

test('各层归属声明分别核验，作品作者和收藏者可以不同', async t => {
  const s = sample(t, 30);
  await s.start();
  keepNoteAndImage(s);
  s.rows.unshift({ aweme_id: id(678), author: { open_id: 'other-author', nickname: '作者' } });
  const page = s.response;
  s.response = c => {
    const result = page(c);
    result.open_id = 'A';
    result.data.data.open_id = 'A';
    return result;
  };
  for (const owner of ['B', '', null, 1, ['A']]) {
    const valid = s.response;
    s.response = c => ({ ...valid(c), owner });
    await expectNoWrite(s);
    s.response = valid;
  }
  const r = await s.manager.syncNow();
  assert.equal(r.ok, true, r.message);
  assert.equal(r.syncedCount, 1);
  assert.equal(s.ids()[0], id(678));
  assert.equal(s.queued.length, 1);
});

test('补页和中途翻页遇到错页或失效错误夹带错号，不推进进度，恢复后补齐', async t => {
  for (const mode of ['next', 'resume', 'invalid']) {
    const s = sample(t, 30);
    await s.start();
    keepNoteAndImage(s);
    s.rows.unshift(...range(500, 150));
    if (mode !== 'next') {
      assert.equal((await s.manager.syncNow()).syncedCount, 120);
      assert.equal(s.manager.state.pendingPage.cursor, '120');
      s.reopen();
    }
    const page = s.response;
    const target = mode === 'next' ? '30' : '120';
    s.response = c => {
      if (c === target && mode === 'invalid') {
        return { ok: false, data: { open_id: 'B' }, error: { code: 'INVALID_CURSOR' } };
      }
      const p = page(c);
      if (c === target) p.data.data.open_id = 'B';
      return p;
    };
    await expectNoWrite(s);
    assert.equal(s.pages.at(-1), target);
    s.response = page;
    await s.rounds(5);
    assert.equal(s.queued.length, 150);
    assert.deepEqual(new Set(s.ids()), new Set([...range(1, 10), ...range(500, 150)].map(id)));
    assert.equal(s.store.tasks.find(task => task.videoId === id(1)).note.text, '原笔记\n第二行');
  }
});

test('图片暂存后观察到外部 A→B→A 或末次查询失败，原图和进度均不变', async t => {
  const path = require('node:path');
  for (const mode of ['observed', 'final', 'lost']) {
    const s = sample(t, 30);
    await s.start();
    keepNoteAndImage(s);
    s.rows.unshift({ aweme_id: id(775), images: [{ url_list: ['https://example.invalid/test.jpg'] }] });
    let staged = 0;
    let observed = 0;
    s.manager.imageDownloader = async (_,dir,name,stage) => {
      const file = path.join(dir, name + '.png');
      stage(file, Buffer.from('staged-only'));
      staged++;
      if (mode === 'observed') {
        s.account = 'B';
        const status = await s.manager.getDetailedStatus();
        assert.equal(status.loggedIn, false);
        assert.equal(status.openId, '');
        observed++;
        s.account = 'A';
      } else {
        s.status = () => {
          observed++;
          if (mode === 'lost') throw new Error('timeout');
          return auth('B');
        };
      }
      return 'file:///' + file.replace(/\\/g,'/');
    };
    await expectNoWrite(s);
    assert.equal(staged, 1);
    assert.equal(observed, 1);
  }
});

test('扫码复用及完成时先作废旧请求，不能凭登录回执清空账本或转入其他账号', async t => {
  for (const action of ['beginQrLogin', 'completeQrLogin']) {
    for (const value of ['B', null, ['B']]) {
      const s = sample(t, 30);
      await s.start();
      keepNoteAndImage(s);
      const before = protectedState(s);
      const runner = s.manager.cliRunner;
      s.manager.cliRunner = async (args, opts) => args[1] === 'login'
        ? { ok: true, data: { status: 'success', open_id: value } }
        : runner(args, opts);
      const result = await s.manager[action]();
      assert.equal(result.status, 'error');
      assert.match(result.message, /账号|归属|暂停/);
      assert.equal(s.pages.length, 0);
      assert.deepEqual(protectedState(s), before);
    }
  }
});

for (const [label, response] of [
  ['缺少归属', () => ({ ok: false, error: { code: 'INVALID_CURSOR' } })],
  ['异常文本', () => { throw new Error('旧游标已失效'); }],
  ['错误层矛盾', () => ({ ok: false, data: { open_id: 'A' }, error: { open_id: 'B', code: 'INVALID_CURSOR' } })]
]) {
  test('不能用未经核实的游标失效消息改写进度 / ' + label, async t => {
    const s = sample(t, 30);
    await s.start();
    keepNoteAndImage(s);
    s.rows.unshift(...range(501, 150));
    assert.equal((await s.manager.syncNow()).syncedCount, 120);
    const page = s.response;
    s.response = response;
    await expectNoWrite(s);
    assert.equal(s.pages.at(-1), '120');
    assert.equal(s.manager.state.pendingPage.cursor, '120');
    s.response = page;
    assert.equal((await s.manager.syncNow()).syncedCount, 30);
    assert.equal(new Set(s.queued).size, 150);
  });
}

test('同步期间观察到换号，快照显示暂停，不能显示上轮成功', async t => {
  const s = sample(t, 30);
  await s.start();
  const page = s.response;
  s.response = c => {
    s.manager.handleOpenIdCheck('B');
    return page(c);
  };
  assert.equal((await s.manager.syncNow()).ok, false);
  assert.equal(s.manager.getSnapshot().lastStatus, 'account_unverified');
  assert.match(s.manager.getSnapshot().lastMessage, /账号/);
  assert.equal(s.manager.loadState().lastStatus, 'ok');
});

test('旧账本已有去重记录但账号缺失或类型非法，不自动转换后覆盖', async t => {
  const s = sample(t, 30);
  await s.start();
  s.rows.unshift(555);
  for (const bad of [[], ['A'], null, '', ' A ', 7, undefined]) {
    s.manager.state.openId = bad;
    s.manager.persistState();
    s.reopen();
    await expectNoWrite(s);
  }
  assert.equal(s.pages.length, 0);
});

test('只有明确缺失凭据才提示扫码，身份矛盾、异常和旧票据缺编号只提示暂停', async t => {
  const s = sample(t, 30);
  await s.start();
  const missing = { logged_in: false, credential_status: 'credentials_missing' };
  for (const reply of [
    auth(''), auth([]), { ...auth('A'), open_id: 'B' },
    { ok: true, open_id: 'B', data: { ...missing, open_id: 'A' } },
    { ok: true, logged_in: true, data: missing },
    { ok: false, error: { code: 'AUTH_REQUIRED' }, data: auth('A').data }
  ]) {
    s.status = () => reply;
    const r = await expectNoWrite(s);
    assert.equal(r.status, 'account_unverified');
    assert.doesNotMatch(r.message, /扫码|授权已过期/);
  }
  for (const reply of [
    { ok: true, data: { logged_in: false, credential_status: 'credentials_missing' } },
    { ok: true, data: { logged_in: false, credential_status: 'token_missing' } },
    { ok: false, error: { code: 'AUTH_REQUIRED' } }
  ]) {
    s.status = () => reply;
    const r = await expectNoWrite(s);
    assert.equal(r.status, 'auth_required');
    assert.match(r.message, /扫码/);
  }
  assert.equal(s.pages.length, 0);
});

test('身份回执各层登录状态或票据状态冲突，不能接受外层有效身份', async t => {
  const s = sample(t, 30);
  await s.start();
  s.rows.unshift(555);
  for (const fields of [{ logged_in: false }, { credential_status: 'credentials_missing' }, { expires_at: 88 }]) {
    for (const nested of [true, false]) {
      const reply = auth('A');
      reply.data.expires_at = 99;
      if (nested) reply.data.data = { open_id: 'A', ...fields };
      else Object.assign(reply, fields);
      s.status = () => reply;
      const result = await expectNoWrite(s);
      assert.equal(result.status, 'account_unverified');
    }
  }
  assert.equal(s.pages.length, 0);
});

test('矛盾的扫码成功回执不发收藏请求，真实一致的模拟回执仍能同步', async t => {
  for (const action of ['beginQrLogin', 'completeQrLogin']) {
    const s = sample(t, 30);
    await s.start();
    keepNoteAndImage(s);
    s.rows.unshift(555);
    const before = protectedState(s);
    const runner = s.manager.cliRunner;
    let fields;
    s.manager.cliRunner = async (args, opts) => args[1] === 'login'
      ? { ok: true, data: { status: 'success', open_id: 'A', ...fields } }
      : runner(args, opts);
    for (fields of [{ logged_in: false }, { logged_in: true, status: 'pending' },
      { credential_status: 'credentials_missing' }, { data: { logged_in: false } }]) {
      const result = await s.manager[action]();
      assert.equal(result.status, 'error');
      assert.match(result.message, /暂停/);
      assert.deepEqual(protectedState(s), before);
      assert.equal(s.pages.length, 0);
    }
    fields = { logged_in: true };
    const connected = await s.manager[action]();
    assert.equal(connected.status, 'connected');
    assert.equal(connected.syncedCount, 1);
    assert.equal(s.queued.length, 1);
    assert.equal(s.ids()[0], id(555));
  }
});

function mockLogin(s, id, onLogin) {
  const runner = s.manager.cliRunner;
  s.manager.cliRunner = async (args, opts) => {
    if (args[1] !== 'login') return runner(args, opts);
    if (onLogin) return onLogin(args);
    return { ok: true, data: { status: 'success', open_id: id } };
  };
}

function ordinaryPages(s) {
  const page = s.response;
  s.response = cursor => {
    const p = page(cursor);
    delete p.data.open_id;
    p.data.err_no = 0;
    return p;
  };
}

test('普通 CLI 不带归属字段，启动、手动、定时都真实导入，重开不重复', async t => {
  const s = sample(t, 30);
  ordinaryPages(s);
  assert.equal((await s.manager.syncNow({ reason: 'startup' })).syncedCount, 10);
  s.rows.unshift(511);
  assert.equal((await s.manager.syncNow({ reason: 'manual' })).syncedCount, 1);
  s.reopen();
  s.rows.unshift(512);
  assert.equal((await s.manager.syncNow({ reason: 'scheduled' })).syncedCount, 1);
  assert.equal((await s.manager.syncNow({ reason: 'scheduled' })).syncedCount, 0);
  // 新收藏挤走一个旧参照，翻到第二页才能对齐原来的 30 条。
  assert.deepEqual(s.pages, ['', '', '30', '', '30', '']);
  assert.deepEqual(s.ids(), [512, 511, ...range(1, 10)].map(id));
  assert.equal(new Set(s.queued).size, 12);
  assert.equal(s.queued.length, 12);
});

test('稳定 B、扫码 B 和收藏 B 均不能接管，A 重新授权从第 120 条继续', async t => {
  const s = sample(t, 30);
  ordinaryPages(s);
  await s.start();
  keepNoteAndImage(s);
  s.rows.unshift(...range(500, 150));
  assert.equal((await s.manager.syncNow()).syncedCount, 120);
  assert.equal(s.manager.state.pendingPage.cursor, '120');
  s.reopen();
  s.account = 'B';
  const current = s.response;
  s.response = c => ({ ...current(c), open_id: 'B' });
  for (const reason of ['startup', 'scheduled', 'manual']) {
    await expectNoWrite(s, () => s.manager.syncNow({ reason, expectedOpenId: 'B' }));
  }
  mockLogin(s, 'B');
  const before = protectedState(s);
  for (const action of ['beginQrLogin', 'completeQrLogin']) {
    assert.equal((await s.manager[action]()).status, 'error');
    assert.deepEqual(protectedState(s), before);
  }
  assert.equal((await s.manager.getDetailedStatus()).loggedIn, false);
  assert.equal(s.pages.length, 4);
  s.reopen();
  s.account = 'A';
  s.response = current;
  mockLogin(s, 'A');
  const connected = await s.manager.completeQrLogin();
  assert.equal(connected.status, 'connected');
  assert.equal(connected.syncedCount, 30);
  assert.equal(s.pages[4], '120');
  s.reopen();
  assert.equal(s.manager.state.openId, 'A');
  assert.equal((await s.manager.syncNow()).syncedCount, 0);
  assert.deepEqual(new Set(s.ids()), new Set([...range(1, 10), ...range(500, 150)].map(id)));
  assert.equal(s.queued.length, 150);
  assert.equal(new Set(s.queued).size, 150);
  assert.equal(s.store.tasks.find(task => task.videoId === id(1)).note.text, '原笔记\n第二行');
  t.diagnostic('固定 A，收到 120 → B 各入口零请求 → A 续收 30 → 再查 0，150 项各入队一次');
});

test('登录回执 A 但身份查询 B 或失败时，不显示已连接也不写账本', async t => {
  const s = sample(t, 30);
  await s.start();
  keepNoteAndImage(s);
  mockLogin(s, 'A');
  const saved = protectedState(s);
  for (const status of [() => auth('B'), () => auth(null), () => { throw new Error('timeout'); }]) {
    s.status = status;
    assert.equal((await s.manager.completeQrLogin()).status, 'error');
    assert.deepEqual(protectedState(s), saved);
  }
  assert.equal(s.pages.length, 0);
});

test('同步中同号重新授权，旧请求作废，新请求独立成功一次', async t => {
  const s = sample(t, 30);
  await s.start();
  s.rows.unshift(701);
  const page = s.response;
  let release, notify, logged;
  const waiting = new Promise(resolve => { notify = resolve; });
  const received = new Promise(resolve => { logged = resolve; });
  s.response = cursor => {
    s.response = page;
    notify();
    return new Promise(resolve => { release = () => resolve(page(cursor)); });
  };
  mockLogin(s, 'A', () => {
    logged();
    return { ok: true, data: { status: 'success', open_id: 'A' } };
  });
  const old = s.manager.syncNow();
  assert.equal(await Promise.race([waiting.then(() => true), old.then(() => false)]), true);
  const next = s.manager.completeQrLogin();
  await received;
  await new Promise(resolve => setImmediate(resolve));
  release();
  assert.equal((await old).ok, false);
  assert.equal((await next).syncedCount, 1);
  assert.deepEqual(s.pages, ['', '', '30']);
  assert.equal(s.queued.length, 1);
  assert.equal(s.ids().filter(x => x === id(701)).length, 1);
});

test('只有全新目录的主动扫码与身份一致才能首次绑定，首轮断网后仍固定原号', async t => {
  const s = sample(t, 30, { bound: false });
  s.reopen();
  assert.equal((await s.manager.syncNow({ reason: 'startup' })).status, 'auth_required');
  mockLogin(s, 'A');
  assert.equal((await s.manager.beginQrLogin()).status, 'error');
  assert.equal((await s.manager.completeQrLogin()).status, 'error');
  assert.equal(s.pages.length, 0);
  s.reopen();
  const png = path.join(s.store.dataDir, 'mock-qr.png');
  fs.writeFileSync(png, 'isolated-sample');
  mockLogin(s, 'A', args => {
    if (args.includes('--begin')) {
      assert(args.includes('--force'));
      return { ok: true, data: { status: 'pending', qr_image_path: png } };
    }
    return { ok: true, data: { status: 'success', open_id: 'A' } };
  });
  const before = protectedState(s);
  assert.equal((await s.manager.beginQrLogin()).status, 'pending');
  s.account = 'B';
  assert.equal((await s.manager.completeQrLogin()).status, 'error');
  assert.deepEqual(protectedState(s), before);
  s.account = 'A';
  const page = s.response;
  s.response = () => { throw new Error('网络中断'); };
  assert.equal((await s.manager.beginQrLogin()).status, 'pending');
  await s.manager.completeQrLogin();
  s.reopen();
  assert.equal(s.manager.state.openId, 'A');
  assert.equal(s.manager.state.baselineInitialized, false);
  assert.equal(s.ids().length, 0);
  s.account = 'B';
  s.response = page;
  await expectNoWrite(s);
  s.account = 'A';
  await s.start();
  assert.equal(s.manager.state.knownIds.length, 30);
});

test('已有记录时账本双缺、空对象或字段损坏，重启和扫码都不得重新建档', async t => {
  for (const broken of [null, {}, { openId: 'A' }, { openId: 'A', knownIds: [], baselineInitialized: 'yes' },
    { openId: 'A', knownIds: [id(1)], baselineInitialized: false }, { awaitingFirstLogin: true, openId: 'A' }]) {
    const s = sample(t, 30);
    await s.start();
    keepNoteAndImage(s);
    if (broken) s.store.writeJsonAtomic(s.manager.syncFile, broken);
    else for (const file of [s.manager.syncFile, s.manager.syncFile + '.bak']) fs.unlinkSync(file);
    s.reopen();
    await expectNoWrite(s);
    const status = await s.manager.getDetailedStatus();
    assert.equal(status.loggedIn, false);
    assert.equal(status.openId, '');
    const before = protectedState(s);
    mockLogin(s, 'A');
    assert.equal((await s.manager.completeQrLogin()).status, 'error');
    assert.deepEqual(protectedState(s), before);
    assert.equal(s.pages.length, 0);
  }
});

test('旧任务即使已清空也不能自动首绑，损坏账本只接受原有有效备份', async t => {
  for (const mode of ['missing', 'restore', 'damaged']) {
    const s = sample(t, 30);
    await s.start();
    s.store.tasks = [];
    s.store.persistTasks();
    const file = s.manager.syncFile;
    if (mode === 'missing') {
      fs.unlinkSync(file);
      fs.unlinkSync(file + '.bak');
    } else {
      fs.writeFileSync(file, 'broken');
      if (mode === 'damaged') fs.writeFileSync(file + '.bak', 'broken-mirror');
    }
    s.reopen();
    if (mode === 'damaged') {
      assert.equal(s.store.readOnly, true);
      await assert.rejects(s.manager.syncNow(), { code: 'STORE_READ_ONLY' });
      assert.equal(fs.readFileSync(file, 'utf8'), 'broken');
      assert.equal(fs.readFileSync(file + '.bak', 'utf8'), 'broken-mirror');
    } else {
      s.account = 'B';
      await expectNoWrite(s);
      if (mode === 'restore') {
        assert.equal(s.manager.state.openId, 'A');
        assert.equal(s.manager.state.knownIds.length, 30);
        s.account = 'A';
        assert.equal((await s.manager.syncNow()).syncedCount, 0);
      } else {
        assert.equal(fs.existsSync(file), false);
        assert.equal(s.pages.length, 0);
      }
    }
  }
});

test('无归属响应必须正常成功，错误码异常、缺列表或缺翻页信息均不改进度', async t => {
  const s = sample(t, 30);
  await s.start();
  for (const data of [
    { err_no: null, data: { Items: [], HasMore: false } },
    { err_no: false, data: { Items: [], HasMore: false } },
    { err_no: 1, data: { Items: [], HasMore: false } },
    { data: { Items: [] } }, { data: { HasMore: false } }
  ]) {
    s.response = () => ({ ok: true, data });
    await expectNoWrite(s);
  }
  assert.equal(s.pages.length, 5);
});

test('大整数作品和游标保留精度，数字账号不能被误转成合法字符串', () => {
  const { parseBigIntSafeJson } = require('../src/main/douyin-sync');
  const raw = '{"data":{"open_id":1234567890123456789,"data":{"Cursor":1234567890123456789,"Items":[{"aweme_id":1234567890123456789}]}}}';
  const p = parseBigIntSafeJson(raw);
  assert.equal(typeof p.data.open_id, 'number');
  assert.equal(p.data.data.Cursor, '1234567890123456789');
  assert.equal(p.data.data.Items[0].aweme_id, '1234567890123456789');
});

test('准备写入时原账本被删除或替换，不得先保存图片、任务或入队', async t => {
  for (const mode of ['missing', 'changed']) {
    const s = sample(t, 30);
    await s.start();
    keepNoteAndImage(s);
    const before = protectedState(s);
    s.rows.unshift({ aweme_id: id(755), images: [{ url_list: ['https://example.invalid/755.png'] }] });
    let calls = 0;
    const file = s.manager.syncFile;
    const changed = JSON.stringify({ ...s.manager.state, openId: 'B' });
    s.manager.imageDownloader = async (_, dir, name, stage) => {
      const image = path.join(dir, name + '.png');
      stage(image, Buffer.from('temporary'));
      calls++;
      if (mode === 'missing') fs.unlinkSync(file);
      else fs.writeFileSync(file, changed);
      return 'file:///' + image;
    };
    const result = await s.manager.syncNow();
    assert.equal(result.ok, false);
    assert.equal(calls, 1);
    const after = protectedState(s);
    assert.equal(after.files[0], mode === 'missing' ? null : Buffer.from(changed).toString('base64'));
    assert.deepEqual(after.files.slice(1), before.files.slice(1));
    assert.deepEqual(after.tasks, before.tasks);
    assert.deepEqual(after.images, before.images);
    assert.deepEqual(after.ledger, before.ledger);
    assert.deepEqual(after.queued, before.queued);
  }
});

test('同步中扫码异常、过期或等待回执带 B，即使随后显示 A 也要取消旧轮', async t => {
  for (const [action, reply] of [
    ['beginQrLogin', { ok: false, data: { open_id: 'B' }, error: { code: 'AUTH_REQUIRED' } }],
    ['completeQrLogin', { ok: true, data: { status: 'pending', data: { open_id: 'B' } } }],
    ['completeQrLogin', { ok: false, error: { code: 'expired', open_id: 'B' } }],
    ['completeQrLogin', { ok: true, data: { status: 'pending', open_id: null } }]
  ]) {
    const s = sample(t, 30);
    await s.start();
    keepNoteAndImage(s);
    s.rows.unshift({ aweme_id: id(779), images: [{ url_list: ['https://example.invalid/779.png'] }] });
    mockLogin(s, '', () => reply);
    let observed = 0;
    s.onImage = async () => {
      const qr = await s.manager[action]();
      assert.equal(qr.status, 'error');
      assert.match(qr.message, /暂停/);
      observed++;
    };
    await expectNoWrite(s);
    assert.equal(observed, 1);
    assert.equal(s.downloaded.length, 1);
    s.onImage = null;
    assert.equal((await s.manager.syncNow()).syncedCount, 1);
  }
});

test('普通扫码等待回执没有账号字段，不干扰同号收藏同步', async t => {
  const s = sample(t, 30);
  await s.start();
  ordinaryPages(s);
  s.rows.unshift({ aweme_id: id(784), images: [{ url_list: ['https://example.invalid/784.png'] }] });
  mockLogin(s, '', () => ({ ok: true, data: { status: 'pending' } }));
  let status;
  s.onImage = async () => { status = (await s.manager.completeQrLogin()).status; };
  const result = await s.manager.syncNow();
  assert.equal(status, 'pending');
  assert.equal(result.syncedCount, 1);
  assert.equal(s.queued.length, 1);
  assert.equal(s.ids()[0], id(784));
});
