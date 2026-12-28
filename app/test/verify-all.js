require('../scripts/test-sandbox').assertTestSandbox();
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const {
  resolveRuntimeEnvConfig,
  cleanupOwnedIsolatedTempDirs
} = require('../src/main/env-config');
const { PocketStore, toLocalDateStr } = require('../src/main/store');
const { LocalAgentServer } = require('../src/main/server');
const { PocketAiEngine, parseStructuredSummary } = require('../src/main/ai-engine');
const { setTranscriberEnvConfig } = require('../src/main/video-transcriber');
const { createTrayPngBuffer } = require('../src/main/tray-icon');

(async () => {
  // 1. 校验渲染端 HTML 与内联脚本语法
  const rendererPath = path.join(__dirname, '..', 'src', 'renderer', 'index.html');
  const html = fs.readFileSync(rendererPath, 'utf8');
  const scriptBlocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  assert.strictEqual(scriptBlocks.length, 1, '渲染页应包含 1 个主控脚本块');
  new vm.Script(scriptBlocks[0], { filename: 'renderer-index.js' });

  // 直接运行渲染页里不依赖窗口的分组函数，覆盖导入历史和不同用户的实际分类。
  const begin = scriptBlocks[0].indexOf('function createArchiveIndex(');
  const end = scriptBlocks[0].indexOf('const archiveNav =', begin);
  assert(begin >= 0 && end > begin, '缺少已完成归档模型');
  const createIndex = vm.runInNewContext(scriptBlocks[0].slice(begin, end) + '\ncreateArchiveIndex');
  const day = (y, m, d) => new Date(y, m - 1, d, 12).getTime();
  const records = Array.from({ length: 13 }, (_, i) => Object.freeze({
    id: `a${i}`, done: true, title: (i % 2 ? '烘焙' : '汤面') + '手记' + i,
    category: i % 2 ? '私房 菜' : '私房菜', completedAt: day(2023, 12, i + 1),
    note: { text: i === 4 ? '桂花香' : '' }
  }));
  const more = [
    { id: 'n', done: false, title: '未完成', category: '只在待处理' },
    { id: 'b', done: true, title: '攀岩', category: '岩壁挑战', completedAt: day(2024, 1, 1) },
    { id: 'c', done: true, title: '旧任务', category: '', completedAt: 0, createdAt: day(2020, 6, 1) },
    { id: 'd', done: true, title: '夜景', category: '影像', completedAt: '无效日期' },
    { id: 'e', done: true, title: '导入', category: '__proto__', completedAt: day(2023, 12, 31) }
  ];
  const index = createIndex(Object.freeze(records.concat(more)));
  const shelf = index.view({});
  assert.deepEqual(Array.from(shelf.years), ['2024', '2023']);
  assert.equal(shelf.folders.length, 5);
  assert.equal(shelf.folders.reduce((n, g) => n + g.rows.length, 0), 17);
  assert.equal(index.view({year:'2024'}).folders[0].label, '岩壁挑战');
  const months = index.view({mode:'month'}).folders;
  assert.deepEqual(Array.from(months, g => g.key), ['2024-01', '2023-12', 'unknown']);
  assert.equal(months[2].rows.length, 2);
  assert.equal(index.view({mode:'month',outer:'2023-12'}).rows.length,14);
  const outer = shelf.folders.find(g => g.rows.length === 13).key;
  assert.equal(index.view({outer}).folders[0].key, '2023-12');
  const small = createIndex(records.slice(0,12)).view({outer});
  assert.equal(small.folders, null);
  assert.equal(small.rows.length,12);
  const sub = index.view({outer,by:'content'}).folders;
  assert(sub.length > 1, '不同内容不能全部归到同一个默认小袋');
  assert.equal(new Set(sub.flatMap(g=>g.rows.map(r=>r.task.id))).size,13);
  assert.equal(sub.reduce((n,g)=>n+g.rows.length,0),13);
  for (const group of sub) {
    assert.equal(index.view({outer,by:'content',inner:group.key}).rows.length, group.rows.length);
  }
  assert.equal(index.view({outer,inner:'2023-12',query:'桂花香'}).rows[0].task.id,'a4');
  assert.equal(index.view({year:'2024',query:'桂花香'}).rows.length,0);
  assert.equal(index.view({outer,query:'攀岩'}).rows.length,0);
  assert.equal(index.view({query:'未完成'}).rows.length,0);
  assert.equal(createIndex([]).view({}).folders.length,0);
  const many = createIndex(Array.from({length:1200},(_,i)=>({
    id: 'big'+i,done:true,category:'自定义'+(i%20),completedAt:day(2025,1,i%27+1),title:'样本'+i
  })));
  assert.equal(many.view({}).folders.length,20);
  assert.equal(many.view({mode:'month',outer:'2025-01'}).rows.length,1200);
  console.log('[PASS] 归档模型：动态分类、12/13、跨年、缺失时间、搜索、内容分袋、1200 条不漏不重');
  for (const forbidden of ['#f2f2f7', '#007aff', '#2563eb']) {
    assert(!html.toLowerCase().includes(forbidden), `检测到禁用冷灰或蓝色值: ${forbidden}`);
  }
  console.log('[PASS] 1/5 渲染端 27 号界面 HTML 与 JS 语法编译通过');

  // 2. 校验系统托盘图标纯内存 PNG 生成器
  const pngNormal = createTrayPngBuffer(false);
  const pngOverdue = createTrayPngBuffer(true);
  assert(pngNormal.slice(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'PNG 文件头签名必须合法');
  assert(!pngNormal.equals(pngOverdue), '带遗留提醒点的托盘图标应与普通态区分');
  console.log('[PASS] 2/5 系统托盘高清 PNG 内存生成器校验通过');

  // 3. 校验 PocketStore：跨天遗留自动置顶、Base64 图片落盘与大批量无上限写入（运行于受控测试隔离环境）
  const testEnv = resolveRuntimeEnvConfig({ envMode: 'test', isPackaged: false });
  assert.strictEqual(testEnv.envMode, 'test', 'verify-all 必须严格运行在 test 隔离模式');
  assert(
    path.basename(testEnv.dataDir).startsWith('pocket-test-data-') &&
      !path.resolve(testEnv.dataDir).toLowerCase().includes(`${path.sep}runtime${path.sep}`),
    `verify-all 必须使用独立确认归属的 pocket-test-data-* 临时目录，严禁触碰 runtime/ 开发或演练目录: ${testEnv.dataDir}`
  );
  assert(testEnv.ownsDataDirTemp && testEnv.ownsUserDataTemp, '核心测试必须独占本次新建的目录');
  setTranscriberEnvConfig(testEnv);
  const tempDataDir = testEnv.dataDir;
  const store = new PocketStore(tempDataDir, { envConfig: testEnv });
  // 清空当前独立测试临时目录内的初始欢迎种子以便精确断言计数
  store.tasks = [];
  store.persistTasks();

  const today = toLocalDateStr(Date.now());
  const yesterday = toLocalDateStr(Date.now() - 86400000);
  const threeDaysAgo = toLocalDateStr(Date.now() - 3 * 86400000);

  // 模拟一次性批量推入 35 条今日任务 + 1 条昨日遗留 + 1 条积压3天任务
  const batch = [];
  for (let i = 1; i <= 35; i++) {
    batch.push({
      title: `今日批量推送视频 #${i}`,
      category: 'AI 实践',
      videoUrl: `https://www.douyin.com/video/today_${i}`,
      summary: `第 ${i} 条摘要`,
      points: ['要点A', '要点B'],
      createdDate: today
    });
  }
  batch.push({
    id: 'legacy-1d',
    title: '昨日未看完的复盘视频',
    videoUrl: 'https://www.douyin.com/video/yesterday_1',
    summary: '昨日摘要',
    createdAt: Date.now() - 86400000,
    createdDate: yesterday
  });
  batch.push({
    id: 'legacy-3d',
    title: '三天前积压的架构文档',
    kind: 'text',
    summary: '积压摘要',
    createdAt: Date.now() - 3 * 86400000,
    createdDate: threeDaysAgo
  });

  // 附带一张 1x1 PNG Base64 图片测试自动落盘到 data/images/
  const tinyPngBase64 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  batch.push({
    id: 'img-test',
    kind: 'image',
    title: '截图落盘验证',
    imageUrl: tinyPngBase64,
    summary: '截图说明',
    createdDate: today
  });

  store.ingestTasks(batch, 'api');
  const snap = store.getSnapshot({ status: 'pending' });
  assert.strictEqual(snap.remaining, 38, '应完整接收全部 38 条批量任务无截断');
  assert.strictEqual(snap.overdueCount, 2, '应准确统计出 2 条跨天遗留未完成任务');
  assert.strictEqual(snap.tasks[0].id, 'legacy-3d', '积压 3 天的遗留任务应排在最顶部第 1 位');
  assert.strictEqual(snap.tasks[0].overdueLabel, '积压 3 天', '应自动生成“积压 3 天”标签');
  assert.strictEqual(snap.tasks[1].id, 'legacy-1d', '昨日遗留任务应紧随置顶排在第 2 位');
  assert.strictEqual(snap.tasks[1].overdueLabel, '昨日遗留', '应自动生成“昨日遗留”标签');

  const imgTask = snap.tasks.find((t) => t.id === 'img-test');
  assert(imgTask.imageUrl.startsWith('file:///'), 'Base64 图片应自动落盘保存为本地 images/ 文件');
  console.log('[PASS] 3/5 PocketStore 无上限批量写入、图片落盘与跨天遗留自动置顶校验通过');

  // 4. 校验 @earendil-works/pi-ai 真实加载与 OAuth 提供商目录（含 openai-codex，隔离态零真实凭据读取）
  const aiEngine = new PocketAiEngine({ store, envConfig: testEnv });
  const aiStatus = await aiEngine.getStatusSnapshot();
  assert.strictEqual(aiStatus.isolatedMode, true, '测试环境下 PocketAiEngine 必须处于隔离保护模式');
  const codexProv = aiStatus.providers.find((p) => p.id === 'openai-codex');
  assert(codexProv && codexProv.available, '必须成功注册并识别 @earendil-works/pi-ai 的 openai-codex OAuth 提供商');
  assert(codexProv.models.length > 0, 'openai-codex 提供商下必须加载出内置 Codex 模型列表');

  const parsedSample = parseStructuredSummary('```json\n{"title":"提炼标题","category":"效率方法","summary":"核心一句话","points":["第一点","第二点"]}\n```');
  assert.strictEqual(parsedSample.points.length, 2, '结构化 JSON 解析器应准确提取分点');
  console.log(`[PASS] 4/5 @earendil-works/pi-ai v1.8.0 离线隔离加载成功（openai-codex 可用模型数: ${codexProv.models.length}）`);

  // 5. 校验 LocalAgentServer 受限投递、授权读取、管理拒绝及可信内部入口闭环
  let queuedIds = [];
  const server = new LocalAgentServer({
    store,
    envConfig: testEnv,
    enqueueSummarize: (ids) => { queuedIds.push(...ids); },
    getAiStatus: () => ({ connected: false, isolated: true })
  });
  server.port = testEnv.port || 17990;
  server.activateApiSecurity(false);
  const credentials = {
    ingest: server.issueTestCredentialsForProcess('ingest'),
    read: server.issueTestCredentialsForProcess('read')
  };

  // 构造零套接字依赖的内存 HTTP 请求调用器（兼容无网络 AppContainer 沙盒与真实环境）
  const { EventEmitter } = require('events');
  async function invokeApi(method, urlPath, bodyObj, action) {
    const req = new EventEmitter();
    req.method = method;
    req.url = urlPath;
    req.headers = { host: `127.0.0.1:${server.port}` };
    if (action) {
      const credential = credentials[action];
      req.headers.authorization = `Bearer ${credential.token}`;
      req.headers['x-pocket-client'] = credential.clientId;
    }
    req.destroy = () => {};

    let statusCode = 200;
    let respText = '';
    const res = {
      writeHead(code) { statusCode = code; },
      end(chunk) { respText = chunk ? String(chunk) : ''; }
    };

    const p = server.handleRequest(req, res);
    process.nextTick(() => {
      if (bodyObj !== undefined) {
        req.emit('data', Buffer.from(JSON.stringify(bodyObj), 'utf8'));
      }
      req.emit('end');
    });
    await p;
    return { status: statusCode, json: respText ? JSON.parse(respText) : {} };
  }

  try {
    // 5a. POST 抖音分享口令（测试口令解析 + 自动入队内部总结）
    const postRes = await invokeApi('POST', '/api/tasks', {
      videoInput: '4.89 复制打开抖音，看看【效率局】的作品：如何用三句话讲清复杂方案 https://v.douyin.com/iYTest99/',
      summarize: true
    }, 'ingest');
    const postJson = postRes.json;
    assert.strictEqual(postJson.ok, true, 'POST /api/tasks 应返回成功');
    assert.deepStrictEqual(Object.keys(postJson.items[0]).sort(), ['index', 'status', 'summary'],
      '受限投递回执只能返回下标、状态和总结队列状态，不得回显任务内容');
    assert.strictEqual(postJson.queuedSummarizeCount, 1, '未带现成摘要的视频应进入内部总结队列');
    const afterPost = await invokeApi('GET', '/api/tasks', undefined, 'read');
    const newTask = afterPost.json.tasks.find(task => task.videoUrl === 'https://v.douyin.com/iYTest99');
    assert(newTask?.title.includes('如何用三句话讲清复杂方案'), '授权读取应能核对分享口令提取的标题');
    assert(queuedIds.includes(newTask.id), '受限投递提交后应由可信入口排入内部 AI 总结队列');

    const newId = newTask.id;

    // 5b. 外部 PATCH 被拒绝，可信内部入口保存后再由 read 凭据反读复盘
    const deniedPatch = await invokeApi('PATCH', `/api/tasks/${encodeURIComponent(newId)}`, {
      note: '外部调用不得直接改笔记'
    }, 'read');
    assert.strictEqual(deniedPatch.status, 403, '本机外部接口默认不开放管理操作');
    store.saveNote(newId, '本周周会直接套用这个三句话结构汇报！');

    const getNotesRes = await invokeApi('GET', '/api/tasks?hasNote=true', undefined, 'read');
    const getNotesJson = getNotesRes.json;
    assert.strictEqual(getNotesJson.tasks.length, 1, 'GET ?hasNote=true 应准确筛选出写有记录的任务');
    assert(getNotesJson.tasks[0].note.text.includes('三句话结构'), '外部 Agent 应能完整读取用户的思考笔记');

    // 5c. 测试 data/inbox 丢入 .md 文档自动导入
    fs.writeFileSync(path.join(store.inboxDir, '架构设计草稿.md'), '# 核心目标\n实现右侧贴边零打扰悬浮窗\n支持 Codex 内部流式总结', 'utf8');
    await server.scanInbox();
    assert(!store.tasks.some(t => t.title === '架构设计草稿'), '首次观察不消费可能还没写完的文件');
    await server.scanInbox();
    const afterInbox = store.getSnapshot();
    assert(afterInbox.tasks.some((t) => t.title === '架构设计草稿'), 'inbox 目录中的 .md 文档应被自动导入');

    // 5d. 完成归档与清理测试
    store.setDone(newId, true);
    const clearDenied = await invokeApi('POST', '/api/tasks/clear-completed', undefined, 'ingest');
    assert.strictEqual(clearDenied.status, 403, '投递凭据不得清理已完成任务');
    assert.strictEqual(store.clearCompleted(), 1, '可信主进程入口仍应清理已完成任务');

    // 5e. 用虚构的 5 条编号样本验证分类、防重与入队。
    const sampleOutput = fs.readFileSync(path.resolve(__dirname, '../../测试工具/测试样本-Codex输出.txt'), 'utf8');

    const beforeTotal = store.getSnapshot().total;
    const codexRes = await invokeApi('POST', '/api/tasks', { rawBatchText: sampleOutput }, 'ingest');
    assert.strictEqual(codexRes.json.ingestedCount, 5, '应从 Codex 文本中精准拆解出 5 条独立视频任务');
    assert.strictEqual(codexRes.json.queuedSummarizeCount, 5, '全部 5 条均应自动进入内部口播提取与 Codex 总结队列');

    assert(codexRes.json.items.every(item => !('title' in item) && !('videoId' in item) && !('videoUrl' in item)),
      '投递回执不得泄露任务内容和作品标识');
    const parsedTasks = (await invokeApi('GET', '/api/tasks', undefined, 'read')).json.tasks;
    const firstParsed = parsedTasks.find(task => task.videoId === '7000000000000000101');
    assert.strictEqual(firstParsed.videoUrl, 'https://www.iesdouyin.com/share/video/7000000000000000101', 'Markdown 链接括号应精准剥离并规范化 URL');
    assert.strictEqual(firstParsed.category, 'AI 实践', '应根据 #agent #智能体 自动推断为 AI 实践');
    assert.strictEqual(parsedTasks.find(task => task.videoId === '7000000000000000103').category, '求职面试', '第 3 条应自动推断为 求职面试');
    assert.strictEqual(parsedTasks.find(task => task.videoId === '7000000000000000105').category, '财税合规', '第 5 条应自动推断为 财税合规');

    // 重复推送同一批数据，校验按 videoId 智能防重不新增重复卡片
    await invokeApi('POST', '/api/tasks', { rawBatchText: sampleOutput }, 'ingest');
    assert.strictEqual(store.getSnapshot().total, beforeTotal + 5, '相同视频 ID 再次推入应自动防重更新而非重复创建');

    // 5f. 模拟的 Markdown 格式（**加粗编号** + "- 标题：" + 反引号 ID + 跨行链接）
    const { parseCodexFavoritesOutput } = require('../src/main/store');
    const mdOutput = `**1. 智能体如何整理资料？**

- 标题：智能体如何整理资料？ #agent #智能体
- 作者：示例"讲师
- 视频发布时间：2024-01-01 12:00:00
- 视频 ID：\`7000000000000000101\`
- 分享链接：[在抖音打开作品]
(https://www.iesdouyin.com/share/video/7000000000000000101/)

**2. 示例语料库**

- 标题：示例语料库 #ai语料库 #AI学习
- 作者：演示小组乙
- 视频发布时间：2024-01-02 12:00:00
- 视频 ID：\`7000000000000000102\`
- 分享链接：[在抖音打开作品]
(https://www.iesdouyin.com/share/video/7000000000000000102/)

**3. 算法面试练习题？如何复盘？**

- 标题：算法面试练习题？如何复盘？ #笔试 #秋招 #算法题
- 作者：演示小组丙
- 视频 ID：\`7000000000000000103\`
- 分享链接：[在抖音打开作品](https://www.iesdouyin.com/share/video/7000000000000000103/)`;
    const mdParsed = parseCodexFavoritesOutput(mdOutput);
    assert.strictEqual(mdParsed.length, 3, 'Markdown 加粗格式应拆解出 3 条');
    assert.strictEqual(mdParsed[0].title, '智能体如何整理资料？', '加粗编号标题应去除 ** 符号');
    assert.strictEqual(mdParsed[0].author, '@示例"讲师', '应提取作者');
    assert.strictEqual(mdParsed[1].videoId, '7000000000000000102', '反引号包裹的 ID 应正确提取');
    assert.strictEqual(mdParsed[1].videoUrl, 'https://www.iesdouyin.com/share/video/7000000000000000102/', '跨行 Markdown 链接应正确合并提取');
    assert.strictEqual(mdParsed[2].category, '求职面试', '应按话题推断分类');

    // 5g. 不限格式：任意文字、纯裸短链、电脑地址栏 modal_id 链接、分享口令混排提取
    const loose = parseCodexFavoritesOutput(`今天刷到几个不错的
这个讲 agent 的 https://www.iesdouyin.com/share/video/7000000000000000101/ 值得看
3.25 复制打开抖音，看看【演示小组乙的作品】示例语料库 https://v.douyin.com/abcXYZ12/
https://www.douyin.com/user/self?modal_id=7000000000000000103
还有个B站的：https://www.bilibili.com/video/BV1xx411c7mD
重复的 https://www.iesdouyin.com/share/video/7000000000000000101/?region=CN`);
    assert.strictEqual(loose.length, 4, '应提取 4 个不重复视频链接');
    assert.strictEqual(loose[0].videoId, '7000000000000000101', '应提取视频 ID');
    assert(loose[0].title.includes('agent'), '标题应取链接所在行文字');
    assert(loose[1].title.includes('示例语料库'), '分享口令应清洗出标题');
    assert.strictEqual(loose[2].videoId, '7000000000000000103', '电脑浏览器 modal_id 链接也应准确提取 19 位视频 ID');

    // 5h. 校验视频转写器模块加载，以及无语音逐字稿时严禁凭标题瞎猜内容
    const { extractRealVideoTranscript } = require('../src/main/video-transcriber');
    assert.strictEqual(typeof extractRealVideoTranscript, 'function', 'video-transcriber 应导出 extractRealVideoTranscript');
    const guardRes = store.ingestTasks([{
      kind: 'video',
      title: '测试绝不凭标题猜测',
      videoUrl: 'https://v.douyin.com/nonexistent_test/',
      summarize: false
    }], 'manual');
    const guardTask = await aiEngine.summarizeOneTask(guardRes.items[0].id, { deep: false });
    assert.strictEqual(guardTask.aiStatus, 'error', '未获取到视频真实语音文稿时应标记为提示态而非伪造总结');
    assert.strictEqual(guardTask.points.length, 0, '无视频真实语音文稿时严禁凭标题编造要点');

    console.log('[PASS] 5/5 本机受限 HTTP 接口、脱敏回执、无格式链接解析及防标题臆造护栏全链路测试通过！');
  } finally {
    await server.stop();
    cleanupOwnedIsolatedTempDirs(testEnv);
  }
})().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
