const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { extractWorkId } = require('./douyin-url');
const { spawn, execFile } = require('child_process');
const { StringDecoder } = require('string_decoder');
const { isRuntimeIsolated, recordIsolationAudit, isPathInsideDir } = require('./env-config');
const {
  TRANSCRIPTION_POLICY,
  computeDynamicHardTimeoutMs,
  computeRemainingSegmentWindowMs,
  computeDownloadActiveWindowMs,
  computeFfmpegPhaseWindowMs
} = require('./transcription-retry');

const PYTHON_FLAGS = Object.freeze(['-I', '-B', '-X', 'utf8']);

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function isManagedPython(filePath, embeddedLock = null) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    const runtimeRoot = path.resolve(path.dirname(filePath), '..');
    const markerPath = path.join(runtimeRoot, 'pocket-python-runtime.json');
    const lockPath = path.join(runtimeRoot, 'requirements.lock');
    const markerStat = fs.lstatSync(markerPath);
    const lockStat = fs.lstatSync(lockPath);
    if (!markerStat.isFile() || markerStat.isSymbolicLink() ||
        !lockStat.isFile() || lockStat.isSymbolicLink()) return false;
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    return marker?.format === 1 && marker.lockSha256 === sha256File(lockPath) &&
      (!embeddedLock || (marker.portable === true && marker.lockSha256 === sha256File(embeddedLock)));
  } catch {
    return false;
  }
}

// 便携包必须自给自足，缺失或损坏时不调用用户电脑上的同名程序。
function embeddedRuntime(mainDir) {
  const appDir = path.resolve(mainDir, '..', '..');
  if (path.basename(path.dirname(appDir)).toLowerCase() !== 'resources') return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
    if (!Object.hasOwn(manifest, 'pocketEmbeddedPython')) return null;
    const meta = manifest.pocketEmbeddedPython;
    const root = path.resolve(appDir, '..', '..', 'python');
    const executable = path.join(root, 'Scripts', 'python.exe');
    const ffmpeg = path.resolve(root, meta.ffmpeg);
    // 打包时核验散列。调用前只检查文件和大小，避免主线程每次读取整套动态库。
    const files = Object.entries(meta.ffmpegSizes);
    if (isManagedPython(executable, path.join(appDir, 'python', 'requirements.lock')) &&
        sha256File(executable) === meta.pythonSha256 &&
        meta.ffmpeg === 'Scripts/ffmpeg-tas/ffmpeg.exe' && files.length === 8 &&
        Object.hasOwn(meta.ffmpegSizes, 'ffmpeg.exe') && files.every(([name, size]) => {
          if (name !== 'ffmpeg.exe' && !/^[a-z0-9]+-\d+\.dll$/.test(name)) return false;
          const stat = fs.lstatSync(path.join(path.dirname(ffmpeg), name));
          return stat.isFile() && stat.size === size && size > 0;
        }) &&
        [root, executable, ffmpeg].every(file => fs.realpathSync.native(file).toLowerCase() === file.toLowerCase())) {
      return { executable, ffmpeg };
    }
  } catch { /* 统一提示重新解压，禁止损坏时回退到 PATH */ }
  throw Object.assign(new Error('便携版转写组件缺失或损坏，请重新完整解压。'), {code:'PYTHON_RUNTIME_INVALID'});
}

function resolvePythonRuntime({
  scriptPath = path.join(__dirname, 'transcribe-audio.py'),
  env = process.env,
  execPath = process.execPath
} = {}) {
  const embedded = embeddedRuntime(__dirname) || embeddedRuntime(path.dirname(scriptPath));
  if (embedded) return embedded;
  const explicit = String(env.POCKET_PYTHON_EXE || '').trim();
  if (explicit) {
    if (!path.isAbsolute(explicit) || !isManagedPython(explicit)) {
      const err = new Error('POCKET_PYTHON_EXE 必须指向经过锁文件核验的项目 Python 环境');
      err.code = 'PYTHON_RUNTIME_INVALID';
      throw err;
    }
    return { executable: explicit };
  }

  const candidates = [
    path.resolve(path.dirname(scriptPath), '..', '..', 'python', 'runtime', 'Scripts', 'python.exe'),
    path.resolve(path.dirname(execPath), 'python', 'Scripts', 'python.exe')
  ];
  return { executable: candidates.find(file => isManagedPython(file)) || 'python' };
}

function resolvePythonExecutable(options) {
  return resolvePythonRuntime(options).executable;
}

function buildPythonInvocation({ scriptPath, env = process.env, execPath = process.execPath }) {
  const runtime = resolvePythonRuntime({ scriptPath, env, execPath });
  const { executable } = runtime;
  const managed = executable !== 'python';
  return {
    ...runtime,
    args: managed ? [...PYTHON_FLAGS, scriptPath] : [scriptPath],
    managed
  };
}

let currentTranscriberEnvConfig = null;
function setTranscriberEnvConfig(envCfg) {
  currentTranscriberEnvConfig = envCfg || null;
}
function isTranscriberIsolated(explicitEnvCfg = null) {
  return isRuntimeIsolated(explicitEnvCfg || currentTranscriberEnvConfig, currentTranscriberEnvConfig);
}

