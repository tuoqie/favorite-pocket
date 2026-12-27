'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseCodexFavoritesOutput } = require('../src/main/store');
const { prepareBatch } = require('../src/main/ingest-content');
const { createApiAccess } = require('../src/main/api-access');
const { createTransactions } = require('../src/main/ingest-transactions');
const { createDelivery } = require('../src/main/ingest-delivery');
const { createInbox } = require('../src/main/ingest-inbox');
const { createSummaryRecovery } = require('../src/main/ingest-summary');

const ids = ['7310000000000000001', '7310000000000000002'];
const [a, b] = ids.map(id => 'https://www.douyin.com/video/' + id);
const other = 'https://www.iesdouyin.com/share/video/' + ids[0] + '/';
const text = ['标题：同一组', a, b].join('\n');
const markdown = ['**1. 同一组**', '- 标题：作品 #示例', '分享链接：[甲]', '(' + a + ')', '[乙](' + b + ')'].join('\n');

function fixture(initial = []) {
  assert.equal(process.env.POCKET_ENV, 'test');
  assert.equal(process.env.POCKET_ISOLATED_MODE, '1');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'parsing-'));
  const file = path.join(root, 'tasks.json');
  const directory = path.join(root, 'inbox');
  fs.mkdirSync(directory);
  fs.writeFileSync(file, JSON.stringify(initial), { flag: 'wx' });
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const context = { envMode: 'test', isolated: true, instanceId: 'parser-test' };
  const access = createApiAccess(context, { ttlMs: 60000 });
  const ticket = access.grant('mock', ['ingest'])();
  const transact = createTransactions({
    isWritable: () => true, load: read,
    save(rows) { fs.writeFileSync(file, JSON.stringify(rows)); return true; }
  });
  const service = createDelivery({ access, context, transact });
  const inbox = createInbox({ directory, allowedRoot: root, submit: service.receive, isWritable: () => true });
  async function drop(name, body) {
    const dest = path.join(directory, name);
    fs.writeFileSync(dest + '.tmp', body, { flag: 'wx' });
    fs.renameSync(dest + '.tmp', dest);
    await inbox.scan();
    const [scan] = await inbox.scan();
    const saved = scan.status === 'archived' ? path.join(directory, 'processed', name) : dest;
    assert.equal(fs.readFileSync(saved, 'utf8'), body);
    return scan;
  }
  async function submitted() {
    const calls = [];
    const submit = id => { calls.push(id); return true; };
    await createSummaryRecovery(transact).drain(submit);
    await createSummaryRecovery(transact).drain(submit);
    return calls;
  }
  return { post: body => service.post(ticket, body), drop, read, submitted };
}

async function checkPair(f, receipt, t, fromFile = false) {
  const rows = f.read();
  const calls = await f.submitted();
  t.diagnostic('expected=2 items=' + receipt.items.length + ' stored=' + rows.length +
    ' queued=' + receipt.queuedSummarizeCount + ' calls=' + calls.length);
  assert.deepEqual(rows.map(row => row.videoId), ids);
  assert.deepEqual(receipt.items, ids.map((_, index) => ({
    index, status: 'added', summary: 'queued', ...(fromFile ? { code: '' } : {})
  })));
  assert.equal(receipt.ingestedCount, rows.length);
  assert.equal(receipt.queuedSummarizeCount, 2);
  assert.deepEqual(calls, rows.map(row => row.id));
}

for (const [name, payload] of [
  ['纯文本', text], ['Markdown', markdown], ['rawBatchText', { rawBatchText: text }],
  ['codexOutput', { codexOutput: markdown }]
]) {
  test(name + ' 一标题两作品，旧版、新入库和回执逐条对账', async t => {
    const legacy = parseCodexFavoritesOutput(typeof payload === 'string' ? payload : Object.values(payload)[0]);
    assert.deepEqual(legacy.map(row => row.videoId).sort(), ids);
    const f = fixture();
    await checkPair(f, await f.post(payload), t);
  });
}

