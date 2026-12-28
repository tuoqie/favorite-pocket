const { app, BrowserWindow, Tray, Menu, ipcMain, screen, shell, dialog, clipboard, nativeImage, net, session } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn, execFileSync } = require('child_process');

const {
  resolveRuntimeEnvConfig,
  recordIsolationAudit,
  checkReadableResourceInEnv,
  assertWritablePathInDir,
  cleanupOwnedIsolatedTempDirs
} = require('./env-config');
const { PocketStore, toLocalDateStr, parseCodexFavoritesOutput } = require('./store');
const { LocalAgentServer } = require('./server');
const { PocketAiEngine } = require('./ai-engine');
const { DouyinAutoSyncManager } = require('./douyin-sync');
const { setTranscriberEnvConfig, cleanupActiveTranscribeJobs } = require('./video-transcriber');
const { selectStartupRetryTaskIds } = require('./transcription-retry');
const { createTrayPngBuffer, createIsolatedMockSamplePngBuffer } = require('./tray-icon');

// 必须在申请单实例锁之前完成运行环境解析与独立 userData 目录绑定，严防抢占正式版窗口或回退正式目录
let runtimeEnv = null;
try {
  runtimeEnv = resolveRuntimeEnvConfig({
    isPackaged: app.isPackaged,
    get defaultUserDataDir() { return app.getPath('userData'); },
    execPath: process.execPath,
    env: process.env
  });
  if (runtimeEnv.isolated && runtimeEnv.userDataDir) {
    app.setPath('userData', runtimeEnv.userDataDir);
    app.setPath('sessionData', path.join(runtimeEnv.userDataDir, 'session'));
  }
  setTranscriberEnvConfig(runtimeEnv);
} catch (envErr) {
  const code = envErr.code || 'ERROR';
  console.error(`[ENV-ISOLATION-FATAL] ${code}: ${envErr.message}`);
  if (code === 'ENV_PRODUCTION_DATA_REQUIRED') {
    dialog.showErrorBox(
      '收藏口袋无法启动',
      [
        '没有找到可用的正式数据目录，收藏口袋已停止启动。',
        '',
        '没有创建或覆盖任何记录。',
        '请核对项目根目录下的 data 文件夹，或从备份恢复后再启动。',
        '',
        `错误代码：${code}`
      ].join('\n')
    );
  }
  process.exit(1);
}

// 单实例防重锁：隔离环境使用独立 userData 目录，与正式版完全互不干扰
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let store = null;
let aiEngine = null;
let douyinSync = null;
let apiServer = null;
let mainWin = null;
let tray = null;
let endpointInfo = null;
let dialogOpenCount = 0;
let fullscreenGuardProc = null;
let midnightTimer = null;
let lastKnownDate = toLocalDateStr();
let isQuitting = false;

function getPublicEnvInfo() {
  return {
    envMode: runtimeEnv?.envMode || 'production',
    isolated: Boolean(runtimeEnv?.isolated),
    envBadge: runtimeEnv?.envBadge || '',
    dataDir: store?.dataDir || runtimeEnv?.dataDir || '',
    port: endpointInfo?.port || null
  };
}

function getProtectionStatus() {
  if (store && typeof store.getProtectionStatus === 'function') {
    return store.getProtectionStatus();
  }
  return {
    readOnly: Boolean(store?.readOnly),
    code: store?.readOnly ? 'STORE_READ_ONLY' : '',
    message: store?.readOnly ? '数据处于只读保护状态，写入和后台任务已暂停。' : '',
    recovered: []
  };
}

function assertStoreWritable(operation = 'desktop-action') {
  if (store && typeof store.assertWritable === 'function') {
    store.assertWritable(operation);
    return;
  }
  if (store?.readOnly) {
    const protection = getProtectionStatus();
    const err = new Error(protection.message || '数据处于只读保护状态，写入操作已暂停。');
    err.code = 'STORE_READ_ONLY';
    throw err;
  }
}

function handleStoreProtectionChange(status = getProtectionStatus()) {
  if (endpointInfo) endpointInfo.protection = status;
  if (status.readOnly) {
    if (douyinSync) douyinSync.stop();
    if (aiEngine) aiEngine.cancelActiveLogin();
    cleanupActiveTranscribeJobs();
  }
  if (apiServer && typeof apiServer.onProtectionChanged === 'function') {
    apiServer.onProtectionChanged(status);
  }
  broadcastState('data-protection');
  buildTrayMenu();
}

function syncAutoLaunch(enable) {
  if (store?.readOnly) return;
  if (!app.isPackaged || !runtimeEnv?.allowAutoLaunch) {
    if (runtimeEnv?.isolated) {
      recordIsolationAudit(runtimeEnv, 'system-blocked', 'auto-launch-registry-blocked', {
        requestedEnable: Boolean(enable)
      });
    }
    return;
  }
  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(enable),
      path: process.execPath,
      args: ['--autostart']
    });
  } catch {}
}

/**
 * 读取 Windows 注册表中的系统代理地址（如 Clash / v2rayN 设置的 127.0.0.1:7890）
 */