function assertTranscriberWritable(explicitEnvCfg = null) {
  const cfg = explicitEnvCfg || currentTranscriberEnvConfig;
  if (!cfg?.dataReadOnly) return;
  const err = new Error('数据读取异常，当前处于只读保护状态，已暂停视频转写和图片写入');
  err.code = 'STORE_READ_ONLY';
  throw err;
}

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';

/**
 * 解析 WebVTT / SRT 字幕文本为干净段落
 */
function cleanSubtitlePayload(raw) {
  const txt = String(raw || '').trim();
  if (!txt) return '';
  try {
    const j = JSON.parse(txt);
    const arr = j.utterances || j.body || j.subtitles || j.captions || [];
    if (Array.isArray(arr) && arr.length > 0) {
      return arr.map((it) => String(it.text || it.content || '').trim()).filter(Boolean).join('，');
    }
  } catch {}
  return txt
    .replace(/^WEBVTT.*$/gim, '')
    .replace(/^\d+\s*$/gm, '')
    .replace(/\d{2}:\d{2}[:.]\d{2,3}\s*-->\s*\d{2}:\d{2}[:.]\d{2,3}.*$/gm, '')
    .replace(/<[^>]+>/g, '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .join('，');
}

/**
 * 使用 Electron 独立内存会话分区（不读取个人账号 Cookie、静音后台运行）加载分享链接，
 * 自动捕获：
 *   1) 视频真实标题与作者
 *   2) 平台自带字幕轨（若有则秒读免转写）
 *   3) 真实无水印媒体流地址（供抽离人声转文字）
 */
async function sniffDouyinMediaViaHiddenWebview(shareUrl, envCfg = null) {
  if (isTranscriberIsolated(envCfg)) {
    recordIsolationAudit(envCfg || currentTranscriberEnvConfig, 'network-blocked', 'webview-media-sniff-blocked', { shareUrl });
    return null;
  }
  let electron;
  try {
    electron = require('electron');
  } catch {
    return null;
  }
  if (!electron || !electron.BrowserWindow || !electron.app?.isReady()) {
    return null;
  }

  const { BrowserWindow, session } = electron;
  // 每次使用纯内存无痕分区（不带 persist: 前缀，关闭即清空，不携带用户任何抖音账号信息）
  const partitionName = `temp-sniff-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const ses = session.fromPartition(partitionName);
  // 抖音及国内 CDN 走本机宽带直连最快最稳，不走境外代理
  await ses.setProxy({ mode: 'direct' }).catch(() => {});

  const capturedMediaUrls = [];
  const capturedSubtitleUrls = [];

  ses.webRequest.onBeforeRequest((details, callback) => {
    const u = details.url || '';
    // 拦截唤起手机 App 的自定义协议（如 snssdk1128://），让网页安静留在当前页加载视频流
    if (!/^https?:|^data:|^blob:|^about:/i.test(u)) {
      return callback({ cancel: true });
    }
    if (
      /douyinvod\.com|bytevcloudcdn\.com|aweme\/v1\/play|video\/tos|\.mp4(\?|$)|\.m4a(\?|$)/i.test(u) &&
      !/\.js(\?|$)|\.css(\?|$)|\.png|\.jpg|\.jpeg|\.webp/i.test(u)
    ) {
      capturedMediaUrls.push(u.replace('/playwm/', '/play/'));
    }
    if (/subtitle|webvtt|caption/i.test(u) && /^https?:/i.test(u)) {
      capturedSubtitleUrls.push(u);
    }
    callback({});
  });

  const win = new BrowserWindow({
    width: 390,
    height: 844,
    show: false,
    skipTaskbar: true,
    webPreferences: {
      session: ses,
      contextIsolation: true,
      nodeIntegration: false,
      autoplayPolicy: 'no-user-gesture-required'
    }
  });

  try {
    win.webContents.setAudioMuted(true);
    win.webContents.setUserAgent(MOBILE_UA);
    win.webContents.on('will-navigate', (e, url) => {
      if (!/^https?:/i.test(url)) e.preventDefault();
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    const vidFromInput = extractWorkId(String(shareUrl || ''));
    const targetUrl = vidFromInput
      ? `https://www.iesdouyin.com/share/video/${vidFromInput}/`
      : shareUrl;

    await win.loadURL(targetUrl).catch(() => {});

    let domData = null;
    let redirectedToShare = false;
    for (let i = 0; i < 18; i++) {
      await new Promise((r) => setTimeout(r, 450));
      if (win.isDestroyed()) break;

      const curUrl = win.webContents.getURL() || '';
      if (!redirectedToShare && !/iesdouyin\.com\/share\/video/i.test(curUrl)) {
        const jumpedVid = extractWorkId(curUrl);
        if (jumpedVid) {
          redirectedToShare = true;
          await win.loadURL(`https://www.iesdouyin.com/share/video/${jumpedVid}/`).catch(() => {});
          continue;
        }
      }

      domData = await win.webContents.executeJavaScript(`
        (() => {
          const v = document.querySelector('video');
          if (v) {
            try { v.muted = true; v.play().catch(() => {}); } catch {}
          }
          const src = v
            ? (v.currentSrc || v.src || (v.querySelector('source') && v.querySelector('source').src) || '')
            : '';
          const descEl = document.querySelector('[class*="desc"], [class*="title"], h1');
          const authorEl = document.querySelector('[class*="nickname"], [class*="author"], [class*="name"]');
          return {
            finalUrl: location.href,
            docTitle: document.title || '',
            desc: descEl ? descEl.innerText.trim() : '',
            author: authorEl ? authorEl.innerText.trim() : '',
            videoSrc: src,
            durationSec: v && Number.isFinite(v.duration) && v.duration > 0 ? Math.round(v.duration) : 0
          };
        })()
      `).catch(() => null);

      const hasValidSrc = domData?.videoSrc && /^https?:/i.test(domData.videoSrc);
      if (hasValidSrc || capturedMediaUrls.length > 0) {
        break;
      }
    }

    const mediaUrl =
      (domData?.videoSrc && /^https?:/i.test(domData.videoSrc) ? domData.videoSrc.replace('/playwm/', '/play/') : '') ||
      capturedMediaUrls[0] ||
      '';

    let cleanTitle = String(domData?.desc || domData?.docTitle || '')
      .replace(/\s*-\s*抖音.*$/i, '')
      .replace(/#[^\s#]+/g, '')
      .trim();
    if (/验证码|中间页|安全验证/i.test(cleanTitle)) {
      cleanTitle = '';
    }

    // 若捕获到了现成软字幕文件，优先尝试拉取
    let subtitleText = '';
    if (capturedSubtitleUrls.length > 0) {
      try {
        const subResp = await ses.fetch(capturedSubtitleUrls[0]);
        if (subResp.ok) {
          subtitleText = cleanSubtitlePayload(await subResp.text());
        }
      } catch {}
    }

    return {
      title: cleanTitle.slice(0, 70),
      author: String(domData?.author || '').replace(/^@+/, '').trim(),
      mediaUrl,
      subtitleText,
      durationSec: Number(domData?.durationSec) > 0 ? Math.round(Number(domData.durationSec)) : 0,
      referer: domData?.finalUrl || targetUrl
    };
  } finally {
    if (!win.isDestroyed()) {
      win.destroy();
    }
  }
}

const IDLE_TIMEOUT_MS = TRANSCRIPTION_POLICY.idleTimeoutMs;
const STALL_TIMEOUT_MS = TRANSCRIPTION_POLICY.stallTimeoutMs;
const HARD_TIMEOUT_MS = TRANSCRIPTION_POLICY.baseSafetyCeilingMs;

function createTranscriptionTimeoutError(code, message) {
  const err = new Error(message);
  err.code = code;
  err.retryable = true;
  return err;
}

function createShutdownAbortError() {
  const err = new Error('应用正在退出，已暂停在途视频语音转写，下次启动后将自动继续');
  err.code = 'TRANSCRIPTION_ABORTED_BY_SHUTDOWN';
  err.abortedByShutdown = true;
  err.retryable = false;
  return err;
}

function createProcessCrashError(message) {
  const err = new Error(message);
  err.code = 'TRANSCRIPTION_PROCESS_CRASHED';
  err.retryable = true;
  return err;
}

// 追踪活跃转写子进程与本次运行创建的托管工作目录，确保仅清理自身归属的临时目录
const activeTranscribeJobs = new Set();
const ownedWorkDirs = new Map();
const ASR_OWNER_SUFFIX = '.owner.json';
let transcriberShuttingDown = false;

function resetTranscriberShutdownState() {
  transcriberShuttingDown = false;
}

function hasExited(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0); // 只探测进程。拒绝访问等不确定情况一律保留。
    return false;
  } catch (err) {
    return err.code === 'ESRCH';
  }
}

