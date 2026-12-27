'use strict';
require('../scripts/test-sandbox').assertTestSandbox();
// 只在本次测试创建的临时目录中写入模拟记录。永远不继承用户数据路径。
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { PocketStore } = require('../src/main/store');
const { fakeSafeStorage } = require('./safe-storage-fixture');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-safety-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'data');
  fs.mkdirSync(dir);
  const file = name => path.join(dir, name);
  const write = (name, data) => fs.writeFileSync(file(name),
    typeof data === 'string' ? data : JSON.stringify(data));
  const envConfig = { isolated: true, envMode: 'test', workspaceRoot: root, dataDir: dir };
  const storage = fakeSafeStorage();
  return { dir, root, file, write, open: (safeStorage = storage) => new PocketStore(dir, { envConfig, safeStorage }) };
}

const saved = [{ id: 'one', title: '模拟任务', note: { text: '保留这段测试文字' } }];

test('只改模型或重新保存脱敏地址时保留原凭据，确实编辑后才替换', async t => {
  const f = fixture(t);
  f.write('tasks.json', saved);
  const ai = { customBaseUrl: 'https://example.invalid/v1?token=fixture-query', proxyUrl: 'http://u:fixture-password@localhost:1234/' };
  f.write('settings.json', { ai });
  const store = f.open();
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
  const start = html.indexOf("if (act === 'save-proxy')");
  const end = html.indexOf('\n    });', start);
  assert.ok(start > 0 && end > start);
  const fields = {
    '.custom-model': { value: 'new-model' },
    '.custom-baseurl': { value: 'https://example.invalid/v1', defaultValue: 'https://example.invalid/v1' },
    '.proxy-url-input': { value: 'http://localhost:1234/', defaultValue: 'http://localhost:1234/' }
  };
  const save = require('node:vm').runInNewContext('(async act => {' + html.slice(start, end) + '})', {
    wrapEl: { querySelector: selector => fields[selector] },
    bridge: { updateSettings: patch => store.updateSettings(patch), getAiStatus() {} },
    state: {}, renderBody() {}, showToast: text => assert.doesNotMatch(text, /fixture-/)
  });
  await save('save-custom-ai');
  await save('save-proxy');
  const reopened = f.open().settings.ai;
  assert.equal(reopened.customModel, 'new-model');
  assert.equal(reopened.customBaseUrl, ai.customBaseUrl);
  assert.equal(reopened.proxyUrl, ai.proxyUrl);
  fields['.custom-baseurl'].value = 'https://example.invalid/v2';
  fields['.proxy-url-input'].value = '';
  await save('save-custom-ai');
  await save('save-proxy');
  assert.equal(f.open().settings.ai.customBaseUrl, 'https://example.invalid/v2');
  assert.equal(f.open().settings.ai.proxyUrl, '');
});

test('旧密钥和登录态迁移后主副本无明文，重开可用且界面拿不到密钥', t => {
  const f = fixture(t);
  const ai = { customApiKey: 'fixture-custom-A', asrApiKey: 'fixture-asr-A', proxyUrl: 'http://u:fixture-proxy@localhost' };
  const auth = { user: { type: 'oauth', refresh: 'fixture-refresh-A' } };
  f.write('tasks.json', saved);
  f.write('settings.json', { pinned: true, ai });
  f.write('auth.json', auth);
  f.write('auth.json.bak', auth);
  const current = f.open();
  function protectedFiles() {
    for (const file of ['settings.json', 'auth.json', 'auth.json.bak', 'settings.json.bak']) {
      assert.equal(fs.readFileSync(f.file(file), 'utf8').includes('fixture-'), false, file);
    }
  }
  protectedFiles();
  assert.deepEqual(current.loadAuthMap(), auth);
  assert.equal(JSON.stringify(current.getPublicSettings()).includes('fixture-'), false);
  current.updateSettings({ ai: { asrApiKey: 'fixture-new-key' } });
  current.saveAuthMap({ user: { type: 'oauth', refresh: 'fixture-refresh-B' } });
  protectedFiles();
  const reopened = f.open();
  assert.equal(reopened.readOnly, false);
  assert.equal(reopened.settings.pinned, true);
  assert.equal(reopened.settings.ai.customApiKey, ai.customApiKey);
  assert.equal(reopened.settings.ai.asrApiKey, 'fixture-new-key');
  assert.equal(reopened.loadAuthMap().user.refresh, 'fixture-refresh-B');
  assert.equal(reopened.tasks[0].note.text, saved[0].note.text);
});

