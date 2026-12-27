const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const PRODUCTION_PORT_RANGE = Object.freeze({ min: 17890, max: 17910 });
const ISOLATED_PORT_RANGE = Object.freeze({ min: 17990, max: 18000 });

const VALID_ENV_MODES = new Set(['production', 'development', 'test', 'drill']);

const ENV_BADGES = Object.freeze({
  production: '',
  development: '开发隔离版',
  test: '自动测试隔离版',
  drill: '恢复演练隔离版'
});

class EnvIsolationError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'EnvIsolationError';
    this.code = code;
    this.details = details;
  }
}

// 只有当前打包主进程实际解析出的同一份配置可以启用真实服务。
// 模拟安装路径和普通配置对象仍可测试目录选择，但不授予凭据或联网权限。
const productionConfigs = new WeakMap();
const isolatedConfigs = new WeakMap();

function isRuntimeIsolated(cfg, inherited) {
  if (!productionConfigs.has(cfg) || (inherited && inherited !== cfg)) return true;
  const mode = String(process.env.POCKET_ENV || '').trim().toLowerCase();
  const flag = String(process.env.POCKET_ISOLATED_MODE || '').trim();
  return cfg.envMode !== 'production' || cfg.isolated !== false ||
    cfg.dataDir !== productionConfigs.get(cfg) ||
    cfg.allowRealCredentials !== true || cfg.allowExternalNetwork !== true ||
    !['', 'production'].includes(mode) || !['', '0'].includes(flag) ||
    Boolean(process.env.POCKET_TEST_SANDBOX);
}

// 服务把配置传给下层前也要核对当前存储。冲突时传入明确的隔离对象，避免下层回退到全局配置。
const blockedService = Object.freeze({ isolated: true });
function serviceEnvConfig(cfg, store) {
  return cfg === store?.envConfig ? cfg : blockedService;
}

// 测试启动器为每组发放单独的临时根目录，子进程只能继续缩小范围。
function inTestSandbox(dir) {
  const root = process.env.POCKET_TEST_SANDBOX;
  if (!root) return true;
  if (!path.isAbsolute(root) || !/^pocket-test-run-[\w-]+$/.test(path.basename(root))) return false;
  const within = value => {
    const rel = path.relative(root, value);
    return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  // 启动器传入的是新建目录的物理地址，先拒绝明显越界的路径，再核实目标的物理地址。
  return within(dir) && within(resolveCanonicalPath(dir));
}

function validIsolatedDir(dir, cfg) {
  if (!dir || cfg?.isolated !== true || !inTestSandbox(dir)) return false;
  if (isolatedConfigs.get(cfg) === dir) return true;
  // 专项测试手工构造的配置只能指向本次临时样本，不能冒充开发或正式配置。
  const root = process.env.POCKET_TEST_SANDBOX;
  return Boolean(root) && process.env.POCKET_ENV === 'test' && process.env.POCKET_ISOLATED_MODE === '1' &&
    cfg.envMode === 'test' && /^pocket-test-/.test(path.relative(root, dir));
}

function assertStoreEnvironment(dir, cfg) {
  if (dir === cfg?.dataDir && (!isRuntimeIsolated(cfg) || validIsolatedDir(dir, cfg))) return;
  throw new EnvIsolationError('ENV_STORE_UNSAFE', '存储目录和运行环境不匹配，已停止打开记录。');
}

const ownedTempDirs = new Set();

/**
 * 解析路径的规范化物理路径（若目标尚不存在，解析其最近已存在祖先目录的 realpath 再拼接剩余部分，防软链接逃逸）
 */
function resolveCanonicalPath(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') {
    throw new EnvIsolationError('ENV_INVALID_PATH', '路径配置为空或格式非法');
  }
  const abs = path.resolve(inputPath.trim());
  const tailSegments = [];
  let cursor = abs;

  while (true) {
    if (fs.existsSync(cursor)) {
      let realBase = cursor;
      try {
        realBase = fs.realpathSync(cursor);
      } catch {}
      return tailSegments.length > 0 ? path.join(realBase, ...tailSegments.reverse()) : realBase;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return abs;
    }
    tailSegments.push(path.basename(cursor));
    cursor = parent;
  }
}