// 强退或断电后，只回收本安装位置内有归属标记且两个进程均已结束的任务。
function cleanupAbandonedWorkDirs(root) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(ASR_OWNER_SUFFIX)) continue;
    const folder = entry.name.slice(0, -ASR_OWNER_SUFFIX.length);
    if (!/^pocket_asr_[a-zA-Z0-9]{6}$/.test(folder)) continue;
    const dir = path.join(root, folder);
    const known = ownedWorkDirs.get(dir);
    if (known) {
      if (known.retryLater) rmDirWithRetry(dir);
      continue;
    }
    try {
      const marker = dir + ASR_OWNER_SUFFIX;
      const stat = fs.lstatSync(marker);
      if (!stat.isFile() || stat.size > 256) continue;
      const job = JSON.parse(fs.readFileSync(marker, 'utf8'));
      if (job.folder !== folder || !hasExited(job.owner) || !hasExited(job.worker)) continue;
      const info = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (info && (!info.isDirectory() || fs.realpathSync(dir) !== dir)) continue;
      ownedWorkDirs.set(dir, { root, marker });
      rmDirWithRetry(dir);
    } catch { /* 缺少可信标记或目录状态变化，保留原件。 */ }
  }
}

// 正式安装和便携版的 data 均位于各自的应用根目录，媒体临时文件与记录分开放置。
function createTranscriptionWorkDir(cfg) {
  try {
    let root = fs.realpathSync(path.dirname(cfg.dataDir));
    for (const name of ['runtime', 'asr-temp']) {
      root = path.join(root, name);
      if (!fs.existsSync(root)) fs.mkdirSync(root, { mode: 0o700 });
      if (!fs.lstatSync(root).isDirectory() || fs.realpathSync(root) !== root) {
        throw new Error('临时目录路径异常');
      }
    }
    cleanupAbandonedWorkDirs(root);
    const dir = fs.mkdtempSync(path.join(root, 'pocket_asr_'));
    ownedWorkDirs.set(dir, { root });
    return dir;
  } catch (cause) {
    throw new Error('无法创建转写临时目录，请检查收藏口袋所在磁盘的剩余空间和目录写入权限。', { cause });
  }
}