test('损坏的旧凭据主文件及备份仅以可还原的密文归档', t => {
  const f = fixture(t);
  const storage = fakeSafeStorage();
  f.write('tasks.json', saved);
  const truncated = '{"refresh":"synthetic-damaged-token"';
  f.write('auth.json', truncated);
  f.write('auth.json.bak', { provider: { refresh: 'synthetic-healthy' } });
  f.write('settings.json', { ai: { asrApiKey: 'synthetic-key' } });
  f.write('settings.json.bak', truncated);
  const s = f.open(storage);
  assert.equal(s.readOnly, false);
  assert.equal(s.loadAuthMap().provider.refresh, 'synthetic-healthy');
  const names = fs.readdirSync(f.dir);
  const archived = names.filter(name => name.includes('.corrupt-'));
  assert.equal(archived.length, 2);
  for (const file of names.filter(name => fs.statSync(f.file(name)).isFile())) {
    assert.equal(fs.readFileSync(f.file(file), 'utf8').includes('synthetic-'), false, file);
  }
  for (const file of archived) {
    const { ciphertext } = JSON.parse(fs.readFileSync(f.file(file)));
    const data = JSON.parse(storage.decryptString(Buffer.from(ciphertext, 'base64')));
    assert.equal(Buffer.from(data.block.originalBytes, 'base64').toString(), truncated);
  }
});

test('换账号解密失败或加密服务不可用时保留原件，不降级写明文', t => {
  const f = fixture(t);
  f.write('tasks.json', saved);
  f.write('auth.json', { example: { refresh: 'synthetic-only' } });
  const unavailable = { isEncryptionAvailable: () => false };
  assert.equal(f.open(unavailable).readOnly, true);
  assert.deepEqual(fs.readdirSync(f.dir).sort(), ['auth.json', 'tasks.json']);
  assert.equal(f.open().readOnly, false);
  const originals = ['auth.json', 'auth.json.bak'].map(file => fs.readFileSync(f.file(file)));
  const denied = f.open(fakeSafeStorage());
  assert.equal(denied.getProtectionStatus().code, 'CREDENTIAL_PROTECTION_FAILED');
  assert.throws(() => denied.saveAuthMap({}), { code: 'STORE_READ_ONLY' });
  assert.deepEqual(originals, ['auth.json', 'auth.json.bak'].map(file => fs.readFileSync(f.file(file))));
  assert.equal(f.open().loadAuthMap().example.refresh, 'synthetic-only');
});

test('主文件损坏且没有可用备份时，不写入示例或设置', t => {
  const f = fixture(t);
  f.write('tasks.json', '[{"id":"one"');
  const store = f.open();
  assert.equal(fs.readFileSync(f.file('tasks.json'), 'utf8'), '[{"id":"one"');
  assert.deepEqual(fs.readdirSync(f.dir), ['tasks.json']);
  assert.equal(store.getSnapshot().protection.readOnly, true);
  assert.throws(() => store.ingestTasks([{ title: '不能添加' }]), { code: 'STORE_READ_ONLY' });
  assert.equal(store.getSnapshot().total, 0);
});

test('主文件坏、备份健康时保存原件，恢复最近一次成功保存的笔记', t => {
  const f = fixture(t);
  f.write('tasks.json', saved);
  const original = f.open();
  original.saveNote('one', '最新测试笔记');
  f.write('tasks.json', 'not-json');
  const restored = f.open();
  assert.equal(restored.readOnly, false);
  assert.equal(restored.tasks[0].note.text, '最新测试笔记');
  assert.deepEqual(restored.getProtectionStatus().recovered, ['tasks.json']);
  assert.equal(JSON.parse(fs.readFileSync(f.file('tasks.json')))[0].note.text, '最新测试笔记');
  const copies = fs.readdirSync(f.dir).filter(n => /^tasks\.corrupt-.*\.json$/.test(n));
  assert.equal(copies.length, 1);
  assert.equal(fs.readFileSync(f.file(copies[0]), 'utf8'), 'not-json');
  assert.equal(f.open().getProtectionStatus().recovered.length, 0);
});

