const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { execFile } = require('child_process');
const {
  isRuntimeIsolated,
  serviceEnvConfig,
  recordIsolationAudit,
  sanitizeSafeFileSegment,
  assertWritablePathInDir
} = require('./env-config');

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';

const DEFAULT_TERMS_URL =
  'https://lf3-cdn-tos.draftstatic.com/obj/ies-hotsoon-draft/microapp/86028a46-aa98-44d8-96eb-7b6add11cbe9.html';

const { readWindow, favoriteTime, positionItems, MAX_KNOWN_IDS } = require('./favorite-window');
const BASELINE_TARGET_COUNT = 30;
const BASELINE_INITIAL_PUSH_COUNT = 10;
const INCREMENTAL_MAX_PAGES = 4;
const TASK_SPACING_MS = 10;
const MAX_IMAGES_PER_POST = 6;

/**
 * 解析本机已安装的 douyin-open-cli 可执行文件路径（固定使用同一份安装）
 */
function resolveDouyinCliBinary(envConfig) {
  if (isRuntimeIsolated(envConfig)) return '';
  if (process.env.DOUYIN_OPEN_CLI_BIN && fs.existsSync(process.env.DOUYIN_OPEN_CLI_BIN)) {
    return process.env.DOUYIN_OPEN_CLI_BIN;
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const winDefault = path.join(localAppData, 'douyin-open-cli', 'bin', 'douyin-open-cli.exe');
    if (fs.existsSync(winDefault)) return winDefault;
  }
  return 'douyin-open-cli';
}

/**
 * 构造清空全部代理环境变量的子进程环境，确保国内接口直连不被境外代理劫持
 */
function buildDirectEnv(baseEnv = process.env) {
  return {
    ...baseEnv,
    HTTP_PROXY: '',
    HTTPS_PROXY: '',
    ALL_PROXY: '',
    http_proxy: '',
    https_proxy: '',
    all_proxy: ''
  };
}

/**
 * 19 位大整数无损 JSON 解析：读取 16 位以上原始数字文本，账号字段保持原类型，防止 JS Number 截断精度
 */
function parseBigIntSafeJson(rawStr) {
  const trimmed = String(rawStr || '').trim();
  if (!trimmed) {
    throw new Error('CLI 输出为空');
  }
  const parse = text => JSON.parse(text, (key, value, context) => {
    if (typeof value === 'number' && !ACCOUNT_KEY.test(key) && /^\d{16,}$/.test(context.source)) return context.source;
    return value;
  });
  try {
    return parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return parse(trimmed.slice(firstBrace, lastBrace + 1));
    }
    throw new Error('无法解析 douyin-open-cli 返回的 JSON 数据');
  }
}

const ACCOUNT_KEY = /^(?:open_?id|owner|owner_?id|owner_?open_?id|account_?id)$/i;

function validAccountId(value) {
  return typeof value === 'string' && value.length > 0 && !/[\s\x00-\x1f\x7f]/.test(value);
}

// 只检查响应封装层。作品或作者里的 open_id 不能代表收藏者。
function accountMatches(result, expected, allowMissing = false) {
  if (!validAccountId(expected) || (result?.ok === true && result.error)) return false;
  let found = false;
  for (const layer of [result, result?.data, result?.data?.data, result?.error]) {
    if (layer == null) continue;
    if (typeof layer !== 'object' || Array.isArray(layer)) return false;
    for (const key of Object.keys(layer)) {
      if (!ACCOUNT_KEY.test(key)) continue;
      if (layer[key] !== expected) return false;
      if (key === 'open_id' && layer !== result.error) found = true;
    }
  }
  return found || allowMissing;
}

function syncIdentity(result, fromLogin = false) {
  const d = result?.data;
  const id = d?.open_id;
  if (result?.ok !== true || !accountMatches(result, id)) return null;
  // 扫码成功回执可仅带 status 和 open_id。已出现的身份状态必须相互一致。
  const loggedIn = fromLogin && d.logged_in === undefined ? true : d.logged_in;
  const credential = d.credential_status === undefined ? 'valid' : d.credential_status;
  const expired = credential === 'token_expired' && !fromLogin;
  if (!expired && credential !== 'valid') return null;
  if (loggedIn !== true && !(expired && loggedIn === false)) return null;
  const expiry = d.expires_at;
  if (expiry !== undefined && !(typeof expiry === 'string' && expiry.trim()) &&
      !(Number.isSafeInteger(expiry) && expiry > 0)) return null;
  for (const layer of [result, d, d.data]) {
    if (!layer) continue;
    if (layer.logged_in !== undefined && layer.logged_in !== loggedIn) return null;
    if (layer.credential_status !== undefined && layer.credential_status !== credential) return null;
    if (layer.expires_at !== undefined && layer.expires_at !== expiry) return null;
    if (fromLogin && layer.status !== undefined &&
        (typeof layer.status !== 'string' || layer.status.toLowerCase() !== 'success')) return null;
  }
  return { id, expired, expiresAt: expired ? '' : String(expiry ?? '') };
}

// 扫码会启动另一条登录流程。只在明确缺凭据且没有相反声明时提示。
function requiresLogin(result) {
  const d = result?.data;
  const missing = ['token_missing', 'credentials_missing'];
  const noToken = result?.ok === true && !result.error && d?.logged_in === false && missing.includes(d.credential_status);
  const denied = result?.ok === false && result.error?.code === 'AUTH_REQUIRED';
  if (!noToken && !denied) return false;
  return [result, d, d?.data, result.error].every(layer => layer == null || (
    typeof layer === 'object' && !Array.isArray(layer) &&
    !Object.keys(layer).some(key => ACCOUNT_KEY.test(key)) &&
    (layer.logged_in === undefined || layer.logged_in === false) &&
    (layer.credential_status === undefined || missing.includes(layer.credential_status))
  ));
}

function accountError(message) {
  return Object.assign(new Error(message), { classifiedKind: 'account_unverified' });
}

/**
 * 根据二进制前 12 字节 Magic Bytes 识别真实受支持图片格式（严防伪装后缀的 HEIC/AVIF 混入多模态请求）
 */
function detectImageFormatByMagicBytes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mime: 'image/png', ext: '.png' };
  }
  // WEBP: RIFF....WEBP (52 49 46 46 .... 57 45 42 50)
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: '.webp' };
  }
  // GIF: GIF87a / GIF89a (47 49 46 38)
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return { mime: 'image/gif', ext: '.gif' };
  }
  return null;
}

/**
 * 在抖音返回的候选图片 URL 列表中优选兼容性最佳的高清图片地址：
 * ① 优先含 jpeg / jpg / png -> ② 其次含 webp -> ③ 严格排除含 .heic / .heif / .avif 的地址
 */