function rmDirWithRetry(dirPath, retries = 5, delayMs = 350) {
  const job = ownedWorkDirs.get(dirPath);
  if (!job || path.dirname(dirPath) !== job.root || !path.basename(dirPath).startsWith('pocket_asr_')) return;
  job.retryLater = false;

  const attempt = (left) => {
    try {
      if (ownedWorkDirs.get(dirPath) !== job || fs.realpathSync(job.root) !== job.root) return;
      if (fs.existsSync(dirPath)) {
        if (fs.realpathSync(dirPath) !== dirPath || !isPathInsideDir(dirPath, job.root, { allowEqual: false })) return;
        fs.rmSync(dirPath, { recursive: true, force: true });
      }
      // 标记在媒体目录外，Python 或 Node 只清掉部分文件时仍能在下次转写回收。
      if (job.marker) fs.rmSync(job.marker, { force: true });
      ownedWorkDirs.delete(dirPath);
    } catch {
      if (left > 0) {
        setTimeout(() => attempt(left - 1), delayMs);
      } else {
        job.retryLater = true;
      }
    }
  };
  attempt(retries);
}

function killProcessTree(proc, onDone = () => {}) {
  if (!proc) return onDone();
  const pid = proc.pid;
  if (process.platform === 'win32' && pid) {
    execFile(
      'taskkill.exe',
      ['/pid', String(pid), '/T', '/F'],
      { windowsHide: true, timeout: 4000 },
      () => {
        try { proc.kill(); } catch {}
        onDone();
      }
    );
    return;
  }
  try { proc.kill('SIGTERM'); } catch {}
  setTimeout(() => {
    try { proc.kill('SIGKILL'); } catch {}
    onDone();
  }, 500);
}

function cleanupActiveTranscribeJobs() {
  transcriberShuttingDown = true;
  for (const job of [...activeTranscribeJobs]) {
    job.abortedByShutdown = true;
    activeTranscribeJobs.delete(job);
    killProcessTree(job.proc, () => rmDirWithRetry(job.workDir));
  }
}

function formatTimeoutLabel(ms) {
  return ms >= 60000
    ? `${Math.max(1, Math.round(ms / 60000))} 分钟`
    : `${Math.max(1, Math.round(ms / 1000))} 秒`;
}