test('旧用户丢失主文件不能重建欢迎任务，只有全新安装才初始化', t => {
  const f = fixture(t);
  f.write('tasks.corrupt-earlier.json', 'old record');
  assert.equal(f.open().readOnly, true);
  assert.equal(fs.existsSync(f.file('tasks.json')), false);
  const fresh = fixture(t);
  assert.equal(fresh.open().tasks.length, 2);
  fresh.write('tasks.json', []);
  assert.equal(fresh.open().tasks.length, 0);
});

test('合法 JSON 也需要正确结构，错误时从原备份恢复，备份不能被污染', t => {
  for (const problem of [{}, [null], [{ id: 'one', points: {} }], [{ id: 'one', note: {text: 49} }]]) {
    const f = fixture(t);
    f.write('tasks.json', problem);
    f.write('tasks.json.bak', saved);
    const store = f.open();
    assert.deepEqual(store.tasks, saved);
    assert.equal(store.readOnly, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.file('tasks.json.bak'))), saved);
  }
});

test('任务日期错误时留存原件，从可读的旧备份恢复，重启仍能显示笔记', t => {
  const f = fixture(t);
  const bad = JSON.stringify([{ id: 'bad', createdDate: 123 }]);
  f.write('tasks.json', bad);
  f.write('tasks.json.bak', saved);
  const snapshot = f.open().getSnapshot();
  assert.equal(snapshot.protection.code, 'STORE_RECOVERED');
  assert.equal(snapshot.tasks[0].note.text, saved[0].note.text);
  const archive = fs.readdirSync(f.dir).find(name => name.startsWith('tasks.corrupt-'));
  assert.equal(fs.readFileSync(f.file(archive), 'utf8'), bad);
  assert.equal(fs.readFileSync(f.file('tasks.json.bak'), 'utf8'), JSON.stringify(saved));
  assert.equal(f.open().getSnapshot().tasks[0].id, 'one');
});

test('没有可用的日期备份时只读，不修复成坏数据也不覆盖原件', t => {
  for (const invalid of [123, [], {}, 'not-a-date', '2025-02-29', '2026-04-31', '2026-13-01']) {
    const f = fixture(t);
    const bad = JSON.stringify([{ id: 'bad', createdDate: invalid }]);
    f.write('tasks.json', bad);
    if (invalid !== 123) f.write('tasks.json.bak', bad);
    const names = fs.readdirSync(f.dir);
    const store = f.open();
    assert.equal(store.getSnapshot().protection.code, 'STORE_DATA_INVALID', bad);
    assert.throws(() => store.ingestTasks(saved), { code: 'STORE_READ_ONLY' });
    assert.deepEqual(fs.readdirSync(f.dir), names);
    for (const name of names) assert.equal(fs.readFileSync(f.file(name), 'utf8'), bad);
  }
});

test('日期错误的备份不能用来恢复，正常旧任务的日期仍可读取', t => {
  const f = fixture(t);
  const bad = [{ id: 'bad', createdDate: 123 }];
  f.write('tasks.json', '[');
  f.write('tasks.json.bak', bad);
  assert.equal(f.open().getSnapshot().protection.code, 'STORE_DATA_INVALID');
  assert.equal(fs.readFileSync(f.file('tasks.json'), 'utf8'), '[');
  const legacy = [undefined, null, '', '2024-2-29'].map((createdDate, n) =>
    ({ id: String(n), createdDate, createdAt: new Date(2024, 1, 29, 12).getTime() }));
  f.write('tasks.json', legacy);
  const snap = f.open().getSnapshot({ todayOverride: '2024-03-01' });
  assert.equal(snap.protection.readOnly, false);
  assert.deepEqual(snap.tasks.map(task => task.overdueDays), [1, 1, 1, 1]);
  assert.equal(fs.readFileSync(f.file('tasks.json.bak'), 'utf8'), JSON.stringify(legacy));
  const archive = fs.readdirSync(f.dir).find(name => name.startsWith('tasks.bak.corrupt-'));
  assert.equal(fs.readFileSync(f.file(archive), 'utf8'), JSON.stringify(bad));
});

