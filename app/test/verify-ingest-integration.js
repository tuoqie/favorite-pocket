'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { replace, decode } = require('../src/main/data-files');
const { createApiAccess } = require('../src/main/api-access');
const { createTransactions } = require('../src/main/ingest-transactions');
const { createDelivery } = require('../src/main/ingest-delivery');
const { createInbox } = require('../src/main/ingest-inbox');
const { createSummaryRecovery } = require('../src/main/ingest-summary');

const original = { id: 'original', videoId: '7310000000000000000', title: 'fixture',
  done: true, note: { text: 'mock note' }, imageUrls: ['fixture-only'], completedAt: 42 };
const work = { videoId: '7310000000000000001', title: 'new', summarize: true };
const link = 'https://www.douyin.com/note/' + work.videoId;
const context = { envMode: 'test', isolated: true, instanceId: 'fixture' };

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'b2-combined-'));
  const file = path.join(root, 'tasks.json');
  const directory = path.join(root, 'inbox');
  fs.mkdirSync(directory);
  const image = path.join(root, 'mock-image');
  fs.writeFileSync(image, 'image-bytes');
  replace(file, Buffer.from(JSON.stringify([original])), true);
  let bytes;
  const read = () => decode('tasks.json', fs.readFileSync(file));
  const store = {
    isWritable: () => true,
    load() {
      bytes = fs.readFileSync(file);
      return decode('tasks.json', bytes);
    },
    save(next) {
      replace(file, Buffer.from(JSON.stringify(next)), true, bytes);
      return true;
    }
  };
  function open(options = {}) {
    const access = createApiAccess(context, { ttlMs: 60000 });
    const ticket = access.grant('fixture', ['ingest'])();
    const transact = createTransactions(store);
    const service = createDelivery({ access, context, transact });
    const inbox = createInbox({ directory, allowedRoot: root, isWritable: () => store.isWritable(),
      submit: service.receive, ...options });
    return { post: payload => service.post(ticket, payload), inbox, queue: createSummaryRecovery(transact) };
  }
  function drop(name, content) {
    const dest = path.join(directory, name);
    fs.writeFileSync(dest + '.tmp', content, { flag: 'wx' });
    fs.renameSync(dest + '.tmp', dest);
    return dest;
  }
  return { file, open, store, drop, read, image };
}

test('同一作品通过模拟 HTTP 与真实隔离文件同时到达，双向顺序均只写一次、总结一次', async () => {
  for (const httpFirst of [true, false]) {
    const f = fixture();
    const { post, inbox, queue } = f.open();
    f.drop('new.md', '[demo](' + link + ')');
    await inbox.scan();
    const [http, scans] = httpFirst
      ? await Promise.all([post(work), inbox.scan()])
      : (await Promise.all([inbox.scan(), post(work)])).reverse();
    const fromFile = scans[0].receipt;
    assert.equal(http.ingestedCount + fromFile.ingestedCount, 1);
    assert.equal(http.duplicateCount + fromFile.duplicateCount, 1);
    assert.equal(http.queuedSummarizeCount + fromFile.queuedSummarizeCount, 1);
    let calls = 0;
    const submit = () => { calls++; return true; };
    await Promise.all([queue.drain(submit), queue.drain(submit)]);
    const restarted = f.open();
    await restarted.queue.drain(submit);
    assert.equal((await restarted.post({ ...work, title: 'changed' })).duplicateCount, 1);
    assert.equal(calls, 1);
    assert.equal(f.read().length, 2);
    assert.deepEqual(f.read().find(t => t.id === 'original'), original);
    assert.equal(fs.readFileSync(f.image, 'utf8'), 'image-bytes');
  }
});

test('JSON、MD、TXT 统一限制，重复旧作品不可覆盖，拒绝原件仍在', async () => {
  const f = fixture();
  const { inbox } = f.open();
  const rejected = f.drop('deny.json', JSON.stringify({ source: 'douyin-cli', tasks: [work] }));
  const mixed = f.drop('mixed.json', JSON.stringify([work, { filePath: 'blocked.txt' }, { ...work, videoId: original.videoId }]));
  f.drop('note.txt', link);
  f.drop('other.md', '[name](' + link + ')');
  await inbox.scan();
  const result = await inbox.scan();
  assert.equal(result.filter(r => r.receipt).length, 4);
  assert.equal(result.reduce((n, r) => n + r.receipt.ingestedCount, 0), 1);
  assert.equal(result.reduce((n, r) => n + r.receipt.rejectedCount, 0), 2);
  assert.equal(result.reduce((n, r) => n + r.receipt.duplicateCount, 0), 3);
  assert.ok(fs.existsSync(rejected) && fs.existsSync(mixed));
  assert.deepEqual(f.read().find(t => t.id === 'original'), original);
  await f.open().inbox.scan();
  assert.equal(f.read().length, 2);
});

