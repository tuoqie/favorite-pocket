'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const target = path.join(__dirname, '../src/main/ingest-inbox.js');
const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'b2-inbox-'));

function receiptFor(file) {
  return path.join(sandboxRoot, '.' + path.basename(path.dirname(file)) + '.receipts', path.basename(file) + '.receipt.json');
}

function runDir(name) {
  const dir = path.join(sandboxRoot, `${name}-${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function loadModule() {
  assert.ok(fs.existsSync(target), 'B2 独立收件箱模块尚未实现');
  return require(target);
}

function accepted(index = 0, status = 'added') {
  return {
    ok: true,
    items: [{ index, status, summary: status === 'added' ? 'queued' : 'none' }],
    ingestedCount: status === 'added' ? 1 : 0,
    queuedSummarizeCount: status === 'added' ? 1 : 0
  };
}

test('文件连续两轮稳定后才提交，归档和回执不暴露内容', async () => {
  const { createInbox } = loadModule();
  const dir = runDir('stable');
  const source = path.join(dir, 'batch.json');
  const secret = 'private-content-marker';
  fs.writeFileSync(source, JSON.stringify([{ title: secret }]));
  const submitted = [];
  const inbox = createInbox({
    directory: dir,
    allowedRoot: sandboxRoot,
    submit: async payload => { submitted.push(payload); return accepted(); },
    isWritable: () => true
  });

  assert.equal((await inbox.scan())[0].status, 'waiting');
  assert.equal(submitted.length, 0);
  const second = await inbox.scan();
  assert.equal(second[0].status, 'archived');
  assert.deepEqual(second[0].receipt.items, [{ index: 0, status: 'added', code: '', summary: 'queued' }]);
  assert.equal(second[0].receipt.sidecar, 'batch.json.receipt.json');
  assert.deepEqual(submitted, [[{ title: secret }]]);
  assert.equal(fs.existsSync(source), false);
  assert.equal(fs.existsSync(path.join(dir, 'processed', 'batch.json')), true);
  const receipt = fs.readFileSync(receiptFor(source), 'utf8');
  assert.ok(!receipt.includes(secret));
  assert.deepEqual(JSON.parse(receipt).items, [{ index: 0, status: 'added', code: '', summary: 'queued' }]);
});

test('JSON、Markdown、TXT 使用同一提交入口且忽略保留文件', async () => {
  const { createInbox } = loadModule();
  const dir = runDir('formats');
  fs.writeFileSync(path.join(dir, 'one.json'), JSON.stringify({ tasks: [{ title: 'json' }] }));
  fs.writeFileSync(path.join(dir, 'two.md'), '# markdown');
  fs.writeFileSync(path.join(dir, 'three.txt'), 'plain text');
  fs.writeFileSync(path.join(dir, 'README.txt'), 'ignored');
  fs.writeFileSync(path.join(dir, '.partial.txt'), 'ignored');
  const submitted = [];
  const inbox = createInbox({
    directory: dir,
    allowedRoot: sandboxRoot,
    submit: async payload => { submitted.push(payload); return accepted(); },
    isWritable: () => true
  });
  await inbox.scan();
  const results = await inbox.scan();
  assert.equal(results.filter(row => row.status === 'archived').length, 3);
  assert.deepEqual(submitted, [{ tasks: [{ title: 'json' }] }, 'plain text', '# markdown']);
});

test('只读期间完全暂停，恢复后仍先观察稳定性', async () => {
  const { createInbox } = loadModule();
  const dir = runDir('readonly');
  const file = path.join(dir, 'paused.txt');
  fs.writeFileSync(file, 'content');
  let writable = false;
  let calls = 0;
  const inbox = createInbox({
    directory: dir,
    allowedRoot: sandboxRoot,
    submit: async () => { calls++; return accepted(); },
    isWritable: () => writable
  });
  assert.deepEqual(await inbox.scan(), [{ status: 'paused', code: 'READ_ONLY' }]);
  assert.equal(fs.existsSync(receiptFor(file)), false);
  writable = true;
  assert.equal((await inbox.scan())[0].status, 'waiting');
  assert.equal((await inbox.scan())[0].status, 'archived');
  assert.equal(calls, 1);
});

test('扫描中切换只读会在下一个文件前停写，恢复后继续', async () => {
  const { createInbox } = loadModule();
  const dir = runDir('readonly-mid-scan');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b');
  let pauseAfter = () => fs.existsSync(receiptFor(path.join(dir, 'a.txt')));
  const inbox = createInbox({
    directory: dir,
    allowedRoot: sandboxRoot,
    submit: async () => accepted(),
    isWritable: () => !pauseAfter()
  });
  const first = await inbox.scan();
  assert.deepEqual(first.map(row => row.status), ['waiting', 'paused']);
  assert.equal(fs.existsSync(receiptFor(path.join(dir, 'a.txt'))), true);
  assert.equal(fs.existsSync(receiptFor(path.join(dir, 'b.txt'))), false);
  pauseAfter = () => !fs.existsSync(path.join(dir, 'a.txt'));
  assert.deepEqual((await inbox.scan()).map(row => row.status), ['archived', 'paused']);
});

test('未写完的文件变化后重新观察，真正损坏的JSON有限重试并保留原件', async () => {
  const { createInbox } = loadModule();
  const dir = runDir('corrupt');
  const file = path.join(dir, 'broken.json');
  fs.writeFileSync(file, '[{"title":');
  let calls = 0;
  const inbox = createInbox({
    directory: dir,
    allowedRoot: sandboxRoot,
    submit: async () => { calls++; return accepted(); },
    isWritable: () => true,
    maxAttempts: 2
  });
  assert.equal((await inbox.scan())[0].status, 'waiting');
  fs.appendFileSync(file, '"done"}]');
  assert.equal((await inbox.scan())[0].status, 'waiting');
  assert.equal((await inbox.scan())[0].status, 'archived');
  assert.equal(calls, 1);

  const bad = path.join(dir, 'really-bad.json');
  fs.writeFileSync(bad, '{bad');
  assert.equal((await inbox.scan()).find(row => row.file === 'really-bad.json').status, 'waiting');
  assert.equal((await inbox.scan()).find(row => row.file === 'really-bad.json').status, 'retrying');
  assert.equal((await inbox.scan()).find(row => row.file === 'really-bad.json').status, 'rejected');
  assert.equal((await inbox.scan()).find(row => row.file === 'really-bad.json').status, 'rejected');
  assert.equal(fs.existsSync(bad), true);
  assert.equal(calls, 1);
  const receipt = JSON.parse(fs.readFileSync(receiptFor(bad), 'utf8'));
  assert.equal(receipt.code, 'INVALID_INBOX_FILE');
  assert.equal(receipt.attempts, 2);
});

test('暂时占用有限重试，恢复读取后只提交一次', async () => {
  const { createInbox } = loadModule();
  const dir = runDir('busy');
  const file = path.join(dir, 'busy.txt');
  fs.writeFileSync(file, 'busy content');
  let reads = 0;
  let submits = 0;
  const inbox = createInbox({
    directory: dir,
    allowedRoot: sandboxRoot,
    readFile: filename => {
      reads++;
      if (reads < 3) throw Object.assign(new Error('busy marker'), { code: 'EBUSY' });
      return fs.readFileSync(filename, 'utf8');
    },
    submit: async () => { submits++; return accepted(); },
    isWritable: () => true,
    maxAttempts: 3
  });
  assert.equal((await inbox.scan())[0].status, 'waiting');
  assert.equal((await inbox.scan())[0].status, 'retrying');
  assert.equal((await inbox.scan())[0].status, 'retrying');
  assert.equal((await inbox.scan())[0].status, 'archived');
  assert.equal(submits, 1);
  assert.ok(!fs.readFileSync(receiptFor(file), 'utf8').includes('busy marker'));
});

test('部分失败只重试失败索引，拒绝和结果待确认不自动重投', async () => {
  const { createInbox } = loadModule();
  const dir = runDir('partial');
  const file = path.join(dir, 'batch.json');
  fs.writeFileSync(file, JSON.stringify([{ title: 'a' }, { title: 'b' }, { title: 'c' }, { title: 'd' }]));
  const metas = [];
  const inbox = createInbox({
    directory: dir,
    allowedRoot: sandboxRoot,
    submit: async (payload, meta) => {
      metas.push({ payload, meta });
      if (metas.length === 1) return {
        ok: false,
        items: [
          { index: 0, status: 'added', summary: 'queued' },
          { index: 1, status: 'failed', code: 'WRITE_FAILED', summary: 'none' },
          { index: 2, status: 'rejected', code: 'INVALID_CONTENT', summary: 'none' },
          { index: 3, status: 'pending', code: 'RESULT_UNKNOWN', summary: 'pending' }
        ],
        ingestedCount: 1,
        queuedSummarizeCount: 1
      };
      return { ok: true, items: [{ index: 1, status: 'added', summary: 'queued' }], ingestedCount: 1, queuedSummarizeCount: 1 };
    },
    isWritable: () => true
  });
  await inbox.scan();
  assert.equal((await inbox.scan())[0].status, 'retrying');
  const third = await inbox.scan();
  assert.equal(third[0].status, 'retained');
  assert.equal(third[0].receipt.ingestedCount, 1);
  assert.deepEqual(metas.map(row => row.meta.retryIndexes), [null, [1]]);
  assert.equal(metas.length, 2);
  assert.equal(fs.existsSync(file), true);
  const fourth = await inbox.scan();
  assert.equal(fourth[0].status, 'retained');
  assert.equal(fourth[0].receipt, undefined);
  assert.equal(fourth[0].history.ingestedCount, 2);
  assert.equal(metas.length, 2);
});

test('文本批次允许多条回执，明确失败达到上限后停止自动重试', async () => {
  const { createInbox } = loadModule();
  const dir = runDir('text-batch');
  fs.writeFileSync(path.join(dir, 'multi.md'), 'two parsed entries');
  let calls = 0;
  const inbox = createInbox({
    directory: dir,
    allowedRoot: sandboxRoot,
    submit: async () => {
      calls++;
      return {
        ok: true,
        items: [
          { index: 0, status: 'added', summary: 'queued' },
          { index: 1, status: 'duplicate', summary: 'none' }
        ],
        ingestedCount: 1,
        queuedSummarizeCount: 1
      };
    },
    isWritable: () => true
  });
  await inbox.scan();
  assert.equal((await inbox.scan())[0].status, 'archived');
  assert.equal(calls, 1);

  const failed = path.join(dir, 'failed.json');
  fs.writeFileSync(failed, JSON.stringify([{ title: 'retry' }]));
  const exhausted = createInbox({
    directory: dir,
    allowedRoot: sandboxRoot,
    submit: async () => {
      calls++;
      return {
        ok: false,
        items: [{ index: 0, status: 'failed', code: 'WRITE_FAILED', summary: 'none' }],
        ingestedCount: 0,
        queuedSummarizeCount: 0
      };
    },
    isWritable: () => true,
    maxAttempts: 2
  });
  await exhausted.scan();
  assert.equal((await exhausted.scan())[0].status, 'retrying');
  assert.equal((await exhausted.scan())[0].status, 'retained');
  assert.equal((await exhausted.scan())[0].status, 'retained');
  assert.equal(calls, 3);
  const receipt = JSON.parse(fs.readFileSync(receiptFor(failed), 'utf8'));
  assert.equal(receipt.code, 'ITEM_RETRIES_EXHAUSTED');
  assert.equal(receipt.attempts, 2);
});

test('提交结果未知时按原下标保留待确认项且不自动重投', async () => {
  const { createInbox } = loadModule();
  const dir = runDir('unknown');
  const file = path.join(dir, 'unknown.json');
  fs.writeFileSync(file, JSON.stringify([{ title: 'one' }, { title: 'two' }]));
  let calls = 0;
  const inbox = createInbox({
    directory: dir,
    allowedRoot: sandboxRoot,
    submit: async () => { calls++; throw new Error('private model detail'); },
    isWritable: () => true
  });
  await inbox.scan();
  assert.equal((await inbox.scan())[0].status, 'retained');
  assert.equal((await inbox.scan())[0].status, 'retained');
  assert.equal(calls, 1);
  const receipt = fs.readFileSync(receiptFor(file), 'utf8');
  assert.ok(!receipt.includes('private model detail'));
  assert.deepEqual(JSON.parse(receipt).items, [
    { index: 0, status: 'pending', code: 'RESULT_UNKNOWN', summary: 'pending' },
    { index: 1, status: 'pending', code: 'RESULT_UNKNOWN', summary: 'pending' }
  ]);
});

test('已知条目缺少逐条回执时按结果未知停住，不能误归档', async () => {
  const { createInbox } = loadModule();
  const dir = runDir('missing-receipt');
  const file = path.join(dir, 'missing.json');
  fs.writeFileSync(file, JSON.stringify([{ title: 'one' }, { title: 'two' }]));
  let calls = 0;
  const inbox = createInbox({
    directory: dir,
    allowedRoot: sandboxRoot,
    submit: async () => {
      calls++;
      return { ok: true, items: [{ index: 0, status: 'added', summary: 'none' }], ingestedCount: 1, queuedSummarizeCount: 0 };
    },
    isWritable: () => true
  });
  await inbox.scan();
  assert.equal((await inbox.scan())[0].status, 'retained');
  assert.equal((await inbox.scan())[0].status, 'retained');
  assert.equal(calls, 1);
  assert.equal(fs.existsSync(file), true);
  assert.equal(JSON.parse(fs.readFileSync(receiptFor(file), 'utf8')).code, 'RESULT_UNKNOWN');
});

test('归档失败后只重试归档，重启对象也不重新提交', async () => {
  const { createInbox } = loadModule();
  const dir = runDir('archive');
  const file = path.join(dir, 'once.txt');
  fs.writeFileSync(file, 'once');
  let submits = 0;
  let renames = 0;
  const options = {
    directory: dir,
    allowedRoot: sandboxRoot,
    submit: async () => { submits++; return accepted(); },
    isWritable: () => true,
    archive: (from, to) => {
      renames++;
      if (renames === 1) throw Object.assign(new Error('rename marker'), { code: 'EPERM' });
      fs.renameSync(from, to);
    }
  };
  const first = createInbox(options);
  await first.scan();
  const pending = (await first.scan())[0];
  assert.equal(pending.status, 'archive-pending');
  assert.equal(pending.receipt.ingestedCount, 1);
  assert.equal(submits, 1);
  const restarted = createInbox(options);
  const archived = (await restarted.scan())[0];
  assert.equal(archived.status, 'archived');
  assert.equal(archived.receipt, undefined);
  assert.equal(archived.history.ingestedCount, 1);
  assert.equal(submits, 1);
  assert.ok(!fs.readFileSync(receiptFor(file), 'utf8').includes('rename marker'));
});

test('损坏回执关闭处理，归档不覆盖同名文件', async () => {
  const { createInbox } = loadModule();
  const dir = runDir('state');
  const blocked = path.join(dir, 'blocked.txt');
  fs.writeFileSync(blocked, 'blocked');
  fs.mkdirSync(path.dirname(receiptFor(blocked)), { recursive: true });
  fs.writeFileSync(receiptFor(blocked), '{bad');
  let submits = 0;
  const inbox = createInbox({
    directory: dir,
    allowedRoot: sandboxRoot,
    submit: async () => { submits++; return accepted(); },
    isWritable: () => true
  });
  assert.equal((await inbox.scan())[0].status, 'state-corrupt');
  assert.equal(submits, 0);

  const unsafeState = path.join(dir, 'unsafe-state.txt');
  fs.writeFileSync(unsafeState, 'unsafe state');
  fs.mkdirSync(receiptFor(unsafeState));
  assert.equal((await inbox.scan()).find(row => row.file === 'unsafe-state.txt').status, 'state-corrupt');
  assert.equal(submits, 0);

  const safe = path.join(dir, 'safe.txt');
  fs.writeFileSync(safe, 'new');
  fs.mkdirSync(path.join(dir, 'processed'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'processed', 'safe.txt'), 'old');
  await inbox.scan();
  assert.equal((await inbox.scan()).find(row => row.file === 'safe.txt').status, 'archived');
  assert.equal(fs.readFileSync(path.join(dir, 'processed', 'safe.txt'), 'utf8'), 'old');
  assert.equal(fs.readFileSync(path.join(dir, 'processed', 'safe-1.txt'), 'utf8'), 'new');
});

test('已归档文件同名再次投递时重新收件且不覆盖旧归档', async () => {
  const { createInbox } = loadModule();
  const dir = runDir('same-name');
  const file = path.join(dir, 'same.txt');
  let calls = 0;
  const inbox = createInbox({
    directory: dir,
    allowedRoot: sandboxRoot,
    submit: async () => {
      calls++;
      return accepted(0, calls === 1 ? 'added' : 'duplicate');
    },
    isWritable: () => true
  });
  fs.writeFileSync(file, 'same content');
  await inbox.scan();
  assert.equal((await inbox.scan())[0].status, 'archived');
  fs.writeFileSync(file, 'same content');
  assert.equal((await inbox.scan())[0].status, 'waiting');
  assert.equal((await inbox.scan())[0].status, 'archived');
  assert.equal(calls, 2);
  assert.equal(fs.readFileSync(path.join(dir, 'processed', 'same.txt'), 'utf8'), 'same content');
  assert.equal(fs.readFileSync(path.join(dir, 'processed', 'same-1.txt'), 'utf8'), 'same content');
});

test('目录边界、符号链接和硬链接全部拒绝', async t => {
  const { createInbox } = loadModule();
  assert.throws(() => createInbox({
    directory: path.dirname(sandboxRoot), allowedRoot: sandboxRoot, submit: async () => accepted(), isWritable: () => true
  }), /directory/i);

  const dir = runDir('links');
  const original = path.join(dir, 'original.txt');
  const hard = path.join(dir, 'hard.txt');
  fs.writeFileSync(original, 'content');
  let hardLinksSupported = true;
  try {
    fs.linkSync(original, hard);
  } catch (error) {
    if (error.code === 'EPERM') {
      hardLinksSupported = false;
      t.diagnostic('Windows 未允许创建硬链接，使用注入的文件状态验证相同边界');
    } else throw error;
  }
  const targetOutside = path.join(runDir('link-target'), 'outside.txt');
  fs.writeFileSync(targetOutside, 'outside');
  const symbolic = path.join(dir, 'symbolic.txt');
  try {
    fs.symlinkSync(targetOutside, symbolic, 'file');
  } catch (error) {
    if (error.code === 'EPERM') t.diagnostic('Windows 未允许创建符号链接，硬链接边界仍执行');
    else throw error;
  }
  let submits = 0;
  const inbox = createInbox({
    directory: dir,
    allowedRoot: sandboxRoot,
    submit: async () => { submits++; return accepted(); },
    isWritable: () => true,
    lstat: filename => {
      const stat = fs.lstatSync(filename);
      if (!hardLinksSupported && filename === original) return Object.assign(Object.create(stat), stat, { nlink: 2 });
      return stat;
    }
  });
  const rows = await inbox.scan();
  assert.equal(rows.find(row => row.file === 'original.txt').code, 'UNSAFE_FILE');
  if (hardLinksSupported) assert.equal(rows.find(row => row.file === 'hard.txt').code, 'UNSAFE_FILE');
  if (fs.existsSync(symbolic)) assert.equal(rows.find(row => row.file === 'symbolic.txt').code, 'UNSAFE_FILE');
  assert.equal(submits, 0);
});

test('读取状态持续占用时有限重试，重启仍保留原因和原件', async () => {
  const dir = runDir('stat-busy');
  const file = path.join(dir, 'locked.json');
  fs.writeFileSync(file, '[]');
  let probes = 0;
  const options = { directory: dir, allowedRoot: sandboxRoot, maxAttempts: 2,
    lstat() { probes++; throw Object.assign(new Error('mock'), { code: 'EBUSY' }); },
    isWritable: () => true, submit: async () => assert.fail('不能提交') };
  for (let i = 0; i < 5; i++) await loadModule().createInbox(options).scan();
  assert.equal(probes, 2);
  assert.equal(fs.existsSync(file), true);
  assert.equal(JSON.parse(fs.readFileSync(receiptFor(file))).code, 'FILE_BUSY');
});

test('失败条目重试中途遇到占用或丢回执，保留成功项和原下标，不重复提交', async () => {
  const dir = runDir('partial-busy');
  const file = path.join(dir, 'partial.json');
  fs.writeFileSync(file, '[{},{}]');
  let reads = 0;
  const requests = [];
  const options = { directory: dir, allowedRoot: sandboxRoot,
    readFile(name) {
      if (++reads === 2) throw Object.assign(new Error('mock'), { code: 'EBUSY' });
      return fs.readFileSync(name, 'utf8');
    },
    isWritable: () => true,
    submit: async (_, { retryIndexes }) => {
      requests.push(retryIndexes);
      if (requests.length === 2) throw new Error('lost');
      return { items: [accepted().items[0], { index: 1, status: 'failed', summary: 'none' }] };
    } };
  for (let scan = 0; scan < 6; scan++) await loadModule().createInbox(options).scan();
  assert.deepEqual(requests, [null, [1]]);
  assert.deepEqual(JSON.parse(fs.readFileSync(receiptFor(file))).items.map(item => item.status), ['added', 'pending']);
});

test('可解析但内容损坏的状态不能归档，其他文件仍可收件', async () => {
  const dir = runDir('malformed');
  const file = path.join(dir, 'bad.json');
  fs.writeFileSync(file, '[{}]');
  fs.writeFileSync(path.join(dir, 'good.json'), '[{}]');
  const inbox = loadModule().createInbox({ directory: dir, allowedRoot: sandboxRoot,
    isWritable: () => true, submit: async () => accepted() });
  await inbox.scan();
  const state = JSON.parse(fs.readFileSync(receiptFor(file)));
  fs.writeFileSync(receiptFor(file), JSON.stringify({ ...state, stage: 'archive-pending', items: [null] }));
  const results = await inbox.scan();
  assert.equal(results.find(r => r.file === 'bad.json').status, 'state-corrupt');
  assert.equal(results.find(r => r.file === 'good.json').status, 'archived');
  assert.equal(fs.existsSync(file), true);
});