function detectWindowsSystemProxy() {
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true, timeout: 2500 }
    );
    const enableMatch = out.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/i);
    if (!enableMatch || parseInt(enableMatch[1], 16) !== 1) return '';
    const srvMatch = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
    if (!srvMatch) return '';
    let raw = srvMatch[1].trim();
    // 兼容 http=127.0.0.1:7890;https=127.0.0.1:7890 格式
    if (raw.includes('=')) {
      const m = raw.match(/(?:https|http)=([^;]+)/i);
      raw = m ? m[1].trim() : raw.split(';')[0].split('=').pop().trim();
    }
    if (!raw) return '';
    return raw.includes('://') ? raw : `http://${raw}`;
  } catch {
    return '';
  }
}

/**
 * 同步网络代理配置：
 * 1) 让 Electron Chromium 网络层（net.fetch）自动走系统代理或用户手动指定的代理端口
 * 2) 同步注入 HTTPS_PROXY / HTTP_PROXY 供 @earendil-works/pi-ai 流式 SDK 使用
 */
const rawNodeFetch = globalThis.fetch;
function installChromiumProxyFetchBridge() {
  if (runtimeEnv?.isolated) {
    // 隔离环境下全局拦截非本机回环的 fetch 请求，防止任何模块偷连外网
    globalThis.fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : (input?.url || ''));
      const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(urlStr);
      if (!isLocal) {
        recordIsolationAudit(runtimeEnv, 'network-blocked', 'global-fetch-external-blocked', { url: urlStr });
        throw new Error(`[隔离环境保护] 已禁止访问外部网络地址: ${urlStr}`);
      }
      return rawNodeFetch(input, init);
    };
    return;
  }
  globalThis.fetch = async (input, init) => {
    try {
      const urlStr = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : (input?.url || ''));
      const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(urlStr);
      if (!isLocal && app.isReady() && net && typeof net.fetch === 'function') {
        let patchedInit = init;
        if (init && init.body instanceof URLSearchParams) {
          patchedInit = { ...init, body: init.body.toString() };
        }
        return await net.fetch(input, patchedInit);
      }
    } catch {}
    return rawNodeFetch(input, init);
  };
}

function installIsolatedSessionGuards() {
  if (!runtimeEnv?.isolated || !session?.defaultSession) return;
  const rendererDir = path.resolve(__dirname, '..', 'renderer');
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const u = String(details.url || '');
    if (/^(?:devtools:|data:|blob:|about:)/i.test(u)) {
      return callback({});
    }
    const chk = checkReadableResourceInEnv(u, runtimeEnv, {
      extraAllowedDirs: [rendererDir],
      context: 'chromium-webrequest'
    });
    if (!chk.allowed) {
      return callback({ cancel: true });
    }
    return callback({});
  });
}

async function applyNetworkProxy(customProxyUrl = '') {
  if (runtimeEnv?.isolated) {
    delete process.env.HTTPS_PROXY;
    delete process.env.HTTP_PROXY;
    process.env.NO_PROXY = '*';
    if (app.isReady() && session?.defaultSession) {
      await session.defaultSession.setProxy({ mode: 'direct' }).catch(() => {});
    }
    recordIsolationAudit(runtimeEnv, 'system-blocked', 'system-proxy-bridge-skipped');
    return '';
  }
  const cleanCustom = String(customProxyUrl || '').trim();
  const normalizedCustom = cleanCustom && !cleanCustom.includes('://') ? `http://${cleanCustom}` : cleanCustom;
  const effectiveProxy = normalizedCustom || detectWindowsSystemProxy();

  process.env.NO_PROXY = '127.0.0.1,localhost';
  if (effectiveProxy) {
    process.env.HTTPS_PROXY = effectiveProxy;
    process.env.HTTP_PROXY = effectiveProxy;
  } else {
    delete process.env.HTTPS_PROXY;
    delete process.env.HTTP_PROXY;
  }

  if (app.isReady() && session?.defaultSession) {
    if (normalizedCustom) {
      await session.defaultSession.setProxy({
        proxyRules: normalizedCustom,
        proxyBypassRules: '127.0.0.1,localhost'
      });
    } else {
      await session.defaultSession.setProxy({ mode: 'system' });
    }
  }
  return effectiveProxy;
}

function computeRightEdgeBounds() {
  const primary = screen.getPrimaryDisplay();
  const wa = primary.workArea;
  const width = Math.min(988, Math.max(460, Math.floor(wa.width * 0.94)));
  const height = wa.height;
  const x = wa.x + wa.width - width;
  const y = wa.y;
  return { x, y, width, height };
}

function broadcastState(reason = 'update') {
  if (!store) return;
  const snap = store.getSnapshot();
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.webContents.send('pocket:push-state', {
      reason,
      snapshot: snap,
      settings: store.getPublicSettings(),
      endpoint: endpointInfo,
      envInfo: getPublicEnvInfo(),
      douyin: douyinSync ? douyinSync.getSnapshot() : null
    });
  }
  refreshTrayAppearance(snap);
}

function sendHostCommand(cmd) {
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.webContents.send('pocket:host-command', cmd);
  }
}

