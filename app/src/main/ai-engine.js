const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { fetchCodexModels } = require('./codex-models');
const { extractRealVideoTranscript } = require('./video-transcriber');
const {
  TRANSCRIPTION_POLICY,
  splitTranscriptIntoChunks,
  canResumeTask
} = require('./transcription-retry');
const {
  resolveDouyinCliBinary,
  buildDirectEnv,
  parseBigIntSafeJson,
  detectImageFormatByMagicBytes
} = require('./douyin-sync');
const {
  isRuntimeIsolated,
  serviceEnvConfig,
  recordIsolationAudit,
  checkReadableResourceInEnv
} = require('./env-config');

function isStoreReadOnly(store) {
  return Boolean(store?.readOnly || store?.getProtectionStatus?.().readOnly);
}

function assertStoreWritable(store) {
  if (!isStoreReadOnly(store)) return;
  if (typeof store?.assertWritable === 'function') {
    store.assertWritable();
  }
  const err = new Error('数据读取异常，当前处于只读保护状态，已暂停 AI、授权和同步操作');
  err.code = 'STORE_READ_ONLY';
  throw err;
}

function sanitizePublicUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(String(value));
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return '';
  }
}

function redactSensitiveText(value, sensitiveValues = []) {
  let text = String(value || '');
  for (const secret of sensitiveValues) {
    if (secret) text = text.split(String(secret)).join('[已隐藏]');
  }
  text = text.replace(/\bBearer\s+\S+/gi, 'Bearer [已隐藏]');
  text = text.replace(/\bsk-[A-Za-z0-9._-]+/g, '[已隐藏]');
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, (raw) => sanitizePublicUrl(raw) || '[已隐藏链接]');
  text = text.replace(/([?&](?:access_token|api_?key|code|password|secret|token)=)[^&\s]+/gi, '$1[已隐藏]');
  return text;
}

function publicAiErrorMessage(err, aiCfg = {}) {
  if (err?.code === 'CUSTOM_AI_HTTP_ERROR' || err?.code === 'CUSTOM_AI_REQUEST_FAILED') {
    return '自定义 AI 接口请求失败，请检查地址、模型和授权配置';
  }
  const fallback = '请先在右上角「AI 引擎」连接 OpenAI Codex 或配置模型';
  const message = redactSensitiveText(err?.message || fallback, [
    aiCfg.asrApiKey,
    aiCfg.customApiKey
  ]).trim();
  return message || fallback;
}

/**
 * 基于 PocketStore (data/auth.json) 的串行化 CredentialStore，完全符合 @earendil-works/pi-ai 规范
 */
class FileBackedCredentialStore {
  constructor(store, envConfig = null) {
    this.store = store;
    this.requestedEnvConfig = envConfig || store?.envConfig || null;
    this.locks = new Map();
  }

  get envConfig() {
    return serviceEnvConfig(this.requestedEnvConfig, this.store);
  }

  isIsolated() {
    return isRuntimeIsolated(this.envConfig);
  }

  isReadOnly() {
    return isStoreReadOnly(this.store);
  }

  async read(providerId) {
    if (this.isReadOnly()) return undefined;
    if (this.isIsolated()) {
      const map = this.store.loadAuthMap();
      if (map && map[providerId]) {
        recordIsolationAudit(this.envConfig, 'account-blocked', 'residual-auth-credential-ignored', { providerId });
      }
      return undefined;
    }
    const map = this.store.loadAuthMap();
    return map[providerId] || undefined;
  }

  async list() {
    if (this.isReadOnly()) return [];
    if (this.isIsolated()) {
      const map = this.store.loadAuthMap();
      if (map && Object.keys(map).length > 0) {
        recordIsolationAudit(this.envConfig, 'account-blocked', 'residual-auth-map-masked', {
          residualProviders: Object.keys(map)
        });
      }
      return [];
    }
    const map = this.store.loadAuthMap();
    const out = [];
    for (const [providerId, cred] of Object.entries(map)) {
      if (cred && (cred.type === 'oauth' || cred.type === 'api_key')) {
        out.push({ providerId, type: cred.type });
      }
    }
    return out;
  }

  async modify(providerId, fn) {
    assertStoreWritable(this.store);
    const prev = this.locks.get(providerId) || Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    this.locks.set(providerId, prev.then(() => gate, () => gate));

    await prev.catch(() => {});
    try {
      assertStoreWritable(this.store);
      const map = this.store.loadAuthMap();
      const current = map[providerId] || undefined;
      const next = await fn(current);
      if (next !== undefined) {
        assertStoreWritable(this.store);
        map[providerId] = next;
        this.store.saveAuthMap(map);
        return next;
      }
      return current;
    } finally {
      release();
    }
  }

  async delete(providerId) {
    assertStoreWritable(this.store);
    const prev = this.locks.get(providerId) || Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    this.locks.set(providerId, prev.then(() => gate, () => gate));

    await prev.catch(() => {});
    try {
      assertStoreWritable(this.store);
      const map = this.store.loadAuthMap();
      if (providerId in map) {
        delete map[providerId];
        this.store.saveAuthMap(map);
      }
    } finally {
      release();
    }
  }
}

const unavailableDouyinVideoIds = new Set();

/**
 * 递归从 douyin-open-cli 返回的 JSON data 中提取 high_quality_text 视频口播文稿
 */
function pickHighQualityText(node) {
  if (!node || typeof node !== 'object') return '';
  if (typeof node.high_quality_text === 'string' && node.high_quality_text.trim()) {
    return node.high_quality_text.trim();
  }
  if (typeof node.text === 'string' && node.text.trim().length > 15) {
    return node.text.trim();
  }
  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') {
      const found = pickHighQualityText(val);
      if (found) return found;
    }
  }
  return '';
}

/**
 * 通过本机 douyin-open-cli video text 获取指定 19 位 item_id 的官方高清口播全文
 * 使用无 BOM UTF-8 临时 @FILE 传参 + 无代理直连环境，避免 Windows 引号转义或大整数精度丢失
 */
function fetchDouyinVideoTextByItemId(videoId, envConfig = null) {
  if (isRuntimeIsolated(envConfig)) {
    recordIsolationAudit(envConfig, 'network-blocked', 'douyin-cli-video-text-blocked', { videoId: String(videoId || '') });
    return Promise.resolve(null);
  }
  const cleanId = String(videoId || '').trim();
  if (!/^\d{8,24}$/.test(cleanId) || unavailableDouyinVideoIds.has(cleanId)) {
    return Promise.resolve(null);
  }

  const bin = resolveDouyinCliBinary(envConfig);
  const reqFile = path.join(os.tmpdir(), `dy-item-${cleanId}-${process.pid}-${Date.now()}.json`);
  try {
    fs.writeFileSync(reqFile, JSON.stringify({ item_id: cleanId }), { encoding: 'utf8' });
  } catch {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    execFile(
      bin,
      ['video', 'text', '--data', `@${reqFile}`],
      { timeout: 12000, windowsHide: true, env: buildDirectEnv(process.env) },
      (_err, stdout, stderr) => {
        try { fs.unlinkSync(reqFile); } catch {}
        const rawOut = String(stdout || '').trim();
        if (!rawOut) return resolve(null);
        // 抖音开放接口限制：video text 只能查询自己发布的作品（err_no=28001007），收藏他人的视频直接跳过不再重试
        if (/item_id not available|只能查自己的视频|28001007/i.test(rawOut) || /item_id not available|只能查自己的视频/i.test(String(stderr || ''))) {
          unavailableDouyinVideoIds.add(cleanId);
          return resolve(null);
        }
        try {
          const parsed = parseBigIntSafeJson(rawOut);
          const hqText = pickHighQualityText(parsed.data || parsed);
          if (hqText) {
            return resolve({
              title: parsed.data?.title || parsed.data?.desc || '',
              text: hqText
            });
          }
        } catch {}
        resolve(null);
      }
    );
  });
}

const MAX_SINGLE_IMAGE_BYTES = Math.floor(3.5 * 1024 * 1024);

/**
 * 读取单张图片并按 Magic Bytes 校验真实 MIME；若超过 3.5MB 且 Electron nativeImage 可用则自动缩放至宽 1600 JPEG(82)
 */