test('批量导入先核对全部日期，拒收时不写任务、备份或图片，随后仍能正常保存', async t => {
  const { LocalAgentServer } = require('../src/main/server');
  const f = fixture(t);
  f.write('tasks.json', saved);
  const store = f.open();
  const server = new LocalAgentServer({ store });
  const endpoint = await server.start();
  const { tasksEndpoint, isolated } = endpoint;
  try {
    assert.equal(isolated, true);
    const sandbox = require('../scripts/test-sandbox');
    await sandbox.verifyTestEndpoint(endpoint, f.dir, 'test');
    const credential = sandbox.readTestCredentials(f.dir, 'ingest', endpoint, 'test');
    const post = tasks => fetch(tasksEndpoint, {
      method: 'POST', redirect: 'error', headers: {
        'Content-Type': 'application/json',
        ...sandbox.testCredentialHeaders(credential)
      }, body: JSON.stringify({ tasks })
    });
    const bad = await post([
      { id: 'one', title: '不能修改原任务', imageUrl: 'data:image/png;base64,AA==' },
      { id: 'bad', createdDate: 123 }
    ]);
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).code, 'INVALID_TASK_DATE');
    assert.equal(store.readOnly, false);
    assert.deepEqual(store.tasks, saved);
    assert.deepEqual(fs.readdirSync(f.file('images')), []);
    for (const name of ['tasks.json', 'tasks.json.bak']) {
      assert.equal(fs.readFileSync(f.file(name), 'utf8'), JSON.stringify(saved));
    }
    const good = await post([
      { title: '闰日任务', rawText: '用于核对闰日日期', createdDate: '2024-02-29', summarize: false },
      { title: '无日期旧任务', rawText: '用于核对旧任务兼容', summarize: false }
    ]);
    assert.equal(good.status, 201);
    assert.equal((await good.json()).ingestedCount, 2);
    const reopened = f.open().getSnapshot({ todayOverride: '2024-03-01' });
    assert.equal(reopened.total, 3);
    assert.equal(reopened.tasks.find(task => task.title === '闰日任务').overdueDays, 1);
    assert.equal(reopened.tasks.find(task => task.id === 'one').note.text, saved[0].note.text);
  } finally {
    await server.stop();
  }
});

test('创建时间误传微秒时，生成日期前拒收整批，不留下图片或锁住正常笔记', t => {
  const f = fixture(t);
  f.write('tasks.json', saved);
  const store = f.open();
  for (const createdAt of [1_800_000_000_000_000, 1e18]) {
    assert.throws(() => store.ingestTasks([
      { id: 'first', imageUrl: 'data:image/png;base64,AA==' },
      { id: 'bad', createdAt }
    ]), { code: 'INVALID_TASK_DATE' });
  }
  assert.deepEqual(store.tasks, saved);
  assert.deepEqual(fs.readdirSync(f.file('images')), []);
  assert.equal(store.readOnly, false);
  for (const name of ['tasks.json', 'tasks.json.bak']) {
    assert.equal(fs.readFileSync(f.file(name), 'utf8'), JSON.stringify(saved));
  }
  store.saveNote('one', '仍可编辑');
  assert.equal(f.open().getSnapshot().tasks[0].note.text, '仍可编辑');
});

test('任务主文件丢失时优先恢复；只有历史痕迹时保护原目录', t => {
  const recover = fixture(t);
  recover.write('tasks.json.bak', saved);
  assert.deepEqual(recover.open().tasks, saved);
  for (const marker of ['auth.json', 'settings.json', 'douyin-sync.json', 'tasks.json.tmp.x', 'images/photo.jpg']) {
    const f = fixture(t);
    fs.mkdirSync(path.dirname(f.file(marker)), {recursive: true});
    f.write(marker, '{}');
    const original = fs.readdirSync(f.dir);
    const store = f.open();
    assert.equal(store.readOnly, true, marker);
    assert.equal(store.tasks.length, 0);
    assert.equal(fs.existsSync(f.file('tasks.json')), false);
    assert.deepEqual(fs.readdirSync(f.dir), original);
  }
});

