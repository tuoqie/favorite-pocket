'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const test = require('node:test');
const assert = require('node:assert/strict');

const target = '../src/main/ingest-content';

function subject() {
  return require(target);
}

test('不接收夹带登录信息的链接，同一行多链接不放大整段正文，已有总结不自动再排队', () => {
  const { prepareBatch } = subject();
  assert.equal(prepareBatch({ videoUrl: 'https://fixture:example@example.invalid/x' }).entries[0].code, 'INVALID_CONTENT');
  const line = '参考说明 ' + Array.from({ length: 20 }, (_, i) => 'https://example.invalid/' + i).join(' ');
  const entries = prepareBatch(line).entries;
  assert.equal(entries.length, 20);
  assert.equal(entries.filter(entry => entry.task.rawText?.includes('参考说明')).length, 1);
  assert.equal(prepareBatch({ summary: '已总结' }, { autoSummarize: true }).entries[0].summarize, false);
});

test('只保留新任务内容，外部编号、本机路径、图片和内部状态逐条拒绝', () => {
  const { prepareBatch } = subject();
  const result = prepareBatch({
    source: 'my-local-agent',
    tasks: [
      {
        title: '安全内容', category: '学习', author: '@示例', rawText: '正文',
        summary: '摘要', points: ['一点'], hashtags: ['#测试'], summarize: false,
        createdDate: '2024-02-29', extraIgnored: '不能进入任务'
      },
      { id: 'old-task', title: '借编号覆盖' },
      { title: '读本机文件', filePath: 'C:\\Users\\example\\secret.txt' },
      { title: '写图片', imageUrl: 'file:///C:/secret.png' },
      { title: '伪造状态', note: { text: '覆盖笔记' }, completed: true },
      { title: '强制总结', forceSummarize: true },
      { title: '伪造内部来源', source: 'inbox' }
    ]
  });

  assert.deepEqual(result.entries[0], {
    task: {
      title: '安全内容', category: '学习', author: '@示例', rawText: '正文',
      summary: '摘要', points: ['一点'], hashtags: ['#测试'], createdDate: '2024-02-29'
    },
    keys: ['text:ee030e324299c1e25e851c0d4373282d6aef285ad36263aa9de53eabf41dda39'],
    summarize: false
  });
  assert.deepEqual(result.entries.slice(1).map(x => x.code), [
    'EXTERNAL_ID_DENIED', 'LOCAL_PATH_DENIED', 'RESOURCE_DENIED',
    'EXISTING_STATE_DENIED', 'MANAGEMENT_DENIED', 'INTERNAL_SOURCE_DENIED'
  ]);
  assert.equal('extraIgnored' in result.entries[0].task, false);
});

test('输入格式兼容且文本列表保留原顺序和同批重复', () => {
  const { prepareBatch } = subject();
  const text = [
    '1. 第一条',
    '标题：第一条完整标题',
    '作者：甲',
    '视频 ID：1234567890123456789',
    '分享链接：https://www.douyin.com/video/1234567890123456789?utm_source=x',
    '',
    '2. 重复条目',
    '作品 ID：1234567890123456789',
    '链接：https://www.iesdouyin.com/share/video/1234567890123456789/'
  ].join('\n');
  const direct = prepareBatch(text);
  const wrapped = prepareBatch({ source: 'codex-favorites', rawBatchText: text });
  const alias = prepareBatch({ codexOutput: text });

  for (const result of [direct, wrapped, alias]) {
    assert.equal(result.entries.length, 2);
    assert.deepEqual(result.entries.map(e => e.task.title), ['第一条', '重复条目']);
    assert.deepEqual(result.entries.map(e => e.keys.includes('work:1234567890123456789')), [true, true]);
    assert.deepEqual(result.entries.map(e => e.summarize), [true, true]);
  }
  assert.equal(prepareBatch({ title: '单条', summarize: false }).entries.length, 1);
  assert.equal(prepareBatch([{ title: '甲' }, { title: '乙' }]).entries.length, 2);
  assert.equal(prepareBatch({ tasks: [{ title: '甲' }] }).entries.length, 1);
  assert.equal(prepareBatch({ title: '缺省不总结' }).entries[0].summarize, false);
  assert.equal(prepareBatch({ title: '受信入口可要求默认总结' }, { autoSummarize: true }).entries[0].summarize, true);
  assert.equal(prepareBatch({ title: '显式关闭优先', summarize: false }, { autoSummarize: true }).entries[0].summarize, false);
});