function readImageAsBase64Block(imageUrl, envConfig = null) {
  try {
    if (!imageUrl || typeof imageUrl !== 'string') return null;
    const trimmed = imageUrl.trim();
    if (!trimmed) return null;

    if (isRuntimeIsolated(envConfig) && !trimmed.startsWith('data:image/')) {
      const chk = checkReadableResourceInEnv(trimmed, envConfig, { context: 'ai-read-image-block' });
      if (!chk.allowed) {
        return null;
      }
    }

    let buf = null;
    if (trimmed.startsWith('data:image/')) {
      const m = trimmed.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,([\s\S]+)$/);
      if (!m || m[1] === 'image/svg+xml') return null;
      buf = Buffer.from(m[2], 'base64');
    } else if (trimmed.startsWith('file:///')) {
      const filePath = decodeURIComponent(trimmed.replace(/^file:\/\/\//, ''));
      if (fs.existsSync(filePath)) {
        buf = fs.readFileSync(filePath);
      }
    } else if (fs.existsSync(trimmed)) {
      buf = fs.readFileSync(trimmed);
    }

    if (!buf || buf.length < 12) return null;
    const fmt = detectImageFormatByMagicBytes(buf);
    if (!fmt) {
      // 非 jpeg/png/webp/gif（如残余 HEIC/AVIF），严格丢弃避免多模态 400 报错
      return null;
    }

    let finalMime = fmt.mime;
    let finalBuf = buf;

    if (finalBuf.length > MAX_SINGLE_IMAGE_BYTES) {
      try {
        const electronMod = require('electron');
        if (electronMod && electronMod.nativeImage && typeof electronMod.nativeImage.createFromBuffer === 'function') {
          const img = electronMod.nativeImage.createFromBuffer(finalBuf);
          if (img && !img.isEmpty()) {
            const sz = img.getSize();
            const resized = sz.width > 1600 ? img.resize({ width: 1600 }) : img;
            const jpgBuf = resized.toJPEG(82);
            if (jpgBuf && jpgBuf.length > 0) {
              finalBuf = jpgBuf;
              finalMime = 'image/jpeg';
            }
          }
        }
      } catch {}
    }

    return {
      type: 'image',
      mimeType: finalMime,
      data: finalBuf.toString('base64')
    };
  } catch {}
  return null;
}

/**
 * 读取任务的全部有效多模态图片块（最多 maxImages = 6 张）
 */
function readTaskImageBlocks(task, maxImages = 6, envConfig = null) {
  if (!task || typeof task !== 'object') return [];
  const rawUrls = Array.isArray(task.imageUrls) && task.imageUrls.length > 0
    ? task.imageUrls
    : (task.imageUrl ? [task.imageUrl] : []);

  const blocks = [];
  const seen = new Set();
  for (const u of rawUrls) {
    if (blocks.length >= maxImages) break;
    const key = String(u || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const blk = readImageAsBase64Block(key, envConfig);
    if (blk) {
      blocks.push(blk);
    }
  }
  return blocks;
}

/**
 * 将秒数格式化为 mm:ss 或 h:mm:ss（如 38:15、1:05:20）
 */
function formatDurationSec(sec) {
  const total = Math.max(0, Math.round(Number(sec) || 0));
  if (total <= 0) return '';
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * 解析已格式化的时长字符串（mm:ss / h:mm:ss）为秒数
 */
function parseDurationLabelToSec(label) {
  const s = String(label || '').trim();
  const hms = s.match(/^(\d{1,2}):(\d{2}):(\d{2})$/);
  if (hms) {
    return Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
  }
  const ms = s.match(/^(\d{1,3}):(\d{2})$/);
  if (ms) {
    return Number(ms[1]) * 60 + Number(ms[2]);
  }
  return 0;
}

/**
 * 判断任务当前 duration 是否仍为泛称「视频」或日期格式（MM-DD / YYYY-MM-DD）
 */
function isGenericOrDateDuration(label) {
  const s = String(label || '').trim();
  return !s || s === '视频' || /^\d{2}-\d{2}$/.test(s) || /^\d{4}-\d{2}-\d{2}$/.test(s);
}

function createEngineShutdownError() {
  const err = new Error('应用正在退出，已暂停在途 AI 解析与总结任务，下次启动后将自动继续');
  err.code = 'TRANSCRIPTION_ABORTED_BY_SHUTDOWN';
  err.abortedByShutdown = true;
  err.retryable = false;
  return err;
}

function normalizeStrictString(val) {
  return typeof val === 'string' ? val.trim() : '';
}

/**
 * 按 JSON 字符串与转义词法规则扫描文本中所有平衡闭合且可成功 JSON.parse 的顶层对象或数组，
 * 避免 JSON 字符串字段内部出现的 ``` 代码围栏、花括号或方括号破坏结构校验。
 */
function scanTopLevelJsonValues(input) {
  const src = String(input || '');
  const hits = [];
  for (let i = 0; i < src.length; i++) {
    const startChar = src[i];
    if (startChar !== '{' && startChar !== '[') continue;
    const stack = [startChar];
    let inString = false;
    let escaped = false;
    let matchedEnd = -1;

    for (let j = i + 1; j < src.length; j++) {
      const ch = src[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{' || ch === '[') {
        stack.push(ch);
      } else if (ch === '}' || ch === ']') {
        const top = stack[stack.length - 1];
        const validPair = (top === '{' && ch === '}') || (top === '[' && ch === ']');
        if (!validPair) break;
        stack.pop();
        if (stack.length === 0) {
          matchedEnd = j + 1;
          break;
        }
      }
    }

    if (matchedEnd > i) {
      const rawSlice = src.slice(i, matchedEnd);
      try {
        const value = JSON.parse(rawSlice);
        const isObj = Boolean(value && typeof value === 'object' && !Array.isArray(value));
        const prevCh = i > 0 ? src[i - 1] : '';
        const isStandaloneArr = Array.isArray(value) && (
          i === 0 || matchedEnd === src.length || /[\r\n:：]/.test(prevCh)
        );
        if (isObj || isStandaloneArr) {
          hits.push({ value, start: i, end: matchedEnd, rawSlice });
        }
        i = matchedEnd - 1;
      } catch {
        // 非合法 JSON 片段，继续向后扫描
      }
    }
  }
  return hits;
}

/**
 * 仅剥离包裹整段响应的最外层成对代码围栏（首行 ```lang 至末尾 ```），
 * 绝不从文本中间或 JSON 字符串字段内部截取内联 ```...```。
 */
function unwrapOuterCodeFence(rawText) {
  const raw = String(rawText || '').trim();
  if (!raw.startsWith('```')) {
    return { unwrapped: raw, hasUnclosedOuterFence: false, hadOuterFence: false };
  }
  const openMatch = raw.match(/^```[^\r\n]*\r?\n?/);
  if (!openMatch) {
    return { unwrapped: '', hasUnclosedOuterFence: true, hadOuterFence: true };
  }
  const rest = raw.slice(openMatch[0].length);
  const closeMatch = rest.match(/\r?\n?```\s*$/);
  if (!closeMatch) {
    return { unwrapped: '', hasUnclosedOuterFence: true, hadOuterFence: true };
  }
  const inner = rest.slice(0, rest.length - closeMatch[0].length).trim();
  return { unwrapped: inner, hasUnclosedOuterFence: false, hadOuterFence: true };
}

function hasBrokenJsonSkeleton(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (/^(?:\{[\s\S]*|\[\s*\{[\s\S]*|\[\s*\][\s\S]*)$/.test(s)) return true;
  if (/"(?:title|category|summary|points|content|text)"\s*:/.test(s)) return true;
  return false;
}

/**
 * 从模型输出中稳健解析 JSON 结构：
 * 优先按词法识别完整 JSON（防止字段内部代码围栏绕过类型检查），严格校验字段为 string，
 * 且当输出了 JSON 空壳、带前缀 JSON 空壳或空代码围栏时绝不退回按行文本摘要。
 */
function parseStructuredSummary(text, fallbackTitle) {
  const emptyResult = () => ({
    title: normalizeStrictString(fallbackTitle) || 'AI 提炼笔记',
    category: '',
    summary: '',
    points: []
  });

  const raw = String(text ?? '').trim();
  if (!raw) return emptyResult();

  const { unwrapped, hasUnclosedOuterFence } = unwrapOuterCodeFence(raw);
  if (hasUnclosedOuterFence || !unwrapped) return emptyResult();

  const jsonHits = scanTopLevelJsonValues(unwrapped);
  if (jsonHits.length > 0) {
    const objHit = jsonHits.find((h) => h.value && typeof h.value === 'object' && !Array.isArray(h.value));
    if (!objHit) {
      return emptyResult();
    }
    const obj = objHit.value;
    if (obj.summary !== undefined && typeof obj.summary !== 'string') return emptyResult();
    if (obj.title !== undefined && typeof obj.title !== 'string') return emptyResult();
    if (obj.category !== undefined && typeof obj.category !== 'string') return emptyResult();
    if (obj.points !== undefined && (!Array.isArray(obj.points) || obj.points.some((x) => typeof x !== 'string'))) {
      return emptyResult();
    }
    return {
      title: normalizeStrictString(obj.title) || normalizeStrictString(fallbackTitle),
      category: normalizeStrictString(obj.category),
      summary: normalizeStrictString(obj.summary),
      points: Array.isArray(obj.points)
        ? obj.points.map((x) => normalizeStrictString(x)).filter(Boolean)
        : []
    };
  }

  if (/```(?:[a-z0-9_-]*)[ \t]*\r?\n?[ \t]*```/i.test(raw) || /^`+$/.test(unwrapped) || hasBrokenJsonSkeleton(unwrapped)) {
    return emptyResult();
  }

  const lines = unwrapped.split(/\r?\n/).map((s) => s.replace(/^[-*•\d.)\s]+/, '').trim()).filter(Boolean);
  return {
    title: normalizeStrictString(fallbackTitle) || lines[0]?.slice(0, 28) || 'AI 提炼笔记',
    category: '',
    summary: lines[0] || '',
    points: lines.slice(1, 7)
  };
}

/**
 * 提取并校验超长文稿分段阅读的单段输出：
 * 优先按词法检测响应中任何独立或带说明前缀的 JSON 结构并严格校验有效文本正文，
 * 拦截 {}、带前缀空壳 JSON、字段内嵌围栏非法 JSON 与空围栏，同时保留合法多行纯文本及正常外层围栏。
 */
function extractValidChunkText(rawOutput, chunkIndex = 0, chunkCount = 1) {
  const fail = () => {
    throw new Error(`大模型分段提炼（第 ${chunkIndex + 1}/${chunkCount} 段）未返回有效正文内容`);
  };
  const raw = String(rawOutput ?? '').trim();
  if (!raw) fail();

  if (/```(?:[a-z0-9_-]*)[ \t]*\r?\n?[ \t]*```/i.test(raw)) fail();

  const { unwrapped, hasUnclosedOuterFence } = unwrapOuterCodeFence(raw);
  if (hasUnclosedOuterFence || !unwrapped) fail();

  const jsonHits = scanTopLevelJsonValues(unwrapped);
  if (jsonHits.length > 0) {
    const extractedBlocks = [];
    for (const hit of jsonHits) {
      const val = hit.value;
      if (Array.isArray(val)) {
        if (val.length === 0 || val.some((x) => typeof x !== 'string')) fail();
        const items = val.map((x) => normalizeStrictString(x)).filter(Boolean);
        if (items.length === 0) fail();
        extractedBlocks.push(items.join('\n'));
      } else if (val && typeof val === 'object') {
        for (const key of ['summary', 'content', 'text']) {
          if (val[key] !== undefined && typeof val[key] !== 'string') fail();
        }
        if (val.points !== undefined && (!Array.isArray(val.points) || val.points.some((x) => typeof x !== 'string'))) {
          fail();
        }
        const pieces = [];
        const sum = normalizeStrictString(val.summary)
          || normalizeStrictString(val.content)
          || normalizeStrictString(val.text);
        if (sum) pieces.push(sum);
        if (Array.isArray(val.points)) {
          for (const pt of val.points) {
            const cleanPt = normalizeStrictString(pt);
            if (cleanPt) pieces.push(`- ${cleanPt}`);
          }
        }
        const joined = pieces.join('\n').trim();
        if (!joined) fail();
        extractedBlocks.push(joined);
      } else {
        fail();
      }
    }
    const combined = extractedBlocks.join('\n').trim();
    if (!combined || !/[\u4e00-\u9fffA-Za-z0-9]/.test(combined)) fail();
    return combined;
  }

  if (hasBrokenJsonSkeleton(unwrapped) || !/[\u4e00-\u9fffA-Za-z0-9]/.test(unwrapped)) {
    fail();
  }
  return unwrapped;
}

class PocketAiEngine {
  /**
   * @param {object} opts
   * @param {import('./store').PocketStore} opts.store
   * @param {(url: string) => void} opts.openExternalUrl
   * @param {(event: object) => void} opts.onProgress
   * @param {(reason?: string) => void} opts.onChanged
   */
  constructor({ store, envConfig, openExternalUrl, onProgress, onChanged, mockTranscriber, mockLlmCompleter }) {
    this.store = store;
    this.requestedEnvConfig = envConfig || store?.envConfig || null;
    this.openExternalUrl = openExternalUrl || (() => {});
    this.onProgress = onProgress || (() => {});
    this.onChanged = onChanged || (() => {});
    this.mockTranscriber = typeof mockTranscriber === 'function' ? mockTranscriber : null;
    this.mockLlmCompleter = typeof mockLlmCompleter === 'function' ? mockLlmCompleter : null;

    this.credStore = new FileBackedCredentialStore(store, this.envConfig);
    this.models = null;
    this.initPromise = null;
    this.codexCatalog = null;
    this.codexRefresh = null;

    // 登录交互状态（用于桌面 UI 面板实时展示授权链接/设备码或接收手动粘贴回调码）
    this.activeLogin = null;
    this.queue = [];
    this.activeTaskId = null;
    this.running = false;
    this.shuttingDown = false;
    this._inFlightClaimedRetries = new Set();
  }

  _refundClaimedRetriesSync() {
    if (this.isReadOnly() || this._inFlightClaimedRetries.size === 0) return;
    for (const taskId of [...this._inFlightClaimedRetries]) {
      this._inFlightClaimedRetries.delete(taskId);
      try {
        const cur = this.store?.tasks?.find((t) => t.id === taskId);
        if (cur && cur.aiStatus === 'summarizing' && !cur.transcript) {
          this.store.applyAiSummaryResult(taskId, {
            aiStatus: 'summarizing',
            transcriptionAutoRetryCount: 0
          });
        }
      } catch {}
    }
  }

  /**
   * 应用退出前（before-quit）同步停机保护：
   * 立即将尚未产出逐字稿的本轮暂扣启动补试次数同步退还落盘，并冻结退出窗口期的残余错误回写。
   */
  prepareForShutdown() {
    this.shuttingDown = true;
    this.clearCodexCatalog();
    this.queue = [];
    this.cancelActiveLogin();
    this._refundClaimedRetriesSync();
  }

  get envConfig() {
    return serviceEnvConfig(this.requestedEnvConfig, this.store);
  }

  isIsolated() {
    return isRuntimeIsolated(this.envConfig);
  }

  isReadOnly() {
    return isStoreReadOnly(this.store);
  }

  assertWritable() {
    assertStoreWritable(this.store);
  }

  async ensureInitialized() {
    if (this.models) return this.models;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        const { registerLazyOAuthFlows } = await import('@earendil-works/pi-ai/lazy-oauth');
        const { builtinModels } = await import('@earendil-works/pi-ai/providers/all');
        registerLazyOAuthFlows();
        this.models = builtinModels({ credentials: this.credStore });
        return this.models;
      })();
    }
    return this.initPromise;
  }

  clearCodexCatalog() {
    this.codexRefresh?.controller.abort();
    this.codexRefresh = null;
    this.codexCatalog = null;
  }

  async refreshCodexModels() {
    this.assertWritable();
    const ai = this.store.settings.ai;
    if (this.isIsolated() || this.shuttingDown || ai.mode !== 'pi-oauth' || ai.provider !== 'openai-codex') {
      return { ok: false };
    }
    if (this.codexRefresh) return this.codexRefresh.promise;

    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
    const promise = this.loadCodexCatalog(signal)
      .catch(() => ({ ok: false }))
      .finally(() => {
        if (this.codexRefresh?.controller === controller) this.codexRefresh = null;
      });
    this.codexRefresh = { controller, promise };
    return promise;
  }

  async loadCodexCatalog(signal) {
    await this.ensureInitialized();
    const provider = 'openai-codex';
    const resolution = await this.models.getAuth(provider, { signal });
    const credential = await this.credStore.read(provider);
    if (!credential?.accountId || credential.type !== 'oauth' || !credential.access ||
        resolution?.source !== 'OAuth' || resolution.auth?.apiKey !== credential.access) return { ok: false };

    signal.throwIfAborted();
    const models = await fetchCodexModels(credential, this.models.getModels(provider), signal);
    const current = await this.credStore.read(provider);
    signal.throwIfAborted();
    if (current?.accountId !== credential.accountId || this.shuttingDown || this.isReadOnly() || this.isIsolated()) {
      return { ok: false };
    }
    this.codexCatalog = { accountId: credential.accountId, models };
    return { ok: true };
  }

  async currentCodexModels() {
    if (!this.codexCatalog) return null;
    const current = await this.credStore.read('openai-codex');
    return current?.accountId && current.accountId === this.codexCatalog?.accountId ? this.codexCatalog.models : null;
  }

  /**
   * 获取支持的 OAuth 已有订阅提供商列表及当前连接状态
   */
  async getStatusSnapshot() {
    await this.ensureInitialized();
    const storedList = await this.credStore.list();
    const storedSet = new Set(storedList.map((c) => c.providerId));

    const catalog = await this.currentCodexModels();
    const featuredOAuth = [
      { id: 'openai-codex', label: 'OpenAI Codex (ChatGPT Plus/Pro 订阅)' },
      { id: 'openai', label: 'OpenAI (Sign in with ChatGPT)', recommendedModel: 'gpt-5' },
      { id: 'anthropic', label: 'Anthropic Claude (Pro/Max 订阅)', recommendedModel: 'claude-sonnet-4-5' },
      { id: 'github-copilot', label: 'GitHub Copilot 订阅', recommendedModel: 'gpt-4o' },
      { id: 'openrouter', label: 'OpenRouter OAuth', recommendedModel: '' }
    ];

    const providers = featuredOAuth.map((item) => {
      const p = this.models.getProvider(item.id);
      const codex = item.id === 'openai-codex';
      const builtins = p ? this.models.getModels(item.id) : [];
      const source = codex ? (catalog || builtins) : builtins.slice(0, 12);
      const modelList = source.map(m => ({ id: m.id, name: m.name || m.id }));
      return {
        ...item,
        ...(codex ? { recommendedModel: modelList[0]?.id || '', fromSubscription: Boolean(catalog) } : {}),
        available: Boolean(p && p.auth?.oauth),
        connected: storedSet.has(item.id),
        models: modelList
      };
    });

    const aiCfg = this.store.settings.ai;
    const isolated = this.isIsolated();
    if (isolated && (process.env.SILICONFLOW_API_KEY || process.env.DASHSCOPE_API_KEY)) {
      recordIsolationAudit(this.envConfig, 'account-blocked', 'env-asr-apikey-ignored');
    }
    const isCustomConfigured = !isolated && aiCfg.mode === 'custom-openai' && Boolean(aiCfg.customBaseUrl && aiCfg.customModel);
    const activeConnected = isolated
      ? false
      : (aiCfg.mode === 'custom-openai' ? isCustomConfigured : storedSet.has(aiCfg.provider));

    return {
      mode: aiCfg.mode,
      activeProvider: aiCfg.provider,
      activeModelId: aiCfg.modelId,
      autoSummarize: aiCfg.autoSummarize,
      proxyUrl: isolated ? '' : sanitizePublicUrl(aiCfg.proxyUrl),
      hasAsrKey: isolated
        ? false
        : Boolean(aiCfg.asrApiKey || process.env.SILICONFLOW_API_KEY || process.env.DASHSCOPE_API_KEY),
      asrProvider: aiCfg.asrProvider || 'siliconflow',
      customBaseUrl: isolated ? '' : sanitizePublicUrl(aiCfg.customBaseUrl),
      customModel: isolated ? '' : aiCfg.customModel,
      hasCustomKey: isolated ? false : Boolean(aiCfg.customApiKey),
      connected: activeConnected,
      isolatedMode: isolated,
      providers,
      loginInProgress: Boolean(this.activeLogin)
    };
  }

  /**
   * 启动已有产品的 OAuth 登录流（如 openai-codex），自动唤起系统浏览器并支持手动回调码兜底
   */
  async startOAuthLogin(providerId = 'openai-codex', preferredMethod = 'browser') {
    this.assertWritable();
    if (this.isIsolated()) {
      recordIsolationAudit(this.envConfig, 'account-blocked', 'ai-oauth-login-blocked', {
        providerId,
        preferredMethod
      });
      const msg = '[隔离环境保护] 当前为开发/测试隔离环境，已禁止启动真实 OAuth 登录与外部浏览器授权';
      this.onProgress({ type: 'oauth-status', status: 'error', providerId, message: msg });
      throw new Error(msg);
    }
    await this.ensureInitialized();
    this.assertWritable();
    this.cancelActiveLogin();

    const provider = this.models.getProvider(providerId);
    if (!provider || !provider.auth?.oauth) {
      throw new Error(`提供商 ${providerId} 不支持 OAuth 订阅登录`);
    }

    const abortCtrl = new AbortController();
    let resolveManualCode = null;
    let rejectManualCode = null;

    this.activeLogin = {
      providerId,
      abortCtrl,
      submitCode: (codeStr) => {
        if (resolveManualCode) {
          resolveManualCode(String(codeStr || '').trim());
          resolveManualCode = null;
        }
      }
    };

    this.onProgress({ type: 'oauth-status', status: 'starting', providerId, message: '正在准备 OAuth 授权连接…' });

    try {
      const installId = this.store.settings.installId || crypto.randomUUID();
      if (!this.store.settings.installId) {
        this.store.updateSettings({ installId });
      }

      await this.models.login(
        providerId,
        'oauth',
        {
          signal: abortCtrl.signal,
          prompt: async (p) => {
            this.assertWritable();
            if (p.type === 'select') {
              const found = p.options.find((o) => o.id === preferredMethod) || p.options[0];
              return found ? found.id : '';
            }
            if (p.type === 'manual_code' || p.type === 'text' || p.type === 'secret') {
              this.onProgress({
                type: 'oauth-prompt',
                providerId,
                promptType: p.type,
                message: redactSensitiveText(p.message || '请在弹出的浏览器中完成登录；若浏览器未自动跳回，请粘贴回调网址或授权码：')
              });
              return await new Promise((resolve, reject) => {
                resolveManualCode = resolve;
                rejectManualCode = reject;
                if (p.signal) {
                  p.signal.addEventListener('abort', () => {
                    resolveManualCode = null;
                    reject(new Error('Callback resolved automatically'));
                  }, { once: true });
                }
              });
            }
            return '';
          },
          notify: (event) => {
            this.assertWritable();
            if (event.type === 'auth_url') {
              this.openExternalUrl(event.url);
              this.onProgress({
                type: 'oauth-url',
                providerId,
                url: event.url,
                message: '已在浏览器打开登录页，完成授权后将自动连接'
              });
            } else if (event.type === 'device_code') {
              if (event.verificationUri) this.openExternalUrl(event.verificationUri);
              this.onProgress({
                type: 'oauth-device-code',
                providerId,
                userCode: event.userCode,
                verificationUri: event.verificationUri,
                message: `请在浏览器输入设备验证码：${event.userCode}`
              });
            } else if (event.type === 'info' || event.type === 'progress') {
              this.onProgress({
                type: 'oauth-info',
                providerId,
                message: redactSensitiveText(event.message)
              });
            }
          }
        },
        { getDeviceId: () => installId }
      );

      this.assertWritable();

      if (providerId === 'openai-codex') this.clearCodexCatalog();
      // 登录成功后自动将该 provider 设为当前默认 AI 提供商
      this.store.updateSettings({
        ai: { mode: 'pi-oauth', provider: providerId }
      });
      this.onProgress({ type: 'oauth-status', status: 'connected', providerId, message: `已成功连接 ${provider.name}！` });
      this.onChanged('oauth-connected');
      return { ok: true, providerId };
    } catch (err) {
      const msg = '登录未完成，请重试或检查网络与代理设置';
      this.onProgress({ type: 'oauth-status', status: 'error', providerId, message: msg });
      const publicError = new Error(msg);
      publicError.code = 'AI_OAUTH_LOGIN_FAILED';
      throw publicError;
    } finally {
      this.activeLogin = null;
      if (rejectManualCode) rejectManualCode = null;
    }
  }

  submitManualOAuthCode(code) {
    this.assertWritable();
    if (this.isIsolated()) {
      recordIsolationAudit(this.envConfig, 'account-blocked', 'ai-oauth-code-submit-blocked');
      return false;
    }
    if (this.activeLogin && this.activeLogin.submitCode) {
      this.activeLogin.submitCode(code);
      return true;
    }
    return false;
  }

  cancelActiveLogin() {
    if (this.isIsolated() && this.activeLogin) {
      recordIsolationAudit(this.envConfig, 'account-blocked', 'ai-oauth-cancel-isolated');
    }
    if (this.activeLogin) {
      try { this.activeLogin.abortCtrl.abort(); } catch {}
      this.activeLogin = null;
    }
  }

  async logoutProvider(providerId) {
    this.assertWritable();
    if (this.isIsolated()) {
      recordIsolationAudit(this.envConfig, 'account-blocked', 'ai-oauth-logout-blocked', { providerId });
      return { ok: true, isolatedMock: true };
    }
    await this.ensureInitialized();
    this.assertWritable();
    if (providerId === 'openai-codex') this.clearCodexCatalog();
    await this.models.logout(providerId);
    this.onChanged('oauth-logout');
    return { ok: true };
  }

  /**
   * 判断任务是否属于长视频（>15 分钟）或之前曾因超时失败过的低优先级队列项
   */
  isLowPriorityVideoTask(taskId) {
    const task = this.store?.tasks?.find((t) => t.id === taskId);
    if (!task) return false;
    const durSec = Number(task.durationSec) > 0
      ? Number(task.durationSec)
      : parseDurationLabelToSec(task.duration);
    if (durSec > TRANSCRIPTION_POLICY.lowPriorityDurationSec) return true;
    const summaryStr = String(task.summary || '');
    if (!task.transcript && /超时|timeout/i.test(summaryStr) && (task.aiStatus === 'error' || /抽离视频人声转文字超时|长时间无进度响应/.test(summaryStr))) {
      return true;
    }
    return false;
  }

  /**
   * 将待总结任务排入异步串行队列：
   * 批量或自动入队时，短视频/常规任务优先，超 15 分钟长视频或曾超时失败的任务自动排在当前普通短视频后面防堵队；
   * 单条用户手动点「AI 深度展开」仍尊重直接入队不降权。
   */
  enqueueSummarize(ids, opts = { deep: false }) {
    this.assertWritable();
    if (this.shuttingDown) return;
    const safeOpts = opts && typeof opts === 'object' ? opts : {};
    const arr = Array.isArray(ids) ? ids : [ids];
    const isSingleManualDeep = arr.length === 1 && Boolean(safeOpts.deep);

    for (const id of arr) {
      const receipt = this.store.tasks.find(t => t.id === id)?.ingestSummary;
      if (receipt === 'pending' && (!isSingleManualDeep || this.activeTaskId === id)) continue;
      if (receipt === 'queued' && !safeOpts.ingestClaim && !isSingleManualDeep) continue;
      if (safeOpts.startupRetry) {
        const task = this.store.tasks.find(t => t.id === id);
        if (this.activeTaskId === id || !canResumeTask(task, safeOpts.startupRetry())) continue;
      }
      const existing = this.queue.find((q) => q.id === id);
      if (existing) {
        if (!safeOpts.startupRetry) delete existing.startupRetry;
        if (isSingleManualDeep) {
          existing.deep = true;
          existing.lowPriority = false;
        }
        continue;
      }
      const lowPriority = isSingleManualDeep ? false : this.isLowPriorityVideoTask(id);
      this.queue.push({ id, deep: Boolean(safeOpts.deep), lowPriority, startupRetry: safeOpts.startupRetry, ingestClaim: safeOpts.ingestClaim });
    }

    if (this.queue.length > 1) {
      this.queue.sort((a, b) => Number(Boolean(a.lowPriority)) - Number(Boolean(b.lowPriority)));
    }
    void this.drainQueue().catch(() => {
      this.queue = [];
      this.running = false;
    });
  }

  async drainQueue() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length > 0) {
        if (this.isReadOnly() || this.shuttingDown) {
          this.queue = [];
          return;
        }
        const job = this.queue.shift();
        this.activeTaskId = job.id;
        await this.summarizeOneTask(job.id, job).then(
          (res) => {
            if (!this.shuttingDown) {
              this._inFlightClaimedRetries.delete(job.id);
            }
            return res;
          },
          (err) => {
            if (err?.code === 'STORE_READ_ONLY' || this.isReadOnly()) {
              this._inFlightClaimedRetries.delete(job.id);
              this.queue = [];
              return;
            }
            if (this.shuttingDown || err?.code === 'TRANSCRIPTION_ABORTED_BY_SHUTDOWN' || err?.abortedByShutdown) {
              // 软件退出主动停机中断：保持磁盘原有的 summarizing 状态不误写为 error，并确保退还尚未产出文稿的暂扣补试次数
              this._refundClaimedRetriesSync();
              this.queue = [];
              return;
            }
            this._inFlightClaimedRetries.delete(job.id);
            try {
              this.store.applyAiSummaryResult(job.id, {
                aiStatus: 'error',
                summary: `AI 总结暂未完成：${publicAiErrorMessage(err, this.store.settings?.ai)}`,
                transcriptionErrorCode: err?.retryable === true ? err?.code : ''
              });
              this.onChanged('ai-error');
            } catch {
              this.queue = [];
            }
          }
        );
      }
    } finally {
      this.activeTaskId = null;
      this.running = false;
    }
  }

  /**
   * 对单条视频、图文笔记、本地文件、图片或长文本执行内部解析与流式总结
   */
  async summarizeOneTask(taskId, jobOpts = {}) {
    const { deep = false, startupRetry, ingestClaim } = jobOpts;
    if (this.shuttingDown) throw createEngineShutdownError();
    this.assertWritable();
    let task = this.store.tasks.find((t) => t.id === taskId);
    if (!task) return null;

    if (ingestClaim && (task.ingestSummary !== 'queued' || task.done)) return null;
    // 排队期间可以完成任务或关闭自动总结。仅真正开始时才消耗一次补试机会。
    if (startupRetry && !canResumeTask(task, startupRetry())) return null;
    const start = { aiStatus: 'summarizing' };
    if (startupRetry && task.kind === 'video' && !task.transcript) {
      start.transcriptionAutoRetryCount = 1;
      jobOpts._claimedStartupRetry = true;
      this._inFlightClaimedRetries.add(taskId);
    } else if (deep) {
      start.transcriptionAutoRetryCount = 0;
    }
    this.store.applyAiSummaryResult(taskId, start);
    this.onChanged('ai-start');

    // Step 1: 内容预处理（提取真实视频人声逐字稿 / 解析抖音图文高清原图 / 读取本地文件）
    const aiCfg = this.store.settings.ai;
    let sourceText = task.rawText || '';
    let transcriptText = task.transcript || '';
    let discoveredTitle = '';
    let discoveredAuthor = '';
    let discoveredVideoId = '';
    let discoveredKind = '';
    let discoveredDuration = '';
    let discoveredDurationSec = 0;
    let discoveredImageUrls = [];
    let isImagePostDetected = task.kind === 'note';

    if (task.filePath && !sourceText) {
      const readChk = checkReadableResourceInEnv(task.filePath, this.envConfig, {
        context: 'ai-summarize-read-filepath'
      });
      if (readChk.allowed && fs.existsSync(task.filePath)) {
        const ext = path.extname(task.filePath).toLowerCase();
        if (['.txt', '.md', '.json', '.csv', '.log', '.html', '.js', '.ts', '.py'].includes(ext)) {
          sourceText = fs.readFileSync(task.filePath, 'utf8').slice(0, 24000);
        }
      }
    }

    const existingImagesCount = Array.isArray(task.imageUrls) && task.imageUrls.length > 0
      ? task.imageUrls.length
      : (task.imageUrl ? 1 : 0);

    // 视频任务，或尚未下载到本地图片的图文链接任务，调用解析器
    const needMediaResolve =
      (task.kind === 'video' || (task.kind === 'note' && existingImagesCount === 0)) &&
      Boolean(task.videoUrl || task.videoId);

    if (needMediaResolve) {
      if (task.kind === 'video' && !transcriptText) {
        const existingMatch = sourceText.match(/视频(?:口播全文|真实人声逐字稿)：\s*([\s\S]+)/);
        if (existingMatch && existingMatch[1].trim().length >= 15) {
          transcriptText = existingMatch[1].trim();
        }
      }

      // 1a. 若是本人发布的抖音视频作品，可零延迟读取官方文稿
      if (task.kind === 'video' && !transcriptText && task.videoId) {
        this.assertWritable();
        const cliRes = await fetchDouyinVideoTextByItemId(task.videoId, this.envConfig);
        if (this.shuttingDown) throw createEngineShutdownError();
        if (cliRes && cliRes.text) {
          transcriptText = cliRes.text;
          if (cliRes.title) discoveredTitle = cliRes.title;
        }
      }

      // 1b. 免登录解析分享链接：若为图文贴则免 ASR Key 直接保存最多 6 张原图；若为视频则抽人声转逐字稿
      if (!transcriptText) {
        if (this.shuttingDown) throw createEngineShutdownError();
        this.assertWritable();
        const targetVideoUrl = task.videoUrl || (
          task.kind === 'note'
            ? `https://www.douyin.com/note/${task.videoId}`
            : `https://www.iesdouyin.com/share/video/${task.videoId}/`
        );
        const transcriberFn = this.mockTranscriber || extractRealVideoTranscript;
        const realRes = await transcriberFn(
          targetVideoUrl,
          this.isIsolated() ? { ...aiCfg, asrApiKey: '' } : aiCfg,
          (stepMsg) => {
            this.onProgress({ type: 'summary-stream', taskId, partialText: stepMsg });
          },
          { imagesDir: this.store.imagesDir, envConfig: this.envConfig }
        );
        if (this.shuttingDown) throw createEngineShutdownError();
        this.assertWritable();

        if (realRes.videoId) discoveredVideoId = realRes.videoId;
        if (realRes.title) discoveredTitle = realRes.title;
        if (realRes.author) {
          discoveredAuthor = realRes.author.startsWith('@') ? realRes.author : `@${realRes.author}`;
        }
        const parsedDurSec = Number(realRes.durationSec) > 0 ? Math.round(Number(realRes.durationSec)) : 0;
        if (!realRes.isImagePost && parsedDurSec > 0) {
          discoveredDurationSec = parsedDurSec;
          if (isGenericOrDateDuration(task?.duration)) {
            discoveredDuration = formatDurationSec(parsedDurSec);
          }
        }

        const isPlaceholderTitle = !task.title
          || /^(?:新传入视频待总结|新传入图文待总结|待总结的视频|视频\s*\d+|抖音收藏\s*\d+|抖音视频\s*\d+)$/.test(task.title);
        const shouldUpdateAuthor = discoveredAuthor
          && (!task.author || ['视频链接', 'Agent 推送', '@抖音创作者'].includes(task.author));

        if (realRes.isImagePost) {
          isImagePostDetected = true;
          discoveredKind = 'note';
          discoveredImageUrls = Array.isArray(realRes.imageUrls) ? realRes.imageUrls : [];
          const totalCount = realRes.imageCount || discoveredImageUrls.length || 1;
          discoveredDuration = `图文 ${totalCount}张`;
          if (realRes.rawDesc && !sourceText.includes(realRes.rawDesc)) {
            sourceText = [sourceText, `原帖图文配文：${realRes.rawDesc}`].filter(Boolean).join('\n\n');
          }

          // 先立即持久化回写图文元数据与本地图片，确保即使后续未登录 AI 也能在详情页看高清多图且具备 19 位 videoId 防重
          this.store.applyAiSummaryResult(taskId, {
            videoId: discoveredVideoId || task.videoId || undefined,
            kind: 'note',
            duration: discoveredDuration,
            imageUrls: discoveredImageUrls.length > 0 ? discoveredImageUrls : undefined,
            title: isPlaceholderTitle && discoveredTitle ? discoveredTitle : undefined,
            author: shouldUpdateAuthor ? discoveredAuthor : undefined,
            rawText: sourceText || undefined,
            aiStatus: 'summarizing'
          });
          task = this.store.tasks.find((t) => t.id === taskId) || task;
          this.onChanged('ai-note-hydrated');
        } else {
          if (realRes.transcript) {
            transcriptText = realRes.transcript.trim();
          }

          // 未配置语音转写密钥或视频无人声时，如实提示并回写已识别的 videoId，不根据标题猜测视频内容
          if (realRes.missingAsrKey) {
            const halted = this.store.applyAiSummaryResult(taskId, {
              videoId: discoveredVideoId || task.videoId || undefined,
              duration: discoveredDuration || undefined,
              durationSec: discoveredDurationSec || undefined,
              title: isPlaceholderTitle && discoveredTitle ? discoveredTitle : task.title,
              author: shouldUpdateAuthor ? discoveredAuthor : undefined,
              aiStatus: 'error',
              summary: '请先在左上角「AI 引擎」填写硅基流动语音识别 API Key，再点右上角「✦ AI 深度展开」。视频音频会发送至语音服务，费用以服务商为准。',
              transcriptionErrorCode: realRes.errorCode || '',
              points: []
            });
            this.onChanged('ai-need-asr');
            return halted;
          }

          if (!transcriptText || transcriptText.length < 8) {
            const noVoice = this.store.applyAiSummaryResult(taskId, {
              videoId: discoveredVideoId || task.videoId || undefined,
              duration: discoveredDuration || undefined,
              durationSec: discoveredDurationSec || undefined,
              title: isPlaceholderTitle && discoveredTitle ? discoveredTitle : task.title,
              author: shouldUpdateAuthor ? discoveredAuthor : undefined,
              aiStatus: 'error',
              summary: realRes.reason || '该视频未检测到有效人声口播（可能是纯背景音乐），未进行凭标题猜测；可点击右上角打开原视频查看。',
              transcriptionErrorCode: realRes.errorCode || '',
              points: []
            });
            this.onChanged('ai-no-voice');
            return noVoice;
          }
        }
      }

      if (!isImagePostDetected && transcriptText && !sourceText.includes('视频真实人声逐字稿：')) {
        sourceText = [
          sourceText.replace(/视频口播全文：[\s\S]*$/, '').trim(),
          `视频真实人声逐字稿：\n${transcriptText}`
        ].filter(Boolean).join('\n\n');
      }

      // 逐字稿一旦获取成功，立即先行持久化落盘，防止后续大模型总结阶段因网络波动或软件退出导致长视频白跑重听
      if (!isImagePostDetected && transcriptText && transcriptText.length >= 8 && task.transcript !== transcriptText) {
        const prePlaceholderTitle = !task.title
          || /^(?:新传入视频待总结|新传入图文待总结|待总结的视频|视频\s*\d+|抖音收藏\s*\d+|抖音视频\s*\d+)$/.test(task.title);
        const preUpdateAuthor = discoveredAuthor
          && (!task.author || ['视频链接', 'Agent 推送', '@抖音创作者'].includes(task.author));
        this.store.applyAiSummaryResult(taskId, {
          videoId: discoveredVideoId || task.videoId || undefined,
          duration: discoveredDuration || undefined,
          durationSec: discoveredDurationSec || undefined,
          title: prePlaceholderTitle && discoveredTitle ? discoveredTitle : undefined,
          author: preUpdateAuthor ? discoveredAuthor : undefined,
          rawText: sourceText || undefined,
          transcript: transcriptText,
          aiStatus: 'summarizing'
        });
        this._inFlightClaimedRetries.delete(taskId);
        task = this.store.tasks.find((t) => t.id === taskId) || task;
        this.onChanged('ai-transcript-hydrated');
      }
    }

    task = this.store.tasks.find((t) => t.id === taskId) || task;
    const imageBlocks = readTaskImageBlocks(task, 6, this.envConfig);
    const isImageNoteTask = task.kind === 'note' || isImagePostDetected;

    const isPlaceholderTitleFinal = !task.title
      || /^(?:新传入视频待总结|新传入图文待总结|待总结的视频|视频\s*\d+|抖音收藏\s*\d+|抖音视频\s*\d+)$/.test(task.title);

    if (isImageNoteTask && imageBlocks.length === 0) {
      const noImages = this.store.applyAiSummaryResult(taskId, {
        videoId: discoveredVideoId || task.videoId || undefined,
        kind: 'note',
        duration: discoveredDuration || task.duration || '图文',
        aiStatus: 'error',
        summary: '未能获取到该图文作品的兼容格式图片，未进行凭标题猜测；可点击右上角「查看原图文」直接浏览。',
        points: []
      });
      this.onChanged('ai-no-images');
      return noImages;
    }

    const maxDirectChars = TRANSCRIPTION_POLICY.directSummaryMaxChars;
    let effectiveTranscriptBody = '';
    if (!isImageNoteTask && transcriptText) {
      if (transcriptText.length <= maxDirectChars) {
        effectiveTranscriptBody = `【视频真实人声逐字稿（请严格依据此真实口播内容提炼核心结论与要点，禁止脱离原话凭空编造）】：\n${transcriptText}`;
      } else {
        // 超出单次直出字数时，按统一策略逐段提炼再汇总。
        const chunks = splitTranscriptIntoChunks(transcriptText);
        const chunkSummaries = [];
        const chunkSystemPrompt =
          '你是一位严谨的长视频文稿分段提炼助手。请忠实阅读当前这一段视频真实口播逐字稿，用精炼要点保留本段出现的所有核心论点、关键方法、重要数据与结论（严禁脱离原文编造，250-450字纯文本即可）。';
        for (let idx = 0; idx < chunks.length; idx++) {
          this.assertWritable();
          this.onProgress({
            type: 'summary-stream',
            taskId,
            partialText: `超长视频文稿共分 ${chunks.length} 段，正在完整阅读第 ${idx + 1}/${chunks.length} 段…`
          });
          const chunkUserPrompt = [
            !isPlaceholderTitleFinal ? `视频标题：${task.title}` : (discoveredTitle ? `页面标题：${discoveredTitle}` : ''),
            `【第 ${idx + 1}/${chunks.length} 段真实口播逐字稿】：\n${chunks[idx]}`
          ].filter(Boolean).join('\n\n');
          const segRes = await this._completeWithActiveModel({
            taskId,
            systemPrompt: chunkSystemPrompt,
            userPromptText: chunkUserPrompt,
            imageBlocks: [],
            aiCfg,
            deep,
            phase: 'chunk',
            chunkIndex: idx,
            chunkCount: chunks.length,
            streamToUi: false
          });
          const cleanChunkBody = extractValidChunkText(segRes.rawOutput, idx, chunks.length);
          chunkSummaries.push(`【第 ${idx + 1}/${chunks.length} 段核心内容】：\n${cleanChunkBody}`);
        }
        effectiveTranscriptBody = `【超长视频全篇分段阅读汇总（共 ${chunks.length} 段，完整覆盖开头至结尾全部口播内容，请综合全篇提炼核心结论与要点）】：\n${chunkSummaries.join('\n\n')}`;
      }
    }

    const contextPieces = isImageNoteTask
      ? [
          !isPlaceholderTitleFinal ? `原图文标题：${task.title}` : '',
          discoveredTitle ? `页面标题：${discoveredTitle}` : '',
          (discoveredAuthor || task.author) ? `创作者：${discoveredAuthor || task.author}` : '',
          sourceText ? `原帖配文与标签：\n${sourceText.slice(0, 8000)}` : '',
          `【已附上该图文作品共 ${imageBlocks.length} 张高清原图，请逐张仔细阅读图片中的全部文字、清单、图表与视觉细节，结合原帖配文提炼核心结论与要点；严禁脱离图片真实内容凭标题臆造】`
        ].filter(Boolean).join('\n\n')
      : [
          !isPlaceholderTitleFinal ? `原视频/任务标题：${task.title}` : '',
          discoveredTitle ? `页面标题：${discoveredTitle}` : '',
          (discoveredAuthor || task.author) ? `创作者：${discoveredAuthor || task.author}` : '',
          effectiveTranscriptBody || (sourceText ? `完整素材内容：\n${sourceText.slice(0, maxDirectChars)}` : '')
        ].filter(Boolean).join('\n\n');

    let systemPrompt;
    if (isImageNoteTask) {
      systemPrompt = deep
        ? '你是一位极简高效的待办知识转化与多模态识图专家。请仔细查看用户附上的全部图文笔记图片（逐张识别图中文字、步骤清单、对比表格与核心视觉信息）并结合原帖配文，深入提炼图文中真正表达的核心结论、结构化方法与可执行细节（严禁脱离图片真实内容凭空编造），仅输出合法的 JSON 对象（禁止输出多余解释），格式为：{"title":"清晰待办标题(18字内，去除#标签)","category":"4字分类(如AI实践/求职面试/财税合规/职场沟通/效率方法)","summary":"图文核心结论概要(50-95字)","points":["核心结论/要点1","关键方法/清单2","关键方法/细节3","补充细节或避坑4","可落地的下一步动作5"]}'
        : '你是一位极简高效的待办知识转化与多模态识图专家。请仔细查看用户附上的全部图文笔记图片（逐张识别图中文字、清单、图表与关键信息）并结合原帖配文，忠实提炼图文中真正表达的核心结论与干货要点（严禁脱离图片真实内容凭空编造），仅输出合法的 JSON 对象（禁止输出多余解释），格式为：{"title":"清晰待办标题(18字内，去除#标签)","category":"4字分类(如AI实践/求职面试/财税合规/职场沟通/效率方法)","summary":"一句话核心结论概要(40-80字)","points":["图文核心要点1","图文核心要点2","可执行参考动作3"]}';
    } else {
      systemPrompt = deep
        ? '你是一位极简高效的待办知识转化专家。请严格依据用户提供的【视频真实人声逐字稿】或文档正文，深入提炼视频里真正讲清的核心结论、关键论据与可执行方法（严禁脱离文稿凭标题猜测；口音造成的个别同音别字请结合上下文自动纠正为准确术语），仅输出合法的 JSON 对象（禁止输出多余解释），格式为：{"title":"清晰待办标题(18字内，去除#标签)","category":"4字分类(如AI实践/求职面试/财税合规/职场沟通/效率方法)","summary":"视频核心结论概要(50-95字)","points":["核心结论/论点1","关键方法/依据2","关键方法/依据3","避坑细节4","可落地的下一步动作5"]}'
        : '你是一位极简高效的待办知识转化专家。请严格依据用户提供的【视频真实人声逐字稿】或文本正文，忠实提炼视频内部真正讲的核心结论与干货要点（严禁脱离文稿凭标题猜测；口音造成的个别同音别字请结合上下文自动纠正为准确术语），仅输出合法的 JSON 对象（禁止输出多余解释），格式为：{"title":"清晰待办标题(18字内，去除#标签)","category":"4字分类(如AI实践/求职面试/财税合规/职场沟通/效率方法)","summary":"一句话核心结论概要(40-80字)","points":["视频核心要点1","视频核心要点2","可执行参考动作3"]}';
    }

    const userPromptText = contextPieces || `请总结此任务：${task.title}`;

    this.onProgress({
      type: 'summary-stream',
      taskId,
      partialText: isImageNoteTask
        ? `已准备 ${imageBlocks.length} 张高清图片，正在交由多模态 AI 识图提炼要点…`
        : '已获取完整原话文稿，正在交由内部 AI 提炼要点…'
    });
    const { rawOutput, modelUsedLabel } = await this._completeWithActiveModel({
      taskId,
      systemPrompt,
      userPromptText,
      imageBlocks,
      aiCfg,
      deep,
      discoveredTitle,
      task,
      phase: 'final',
      streamToUi: true
    });

    const parsed = parseStructuredSummary(rawOutput, discoveredTitle || task.title);
    if (this.shuttingDown) throw createEngineShutdownError();
    this.assertWritable();
    const cleanSummary = String(parsed.summary || '').trim();
    if (!cleanSummary) {
      throw new Error('大模型未返回有效的结构化总结正文');
    }
    const shouldReplaceAuthor = discoveredAuthor
      && (!task.author || ['视频链接', 'Agent 推送', '@抖音创作者'].includes(task.author));
    const updated = this.store.applyAiSummaryResult(taskId, {
      videoId: discoveredVideoId || task.videoId || undefined,
      kind: discoveredKind || undefined,
      duration: discoveredDuration || undefined,
      durationSec: discoveredDurationSec || undefined,
      imageUrls: discoveredImageUrls.length > 0 ? discoveredImageUrls : undefined,
      title: isPlaceholderTitleFinal ? (parsed.title || discoveredTitle || task.title) : task.title,
      author: shouldReplaceAuthor ? discoveredAuthor : undefined,
      category: parsed.category || task.category,
      summary: cleanSummary,
      points: Array.isArray(parsed.points) ? parsed.points : [],
      rawText: sourceText || task.rawText,
      transcript: transcriptText || task.transcript,
      aiStatus: 'ready',
      aiModelUsed: modelUsedLabel
    });

    this.onChanged('ai-complete');
    return updated;
  }

  async _completeWithActiveModel({
    taskId,
    systemPrompt,
    userPromptText,
    imageBlocks = [],
    aiCfg,
    deep = false,
    discoveredTitle = '',
    task = null,
    phase = 'final',
    chunkIndex = 0,
    chunkCount = 1,
    streamToUi = true
  }) {
    if (this.shuttingDown) throw createEngineShutdownError();
    const ensureNonEmptyCompletion = (completion) => {
      if (this.shuttingDown) throw createEngineShutdownError();
      const rawText = String(completion?.rawOutput ?? '');
      if (!rawText.trim()) {
        throw new Error(
          phase === 'chunk'
            ? `大模型分段提炼（第 ${chunkIndex + 1}/${chunkCount} 段）返回内容为空`
            : '大模型返回总结内容为空'
        );
      }
      return {
        rawOutput: rawText,
        modelUsedLabel: completion?.modelUsedLabel || ''
      };
    };

    if (this.mockLlmCompleter) {
      this.assertWritable();
      return ensureNonEmptyCompletion(await this.mockLlmCompleter({
        taskId,
        systemPrompt,
        userPromptText,
        imageBlocks,
        deep,
        phase,
        chunkIndex,
        chunkCount
      }));
    }
    if (this.isIsolated()) {
      recordIsolationAudit(this.envConfig, 'network-blocked', 'ai-llm-completion-blocked', {
        taskId,
        mode: aiCfg.mode,
        provider: aiCfg.provider,
        phase,
        hasResidualCustomKey: Boolean(aiCfg.customApiKey)
      });
      if (phase === 'chunk') {
        const snippetHead = String(userPromptText || '').slice(0, 80).replace(/\s+/g, ' ');
        const snippetTail = String(userPromptText || '').slice(-80).replace(/\s+/g, ' ');
        return ensureNonEmptyCompletion({
          modelUsedLabel: 'isolated-mock/offline-summarizer',
          rawOutput: `第${chunkIndex + 1}段提炼：首部[${snippetHead}] 尾部[${snippetTail}]`
        });
      }
      return ensureNonEmptyCompletion({
        modelUsedLabel: 'isolated-mock/offline-summarizer',
        rawOutput: JSON.stringify({
          title: (discoveredTitle || task?.title || '隔离模拟任务').slice(0, 18),
          category: task?.category || '离线验证',
          summary: '【隔离环境离线模拟总结】已完成本地业务链路验证，全程未发起任何外部大模型请求，也未使用任何真实账号凭据。',
          points: [
            '环境隔离：未读取真实授权令牌与环境变量密钥',
            '网络隔离：外部视频解析与大模型流式接口均在本地模拟完成',
            deep ? '深度展开验证：5条模拟结构化拆解分支正常生效' : '常规总结验证：结构化 JSON 解析与落盘链路正常'
          ]
        })
      });
    }

    if (aiCfg.mode === 'custom-openai' && aiCfg.customBaseUrl && aiCfg.customModel) {
      this.assertWritable();
      const rawOutput = await this.callCustomOpenAI(systemPrompt, userPromptText, imageBlocks, aiCfg);
      return ensureNonEmptyCompletion({ rawOutput, modelUsedLabel: aiCfg.customModel });
    }

    this.assertWritable();
    await this.ensureInitialized();
    const providerId = aiCfg.provider || 'openai-codex';
    const authCheck = await this.models.getAuth(providerId).catch(() => undefined);
    if (!authCheck) {
      throw new Error(`尚未连接 ${providerId}，请点击右上角「AI 引擎」完成一键 OAuth 登录`);
    }

    const codex = providerId === 'openai-codex';
    const builtins = this.models.getModels(providerId);
    let catalog = codex ? await this.currentCodexModels() : null;
    if (codex && (!catalog || this.codexRefresh)) {
      // 冷启动时，新型号可能尚未写入 SDK。重新确认本账号，不能偷偷换成旧型号。
      await this.refreshCodexModels();
      catalog = await this.currentCodexModels();
    }
    const providerModels = catalog || builtins;
    if (!providerModels?.length) {
      if (codex && catalog) throw new Error('当前订阅暂无可用的对话模型，请到「AI 引擎」刷新模型后重试');
      throw new Error(`提供商 ${providerId} 下未找到可用对话模型`);
    }

    let chosen = null;
    if (aiCfg.modelId) {
      chosen = codex ? providerModels.find(m => m.id === aiCfg.modelId) : this.models.getModel(providerId, aiCfg.modelId);
    }
    const needVision = imageBlocks.length > 0;
    const supportsVision = (m) => m && (!Array.isArray(m.input) || m.input.includes('image'));
    if (codex && aiCfg.modelId && !chosen) {
      throw new Error(catalog
        ? '当前订阅的模型列表未包含所选型号，请在「AI 引擎」中重新选择模型'
        : '暂时无法确认所选模型，请在「AI 引擎」中刷新模型后重试');
    }
    if (codex && needVision && chosen && !supportsVision(chosen)) {
      throw new Error('所选 Codex 模型不支持图片，请在「AI 引擎」中重新选择支持图片的模型');
    }

    if (needVision && chosen && !supportsVision(chosen)) {
      // 图文/图片任务下，若用户指定的模型为纯文本模型，优先自动切换至该提供商下支持视觉的多模态模型
      const visionFallback = providerModels.filter(supportsVision);
      if (visionFallback.length > 0) {
        chosen = visionFallback.find((m) => /codex/i.test(m.id))
          || visionFallback.find((m) => /sonnet|gpt-5|gpt-4o/i.test(m.id))
          || visionFallback[0];
      } else {
        throw new Error(`当前提供商 ${providerId} 下的模型不支持图片识别，请在「AI 引擎」中切换为支持多模态的模型后再试`);
      }
    }

    if (!chosen) {
      const candidates = needVision
        ? providerModels.filter(supportsVision)
        : providerModels;
      if (needVision && candidates.length === 0) {
        throw new Error(`当前提供商 ${providerId} 下的模型不支持图片识别，请在「AI 引擎」中切换为支持多模态的模型后再试`);
      }
      const pool = candidates.length > 0 ? candidates : providerModels;
      chosen = codex ? pool[0] : (pool.find(m => /codex/i.test(m.id))
        || pool.find(m => /sonnet|gpt-5|gpt-4o/i.test(m.id))
        || pool[0]);
    }
    const modelUsedLabel = `${providerId}/${chosen.id}`;

    const userContent = [{ type: 'text', text: userPromptText }];
    if (needVision && supportsVision(chosen)) {
      for (const blk of imageBlocks) {
        userContent.push(blk);
      }
    }

    this.assertWritable();
    if (this.shuttingDown || this.isIsolated()) throw createEngineShutdownError();
    const s = this.models.stream(
      chosen,
      {
        systemPrompt,
        messages: [{ role: 'user', content: userContent, timestamp: Date.now() }]
      },
      providerId === 'openai-codex' ? { transport: 'sse', cacheRetention: 'none' } : {}
    );

    let rawOutput = '';
    let lastNotifyLen = 0;
    for await (const ev of s) {
      this.assertWritable();
      if (ev.type === 'text_delta' && ev.delta) {
        rawOutput += ev.delta;
        if (streamToUi && rawOutput.length - lastNotifyLen > 45) {
          lastNotifyLen = rawOutput.length;
          this.onProgress({ type: 'summary-stream', taskId, partialText: rawOutput });
        }
      } else if (ev.type === 'error') {
        throw new Error('模型流式请求返回错误，请稍后重试或检查模型连接');
      }
    }
    return ensureNonEmptyCompletion({ rawOutput, modelUsedLabel });
  }

  /**
   * 对一段草稿文本直接调用 AI 提炼（用于手动新建面板里的「✦ AI 提炼要点」按钮）
   */
  async summarizeDraftInput({ title, rawText, videoInput }) {
    this.assertWritable();
    let text = String(rawText || '').trim();
    let autoTitle = String(title || '').trim();
    const vIn = String(videoInput || '').trim();
    if (!text && !autoTitle && !vIn) {
      throw new Error('请先输入文字内容或粘贴视频链接后再点 AI 提炼');
    }

    const tempRes = this.store.ingestTasks(
      [{ title: autoTitle || (vIn ? '待总结的视频' : '草稿提炼'), rawText: text, videoInput: vIn, summarize: false }],
      'draft-temp'
    );
    const tempId = tempRes.items[0].id;
    try {
      const summarized = await this.summarizeOneTask(tempId, { deep: false });
      return {
        title: summarized.title,
        category: summarized.category,
        summary: summarized.summary,
        points: summarized.points
      };
    } finally {
      this.store.deleteTask(tempId);
      this.onChanged('draft-cleanup');
    }
  }

  async callCustomOpenAI(systemPrompt, userText, imageBlocksOrSingle, aiCfg) {
    this.assertWritable();
    if (this.isIsolated()) {
      recordIsolationAudit(this.envConfig, 'network-blocked', 'custom-openai-fetch-blocked', {
        hasCustomBaseUrl: Boolean(aiCfg?.customBaseUrl)
      });
      throw new Error('[隔离环境保护] 已禁止调用外部自定义 OpenAI 接口');
    }
    const base = aiCfg.customBaseUrl.replace(/\/+$/, '');
    const endpoint = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const blocks = Array.isArray(imageBlocksOrSingle)
      ? imageBlocksOrSingle.filter(Boolean)
      : (imageBlocksOrSingle ? [imageBlocksOrSingle] : []);
    const content = blocks.length > 0
      ? [
          { type: 'text', text: userText },
          ...blocks.map((imgBlk) => ({
            type: 'image_url',
            image_url: { url: `data:${imgBlk.mimeType};base64,${imgBlk.data}` }
          }))
        ]
      : userText;

    const headers = { 'Content-Type': 'application/json' };
    if (aiCfg.customApiKey) headers.Authorization = `Bearer ${aiCfg.customApiKey}`;

    let resp;
    try {
      resp = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: aiCfg.customModel,
          temperature: 0.3,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content }
          ]
        })
      });
    } catch {
      const err = new Error('自定义 AI 接口请求失败，请检查地址、模型和授权配置');
      err.code = 'CUSTOM_AI_REQUEST_FAILED';
      throw err;
    }
    if (!resp.ok) {
      const err = new Error(`自定义 AI 接口返回 HTTP ${resp.status}，请检查地址、模型和授权配置`);
      err.code = 'CUSTOM_AI_HTTP_ERROR';
      throw err;
    }
    const json = await resp.json();
    return json.choices?.[0]?.message?.content || '';
  }
}

module.exports = {
  PocketAiEngine,
  FileBackedCredentialStore,
  parseStructuredSummary,
  extractValidChunkText,
  readImageAsBase64Block,
  readTaskImageBlocks,
  formatDurationSec,
  parseDurationLabelToSec,
  isGenericOrDateDuration
};