test('非法日期整批拒绝，原文件、任务、备份和图片逐字节不变，恢复后合法任务可写', async () => {
  const f = fixture();
  const { inbox, post } = f.open();
  const data = [work, { title: 'invalid', createdDate: '2025-02-29' }];
  const source = f.drop('dates.json', JSON.stringify(data));
  const snapshot = () => [source, f.file, f.file + '.bak', f.image].map(p => fs.readFileSync(p));
  const before = snapshot();
  await inbox.scan();
  const [scan] = await inbox.scan();
  assert.equal(scan.receipt.code, 'INVALID_TASK_DATE');
  assert.equal((await post(data)).code, 'INVALID_TASK_DATE');
  assert.deepEqual(snapshot(), before);
  assert.equal((await post(work)).ingestedCount, 1);
});

test('丢失存储回执后再次投递只得重复，归档失败及恢复也不重做总结', async () => {
  const f = fixture();
  const save = f.store.save;
  f.store.save = next => { save(next); throw new Error('mock lost response'); };
  const received = await f.open().post(work);
  assert.equal(received.pendingCount, 1);
  f.store.save = save;
  const broken = f.open({ archive() { throw new Error('busy'); } });
  const originalFile = f.drop('again.txt', link);
  await broken.inbox.scan();
  const [scan] = await broken.inbox.scan();
  assert.equal(scan.receipt.duplicateCount, 1);
  assert.ok(fs.existsSync(originalFile));
  let calls = 0;
  const submit = () => { calls++; throw new Error('unknown'); };
  await broken.queue.drain(submit);
  const recovered = f.open({ submit() { assert.fail('归档重试不能重新投递'); } });
  assert.equal((await recovered.inbox.scan())[0].status, 'archived');
  assert.equal(fs.existsSync(originalFile), false);
  await recovered.queue.drain(submit);
  assert.equal(calls, 1);
  assert.equal((await recovered.queue.pending()).length, 1);
});

test('读写保护后重开，只处理没做过的内容，任务主文件无法解析时禁止覆盖', async () => {
  const f = fixture();
  const { inbox, post } = f.open();
  const deposit = f.drop('later.json', JSON.stringify([work]));
  await inbox.scan();
  f.store.isWritable = () => false;
  assert.equal((await inbox.scan())[0].status, 'paused');
  assert.equal((await post(work)).failedCount, 1);
  assert.equal(f.read().length, 1);
  assert.ok(fs.existsSync(deposit));
  f.store.isWritable = () => true;
  const resumed = f.open();
  assert.equal((await resumed.inbox.scan())[0].receipt.ingestedCount, 1);
  assert.equal((await resumed.post(work)).duplicateCount, 1);
  const backup = fs.readFileSync(f.file + '.bak');
  fs.writeFileSync(f.file, '{');
  assert.equal((await resumed.post({ title: 'blocked' })).failedCount, 1);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{');
  assert.deepEqual(fs.readFileSync(f.file + '.bak'), backup);
});

test('等待写入期间文件被续写，不能把未提交过的新内容归档', async () => {
  const f = fixture();
  const source = f.drop('changing.txt', 'first');
  const { inbox } = f.open({ submit: async () => {
    fs.appendFileSync(source, ' second');
    return { ok: true, items: [{ index: 0, status: 'added', summary: 'none' }] };
  } });
  await inbox.scan();
  assert.equal((await inbox.scan())[0].status, 'state-conflict');
  assert.equal(fs.readFileSync(source, 'utf8'), 'first second');
  assert.equal((await f.open().inbox.scan())[0].status, 'state-conflict');
});

test('连续归档失败只尝试三次，重开不再调用归档或投递', async () => {
  const f = fixture();
  const source = f.drop('archive.json', JSON.stringify([work]));
  let attempts = 0;
  const options = { archive() { attempts++; throw new Error('simulated busy'); } };
  for (let i = 0; i < 7; i++) await f.open(options).inbox.scan();
  assert.equal(attempts, 3);
  assert.equal(f.read().length, 2);
  assert.equal(fs.existsSync(source), true);
});

test('伪造同名收件回执不能跳过正常提交，也不能将任意文件选作归档目标', async () => {
  const f = fixture();
  const file = f.drop('spoof.json', JSON.stringify([work]));
  const stat = fs.lstatSync(file);
  const fake = JSON.stringify({ version: 1, stage: 'archive-pending', items: [],
    fingerprint: [stat.dev, stat.ino, stat.size, stat.mtimeMs].join(':'), archiveTarget: 'other.txt' });
  fs.writeFileSync(file + '.receipt.json', fake);
  const { inbox } = f.open();
  await inbox.scan();
  await inbox.scan();
  assert.equal(f.read().length, 2);
  assert.equal(fs.existsSync(path.join(path.dirname(file), 'processed', 'other.txt')), false);
  assert.equal(fs.readFileSync(file + '.receipt.json', 'utf8'), fake);
});

test('待处理的原件在提交期间切为只读，不能继续归档或重复投递', async () => {
  const f = fixture();
  const file = f.drop('pause.json', JSON.stringify([work]));
  let submits = 0;
  const options = { submit() {
    submits++;
    f.store.isWritable = () => false;
    return { ok: true, items: [{ index: 0, status: 'added', summary: 'none' }] };
  } };
  const { inbox } = f.open(options);
  await inbox.scan();
  assert.equal((await inbox.scan())[0].status, 'paused');
  assert.equal(fs.existsSync(file), true);
  f.store.isWritable = () => true;
  await f.open(options).inbox.scan();
  assert.equal(submits, 1);
});