test('任意关键文件损坏且无有效备份时，不改其他文件、不接受任何保存', t => {
  for (const name of ['tasks.json', 'settings.json', 'auth.json', 'douyin-sync.json']) {
    const f = fixture(t);
    f.write('tasks.json', saved);
    f.write(name, 'bad');
    f.write(name + '.bak', 'bad-backup');
    const original = fs.readdirSync(f.dir);
    const store = f.open();
    assert.equal(store.readOnly, true, name);
    if (name !== 'tasks.json') assert.equal(store.getSnapshot().total, 1);
    for (const action of [
      () => store.saveNote('one', '不应保存'), () => store.setDone('one'), () => store.clearCompleted(),
      () => store.deferTask('one'), () => store.deleteTask('one'), () => store.updateSettings({ pinned:true }),
      () => store.saveAuthMap({}), () => store.applyAiSummaryResult('one', {title:'不应保存'}),
      () => store.persistTasks(), () => store.materializeImageIfDataUrl('data:image/png;base64,AA==','image')
    ]) assert.throws(action, {code:'STORE_READ_ONLY'});
    assert.deepEqual(fs.readdirSync(f.dir), original);
    assert.equal(fs.readFileSync(f.file(name),'utf8'), 'bad');
    assert.equal(fs.readFileSync(f.file(name + '.bak'),'utf8'), 'bad-backup');
  }
});

test('先检查整组数据，再写入。另一文件损坏时，连可以恢复的主文件也先保留', t => {
  const f = fixture(t);
  f.write('tasks.json', 'bad');
  f.write('tasks.json.bak', saved);
  f.write('settings.json', []);
  const store = f.open();
  assert.equal(store.readOnly, true);
  assert.equal(fs.readFileSync(f.file('tasks.json'),'utf8'), 'bad');
  assert.equal(store.getSnapshot().total, 1);
  assert.deepEqual(store.getProtectionStatus().recovered, []);
});

test('临时被占用会重试，连续占用五次重试后停止，绝不以旧备份覆盖原件', t => {
  for (const failCount of [2, 6]) {
    const f = fixture(t);
    f.write('tasks.json', saved);
    f.write('tasks.json.bak', []);
    const read = fs.readFileSync;
    let n = 0;
    fs.readFileSync = function (file, ...args) {
      if (file === f.file('tasks.json') && ++n <= failCount) throw Object.assign(new Error('simulated busy'), {code:'EBUSY'});
      return read.call(fs, file, ...args);
    };
    let store;
    try {store = f.open();} finally {fs.readFileSync = read;}
    assert.equal(n, Math.min(failCount + 1, 6));
    assert.equal(store.readOnly, failCount === 6);
    if (!store.readOnly) assert.deepEqual(store.tasks, saved);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.file('tasks.json'))), saved);
    assert.equal(fs.readdirSync(f.dir).some(n => n.includes('.corrupt-')), false);
  }
});

test('写主文件或备份遇到磁盘满，主文件、备份和界面里的笔记保持一致，无半截临时文件', t => {
  for (const prefix of ['tasks.json.tmp.', 'tasks.json.bak.tmp.']) {
    const f = fixture(t);
    f.write('tasks.json', saved);
    const s = f.open();
    const write = fs.writeFileSync;
    let status;
    s.onProtectionChange = v => { status = v; };
    fs.writeFileSync = function (file, ...args) {
      if (String(file).startsWith(f.file(prefix))) {
        write.call(fs, file, 'partial');
        throw Object.assign(new Error('simulated disk full'), { code:'ENOSPC' });
      }
      return write.call(fs, file, ...args);
    };
    try {assert.throws(() => s.saveNote('one', '没有保存成功'), { code:'ENOSPC' });}
    finally {fs.writeFileSync = write;}
    assert.equal(status.code, 'ENOSPC');
    assert.equal(status.readOnly, true);
    assert.deepEqual(s.tasks, saved);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.file('tasks.json.bak'))), saved);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.file('tasks.json'))), saved);
    assert(!fs.readdirSync(f.dir).some(n => n.includes('.tmp.')));
  }
});

test('主文件健康、备份损坏时先留存坏备份，再重建并验证下一次恢复', t => {
  const f = fixture(t);
  f.write('tasks.json', saved);
  f.write('tasks.json.bak', 'old broken backup');
  assert.equal(f.open().readOnly, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file('tasks.json.bak'))), saved);
  const archive = fs.readdirSync(f.dir).find(n => /^tasks\.bak\.corrupt-.*\.json$/.test(n));
  assert.equal(fs.readFileSync(f.file(archive), 'utf8'), 'old broken backup');
  f.write('tasks.json', 'also broken');
  assert.deepEqual(f.open().tasks, saved);
});