for (const [name, body] of [
  ['pair.txt', text], ['pair.md', markdown], ['pair.json', JSON.stringify({ rawBatchText: text })]
]) {
  test(name + ' 两作品全部入库才算归档成功', async t => {
    const f = fixture();
    const result = await f.drop(name, body);
    t.diagnostic('archive=' + result.status);
    await checkPair(f, result.receipt, t, true);
    assert.equal(result.status, 'archived');
  });
}

test('自带五条样本逐作品比对旧版发布时间、话题、原文及显示信息，回执不含正文', async t => {
  const sample = fs.readFileSync(path.resolve(__dirname, '../../测试工具/测试样本-Codex输出.txt'), 'utf8');
  const old = parseCodexFavoritesOutput(sample);
  assert.equal(old.length, 5);
  const f = fixture();
  const result = await f.post({ rawBatchText: sample });
  const rows = f.read();
  assert.equal(result.ingestedCount, 5);
  assert.deepEqual(rows.map(row => row.videoId), old.map(row => row.videoId));
  for (const key of ['publishedAt', 'hashtags', 'rawText']) {
    const count = list => list.filter(row => row[key]?.length).length;
    t.diagnostic(key + ' legacy=' + count(old) + ' stored=' + count(rows));
    assert.equal(count(old), 5);
  }
  for (const key of ['publishedAt', 'hashtags', 'rawText', 'title', 'author', 'duration', 'category', 'kind']) {
    assert.deepEqual(rows.map(row => row[key]), old.map(row => row[key]), key);
  }
  assert.deepEqual(result.items, old.map((_, index) => ({ index, status: 'added', summary: 'queued' })));
  assert.equal((await f.submitted()).length, 5);
});

test('同一作品带标点跨文本、JSON、文件和不同域名重投，只新增及总结一次', async t => {
  const f = fixture();
  const first = await f.post(a + '。');
  const retry = await f.post({ tasks: [
    { videoUrl: a + '，', summarize: true }, { videoInput: '分享 ' + a + '）', summarize: true },
    { videoUrl: other, summarize: true }, { videoId: ids[0], summarize: true }
  ] });
  const file = await f.drop('again.md', '标题：重试\n链接：[打开](' + a + ')。');
  const calls = await f.submitted();
  t.diagnostic('stored=' + f.read().length + ' calls=' + calls.length);
  assert.equal(first.ingestedCount, 1);
  assert.equal(first.queuedSummarizeCount, 1);
  assert.equal(retry.duplicateCount, 4);
  assert.equal(file.receipt.duplicateCount, 1);
  assert.equal(f.read().length, 1);
  assert.equal(f.read()[0].videoId, ids[0]);
  assert.equal(calls.length, 1);
});

test('链接尾标点在路径、modal_id、图文和显式配对中一致处理，保留冲突检查', () => {
  for (const suffix of ['。', '，', '）', ')', '】', '、', '；', ',', '。）。']) {
    for (const url of [a, 'https://www.douyin.com/note/' + ids[0], 'https://www.douyin.com/?modal_id=' + ids[0]]) {
      for (const input of [url + suffix, { videoUrl: url + suffix }, { videoInput: url + suffix },
        { videoUrl: url + suffix, videoId: ids[0] }]) {
        const [entry] = prepareBatch(input).entries;
        assert.equal(entry.task?.videoId, ids[0]);
        assert.ok(entry.keys.includes('work:' + ids[0]));
      }
    }
  }
  assert.equal(prepareBatch({ videoUrl: a + '?modal_id=' + ids[1] + '。' }).entries[0].code, 'IDENTITY_CONFLICT');
});

test('上一版已保存的转义句号链接按作品号查重，不改笔记、完成状态或图片', async () => {
  const old = { id: 'old', videoUrl: a + '%E3%80%82', done: true, note: { text: 'mock' }, imageUrls: ['mock.png'] };
  const f = fixture([old]);
  assert.equal((await f.post(other)).duplicateCount, 1);
  assert.deepEqual(f.read(), [old]);
  assert.deepEqual(await f.submitted(), []);
});