test('一项日期非法时整批以相同固定码拒绝，合法闰日和省略日期通过', () => {
  const { prepareBatch } = subject();
  for (const invalid of [123, '2023-02-29', '2024-13-01']) {
    const result = prepareBatch({ tasks: [
      { title: '本来合法', createdDate: '2024-02-29' },
      { title: '日期非法', createdDate: invalid }
    ] });
    assert.equal(result.code, 'INVALID_TASK_DATE');
    assert.deepEqual(result.entries, [
      { code: 'INVALID_TASK_DATE' }, { code: 'INVALID_TASK_DATE' }
    ]);
  }
  for (const createdAt of [1_800_000_000_000_000, 1e18, NaN, '1700000000000']) {
    const result = prepareBatch([{ title: '一' }, { title: '二', createdAt }]);
    assert.equal(result.code, 'INVALID_TASK_DATE');
    assert.equal(result.entries.length, 2);
  }
  assert.equal(prepareBatch([{ title: '闰日', createdDate: '2024-02-29' }, { title: '省略' }]).code, undefined);
});

test('作品编号、规范链接和稳定内容指纹可跨入口相交，冲突身份拒绝', () => {
  const { prepareBatch, identityKeys } = subject();
  const fromHttp = prepareBatch({ videoUrl: 'https://www.douyin.com/video/1234567890123456789?utm_source=a' }).entries[0];
  const fromInbox = prepareBatch({ videoId: '1234567890123456789' }).entries[0];
  assert.ok(fromHttp.keys.includes('work:1234567890123456789'));
  assert.ok(fromInbox.keys.includes('work:1234567890123456789'));
  assert.ok(fromHttp.keys.some(key => fromInbox.keys.includes(key)));

  assert.deepEqual(
    identityKeys({ title: '  同一个 内容 ', rawText: '第一行\r\n第二行' }),
    identityKeys({ title: '同一个 内容', rawText: '第一行\n第二行' })
  );
  assert.deepEqual(identityKeys({
    id: '旧任务编号应忽略', videoId: '1234567890123456789',
    note: { text: '隐私' }, completed: true
  }), ['work:1234567890123456789']);
  assert.notDeepEqual(
    identityKeys({ title: '同题', rawText: '正文', points: ['第一点'] }),
    identityKeys({ title: '同题', rawText: '正文', points: ['第二点'] })
  );
  assert.equal(
    identityKeys({ videoUrl: 'https://example.invalid/video/1234567890123456789' })
      .includes('work:1234567890123456789'),
    false
  );

  const conflict = prepareBatch({
    videoId: '1234567890123456789',
    videoUrl: 'https://www.douyin.com/video/9999999999999999999'
  });
  assert.deepEqual(conflict.entries, [{ code: 'IDENTITY_CONFLICT' }]);
});

test('未解析的视频输入、本机协议、保留来源和非法顶层结构按固定码拒绝', () => {
  const { prepareBatch } = subject();
  assert.deepEqual(prepareBatch({ videoInput: 'C:\\secret.mp4' }).entries, [{ code: 'LOCAL_PATH_DENIED' }]);
  assert.deepEqual(prepareBatch({ videoInput: '一段无法辨认的分享口令' }).entries, [{ code: 'INVALID_CONTENT' }]);
  assert.deepEqual(prepareBatch({ videoUrl: 'file:///C:/secret.mp4' }).entries, [{ code: 'LOCAL_PATH_DENIED' }]);
  assert.deepEqual(prepareBatch({ source: 'inbox', tasks: [{ title: '伪造' }] }).entries, [{ code: 'INTERNAL_SOURCE_DENIED' }]);
  for (const input of [null, undefined, 1, true, {}, [], { tasks: 'wrong' }]) {
    const result = prepareBatch(input);
    assert.equal(result.code, 'INVALID_BATCH');
    assert.deepEqual(result.entries, [{ code: 'INVALID_BATCH' }]);
  }
});

test('来源标签必须是普通客户端标签，Markdown 加粗与跨行链接仍按原顺序解析', () => {
  const { prepareBatch } = subject();
  for (const source of [{}, 'inbox', '包含 空格', 'x'.repeat(65)]) {
    const result = prepareBatch({ source, tasks: [{ title: '不能放行' }] });
    assert.deepEqual(result.entries, [{
      code: source === 'inbox' ? 'INTERNAL_SOURCE_DENIED' : 'INVALID_SOURCE'
    }]);
  }
  const markdown = [
    '**1. 加粗条目**',
    '**视频 ID：1234567890123456789**',
    '[在抖音打开作品]',
    '(https://www.douyin.com/video/1234567890123456789)',
    '**2. 第二条**',
    '**作品 ID：9999999999999999999**'
  ].join('\n');
  const result = prepareBatch(markdown);
  assert.deepEqual(result.entries.map(e => e.task.title), ['加粗条目', '第二条']);
  assert.deepEqual(result.entries.map(e => e.task.videoId), ['1234567890123456789', '9999999999999999999']);
});