test('设置、授权和同步的结构异常时仅从各自的健康备份恢复', t => {
  const f = fixture(t);
  f.write('tasks.json', saved);
  const expected = { 'settings.json': {pinned:true}, 'auth.json': {fake: 'test-only'}, 'douyin-sync.json': {knownIds:['a']} };
  for (const [name, value] of Object.entries(expected)) {
    f.write(name, []);
    f.write(name + '.bak', value);
  }
  const s = f.open();
  assert.equal(s.readOnly, false);
  assert.deepEqual(s.getProtectionStatus().recovered, Object.keys(expected));
  for (const [name, value] of Object.entries(expected)) {
    if (name === 'auth.json') {
      assert.deepEqual(s.loadAuthMap(), value);
      assert.equal(fs.readFileSync(f.file(name), 'utf8').includes('test-only'), false);
      assert.deepEqual(fs.readFileSync(f.file(name)), fs.readFileSync(f.file(name + '.bak')));
      continue;
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(f.file(name))), value);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.file(name + '.bak'))), value);
  }
});

test('主文件和备份替换时短暂锁定会重试，持续锁定时区分哪份已保存', t => {
  for (const target of ['tasks.json', 'tasks.json.bak']) {
    for (const fails of [2, 6]) {
      const f = fixture(t);
      f.write('tasks.json', saved);
      const store = f.open();
      const rename = fs.renameSync;
      let count = 0;
      fs.renameSync = function (from, to) {
        if (to === f.file(target) && ++count <= fails) throw Object.assign(new Error('test lock'), {code:'EPERM'});
        return rename.call(fs, from, to);
      };
      try {
        if (fails === 6) assert.throws(() => store.saveNote('one', '新内容'), {code:'EPERM'});
        else store.saveNote('one', '新内容');
      } finally {fs.renameSync = rename;}
      assert.equal(count, Math.min(fails + 1, 6));
      assert.equal(store.readOnly, fails === 6);
      const expected = (fails === 6 && target === 'tasks.json') ? saved[0].note.text : '新内容';
      assert.equal(JSON.parse(fs.readFileSync(f.file('tasks.json')))[0].note.text, expected);
      assert.equal(store.tasks[0].note.text, expected);
      assert.equal(JSON.parse(fs.readFileSync(f.file('tasks.json.bak')))[0].note.text, fails === 6 ? saved[0].note.text : '新内容');
      if (fails === 6 && target.endsWith('.bak')) assert.match(store.protection.message, /已保存.*备份/);
      assert.equal(fs.readdirSync(f.dir).some(n => n.includes('.tmp.')), false);
    }
  }
});

test('图片写入磁盘满时清除未写完的图片，并切换成只读', t => {
  const f = fixture(t);
  f.write('tasks.json', saved);
  const store = f.open();
  const write = fs.writeFileSync;
  fs.writeFileSync = function (file, ...args) {
    if (path.dirname(file) === store.imagesDir) {
      write.call(fs, file, 'partial');
      throw Object.assign(new Error('disk full'), {code:'ENOSPC'});
    }
    return write.call(fs, file, ...args);
  };
  try {
    assert.throws(() => store.materializeImageIfDataUrl('data:image/png;base64,AA==','one'), {code:'ENOSPC'});
  } finally {fs.writeFileSync = write;}
  assert.equal(store.readOnly, true);
  assert.deepEqual(fs.readdirSync(store.imagesDir), []);
  assert.deepEqual(store.tasks, saved);
});

test('文件占用重试期间有别的程序改动原件时，不用旧内容覆盖', t => {
  const f = fixture(t);
  f.write('tasks.json', saved);
  const store = f.open();
  const rename = fs.renameSync;
  let attempted = false;
  fs.renameSync = function (from, to) {
    if (to === f.file('tasks.json') && !attempted) {
      attempted = true;
      f.write('tasks.json', 'changed while locked');
      throw Object.assign(new Error('locked'), {code:'EBUSY'});
    }
    return rename.call(fs, from, to);
  };
  try {assert.throws(() => store.saveNote('one', '不能覆盖'), {code:'STORE_DATA_CHANGED'});}
  finally {fs.renameSync = rename;}
  assert(store.readOnly);
  assert.equal(fs.readFileSync(f.file('tasks.json'),'utf8'), 'changed while locked');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file('tasks.json.bak'))), saved);
  assert.equal(fs.readdirSync(f.dir).some(n => n.includes('.tmp.')), false);
});