test('同一行相邻链接、显式编号及重复引用保持原顺序，不吞掉重复回执', async () => {
  const f = fixture();
  const result = await f.post('标题：两条\n视频 ID：' + ids[0] + '\n链接：' + a + '，' + b + '。\n' + other);
  assert.deepEqual(result.items.map(item => item.status), ['added', 'added', 'duplicate']);
  assert.deepEqual(f.read().map(row => row.videoId), ids);
  assert.equal((await f.submitted()).length, 2);
});

test('补提链接仍拒绝本机路径、冲突身份、伪造来源和夹带凭据，原文件保留', async () => {
  const f = fixture();
  const body = ['标题：混合', '视频 ID：' + ids[1], a, '链接：file:///C:/mock.mp4',
    '链接：https://user:mock@example.invalid/x', b].join('\n');
  const result = await f.drop('mixed.txt', body);
  assert.equal(result.status, 'retained');
  assert.deepEqual(result.receipt.items.map(item => item.code || item.status),
    ['IDENTITY_CONFLICT', 'LOCAL_PATH_DENIED', 'INVALID_CONTENT', 'added']);
  assert.deepEqual(f.read().map(row => row.videoId), [ids[1]]);
  const denied = await f.post({ source: 'inbox', codexOutput: text });
  assert.equal(denied.rejectedCount, 2);
  assert.equal(f.read().length, 1);
});

test('说明前言不挤占作品下标，真正异常的编号仍保留拒收回执', async () => {
  const f = fixture();
  const intro = '以下是收藏列表：\n1. 甲\n链接：' + a;
  const result = await f.drop('intro.md', intro);
  assert.equal(result.status, 'archived');
  assert.deepEqual(result.receipt.items, [{ index: 0, status: 'added', summary: 'queued', code: '' }]);
  const next = await f.post({ codexOutput: intro + '\n2. 乙\n作品 ID：abc' + ids[1] });
  assert.deepEqual(next.items.map(i => [i.index, i.code || i.status]), [[0, 'duplicate'], [1, 'INVALID_CONTENT']]);
});

test('凭据中的标点不截成新网址，标签中的本机路径不被其后网址掩盖', async () => {
  const f = fixture();
  for (const user of ['user[name]', 'user(name)', 'user，name']) {
    const url = 'https://' + user + ':mock@example.invalid/x';
    for (const input of [{ videoInput: url }, { videoUrl: url }, '链接：' + url, url]) {
      assert.equal((await f.post(input)).items[0].code, 'INVALID_CONTENT');
    }
  }
  const result = await f.post('标题：路径\n链接：C:\\mock.mp4 ' + a);
  assert.equal(result.items[0].code, 'LOCAL_PATH_DENIED');
  assert.deepEqual(f.read(), []);
});

test('右方括号和短链接尾标点在不同入口使用相同链接键，不误并其他作品', async () => {
  const f = fixture();
  const short = 'https://v.douyin.com/mock-short';
  const result = await f.post([{ videoUrl: a + ']' }, { videoInput: other },
    { videoUrl: short + '。' }, { videoInput: short }, { videoUrl: b }]);
  assert.deepEqual(result.items.map(i => i.status), ['added', 'duplicate', 'added', 'duplicate', 'added']);
  assert.deepEqual(f.read().map(row => row.videoUrl), [a, short, b]);
});

test('作品路径里的附加字符不能截掉后冒充已知编号，单项多链接不静默只取一条', () => {
  for (const input of [a + '[extra]', '链接：' + a + '[extra]', { videoInput: a + '[extra]' }]) {
    const [entry] = prepareBatch(input).entries;
    assert.ok(!entry.keys?.includes('work:' + ids[0]));
  }
  for (const field of ['videoUrl', 'videoInput']) {
    assert.equal(prepareBatch({ [field]: a + '，' + b }).entries[0].code, 'IDENTITY_CONFLICT');
  }
});
