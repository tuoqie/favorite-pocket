const fs = require('fs');
const path = require('path');
const { extractWorkId } = require('./douyin-url');
const crypto = require('crypto');
const { pathToFileURL, fileURLToPath } = require('url');
const { assertStoreEnvironment, sanitizeSafeFileSegment, assertWritablePathInDir, isPathInsideDir } = require('./env-config');
const { detectImageFormatByMagicBytes } = require('./douyin-sync');
const { DATA_FILES, isValidTaskDate, inspect, applyInspection, decode, replace } = require('./data-files');
const { seal, unseal, prepareCredentials } = require('./safe-storage');

/**
 * 获取本地时区自然日字符串 YYYY-MM-DD（确保凌晨 00:00 跨天判断精准贴合本地时间）
 */
function toLocalDateStr(input = Date.now()) {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return toLocalDateStr(Date.now());
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function toTimeHM(input = Date.now()) {
  const d = input instanceof Date ? input : new Date(input);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * 计算两个 YYYY-MM-DD 本地自然日之间相差的天数
 */
function diffCalendarDays(createdDateStr, todayDateStr) {
  if (!createdDateStr || !todayDateStr) return 0;
  const [y1, m1, d1] = createdDateStr.split('-').map(Number);
  const [y2, m2, d2] = todayDateStr.split('-').map(Number);
  if (!y1 || !y2) return 0;
  const utc1 = Date.UTC(y1, m1 - 1, d1);
  const utc2 = Date.UTC(y2, m2 - 1, d2);
  return Math.max(0, Math.round((utc2 - utc1) / 86400000));
}

/**
 * 解析抖音/B站等视频分享口令或 Markdown 链接，自动提取干净 URL、视频 ID 与标题
 */
function parseSharedVideoText(raw) {
  const str = String(raw || '').trim();
  // 优先匹配 Markdown [文本](https://...) 语法，避免把右括号吸入 URL
  const mdMatch = str.match(/\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/i);
  const urlMatch = mdMatch || str.match(/(https?:\/\/[^\s"'<>)\]]+)/i);
  const url = urlMatch ? urlMatch[1].replace(/[，。！？、；）】)]+$/, '') : '';
  const idFromUrl = extractWorkId(url);

  let extractedTitle = '';
  if (urlMatch) {
    const cleaned = str
      .replace(mdMatch ? mdMatch[0] : urlMatch[1], '')
      .replace(/^\d+(?:\.\d+)?\s*复制打开抖音[，,。:\s]*/g, '')
      .replace(/看看【[^】]*】的作品[：:\s]*/g, '')
      .replace(/【[^】]*】/g, '')
      .replace(/[#@][^\s#]+/g, '')
      .trim();
    if (cleaned.length >= 2) {
      extractedTitle = cleaned.slice(0, 60);
    }
  }
  return { url, videoId: idFromUrl, extractedTitle };
}

/**
 * 根据标题中的 #话题标签 智能推断分类
 */
function inferCategoryFromHashtags(rawTitle = '') {
  const s = String(rawTitle).toLowerCase();
  if (/面试|笔试|秋招|春招|offer|背调|求职|简历|算法题/.test(s)) return '求职面试';
  if (/agent|智能体|ai|大模型|提示词|语料|copilot|gpt|llm/.test(s)) return 'AI 实践';
  if (/社保|个税|薪资|合规|财税|用工|风控|法务/.test(s)) return '财税合规';
  if (/沟通|汇报|周报|管理|协作|职场/.test(s)) return '职场沟通';
  if (/设计|排版|审美|ui|视觉/.test(s)) return '设计审美';
  return '视频收藏';
}

/**
 * 不限格式的宽松提取：从任意文本中找出所有视频链接，每个链接生成一条任务
 * 标题取链接所在行去掉链接后的文字，若太短则取上一行非链接文字
 */
function extractVideoLinksLoose(rawText) {
  const text = String(rawText || '').replace(/\r\n/g, '\n')
    .replace(/(\[[^\]]+\])\s*\n\s*(\(https?:\/\/[^)\s]+\))/gi, '$1$2');
  const lines = text.split('\n');
  const urlRe = /https?:\/\/[^\s"'<>()\[\]（）【】，。！？、；`]+/gi;
  const seen = new Set();
  const results = [];
  let lastPlainLine = '';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const urls = line.match(urlRe) || [];
    if (urls.length === 0) {
      const plain = line.replace(/^[>*+\-#\d.、)\s]+/, '').replace(/\*\*/g, '').trim();
      if (plain.length >= 2) lastPlainLine = plain;
      continue;
    }
    for (let u of urls) {
      u = u.replace(/[.,;:!?]+$/, '');
      const vid = extractWorkId(u);
      const key = vid || u.replace(/[?#].*$/, '');
      if (seen.has(key)) continue;
      seen.add(key);

      let title = line
        .replace(urlRe, '')
        .replace(/\[[^\]]*\]\(\s*\)/g, '')
        .replace(/^\d+(?:\.\d+)?\s*复制打开抖音[，,。:\s]*/g, '')
        .replace(/看看【[^】]*】的作品[：:\s]*/g, '')
        .replace(/(?:分享链接|链接|在抖音打开作品)\s*[：:]?/g, '')
        .replace(/[\[\]()`*>#\-]+/g, ' ')
        .replace(/#[^\s#]+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (title.length < 2) title = lastPlainLine.replace(/^(?:标题|视频\s*ID|作者)\s*[：:]/, '').trim();
      if (title.length < 2) title = vid ? `视频 ${vid}` : '待总结的视频';

      results.push({
        kind: 'video',
        videoId: vid,
        videoUrl: u,
        title: title.slice(0, 60),
        rawText: '',
        summarize: true
      });
    }
  }
  return results;
}

/**
 * 专门解析上游 Codex / CLI 输出的多条编号抖音视频结果文本（全面兼容 Markdown 加粗 **1. xxx**、无序列表 - 标题：、反引号 `ID` 与跨行链接）
 * 没有固定格式时自动退回「只要有链接就提取」的宽松模式
 */
function parseCodexFavoritesOutput(rawText) {
  const loose = extractVideoLinksLoose(rawText);
  const hasKeys = /(?:视频\s*ID|作品\s*ID|分享链接|标题)\s*[：:]/i.test(String(rawText || ''));
  if (!hasKeys) return loose;

  const structured = parseStructuredVideoList(rawText).filter((x) => x.videoUrl || x.videoId);
  const keyOf = (x) => x.videoId || String(x.videoUrl || '').replace(/[?#].*$/, '');
  const covered = new Set(structured.map(keyOf));
  // 结构化结果信息更全，再补上结构化没覆盖到的零散链接
  return [...structured, ...loose.filter((x) => !covered.has(keyOf(x)))];
}

function parseStructuredVideoList(rawText) {
  let text = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!text) return [];

  // 将跨行的 Markdown 链接 "[在抖音打开作品]\n(https://...)" 合并为单行
  text = text.replace(/(\[[^\]]+\])\s*\n\s*(\(https?:\/\/[^)\s]+\))/gi, '$1$2');

  const rawLines = text.split('\n');
  const blocks = [];
  let current = [];

  for (const rawLine of rawLines) {
    // 去除行首缩进、引用符、无序列表横杠/星号以及行首尾成对的 Markdown 加粗符号 **
    let line = rawLine.trim()
      .replace(/^[>*+-]\s+/, '')
      .replace(/^#{1,6}\s+/, '')
      .replace(/^\*\*(.+)\*\*$/, '$1')
      .replace(/^__(.+)__$/, '$1')
      .trim();
    if (!line) continue;

    const isNumberedHeader = /^\d+\s*[.、)）]\s*\S+/.test(line) && !/^(?:标题|作者|视频|作品|分享链接|链接)\s*[：:]/.test(line);
    const isTitleKeyStart = /^标题\s*[：:]/.test(line);
    const curJoined = current.join('\n');
    const currentHasItemData = /(?:视频\s*ID|作品\s*ID|分享链接|https?:\/\/)/i.test(curJoined);

    if ((isNumberedHeader && current.length > 0) || (isTitleKeyStart && currentHasItemData)) {
      blocks.push(current);
      current = [line];
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) blocks.push(current);

  const hasStructuredKeys = /(?:视频\s*ID|作品\s*ID|分享链接|视频发布时间)\s*[：:]/i.test(text);
  if (!hasStructuredKeys && blocks.length <= 1) {
    return [];
  }

  const results = [];
  for (const blk of blocks) {
    let headTitle = '';
    let fullTitle = '';
    let author = '';
    let publishedAt = '';
    let videoId = '';
    let videoUrl = '';

    for (const ln of blk) {
      const numHead = ln.match(/^\d+\s*[.、)）]\s*(.+)$/);
      if (numHead && !headTitle && !/^(?:标题|作者|视频|作品|分享链接|链接)\s*[：:]/.test(numHead[1])) {
        headTitle = numHead[1].replace(/\*\*/g, '').trim();
        continue;
      }
      const kv = ln.match(/^(标题|作者|视频发布时间|发布时间|视频\s*ID|作品\s*ID|分享链接|链接)\s*[：:]\s*(.*)$/i);
      if (kv) {
        const key = kv[1].replace(/\s+/g, '').toLowerCase();
        const val = kv[2].replace(/`/g, '').replace(/^\*\*|\*\*$/g, '').trim();
        if (key === '标题') fullTitle = val;
        else if (key === '作者') author = val ? (val.startsWith('@') ? val : `@${val}`) : '';
        else if (key.includes('时间')) publishedAt = val;
        else if (key.includes('id')) videoId = val.match(/\d{8,24}/)?.[0] || val;
        else if (key.includes('链接') && val) {
          const parsedLink = parseSharedVideoText(val);
          if (parsedLink.url) videoUrl = parsedLink.url;
          if (!videoId && parsedLink.videoId) videoId = parsedLink.videoId;
        }
        continue;
      }
      if (!videoUrl && /https?:\/\//i.test(ln)) {
        const parsedLink = parseSharedVideoText(ln);
        if (parsedLink.url) {
          videoUrl = parsedLink.url;
          if (!videoId && parsedLink.videoId) videoId = parsedLink.videoId;
        }
      }
    }

    if (!headTitle && !fullTitle && !videoId && !videoUrl) continue;

    if (!videoUrl && videoId && /^\d+$/.test(videoId)) {
      videoUrl = `https://www.iesdouyin.com/share/video/${videoId}/`;
    }

    const hashtags = (fullTitle.match(/#[^\s#]+/g) || []).map((t) => t.trim());
    const cleanFromFull = fullTitle.replace(/#[^\s#]+/g, '').trim();
    const displayTitle = headTitle || cleanFromFull || fullTitle || `抖音视频 ${videoId}`;
    const category = inferCategoryFromHashtags(`${fullTitle} ${headTitle}`);

    const metaRawLines = [
      fullTitle ? `视频完整标题与话题：${fullTitle}` : `视频标题：${displayTitle}`,
      author ? `创作者：${author}` : '',
      publishedAt ? `发布时间：${publishedAt}` : '',
      videoId ? `视频 ID：${videoId}` : ''
    ].filter(Boolean).join('\n');

    results.push({
      kind: 'video',
      videoId,
      videoUrl,
      title: displayTitle,
      category,
      author: author || '@抖音创作者',
      duration: publishedAt ? publishedAt.slice(5, 10) : '视频',
      publishedAt,
      hashtags,
      rawText: metaRawLines,
      summarize: true
    });
  }

  return results;
}

class PocketStore {
  constructor(dataDir, opts = {}) {
    assertStoreEnvironment(dataDir, opts.envConfig);
    this.dataDir = dataDir;
    this.envConfig = opts.envConfig || null;
    this.safeStorage = opts.safeStorage;
    this.imagesDir = path.join(dataDir, 'images');
    this.inboxDir = path.join(dataDir, 'inbox');
    this.processedDir = path.join(this.inboxDir, 'processed');

    this.tasksFile = path.join(dataDir, 'tasks.json');
    this.settingsFile = path.join(dataDir, 'settings.json');
    this.authFile = path.join(dataDir, 'auth.json');
    this.endpointFile = path.join(dataDir, 'endpoint.json');

    this.protection = { readOnly: false, code: '', message: '', recovered: [] };
    this.committed = new Map();
    this.settings = this.loadSettings({});
    this.tasks = [];
    this.openData();
  }

  get readOnly() {
    return this.protection.readOnly;
  }

  getProtectionStatus() {
    return { ...this.protection, recovered: [...this.protection.recovered] };
  }

  protect(code, message) {
    if (this.readOnly) return;
    this.protection = { ...this.protection, readOnly: true, code, message };
    if (this.envConfig) this.envConfig.dataReadOnly = true;
    this.onProtectionChange?.(this.getProtectionStatus());
  }

  assertWritable() {
    if (this.readOnly) {
      throw Object.assign(new Error(this.protection.message), { code: 'STORE_READ_ONLY' });
    }
  }

  failSafe(err, file, writing = false) {
    const name = path.basename(file);
    let message;
    if (err.primaryCommitted) message = name + ' 已保存，但备份未能更新。请检查磁盘空间和文件权限。';
    else if (err.code === 'CREDENTIAL_PROTECTION_FAILED') message = '无法读取或保护凭据。已暂停写入，请保留原文件并使用原 Windows 账户重开。';
    else if (err.code === 'STORE_DATA_CHANGED') message = name + ' 已被其他操作更改。请保留文件，退出后重新打开。';
    else if (err.code === 'STORE_TASKS_MISSING') message = '发现旧记录的痕迹，但找不到任务文件。请先核对数据目录和备份。';
    else if (err.code === 'STORE_DATA_INVALID') message = name + ' 无法读取，未找到可用备份。请保留原文件，从其他备份恢复。';
    else if (['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) message = name + ' 被占用或无访问权限。请关闭占用它的程序，检查权限后重新打开。';
    else if (err.code === 'ENOSPC') message = '磁盘空间不足，本次更改未保存。请腾出空间后重新打开。';
    else message = name + (writing ? ' 保存失败。' : ' 无法安全读取。') + '请保留原文件，检查数据目录后重新打开。';
    this.protect(err.code || 'STORE_IO_ERROR', message);
  }

  openData() {
    const files = [];
    for (const name of DATA_FILES) {
      const file = path.join(this.dataDir, name);
      try {
        const item = inspect(file, { requireExistingTasks: this.envConfig?.requireExistingTasks });
        prepareCredentials(name, item, this.safeStorage);
        files.push(item);
        this.committed.set(file, item.raw);
        if (name === 'tasks.json' && item.value) this.tasks = this.resolveOldImages(item.value);
        if (name === 'settings.json' && item.value) this.settings = this.loadSettings(item.value);
      } catch (err) {
        this.failSafe(err, file);
      }
    }
    if (this.readOnly) return;
    let current = this.dataDir;
    try {
      this.ensureDirs();
      for (const item of files) {
        current = item.file;
        applyInspection(item);
        if (item.upgrade?.primary) this.committed.set(current, item.upgrade.primary);
        if (item.restore) this.protection.recovered.push(path.basename(current));
      }
      if (!this.committed.get(this.tasksFile)) {
        this.tasks = this.createWelcomeTasks();
        // 只有存储层确认是全新目录时，才允许用户首次扫码绑定。旧目录缺账本不能重建。
        current = path.join(this.dataDir, 'douyin-sync.json');
        this.writeJsonAtomic(current, { awaitingFirstLogin: true });
      }
      if (!this.committed.get(this.settingsFile)) this.writeJsonAtomic(this.settingsFile, this.settings);
      if (this.protection.recovered.length) {
        this.protection.code = 'STORE_RECOVERED';
        this.protection.message = '已从备份恢复 ' + this.protection.recovered.join('、') + '。请核对最近的记录。';
      }
    } catch (err) {
      this.failSafe(err, current, true);
    }
  }

  // 只修正内存中的本项目旧地址。打开软件本身不会改写任务；隔离测试只允许模拟项目。
  resolveOldImages(rows) {
    if (path.basename(this.dataDir) !== 'data') return rows;
    const project = path.dirname(this.dataDir);
    if (this.envConfig?.isolated && (this.envConfig.workspaceRoot !== project ||
        !/^pocket-(test|drill|dev)-/.test(path.basename(project)) ||
        !isPathInsideDir(project, require('os').tmpdir()))) return rows;
    const oldImages = path.join(project, 'release', '收藏口袋-win32-x64', 'data', 'images');
    const resolve = url => {
      if (typeof url !== 'string' || !url) return url;
      let fd;
      try {
        const local = /^file:\/\/\//i.test(url) ? fileURLToPath(url) : url;
        if (!path.isAbsolute(local) || path.relative(oldImages, path.dirname(local)) !== '') return url;
        try {
          fs.statSync(local);
          return url;
        } catch (err) {
          if (err.code !== 'ENOENT') return url;
        }
        const target = path.join(this.imagesDir, path.basename(local));
        if (!isPathInsideDir(target, this.dataDir) || !isPathInsideDir(target, this.imagesDir)) return url;
        fd = fs.openSync(target, 'r');
        const header = Buffer.alloc(16);
        const count = fs.readSync(fd, header, 0, header.length, 0);
        if (count >= 12 && detectImageFormatByMagicBytes(header)) return pathToFileURL(target).href;
      } catch {
        // 不可读或格式异常的图片保留原始地址，不影响用户查看其余记录。
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
      return url;
    };
    for (const row of rows) {
      if (row.imageUrl) row.imageUrl = resolve(row.imageUrl);
      if (Array.isArray(row.imageUrls)) row.imageUrls = row.imageUrls.map(resolve);
    }
    return rows;
  }

  ensureDirs() {
    for (const dir of [this.dataDir, this.imagesDir, this.inboxDir, this.processedDir]) {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }
    const inboxReadme = path.join(this.inboxDir, 'README.txt');
    if (!fs.existsSync(inboxReadme)) {
      fs.writeFileSync(
        inboxReadme,
        '将 .json / .md / .txt 文件放入此目录，收藏口袋会自动导入并总结，处理后移入 processed/ 目录。\n',
        'utf8'
      );
    }
  }

  readJsonSafe(filePath, fallback) {
    const raw = this.committed.get(filePath);
    const name = path.basename(filePath);
    return raw ? unseal(name, decode(name, raw), this.safeStorage) : fallback;
  }

  isSyncLedgerCurrent(openId) {
    const file = path.join(this.dataDir, 'douyin-sync.json');
    const ledger = inspect(file);
    return !ledger.restore && ledger.value?.openId === openId && ledger.raw.equals(this.committed.get(file));
  }

  writeJsonAtomic(filePath, data) {
    this.assertWritable();
    assertWritablePathInDir(filePath, this.dataDir, this.envConfig, 'store-write-json');
    const managed = this.committed.has(filePath);
    let bytes;
    try {
      const value = managed ? seal(path.basename(filePath), data, this.safeStorage) : data;
      bytes = Buffer.from(JSON.stringify(value, null, 2), 'utf8');
      if (managed && !decode(path.basename(filePath), bytes)) {
        throw Object.assign(new Error('数据格式异常，已阻止保存。'), { code: 'STORE_INVALID_WRITE' });
      }
      replace(filePath, bytes, managed, this.committed.get(filePath));
      if (managed) this.committed.set(filePath, bytes);
    } catch (err) {
      if (managed && err.primaryCommitted) this.committed.set(filePath, bytes);
      if (filePath === this.tasksFile) this.tasks = this.readJsonSafe(this.tasksFile, []);
      if (filePath === this.settingsFile && err.primaryCommitted) this.settings = this.loadSettings(this.readJsonSafe(this.settingsFile, {}));
      this.failSafe(err, filePath, true);
      throw err;
    }
  }

  loadSettings(saved) {
    const isIsolated = Boolean(this.envConfig?.isolated);
    const defaultPort = isIsolated ? (this.envConfig.defaultPort || 17990) : 17890;
    const defaults = {
      zipperTopRatio: 0.44,
      zoom: true,
      pinned: false,
      openAtLogin: !isIsolated,
      port: defaultPort,
      ai: {
        mode: 'pi-oauth',        // 'pi-oauth' | 'custom-openai'
        provider: 'openai-codex', // 支持切换 'anthropic' (Claude) / 'openai-codex' 等
        modelId: '',              // 留空时自动选该提供商推荐模型
        autoSummarize: true,      // 收到视频/长文时自动抽人声转文字并用 AI 总结
        proxyUrl: '',             // 留空自动跟随 Windows 系统代理
        asrProvider: 'siliconflow', // 'siliconflow' (SenseVoiceSmall) | 'dashscope'
        asrApiKey: '',            // 硅基流动 API Key (sk-...)
        asrModel: 'FunAudioLLM/SenseVoiceSmall',
        customBaseUrl: '',
        customApiKey: '',
        customModel: ''
      },
      douyinSync: {
        enabled: !isIsolated,
        intervalMinutes: 30
      }
    };
    const merged = {
      ...defaults,
      ...saved,
      ai: { ...defaults.ai, ...(saved.ai || {}) },
      douyinSync: { ...defaults.douyinSync, ...(saved.douyinSync || {}) }
    };
    return merged;
  }

  updateSettings(patch) {
    this.assertWritable();
    const updated = {
      ...this.settings,
      ...patch,
      ai: patch.ai ? { ...this.settings.ai, ...patch.ai } : this.settings.ai,
      douyinSync: patch.douyinSync ? { ...this.settings.douyinSync, ...patch.douyinSync } : this.settings.douyinSync
    };
    this.writeJsonAtomic(this.settingsFile, updated);
    this.settings = updated;
    return this.settings;
  }

  loadAuthMap() {
    return this.readJsonSafe(this.authFile, {});
  }

  getPublicSettings() {
    const { asrApiKey, customApiKey, ...ai } = this.settings.ai;
    for (const key of ['proxyUrl', 'customBaseUrl']) {
      if (/[@?#]/.test(ai[key])) ai[key] = '';
    }
    return { ...this.settings, ai };
  }

  saveAuthMap(map) {
    this.writeJsonAtomic(this.authFile, map || {});
  }

  createWelcomeTasks() {
    // 首次启动时写入精选欢迎引导示例任务（含 1 条昨日遗留演示提醒效果，方便开箱体验，可随时删除）
    const yesterday = toLocalDateStr(Date.now() - 86400000);
    const today = toLocalDateStr(Date.now());
    const seed = [
      {
        id: 'welcome-codex-guide',
        kind: 'text',
        category: '使用指南',
        author: '收藏口袋',
        duration: '纯文字',
        title: '欢迎使用收藏口袋 · 右侧常驻贴边待办',
        summary: '平时静默贴在屏幕最右侧边缘，点击右上角「AI 引擎」可一键 OAuth 连接你的 OpenAI Codex 等已有订阅，对视频与本地文件自动展开总结。',
        points: [
          '按住右侧金属小拉链可沿屏幕边缘上下拖动停靠高度',
          '点亮右上角「📌 钉住」可固定面板不自动缩回，方便边看文档边写记录',
          '外部 Agent 随时可向 http://127.0.0.1:17890/api/tasks 无限条推送视频链接或摘要'
        ],
        note: null,
        done: false,
        deferredAt: 0,
        createdAt: Date.now() - 1000,
        createdDate: today,
        completedAt: null,
        aiStatus: 'ready'
      },
      {
        id: 'sample-yesterday-demo',
        kind: 'video',
        category: '面试表达',
        author: '@职场表达课',
        duration: '02:45',
        videoUrl: 'https://www.douyin.com/search/%E8%AE%B2%E6%B8%85%E4%B8%80%E6%AC%A1%E9%A1%B9%E7%9B%AE%E7%BB%8F%E5%8E%86',
        title: '讲清一次项目经历的关键结构',
        summary: '先讲清项目目标与核心难点，再说明你主动做出的关键取舍，最后用具体量化结果收尾。',
        points: [
          '一句话交代业务背景与核心指标缺口',
          '重点讲关键判断依据，而非罗列流水账',
          '用具体数字对比与一句复盘启发收尾'
        ],
        note: null,
        done: false,
        deferredAt: 0,
        createdAt: Date.now() - 90000000,
        createdDate: yesterday,
        completedAt: null,
        aiStatus: 'ready'
      }
    ];
    this.writeJsonAtomic(this.tasksFile, seed);
    return seed;
  }

  persistTasks() {
    this.writeJsonAtomic(this.tasksFile, this.tasks);
  }

  /**
   * 将 data:image/... Base64 图片落盘存为本地 data/images/ 文件，保持 JSON 清爽可读
   */
  materializeImageIfDataUrl(imageUrl, idHint) {
    this.assertWritable();
    const str = String(imageUrl || '').trim();
    if (!str) return '';
    const m = str.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,([\s\S]+)$/);
    if (!m) return str; // 已是本地路径、file:// 或 https:// URL 或内联 svg+xml utf8
    let ext = m[1].toLowerCase().replace('jpeg', 'jpg').replace('svg+xml', 'svg');
    if (!/^[a-z0-9]+$/.test(ext)) ext = 'png';
    const safeHint = sanitizeSafeFileSegment(idHint, 'img');
    const fileName = `${safeHint}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}.${ext}`;
    const fullPath = path.join(this.imagesDir, fileName);
    this.writeImageFile(fullPath, Buffer.from(m[2], 'base64'));
    return pathToFileURL(fullPath).href;
  }

  writeImageFile(fullPath, bytes) {
    this.assertWritable();
    try {
      assertWritablePathInDir(fullPath, this.imagesDir, this.envConfig, 'store-write-image');
      assertWritablePathInDir(fullPath, this.dataDir, this.envConfig, 'store-image-data-dir');
      replace(fullPath, bytes);
    } catch (err) {
      this.tasks = this.readJsonSafe(this.tasksFile, []);
      this.failSafe(err, fullPath, true);
      throw err;
    }
  }

  /**
   * 为任务动态装饰跨天遗留状态字段（不污染底层静态字段，任何时刻跨零点读取均实时准确）
   */
  decorateTask(task, todayStr = toLocalDateStr()) {
    const createdDate = task.createdDate || toLocalDateStr(task.createdAt || Date.now());
    const overdueDays = task.done ? 0 : diffCalendarDays(createdDate, todayStr);
    let overdueLabel = '';
    if (overdueDays === 1) overdueLabel = '昨日遗留';
    else if (overdueDays >= 2) overdueLabel = `积压 ${overdueDays} 天`;

    return {
      ...task,
      createdDate,
      overdueDays,
      overdueLabel
    };
  }

  /**
   * 获取排序并计算好遗留标签的完整列表与统计信息
   * 排序规则：
   * - 未完成任务中：跨天遗留任务自动置顶（除非被点过「稍后再看」放到队尾），随后是今日新增（最新推入在前）
   * - 已完成任务：按完成时间倒序
   */
  getSnapshot(queryOpts = {}) {
    const todayStr = queryOpts.todayOverride || toLocalDateStr();
    const decorated = this.tasks.map((t) => this.decorateTask(t, todayStr));

    const pendingAll = decorated.filter((t) => !t.done);
    const doneAll = decorated.filter((t) => t.done);
    const overdueCount = pendingAll.filter((t) => t.overdueDays > 0).length;

    // 排序待处理：先区分是否被手动点过「稍后再看」(deferredAt > 0)
    pendingAll.sort((a, b) => {
      const aDef = a.deferredAt || 0;
      const bDef = b.deferredAt || 0;
      if ((aDef > 0) !== (bDef > 0)) return aDef > 0 ? 1 : -1;
      if (aDef > 0 && bDef > 0) return aDef - bDef;
      // 跨天遗留优先置顶！
      const aOver = a.overdueDays > 0 ? 1 : 0;
      const bOver = b.overdueDays > 0 ? 1 : 0;
      if (aOver !== bOver) return bOver - aOver;
      if (aOver && bOver && a.overdueDays !== b.overdueDays) {
        return b.overdueDays - a.overdueDays; // 积压越久越靠前提醒
      }
      return (b.createdAt || 0) - (a.createdAt || 0);
    });

    doneAll.sort((a, b) => (b.completedAt || 0) - (a.completedAt || 0));

    let filtered = [...pendingAll, ...doneAll];
    if (queryOpts.status === 'pending') filtered = pendingAll;
    else if (queryOpts.status === 'done') filtered = doneAll;

    if (queryOpts.overdueOnly) {
      filtered = filtered.filter((t) => t.overdueDays > 0);
    }
    if (queryOpts.hasNote) {
      filtered = filtered.filter((t) => Boolean(t.note?.text?.trim()));
    }
    if (queryOpts.q && String(queryOpts.q).trim()) {
      const kw = String(queryOpts.q).trim().toLowerCase();
      filtered = filtered.filter((t) =>
        [t.title, t.category, t.summary, ...(t.points || []), t.note?.text || '', t.author || '']
          .join(' ')
          .toLowerCase()
          .includes(kw)
      );
    }

    return {
      protection: this.getProtectionStatus(),
      today: todayStr,
      total: decorated.length,
      remaining: pendingAll.length,
      doneCount: doneAll.length,
      overdueCount,
      tasks: filtered
    };
  }

  /**
   * 标准化并批量新增或更新任务（支持单条或无上限批量推入）
   */
  ingestTasks(rawItems, source = 'manual') {
    this.assertWritable();
    const arr = Array.isArray(rawItems) ? rawItems : [rawItems];
    // 导入会逐条修改内存和写入图片，先检查整批，避免后面的错误留下半批任务。
    const invalidDate = arr.some(raw => {
      if (!isValidTaskDate(raw?.createdDate)) return true;
      if (typeof raw?.createdAt !== 'number') return false;
      const created = new Date(raw.createdAt);
      return Number.isNaN(created.getTime()) || !isValidTaskDate(toLocalDateStr(created));
    });
    if (invalidDate) {
      throw Object.assign(new Error('本批任务未导入。请检查创建日期（YYYY-MM-DD）和创建时间（毫秒），这两项也可以省略。'), {
        code: 'INVALID_TASK_DATE'
      });
    }
    const createdOrUpdated = [];
    const needSummarizeIds = [];
    // 先保留已有编号和整批指定编号，避免自动编号抢占后面才传入的任务。
    const reservedIds = new Set(this.tasks.map(task => task.id));
    for (const raw of arr) {
      if (raw?.id) reservedIds.add(String(raw.id));
    }
    let collision = 0;

    for (const raw of arr) {
      if (!raw || typeof raw !== 'object') continue;

      let kind = raw.kind || (
        Array.isArray(raw.imageUrls) && raw.imageUrls.length > 0
          ? ((raw.videoUrl || raw.videoInput || raw.videoId) ? 'note' : 'image')
          : (raw.imageUrl
              ? 'image'
              : ((raw.videoUrl || raw.videoInput || raw.videoId)
                  ? (/\/note\//i.test(String(raw.videoUrl || raw.videoInput || '')) ? 'note' : 'video')
                  : (raw.filePath ? 'file' : 'text')))
      );
      let videoUrl = String(raw.videoUrl || '').trim();
      let videoId = String(raw.videoId || '').trim();
      let title = String(raw.title || '').trim();

      if (raw.videoInput && !videoUrl) {
        const parsed = parseSharedVideoText(raw.videoInput);
        videoUrl = parsed.url || String(raw.videoInput).trim();
        if (!videoId && parsed.videoId) videoId = parsed.videoId;
        if (!title && parsed.extractedTitle) title = parsed.extractedTitle;
      } else if (videoUrl) {
        const parsed = parseSharedVideoText(videoUrl);
        if (parsed.url) videoUrl = parsed.url;
        if (!videoId && parsed.videoId) videoId = parsed.videoId;
        if (!title && parsed.extractedTitle) title = parsed.extractedTitle;
      }

      if (!raw.kind && /\/note\//i.test(videoUrl)) {
        kind = 'note';
      }

      if (!videoId && videoUrl) {
        videoId = extractWorkId(videoUrl);
      }
      if (!videoUrl && videoId && /^\d+$/.test(videoId)) {
        videoUrl = kind === 'note'
          ? `https://www.douyin.com/note/${videoId}`
          : `https://www.iesdouyin.com/share/video/${videoId}/`;
      }

      const rawText = String(raw.rawText || raw.content || '').trim();
      const filePath = String(raw.filePath || '').trim();
      const rawProvidedSummary = String(raw.summary || '').trim();
      let summary = rawProvidedSummary;
      let points = Array.isArray(raw.points) ? raw.points.map((s) => String(s).trim()).filter(Boolean) : [];

      if (!summary && rawText && !raw.summarize) {
        const lines = rawText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        summary = lines[0] || '';
        if (!points.length && lines.length > 1) points = lines.slice(1);
      }

      if (!title) {
        if (filePath) title = path.basename(filePath);
        else if (summary) title = summary.slice(0, 32);
        else if (rawText) title = rawText.split(/\r?\n/)[0].slice(0, 32);
        else if (kind === 'note') title = '新传入图文待总结';
        else if (kind === 'image') title = '图片参考任务';
        else if (kind === 'video') title = '新传入视频待总结';
        else title = '未命名待办';
      }

      // 智能防重：按显式 id、抖音 19 位 videoId（含已完成归档任务）或相同非空 videoUrl 原地匹配，避免重复堆叠
      let existing = null;
      if (raw.id) {
        existing = this.tasks.find((t) => t.id === String(raw.id));
      } else if (videoId) {
        existing = this.tasks.find((t) => t.videoId === videoId);
      } else if ((source === 'api' || source === 'douyin-cli') && videoUrl) {
        existing = this.tasks.find((t) => t.videoUrl === videoUrl);
      }

      if (existing && ['queued', 'pending'].includes(existing.ingestSummary)) {
        // 外部任务只能从已登记的投递队列恢复，普通同步和重复导入不得重新提交。
        createdOrUpdated.push(existing);
        continue;
      }

      // 防覆盖保护：若命中已完成 AI 总结的既有任务，且本次未显式传入新 summary 与 forceSummarize，完整保留既有成果不重跑
      const preserveExistingReady = Boolean(
        existing &&
        existing.aiStatus === 'ready' &&
        existing.summary &&
        !rawProvidedSummary &&
        raw.forceSummarize !== true
      );

      let id = existing ? existing.id : (raw.id ? String(raw.id) : '');
      if (!id) {
        const base = `task-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
        id = base;
        while (reservedIds.has(id)) id = `${base}-${++collision}`;
        reservedIds.add(id);
      }

      let incomingImageUrls = Array.isArray(raw.imageUrls)
        ? raw.imageUrls.map((u, idx) => this.materializeImageIfDataUrl(u, `${id}-${idx + 1}`)).filter(Boolean)
        : [];
      const incomingSingleImage = raw.imageUrl ? this.materializeImageIfDataUrl(raw.imageUrl, id) : '';
      if (incomingImageUrls.length === 0 && incomingSingleImage) {
        incomingImageUrls = [incomingSingleImage];
      }

      const existingImageUrls = Array.isArray(existing?.imageUrls) && existing.imageUrls.length > 0
        ? existing.imageUrls
        : (existing?.imageUrl ? [existing.imageUrl] : []);

      const imageUrls = preserveExistingReady
        ? (existingImageUrls.length > 0 ? existingImageUrls : incomingImageUrls)
        : (incomingImageUrls.length > 0 ? incomingImageUrls : existingImageUrls);
      const imageUrl = imageUrls[0] || incomingSingleImage || existing?.imageUrl || '';

      const wantsAiSummary = !preserveExistingReady && (
        raw.forceSummarize === true ||
        raw.summarize === true ||
        (raw.summarize !== false &&
          this.settings.ai.autoSummarize &&
          !summary &&
          (Boolean(videoUrl) || Boolean(filePath) || rawText.length > 80 || ((kind === 'image' || kind === 'note') && imageUrls.length > 0)))
      );

      if (preserveExistingReady) {
        title = existing.title || title;
        summary = existing.summary;
        points = Array.isArray(existing.points) ? existing.points : points;
        kind = existing.kind || kind;
      } else if (!summary) {
        summary = wantsAiSummary
          ? '正在调用内部 AI 引擎解析并展开总结要点…'
          : (kind === 'note'
              ? '点击图片可放大翻看原图文细节，并在下方记录要点。'
              : (kind === 'video'
                  ? '点击右上角可打开原视频链接观看，并在下方记录要点。'
                  : (kind === 'image' ? '点击图片可放大查看细节，并在下方补充记录。' : title)));
      }

      const now = Date.now();
      const createdAt = existing ? existing.createdAt : (typeof raw.createdAt === 'number' ? raw.createdAt : now);
      const createdDate = existing ? existing.createdDate : (raw.createdDate || toLocalDateStr(createdAt));

      const defaultCategory = kind === 'image'
        ? '设计审美'
        : ((kind === 'video' || kind === 'note') ? inferCategoryFromHashtags(`${title} ${rawText}`) : '日常待办');
      const defaultDuration = kind === 'note'
        ? (imageUrls.length > 0 ? `图文 ${imageUrls.length}张` : '图文')
        : (kind === 'video' ? '视频' : (kind === 'image' ? '图片' : (kind === 'file' ? '文档' : '纯文字')));

      const record = {
        id,
        kind,
        source: existing?.source || source,
        ...(existing?.ingestKeys ? { ingestKeys: existing.ingestKeys } : {}),
        ...(existing?.ingestSummary ? { ingestSummary: existing.ingestSummary } : {}),
        category: preserveExistingReady
          ? (existing.category || defaultCategory)
          : String(raw.category || existing?.category || defaultCategory).trim(),
        author: preserveExistingReady
          ? (existing.author || '@抖音创作者')
          : String(raw.author || existing?.author || (source === 'api' ? 'Agent 推送' : ((kind === 'video' || kind === 'note') ? '视频链接' : (kind === 'file' ? '本地文件' : '自定义任务')))).trim(),
        duration: preserveExistingReady
          ? (existing.duration || defaultDuration)
          : String(raw.duration || existing?.duration || defaultDuration).trim(),
        durationSec: Number(raw.durationSec) > 0
          ? Math.round(Number(raw.durationSec))
          : (Number(existing?.durationSec) > 0 ? Math.round(Number(existing.durationSec)) : 0),
        videoId: videoId || existing?.videoId || '',
        publishedAt: raw.publishedAt || existing?.publishedAt || '',
        videoUrl: videoUrl || existing?.videoUrl || '',
        imageUrls,
        imageUrl,
        filePath: filePath || existing?.filePath || '',
        rawText: preserveExistingReady ? (existing.rawText || rawText) : (rawText || existing?.rawText || ''),
        transcript: String(raw.transcript || existing?.transcript || '').trim(),
        title,
        summary,
        points: points.length > 0 ? points : (existing?.points || []),
        note: preserveExistingReady
          ? (existing.note || null)
          : (raw.note !== undefined
              ? (typeof raw.note === 'string' ? (raw.note.trim() ? { text: raw.note, savedAt: toTimeHM(now), updatedAt: now } : null) : raw.note)
              : (existing?.note || null)),
        done: preserveExistingReady
          ? Boolean(existing.done)
          : (typeof raw.done === 'boolean' ? raw.done : (existing?.done || false)),
        deferredAt: existing?.deferredAt || 0,
        createdAt,
        createdDate,
        completedAt: preserveExistingReady ? (existing.completedAt || null) : (existing?.completedAt || null),
        aiStatus: preserveExistingReady ? 'ready' : (wantsAiSummary ? 'summarizing' : (existing?.aiStatus || 'ready')),
        ...(existing?.transcriptionAutoRetryCount ? { transcriptionAutoRetryCount: existing.transcriptionAutoRetryCount } : {}),
        ...(!wantsAiSummary && existing?.transcriptionErrorCode ? { transcriptionErrorCode: existing.transcriptionErrorCode } : {}),
        aiModelUsed: preserveExistingReady ? (existing.aiModelUsed || '') : (existing?.aiModelUsed || '')
      };

      if (existing) {
        const idx = this.tasks.findIndex((t) => t.id === id);
        this.tasks[idx] = record;
      } else {
        this.tasks.unshift(record);
      }

      createdOrUpdated.push(record);
      if (wantsAiSummary) {
        needSummarizeIds.push(id);
      }
    }

    this.persistTasks();
    return { items: createdOrUpdated, needSummarizeIds };
  }

  applyAiSummaryResult(id, patch) {
    this.assertWritable();
    const task = this.tasks.find((t) => t.id === id);
    if (!task) return null;
    if (patch.videoId) task.videoId = String(patch.videoId).trim();
    if (patch.kind) task.kind = patch.kind;
    if (patch.duration) task.duration = patch.duration;
    if (typeof patch.durationSec === 'number' && patch.durationSec > 0) {
      task.durationSec = Math.round(patch.durationSec);
    }
    if (Array.isArray(patch.imageUrls)) {
      const normalized = patch.imageUrls
        .map((u, idx) => this.materializeImageIfDataUrl(u, `${task.id}-${idx + 1}`))
        .filter(Boolean);
      task.imageUrls = normalized;
      if (normalized[0] && !patch.imageUrl) {
        task.imageUrl = normalized[0];
      }
    }
    if (patch.imageUrl) {
      task.imageUrl = this.materializeImageIfDataUrl(patch.imageUrl, task.id);
      if (!Array.isArray(task.imageUrls) || task.imageUrls.length === 0) {
        task.imageUrls = [task.imageUrl];
      }
    }
    if (patch.title) task.title = patch.title;
    if (patch.category) task.category = patch.category;
    if (patch.author) task.author = patch.author;
    if (patch.summary) task.summary = patch.summary;
    if (Array.isArray(patch.points)) task.points = patch.points;
    if (patch.rawText) task.rawText = patch.rawText;
    if (typeof patch.transcript === 'string' && patch.transcript.trim()) {
      task.transcript = patch.transcript.trim();
    }
    task.aiStatus = patch.aiStatus || 'ready';
    if (task.ingestSummary === 'queued' && patch.aiStatus === 'summarizing') {
      task.ingestSummary = 'pending';
    }
    if (task.ingestSummary === 'pending' && patch.aiStatus === 'ready' &&
        typeof patch.summary === 'string' && patch.summary.trim()) {
      task.ingestSummary = 'confirmed';
    }
    if (patch.transcriptionErrorCode) task.transcriptionErrorCode = patch.transcriptionErrorCode;
    else delete task.transcriptionErrorCode;
    if (patch.transcriptionAutoRetryCount) task.transcriptionAutoRetryCount = patch.transcriptionAutoRetryCount;
    if (task.aiStatus === 'ready' || patch.transcriptionAutoRetryCount === 0) delete task.transcriptionAutoRetryCount;
    if (patch.aiModelUsed !== undefined) {
      task.aiModelUsed = patch.aiModelUsed || '';
    }
    this.persistTasks();
    return this.decorateTask(task);
  }

  saveNote(id, text) {
    this.assertWritable();
    const task = this.tasks.find((t) => t.id === id);
    if (!task) return null;
    const trimmed = String(text ?? '').trim();
    if (trimmed) {
      task.note = {
        text: String(text),
        savedAt: toTimeHM(),
        updatedAt: Date.now()
      };
    } else {
      task.note = null;
    }
    this.persistTasks();
    return this.decorateTask(task);
  }

  setDone(id, done = true) {
    this.assertWritable();
    const task = this.tasks.find((t) => t.id === id);
    if (!task) return null;
    task.done = Boolean(done);
    task.completedAt = task.done ? Date.now() : null;
    if (!task.done) task.deferredAt = 0;
    this.persistTasks();
    return this.decorateTask(task);
  }

  deferTask(id) {
    this.assertWritable();
    const task = this.tasks.find((t) => t.id === id);
    if (!task) return null;
    task.deferredAt = Date.now();
    this.persistTasks();
    return this.decorateTask(task);
  }

  deleteTask(id) {
    this.assertWritable();
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => t.id !== id);
    if (this.tasks.length !== before) {
      this.persistTasks();
      return true;
    }
    return false;
  }

  clearCompleted() {
    this.assertWritable();
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => !t.done);
    const removed = before - this.tasks.length;
    if (removed > 0) this.persistTasks();
    return removed;
  }
}

module.exports = {
  PocketStore,
  toLocalDateStr,
  diffCalendarDays,
  parseSharedVideoText,
  parseCodexFavoritesOutput
};