test('运行中主文件被其他程序修改时拒绝覆盖', t => {
  const f = fixture(t);
  f.write('tasks.json', saved);
  const s = f.open();
  f.write('tasks.json', 'external');
  assert.throws(() => s.saveNote('one', '修改'), {code:'STORE_DATA_CHANGED'});
  assert.equal(s.readOnly, true);
  assert.equal(fs.readFileSync(f.file('tasks.json'),'utf8'), 'external');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file('tasks.json.bak'))), saved);
});

test('只重定位本项目已失效的旧图片，前端和 AI 均能读取，保留仍有效的原图、外部同名图和坏图路径', t => {
  const { pathToFileURL } = require('node:url');
  const { createIsolatedMockSamplePngBuffer } = require('../src/main/tray-icon');
  const { readTaskImageBlocks } = require('../src/main/ai-engine');
  const f = fixture(t);
  const oldDir = path.join(f.root, 'release', '收藏口袋-win32-x64', 'data', 'images');
  fs.mkdirSync(oldDir, {recursive:true});
  fs.mkdirSync(f.file('images'));
  const png = createIsolatedMockSamplePngBuffer(80, 60);
  const name = '模拟 图片#1.png';
  fs.writeFileSync(f.file('images/' + name), png);
  fs.writeFileSync(f.file('images/live.png'), png);
  fs.writeFileSync(path.join(oldDir,'live.png'), png);
  f.write('images/bad.png', 'not a real photo');
  const url = (dir,n) => pathToFileURL(path.join(dir,n)).href;
  const legacy = url(oldDir, name);
  const untouched = [url(oldDir, 'live.png'), url(path.join(f.root, 'other'), name), url(oldDir, 'bad.png')];
  const data = [{ id: 'original', imageUrl: legacy, imageUrls: [legacy, ...untouched] }];
  f.write('tasks.json', data);
  const s = f.open();
  const uiTask = s.getSnapshot().tasks[0];
  assert.equal(uiTask.imageUrl, pathToFileURL(f.file('images/' + name)).href);
  assert.deepEqual(uiTask.imageUrls, [uiTask.imageUrl, ...untouched]);
  const blocks = readTaskImageBlocks(s.tasks[0], 6, s.envConfig);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].data, png.toString('base64'));
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file('tasks.json'))), data);
});

test('项目正式包遇到只剩旧痕迹的数据目录，应进入只读界面而非退出或新建示例', t => {
  const {resolveRuntimeEnvConfig} = require('../src/main/env-config');
  for (const name of ['auth.json', 'tasks.corrupt-old.json', 'images/example.png', 'unexpected.txt']) {
    const f = fixture(t);
    if (name.startsWith('images/')) fs.mkdirSync(f.file('images'));
    f.write(name, name === 'auth.json' ? '{}' : 'old file');
    const list = () => fs.readdirSync(f.dir, {recursive:true}).sort();
    const before = list();
    const envConfig = resolveRuntimeEnvConfig({
      isPackaged:true, workspaceRoot:f.root, env:{POCKET_DATA_DIR:f.file('wrong')},
      execPath:path.join(f.root, 'release', '收藏口袋-win32-x64', '收藏口袋.exe')
    });
    assert.equal(envConfig.dataDir, f.dir);
    assert.equal(envConfig.requireExistingTasks, true);
    const store = new PocketStore(envConfig.dataDir, {envConfig: {
      envMode: 'test', isolated: true, dataDir: f.dir, requireExistingTasks: envConfig.requireExistingTasks
    }});
    const status = store.getSnapshot().protection;
    assert.equal(status.readOnly, true);
    assert.equal(status.code,'STORE_TASKS_MISSING');
    assert(status.message);
    assert.throws(() => store.ingestTasks([{title:'不能添加'}]), {code:'STORE_READ_ONLY'});
    assert.deepEqual(list(), before);
    assert.equal(fs.readFileSync(f.file(name),'utf8'), name === 'auth.json' ? '{}' : 'old file');
  }
});
