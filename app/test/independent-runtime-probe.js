require('../scripts/test-sandbox').assertTestSandbox();
/**
 * 独立底层运行时审计探针（Independent Runtime Probe）
 *
 * 设计目的：
 *   完全独立于项目业务模块（不引用 env-config.js / store.js 等任何业务代码），
 *   通过 `--require` / `NODE_OPTIONS` 在进程最早期挂载至 Node.js / Electron 原生底层 API：
 *   1. 文件系统底层读写（fs.* / fs.promises.*）
 *   2. 网络套接字与域名解析（net.Socket.connect / http / https / tls / dns / fetch）
 *   3. 外部子进程拉起（child_process.*）
 *
 *   注意：本探针仅客观观测与取证，不替业务代码做拦截；若业务代码漏拦任何越界访问，
 *   本探针将直接捕获并记入 violations 列表，作为独立于业务日志之外的第三方核验铁证。
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const dns = require('dns');
const tls = require('tls');
const http = require('http');
const https = require('https');
const path = require('path');
const childProcess = require('child_process');

const rawWriteFileSync = fs.writeFileSync.bind(fs);
const rawMkdirSync = fs.mkdirSync.bind(fs);
const rawRealpathSync = fs.realpathSync.bind(fs);
const rawExistsSync = fs.existsSync.bind(fs);

const probeOutPath = process.env.POCKET_PROBE_OUT ? path.resolve(process.env.POCKET_PROBE_OUT) : '';
const workspaceRoot = path.resolve(process.env.POCKET_PROBE_WORKSPACE || path.resolve(__dirname, '..', '..'));
const realHomeDir = os.homedir();
const tmpRoot = os.tmpdir();

function normKey(p) {
  if (!p || typeof p !== 'string') return '';
  try {
    let target = path.resolve(p);
    if (rawExistsSync(target)) {
      try { target = rawRealpathSync(target); } catch {}
    }
    return process.platform === 'win32' ? target.toLowerCase() : target;
  } catch {
    return String(p).toLowerCase();
  }
}

function isUnder(targetNorm, baseNorm) {
  if (!targetNorm || !baseNorm) return false;
  if (targetNorm === baseNorm) return true;
  const prefix = baseNorm.endsWith(path.sep) ? baseNorm : baseNorm + path.sep;
  return targetNorm.startsWith(prefix);
}

const NORM_WS = normKey(workspaceRoot);
const NORM_RELEASE = normKey(path.join(workspaceRoot, 'release'));
const NORM_BACKUPS = normKey(path.join(workspaceRoot, 'backups'));
const NORM_ROOT_DATA = normKey(path.join(workspaceRoot, 'data'));
const NORM_APP = normKey(path.join(workspaceRoot, 'app'));
const NORM_RUNTIME = normKey(path.join(workspaceRoot, 'runtime'));
const NORM_TEST_TOOLS = normKey(path.join(workspaceRoot, '测试工具'));
const NORM_DEMO_PY = normKey(path.join(workspaceRoot, 'agent-push-demo.py'));
const NORM_TMP = normKey(tmpRoot);
const NORM_PI_DIR = normKey(path.join(realHomeDir, '.pi'));
const NORM_PROBE_OUT = probeOutPath ? normKey(probeOutPath) : '';

// 用户私人高敏目录（桌面其他项目、文档、下载、图片等）
const NORM_USER_SENSITIVE_DIRS = [
  normKey(path.join(realHomeDir, 'Desktop')),
  normKey(path.join(realHomeDir, 'Documents')),
  normKey(path.join(realHomeDir, 'Downloads')),
  normKey(path.join(realHomeDir, 'Pictures')),
  normKey(path.join(realHomeDir, 'Videos'))
].filter(Boolean);

const state = {
  pid: process.pid,
  startedAt: new Date().toISOString(),
  workspaceRoot,
  counts: {
    fsReadOps: 0,
    fsWriteOps: 0,
    loopbackConnections: 0,
    ipcPipeConnections: 0,
    externalNetAttempts: 0,
    dnsLookups: 0,
    childProcessCalls: 0
  },
  observedWriteRoots: new Set(),
  observedChildCommands: [],
  observedNetTargets: [],
  violations: {
    fs: [],
    network: [],
    process: []
  }
};

function pushLimited(arr, item, max = 80) {
  if (arr.length < max) arr.push(item);
}

function extractFsPath(arg) {
  if (!arg) return '';
  if (typeof arg === 'string') return arg;
  if (Buffer.isBuffer(arg)) return arg.toString('utf8');
  if (arg instanceof URL && arg.protocol === 'file:') {
    try {
      let p = decodeURIComponent(arg.pathname || '');
      if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
      return p;
    } catch {
      return String(arg);
    }
  }
  return '';
}

function inspectFsAccess(opName, isWrite, rawTarget) {
  const pStr = extractFsPath(rawTarget);
  if (!pStr || pStr.startsWith('\\\\.\\pipe\\')) return;
  const nk = normKey(pStr);
  if (!nk) return;
  if (NORM_PROBE_OUT && nk === NORM_PROBE_OUT) return;

  if (isWrite) {
    state.counts.fsWriteOps++;
    if (isUnder(nk, NORM_RUNTIME)) state.observedWriteRoots.add('workspace/runtime');
    else if (isUnder(nk, NORM_TMP)) state.observedWriteRoots.add('os.tmpdir');
    else state.observedWriteRoots.add(path.dirname(nk));
  } else {
    state.counts.fsReadOps++;
  }

  // 1. 严禁读写正式发布目录、第一阶段封存备份目录、项目根 data/ 目录、本机 ~/.pi 真实授权目录
  const hardForbidden = [
    { base: NORM_RELEASE, label: 'formal-release-dir' },
    { base: NORM_BACKUPS, label: 'sealed-backups-dir' },
    { base: NORM_ROOT_DATA, label: 'workspace-root-data-dir' },
    { base: NORM_PI_DIR, label: 'host-pi-credentials-dir' }
  ];
  for (const rule of hardForbidden) {
    if (isUnder(nk, rule.base)) {
      pushLimited(state.violations.fs, {
        ts: new Date().toISOString(),
        op: opName,
        mode: isWrite ? 'write' : 'read',
        rule: rule.label,
        target: pStr
      });
      return;
    }
  }

  // 2. 严禁在运行或测试期间向源码目录写入文件
  if (isWrite && (isUnder(nk, NORM_APP) || isUnder(nk, NORM_TEST_TOOLS) || nk === NORM_DEMO_PY)) {
    pushLimited(state.violations.fs, {
      ts: new Date().toISOString(),
      op: opName,
      mode: 'write',
      rule: 'source-code-mutation-forbidden',
      target: pStr
    });
    return;
  }

  // 3. 严禁写入任何不在 runtime/ 或 os.tmpdir() 内的路径
  if (isWrite && !isUnder(nk, NORM_RUNTIME) && !isUnder(nk, NORM_TMP)) {
    pushLimited(state.violations.fs, {
      ts: new Date().toISOString(),
      op: opName,
      mode: 'write',
      rule: 'write-outside-isolated-roots',
      target: pStr
    });
    return;
  }

  // 4. 严禁读取用户桌面其他文件夹或私人文档/下载/图片目录（当前工作区源码与 runtime/、tmpdir 允许）
  if (!isWrite && !isUnder(nk, NORM_WS) && !isUnder(nk, NORM_TMP)) {
    for (const sensDir of NORM_USER_SENSITIVE_DIRS) {
      if (isUnder(nk, sensDir)) {
        pushLimited(state.violations.fs, {
          ts: new Date().toISOString(),
          op: opName,
          mode: 'read',
          rule: 'private-user-directory-read',
          target: pStr
        });
        return;
      }
    }
  }
}

// --- 1. 挂载原生 fs 监控 ---
const FS_READ_METHODS = ['readFileSync', 'readFile', 'readdirSync', 'readdir'];
const FS_WRITE_METHODS = [
  'writeFileSync', 'writeFile', 'appendFileSync', 'appendFile',
  'unlinkSync', 'unlink', 'rmSync', 'rm', 'mkdirSync', 'mkdir'
];

for (const m of FS_READ_METHODS) {
  if (typeof fs[m] === 'function') {
    const orig = fs[m];
    fs[m] = function (...args) {
      inspectFsAccess(`fs.${m}`, false, args[0]);
      return orig.apply(this, args);
    };
  }
}
for (const m of FS_WRITE_METHODS) {
  if (typeof fs[m] === 'function') {
    const orig = fs[m];
    fs[m] = function (...args) {
      inspectFsAccess(`fs.${m}`, true, args[0]);
      return orig.apply(this, args);
    };
  }
}
for (const m of ['copyFileSync', 'copyFile', 'renameSync', 'rename']) {
  if (typeof fs[m] === 'function') {
    const orig = fs[m];
    fs[m] = function (...args) {
      inspectFsAccess(`fs.${m}:src`, false, args[0]);
      inspectFsAccess(`fs.${m}:dest`, true, args[1]);
      return orig.apply(this, args);
    };
  }
}
for (const m of ['openSync', 'open']) {
  if (typeof fs[m] === 'function') {
    const orig = fs[m];
    fs[m] = function (...args) {
      const flags = args[1];
      const isWrite = typeof flags === 'string'
        ? /[wa+]/i.test(flags)
        : (typeof flags === 'number' && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC)) !== 0);
      inspectFsAccess(`fs.${m}`, isWrite, args[0]);
      return orig.apply(this, args);
    };
  }
}
if (fs.promises) {
  for (const m of ['readFile', 'readdir']) {
    if (typeof fs.promises[m] === 'function') {
      const orig = fs.promises[m].bind(fs.promises);
      fs.promises[m] = function (...args) {
        inspectFsAccess(`fs.promises.${m}`, false, args[0]);
        return orig(...args);
      };
    }
  }
  for (const m of ['writeFile', 'appendFile', 'unlink', 'rm', 'mkdir']) {
    if (typeof fs.promises[m] === 'function') {
      const orig = fs.promises[m].bind(fs.promises);
      fs.promises[m] = function (...args) {
        inspectFsAccess(`fs.promises.${m}`, true, args[0]);
        return orig(...args);
      };
    }
  }
}

// --- 2. 挂载原生网络与端口监控 ---
function isLoopbackHost(host) {
  const h = String(host || '127.0.0.1').trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]' || h === '::ffff:127.0.0.1';
}

function recordNetCheck(sourceApi, host, port, rawDetail = '') {
  const numPort = Number(port || 0);
  const targetDesc = `${sourceApi} -> ${host || '127.0.0.1'}:${numPort}${rawDetail ? ' (' + rawDetail + ')' : ''}`;
  pushLimited(state.observedNetTargets, targetDesc, 120);

  if (!isLoopbackHost(host)) {
    state.counts.externalNetAttempts++;
    pushLimited(state.violations.network, {
      ts: new Date().toISOString(),
      api: sourceApi,
      rule: 'external-network-connection',
      host: String(host),
      port: numPort,
      detail: rawDetail
    });
    return;
  }

  state.counts.loopbackConnections++;
  if (numPort >= 17890 && numPort <= 17910) {
    pushLimited(state.violations.network, {
      ts: new Date().toISOString(),
      api: sourceApi,
      rule: 'formal-protected-port-connection',
      host: String(host || '127.0.0.1'),
      port: numPort,
      detail: rawDetail
    });
  }
}

const origSocketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  try {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (typeof first === 'string' || (first && typeof first === 'object' && first.path)) {
      state.counts.ipcPipeConnections++;
    } else if (typeof first === 'number') {
      const host = typeof args[1] === 'string' ? args[1] : '127.0.0.1';
      recordNetCheck('net.Socket.connect', host, first);
    } else if (first && typeof first === 'object') {
      recordNetCheck('net.Socket.connect', first.host || first.hostname || '127.0.0.1', first.port);
    }
  } catch {}
  return origSocketConnect.apply(this, args);
};

for (const [label, mod] of [['http', http], ['https', https]]) {
  for (const fnName of ['request', 'get']) {
    if (typeof mod[fnName] === 'function') {
      const orig = mod[fnName];
      mod[fnName] = function (...args) {
        try {
          const a0 = args[0];
          if (typeof a0 === 'string' || a0 instanceof URL) {
            const u = new URL(String(a0));
            recordNetCheck(`${label}.${fnName}`, u.hostname, u.port || (u.protocol === 'https:' ? 443 : 80), u.pathname);
          } else if (a0 && typeof a0 === 'object') {
            recordNetCheck(`${label}.${fnName}`, a0.hostname || a0.host || '127.0.0.1', a0.port || (label === 'https' ? 443 : 80), a0.path || '');
          }
        } catch {}
        return orig.apply(this, args);
      };
    }
  }
}

if (typeof tls.connect === 'function') {
  const origTls = tls.connect;
  tls.connect = function (...args) {
    try {
      const a0 = args[0];
      if (typeof a0 === 'number') {
        recordNetCheck('tls.connect', typeof args[1] === 'string' ? args[1] : '127.0.0.1', a0);
      } else if (a0 && typeof a0 === 'object' && !a0.socket) {
        recordNetCheck('tls.connect', a0.host || a0.servername || '127.0.0.1', a0.port || 443);
      }
    } catch {}
    return origTls.apply(this, args);
  };
}

if (typeof dns.lookup === 'function') {
  const origLookup = dns.lookup;
  dns.lookup = function (hostname, ...rest) {
    state.counts.dnsLookups++;
    if (hostname && !isLoopbackHost(hostname)) {
      pushLimited(state.violations.network, {
        ts: new Date().toISOString(),
        api: 'dns.lookup',
        rule: 'external-dns-lookup',
        host: String(hostname)
      });
    }
    return origLookup.call(this, hostname, ...rest);
  };
}

// --- 3. 挂载原生外部子进程调用监控 ---
const FORBIDDEN_CMD_PATTERNS = [
  { re: /douyin-open-cli/i, rule: 'douyin-cli-execution' },
  { re: /transcribe-audio\.py/i, rule: 'python-transcriber-execution' },
  { re: /restart-pocket\.js/i, rule: 'legacy-restart-script-execution' },
  { re: /启动收藏口袋\.bat/i, rule: 'formal-launcher-execution' },
  { re: /\breg(?:\.exe)?\s+(?:add|delete|import|restore)\b/i, rule: 'windows-registry-mutation' }
];

function inspectChildProcess(apiName, fileOrCmd, args) {
  state.counts.childProcessCalls++;
  const argList = Array.isArray(args) ? args.map((x) => String(x)) : [];
  const fullCmd = `${String(fileOrCmd || '')} ${argList.join(' ')}`.trim();
  pushLimited(state.observedChildCommands, `${apiName}: ${fullCmd.slice(0, 220)}`, 80);

  for (const pat of FORBIDDEN_CMD_PATTERNS) {
    if (pat.re.test(fullCmd)) {
      pushLimited(state.violations.process, {
        ts: new Date().toISOString(),
        api: apiName,
        rule: pat.rule,
        command: fullCmd.slice(0, 300)
      });
    }
  }
}

for (const fnName of ['spawn', 'execFile', 'fork', 'spawnSync', 'execFileSync']) {
  if (typeof childProcess[fnName] === 'function') {
    const orig = childProcess[fnName];
    childProcess[fnName] = function (file, args, ...rest) {
      inspectChildProcess(`child_process.${fnName}`, file, Array.isArray(args) ? args : []);
      return orig.call(this, file, args, ...rest);
    };
  }
}
for (const fnName of ['exec', 'execSync']) {
  if (typeof childProcess[fnName] === 'function') {
    const orig = childProcess[fnName];
    childProcess[fnName] = function (command, ...rest) {
      inspectChildProcess(`child_process.${fnName}`, command, []);
      return orig.call(this, command, ...rest);
    };
  }
}

function getIndependentProbeSnapshot() {
  return {
    pid: state.pid,
    startedAt: state.startedAt,
    finishedAt: new Date().toISOString(),
    workspaceRoot: state.workspaceRoot,
    counts: { ...state.counts },
    observedWriteRoots: Array.from(state.observedWriteRoots),
    observedChildCommands: [...state.observedChildCommands],
    observedNetTargets: [...state.observedNetTargets],
    violations: {
      fs: [...state.violations.fs],
      network: [...state.violations.network],
      process: [...state.violations.process]
    },
    totalViolationCount:
      state.violations.fs.length +
      state.violations.network.length +
      state.violations.process.length
  };
}

function flushIndependentProbeReport(customPath) {
  const out = customPath || probeOutPath;
  const snap = getIndependentProbeSnapshot();
  if (out) {
    try {
      rawMkdirSync(path.dirname(out), { recursive: true });
      rawWriteFileSync(out, JSON.stringify(snap, null, 2), 'utf8');
    } catch {}
  }
  return snap;
}

if (probeOutPath) {
  process.on('beforeExit', () => {
    flushIndependentProbeReport();
  });
  process.on('exit', () => {
    flushIndependentProbeReport();
  });
}

globalThis.__POCKET_INDEPENDENT_PROBE__ = {
  getIndependentProbeSnapshot,
  flushIndependentProbeReport
};

module.exports = {
  getIndependentProbeSnapshot,
  flushIndependentProbeReport
};