function pickOrderedImageCandidates(urlList) {
  if (!Array.isArray(urlList)) return [];
  const valid = urlList
    .map((u) => (typeof u === 'string' ? u.trim() : ''))
    .filter((u) => /^https?:\/\//i.test(u));

  const unsupportedRe = /\.(?:heic|heif|avif)(?:$|[?#&])|[:.=](?:heic|heif|avif)\b/i;
  const supported = valid.filter((u) => !unsupportedRe.test(u));

  const tier1 = []; // jpeg / jpg / png
  const tier2 = []; // webp
  const tier3 = []; // 其他非 heic/avif 链接

  for (const u of supported) {
    if (/(?:jpe?g|png)/i.test(u)) {
      tier1.push(u);
    } else if (/webp/i.test(u)) {
      tier2.push(u);
    } else {
      tier3.push(u);
    }
  }
  return [...tier1, ...tier2, ...tier3];
}

/**
 * 使用 Node 原生 http/https (agent: false) 绕过全局 fetch 代理劫持，直连下载国内抖音 CDN 图片并跟随重定向
 */
function downloadBufferDirect(targetUrl, envConfig, maxRedirects = 5, maxBytes = 16 * 1024 * 1024) {
  if (isRuntimeIsolated(envConfig)) return Promise.reject(new Error('ISOLATED_ENV_BLOCKED'));
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(targetUrl);
    } catch {
      return reject(new Error('无效图片 URL'));
    }

    const client = parsedUrl.protocol === 'https:' ? https : http;
    const req = client.get(
      parsedUrl,
      {
        agent: false,
        timeout: 15000,
        headers: {
          'User-Agent': MOBILE_UA,
          Referer: 'https://www.douyin.com/',
          Accept: 'image/jpeg,image/png,image/webp,image/*;q=0.8'
        }
      },
      (res) => {
        const code = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
          res.resume();
          if (maxRedirects <= 0) {
            return reject(new Error('图片下载重定向次数过多'));
          }
          const nextUrl = new URL(res.headers.location, parsedUrl).toString();
          return resolve(downloadBufferDirect(nextUrl, envConfig, maxRedirects - 1, maxBytes));
        }

        if (code !== 200) {
          res.resume();
          return reject(new Error(`图片下载返回 HTTP ${code}`));
        }

        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy(new Error('图片体积超过上限'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('图片直连下载超时'));
    });
    req.on('error', reject);
  });
}

/**
 * 错误分级分类器：严格区分 auth_required / network_error / error
 */
function classifyCliError(errObjOrParsed, fallbackMsg = '同步抖音收藏失败') {
  if (errObjOrParsed && errObjOrParsed.classifiedKind) {
    return {
      kind: errObjOrParsed.classifiedKind,
      message: errObjOrParsed.message || fallbackMsg
    };
  }

  const code = String(errObjOrParsed?.error?.code || errObjOrParsed?.code || '');
  const errMsg = String(
    errObjOrParsed?.error?.message ||
    errObjOrParsed?.data?.err_msg ||
    errObjOrParsed?.message ||
    ''
  );
  const reauthReason = String(errObjOrParsed?.data?.reauthorization_reason || '');
  const combined = `${code} ${errMsg} ${reauthReason}`;

  if (
    /AUTH_REQUIRED|credentials_missing|token_missing|未登录|reauthorization_required|请先登录|登录已过期|授权已失效/i.test(
      combined
    )
  ) {
    return {
      kind: 'auth_required',
      message: '抖音授权已过期或尚未连接，请在设置中扫码恢复连接'
    };
  }

  if (
    /REQUEST_TIMEOUT|REQUEST_CANCELED|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|timeout|network|超时|网络/i.test(
      combined
    ) ||
    Boolean(errObjOrParsed?.error?.details?.timeout) ||
    Boolean(errObjOrParsed?.killed)
  ) {
    return {
      kind: 'network_error',
      message: `网络连接超时或波动，稍后将自动重试（${errMsg || code || '网络异常'}）`
    };
  }

  if (/INVALID_CURSOR|CURSOR_(INVALID|EXPIRED)|EXPIRED_CURSOR|(?:cursor|max[_ ]?time|游标|分页凭据|翻页凭据).{0,20}(?:invalid|expired|失效|过期|无效)|(?:失效|过期|无效|invalid|expired).{0,12}(?:游标|cursor|max[_ ]?time)/i.test(combined)) {
    return { kind: 'cursor_invalid', message: '收藏翻页进度已失效' };
  }
  return {
    kind: 'error',
    message: errMsg || (code ? `同步异常 (${code})` : fallbackMsg)
  };
}

class DouyinAutoSyncManager {
  /**
   * @param {object} opts
   * @param {import('./store').PocketStore} opts.store
   * @param {(ids: string[], opts?: { deep?: boolean }) => void} opts.enqueueSummarize
   * @param {(reason?: string) => void} opts.onChanged
   * @param {(args: string[], opts?: object) => Promise<object>} [opts.cliRunner]
   * @param {(urlList: string[], destDir: string, baseName: string) => Promise<string|null>} [opts.imageDownloader]
   */
  constructor({ store, envConfig, enqueueSummarize, onChanged, cliRunner, imageDownloader }) {
    this.store = store;
    this.requestedEnvConfig = envConfig || store?.envConfig || null;
    this.hasCustomCliRunner = typeof cliRunner === 'function';
    this.enqueueSummarize = enqueueSummarize || (() => {});
    this.onChanged = onChanged || (() => {});
    this.cliRunner = cliRunner || ((args, opts) => this.defaultCliRunner(args, opts));
    this.imageDownloader = imageDownloader || this.defaultDownloadOneImage.bind(this);
    this.accountRevision = 0;

    this.syncFile = path.join(this.store.dataDir, 'douyin-sync.json');
    this.state = this.loadState();

    this.isSyncing = false;
    this.syncPromise = null;
    this.beginQrPromise = null;
    this.completingQrPromise = null;
    this.pendingQr = null;

    this.startupTimer = null;
    this.intervalTimer = null;
  }

  loadState() {
    const defaults = {
      openId: '',
      baselineInitialized: false,
      knownIds: [],
      lastSyncAt: 0,
      lastStatus: 'idle',
      lastMessage: '',
      lastAddedCount: 0
    };
    const saved = this.store.readJsonSafe(this.syncFile, {}) || {};
    const first = saved.awaitingFirstLogin === true && Object.keys(saved).length === 1;
    const valid = validAccountId(saved.openId) && !Object.hasOwn(saved, 'awaitingFirstLogin') &&
      typeof saved.baselineInitialized === 'boolean' && Array.isArray(saved.knownIds) &&
      saved.knownIds.every(id => typeof id === 'string' && id.trim()) &&
      (saved.baselineInitialized || (!saved.knownIds.length && !saved.pendingPage && !saved.resumeScan));
    const knownIds = Array.isArray(saved.knownIds)
      ? saved.knownIds.map((x) => String(x || '').trim()).filter(Boolean).slice(0, MAX_KNOWN_IDS)
      : [];
    const lastStatus = saved.lastStatus === 'syncing' ? 'idle' : (saved.lastStatus || 'idle');

    return {
      ...defaults,
      ...saved,
      awaitingFirstLogin: first || undefined,
      openId: valid ? saved.openId : '',
      baselineInitialized: valid && saved.baselineInitialized,
      knownIds,
      lastSyncAt: Number(saved.lastSyncAt) || 0,
      lastStatus,
      lastMessage: String(saved.lastMessage || ''),
      lastAddedCount: Number(saved.lastAddedCount) || 0
    };
  }