function normalizeForCompare(p) {
  const canon = resolveCanonicalPath(p);
  return process.platform === 'win32' ? canon.toLowerCase() : canon;
}

/**
 * 判断 targetPath 是否位于 baseDir 内部（allowEqual=false 时要求必须是严格子路径）
 */
function isPathInsideDir(targetPath, baseDir, { allowEqual = true } = {}) {
  try {
    const normTarget = normalizeForCompare(targetPath);
    const normBase = normalizeForCompare(baseDir);
    const rel = path.relative(normBase, normTarget);
    if (rel === '') return Boolean(allowEqual);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

/**
 * 将 file:/// URL 或普通路径转换为本地文件系统路径；非本地路径返回 ''
 */
function fileUrlOrPathToLocalPath(rawUrlOrPath) {
  const s = String(rawUrlOrPath || '').trim();
  if (!s) return '';
  if (/^(?:data:|blob:|about:)/i.test(s)) return '';
  if (/^https?:\/\//i.test(s)) return '';
  if (/^file:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      let pathname = decodeURIComponent(u.pathname || '');
      if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(pathname)) {
        pathname = pathname.slice(1);
      }
      return path.resolve(pathname);
    } catch {
      const stripped = decodeURIComponent(s.replace(/^file:\/\/\/?/i, ''));
      return path.resolve(stripped);
    }
  }
  return path.resolve(s);
}

/**
 * 清洗文件名片段，防止通过任务 ID 等输入构造 ../ 目录穿越写入
 */
function sanitizeSafeFileSegment(rawSegment, fallback = 'item') {
  const cleaned = String(rawSegment ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return cleaned || fallback;
}

/**
 * 获取工作区根目录（默认基于当前源码目录向上三级：app/src/main -> 待办工具）
 */
function getDefaultWorkspaceRoot(customWorkspaceRoot) {
  if (customWorkspaceRoot) return resolveCanonicalPath(customWorkspaceRoot);
  return resolveCanonicalPath(path.resolve(__dirname, '..', '..', '..'));
}

/**
 * 按具体隔离环境类型（development / test / drill）严格分域校验目录：
 * - development：仅允许 <workspaceRoot>/runtime/dev-* 或 <os.tmpdir()>/pocket-dev-*
 * - test：严禁进入 <workspaceRoot>/runtime/（防止误清开发记录），仅允许 <os.tmpdir()>/pocket-test-*（禁止沿用 dev 或 drill 目录）
 * - drill：仅允许 <os.tmpdir()>/pocket-drill-* 或 <workspaceRoot>/runtime/drill-*（禁止沿用 dev 或 test 目录）
 * 任何跨环境混用、越界或目录不可写均直接抛出 EnvIsolationError 停止，严禁回退至正式目录！
 */
function ensureAuthorizedIsolatedDir(dirPath, { workspaceRoot, envMode = 'development', label = 'dataDir' } = {}) {
  if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) {
    throw new EnvIsolationError('ENV_INVALID_PATH', `隔离环境 (${envMode}) ${label} 路径不能为空`);
  }

  const wsRoot = getDefaultWorkspaceRoot(workspaceRoot);
  const allowedRuntimeRoot = path.join(wsRoot, 'runtime');
  const tmpRoot = resolveCanonicalPath(os.tmpdir());

  let canonicalTarget;
  try {
    canonicalTarget = resolveCanonicalPath(dirPath);
  } catch (err) {
    throw new EnvIsolationError('ENV_INVALID_PATH', `隔离环境 ${label} 路径非法: ${err.message}`, { dirPath });
  }

  // 1. 显式拦截高危禁区（项目根 data、release、backups、app）
  const forbiddenRoots = [
    path.join(wsRoot, 'data'),
    path.join(wsRoot, 'release'),
    path.join(wsRoot, 'backups'),
    path.join(wsRoot, 'app')
  ];
  for (const fb of forbiddenRoots) {
    if (isPathInsideDir(canonicalTarget, fb, { allowEqual: true })) {
      throw new EnvIsolationError(
        'ENV_PATH_FORBIDDEN',
        `隔离环境严禁使用受保护目录 (${label}): ${canonicalTarget}`,
        { dirPath: canonicalTarget, forbiddenRoot: fb, envMode }
      );
    }
  }

  const insideWorkspace = isPathInsideDir(canonicalTarget, wsRoot, { allowEqual: true });
  const inRuntime = isPathInsideDir(canonicalTarget, allowedRuntimeRoot, { allowEqual: false });
  const inTmpRoot = !insideWorkspace && isPathInsideDir(canonicalTarget, tmpRoot, { allowEqual: false });

  // 2. 先校验大边界（必须在工作区 runtime/ 子目录或系统临时目录 pocket-* 下）
  let runtimeFirstSeg = '';
  if (inRuntime) {
    const relFromRuntime = path.relative(normalizeForCompare(allowedRuntimeRoot), normalizeForCompare(canonicalTarget));
    runtimeFirstSeg = (relFromRuntime.split(/[\\/]/)[0] || '').toLowerCase();
  }

  let tmpFirstSeg = '';
  if (inTmpRoot) {
    const relFromTmp = path.relative(normalizeForCompare(tmpRoot), normalizeForCompare(canonicalTarget));
    tmpFirstSeg = (relFromTmp.split(/[\\/]/)[0] || '').toLowerCase();
  }

  const inGeneralSandbox = insideWorkspace ? inRuntime : (inTmpRoot && tmpFirstSeg.startsWith('pocket-'));
  if (!inGeneralSandbox) {
    throw new EnvIsolationError(
      'ENV_PATH_OUT_OF_BOUNDS',
      `隔离环境 (${envMode}) ${label} 越出授权范围: ${canonicalTarget}`,
      { dirPath: canonicalTarget, envMode, allowedRuntimeRoot, tmpRoot }
    );
  }

  // 3. 严格校验不同隔离环境之间的专属目录域，严禁跨环境串用（尤其禁止 test 触碰 dev 或 drill 目录）
  if (envMode === 'test') {
    const validTestTmp = !insideWorkspace && inTmpRoot && tmpFirstSeg.startsWith('pocket-test-');
    if (!validTestTmp) {
      throw new EnvIsolationError(
        'ENV_CROSS_ENV_DIR_FORBIDDEN',
        `自动化测试环境 (test) 严禁使用开发环境或恢复演练环境目录，仅允许独立的系统临时目录 pocket-test-*: ${canonicalTarget}`,
        { dirPath: canonicalTarget, envMode, label }
      );
    }
  } else if (envMode === 'drill') {
    const validDrillRuntime = insideWorkspace && inRuntime && runtimeFirstSeg.startsWith('drill-');
    const validDrillTmp = !insideWorkspace && inTmpRoot && tmpFirstSeg.startsWith('pocket-drill-');
    if (!validDrillRuntime && !validDrillTmp) {
      throw new EnvIsolationError(
        'ENV_CROSS_ENV_DIR_FORBIDDEN',
        `恢复演练环境 (drill) 严禁复用开发或测试目录，仅允许独立的 pocket-drill-* 或 runtime/drill-* 目录: ${canonicalTarget}`,
        { dirPath: canonicalTarget, envMode, label }
      );
    }
  } else if (envMode === 'development') {
    const isTestOrDrillRuntime = runtimeFirstSeg.startsWith('test-') || runtimeFirstSeg.startsWith('drill-');
    const isTestOrDrillTmp = tmpFirstSeg.startsWith('pocket-test-') || tmpFirstSeg.startsWith('pocket-drill-');
    const validDevRuntime = insideWorkspace && inRuntime && !isTestOrDrillRuntime;
    const validDevTmp = !insideWorkspace && inTmpRoot && tmpFirstSeg.startsWith('pocket-dev-') && !isTestOrDrillTmp;
    if (!validDevRuntime && !validDevTmp) {
      throw new EnvIsolationError(
        'ENV_CROSS_ENV_DIR_FORBIDDEN',
        `日常开发环境 (development) 严禁混用测试或演练目录，仅允许 runtime/dev-*（或临时区 pocket-dev-*）: ${canonicalTarget}`,
        { dirPath: canonicalTarget, envMode, label }
      );
    }
  }

  if (!inTestSandbox(canonicalTarget)) {
    throw new EnvIsolationError('ENV_PATH_OUT_OF_BOUNDS', '测试路径越出本次临时目录');
  }

  // 4. 检查是否被非目录占用，并真实执行写入与删除探测（目录只读或权限拒绝时直接抛 ENV_DIR_UNWRITABLE 停止，0 回退）
  try {
    if (fs.existsSync(canonicalTarget)) {
      const st = fs.statSync(canonicalTarget);
      if (!st.isDirectory()) {
        throw new EnvIsolationError(
          'ENV_DIR_NOT_DIRECTORY',
          `隔离环境 ${label} 目标路径已被非目录文件占用: ${canonicalTarget}`,
          { dirPath: canonicalTarget }
        );
      }
    } else {
      fs.mkdirSync(canonicalTarget, { recursive: true });
    }

    const realCreated = resolveCanonicalPath(canonicalTarget);
    const probeFile = path.join(realCreated, `.write-probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    fs.writeFileSync(probeFile, 'ok', 'utf8');
    fs.unlinkSync(probeFile);
    return realCreated;
  } catch (err) {
    if (err instanceof EnvIsolationError) throw err;
    throw new EnvIsolationError(
      'ENV_DIR_UNWRITABLE',
      `隔离环境 ${label} 不可写或无法创建，已安全停止（禁止回退至正式目录）: ${err.message}`,
      { dirPath: canonicalTarget, cause: err.code || err.message }
    );
  }
}

/**
 * 记录隔离拦截审计证据（内存 + 当前隔离目录 isolation-audit.jsonl 双留痕）
 */
function recordIsolationAudit(envCfg, category, action, detail = {}) {
  const entry = {
    ts: new Date().toISOString(),
    pid: process.pid,
    envMode: envCfg?.envMode || 'unknown',
    instanceId: envCfg?.instanceId || '',
    category,
    action,
    detail
  };
  if (envCfg && Array.isArray(envCfg.auditEvents)) {
    envCfg.auditEvents.push(entry);
  }
  if (envCfg && !envCfg.dataReadOnly && validIsolatedDir(envCfg.dataDir, envCfg)) {
    try {
      if (fs.existsSync(envCfg.dataDir) && fs.statSync(envCfg.dataDir).isDirectory()) {
        const logFile = path.join(envCfg.dataDir, 'isolation-audit.jsonl');
        fs.appendFileSync(logFile, JSON.stringify(entry) + '\n', 'utf8');
      }
    } catch {}
  }
  return entry;
}

/**
 * 校验写入路径必须位于指定基准目录内部（防图片、收件箱、临时文件越界写入）
 */
function assertWritablePathInDir(targetPath, allowedBaseDir, envCfg = null, context = 'file-write') {
  if (!targetPath || !allowedBaseDir) {
    throw new EnvIsolationError('ENV_FILE_WRITE_BLOCKED', `写入路径或基准目录缺失 (${context})`);
  }
  const inside = isPathInsideDir(targetPath, allowedBaseDir, { allowEqual: false });
  if (!inside) {
    recordIsolationAudit(envCfg, 'file-write-blocked', context, {
      targetPath: String(targetPath),
      allowedBaseDir: String(allowedBaseDir)
    });
    throw new EnvIsolationError(
      'ENV_FILE_WRITE_BLOCKED',
      `已拦截越界文件写入 (${context}): ${targetPath} 不属于目录 ${allowedBaseDir}`,
      { targetPath, allowedBaseDir, context }
    );
  }
  return path.resolve(targetPath);
}

/**
 * 校验隔离环境下是否允许读取外部文件或 URL（覆盖任务 filePath、本地图片与外网图片）
 */
function checkReadableResourceInEnv(rawPathOrUrl, envCfg, { extraAllowedDirs = [], context = 'resource-read' } = {}) {
  const s = String(rawPathOrUrl || '').trim();
  if (!s) return { allowed: false, reason: 'empty' };
  if (/^data:image\//i.test(s)) return { allowed: true, kind: 'data-url' };

  if (!isRuntimeIsolated(envCfg)) {
    return { allowed: true, kind: 'unrestricted-production' };
  }

  if (/^https?:\/\//i.test(s)) {
    let isLocalLoopback = false;
    try {
      const u = new URL(s);
      isLocalLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname.toLowerCase());
    } catch {}
    if (!isLocalLoopback) {
      recordIsolationAudit(envCfg, 'network-blocked', context, { url: s });
      return { allowed: false, reason: 'external-network-blocked' };
    }
    return { allowed: true, kind: 'loopback-http' };
  }

  const localPath = fileUrlOrPathToLocalPath(s);
  if (!localPath) {
    recordIsolationAudit(envCfg, 'file-read-blocked', context, { raw: s, reason: 'unsupported-protocol' });
    return { allowed: false, reason: 'unsupported-protocol' };
  }

  const allowedBases = validIsolatedDir(envCfg?.dataDir, envCfg) ? [envCfg.dataDir, ...extraAllowedDirs] : [];
  for (const base of allowedBases) {
    if (isPathInsideDir(localPath, base, { allowEqual: false })) {
      return { allowed: true, kind: 'isolated-local-file', localPath };
    }
  }

  recordIsolationAudit(envCfg, 'file-read-blocked', context, {
    requestedPath: localPath,
    allowedDataDir: envCfg?.dataDir
  });
  return { allowed: false, reason: 'outside-isolated-dir', localPath };
}

// 临时包不接管正式环境。未完成的包、普通双击和不明确的测试目录都在写盘前停止。
function assertStagedLaunch(execPath, requestedMode, env) {
  const exe = resolveCanonicalPath(execPath);
  const root = path.dirname(path.dirname(exe));
  if (!/^\.staging-/i.test(path.basename(root))) return;
  const data = String(env.POCKET_TEST_DATA_DIR || '').trim();
  const profile = String(env.POCKET_TEST_USER_DATA_DIR || '').trim();
  const invalid = () => new EnvIsolationError('ENV_STAGE_UNSAFE', '临时包仅允许在独立的验收环境中启动。');
  if (requestedMode !== 'test' || env.POCKET_ISOLATED_MODE !== '1' ||
      !path.isAbsolute(data) || !path.isAbsolute(profile) ||
      isPathInsideDir(data, profile) || isPathInsideDir(profile, data)) throw invalid();
  const marker = path.join(root, 'stage-ready.json');
  let ready;
  try {
    if (!fs.lstatSync(marker).isFile()) throw invalid();
    ready = JSON.parse(fs.readFileSync(marker, 'utf8'));
  } catch { throw invalid(); }
  if (ready?.format !== 1 || ready.executable !== path.relative(root, exe).split(path.sep).join('/')) throw invalid();
}

/**
 * 解析并初始化当前运行环境配置（四套独立环境：production / development / test / drill）
 * 核心安全准则：
 *   - 未打包态默认强制开启隔离；
 *   - test 模式强制忽略外部残留的 POCKET_DATA_DIR / POCKET_USER_DATA_DIR，每次新建独立确认归属的 pocket-test-* 临时目录；
 *   - drill 模式仅接受显式传入或 POCKET_DRILL_DATA_DIR（忽略通用 POCKET_DATA_DIR 防止串入开发目录）；
 *   - 目录不可写、越界或跨环境混用一律抛出 EnvIsolationError，严禁回退至正式目录！
 */
function resolveRuntimeEnvConfig(options = {}) {
  const isPackaged = typeof options.isPackaged === 'boolean' ? options.isPackaged : false;
  const envVars = options.env || process.env;
  const workspaceRoot = getDefaultWorkspaceRoot(options.workspaceRoot);
  const execPath = options.execPath || process.execPath;

  const rawRequestedEnv = String(options.envMode || envVars.POCKET_ENV || '').trim().toLowerCase();
  if (isPackaged) assertStagedLaunch(execPath, rawRequestedEnv, envVars);
  if (rawRequestedEnv && !VALID_ENV_MODES.has(rawRequestedEnv)) {
    throw new EnvIsolationError(
      'ENV_INVALID_MODE',
      `未知的 POCKET_ENV 环境标识 "${rawRequestedEnv}"（仅支持 production / development / test / drill）`
    );
  }

  const explicitIsolatedFlag = String(envVars.POCKET_ISOLATED_MODE || '').trim();
  if (explicitIsolatedFlag === '0' && !isPackaged) {
    throw new EnvIsolationError(
      'ENV_ISOLATION_BYPASS_FORBIDDEN',
      '未打包开发/测试入口强制要求开启环境隔离，禁止通过 POCKET_ISOLATED_MODE=0 绕过隔离机制'
    );
  }

  let envMode;
  if (rawRequestedEnv) {
    if (rawRequestedEnv === 'production' && (!isPackaged || explicitIsolatedFlag === '1')) {
      throw new EnvIsolationError(
        'ENV_PRODUCTION_MISMATCH',
        '未打包代码或开启 POCKET_ISOLATED_MODE=1 时，禁止以 production 正式环境身份运行'
      );
    }
    envMode = rawRequestedEnv;
  } else if (isPackaged && explicitIsolatedFlag !== '1') {
    envMode = 'production';
  } else {
    envMode = 'development';
  }

  const isolated = envMode !== 'production';
  const instanceId = options.instanceId || `${envMode}-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;

  // 正式安装位置只认项目根目录下已就绪的数据。缺失时不要另建一份空库。
  if (!isolated) {
    const exeDir = path.dirname(execPath);
    const parent = path.dirname(exeDir);
    const inProject = path.basename(parent).toLowerCase() === 'release';
    const chosenDataDir = inProject ? path.resolve(parent, '..', 'data') : path.join(exeDir, 'data');
    if (!inTestSandbox(chosenDataDir)) {
      throw new EnvIsolationError('ENV_PATH_OUT_OF_BOUNDS', '测试进程只能解析本次临时目录内的模拟安装路径');
    }
    if (inProject) {
      const dir = fs.lstatSync(chosenDataDir, {throwIfNoEntry:false});
      // 有旧文件时交给存储层做恢复或只读提示，不能在显示提示前就退出。
      if (!dir?.isDirectory() || fs.readdirSync(chosenDataDir).length === 0) {
        throw new EnvIsolationError('ENV_PRODUCTION_DATA_REQUIRED',
          '项目根目录的数据目录缺失或为空，已停止启动。请核对数据迁移和备份。');
      }
    }
    const cfg = {
      envMode: 'production',
      isolated: false,
      requireExistingTasks: inProject,
      envBadge: '',
      instanceId,
      workspaceRoot,
      dataDir: chosenDataDir,
      userDataDir: options.defaultUserDataDir || '',
      tempRootDir: os.tmpdir(),
      portRange: { ...PRODUCTION_PORT_RANGE },
      defaultPort: PRODUCTION_PORT_RANGE.min,
      allowAutoLaunch: true,
      allowExternalNetwork: true,
      allowRealCredentials: true,
      allowDouyinAutoSync: true,
      ownsDataDirTemp: false,
      ownsUserDataTemp: false,
      ignoredAmbientEnvVars: [],
      auditEvents: []
    };
    if (envVars === process.env && execPath === process.execPath &&
        process.type === 'browser' && process.versions?.electron && require('electron').app?.isPackaged === true) {
      productionConfigs.set(cfg, chosenDataDir);
    }
    return cfg;
  }

  // 2. 隔离环境（development / test / drill）：严格按环境取参，禁止 test/drill 继承残留的通用 POCKET_DATA_DIR！
  const ignoredAmbientEnvVars = [];
  let rawDataDir = '';
  let rawUserDataDir = '';

  if (envMode === 'test') {
    // 自动化测试严禁继承环境变量中的通用 POCKET_DATA_DIR / POCKET_USER_DATA_DIR，防止误清开发或演练记录！
    if (envVars.POCKET_DATA_DIR) ignoredAmbientEnvVars.push('POCKET_DATA_DIR');
    if (envVars.POCKET_USER_DATA_DIR) ignoredAmbientEnvVars.push('POCKET_USER_DATA_DIR');

    // 仅当测试显式通过代码 options.dataDir（或专用 POCKET_TEST_DATA_DIR）指定了一个待校验的 pocket-test-* 目录时才使用，否则每次强制新建全新临时目录
    if (options.dataDir !== undefined && String(options.dataDir).trim() !== '') {
      rawDataDir = String(options.dataDir).trim();
    } else if (envVars.POCKET_TEST_DATA_DIR && String(envVars.POCKET_TEST_DATA_DIR).trim() !== '') {
      rawDataDir = String(envVars.POCKET_TEST_DATA_DIR).trim();
    }

    if (options.userDataDir !== undefined && String(options.userDataDir).trim() !== '') {
      rawUserDataDir = String(options.userDataDir).trim();
    } else if (envVars.POCKET_TEST_USER_DATA_DIR && String(envVars.POCKET_TEST_USER_DATA_DIR).trim() !== '') {
      rawUserDataDir = String(envVars.POCKET_TEST_USER_DATA_DIR).trim();
    }
  } else if (envMode === 'drill') {
    if (envVars.POCKET_DATA_DIR) ignoredAmbientEnvVars.push('POCKET_DATA_DIR');
    if (envVars.POCKET_USER_DATA_DIR) ignoredAmbientEnvVars.push('POCKET_USER_DATA_DIR');

    if (options.dataDir !== undefined && String(options.dataDir).trim() !== '') {
      rawDataDir = String(options.dataDir).trim();
    } else if (envVars.POCKET_DRILL_DATA_DIR && String(envVars.POCKET_DRILL_DATA_DIR).trim() !== '') {
      rawDataDir = String(envVars.POCKET_DRILL_DATA_DIR).trim();
    }

    if (options.userDataDir !== undefined && String(options.userDataDir).trim() !== '') {
      rawUserDataDir = String(options.userDataDir).trim();
    } else if (envVars.POCKET_DRILL_USER_DATA_DIR && String(envVars.POCKET_DRILL_USER_DATA_DIR).trim() !== '') {
      rawUserDataDir = String(envVars.POCKET_DRILL_USER_DATA_DIR).trim();
    }
  } else {
    // development 日常开发环境
    const explicitDataDir = options.dataDir !== undefined ? options.dataDir : envVars.POCKET_DATA_DIR;
    const explicitUserDataDir = options.userDataDir !== undefined ? options.userDataDir : envVars.POCKET_USER_DATA_DIR;
    rawDataDir = explicitDataDir ? String(explicitDataDir).trim() : '';
    rawUserDataDir = explicitUserDataDir ? String(explicitUserDataDir).trim() : '';
  }

  let ownsDataDirTemp = false;
  let ownsUserDataTemp = false;

  if (!rawDataDir) {
    if (envMode === 'development') {
      rawDataDir = path.join(workspaceRoot, 'runtime', 'dev-data');
    } else if (envMode === 'test') {
      rawDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-data-'));
      ownsDataDirTemp = true;
    } else if (envMode === 'drill') {
      rawDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-drill-data-'));
      ownsDataDirTemp = true;
    }
  }

  if (!rawUserDataDir) {
    if (envMode === 'development') {
      rawUserDataDir = path.join(workspaceRoot, 'runtime', 'dev-profile');
    } else if (envMode === 'test') {
      rawUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-profile-'));
      ownsUserDataTemp = true;
    } else if (envMode === 'drill') {
      rawUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-drill-profile-'));
      ownsUserDataTemp = true;
    }
  }

  const dataDir = ensureAuthorizedIsolatedDir(rawDataDir, { workspaceRoot, envMode, label: 'dataDir' });
  const userDataDir = ensureAuthorizedIsolatedDir(rawUserDataDir, { workspaceRoot, envMode, label: 'userDataDir' });

  if (ownsDataDirTemp) ownedTempDirs.add(dataDir);
  if (ownsUserDataTemp) ownedTempDirs.add(userDataDir);

  const tempRootDir = path.join(dataDir, 'tmp');
  fs.mkdirSync(tempRootDir, { recursive: true });

  let portMin = ISOLATED_PORT_RANGE.min;
  let portMax = ISOLATED_PORT_RANGE.max;
  const rawPortOverride = options.port !== undefined ? options.port : envVars.POCKET_PORT;
  if (rawPortOverride !== undefined && String(rawPortOverride).trim() !== '') {
    const pNum = Number(rawPortOverride);
    if (!Number.isInteger(pNum) || pNum < ISOLATED_PORT_RANGE.min || pNum > ISOLATED_PORT_RANGE.max) {
      throw new EnvIsolationError(
        'ENV_PORT_OUT_OF_RANGE',
        `隔离环境端口 (${rawPortOverride}) 越出允许区间 ${ISOLATED_PORT_RANGE.min}~${ISOLATED_PORT_RANGE.max}（严禁进入正式版 17890~17910 区间）`,
        { requestedPort: rawPortOverride, allowedRange: ISOLATED_PORT_RANGE }
      );
    }
    portMin = pNum;
  }

  const resolvedCfg = {
    envMode,
    isolated: true,
    envBadge: ENV_BADGES[envMode] || '隔离环境',
    instanceId,
    workspaceRoot,
    dataDir,
    userDataDir,
    tempRootDir,
    portRange: { min: portMin, max: portMax },
    defaultPort: portMin,
    allowAutoLaunch: false,
    allowExternalNetwork: false,
    allowRealCredentials: false,
    allowDouyinAutoSync: false,
    ownsDataDirTemp,
    ownsUserDataTemp,
    ignoredAmbientEnvVars,
    auditEvents: []
  };

  isolatedConfigs.set(resolvedCfg, dataDir);
  if (ignoredAmbientEnvVars.length > 0) {
    recordIsolationAudit(resolvedCfg, 'env-guard', 'ambient-env-vars-ignored', {
      envMode,
      ignoredVars: ignoredAmbientEnvVars
    });
  }

  return resolvedCfg;
}

/**
 * 仅清理本次运行创建且确认归属在 os.tmpdir()/pocket-* 的临时目录（绝不误删 runtime/dev-data 或其他环境目录）
 */
function cleanupOwnedIsolatedTempDirs(envCfg) {
  const cleaned = [];
  const candidates = [];
  if (envCfg?.ownsDataDirTemp && envCfg.dataDir) candidates.push(envCfg.dataDir);
  if (envCfg?.ownsUserDataTemp && envCfg.userDataDir) candidates.push(envCfg.userDataDir);

  const tmpRoot = resolveCanonicalPath(os.tmpdir());
  for (const dir of candidates) {
    if (!ownedTempDirs.has(dir)) continue;
    if (!isPathInsideDir(dir, tmpRoot, { allowEqual: false })) continue;
    const rel = path.relative(normalizeForCompare(tmpRoot), normalizeForCompare(dir));
    if (!rel.toLowerCase().startsWith('pocket-')) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      ownedTempDirs.delete(dir);
      cleaned.push(dir);
    } catch {}
  }
  return cleaned;
}

module.exports = {
  PRODUCTION_PORT_RANGE,
  ISOLATED_PORT_RANGE,
  ENV_BADGES,
  EnvIsolationError,
  resolveCanonicalPath,
  isPathInsideDir,
  fileUrlOrPathToLocalPath,
  sanitizeSafeFileSegment,
  ensureAuthorizedIsolatedDir,
  recordIsolationAudit,
  assertWritablePathInDir,
  checkReadableResourceInEnv,
  isRuntimeIsolated,
  serviceEnvConfig,
  assertStoreEnvironment,
  resolveRuntimeEnvConfig,
  cleanupOwnedIsolatedTempDirs
};