function monitorTranscriptionProcess({
  proc,
  onStep = () => {},
  idleTimeoutMs = IDLE_TIMEOUT_MS,
  stallTimeoutMs = STALL_TIMEOUT_MS,
  hardTimeoutMs = HARD_TIMEOUT_MS,
  initialDurationSec = 0,
  isAbortedByShutdown = () => false,
  onTimeout = () => {},
  onDeadlineExtended = () => {},
  clock = { setTimeout, clearTimeout }
}) {
  return new Promise((resolve, reject) => {
    const readNow = () => (typeof clock.now === 'number' ? clock.now : Date.now());
    const startedAt = readNow();
    const stdoutChunks = [];
    const stderrDecoder = new StringDecoder('utf8');
    let realErr = '';
    let stderrLineBuf = '';
    let lastProgressStep = '';
    let settled = false;
    let idleTimer = null;
    let stallTimer = null;
    let hardTimer = null;

    let knownDurationSec = Math.max(0, Number(initialDurationSec) || 0);
    let knownTotalSegments = 0;
    let lastDoneSegments = 0;
    let lastDownloadBytes = 0;
    let currentDownloadAttempt = 0;
    let currentPhase = '';
    let hasStructuredMeta = false;
    const initialBudgetMs = knownDurationSec > 0
      ? Math.max(hardTimeoutMs, computeDynamicHardTimeoutMs({ durationSec: knownDurationSec }))
      : hardTimeoutMs;
    let hardDeadlineAt = startedAt + initialBudgetMs;

    const clearTimers = () => {
      if (idleTimer) {
        clock.clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (stallTimer) {
        clock.clearTimeout(stallTimer);
        stallTimer = null;
      }
      if (hardTimer) {
        clock.clearTimeout(hardTimer);
        hardTimer = null;
      }
    };

    const failWithTimeout = (code, message) => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (isAbortedByShutdown()) {
        reject(createShutdownAbortError());
        return;
      }
      let termination;
      try {
        termination = onTimeout();
      } catch {
        termination = null;
      }
      Promise.resolve(termination)
        .catch(() => {})
        .then(() => reject(createTranscriptionTimeoutError(code, message)));
    };

    const scheduleHardTimer = () => {
      if (settled) return;
      if (hardTimer) {
        clock.clearTimeout(hardTimer);
        hardTimer = null;
      }
      const remainingMs = Math.max(1, hardDeadlineAt - readNow());
      const totalSpanLabel = formatTimeoutLabel(hardDeadlineAt - startedAt);
      hardTimer = clock.setTimeout(() => {
        failWithTimeout(
          'TRANSCRIPTION_HARD_TIMEOUT',
          `抽离视频人声转文字超时（已达 ${totalSpanLabel}最长处理上限）`
        );
      }, remainingMs);
    };

    const resetIdleTimer = () => {
      if (settled) return;
      if (idleTimer) clock.clearTimeout(idleTimer);
      idleTimer = clock.setTimeout(() => {
        failWithTimeout(
          'TRANSCRIPTION_IDLE_TIMEOUT',
          `抽离视频人声转文字超时（连续 ${Math.round(idleTimeoutMs / 1000)} 秒无进度响应）`
        );
      }, idleTimeoutMs);
    };

    const resetStallTimer = () => {
      if (settled || !hasStructuredMeta || !(stallTimeoutMs > 0)) return;
      if (stallTimer) {
        clock.clearTimeout(stallTimer);
        stallTimer = null;
      }
      if (currentPhase === 'ffmpeg') return;
      stallTimer = clock.setTimeout(() => {
        failWithTimeout(
          'TRANSCRIPTION_STALL_TIMEOUT',
          `抽离视频人声转文字超时（连续 ${Math.round(stallTimeoutMs / 1000)} 秒无实质分段或下载进展）`
        );
      }, stallTimeoutMs);
    };

    const extendHardDeadline = (candidateDeadline) => {
      if (candidateDeadline > hardDeadlineAt) {
        hardDeadlineAt = candidateDeadline;
        scheduleHardTimer();
        if (typeof onDeadlineExtended === 'function') {
          try {
            onDeadlineExtended({ phase: currentPhase, hardDeadlineAt, now: readNow() });
          } catch {}
        }
      }
    };

    const handleProgressMeta = (rawJson) => {
      let meta;
      try {
        meta = JSON.parse(rawJson);
      } catch {
        return;
      }
      if (!meta || typeof meta !== 'object') return;
      hasStructuredMeta = true;
      resetIdleTimer();

      if (meta.kind === 'duration') {
        const dur = Math.max(0, Number(meta.durationSec) || 0);
        if (dur > knownDurationSec) {
          knownDurationSec = dur;
          extendHardDeadline(startedAt + computeDynamicHardTimeoutMs({
            durationSec: knownDurationSec,
            totalSegments: knownTotalSegments
          }));
        }
        resetStallTimer();
        return;
      }

      if (meta.kind === 'download_attempt') {
        const attempt = Math.max(0, Math.round(Number(meta.attempt) || 0));
        if (attempt > currentDownloadAttempt) {
          currentDownloadAttempt = attempt;
          lastDownloadBytes = 0;
          currentPhase = 'download';
        }
        if (!stallTimer) {
          resetStallTimer();
        }
        return;
      }

      if (meta.kind === 'segments') {
        const segs = Math.max(0, Math.round(Number(meta.totalSegments) || 0));
        const dur = Math.max(0, Number(meta.durationSec) || 0);
        if (dur > knownDurationSec) knownDurationSec = dur;
        if (segs > knownTotalSegments) knownTotalSegments = segs;
        currentPhase = 'asr';
        extendHardDeadline(Math.max(
          startedAt + computeDynamicHardTimeoutMs({
            durationSec: knownDurationSec,
            totalSegments: knownTotalSegments
          }),
          readNow() + computeRemainingSegmentWindowMs({
            doneSegments: lastDoneSegments,
            totalSegments: knownTotalSegments
          })
        ));
        resetStallTimer();
        return;
      }

      if (meta.kind === 'advance') {
        if (meta.phase === 'download') {
          const attempt = Math.max(0, Math.round(Number(meta.attempt) || 0));
          if (attempt > currentDownloadAttempt) {
            currentDownloadAttempt = attempt;
            lastDownloadBytes = 0;
          }
          const bytes = Math.max(0, Number(meta.bytes) || 0);
          if (bytes > lastDownloadBytes) {
            lastDownloadBytes = bytes;
            currentPhase = 'download';
            extendHardDeadline(readNow() + computeDownloadActiveWindowMs());
            resetStallTimer();
          }
        } else if (meta.phase === 'ffmpeg') {
          currentPhase = 'ffmpeg';
          const streamBytes = Math.max(lastDownloadBytes, Number(meta.bytes) || 0);
          extendHardDeadline(readNow() + computeFfmpegPhaseWindowMs({
            durationSec: knownDurationSec,
            streamBytes
          }));
          if (stallTimer) {
            clock.clearTimeout(stallTimer);
            stallTimer = null;
          }
        } else if (meta.phase === 'asr') {
          const done = Math.max(0, Math.round(Number(meta.doneSegments) || 0));
          const total = Math.max(knownTotalSegments, Math.round(Number(meta.totalSegments) || 0));
          if (total > knownTotalSegments) knownTotalSegments = total;
          if (done > lastDoneSegments) {
            lastDoneSegments = done;
            currentPhase = 'asr';
            extendHardDeadline(readNow() + computeRemainingSegmentWindowMs({
              doneSegments: lastDoneSegments,
              totalSegments: knownTotalSegments
            }));
            resetStallTimer();
          }
        }
      }
    };

    const handleStderrLine = (rawLine) => {
      const line = String(rawLine || '');
      if (line.startsWith('PROGRESS_META:')) {
        handleProgressMeta(line.slice('PROGRESS_META:'.length).trim());
        return;
      }
      if (line.startsWith('PROGRESS:')) {
        resetIdleTimer();
        const msg = line.slice('PROGRESS:'.length).trim();
        if (msg) {
          lastProgressStep = msg;
          if (typeof onStep === 'function') {
            try { onStep(msg); } catch {}
          }
        }
      } else if (line.trim()) {
        realErr += (realErr ? '\n' : '') + line;
      }
    };

    resetIdleTimer();
    scheduleHardTimer();

    proc.stdout.on('data', (d) => {
      resetIdleTimer();
      resetStallTimer();
      stdoutChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d));
    });
    proc.stderr.on('data', (d) => {
      stderrLineBuf += stderrDecoder.write(Buffer.isBuffer(d) ? d : Buffer.from(d));
      const lines = stderrLineBuf.split(/\r?\n/);
      stderrLineBuf = lines.pop() || '';
      for (const ln of lines) handleStderrLine(ln);
    });
    proc.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (isAbortedByShutdown()) {
        reject(createShutdownAbortError());
        return;
      }
      reject(new Error(`启动 Python 语音识别失败: ${e.message}`));
    });
    proc.on('close', (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimers();
      const tailDecoded = stderrDecoder.end();
      if (tailDecoded) stderrLineBuf += tailDecoded;
      if (stderrLineBuf) handleStderrLine(stderrLineBuf);
      if (isAbortedByShutdown()) {
        return reject(createShutdownAbortError());
      }
      const trimmed = Buffer.concat(stdoutChunks).toString('utf8').trim();
      if (!trimmed) {
        const errTail = realErr.trim().slice(-240);
        if (errTail) {
          return reject(createProcessCrashError(errTail));
        }
        const codePart = exitCode !== null && exitCode !== undefined ? `退出码 ${exitCode}` : '未知退出码';
        const sigPart = signal ? `，信号 ${signal}` : '';
        const stepPart = lastProgressStep ? `，停在：${lastProgressStep}` : '';
        return reject(createProcessCrashError(`语音转写进程异常中断（${codePart}${sigPart}${stepPart}）`));
      }
      try {
        const lines = trimmed.split(/\r?\n/);
        resolve(JSON.parse(lines[lines.length - 1]));
      } catch {
        reject(createProcessCrashError(`解析转写结果失败: ${trimmed.slice(0, 160)}`));
      }
    });
  });
}