test('普通正文保留全部链接和正文，包装层危险字段及双重视频输入不能绕过', () => {
  const { prepareBatch } = subject();
  const text = '参考甲 https://example.invalid/a\n补充说明\n参考乙 https://example.invalid/b\n再次引用 https://example.invalid/a';
  const result = prepareBatch(text);
  assert.deepEqual(result.entries.map(e => e.task.videoUrl), [
    'https://example.invalid/a', 'https://example.invalid/b', 'https://example.invalid/a'
  ]);
  assert.deepEqual(result.entries.map(e => e.task.rawText), [
    '参考甲 https://example.invalid/a',
    '补充说明\n参考乙 https://example.invalid/b',
    '再次引用 https://example.invalid/a'
  ]);

  const wrapperCases = [
    [{ id: 'old', tasks: [{ title: '内容' }] }, 'EXTERNAL_ID_DENIED'],
    [{ filePath: 'C:\\secret.txt', tasks: [{ title: '内容' }] }, 'LOCAL_PATH_DENIED'],
    [{ internalSource: 'inbox', tasks: [{ title: '内容' }] }, 'INTERNAL_SOURCE_DENIED']
  ];
  for (const [input, code] of wrapperCases) {
    assert.deepEqual(prepareBatch(input).entries, [{ code }]);
  }
  const dateFirst = prepareBatch({ id: 'old', tasks: [{ title: '内容', createdDate: 123 }] });
  assert.equal(dateFirst.code, 'INVALID_TASK_DATE');

  assert.deepEqual(prepareBatch({
    videoUrl: 'https://www.douyin.com/video/1234567890123456789',
    videoInput: 'C:\\secret.mp4'
  }).entries, [{ code: 'LOCAL_PATH_DENIED' }]);
  assert.deepEqual(prepareBatch({
    videoUrl: 'https://www.douyin.com/video/1234567890123456789',
    videoInput: 'https://www.douyin.com/video/9999999999999999999'
  }).entries, [{ code: 'IDENTITY_CONFLICT' }]);
});

test('不可验证的双重身份和一条链接内的冲突作品号拒绝，不生成错误别名', () => {
  const { prepareBatch, identityKeys } = subject();
  for (const videoUrl of [
    'https://example.invalid/watch/1234567890123456789',
    'https://v.douyin.com/short-code/'
  ]) {
    assert.deepEqual(prepareBatch({
      title: '不可信双键', videoId: '1234567890123456789', videoUrl
    }).entries, [{ code: 'IDENTITY_CONFLICT' }]);
    assert.deepEqual(identityKeys({ videoId: '1234567890123456789', videoUrl }), [
      `url:${videoUrl.replace(/\/$/, '')}`
    ]);
  }
  assert.deepEqual(prepareBatch({
    videoUrl: 'https://www.douyin.com/video/1234567890123456789?modal_id=9999999999999999999'
  }).entries, [{ code: 'IDENTITY_CONFLICT' }]);
  assert.deepEqual(prepareBatch({ title: '不能退成文本', videoId: 1234567890123456789 }).entries, [
    { code: 'INVALID_CONTENT' }
  ]);
  assert.deepEqual(prepareBatch('1234567890123456789').entries[0].keys, [
    'work:1234567890123456789'
  ]);
  assert.deepEqual(identityKeys({
    videoUrl: 'https://www.douyin.com/video/1234567890123456789?modal_id=9999999999999999999'
  }), [
    'url:https://www.douyin.com/video/1234567890123456789?modal_id=9999999999999999999'
  ]);
});

test('结构化混合条目不静默消失，作品编号必须整值合法', () => {
  const { prepareBatch } = subject();
  const mixed = prepareBatch([
    '1. 合法作品',
    '视频 ID：1234567890123456789',
    '2. 本机路径',
    '链接：file:///C:/secret.mp4',
    '3. 普通标题'
  ].join('\n'));
  assert.equal(mixed.entries.length, 3);
  assert.equal(mixed.entries[0].task.videoId, '1234567890123456789');
  assert.deepEqual(mixed.entries[1], { code: 'LOCAL_PATH_DENIED' });
  assert.equal(mixed.entries[2].task.title, '普通标题');

  for (const videoId of ['1234567890123456789012345', 'abc1234567890123456789', '1234567890123456789xyz']) {
    const result = prepareBatch(`1. 非法编号\n视频 ID：${videoId}`);
    assert.deepEqual(result.entries, [{ code: 'INVALID_CONTENT' }]);
  }
});