let lastTrayOverdue = null;
let lastTrayTooltip = '';
function refreshTrayAppearance(snap) {
  if (!tray) return;
  const s = snap || store.getSnapshot();
  const hasOverdue = s.overdueCount > 0;
  if (lastTrayOverdue !== hasOverdue) {
    lastTrayOverdue = hasOverdue;
    const iconImg = nativeImage.createFromBuffer(createTrayPngBuffer(hasOverdue));
    tray.setImage(iconImg);
  }
  const overdueStr = hasOverdue ? `（含 ${s.overdueCount} 条往日遗留）` : '';
  const badgePrefix = runtimeEnv?.isolated
    ? `[${runtimeEnv.envBadge}${endpointInfo?.port ? ' · ' + endpointInfo.port : ''}] `
    : '';
  lastTrayTooltip = `${badgePrefix}收藏口袋 · ${s.remaining} 条待处理${overdueStr}`;
  tray.setToolTip(lastTrayTooltip);
}

function buildTrayMenu() {
  if (!tray || !store) return;
  const protection = getProtectionStatus();
  const envHeaderItems = runtimeEnv?.isolated
    ? [
        {
          label: `🛡️ 当前环境：${runtimeEnv.envBadge}（端口 ${endpointInfo?.port || runtimeEnv.defaultPort}）`,
          enabled: false
        },
        { type: 'separator' }
      ]
    : [];
  const protectionHeaderItems = protection.readOnly
    ? [
        {
          label: '⚠ 数据只读保护已启用（写入与后台任务已暂停）',
          enabled: false
        },
        { type: 'separator' }
      ]
    : [];
  const menu = Menu.buildFromTemplate([
    ...envHeaderItems,
    ...protectionHeaderItems,
    {
      label: '拉开 / 收起收藏口袋',
      click: () => {
        if (mainWin && !mainWin.isDestroyed()) {
          mainWin.showInactive();
          sendHostCommand({ action: 'toggle-drawer' });
        }
      }
    },
    {
      label: '＋ 新建自定义任务',
      enabled: !protection.readOnly,
      click: () => {
        if (mainWin && !mainWin.isDestroyed()) {
          mainWin.show();
          mainWin.focus();
          sendHostCommand({ action: 'open-creator' });
        }
      }
    },
    {
      label: '✦ AI 引擎连接 (Codex OAuth / 模型设置)',
      enabled: !protection.readOnly,
      click: () => {
        if (mainWin && !mainWin.isDestroyed()) {
          mainWin.show();
          mainWin.focus();
          sendHostCommand({ action: 'open-ai-settings' });
        }
      }
    },
    { type: 'separator' },
    {
      enabled: Boolean(endpointInfo),
      label: !endpointInfo ? '本地接口已暂停' : `复制本地 Agent 接口地址 (${endpointInfo.tasksEndpoint})`,
      click: () => {
        if (endpointInfo?.tasksEndpoint) {
          clipboard.writeText(endpointInfo.tasksEndpoint);
        }
      }
    },
    {
      label: '打开本地数据与收件箱目录 (data/)',
      click: () => {
        shell.openPath(store.dataDir);
      }
    },
    { type: 'separator' },
    {
      label: '开机自动静默常驻',
      type: 'checkbox',
      checked: Boolean(store.settings.openAtLogin),
      enabled: !protection.readOnly,
      click: (item) => {
        assertStoreWritable('tray-update-auto-launch');
        store.updateSettings({ openAtLogin: item.checked });
        syncAutoLaunch(item.checked);
        broadcastState('settings');
      }
    },
    { type: 'separator' },
    {
      label: runtimeEnv?.isolated ? `退出收藏口袋 (${runtimeEnv.envBadge})` : '退出收藏口袋',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  const iconImg = nativeImage.createFromBuffer(createTrayPngBuffer(false));
  tray = new Tray(iconImg);
  tray.on('click', () => {
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.show();
      mainWin.focus();
      sendHostCommand({ action: 'toggle-drawer' });
    }
  });
  buildTrayMenu();
  refreshTrayAppearance();
}

function createRightEdgeWindow() {
  const bounds = computeRightEdgeBounds();
  mainWin = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  });

  // 高置顶级别确保悬浮小拉链不被普通最大化窗口盖住，且不在任务栏显示图标
  mainWin.setAlwaysOnTop(true, 'screen-saver');
  mainWin.setIgnoreMouseEvents(true, { forward: true });

  mainWin.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  if (runtimeEnv?.isolated) {
    mainWin.webContents.on('did-finish-load', () => {
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.setTitle(`收藏口袋 [${runtimeEnv.envBadge}${endpointInfo?.port ? ' · ' + endpointInfo.port : ''}]`);
      }
    });
  }

  mainWin.once('ready-to-show', () => {
    if (!process.env.POCKET_HEADLESS_TEST) {
      mainWin.showInactive();
    }
  });

  // 点击口袋外部其他软件窗口时：若未开启「钉住面板」且无扫码/登录弹窗，自动平滑缩回右边缘
  mainWin.on('blur', () => {
    if (!store) return;
    if (store.settings.pinned) return;
    if (dialogOpenCount > 0) return;
    if (aiEngine && aiEngine.activeLogin) return;
    if (douyinSync && douyinSync.hasPendingQr()) return;
    sendHostCommand({ action: 'auto-collapse' });
  });

  mainWin.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      sendHostCommand({ action: 'auto-collapse' });
    }
  });

  const reposition = () => {
    if (!mainWin || mainWin.isDestroyed()) return;
    mainWin.setBounds(computeRightEdgeBounds());
  };
  screen.on('display-metrics-changed', reposition);
  screen.on('display-added', reposition);
  screen.on('display-removed', reposition);
}