/**
 * 调用 Python 脚本解析媒体流、抽离人声并请求配置的语音识别服务转成逐字稿，结束后清理临时目录
 * 支持按行解析 stderr 的 PROGRESS: 实时进度并驱动双定时器保活（活跃看门狗 + 12 分钟硬上限）
 * 由 Node 端托管 workDir。Windows 下超时或退出时尝试终止子进程树，并重试清理本次工作目录
 */
function runPythonAudioTranscribe({
  shareUrl = '',
  mediaUrl = '',
  imagesDir = '',
  apiKey,
  provider = 'siliconflow',
  model = 'FunAudioLLM/SenseVoiceSmall',
  referer,
  durationSec = 0,
  onStep = () => {},
  idleTimeoutMs = IDLE_TIMEOUT_MS,
  stallTimeoutMs = STALL_TIMEOUT_MS,
  hardTimeoutMs = HARD_TIMEOUT_MS,
  scriptPath = path.join(__dirname, 'transcribe-audio.py'),
  envConfig = null
}) {
  assertTranscriberWritable(envConfig);
  if (transcriberShuttingDown) {
    return Promise.reject(createShutdownAbortError());
  }
  if (isTranscriberIsolated(envConfig)) {
    const activeCfg = envConfig || currentTranscriberEnvConfig;
    recordIsolationAudit(activeCfg, 'network-blocked', 'python-transcribe-subprocess-blocked', {
      shareUrl,
      mediaUrl
    });
    return Promise.resolve({
      ok: false,
      isolatedBlocked: true,
      error: '隔离环境下已禁止外部视频流下载与云端语音转写网络请求'
    });
  }
  assertTranscriberWritable(envConfig);
  const workDir = createTranscriptionWorkDir(envConfig || currentTranscriberEnvConfig);
  let proc;
  try {
    const invocation = buildPythonInvocation({ scriptPath });
    // Windows 环境变量名不区分大小写。只覆盖本次 Python 及其 FFmpeg 子进程。
    const childEnv = { ...process.env };
    for (const name of Object.keys(childEnv)) {
      if (/^(TEMP|TMP|TMPDIR)$/i.test(name)) delete childEnv[name];
    }
    proc = spawn(invocation.executable, invocation.args, {
      windowsHide: true,
      env: {
        ...childEnv,
        TEMP: workDir,
        TMP: workDir,
        TMPDIR: workDir,
        ...(invocation.ffmpeg ? { IMAGEIO_FFMPEG_EXE: invocation.ffmpeg } : {}),
        PYTHONIOENCODING: 'utf-8',
        ...(invocation.managed ? {
          PYTHONDONTWRITEBYTECODE: '1',
          PYTHONNOUSERSITE: '1'
        } : {}),
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        ALL_PROXY: '',
        http_proxy: '',
        https_proxy: '',
        all_proxy: ''
      }
    });
  } catch (err) {
    rmDirWithRetry(workDir);
    throw err;
  }
  // Python 在收到 stdin 之前等待。用独占创建避免覆盖文件，标记不含链接、密钥或正文。
  if (proc.pid) {
    try {
      const marker = workDir + ASR_OWNER_SUFFIX;
      fs.writeFileSync(marker, JSON.stringify({
        folder: path.basename(workDir), owner: process.pid, worker: proc.pid
      }), { flag: 'wx', mode: 0o600 });
      ownedWorkDirs.get(workDir).marker = marker;
    } catch { /* 仍由当前作业在结束时清理。下次启动不猜测该目录的归属。 */ }
  }
  const jobRef = { proc, workDir, abortedByShutdown: false };
  activeTranscribeJobs.add(jobRef);
  const pending = monitorTranscriptionProcess({
    proc,
    onStep,
    idleTimeoutMs,
    stallTimeoutMs,
    hardTimeoutMs,
    initialDurationSec: durationSec,
    isAbortedByShutdown: () => Boolean(jobRef.abortedByShutdown || transcriberShuttingDown),
    onTimeout: () => new Promise((resolve) => killProcessTree(proc, resolve))
  }).finally(() => {
    activeTranscribeJobs.delete(jobRef);
    rmDirWithRetry(workDir);
  });
  if (proc.stdin) {
    proc.stdin.on('error', () => {});
    proc.stdin.write(JSON.stringify({
      shareUrl,
      mediaUrl,
      imagesDir,
      apiKey,
      provider,
      model,
      referer,
      durationSec: Math.max(0, Math.round(Number(durationSec) || 0)),
      workDir,
      policy: TRANSCRIPTION_POLICY
    }));
    proc.stdin.end();
  }
  return pending;
}