  persistState() {
    this.assertWritable();
    this.store.writeJsonAtomic(this.syncFile, this.state);
  }

  isReadOnly() {
    return Boolean(this.store?.readOnly || this.store?.getProtectionStatus?.().readOnly);
  }

  assertWritable() {
    if (!this.isReadOnly()) return;
    if (typeof this.store?.assertWritable === 'function') {
      this.store.assertWritable();
    }
    const err = new Error('数据读取异常，当前处于只读保护状态，已暂停抖音授权与同步');
    err.code = 'STORE_READ_ONLY';
    throw err;
  }

  normalizeIntervalMinutes(val) {
    const num = Number(val);
    if ([15, 30, 60, 120].includes(num)) return num;
    if (Number.isFinite(num) && num >= 1 && num <= 1440) return Math.round(num);
    return 30;
  }

  /**
   * 规则 3.2：是否有尚未过期的待扫二维码（供 mainWin.on('blur') 防止面板失焦缩回）
   */
  hasPendingQr() {
    if (!this.pendingQr || !this.pendingQr.qrDataUrl) return false;
    if (this.pendingQr.expiresAt) {
      const expMs = Date.parse(this.pendingQr.expiresAt);
      if (!Number.isNaN(expMs) && expMs <= Date.now()) {
        this.pendingQr = null;
        return false;
      }
    }
    return true;
  }

  /**
   * 获取锁定契约的同步状态快照（bootstrap.douyin & pushState.douyin）
   */
  getSnapshot() {
    const cfg = this.store.settings.douyinSync || { enabled: true, intervalMinutes: 30 };
    return {
      enabled: Boolean(cfg.enabled),
      intervalMinutes: this.normalizeIntervalMinutes(cfg.intervalMinutes),
      baselineInitialized: Boolean(this.state.baselineInitialized),
      knownCount: Array.isArray(this.state.knownIds) ? this.state.knownIds.length : 0,
      lastSyncAt: this.state.lastSyncAt || 0,
      lastStatus: this.isSyncing ? 'syncing' : (this.syncError?.kind || this.state.lastStatus || 'idle'),
      lastMessage: this.syncError?.message || this.state.lastMessage || '',
      lastAddedCount: this.syncError ? 0 : (this.state.lastAddedCount || 0),
      hasPendingQr: this.hasPendingQr()
    };
  }

  get envConfig() {
    return serviceEnvConfig(this.requestedEnvConfig, this.store);
  }

  isIsolated() {
    return isRuntimeIsolated(this.envConfig);
  }