/**
 * Windows 全屏独占窗口静默检测管道（全屏看电影/演示 PPT/游戏时自动隐藏右侧小拉链）
 */
function startFullscreenWatcher() {
  if (process.platform !== 'win32') return;
  const psScript = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WinFgDetector {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int maxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
"@
$selfPid = ${process.pid}
while ($true) {
  try {
    $fg = [WinFgDetector]::GetForegroundWindow()
    if ($fg -eq [IntPtr]::Zero) { Write-Output "0"; Start-Sleep -Milliseconds 2200; continue }
    $pidOut = [uint32]0
    [WinFgDetector]::GetWindowThreadProcessId($fg, [ref]$pidOut) | Out-Null
    if ($pidOut -eq $selfPid) { Write-Output "0"; Start-Sleep -Milliseconds 2200; continue }
    $sb = New-Object System.Text.StringBuilder 128
    [WinFgDetector]::GetClassName($fg, $sb, 128) | Out-Null
    $cls = $sb.ToString()
    if ($cls -eq "Progman" -or $cls -eq "WorkerW" -or $cls -eq "Shell_TrayWnd") {
      Write-Output "0"; Start-Sleep -Milliseconds 2200; continue
    }
    $r = New-Object WinFgDetector+RECT
    if ([WinFgDetector]::GetWindowRect($fg, [ref]$r)) {
      $w = $r.Right - $r.Left
      $h = $r.Bottom - $r.Top
      Write-Output "$w,$h,$($r.Left),$($r.Top)"
    } else {
      Write-Output "0"
    }
  } catch { Write-Output "0" }
  Start-Sleep -Milliseconds 2200
}
`;

  try {
    fullscreenGuardProc = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    let lastHidden = false;
    let buf = '';
    fullscreenGuardProc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      const latest = lines[lines.length - 1];
      if (!latest) return;

      let isFs = false;
      if (latest !== '0') {
        const [w, h, left, top] = latest.split(',').map(Number);
        const b = screen.getPrimaryDisplay().bounds;
        if (w >= b.width && h >= b.height && left <= b.x && top <= b.y) {
          isFs = true;
        }
      }
      if (isFs !== lastHidden) {
        lastHidden = isFs;
        sendHostCommand({ action: 'fullscreen-visibility', hidden: isFs });
      }
    });
  } catch {}
}

// Electron 的跨进程异常可能丢失 code。把只读拒绝作为普通数据传回窗口。
function handleWrite(channel, action) {
  ipcMain.handle(channel, async (...args) => {
    try {
      assertStoreWritable(channel);
      return await action(...args);
    } catch (err) {
      if (err?.code !== 'STORE_READ_ONLY' && !store?.readOnly) throw err;
      return { writeFailure: { code:'STORE_READ_ONLY', message:getProtectionStatus().message || err.message } };
    }
  });
}

function registerIpcHandlers() {
  ipcMain.on('window:set-ignore-mouse', (_e, ignore) => {
    if (!mainWin || mainWin.isDestroyed()) return;
    if (ignore) {
      mainWin.setIgnoreMouseEvents(true, { forward: true });
    } else {
      mainWin.setIgnoreMouseEvents(false);
    }
  });

  ipcMain.on('window:focus', () => {
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.focus();
    }
  });

  ipcMain.handle('system:open-external', async (_e, url) => {
    if (runtimeEnv?.isolated) {
      const chk = checkReadableResourceInEnv(url, runtimeEnv, { context: 'ipc-open-external' });
      if (!chk.allowed) {
        return false;
      }
    }
    if (url && /^https?:\/\//i.test(String(url))) {
      await shell.openExternal(String(url));
      return true;
    }
    if (url && fs.existsSync(String(url))) {
      await shell.openPath(String(url));
      return true;
    }
    return false;
  });

  function pickIsolatedMockAttachment(kind) {
    assertStoreWritable('pick-isolated-mock-attachment');
    const baseDataDir = store?.dataDir || runtimeEnv.dataDir;
    const mockDir = assertWritablePathInDir(
      path.join(baseDataDir, 'mock-samples'),
      baseDataDir,
      runtimeEnv,
      'isolated-mock-samples-dir'
    );
    fs.mkdirSync(mockDir, { recursive: true });

    const isImg = kind === 'image';
    const validExts = isImg ? new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']) : new Set(['.md', '.txt', '.json', '.csv']);
    let chosenPath = '';

    try {
      const entries = fs.readdirSync(mockDir, { withFileTypes: true })
        .filter((ent) => ent.isFile() && !ent.isSymbolicLink() && validExts.has(path.extname(ent.name).toLowerCase()))
        .map((ent) => ent.name)
        .sort();
      for (const name of entries) {
        const candidate = path.join(mockDir, name);
        const chk = checkReadableResourceInEnv(candidate, runtimeEnv, { context: 'isolated-mock-sample-read' });
        if (chk.allowed) {
          chosenPath = chk.localPath || candidate;
          break;
        }
      }
    } catch {}

    if (!chosenPath) {
      if (isImg) {
        const defaultImg = assertWritablePathInDir(
          path.join(mockDir, 'isolated-sample-image.png'),
          mockDir,
          runtimeEnv,
          'isolated-mock-image-create'
        );
        fs.writeFileSync(defaultImg, createIsolatedMockSamplePngBuffer(80, 60));
        chosenPath = defaultImg;
      } else {
        const defaultDoc = assertWritablePathInDir(
          path.join(mockDir, 'isolated-sample-doc.md'),
          mockDir,
          runtimeEnv,
          'isolated-mock-doc-create'
        );
        const sampleMd = [
          '# 隔离环境内置模拟测试文档',
          '',
          '本文件自动生成于当前隔离环境的 `mock-samples/` 目录，用于在不访问任何私人本地文件的前提下验证文档选择、入库与离线总结闭环。',
          '- 验证点 1：全程不弹出系统私人文件选择框，严禁读取隔离目录外的私人文档。',
          '- 验证点 2：支持在 `mock-samples/` 放置自定义模拟测试样本进行界面联调。'
        ].join('\n');
        fs.writeFileSync(defaultDoc, sampleMd, 'utf8');
        chosenPath = defaultDoc;
      }
    }

    const readChk = checkReadableResourceInEnv(chosenPath, runtimeEnv, { context: 'isolated-mock-final-read' });
    if (!readChk.allowed) {
      throw new Error('隔离模拟样本路径未通过安全归属校验');
    }

    recordIsolationAudit(runtimeEnv, 'file-read-blocked', 'ipc-pick-file-dialog-replaced-by-sandbox-mock', {
      kind,
      mockFile: path.basename(chosenPath)
    });

    const relHint = path.join(path.basename(baseDataDir), 'mock-samples');
    if (isImg) {
      const ext = path.extname(chosenPath).toLowerCase().replace('.', '') || 'png';
      const mime = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
      const base64 = fs.readFileSync(chosenPath).toString('base64');
      return {
        filePath: chosenPath,
        name: `隔离模拟图片-${path.basename(chosenPath, path.extname(chosenPath))}`,
        dataUrl: `data:${mime};base64,${base64}`,
        isolatedMock: true,
        isolatedMockNotice: `🛡️ 隔离保护已启用：未打开私人文件选择器，已载入沙盒模拟图片（也可将测试图片放入 ${relHint}）`
      };
    }

    const content = fs.readFileSync(chosenPath, 'utf8').slice(0, 24000);
    return {
      filePath: chosenPath,
      name: `隔离模拟文档-${path.basename(chosenPath, path.extname(chosenPath))}`,
      content,
      isolatedMock: true,
      isolatedMockNotice: `🛡️ 隔离保护已启用：未打开私人文件选择器，已载入沙盒模拟文档（也可将测试文档放入 ${relHint}）`
    };
  }

  handleWrite('system:pick-file', async (_e, kind) => {
    if (runtimeEnv?.isolated) {
      return pickIsolatedMockAttachment(kind);
    }
    dialogOpenCount++;
    try {
      const filters = kind === 'image'
        ? [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }]
        : [{ name: '文档与文本文件', extensions: ['md', 'txt', 'json', 'csv', 'html', 'py', 'js', 'ts', 'log'] }];
      const res = await dialog.showOpenDialog(mainWin, {
        title: kind === 'image' ? '选择图片文件' : '选择本地文档由 AI 展开总结',
        properties: ['openFile'],
        filters
      });
      if (res.canceled || !res.filePaths[0]) return null;
      const fp = res.filePaths[0];
      if (kind === 'image') {
        const ext = path.extname(fp).toLowerCase().replace('.', '') || 'png';
        const mime = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
        const base64 = fs.readFileSync(fp).toString('base64');
        return {
          filePath: fp,
          name: path.basename(fp, path.extname(fp)),
          dataUrl: `data:${mime};base64,${base64}`
        };
      } else {
        const content = fs.readFileSync(fp, 'utf8').slice(0, 24000);
        return {
          filePath: fp,
          name: path.basename(fp, path.extname(fp)),
          content
        };
      }
    } finally {
      dialogOpenCount = Math.max(0, dialogOpenCount - 1);
    }
  });

  ipcMain.handle('pocket:bootstrap', async () => {
    const aiStatus = await aiEngine.getStatusSnapshot().catch(() => ({ connected: false, providers: [] }));
    return {
      snapshot: store.getSnapshot(),
      settings: store.getPublicSettings(),
      endpoint: endpointInfo,
      envInfo: getPublicEnvInfo(),
      ai: aiStatus,
      douyin: douyinSync ? douyinSync.getSnapshot() : null
    };
  });

  handleWrite('pocket:create-task', async (_e, payload) => {
    const { items, needSummarizeIds } = store.ingestTasks([payload], 'manual');
    broadcastState('manual-create');
    if (needSummarizeIds.length > 0) {
      aiEngine.enqueueSummarize(needSummarizeIds, { deep: false });
    }
    return store.decorateTask(items[0]);
  });

  handleWrite('pocket:ingest-batch-text', async (_e, input) => {
    const rawText = typeof input === 'string' ? input : (input?.rawText || '');
    const wantSum = typeof input === 'object' && typeof input?.summarize === 'boolean' ? input.summarize : true;
    const parsedList = parseCodexFavoritesOutput(rawText).map((it) => ({ ...it, summarize: wantSum }));
    if (parsedList.length === 0) {
      throw new Error('没有在文本里找到任何链接，请确认粘贴的内容包含 http(s):// 视频链接');
    }
    const { items, needSummarizeIds } = store.ingestTasks(parsedList, 'manual-links');
    broadcastState('batch-ingest');
    if (needSummarizeIds.length > 0) {
      aiEngine.enqueueSummarize(needSummarizeIds, { deep: false });
    }
    return {
      ingestedCount: items.length,
      queuedSummarizeCount: needSummarizeIds.length,
      firstId: items[0]?.id || null
    };
  });

  handleWrite('pocket:save-note', async (_e, { id, text }) => {
    const updated = store.saveNote(id, text);
    broadcastState('save-note');
    return updated;
  });

  handleWrite('pocket:set-done', async (_e, { id, done }) => {
    const updated = store.setDone(id, done);
    broadcastState('set-done');
    return updated;
  });

  handleWrite('pocket:defer-task', async (_e, id) => {
    const updated = store.deferTask(id);
    broadcastState('defer');
    return updated;
  });

  handleWrite('pocket:delete-task', async (_e, id) => {
    const ok = store.deleteTask(id);
    broadcastState('delete');
    return ok;
  });

  handleWrite('pocket:clear-completed', async () => {
    const count = store.clearCompleted();
    broadcastState('clear-completed');
    return count;
  });

  handleWrite('pocket:update-settings', async (_e, patch) => {
    const next = store.updateSettings(patch || {});
    if (patch && typeof patch.openAtLogin === 'boolean') {
      syncAutoLaunch(patch.openAtLogin);
      buildTrayMenu();
    }
    if (patch && patch.ai && patch.ai.proxyUrl !== undefined) {
      await applyNetworkProxy(next.ai.proxyUrl);
    }
    if (patch && patch.douyinSync && douyinSync) {
      douyinSync.onSettingsUpdated();
    }
    // 分隔条已在当前窗口即时调整，整页重绘会打断键盘焦点和双击。
    const keys = Object.keys(patch || {});
    const ratiosOnly = keys.length > 0 && keys.every(key => key === 'detailRatioWide' || key === 'detailRatioSingle');
    if (!ratiosOnly) broadcastState('settings');
    return store.getPublicSettings();
  });

  ipcMain.handle('ai:status', async () => {
    return await aiEngine.getStatusSnapshot();
  });

  handleWrite('ai:refresh-codex-models', () => aiEngine.refreshCodexModels());

  handleWrite('ai:oauth-login', async (_e, { providerId, method }) => {
    return await aiEngine.startOAuthLogin(providerId, method);
  });

  handleWrite('ai:oauth-code', async (_e, code) => {
    return aiEngine.submitManualOAuthCode(code);
  });

  ipcMain.handle('ai:oauth-cancel', async () => {
    aiEngine.cancelActiveLogin();
    return true;
  });

  handleWrite('ai:oauth-logout', async (_e, providerId) => {
    return await aiEngine.logoutProvider(providerId);
  });

  handleWrite('ai:summarize-task', async (_e, { id, deep }) => {
    aiEngine.enqueueSummarize([id], { deep: Boolean(deep) });
    return { queued: true };
  });

  handleWrite('ai:summarize-draft', async (_e, draft) => {
    return await aiEngine.summarizeDraftInput(draft || {});
  });

  handleWrite('ai:sync-douyin-favorites', async (_e, count) => {
    return await douyinSync.syncNow({ reason: 'manual', count });
  });

  ipcMain.handle('douyin:status', async () => {
    return await douyinSync.getDetailedStatus();
  });

  handleWrite('douyin:qr-begin', async (_e, force = false) => {
    return await douyinSync.beginQrLogin(Boolean(force));
  });

  handleWrite('douyin:qr-complete', async () => {
    return await douyinSync.completeQrLogin();
  });
}

app.on('second-instance', () => {
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.show();
    mainWin.focus();
    sendHostCommand({ action: 'open-drawer' });
  }
});

// app.quit() 不会立刻中断脚本。只有主实例才能打开数据并写入 endpoint.json。
if (gotLock) {
  app.whenReady().then(startPrimaryInstance).catch((bootErr) => {
    console.error(`[BOOT-FATAL] ${bootErr?.code || 'ERROR'}: ${bootErr?.message || bootErr}`);
    isQuitting = true;
    app.exit(1);
  });
}

async function startPrimaryInstance() {
  const dataDir = runtimeEnv.dataDir;
  store = new PocketStore(dataDir, { envConfig: runtimeEnv, safeStorage: require('electron').safeStorage });
  store.onProtectionChange = (status) => handleStoreProtectionChange(status);
  syncAutoLaunch(store.settings.openAtLogin);
  installChromiumProxyFetchBridge();
  installIsolatedSessionGuards();
  if (!store.readOnly) {
    await applyNetworkProxy(store.settings.ai?.proxyUrl || '');
  }

  aiEngine = new PocketAiEngine({
    store,
    envConfig: runtimeEnv,
    openExternalUrl: (url) => {
      if (runtimeEnv?.isolated) {
        recordIsolationAudit(runtimeEnv, 'network-blocked', 'ai-open-external-browser-blocked', { url });
        return;
      }
      shell.openExternal(url);
    },
    onProgress: (ev) => {
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('ai:progress', ev);
      }
    },
    onChanged: (reason) => broadcastState(reason)
  });

  douyinSync = new DouyinAutoSyncManager({
    store,
    envConfig: runtimeEnv,
    enqueueSummarize: (ids, opts) => aiEngine.enqueueSummarize(ids, opts),
    onChanged: (reason) => broadcastState(reason)
  });

  // 应急模式保留现有存储格式和所有待处理原件，同时停用 HTTP 与收件。
  apiServer = LocalAgentServer.createIfEnabled({
    store,
    envConfig: runtimeEnv,
    enqueueSummarize: (ids, opts) => aiEngine.enqueueSummarize(ids, opts),
    onChanged: (reason) => broadcastState(reason),
    onRequestShutdown: () => {
      isQuitting = true;
      app.quit();
    },
    onInspectRuntime: async ({ selectId = '', uiAction = '' } = {}) => {
      let domInspect = null;
      if (mainWin && !mainWin.isDestroyed()) {
        const targetIdJson = JSON.stringify(String(selectId || ''));
        const uiActionJson = JSON.stringify(String(uiAction || ''));
        domInspect = await mainWin.webContents.executeJavaScript(`
          (async () => {
            const targetId = ${targetIdJson};
            const uiAction = ${uiActionJson};
            for (let i = 0; i < 20; i++) {
              if (document.querySelector('.pocket-title')) break;
              await new Promise(r => setTimeout(r, 100));
            }
            let uiActionResult = null;
            if (uiAction === 'pick-image-and-create' || uiAction === 'pick-doc-and-create') {
              const beforeIds = new Set(Array.from(document.querySelectorAll('[data-act="select"]')).map(el => el.dataset.id));
              const openCreateBtn = document.querySelector('[data-act="open-create"]');
              if (openCreateBtn) openCreateBtn.click();
              await new Promise(r => setTimeout(r, 100));
              const targetKind = uiAction === 'pick-image-and-create' ? 'image' : 'file';
              const kindBtn = document.querySelector('[data-act="kind-tab"][data-kind="' + targetKind + '"]');
              if (kindBtn) kindBtn.click();
              await new Promise(r => setTimeout(r, 100));
              const pickSelector = uiAction === 'pick-image-and-create' ? '[data-act="pick-local-img"]' : '[data-act="pick-local-doc"]';
              const pickBtn = document.querySelector(pickSelector);
              if (pickBtn) pickBtn.click();
              let previewReady = false;
              let pickToastText = '';
              for (let w = 0; w < 25; w++) {
                await new Promise(r => setTimeout(r, 100));
                const toastEl = document.querySelector('.toast-bar');
                if (toastEl && !toastEl.hidden && toastEl.textContent.trim()) pickToastText = toastEl.textContent.trim();
                if (targetKind === 'image') {
                  const pv = document.querySelector('.img-preview-box img');
                  if (pv && pv.getAttribute('src')) { previewReady = true; break; }
                } else {
                  const ta = document.querySelector('.cr-body');
                  if (ta && ta.value.trim().length > 0) { previewReady = true; break; }
                }
              }
              const submitBtn = document.querySelector('[data-act="submit-create"]');
              if (submitBtn) submitBtn.click();
              let createdTaskId = '';
              for (let w = 0; w < 25; w++) {
                await new Promise(r => setTimeout(r, 100));
                const nowIds = Array.from(document.querySelectorAll('[data-act="select"]')).map(el => el.dataset.id);
                const diff = nowIds.find(id => id && !beforeIds.has(id));
                if (diff) { createdTaskId = diff; break; }
              }
              uiActionResult = {
                action: uiAction,
                previewReady,
                pickToastText,
                createdTaskId
              };
            }
            const effectiveSelectId = (uiActionResult && uiActionResult.createdTaskId) ? uiActionResult.createdTaskId : targetId;
            if (effectiveSelectId) {
              const rowBtn = Array.from(document.querySelectorAll('[data-act="select"]')).find(el => el.dataset.id === effectiveSelectId);
              if (rowBtn) {
                rowBtn.click();
                await new Promise(r => setTimeout(r, 140));
              }
            }
            const badgeEl = document.querySelector('.env-isolation-badge');
            const pullEl = document.getElementById('pull-switch');
            const detailImg = document.querySelector('.detail-image-frame img, .gallery-thumb-card img');
            let imgLoaded = false;
            let imgNaturalWidth = 0;
            let lightboxOpened = false;
            if (detailImg) {
              for (let k = 0; k < 20; k++) {
                if (detailImg.complete && detailImg.naturalWidth > 0) break;
                await new Promise(r => setTimeout(r, 80));
              }
              imgLoaded = Boolean(detailImg.complete && detailImg.naturalWidth > 0);
              imgNaturalWidth = detailImg.naturalWidth || 0;
              const previewTrigger = document.querySelector('[data-act="preview-img"]');
              if (previewTrigger && effectiveSelectId) {
                previewTrigger.click();
                await new Promise(r => setTimeout(r, 60));
                const lb = document.querySelector('.img-lightbox');
                lightboxOpened = Boolean(lb && !lb.hidden && lb.querySelector('img'));
                const closeLb = document.querySelector('[data-act="close-lightbox"]');
                if (closeLb) closeLb.click();
              }
            }
            let displayedEndpointText = '';
            const openAiBtn = document.querySelector('[data-act="open-ai"]');
            if (openAiBtn && effectiveSelectId) {
              openAiBtn.click();
              await new Promise(r => setTimeout(r, 120));
              const foldStrong = document.querySelector('.transcript-fold strong');
              if (foldStrong) displayedEndpointText = foldStrong.textContent.trim();
              const backBtn = document.querySelector('[data-act="cancel-panel"]');
              if (backBtn) backBtn.click();
            }
            return {
              docTitle: document.title,
              badgeText: badgeEl ? badgeEl.textContent.trim() : '',
              badgeTitleAttr: badgeEl ? badgeEl.getAttribute('title') : '',
              pullTooltip: pullEl ? pullEl.title : '',
              imgLoaded,
              imgNaturalWidth,
              lightboxOpened,
              displayedEndpointText,
              uiActionResult
            };
          })()
        `).catch((e) => ({ error: e.message }));
      }
      if (globalThis.__POCKET_INDEPENDENT_PROBE__?.flushIndependentProbeReport) {
        try { globalThis.__POCKET_INDEPENDENT_PROBE__.flushIndependentProbeReport(); } catch {}
      }
      return {
        pid: process.pid,
        envMode: runtimeEnv?.envMode,
        isolated: Boolean(runtimeEnv?.isolated),
        userDataPath: app.getPath('userData'),
        sessionDataPath: app.getPath('sessionData'),
        dataDir: store?.dataDir,
        listenPort: endpointInfo?.port,
        windowTitle: mainWin && !mainWin.isDestroyed() ? mainWin.getTitle() : '',
        trayTooltip: lastTrayTooltip,
        domInspect
      };
    },
    getAiStatus: () => ({
      mode: store.settings.ai.mode,
      provider: store.settings.ai.provider,
      isolated: Boolean(runtimeEnv?.isolated)
    })
  }, { isPackaged: app.isPackaged });

  endpointInfo = apiServer ? await apiServer.start() : null;

  registerIpcHandlers();
  createRightEdgeWindow();
  createTray();
  buildTrayMenu();
  if (!runtimeEnv?.isolated) {
    startFullscreenWatcher();
  }
  if (!store.readOnly) douyinSync.start();

  // 启动后自动恢复上次未完成或之前解析中断的总结任务（隔离模式下严禁启动自动重试，防止残留待重试任务触发外部调用）
  if (!store.readOnly && !runtimeEnv?.isolated && store.settings.ai?.autoSummarize) {
    const getStartupRetryOptions = () => ({
      autoSummarize: Boolean(store.settings.ai?.autoSummarize),
      hasAsrKey: Boolean((store.settings.ai?.asrApiKey || process.env.SILICONFLOW_API_KEY || process.env.DASHSCOPE_API_KEY || '').trim()),
      isolated: Boolean(runtimeEnv?.isolated),
      readOnly: Boolean(store.readOnly)
    });
    const pendingRetryIds = selectStartupRetryTaskIds(store.tasks, getStartupRetryOptions());
    if (pendingRetryIds.length > 0) {
      setTimeout(() => {
        try {
          aiEngine.enqueueSummarize(pendingRetryIds, { startupRetry: getStartupRetryOptions });
        } catch (err) {
          if (err?.code !== 'STORE_READ_ONLY') {
            console.error('[startup-auto-retry]', err);
          }
        }
      }, 1200);
    }
  } else if (!store.readOnly && runtimeEnv?.isolated) {
    const pendingRetries = store.tasks.filter((t) => !t.done && (t.aiStatus === 'summarizing' || t.aiStatus === 'error')).length;
    if (pendingRetries > 0) {
      recordIsolationAudit(runtimeEnv, 'network-blocked', 'startup-auto-retry-suppressed', { pendingRetries });
    }
  }

  // 每 30 秒巡检是否跨过午夜 00:00，一旦跨天立即自动置顶昨日遗留任务并更新拉链提醒点
  midnightTimer = setInterval(() => {
    const nowDate = toLocalDateStr();
    if (nowDate !== lastKnownDate) {
      lastKnownDate = nowDate;
      broadcastState('midnight-rollover');
    }
  }, 30000);
}

app.on('before-quit', () => {
  isQuitting = true;
  clearInterval(midnightTimer);
  if (douyinSync) {
    douyinSync.stop();
  }
  if (aiEngine) {
    aiEngine.prepareForShutdown();
  }
  cleanupActiveTranscribeJobs();
  if (fullscreenGuardProc) {
    try { fullscreenGuardProc.kill(); } catch {}
    fullscreenGuardProc = null;
  }
  if (apiServer) {
    apiServer.stop().catch(() => {});
  }
  if (runtimeEnv?.isolated) {
    cleanupOwnedIsolatedTempDirs(runtimeEnv);
  }
});

app.on('window-all-closed', (e) => {
  if (!isQuitting) e.preventDefault();
});