function toFileUrl(filePathOrUrl) {
  const s = String(filePathOrUrl || '').trim();
  if (!s) return '';
  if (s.startsWith('file:///')) return s;
  const resolved = path.resolve(s).replace(/\\/g, '/');
  return `file:///${resolved}`;
}

function classifyPythonTranscriptionFailure(pyRes) {
  if (!pyRes || typeof pyRes !== 'object' || pyRes.ok || !pyRes.error) return null;
  const base = {
    videoId: pyRes.videoId || '',
    title: pyRes.title || '',
    author: pyRes.author || '',
    durationSec: Number(pyRes.durationSec) > 0 ? Math.round(Number(pyRes.durationSec)) : 0,
    transcript: '',
    errorCode: pyRes.errorCode || '',
    retryable: pyRes.retryable === true
  };
  if (pyRes.missingAsrKey) {
    return {
      ...base,
      missingAsrKey: true,
      reason: pyRes.error,
      errorCode: pyRes.errorCode || 'ASR_AUTH_FAILED',
      retryable: false
    };
  }
  return {
    ...base,
    reason: `视频语音提取未完成：${pyRes.error}`
  };
}

// 温和间隔控制：两次视频解析之间至少间隔 1.8 秒，模拟正常浏览节奏
let lastSniffAt = 0;
async function extractRealVideoTranscript(videoUrl, aiCfg = {}, onStep = () => {}, extraOpts = {}) {
  const activeEnvCfg = extraOpts.envConfig || currentTranscriberEnvConfig;
  assertTranscriberWritable(activeEnvCfg);
  if (isTranscriberIsolated(activeEnvCfg)) {
    recordIsolationAudit(activeEnvCfg, 'network-blocked', 'extract-video-transcript-blocked', {
      videoUrl: String(videoUrl || '')
    });
    if (extraOpts.mockTranscriptResult && typeof extraOpts.mockTranscriptResult === 'object') {
      return extraOpts.mockTranscriptResult;
    }
    const urlStr = String(videoUrl || '');
    if (/nonexistent|no_voice|empty_voice|fail/i.test(urlStr)) {
      return {
        videoId: '',
        title: '',
        author: '',
        transcript: '',
        reason: '隔离模式离线验证：未获取到视频真实语音文稿'
      };
    }
    const vid = extractWorkId(urlStr);
    return {
      videoId: vid,
      title: '',
      author: '@隔离模拟创作者',
      durationSec: 60,
      transcript: '这是隔离环境下生成的本地模拟口播逐字稿，全程未访问任何外部视频网站或语音识别接口。',
      method: 'isolated-mock'
    };
  }

  const waitGap = Math.max(0, 1800 - (Date.now() - lastSniffAt));
  if (waitGap > 0) {
    await new Promise((r) => setTimeout(r, waitGap));
  }
  assertTranscriberWritable(activeEnvCfg);
  lastSniffAt = Date.now();

  const asrKey = (aiCfg.asrApiKey || process.env.SILICONFLOW_API_KEY || process.env.DASHSCOPE_API_KEY || '').trim();
  const asrProvider = aiCfg.asrApiKey
    ? (aiCfg.asrProvider || 'siliconflow')
    : (process.env.DASHSCOPE_API_KEY && !process.env.SILICONFLOW_API_KEY ? 'dashscope' : 'siliconflow');
  const imagesDir = extraOpts.imagesDir || aiCfg.imagesDir || '';
  const isDouyin = /douyin\.com|iesdouyin\.com/i.test(String(videoUrl || ''));

  // 1. 抖音链接优先走轻量级游客 ttwid 直解：
  //    - 若为图文贴：无需 ASR Key 直接下载前 6 张高清兼容原图存入 imagesDir
  //    - 若为真视频：有 ASR Key 则抽人声转文字，缺 ASR Key 则由 Python 返回 missingAsrKey 及解析到的 videoId/title/author
  if (isDouyin) {
    onStep('正在解析抖音作品类型与内容…');
    try {
      const pyRes = await runPythonAudioTranscribe({
        shareUrl: videoUrl,
        imagesDir,
        apiKey: asrKey,
        provider: asrProvider,
        model: aiCfg.asrModel || 'FunAudioLLM/SenseVoiceSmall',
        onStep,
        envConfig: activeEnvCfg
      });
      assertTranscriberWritable(activeEnvCfg);
      const durationSec = Number(pyRes.durationSec) > 0 ? Math.round(Number(pyRes.durationSec)) : 0;
      if (pyRes.ok) {
        const savedImagePaths = Array.isArray(pyRes.savedImagePaths) ? pyRes.savedImagePaths : [];
        const imageUrls = savedImagePaths.map(toFileUrl).filter(Boolean);
        return {
          videoId: pyRes.videoId || '',
          title: pyRes.title || '',
          author: pyRes.author || '',
          durationSec,
          rawDesc: pyRes.rawDesc || '',
          transcript: pyRes.text || '',
          isImagePost: Boolean(pyRes.isImagePost),
          imageCount: pyRes.imageCount || imageUrls.length || 0,
          savedImagePaths,
          imageUrls,
          reason: pyRes.reason || '',
          method: pyRes.isImagePost ? 'douyin-direct-images' : 'douyin-direct-asr'
        };
      }
      const failure = classifyPythonTranscriptionFailure(pyRes);
      if (failure) return failure;
    } catch (err) {
      if (err?.code === 'STORE_READ_ONLY' || err?.code === 'TRANSCRIPTION_ABORTED_BY_SHUTDOWN' || err?.abortedByShutdown) {
        throw err;
      }
      return {
        videoId: '',
        title: '',
        author: '',
        transcript: '',
        reason: `视频语音提取异常：${err.message || err}`,
        errorCode: err?.code || '',
        retryable: err?.retryable === true
      };
    }
  }

  // 2. 其他平台视频链接（如 B站等）或兜底：使用无痕窗口嗅探媒体流
  onStep('正在无痕解析视频声音流…');
  const sniffed = await sniffDouyinMediaViaHiddenWebview(videoUrl, activeEnvCfg);
  assertTranscriberWritable(activeEnvCfg);
  if (!sniffed) {
    return {
      title: '',
      author: '',
      transcript: '',
      reason: '未能解析到该视频的媒体播放流',
      errorCode: 'VIDEO_MEDIA_RESOLVE_FAILED',
      retryable: true
    };
  }

  if (sniffed.subtitleText && sniffed.subtitleText.length >= 15) {
    return {
      title: sniffed.title,
      author: sniffed.author,
      transcript: sniffed.subtitleText,
      method: 'subtitle'
    };
  }

  if (!sniffed.mediaUrl) {
    return {
      title: sniffed.title,
      author: sniffed.author,
      transcript: '',
      reason: '未能解析到该视频的媒体播放流（可能是图文贴或仅限客户端内播放）',
      errorCode: 'VIDEO_MEDIA_RESOLVE_FAILED',
      retryable: true
    };
  }

  if (!asrKey) {
    return {
      title: sniffed.title,
      author: sniffed.author,
      transcript: '',
      missingAsrKey: true,
      reason: '尚未填写硅基流动语音识别密钥，无法将视频声音转为文字'
    };
  }

  onStep('正在抽离人声并调用 SenseVoice 转成原话文字…');
  try {
    const pyFallback = await runPythonAudioTranscribe({
      mediaUrl: sniffed.mediaUrl,
      apiKey: asrKey,
      provider: asrProvider,
      model: aiCfg.asrModel || 'FunAudioLLM/SenseVoiceSmall',
      referer: sniffed.referer,
      durationSec: sniffed.durationSec || 0,
      onStep,
      envConfig: activeEnvCfg
    });
    assertTranscriberWritable(activeEnvCfg);
    if (!pyFallback.ok) {
      const failure = classifyPythonTranscriptionFailure(pyFallback);
      if (failure) {
        return {
          ...failure,
          title: failure.title || sniffed.title || '',
          author: failure.author || sniffed.author || '',
          durationSec: failure.durationSec || sniffed.durationSec || 0
        };
      }
      throw new Error(pyFallback.error || '语音转写失败');
    }

    return {
      title: sniffed.title,
      author: sniffed.author,
      durationSec: Number(pyFallback.durationSec) > 0
        ? Math.round(Number(pyFallback.durationSec))
        : (sniffed.durationSec || 0),
      transcript: pyFallback.text || '',
      method: 'asr'
    };
  } catch (err) {
    if (err?.code === 'STORE_READ_ONLY' || err?.code === 'TRANSCRIPTION_ABORTED_BY_SHUTDOWN' || err?.abortedByShutdown) {
      throw err;
    }
    return {
      title: sniffed.title || '',
      author: sniffed.author || '',
      durationSec: sniffed.durationSec || 0,
      transcript: '',
      reason: `视频语音提取异常：${err.message || err}`,
      errorCode: err?.code || '',
      retryable: err?.retryable === true
    };
  }
}

module.exports = {
  setTranscriberEnvConfig,
  extractRealVideoTranscript,
  runPythonAudioTranscribe,
  resolvePythonExecutable,
  buildPythonInvocation,
  cleanupActiveTranscribeJobs,
  resetTranscriberShutdownState,
  monitorTranscriptionProcess,
  classifyPythonTranscriptionFailure,
  IDLE_TIMEOUT_MS,
  STALL_TIMEOUT_MS,
  HARD_TIMEOUT_MS
};