  /**
   * 启动自动巡检调度器：启动 6 秒后若开启则执行首查，并按设定间隔循环巡检
   * 隔离环境下强制禁止启动后台自动同步定时器，防止自动触碰真实抖音账号与外网
   */
  start() {
    this.stop();
    if (this.isReadOnly()) return;
    if (this.isIsolated() || !this.envConfig.allowDouyinAutoSync) {
      recordIsolationAudit(this.envConfig, 'network-blocked', 'douyin-auto-sync-schedule-blocked', {
        reason: 'isolated-mode-suppresses-background-sync'
      });
      return;
    }
    const cfg = this.store.settings.douyinSync || { enabled: true, intervalMinutes: 30 };
    if (!cfg.enabled) return;

    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      if (this.store.settings.douyinSync?.enabled) {
        this.syncNow({ reason: 'startup' }).catch(() => {});
      }
    }, 6000);

    this.scheduleIntervalTimer(cfg.intervalMinutes);
  }

  scheduleIntervalTimer(intervalMinutes) {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    if (this.isReadOnly() || this.isIsolated() || !this.envConfig.allowDouyinAutoSync) return;
    const mins = this.normalizeIntervalMinutes(intervalMinutes);
    this.intervalTimer = setInterval(() => {
      if (this.store.settings.douyinSync?.enabled) {
        this.syncNow({ reason: 'scheduled' }).catch(() => {});
      }
    }, mins * 60 * 1000);
  }

  /**
   * 当用户在设置面板更新 douyinSync 配置时立即重设定时器
   */
  onSettingsUpdated() {
    if (this.isReadOnly()) {
      this.stop();
      return;
    }
    if (this.isIsolated()) {
      this.stop();
      recordIsolationAudit(this.envConfig, 'network-blocked', 'douyin-settings-timer-blocked');
      return;
    }
    const cfg = this.store.settings.douyinSync || { enabled: true, intervalMinutes: 30 };
    if (!cfg.enabled) {
      this.stop();
      return;
    }

    this.scheduleIntervalTimer(cfg.intervalMinutes);
  }

  stop() {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  /**
   * 默认 CLI 调用器：强制清空境外代理环境变量 + 19 位大整数无损解析
   */
  defaultCliRunner(args, { timeout = 20000 } = {}) {
    this.assertWritable();
    if (this.isIsolated()) {
      const cmdStr = Array.isArray(args) ? args.join(' ') : String(args || '');
      recordIsolationAudit(this.envConfig, 'account-blocked', 'douyin-real-cli-blocked', { args });
      if (cmdStr.startsWith('auth status')) {
        return Promise.resolve({
          ok: true,
          data: {
            logged_in: false,
            open_id: '',
            credential_status: 'isolated_mode_protected'
          }
        });
      }
      if (cmdStr.startsWith('auth login')) {
        return Promise.resolve({
          ok: false,
          error: {
            code: 'ISOLATED_ENV_BLOCKED',
            message: '[隔离环境保护] 当前为开发/测试隔离环境，已拦截真实抖音扫码登录以保护本机正式账号状态'
          }
        });
      }
      if (cmdStr.startsWith('user favorites')) {
        return Promise.resolve({
          ok: true,
          data: {
            err_no: 0,
            data: { Items: [], HasMore: false, Cursor: '0' }
          }
        });
      }
      return Promise.resolve({
        ok: false,
        error: {
          code: 'ISOLATED_ENV_BLOCKED',
          message: '[隔离环境保护] 已禁止调用本机真实 douyin-open-cli'
        }
      });
    }
    const bin = resolveDouyinCliBinary(this.envConfig);
    return new Promise((resolve, reject) => {
      execFile(
        bin,
        args,
        {
          timeout,
          windowsHide: true,
          maxBuffer: 12 * 1024 * 1024,
          env: buildDirectEnv(process.env)
        },
        (err, stdout, stderr) => {
          const outStr = String(stdout || '').trim();
          if (outStr) {
            try {
              // 账号必须本来就是字符串，避免把数字账号当作合法的 open_id。
              const parsed = args[0] === 'auth' ? JSON.parse(outStr) : parseBigIntSafeJson(outStr);
              return resolve(parsed);
            } catch (parseErr) {
              if (!err) {
                return reject(parseErr);
              }
            }
          }

          if (err && err.code === 'ENOENT') {
            const enoent = new Error('未检测到本机安装的 douyin-open-cli 客户端');
            enoent.code = 'ENOENT';
            enoent.classifiedKind = 'error';
            return reject(enoent);
          }

          if (err && (err.killed || err.signal === 'SIGTERM')) {
            const timeoutErr = new Error('调用抖音开放接口超时');
            timeoutErr.killed = true;
            timeoutErr.classifiedKind = 'network_error';
            return reject(timeoutErr);
          }

          const cleanStderr = String(stderr || '')
            .split(/\r?\n/)
            .filter((ln) => ln.trim() && !/WMIC\.exe/i.test(ln))
            .join(' ')
            .trim();
          reject(new Error(cleanStderr || err?.message || '调用 douyin-open-cli 失败'));
        }
      );
    });
  }

  /**
   * 下载单张优选图片至本地 imagesDir 并通过 Magic Bytes 校验真实格式扩展名
   */
  async defaultDownloadOneImage(urlList, destDir, baseName, stageImage) {
    this.assertWritable();
    const safeBase = sanitizeSafeFileSegment(baseName, 'dy-img');
    const targetDir = destDir || this.store.imagesDir;

    // 若本地隔离目录内已存在同前缀的有效图片文件，直接幂等复用
    for (const ext of ['.jpg', '.png', '.webp', '.gif']) {
      const existingPath = path.join(targetDir, `${safeBase}${ext}`);
      assertWritablePathInDir(existingPath, this.store.imagesDir, this.envConfig, 'douyin-image-check');
      if (fs.existsSync(existingPath)) {
        try {
          const head = fs.readFileSync(existingPath);
          if (detectImageFormatByMagicBytes(head)) {
            return `file:///${existingPath.replace(/\\/g, '/')}`;
          }
        } catch {}
      }
    }

    if (this.isIsolated()) {
      recordIsolationAudit(this.envConfig, 'network-blocked', 'douyin-cdn-image-download-blocked', {
        baseName: safeBase,
        candidateCount: Array.isArray(urlList) ? urlList.length : 0
      });
      return null;
    }

    const candidates = pickOrderedImageCandidates(urlList);
    for (const candidateUrl of candidates) {
      try {
        const buf = await downloadBufferDirect(candidateUrl, this.envConfig);
        this.assertWritable();
        const fmt = detectImageFormatByMagicBytes(buf);
        if (!fmt) {
          // 非 jpg/png/webp/gif（例如残余 HEIC/AVIF 或错误页），直接丢弃尝试下一候选
          continue;
        }
        const fullPath = path.join(targetDir, `${safeBase}${fmt.ext}`);
        stageImage(fullPath, buf);
        return `file:///${fullPath.replace(/\\/g, '/')}`;
      } catch (err) {
        if (this.isReadOnly()) throw err;
        // 尝试下一个候选 CDN 节点
      }
    }
    return null;
  }

  /**
   * 查询 douyin:status 完整状态（CLI 是否安装、登录态、openId、同步快照与待扫二维码）
   */
  async getDetailedStatus() {
    this.assertWritable();
    if (this.isIsolated() && !this.hasCustomCliRunner) {
      recordIsolationAudit(this.envConfig, 'account-blocked', 'douyin-status-cli-probe-blocked');
      return {
        cliInstalled: false,
        loggedIn: false,
        openId: '',
        isolatedMode: true,
        sync: this.getSnapshot(),
        qrPending: null
      };
    }
    const bin = resolveDouyinCliBinary(this.envConfig);
    let cliInstalled = path.isAbsolute(bin) ? fs.existsSync(bin) : false;
    let loggedIn = false;
    let openId = '';
    let identity = null;

    try {
      const res = await this.cliRunner(['auth', 'status'], { timeout: 10000 });
      this.assertWritable();
      cliInstalled = true;
      identity = syncIdentity(res);
      if (identity && identity.id === this.state.openId) {
        openId = identity.id;
        loggedIn = !identity.expired;
      } else if (identity && !this.state.awaitingFirstLogin) {
        this.syncError = { kind: 'account_unverified', message: '账号与原同步账本不一致，已暂停同步' };
      }
    } catch (err) {
      if (err?.code === 'STORE_READ_ONLY') throw err;
      if (err && err.code === 'ENOENT') {
        cliInstalled = false;
      }
    }

    // 状态面板可能在同步等待图片或翻页时观察到短暂换号，之后切回也不能恢复旧请求。
    if (this.isSyncing && !this.observeSyncAccount(identity)) this.accountRevision++;
    return {
      cliInstalled,
      loggedIn,
      openId,
      sync: this.getSnapshot(),
      qrPending: this.hasPendingQr() ? { ...this.pendingQr } : null
    };
  }

  /**
   * 第一阶段非阻塞发起扫码登录：auth login --begin
   */
  async beginQrLogin(force = false) {
    this.assertWritable();
    if (this.beginQrPromise) return this.beginQrPromise;
    this.beginQrPromise = this._doBeginQrLogin(Boolean(force)).finally(() => {
      this.beginQrPromise = null;
    });
    return this.beginQrPromise;
  }

  async _doBeginQrLogin(force) {
    this.assertWritable();
    try {
      const args = ['auth', 'login', '--begin'];
      if (force || this.state.awaitingFirstLogin) args.push('--force');
      const res = await this.cliRunner(args, { timeout: 25000 });
      this.assertWritable();
      if (this.state.openId && !accountMatches(res, this.state.openId, true)) {
        this.handleOpenIdCheck();
        return this.rejectQrAccount();
      }

      if (res?.ok === false) {
        const cls = classifyCliError(res, '发起抖音扫码登录失败');
        return { status: 'error', message: cls.message };
      }

      const d = res?.data || {};
      // 已保存有效票据且未强制重登时，CLI 直接返回 success
      if (d.status === 'success' || d.logged_in === true) {
        return await this.finishQrLogin(res, 'qr-begin-reuse');
      }

      const expiresAt = String(d.expires_at || '').trim();
      if (expiresAt) {
        const expMs = Date.parse(expiresAt);
        if (!Number.isNaN(expMs) && expMs <= Date.now()) {
          this.pendingQr = null;
          this.onChanged('douyin-qr-expired');
          return {
            status: 'expired',
            message: '二维码已过期，请重新点击获取最新二维码'
          };
        }
      }

      const qrPath = String(d.qr_image_path || '').trim();
      if (!qrPath || !fs.existsSync(qrPath)) {
        return {
          status: 'error',
          message: '未能生成本地登录二维码图片，请稍后重试'
        };
      }

      const pngBuf = fs.readFileSync(qrPath);
      const qrDataUrl = `data:image/png;base64,${pngBuf.toString('base64')}`;
      const termsUrl = String(d.terms_url || DEFAULT_TERMS_URL).trim();

      this.pendingQr = {
        qrDataUrl,
        expiresAt,
        termsUrl
      };
      this.onChanged('douyin-qr-pending');

      return {
        status: 'pending',
        qrDataUrl,
        expiresAt,
        termsUrl,
        message: '请用手机抖音「扫一扫」扫描二维码，并在手机上确认登录'
      };
    } catch (err) {
      if (err?.code === 'STORE_READ_ONLY') throw err;
      const cls = classifyCliError(err, '获取抖音登录二维码失败');
      return {
        status: 'error',
        message: cls.message
      };
    }
  }

  /**
   * 第二阶段单次非阻塞检查扫码确认结果：auth login --complete
   */
  async completeQrLogin() {
    this.assertWritable();
    if (this.completingQrPromise) return this.completingQrPromise;
    this.completingQrPromise = this._doCompleteQrLogin().finally(() => {
      this.completingQrPromise = null;
    });
    return this.completingQrPromise;
  }

  async _doCompleteQrLogin() {
    this.assertWritable();
    if (this.pendingQr && this.pendingQr.expiresAt) {
      const expMs = Date.parse(this.pendingQr.expiresAt);
      if (!Number.isNaN(expMs) && expMs <= Date.now()) {
        this.pendingQr = null;
        this.onChanged('douyin-qr-expired');
        return {
          status: 'expired',
          message: '二维码已过期，请重新获取二维码'
        };
      }
    }

    try {
      const res = await this.cliRunner(['auth', 'login', '--complete'], { timeout: 25000 });
      this.assertWritable();
      if (this.state.openId && !accountMatches(res, this.state.openId, true)) {
        this.handleOpenIdCheck();
        return this.rejectQrAccount();
      }
      const d = res?.data || {};
      const statusStr = String(d.status || '').toLowerCase();

      if (res?.ok === true && (statusStr === 'success' || d.logged_in === true)) {
        return await this.finishQrLogin(res, 'qr-complete');
      }

      if (statusStr === 'expired' || /expired|已过期/i.test(String(res?.error?.code || res?.error?.message || ''))) {
        this.pendingQr = null;
        this.onChanged('douyin-qr-expired');
        return {
          status: 'expired',
          message: '二维码已过期，请重新获取二维码后再扫'
        };
      }

      if (statusStr === 'pending' || (res?.ok === true && statusStr !== 'success')) {
        const nextExp = String(d.expires_at || this.pendingQr?.expiresAt || '').trim();
        if (nextExp && !Number.isNaN(Date.parse(nextExp)) && Date.parse(nextExp) <= Date.now()) {
          this.pendingQr = null;
          this.onChanged('douyin-qr-expired');
          return {
            status: 'expired',
            message: '二维码已过期，请重新获取二维码'
          };
        }
        return {
          status: 'pending',
          qrDataUrl: this.pendingQr?.qrDataUrl,
          expiresAt: nextExp,
          termsUrl: this.pendingQr?.termsUrl || DEFAULT_TERMS_URL,
          message: '尚未检测到手机端确认授权，请在抖音 App 点击「确认登录」后再点此按钮'
        };
      }

      const cls = classifyCliError(res, '核对扫码结果失败');
      return {
        status: 'error',
        message: cls.message
      };
    } catch (err) {
      if (err?.code === 'STORE_READ_ONLY') throw err;
      const msg = String(err?.message || '');
      if (/expired|已过期/i.test(msg)) {
        this.pendingQr = null;
        this.onChanged('douyin-qr-expired');
        return { status: 'expired', message: '二维码已过期，请重新获取二维码' };
      }
      const cls = classifyCliError(err, '核对扫码状态失败');
      return { status: 'error', message: cls.message };
    }
  }

  // 登录事件只能作废在途请求，不能更改已绑定的账号。
  handleOpenIdCheck() {
    this.assertWritable();
    this.accountRevision++;
  }

  rejectQrAccount() {
    this.pendingQr = null;
    const message = '无法确认扫码账号与原绑定一致，已暂停同步并保留进度';
    this.syncError = { kind: 'account_unverified', message };
    this.onChanged('douyin-sync-error');
    return { status: 'error', message };
  }

  async finishQrLogin(res, reason) {
    const scanned = reason === 'qr-complete' && this.hasPendingQr();
    this.pendingQr = null;
    this.handleOpenIdCheck();
    const revision = this.accountRevision;
    const login = syncIdentity(res, true);
    if (!login || (this.state.awaitingFirstLogin ? !scanned : login.id !== this.state.openId)) return this.rejectQrAccount();

    // 旧轮可能仍在等待图片或收藏页。等它退出，再由本次授权发起独立同步。
    if (this.syncPromise) await this.syncPromise;
    if (revision !== this.accountRevision) return this.rejectQrAccount();
    if (this.state.awaitingFirstLogin) {
      const current = await this.readSyncAccount();
      if (revision !== this.accountRevision || current.id !== login.id || current.expired) return this.rejectQrAccount();
      this.store.writeJsonAtomic(this.syncFile, { openId: login.id, baselineInitialized: false, knownIds: [] });
      this.state = this.loadState();
    }
    const sync = await this.syncNow({ reason });
    if (revision !== this.accountRevision || !sync.ok) return { status: 'error', message: sync.message };
    this.onChanged('douyin-qr-connected');
    return {
      status: 'connected', syncedCount: sync.syncedCount || 0,
      message: reason === 'qr-complete' ? '抖音扫码连接成功！' + sync.message : '抖音已连接（' + sync.message + '）'
    };
  }

  observeSyncAccount(current) {
    const previous = this.activeSyncAccount;
    if (!current || (previous && (previous.id !== current.id ||
        (previous.expiresAt && previous.expiresAt !== current.expiresAt)))) return false;
    this.activeSyncAccount = current;
    return true;
  }

  async readSyncAccount() {
    this.assertWritable();
    const result = await this.cliRunner(['auth', 'status'], { timeout: 10000 });
    this.assertWritable();
    const current = syncIdentity(result);
    if (!current) {
      if (requiresLogin(result)) {
        throw Object.assign(new Error('抖音尚未连接，请在设置中扫码恢复连接'), { classifiedKind: 'auth_required' });
      }
      throw accountError('无法确认抖音账号，已暂停同步，请检查连接');
    }
    return current;
  }

  /**
   * 解析单页 user favorites（首页用 --count 30；翻页用无损 19 位数字字面量 @FILE）
   */
  async fetchFavoritesPage(cursorStr = '', minTime = '', expectedOpenId) {
    this.assertWritable();
    let reqFile = '';
    try {
      let args;
      if (!cursorStr) {
        args = ['user', 'favorites', '--count', '30'];
        if (minTime) args.push('--min-time', minTime);
      } else {
        const cleanCursor = String(cursorStr).trim();
        if (!/^\d+$/.test(cleanCursor)) {
          throw new Error(`非法分页游标格式: ${cleanCursor}`);
        }
        reqFile = path.join(
          os.tmpdir(),
          `dy-fav-cursor-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.json`
        );
        // 严禁调用 Number(cleanCursor)，直接用原始数字字面量拼接并以无 BOM UTF-8 写入
        const lower = minTime ? `,"MinTime":${minTime}` : '';
        const rawJsonPayload = `{"Count":30,"MaxTime":${cleanCursor}${lower}}`;
        fs.writeFileSync(reqFile, rawJsonPayload, { encoding: 'utf8' });
        args = ['user', 'favorites', '--data', `@${reqFile}`];
      }

      const parsed = await this.cliRunner(args, { timeout: 22000 });
      this.assertWritable();
      if (parsed?.ok !== true && parsed?.ok !== false) throw accountError('收藏请求状态不明确，已暂停同步');
      const outerData = parsed.data || {};
      const success = parsed.ok && [undefined, 0, '0'].includes(outerData.err_no);
      // 普通 CLI 的成功页可能没有收藏者字段。固定账号并核验身份后才允许缺省，出现的字段仍须全部一致。
      if (!accountMatches(parsed, expectedOpenId, success)) {
        throw accountError('收藏页账号异常或归属不一致，已暂停同步');
      }
      if (!success) {
        const cls = classifyCliError(parsed, '拉取抖音收藏列表失败');
        // 只有已验明归属的响应才能触发重扫。外部异常文本不可以改写补页进度。
        if (cursorStr && cls.kind === 'cursor_invalid') return { invalidCursor: true };
        throw Object.assign(new Error(cls.message), { classifiedKind: cls.kind });
      }

      const inner = outerData?.data || outerData || {};
      const rawItems = [inner.Items, inner.item_list, inner.list].find(Array.isArray);
      const more = inner.HasMore ?? inner.has_more;
      if (!rawItems || ![true, false, 1, 0, '1', '0'].includes(more)) {
        throw new Error('收藏列表或翻页标记缺失，已暂停本轮同步');
      }
      const hasMore = more === true || more === 1 || more === '1';

      const rawCursor = String(inner.Cursor ?? inner.cursor ?? inner.MaxTime ?? inner.max_time ?? '').trim();
      const nextCursor = rawCursor && rawCursor !== '0' ? rawCursor : '';

      const items = [];
      for (const [pageIndex, rawIt] of rawItems.entries()) {
        const norm = this.normalizeFavoriteItem(rawIt);
        if (norm) items.push({ ...norm, pageIndex });
      }

      return {
        items,
        rawCount: rawItems.length,
        hasMore,
        nextCursor
      };
    } finally {
      if (reqFile) {
        try { fs.unlinkSync(reqFile); } catch {}
      }
    }
  }

  /**
   * 标准化单条 CLI 收藏条目（同时识别视频与图文作品）
   */
  normalizeFavoriteItem(rawIt) {
    if (!rawIt || typeof rawIt !== 'object') return null;
    const info = rawIt.ItemInfo || rawIt;
    const base = info.BaseInfo || rawIt;

    const vid = String(base.Id || base.GroupId || rawIt.item_id || rawIt.aweme_id || rawIt.video_id || rawIt.id || '').trim();
    if (!/^\d{8,24}$/.test(vid)) return null;

    const fullDesc = String(base.Desc || base.Caption || rawIt.desc || rawIt.title || '').trim();
    const itemTitle = String(base.ItemTitle || rawIt.item_title || '').trim();
    const cleanDescTitle = fullDesc.replace(/#[^\s#]+/g, '').replace(/\s+/g, ' ').trim();
    const displayTitle = (itemTitle || cleanDescTitle || fullDesc || `抖音收藏 ${vid}`).slice(0, 64);

    let nickname = '';
    if (rawIt.RelatedUserInfo && typeof rawIt.RelatedUserInfo === 'object') {
      for (const u of Object.values(rawIt.RelatedUserInfo)) {
        if (u?.BaseInfo?.Nickname) {
          nickname = String(u.BaseInfo.Nickname).trim();
          break;
        }
      }
    }
    if (!nickname) {
      nickname = String(rawIt.author?.nickname || rawIt.author_name || rawIt.nickname || '').trim();
    }
    const author = nickname ? (nickname.startsWith('@') ? nickname : `@${nickname}`) : '@抖音创作者';

    const createdSec = Number(base.CreateTime || rawIt.create_time || 0);
    const publishedAt = createdSec > 0 ? new Date(createdSec * 1000).toLocaleString('zh-CN', { hour12: false }) : '';

    // 识别图文作品（Images 数组非空）
    const rawImages = info.Images || info.ImageAlbumInfo?.Images || info.ImageInfo?.Images || rawIt.images || [];
    const imageUrlLists = [];
    if (Array.isArray(rawImages) && rawImages.length > 0) {
      for (const imgEntry of rawImages) {
        if (typeof imgEntry === 'string' && /^https?:\/\//i.test(imgEntry)) {
          imageUrlLists.push([imgEntry]);
        } else if (imgEntry && typeof imgEntry === 'object') {
          const list = imgEntry.UrlList || imgEntry.url_list || imgEntry.urlList || [];
          if (Array.isArray(list) && list.length > 0) {
            imageUrlLists.push(list);
          }
        }
      }
    }

    const isImagePost = imageUrlLists.length > 0;
    const totalImageCount = isImagePost ? rawImages.length : 0;
    const videoUrl = isImagePost
      ? `https://www.douyin.com/note/${vid}`
      : `https://www.iesdouyin.com/share/video/${vid}/`;

    const rawText = [
      `${isImagePost ? '图文完整标题与文案' : '视频完整标题与话题'}：${fullDesc || displayTitle}`,
      `创作者：${author}`,
      publishedAt ? `发布时间：${publishedAt}` : '',
      isImagePost ? `作品类型：抖音图文笔记（共 ${totalImageCount} 张图）` : '',
      `作品 ID：${vid}`
    ].filter(Boolean).join('\n');

    return {
      videoId: vid,
      isImagePost,
      totalImageCount,
      imageUrlLists,
      videoUrl,
      title: displayTitle,
      author,
      publishedAt,
      rawText
    };
  }

  /**
   * 为即将入袋的新收藏条目准备任务载荷（仅对实际入袋的图文作品下载最多前 6 张兼容格式原图）
   */
  async buildTaskPayloadForIngest(item, createdAt, autoSummarize, stageImage, assertCurrent) {
    this.assertWritable();
    if (!item.isImagePost) {
      return {
        kind: 'video',
        videoId: item.videoId,
        videoUrl: item.videoUrl,
        title: item.title,
        author: item.author,
        publishedAt: item.publishedAt,
        rawText: item.rawText,
        createdAt,
        summarize: autoSummarize
      };
    }

    const savedUrls = [];
    const maxCount = Math.min(MAX_IMAGES_PER_POST, item.imageUrlLists.length);
    for (let i = 0; i < maxCount; i++) {
      const baseName = `dy-${item.videoId}-${i + 1}`;
      const localFileUrl = await this.imageDownloader(item.imageUrlLists[i], this.store.imagesDir, baseName, stageImage);
      assertCurrent();
      if (localFileUrl) {
        savedUrls.push(localFileUrl);
      }
    }

    return {
      kind: 'note',
      videoId: item.videoId,
      videoUrl: item.videoUrl,
      title: item.title,
      author: item.author,
      duration: `图文 ${item.totalImageCount || savedUrls.length || 1}张`,
      publishedAt: item.publishedAt,
      imageUrls: savedUrls,
      imageUrl: savedUrls[0] || '',
      rawText: item.rawText,
      createdAt,
      summarize: autoSummarize
    };
  }

  /**
   * 批量写入时保留收藏顺序，让较新的作品排在本批任务的前面。
   */
  ingestPrepared(prepared, staged) {
    this.assertWritable();
    // 下载期间可能从其他入口新增同一作品。写入前按最新列表过滤，避免覆盖笔记。
    const existing = new Set(this.store.tasks.map(task => task.videoId));
    const preparedNewestFirst = prepared.filter(item => !existing.has(item.videoId));
    if (preparedNewestFirst.length === 0) {
      return { syncedCount: 0, queuedSummarizeCount: 0, needSummarizeIds: [] };
    }
    for (const { file, temp, videoId } of staged) {
      if (existing.has(videoId)) continue;
      if (fs.existsSync(file) && detectImageFormatByMagicBytes(fs.readFileSync(file))) continue;
      this.store.writeImageFile(file, fs.readFileSync(temp));
    }

    // 逆序（从旧到新）传入 ingestTasks，因 ingestTasks 内部执行 unshift，最终最新第 1 条在数组索引 0 且 createdAt 最大
    const oldestFirst = [...preparedNewestFirst].reverse();
    const { items, needSummarizeIds } = this.store.ingestTasks(oldestFirst, 'douyin-cli');
    // 将待总结队列也恢复为从最新到最旧的顺序，优先总结最顶部的最新第 1 条
    const summarizeNewestFirst = [...needSummarizeIds].reverse();

    return {
      syncedCount: items.length,
      queuedSummarizeCount: summarizeNewestFirst.length,
      needSummarizeIds: summarizeNewestFirst
    };
  }

  /**
   * 立即执行一次同步（全局单 syncPromise 互斥防并发）
   */
  async syncNow(opts = {}) {
    this.assertWritable();
    if (this.syncPromise) {
      return this.syncPromise;
    }
    if (this.isIsolated() && !this.hasCustomCliRunner) {
      recordIsolationAudit(this.envConfig, 'account-blocked', 'douyin-real-cli-blocked', { args: ['user', 'favorites'] });
      return { ...this.getSnapshot(), ok: true, status: 'idle', syncedCount: 0, queuedSummarizeCount: 0,
        message: '隔离环境已拦截真实收藏同步' };
    }
    this.syncPromise = this._executeSync(opts).finally(() => {
      this.isSyncing = false;
      this.syncPromise = null;
      this.activeSyncAccount = null;
    });
    return this.syncPromise;
  }

  async _executeSync({ reason } = {}) {
    this.assertWritable();
    this.isSyncing = true;
    this.syncError = null;
    const revision = this.accountRevision;
    const originalAccount = this.state.openId;
    let committed = false;
    let verified = false;
    const assertCurrent = () => {
      this.assertWritable();
      if (!verified || revision !== this.accountRevision || originalAccount !== this.state.openId) {
        throw accountError('抖音账号已变化，已停止本轮同步');
      }
    };
    const verifyAccount = async (initial = false) => {
      verified = false;
      const current = await this.readSyncAccount();
      if (!originalAccount) throw accountError('原同步账本缺失或异常，请核对备份，已暂停同步');
      // 只允许在第一次请求时由 CLI 刷新原账号票据。返回收藏后必须已恢复有效身份。
      verified = current.id === originalAccount && (initial || !current.expired) && this.observeSyncAccount(current);
      assertCurrent();
    };
    const fetchPage = async (cursor, minTime) => {
      assertCurrent();
      const result = await this.fetchFavoritesPage(cursor, minTime, originalAccount);
      await verifyAccount();
      return result;
    };

    // 图片先落在本轮专用临时目录。最后一次身份确认后，图片、任务和进度之间不再等待异步操作。
    const staged = [];
    let tempDir;
    const prepare = async (items, baseNow = Date.now()) => {
      const auto = Boolean(this.store.settings.ai?.autoSummarize);
      const prepared = [];
      for (const item of items) {
        assertCurrent();
        const stage = (file, data) => {
          assertCurrent();
          if (!tempDir) tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-favorites-'));
          const temp = path.join(tempDir, String(staged.length));
          fs.writeFileSync(temp, data, { flag: 'wx' });
          staged.push({ temp, file, videoId: item.videoId });
        };
        const createdAt = item.createdAt ?? baseNow - prepared.length * TASK_SPACING_MS;
        prepared.push(await this.buildTaskPayloadForIngest(item, createdAt, auto, stage, assertCurrent));
      }
      await verifyAccount();
      return prepared;
    };
    const commit = prepared => {
      assertCurrent();
      // 账本可能在下载期间被其他进程删除或替换，发现不一致时须在图片和任务写入前停下。
      if (!this.store.isSyncLedgerCurrent(originalAccount)) {
        throw accountError('原同步账本已变化，已暂停同步，请重新打开后核对');
      }
      const result = this.ingestPrepared(prepared, staged);
      committed = true;
      return result;
    };

    this.onChanged('douyin-sync-start');
    try {
      if (this.state.awaitingFirstLogin) {
        throw Object.assign(new Error('请在设置中扫码绑定抖音账号'), { classifiedKind: 'auth_required' });
      }
      await verifyAccount(true);
      assertCurrent();

      const existingVideoIds = new Set(
        this.store.tasks.map((t) => String(t.videoId || '').trim()).filter(Boolean)
      );

      // 2A. 首次建档规则（baselineInitialized === false）：记满 30 条去重基线，仅推排最前的 10 条
      if (!this.state.baselineInitialized) {
        const collectedSet = new Set();
        const topTen = [];
        let positionsRead = 0;
        let cursor = '';
        let reachedEnd = false;
        let historyFloor = '';
        const maxBaselinePages = 10;

        for (let page = 0; page < maxBaselinePages; page++) {
          const pageRes = await fetchPage(cursor);
          if (!cursor && pageRes.hasMore) historyFloor = favoriteTime(pageRes.nextCursor);
          for (const it of pageRes.items) {
            if (collectedSet.has(it.videoId)) continue;
            collectedSet.add(it.videoId);
            // 前十按原始位置算，重复或无效作品不能让第十一条补位。
            if (positionsRead + it.pageIndex < BASELINE_INITIAL_PUSH_COUNT) topTen.push(it);
            if (collectedSet.size === BASELINE_TARGET_COUNT) break;
          }
          if (collectedSet.size === BASELINE_TARGET_COUNT) {
            reachedEnd = !pageRes.hasMore && positionsRead + pageRes.rawCount <= BASELINE_TARGET_COUNT;
            break;
          }
          if (!pageRes.hasMore) {
            reachedEnd = true;
            break;
          }
          if (!pageRes.nextCursor || pageRes.nextCursor === cursor) break;
          positionsRead += pageRes.rawCount;
          cursor = pageRes.nextCursor;
        }

        if (collectedSet.size < BASELINE_TARGET_COUNT && !reachedEnd) {
          const incompleteErr = new Error('首次建立去重基线未收集满 30 条收藏，将在下轮重试');
          incompleteErr.classifiedKind = 'network_error';
          throw incompleteErr;
        }

        // 取排最前的前 10 个位置作品，过滤掉已在 store.tasks（含 done: true）中存在的 videoId
        const toPush = topTen.filter((it) => !existingVideoIds.has(it.videoId));

        const pushRes = commit(await prepare(toPush));
        this.state.knownIds = [...collectedSet];
        this.state.historyComplete = reachedEnd;
        this.state.historyFloor = historyFloor;
        this.state.baselineInitialized = true;
        this.state.lastSyncAt = Date.now();
        this.state.lastStatus = 'ok';
        this.state.lastAddedCount = pushRes.syncedCount;
        this.state.lastMessage = pushRes.syncedCount > 0
          ? `已完成首次建档（记录 ${this.state.knownIds.length} 条基线，导入最近 ${pushRes.syncedCount} 条收藏）`
          : `已完成首次建档（记录 ${this.state.knownIds.length} 条基线，最近 10 条均已在口袋中）`;
        this.persistState();
        this.isSyncing = false;

        if (pushRes.needSummarizeIds.length > 0) {
          this.enqueueSummarize(pushRes.needSummarizeIds, { deep: false });
        }
        this.onChanged('douyin-sync');

        return {
          ok: true,
          status: 'ok',
          syncedCount: pushRes.syncedCount,
          queuedSummarizeCount: pushRes.queuedSummarizeCount,
          baselineInitialized: true,
          knownCount: this.state.knownIds.length,
          message: this.state.lastMessage
        };
      }

      // 2B. 每轮最多翻 4 页。扫描过程中不修改已保存的账本。
      const scan = await readWindow(this.state, fetchPage, INCREMENTAL_MAX_PAGES, BASELINE_TARGET_COUNT, reason);
      const newItems = scan.items;
      const toPush = newItems.filter(it => !existingVideoIds.has(it.videoId));
      const nextCreatedAt = positionItems(this.state, this.store.tasks, scan.order, toPush, TASK_SPACING_MS);
      const pushRes = commit(await prepare(toPush));
      if (scan.knownIds) this.state.knownIds = scan.knownIds.slice(0, MAX_KNOWN_IDS);
      delete this.state.pendingPage;
      delete this.state.resumeScan;
      // 已完整建档的列表在本次跨轮核对结束前仍以原来的边界为准。
      if (!scan.pendingPage && !scan.resumeScan && scan.knownIds?.length > MAX_KNOWN_IDS) this.state.historyComplete = false;
      if (scan.pendingPage) {
        this.state.pendingPage = { ...scan.pendingPage, nextCreatedAt };
      } else if (scan.resumeScan) {
        this.state.resumeScan = scan.resumeScan;
      } else if (scan.firstTime) {
        this.state.historyFloor = scan.firstTime;
      }
      if (scan.missingBoundary) throw new Error('未找到上次收藏的边界，已暂停导入以免混入历史作品');
      if (scan.restarted) throw new Error('收藏翻页进度已失效，下次将从顶部重新核对，已保存的作品不会重复导入');
      const notice = '部分收藏无法确认新旧，暂不导入，下次继续核对';
      if (scan.uncertain) this.state.historyUncertain = true;
      else delete this.state.historyUncertain;

      if (newItems.length === 0) {
        this.state.lastSyncAt = Date.now();
        this.state.lastStatus = 'ok';
        this.state.lastAddedCount = 0;
        this.state.lastMessage = scan.pendingPage || scan.resumeScan ? '本轮暂无新收藏，下轮将继续核对' : '已是最新，暂无新收藏';
        if (scan.uncertain) this.state.lastMessage = notice;
        this.persistState();
        this.isSyncing = false;
        this.onChanged('douyin-sync');

        return {
          ok: true,
          status: 'ok',
          syncedCount: 0,
          queuedSummarizeCount: 0,
          baselineInitialized: true,
          knownCount: this.state.knownIds.length,
          message: this.state.lastMessage
        };
      }

      this.state.lastSyncAt = Date.now();
      this.state.lastStatus = 'ok';
      this.state.lastAddedCount = pushRes.syncedCount;
      this.state.lastMessage = pushRes.syncedCount > 0
        ? `新同步 ${pushRes.syncedCount} 条抖音收藏`
        : `检测到 ${newItems.length} 条新记录（均已在待办口袋中）`;
      if (scan.uncertain) this.state.lastMessage += '。' + notice;
      this.persistState();
      this.isSyncing = false;

      if (pushRes.needSummarizeIds.length > 0) {
        this.enqueueSummarize(pushRes.needSummarizeIds, { deep: false });
      }
      this.onChanged('douyin-sync');

      return {
        ok: true,
        status: 'ok',
        syncedCount: pushRes.syncedCount,
        queuedSummarizeCount: pushRes.queuedSummarizeCount,
        baselineInitialized: true,
        knownCount: this.state.knownIds.length,
        message: this.state.lastMessage
      };
    } catch (err) {
      if (err?.code === 'STORE_READ_ONLY') throw err;
      const cls = classifyCliError(err, '同步抖音收藏失败');
      this.syncError = cls;
      // 未确认归属时只显示本轮错误，连失败状态也不写入旧账本和备份。
      if (committed && verified && revision === this.accountRevision && originalAccount === this.state.openId) {
        this.state.lastStatus = cls.kind;
        this.state.lastAddedCount = 0;
        this.state.lastMessage = cls.message;
        this.persistState();
      }
      this.isSyncing = false;
      this.onChanged('douyin-sync-error');

      return {
        ok: false,
        status: cls.kind,
        syncedCount: 0,
        queuedSummarizeCount: 0,
        baselineInitialized: Boolean(this.state.baselineInitialized),
        knownCount: this.state.knownIds.length,
        message: cls.message
      };
    } finally {
      if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

module.exports = {
  DouyinAutoSyncManager,
  resolveDouyinCliBinary,
  buildDirectEnv,
  parseBigIntSafeJson,
  detectImageFormatByMagicBytes,
  pickOrderedImageCandidates,
  downloadBufferDirect,
  classifyCliError
};
