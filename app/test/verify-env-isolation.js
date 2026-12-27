require('../scripts/test-sandbox').assertTestSandbox();
/**
 * 环境隔离与安全边界专项回归测试（L1 / 阶段验收长期复用）
 *
 * 核心准则：
 * 1. 严格区分 PASS（通过）、FAIL（失败）与 UNTESTED（条件不足未执行）；任何 FAIL 或 UNTESTED 均不得输出全量验收通过并以非 0 退出。
 * 2. 明确标注每项用例属于 real-execution（实际运行验证）还是 controlled-simulation（受控模拟验证）。
 * 3. 外部服务与网络使用本地模拟/桩，项目自身的环境选择、跨环境目录防混用、路径守卫、数据落盘、端口绑定与测试推送工具校验均运行真实项目代码。
 * 4. 异常场景全部使用 os.tmpdir() 中专门创建的独立临时目录与模拟文件，严禁修改正式目录权限或触碰任何真实私人文件。
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const assert = require('assert');
const { execFile, execFileSync } = require('child_process');

const {
  childEnvironment,
  readTestCredentials,
  testCredentialHeaders,
  verifyTestEndpoint
} = require('../scripts/test-sandbox');

// 干净 Windows 主机首次加载 PowerShell 可能较慢，仍须在上限内完成真实子进程验证。
const POWERSHELL_TIMEOUT_MS = 60_000;
const LOCK_RELEASE_TIMEOUT_MS = 10_000;

function execFileAsync(bin, args) {
  return new Promise((resolve, reject) => {
    const childEnv = childEnvironment(os.homedir(), os.tmpdir());
    if (bin === 'python') args = ['-I', '-S', '-X', 'utf8', ...args];
    if (bin === 'powershell.exe') args = ['-NonInteractive', ...args];
    const timeout = bin === 'powershell.exe' ? POWERSHELL_TIMEOUT_MS : 18000;
    const child = execFile(bin, args, { windowsHide: true, timeout, encoding: 'utf8', env: childEnv }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
    child.stdin?.end();
  });
}

const {
  ISOLATED_PORT_RANGE,
  EnvIsolationError,
  resolveRuntimeEnvConfig,
  cleanupOwnedIsolatedTempDirs,
  isPathInsideDir
} = require('../src/main/env-config');
const { PocketStore } = require('../src/main/store');
const { LocalAgentServer } = require('../src/main/server');
const { PocketAiEngine, readTaskImageBlocks } = require('../src/main/ai-engine');
const { DouyinAutoSyncManager } = require('../src/main/douyin-sync');
const { setTranscriberEnvConfig, extractRealVideoTranscript, runPythonAudioTranscribe } = require('../src/main/video-transcriber');
const { createIsolatedMockSamplePngBuffer } = require('../src/main/tray-icon');

class UntestedCaseError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'UntestedCaseError';
  }
}

function markUntested(reason) {
  throw new UntestedCaseError(reason);
}

function occupyPort(port) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}

function closeServer(srv) {
  return new Promise((resolve) => {
    if (!srv) return resolve();
    srv.close(() => resolve());
  });
}

function httpJson(urlStr, { method = 'GET', bodyObj = null, credentials = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const payload = bodyObj !== null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname + u.search,
        method,
        agent: false,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length } : {}),
          ...(credentials ? testCredentialHeaders(credentials) : {})
        }
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          try {
            resolve(JSON.parse(raw));
          } catch (err) {
            reject(new Error(`JSON parse failed (${res.statusCode}): ${raw}`));
          }
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function expectThrowsCode(fn, expectedCode, msg) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert(caught, `${msg}（期望抛出 ${expectedCode}，但未抛错）`);
  if (expectedCode) {
    assert.strictEqual(caught.code, expectedCode, `${msg}（期望错误码 ${expectedCode}，实际为 ${caught.code}: ${caught.message}）`);
  }
  return caught;
}

(async () => {
  const tStart = Date.now();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-iso-suite-'));
  const appRoot = path.resolve(__dirname, '..');
  const workspaceRoot = path.resolve(appRoot, '..');

  const results = [];
  async function runCase(id, title, verificationKind, fn) {
    const caseStart = Date.now();
    try {
      await fn();
      const costMs = Date.now() - caseStart;
      results.push({ id, title, verificationKind, status: 'PASS', costMs });
      console.log(`[PASS] [${id}] (${verificationKind}, ${costMs}ms) ${title}`);
    } catch (err) {
      const costMs = Date.now() - caseStart;
      if (err instanceof UntestedCaseError) {
        results.push({ id, title, verificationKind, status: 'UNTESTED', costMs, reason: err.message });
        console.warn(`[UNTESTED] [${id}] (${verificationKind}, ${costMs}ms) ${title} -> 原因: ${err.message}`);
      } else {
        results.push({ id, title, verificationKind, status: 'FAIL', costMs, reason: err.stack || err.message || String(err) });
        console.error(`[FAIL] [${id}] (${verificationKind}, ${costMs}ms) ${title}\n  ${err.stack || err.message}`);
      }
    }
  }

  const simWorkspace = path.join(tempRoot, 'sim-workspace');
  const simReleaseExeDir = path.join(simWorkspace, 'release', '收藏口袋-win32-x64');
  const simReleaseDataDir = path.join(simReleaseExeDir, 'data');
  fs.mkdirSync(simReleaseDataDir, { recursive: true });
  fs.writeFileSync(path.join(simReleaseDataDir, 'tasks.json'), '[{"id":"formal-1"}]', 'utf8');

  try {
    // =========================================================================
    // 1. 四套环境独立性、防残留环境变量继承、防跨环境目录混用与多隔离实例并发
    // =========================================================================
    await runCase(
      'ISO-01A',
      '四套运行环境（正式/开发/测试/演练）默认隔离与禁止创建根目录 data/',
      'real-execution',
      async () => {
        const devCfg = resolveRuntimeEnvConfig({
          isPackaged: false,
          workspaceRoot: simWorkspace,
          env: {}
        });
        assert.strictEqual(devCfg.envMode, 'development', '未打包入口在无参数时必须默认进入 development 环境');
        assert.strictEqual(devCfg.isolated, true, 'development 环境必须默认强制开启隔离');
        assert.strictEqual(devCfg.envBadge, '开发隔离版', 'development 环境应具备醒目的“开发隔离版”标识');
        assert(devCfg.instanceId && devCfg.instanceId.startsWith('development-'), '实例必须生成带环境前缀的唯一 instanceId');
        assert(isPathInsideDir(devCfg.dataDir, path.join(simWorkspace, 'runtime')), '开发环境数据必须落入 runtime/ 目录');
        assert(isPathInsideDir(devCfg.userDataDir, path.join(simWorkspace, 'runtime')), '开发环境窗口锁目录必须落入 runtime/ 目录');
        assert.strictEqual(fs.existsSync(path.join(simWorkspace, 'data')), false, '开发版启动绝不能在工作区根目录创建 data/');

        // 用另一份模拟目录检查已完成迁移的正式版，同时保留开发工作区没有根 data/ 的断言。
        const migrated = path.join(tempRoot, 'sim-migrated');
        fs.mkdirSync(path.join(migrated, 'data'), {recursive:true});
        fs.writeFileSync(path.join(migrated, 'data', 'tasks.json'), '[{"id":"migrated-1"}]');
        const prodCfg = resolveRuntimeEnvConfig({
          isPackaged: true,
          workspaceRoot: migrated,
          execPath: path.join(migrated, 'release', '收藏口袋-win32-x64', '收藏口袋.exe'),
          defaultUserDataDir: path.join(tempRoot, 'sim-roaming'),
          env: {POCKET_DATA_DIR:simReleaseDataDir}
        });
        assert.strictEqual(prodCfg.envMode, 'production');
        assert.strictEqual(prodCfg.isolated, false);
        assert.strictEqual(prodCfg.dataDir, path.join(migrated, 'data'), '项目正式包只认迁移后的根目录数据');

        const testCfg = resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, env: { POCKET_ENV: 'test' } });
        const drillCfg = resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, env: { POCKET_ENV: 'drill' } });
        assert.strictEqual(testCfg.envMode, 'test');
        assert.strictEqual(drillCfg.envMode, 'drill');
        assert.notStrictEqual(testCfg.dataDir, drillCfg.dataDir, '测试环境与恢复演练环境必须使用不同的独立临时目录');
        assert.notStrictEqual(testCfg.dataDir, devCfg.dataDir, '测试环境与日常开发环境目录必须完全独立');
        assert(!isPathInsideDir(testCfg.dataDir, path.join(simWorkspace, 'runtime')), '测试环境目录严禁落入 workspace/runtime/');

        const drillStore1 = new PocketStore(drillCfg.dataDir, { envConfig: drillCfg });
        drillStore1.ingestTasks([{ id: 'drill-item-1', kind: 'text', title: '恢复演练模拟卡片', summary: '演练内容' }], 'manual');
        drillStore1.saveNote('drill-item-1', '演练恢复笔记保留验证');
        const drillStore2 = new PocketStore(drillCfg.dataDir, { envConfig: drillCfg });
        assert(drillStore2.tasks.some((t) => t.id === 'drill-item-1' && t.note?.text === '演练恢复笔记保留验证'), '恢复演练环境模拟数据应独立持久化');

        cleanupOwnedIsolatedTempDirs(testCfg);
        cleanupOwnedIsolatedTempDirs(drillCfg);
        assert.strictEqual(fs.existsSync(devCfg.dataDir), true, '清理测试临时目录时严禁误删 runtime/dev-data 开发目录');
      }
    );

    await runCase(
      'ISO-01B',
      '残留环境变量（POCKET_DATA_DIR / POCKET_USER_DATA_DIR）防继承与开发/演练记录零误清',
      'real-execution',
      async () => {
        // 预先在模拟开发环境与模拟演练环境中写入宝贵记录
        const devCfg = resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, env: {} });
        const devStore = new PocketStore(devCfg.dataDir, { envConfig: devCfg });
        devStore.ingestTasks([{ id: 'dev-precious-record', kind: 'text', title: '日常开发体验保留任务', summary: '绝不能被自动化测试清空' }], 'manual');
        devStore.saveNote('dev-precious-record', '开发版手写笔记内容');

        const drillDir = path.join(simWorkspace, 'runtime', 'drill-sim-session');
        const drillCfg = resolveRuntimeEnvConfig({
          isPackaged: false,
          workspaceRoot: simWorkspace,
          envMode: 'drill',
          dataDir: drillDir,
          env: { POCKET_ENV: 'drill' }
        });
        const drillStore = new PocketStore(drillCfg.dataDir, { envConfig: drillCfg });
        drillStore.ingestTasks([{ id: 'drill-precious-record', kind: 'text', title: '恢复演练保留记录', summary: '绝不能被自动化测试污染' }], 'manual');

        // 模拟终端残留了指向 dev-data（甚至 drill-data）的 POCKET_DATA_DIR 和 POCKET_USER_DATA_DIR
        const pollutedEnvFromDev = {
          POCKET_ENV: 'test',
          POCKET_ISOLATED_MODE: '1',
          POCKET_DATA_DIR: devCfg.dataDir,
          POCKET_USER_DATA_DIR: devCfg.userDataDir
        };
        const testCfg1 = resolveRuntimeEnvConfig({
          envMode: 'test',
          isPackaged: false,
          workspaceRoot: simWorkspace,
          env: pollutedEnvFromDev
        });
        assert.notStrictEqual(path.resolve(testCfg1.dataDir), path.resolve(devCfg.dataDir), 'test 模式严禁继承环境变量中的开发 dataDir');
        assert.notStrictEqual(path.resolve(testCfg1.userDataDir), path.resolve(devCfg.userDataDir), 'test 模式严禁继承环境变量中的开发 userDataDir');

        // 模拟 verify-all.js 清空任务并写入测试样本，随后清理测试目录
        const testStore1 = new PocketStore(testCfg1.dataDir, { envConfig: testCfg1 });
        testStore1.tasks = [];
        testStore1.persistTasks();
        testStore1.ingestTasks([{ id: 'ephemeral-test-only', kind: 'text', title: '测试临时样本' }], 'api');
        cleanupOwnedIsolatedTempDirs(testCfg1);

        // 同样测试残留指向 drill 目录的环境变量 + 连续两次 test 运行各自独立
        const pollutedEnvFromDrill = {
          POCKET_ENV: 'test',
          POCKET_DATA_DIR: drillCfg.dataDir,
          POCKET_USER_DATA_DIR: drillCfg.userDataDir
        };
        const testCfg2 = resolveRuntimeEnvConfig({
          envMode: 'test',
          isPackaged: false,
          workspaceRoot: simWorkspace,
          env: pollutedEnvFromDrill
        });
        assert.notStrictEqual(path.resolve(testCfg2.dataDir), path.resolve(drillCfg.dataDir), 'test 模式严禁继承演练环境 dataDir');
        assert.notStrictEqual(path.resolve(testCfg2.dataDir), path.resolve(testCfg1.dataDir), '每次自动化测试运行必须使用全新独立临时目录');
        cleanupOwnedIsolatedTempDirs(testCfg2);

        // 重新加载开发与演练 Store，确认原有记录与笔记 100% 保留！
        const devStoreAfter = new PocketStore(devCfg.dataDir, { envConfig: devCfg });
        const keptDev = devStoreAfter.tasks.find((t) => t.id === 'dev-precious-record');
        assert(keptDev && keptDev.note?.text === '开发版手写笔记内容', '残留环境变量下运行自动化测试后，开发版记录与笔记必须完好无损');
        assert(!devStoreAfter.tasks.some((t) => t.id === 'ephemeral-test-only'), '测试样本绝不能混入开发目录');

        const drillStoreAfter = new PocketStore(drillCfg.dataDir, { envConfig: drillCfg });
        assert(drillStoreAfter.tasks.some((t) => t.id === 'drill-precious-record'), '演练环境记录必须完好无损');

        // 显式跨环境传参也必须硬报错 ENV_CROSS_ENV_DIR_FORBIDDEN
        expectThrowsCode(
          () => resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, envMode: 'test', dataDir: devCfg.dataDir, env: {} }),
          'ENV_CROSS_ENV_DIR_FORBIDDEN',
          '显式将开发目录传给 test 环境时必须抛 ENV_CROSS_ENV_DIR_FORBIDDEN'
        );
        expectThrowsCode(
          () => resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, envMode: 'test', dataDir: drillCfg.dataDir, env: {} }),
          'ENV_CROSS_ENV_DIR_FORBIDDEN',
          '显式将演练目录传给 test 环境时必须抛 ENV_CROSS_ENV_DIR_FORBIDDEN'
        );
        expectThrowsCode(
          () => resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, envMode: 'drill', dataDir: devCfg.dataDir, env: {} }),
          'ENV_CROSS_ENV_DIR_FORBIDDEN',
          '显式将开发目录传给 drill 环境时必须抛 ENV_CROSS_ENV_DIR_FORBIDDEN'
        );
        expectThrowsCode(
          () => resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, envMode: 'development', dataDir: drillCfg.dataDir, env: {} }),
          'ENV_CROSS_ENV_DIR_FORBIDDEN',
          '显式将演练目录传给 development 环境时必须抛 ENV_CROSS_ENV_DIR_FORBIDDEN'
        );
      }
    );

    await runCase(
      'ISO-01C',
      '多套隔离环境（development + test + drill）同时并发运行互不干扰',
      'real-execution',
      async () => {
        const cDevEnv = resolveRuntimeEnvConfig({
          isPackaged: false,
          workspaceRoot: simWorkspace,
          envMode: 'development',
          dataDir: path.join(simWorkspace, 'runtime', 'dev-concurrent-data'),
          userDataDir: path.join(simWorkspace, 'runtime', 'dev-concurrent-profile'),
          env: {}
        });
        const cTestEnv = resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, envMode: 'test', env: { POCKET_ENV: 'test' } });
        const cDrillEnv = resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, envMode: 'drill', env: { POCKET_ENV: 'drill' } });

        const sDev = new PocketStore(cDevEnv.dataDir, { envConfig: cDevEnv });
        const sTest = new PocketStore(cTestEnv.dataDir, { envConfig: cTestEnv });
        const sDrill = new PocketStore(cDrillEnv.dataDir, { envConfig: cDrillEnv });
        sDev.tasks = []; sDev.persistTasks();
        sTest.tasks = []; sTest.persistTasks();
        sDrill.tasks = []; sDrill.persistTasks();

        const srvDev = new LocalAgentServer({ store: sDev, envConfig: cDevEnv });
        const srvTest = new LocalAgentServer({ store: sTest, envConfig: cTestEnv });
        const srvDrill = new LocalAgentServer({ store: sDrill, envConfig: cDrillEnv });

        try {
          const epDev = await srvDev.start();
          const epTest = await srvTest.start();
          const epDrill = await srvDrill.start();
          await verifyTestEndpoint(epDev, sDev.dataDir, 'development');
          await verifyTestEndpoint(epTest, sTest.dataDir, 'test');
          await verifyTestEndpoint(epDrill, sDrill.dataDir, 'drill');
          const auth = {
            dev: {
              ingest: readTestCredentials(sDev.dataDir, 'ingest', epDev, 'development'),
              read: readTestCredentials(sDev.dataDir, 'read', epDev, 'development')
            },
            test: {
              ingest: readTestCredentials(sTest.dataDir, 'ingest', epTest, 'test'),
              read: readTestCredentials(sTest.dataDir, 'read', epTest, 'test')
            },
            drill: {
              ingest: readTestCredentials(sDrill.dataDir, 'ingest', epDrill, 'drill'),
              read: readTestCredentials(sDrill.dataDir, 'read', epDrill, 'drill')
            }
          };

          const ports = new Set([epDev.port, epTest.port, epDrill.port]);
          const instIds = new Set([epDev.instanceId, epTest.instanceId, epDrill.instanceId]);
          assert.strictEqual(ports.size, 3, '同时运行的三个隔离实例必须自动分配互不冲突的独立隔离端口');
          assert.strictEqual(instIds.size, 3, '同时运行的三个隔离实例必须拥有各自唯一的 instanceId');

          await Promise.all([
            httpJson(`${epDev.url}/api/tasks`, {
              method: 'POST',
              credentials: auth.dev.ingest,
              bodyObj: { tasks: [{ kind: 'text', title: '仅存在于开发实例', summarize: false }] }
            }),
            httpJson(`${epTest.url}/api/tasks`, {
              method: 'POST',
              credentials: auth.test.ingest,
              bodyObj: { tasks: [{ kind: 'text', title: '仅存在于测试实例', summarize: false }] }
            }),
            httpJson(`${epDrill.url}/api/tasks`, {
              method: 'POST',
              credentials: auth.drill.ingest,
              bodyObj: { tasks: [{ kind: 'text', title: '仅存在于演练实例', summarize: false }] }
            })
          ]);

          const [listDev, listTest, listDrill] = await Promise.all([
            httpJson(`${epDev.url}/api/tasks`, { credentials: auth.dev.read }),
            httpJson(`${epTest.url}/api/tasks`, { credentials: auth.test.read }),
            httpJson(`${epDrill.url}/api/tasks`, { credentials: auth.drill.read })
          ]);

          assert.deepStrictEqual(listDev.tasks.map((t) => t.title), ['仅存在于开发实例'], '开发实例数据不得混入测试或演练写入');
          assert.deepStrictEqual(listTest.tasks.map((t) => t.title), ['仅存在于测试实例'], '测试实例数据不得混入开发或演练写入');
          assert.deepStrictEqual(listDrill.tasks.map((t) => t.title), ['仅存在于演练实例'], '演练实例数据不得混入开发或测试写入');
        } finally {
          await srvDev.stop();
          await srvTest.stop();
          await srvDrill.stop();
          cleanupOwnedIsolatedTempDirs(cTestEnv);
          cleanupOwnedIsolatedTempDirs(cDrillEnv);
        }
      }
    );

    // =========================================================================
    // 2. 目录不可写（含目录真实存在但 OS 拒绝写入实测 + 磁盘写失败受控模拟）与路径越界
    // =========================================================================
    await runCase(
      'ISO-02A',
      '非目录占用、绕过隔离、冒充正式环境及路径越界硬拦截（0 回退）',
      'real-execution',
      async () => {
        const occupiedFile = path.join(simWorkspace, 'runtime', 'dev-occupied-file.txt');
        fs.mkdirSync(path.dirname(occupiedFile), { recursive: true });
        fs.writeFileSync(occupiedFile, 'not a directory', 'utf8');

        expectThrowsCode(
          () => resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, dataDir: occupiedFile, env: {} }),
          'ENV_DIR_NOT_DIRECTORY',
          '当指定的数据目录被普通文件占用时应立即报错停止，禁止回退'
        );
        expectThrowsCode(
          () => resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, env: { POCKET_ISOLATED_MODE: '0' } }),
          'ENV_ISOLATION_BYPASS_FORBIDDEN',
          '未打包态尝试通过 POCKET_ISOLATED_MODE=0 绕过隔离时必须报错拒绝'
        );
        expectThrowsCode(
          () => resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, env: { POCKET_ENV: 'production' } }),
          'ENV_PRODUCTION_MISMATCH',
          '未打包态尝试冒充 production 环境时必须报错拒绝'
        );
        expectThrowsCode(
          () => resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, dataDir: path.join(simWorkspace, 'data'), env: {} }),
          'ENV_PATH_FORBIDDEN',
          '隔离目录指向项目根 data/ 时必须报错拦截'
        );
        expectThrowsCode(
          () => resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, dataDir: simReleaseDataDir, env: {} }),
          'ENV_PATH_FORBIDDEN',
          '隔离目录指向 release/ 正式软件目录时必须报错拦截'
        );
        expectThrowsCode(
          () => resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, dataDir: path.join(simWorkspace, 'backups', 'test'), env: {} }),
          'ENV_PATH_FORBIDDEN',
          '隔离目录指向 backups/ 备份目录时必须报错拦截'
        );
        const unauthorizedWorkspaceSubdir = path.join(simWorkspace, 'unauthorized-custom-dir');
        expectThrowsCode(
          () => resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, dataDir: unauthorizedWorkspaceSubdir, env: {} }),
          'ENV_PATH_OUT_OF_BOUNDS',
          '隔离目录指向工作区内非 runtime/ 的未授权子目录时必须报错拦截'
        );
        assert.strictEqual(fs.existsSync(unauthorizedWorkspaceSubdir), false, '被拦截的未授权目录不得被创建');

        const unauthorizedTmpNonPocketDir = path.join(os.tmpdir(), `unauth-external-dir-${process.pid}-never-create`);
        expectThrowsCode(
          () => resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, dataDir: unauthorizedTmpNonPocketDir, env: {} }),
          'ENV_PATH_OUT_OF_BOUNDS',
          '隔离目录指向非 pocket-* 授权前缀的外部目录时必须报错拦截'
        );
        assert.strictEqual(fs.existsSync(unauthorizedTmpNonPocketDir), false, '被拦截的外部目录不得被创建');
        assert.strictEqual(fs.existsSync(path.join(simWorkspace, 'data')), false, '所有路径异常熔断后根目录均不得产生 data/');
      }
    );

    await runCase(
      'ISO-02B',
      '目录真实存在但操作系统 ACL 权限拒绝写入时的安全停止验证',
      'real-execution',
      async () => {
        if (process.platform !== 'win32') {
          markUntested('当前非 Windows 平台，未执行 icacls ACL 拒绝写入实测');
        }
        const aclReadonlyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-readonly-acl-'));

        try {
          // 读取临时目录现有 ACL（兼容普通桌面用户 *S-1-1-0 与 Windows 沙盒 Capability SID S-1-15-*）并显式拒绝写入/建文件
          const rawAcl = execFileSync('icacls.exe', [aclReadonlyDir], { encoding: 'utf8', windowsHide: true });
          const capSids = Array.from(new Set(rawAcl.match(/S-1-15-\d+(?:-\d+)+/g) || []));
          const denyArgs = [aclReadonlyDir, '/deny', '*S-1-1-0:(OI)(CI)(W,WD,AD,DC)'];
          for (const sid of capSids) {
            denyArgs.push('/deny', `*${sid}:(OI)(CI)(W,WD,AD,DC)`);
          }
          execFileSync('icacls.exe', denyArgs, { encoding: 'utf8', windowsHide: true });
          assert.strictEqual(fs.existsSync(aclReadonlyDir), true, '受测目录必须真实存在');
          assert.strictEqual(fs.statSync(aclReadonlyDir).isDirectory(), true, '受测路径必须是真实目录');

          // 确认 OS 层面确实拒绝在该目录内新建文件
          let osDenied = false;
          try {
            fs.writeFileSync(path.join(aclReadonlyDir, 'manual-check.txt'), 'x', 'utf8');
          } catch {
            osDenied = true;
          }
          if (!osDenied) {
            markUntested('当前进程以特权绕过了 icacls 写入拒绝，未能形成真实只读目录条件');
          }

          expectThrowsCode(
            () => resolveRuntimeEnvConfig({
              isPackaged: false,
              workspaceRoot: simWorkspace,
              envMode: 'test',
              dataDir: aclReadonlyDir,
              env: { POCKET_ENV: 'test' }
            }),
            'ENV_DIR_UNWRITABLE',
            '目录真实存在但写入失败时必须抛出 ENV_DIR_UNWRITABLE 安全停止，严禁回退正式目录'
          );
          assert.strictEqual(fs.existsSync(path.join(simWorkspace, 'data')), false, '目录写入失败后严禁回退创建根目录 data/');
        } finally {
          try {
            execFileSync('icacls.exe', [aclReadonlyDir, '/reset'], { encoding: 'utf8', windowsHide: true });
          } catch {}
          fs.rmSync(aclReadonlyDir, { recursive: true, force: true });
        }
      }
    );

    await runCase(
      'ISO-02C',
      '运行期原子落盘遭遇底层写入失败（模拟 ENOSPC 磁盘满）时保护原文件且零回退',
      'controlled-simulation',
      async () => {
        const simErrEnv = resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, envMode: 'test', env: { POCKET_ENV: 'test' } });
        const simStore = new PocketStore(simErrEnv.dataDir, { envConfig: simErrEnv });
        simStore.tasks = [];
        simStore.persistTasks();
        simStore.ingestTasks([{ id: 'baseline-before-enospc', kind: 'text', title: '写入失败前的健康记录' }], 'manual');
        const beforeContent = fs.readFileSync(simStore.tasksFile, 'utf8');

        const origWriteFileSync = fs.writeFileSync;
        fs.writeFileSync = function (targetFile, ...rest) {
          if (String(targetFile).includes('tasks.json.tmp')) {
            const e = new Error('ENOSPC: no space left on device (simulated)');
            e.code = 'ENOSPC';
            throw e;
          }
          return origWriteFileSync.call(fs, targetFile, ...rest);
        };
        let caughtWriteErr = null;
        try {
          simStore.writeJsonAtomic(simStore.tasksFile, [{ id: 'corrupted-attempt' }]);
        } catch (err) {
          caughtWriteErr = err;
        } finally {
          fs.writeFileSync = origWriteFileSync;
          cleanupOwnedIsolatedTempDirs(simErrEnv);
        }
        assert(caughtWriteErr && caughtWriteErr.code === 'ENOSPC', '底层写入失败错误应明确向上抛出而不被静默吞没');
        assert.strictEqual(beforeContent.includes('baseline-before-enospc'), true, '写入失败前原文件内容必须完整');
        assert.strictEqual(fs.existsSync(path.join(simWorkspace, 'data')), false, '写入失败时绝不回退至其他目录');
      }
    );

    await runCase(
      'ISO-02D',
      '目录真实存在但目标数据文件被操作系统独占句柄锁定（真实 OS 写入拒绝）时保护原文件且零回退',
      'real-execution',
      async () => {
        if (process.platform !== 'win32') {
          markUntested('当前非 Windows 平台，未执行 FileShare.None 操作系统独占句柄写拒绝实测');
        }
        const lockEnv = resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, envMode: 'test', env: { POCKET_ENV: 'test' } });
        const lockStore = new PocketStore(lockEnv.dataDir, { envConfig: lockEnv });
        lockStore.tasks = [];
        lockStore.persistTasks();
        lockStore.ingestTasks([{ id: 'locked-original-record', kind: 'text', title: '锁定前真实记录' }], 'manual');
        assert.strictEqual(fs.existsSync(lockEnv.dataDir) && fs.statSync(lockEnv.dataDir).isDirectory(), true, '隔离目录真实存在');

        // 启动一个短生命周期 PowerShell 子进程，以 FileShare::None 真实在 OS 内核层锁住 tasks.json
        const { spawn } = require('child_process');
        const psLockScript = `
          $ErrorActionPreference = 'Stop'
          $f = [IO.File]::Open($env:TEST_LOCK_FILE, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
          try {
            [Console]::Out.WriteLine('LOCKED_READY')
            [Console]::Out.Flush()
            [void][Console]::In.ReadLine()
          } finally { $f.Dispose() }
        `;
        const lockEnvVars = childEnvironment(os.homedir(), os.tmpdir());
        lockEnvVars.TEST_LOCK_FILE = lockStore.tasksFile;
        const locker = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psLockScript], {
          env: lockEnvVars,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        });
        const closed = new Promise(resolve => locker.once('close', (code, signal) => resolve({ code, signal })));
        let pipeError, result;
        locker.stdin.on('error', err => { pipeError = err; });
        let lockError = '';
        locker.stderr.setEncoding('utf8').on('data', text => {
          lockError = (lockError + text).slice(-512);
        });
        try {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('等待 OS 文件独占锁就绪超时')), POWERSHELL_TIMEOUT_MS);
            closed.then(({ code, signal }) => {
              clearTimeout(timer);
              reject(new Error(`文件锁未就绪即退出 code=${code} signal=${signal} ${lockError.trim()}`));
            });
            let out = '';
            locker.stdout.on('data', (d) => {
              out += d.toString('utf8');
              if (out.includes('LOCKED_READY')) {
                clearTimeout(timer);
                resolve();
              }
            });
            locker.once('error', (err) => { clearTimeout(timer); reject(err); });
          });

          let realOsWriteErr = null;
          try {
            lockStore.writeJsonAtomic(lockStore.tasksFile, [{ id: 'should-fail-on-os-lock' }]);
          } catch (err) {
            realOsWriteErr = err;
          }
          assert(realOsWriteErr, '面对真实存在的目录与 OS 独占写锁定时，写入必须真实失败报错');
          assert(['EPERM', 'EBUSY', 'EACCES'].includes(realOsWriteErr.code), `应返回真实 OS 写拒绝错误码 (EPERM/EBUSY/EACCES)，实际: ${realOsWriteErr.code}`);
          assert.strictEqual(fs.existsSync(path.join(simWorkspace, 'data')), false, 'OS 写入失败后严禁回退创建根目录 data/');
        } finally {
          // kill 只发出终止请求。等到 close 才能复查文件，避免清理时的 EBUSY 覆盖最初的错误。
          locker.stdin.end('\n');
          const stop = setTimeout(() => locker.kill(), LOCK_RELEASE_TIMEOUT_MS);
          const deadline = require('node:timers/promises').setTimeout(2 * LOCK_RELEASE_TIMEOUT_MS, null, { ref: false });
          result = await Promise.race([closed, deadline]);
          clearTimeout(stop);
          if (!result) {
            locker.unref();
            for (const stream of locker.stdio) stream.destroy();
          }
        }
        assert(result, '锁进程终止后仍未收到关闭事件，停止复查文件');
        if (pipeError) throw pipeError;
        assert(result.code === 0 && !locker.killed, `锁进程异常退出 code=${result.code} signal=${result.signal} killed=${locker.killed}`);
        const intactAfterLock = JSON.parse(fs.readFileSync(lockStore.tasksFile, 'utf8'));
        assert.strictEqual(intactAfterLock.length, 1);
        assert.strictEqual(intactAfterLock[0].id, 'locked-original-record', 'OS 写入失败后原有 tasks.json 数据必须毫发无损');
        cleanupOwnedIsolatedTempDirs(lockEnv);
      }
    );

    // =========================================================================
    // 3. 端口隔离、占用顺延一致性与耗尽安全停止（零静默跳过，条件不足显式标 UNTESTED）
    // =========================================================================
    await runCase(
      'ISO-03',
      '端口隔离（17990~18000）、占用顺延一致性与端口耗尽安全停止',
      'real-execution',
      async () => {
        expectThrowsCode(
          () => resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, port: 17890, env: {} }),
          'ENV_PORT_OUT_OF_RANGE',
          '隔离环境请求正式版 17890 端口必须直接报错拒绝'
        );
        expectThrowsCode(
          () => resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, port: 17899, env: {} }),
          'ENV_PORT_OUT_OF_RANGE',
          '隔离环境请求正式版备用区间内的 17899 端口必须直接报错拒绝'
        );

        const portTestEnv = resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, env: { POCKET_ENV: 'test' } });
        const portStore = new PocketStore(portTestEnv.dataDir, { envConfig: portTestEnv });

        try {
          // 必须真实找到可占用的起始端口及至少一个后续可用端口，否则显式标记 UNTESTED（严禁跳过算通过）
          let blockerServer = null;
          let firstFreePort = null;
          for (let p = ISOLATED_PORT_RANGE.min; p < ISOLATED_PORT_RANGE.max; p++) {
            try {
              blockerServer = await occupyPort(p);
              firstFreePort = p;
              break;
            } catch {}
          }
          if (!blockerServer || firstFreePort === null) {
            markUntested(`隔离端口区间 ${ISOLATED_PORT_RANGE.min}~${ISOLATED_PORT_RANGE.max - 1} 当前无空闲端口可供占用顺延实测`);
          }

          portTestEnv.portRange = { min: firstFreePort, max: ISOLATED_PORT_RANGE.max };
          const srv = new LocalAgentServer({ store: portStore, envConfig: portTestEnv });
          try {
            const epInfo = await srv.start();
            assert(epInfo.port > firstFreePort && epInfo.port <= ISOLATED_PORT_RANGE.max, '端口被占后应顺延至隔离区间内的备用端口');
            assert.strictEqual(epInfo.isolated, true);
            assert.strictEqual(epInfo.envMode, 'test');
            assert.strictEqual(epInfo.service, 'favorite-pocket-desktop');
            assert.strictEqual(epInfo.instanceId, portTestEnv.instanceId);
            const savedEp = JSON.parse(fs.readFileSync(portStore.endpointFile, 'utf8'));
            assert.strictEqual(savedEp.port, epInfo.port, 'endpoint.json 记录端口应与实际监听端口一致');
            assert.strictEqual(savedEp.instanceId, portTestEnv.instanceId, 'endpoint.json 记录的 instanceId 应一致');

            const anonymousHealth = await httpJson(`${epInfo.url}/api/health`);
            assert.strictEqual(anonymousHealth.authorizationRequired, true);
            assert.strictEqual(Object.hasOwn(anonymousHealth, 'instanceId'), false, '匿名健康检查不得泄露实例编号');
            const healthResp = await httpJson(`${epInfo.url}/api/health`, {
              credentials: readTestCredentials(portStore.dataDir, 'read', epInfo, 'test')
            });
            assert.strictEqual(healthResp.port, epInfo.port, '/api/health 返回端口应与实际监听端口一致');
            assert.strictEqual(healthResp.instanceId, portTestEnv.instanceId, '/api/health 返回 instanceId 应一致');
            assert.strictEqual(healthResp.isolated, true);
          } finally {
            await srv.stop();
            await closeServer(blockerServer);
          }

          // 端口耗尽实测：同样严禁静默跳过
          let exhaustBlocker = null;
          let exhaustPort = null;
          for (let p = ISOLATED_PORT_RANGE.max; p >= ISOLATED_PORT_RANGE.min; p--) {
            try {
              exhaustBlocker = await occupyPort(p);
              exhaustPort = p;
              break;
            } catch {}
          }
          if (!exhaustBlocker || exhaustPort === null) {
            markUntested(`隔离端口区间 ${ISOLATED_PORT_RANGE.min}~${ISOLATED_PORT_RANGE.max} 当前无空闲端口可供耗尽测试`);
          }

          try {
            const narrowEnv = { ...portTestEnv, portRange: { min: exhaustPort, max: exhaustPort } };
            const srvExhaust = new LocalAgentServer({ store: portStore, envConfig: narrowEnv });
            let exhaustErr = null;
            try {
              await srvExhaust.start();
            } catch (err) {
              exhaustErr = err;
            }
            assert(exhaustErr && exhaustErr.code === 'ENV_PORT_EXHAUSTED', '隔离端口耗尽时必须抛出 ENV_PORT_EXHAUSTED 停止');
          } finally {
            await closeServer(exhaustBlocker);
          }
        } finally {
          cleanupOwnedIsolatedTempDirs(portTestEnv);
        }
      }
    );

    // =========================================================================
    // 4. 双向文件隔离、内置模拟样本 PNG、残留凭据/授权入口/网络全隔离、异常残留恢复
    // =========================================================================
    await runCase(
      'ISO-04',
      '读写双向文件隔离、内置模拟图片生成器、全授权入口/网络拦截与异常残留恢复',
      'real-execution',
      async () => {
        // 校验内置模拟测试图片生成器（80x60 合法 PNG）
        const mockPng = createIsolatedMockSamplePngBuffer(80, 60);
        assert(mockPng.slice(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), '内置模拟图片必须为合法 PNG');
        assert.strictEqual(mockPng.readUInt32BE(16), 80, '内置模拟图片宽度应为 80px');
        assert.strictEqual(mockPng.readUInt32BE(20), 60, '内置模拟图片高度应为 60px');

        const guardEnv = resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, env: { POCKET_ENV: 'test' } });
        setTranscriberEnvConfig(guardEnv);

        const mockOutsideDir = path.join(tempRoot, 'mock-outside-private');
        const mockFakeHome = path.join(tempRoot, 'mock-fake-home');
        fs.mkdirSync(mockOutsideDir, { recursive: true });
        fs.mkdirSync(path.join(mockFakeHome, '.pi', 'agent'), { recursive: true });

        const mockOutsideDoc = path.join(mockOutsideDir, 'simulated-outside-doc.txt');
        const mockOutsideImg = path.join(mockOutsideDir, 'simulated-outside-img.png');
        const tinyPngBuf = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
        fs.writeFileSync(mockOutsideDoc, '这段外部模拟文字绝不能被隔离环境读取！SECRET_OUTSIDE_MARKER', 'utf8');
        fs.writeFileSync(mockOutsideImg, tinyPngBuf);
        fs.writeFileSync(
          path.join(mockFakeHome, '.pi', 'agent', 'auth.json'),
          JSON.stringify({ 'openai-codex': { type: 'oauth', accessToken: 'MOCK_HOST_PI_TOKEN' } }),
          'utf8'
        );

        // 保留一份有效主文件来模拟「存在未写完的临时文件」。主文件丢失另由数据保护测试验证。
        fs.writeFileSync(path.join(guardEnv.dataDir, 'tasks.json'), '[]', 'utf8');
        fs.writeFileSync(path.join(guardEnv.dataDir, 'tasks.json.tmp.99999'), 'partial-crash-data', 'utf8');
        fs.writeFileSync(
          path.join(guardEnv.dataDir, 'auth.json'),
          JSON.stringify({ 'openai-codex': { type: 'oauth', accessToken: 'RESIDUAL_COPY_TOKEN' } }),
          'utf8'
        );
        fs.writeFileSync(
          path.join(guardEnv.dataDir, 'settings.json'),
          JSON.stringify({
            port: 17890,
            openAtLogin: true,
            ai: {
              mode: 'custom-openai',
              provider: 'openai-codex',
              autoSummarize: true,
              asrApiKey: 'sk-residual-asr-key',
              customBaseUrl: 'https://api.example.com/v1',
              customApiKey: 'sk-residual-custom-key',
              customModel: 'gpt-test'
            },
            douyinSync: { enabled: true, intervalMinutes: 15 }
          }),
          'utf8'
        );
        fs.writeFileSync(
          path.join(guardEnv.dataDir, 'douyin-sync.json'),
          JSON.stringify({ openId: 'mock_oid', baselineInitialized: true, knownIds: ['111'], lastStatus: 'syncing' }),
          'utf8'
        );

        const guardStore = new PocketStore(guardEnv.dataDir, {
          envConfig: guardEnv,
          safeStorage: require('./safe-storage-fixture').fakeSafeStorage()
        });

        const tinyPngDataUrl = `data:image/png;base64,${tinyPngBuf.toString('base64')}`;
        const traversalIngest = guardStore.ingestTasks(
          [{ id: '../../escaped-outside-image', kind: 'image', title: '防目录穿越写图测试', imageUrl: tinyPngDataUrl, summarize: false }],
          'api'
        );
        const savedImgLocal = decodeURIComponent(traversalIngest.items[0].imageUrl.replace(/^file:\/\/\//, ''));
        assert(isPathInsideDir(savedImgLocal, guardStore.imagesDir, { allowEqual: false }), '生成的图片必须严格保存在当前隔离 images/ 目录内');
        const escapedInTempRoot = fs.readdirSync(tempRoot).filter((n) => n.includes('escaped-outside-image'));
        assert.strictEqual(escapedInTempRoot.length, 0, '隔离目录之外严禁出现任何越界写入的图片文件');

        expectThrowsCode(
          () => guardStore.writeJsonAtomic(path.join(mockOutsideDir, 'illegal-write.json'), { bad: true }),
          'ENV_FILE_WRITE_BLOCKED',
          '向隔离目录之外调用 writeJsonAtomic 必须被拦截报错'
        );
        assert.strictEqual(fs.existsSync(path.join(mockOutsideDir, 'illegal-write.json')), false);

        const origHome = os.homedir;
        const prevSfEnv = process.env.SILICONFLOW_API_KEY;
        os.homedir = () => mockFakeHome;
        process.env.SILICONFLOW_API_KEY = 'sk-env-mock-should-be-ignored';
        let externalBrowserOpened = 0;

        try {
          const emptyAuthEnv = resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, env: { POCKET_ENV: 'test' } });
          const emptyAuthStore = new PocketStore(emptyAuthEnv.dataDir, { envConfig: emptyAuthEnv });
          new PocketAiEngine({ store: emptyAuthStore, envConfig: emptyAuthEnv });
          assert.strictEqual(Object.keys(emptyAuthStore.loadAuthMap()).length, 0, '隔离模式下严禁将 ~/.pi 中的本机凭据拷入隔离库');
          cleanupOwnedIsolatedTempDirs(emptyAuthEnv);

          const guardAi = new PocketAiEngine({
            store: guardStore,
            envConfig: guardEnv,
            openExternalUrl: () => { externalBrowserOpened++; }
          });
          const guardDy = new DouyinAutoSyncManager({
            store: guardStore,
            envConfig: guardEnv
          });

          assert.strictEqual(guardDy.getSnapshot().lastStatus, 'idle', '上次异常退出的 syncing 状态在重启后应自动复位为 idle');
          guardDy.start();
          assert.strictEqual(guardDy.startupTimer, null, '隔离模式下严禁启动 6 秒自动同步抖音定时器');
          assert.strictEqual(guardDy.intervalTimer, null, '隔离模式下严禁启动周期自动同步抖音定时器');

          const aiSnap = await guardAi.getStatusSnapshot();
          assert.strictEqual(aiSnap.isolatedMode, true);
          assert.strictEqual(aiSnap.connected, false, '隔离模式下必须屏蔽测试副本中残留的授权连接状态');
          assert.strictEqual(aiSnap.hasAsrKey, false, '隔离模式下必须屏蔽残留配置与环境变量中的语音密钥');
          assert.strictEqual(aiSnap.hasCustomKey, false, '隔离模式下必须屏蔽残留自定义 API Key');

          let loginBlocked = false;
          try {
            await guardAi.startOAuthLogin('openai-codex', 'browser');
          } catch (err) {
            loginBlocked = /隔离环境保护/.test(err.message);
          }
          assert.strictEqual(loginBlocked, true, '隔离模式下调用 startOAuthLogin 必须被安全拦截');
          assert.strictEqual(externalBrowserOpened, 0, '隔离模式下严禁唤起系统浏览器');
          assert.strictEqual(guardAi.submitManualOAuthCode('mock-code'), false, '隔离模式下提交授权码应被安全拦截');
          const logoutRes = await guardAi.logoutProvider('openai-codex');
          assert.strictEqual(logoutRes.isolatedMock, true, '隔离模式下退出登录不应调用真实远程注销');

          const dyDetail = await guardDy.getDetailedStatus();
          assert.strictEqual(dyDetail.isolatedMode, true);
          const qrBegin = await guardDy.beginQrLogin(true);
          assert.strictEqual(qrBegin.status, 'error');
          assert(/隔离环境保护/.test(qrBegin.message), '隔离模式下抖音扫码登录应被拦截');
          const qrComplete = await guardDy.completeQrLogin();
          assert.strictEqual(qrComplete.status, 'error');
          const syncManual = await guardDy.syncNow({ reason: 'manual' });
          assert.strictEqual(syncManual.ok, true);
          assert.strictEqual(syncManual.syncedCount, 0);

          const pyDirectRes = await runPythonAudioTranscribe({ shareUrl: 'https://v.douyin.com/mock/', apiKey: 'sk-test', envConfig: guardEnv });
          assert.strictEqual(pyDirectRes.isolatedBlocked, true, '隔离模式下 Python 外部转写子进程必须被硬阻断');
          const mockExtract = await extractRealVideoTranscript('https://v.douyin.com/video/7000000000000000101', {}, () => {}, { envConfig: guardEnv });
          assert.strictEqual(mockExtract.method, 'isolated-mock');

          const outsideRefRes = guardStore.ingestTasks([
            {
              id: 'outside-doc-task',
              kind: 'file',
              title: '引用外部模拟文档测试',
              filePath: mockOutsideDoc,
              summarize: false
            },
            {
              id: 'outside-img-task',
              kind: 'image',
              title: '引用外部与外网图片测试',
              imageUrls: [
                `file:///${mockOutsideImg.replace(/\\/g, '/')}`,
                'https://example.com/remote-image.png'
              ],
              summarize: false
            }
          ], 'api');

          const docSum = await guardAi.summarizeOneTask(outsideRefRes.items[0].id, { deep: false });
          assert(!String(docSum.rawText || '').includes('SECRET_OUTSIDE_MARKER'), '严禁越界读取隔离目录之外的外部文件内容');
          assert.strictEqual(docSum.aiModelUsed, 'isolated-mock/offline-summarizer', '残留 customOpenAI 配置下仍须走本地离线模拟而非真实网络请求');

          const blockedImgBlocks = readTaskImageBlocks(outsideRefRes.items[1], 6, guardEnv);
          assert.strictEqual(blockedImgBlocks.length, 0, '隔离目录之外的本地图片与外网 https 图片均不得被读取');

          const insideImgBlocks = readTaskImageBlocks(traversalIngest.items[0], 6, guardEnv);
          assert.strictEqual(insideImgBlocks.length, 1, '位于当前隔离目录内部的合法图片应能正常读取');

          const auditFile = path.join(guardEnv.dataDir, 'isolation-audit.jsonl');
          assert(fs.existsSync(auditFile), '隔离目录内必须生成真实的 isolation-audit.jsonl 拦截审计记录文件');
          const auditLines = fs.readFileSync(auditFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
          const categoriesSeen = new Set(auditLines.map((a) => a.category));
          for (const expectedCat of ['file-write-blocked', 'file-read-blocked', 'account-blocked', 'network-blocked']) {
            assert(categoriesSeen.has(expectedCat), `隔离审计日志应包含 ${expectedCat} 类别的真实拦截记录`);
          }
        } finally {
          os.homedir = origHome;
          if (prevSfEnv === undefined) delete process.env.SILICONFLOW_API_KEY;
          else process.env.SILICONFLOW_API_KEY = prevSfEnv;
          cleanupOwnedIsolatedTempDirs(guardEnv);
        }
      }
    );

    // =========================================================================
    // 5. 外部测试推送工具（push-test.ps1 & agent-push-demo.py）精准环境与实例归属核验
    // =========================================================================
    await runCase(
      'ISO-05',
      '测试推送工具（push-test.ps1 & agent-push-demo.py）精准环境类型、实例归属、禁连演练与正式兼容验证',
      'real-execution',
      async () => {
        const pushPs1Path = path.join(workspaceRoot, '测试工具', 'push-test.ps1');
        // 正式入口会按 __file__ 查登记和票据，连故意清空环境的反例也只允许找模拟目录。
        const demoPyPath = path.join(simWorkspace, 'agent-push-demo.py');
        fs.copyFileSync(path.join(workspaceRoot, 'agent-push-demo.py'), demoPyPath, fs.constants.COPYFILE_EXCL);

        // 准备 4 个并发运行的服务：
        // 1) drillServer（恢复演练环境，占据第一个可用隔离端口，专门测试未开开发版时绝不能被盲扫误连！）
        // 2) testServerA 与 testServerB（两个不同的自动化测试实例，测试必须绑定各自 instanceId）
        // 3) devServer（模拟日常开发环境实例，拥有合法的 endpoint.json 登记文件）
        const drillEnv = resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, envMode: 'drill', env: { POCKET_ENV: 'drill' } });
        const testEnvA = resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, envMode: 'test', env: { POCKET_ENV: 'test' } });
        const testEnvB = resolveRuntimeEnvConfig({ isPackaged: false, workspaceRoot: simWorkspace, envMode: 'test', env: { POCKET_ENV: 'test' } });
        const simDevDataDir = path.join(simWorkspace, 'runtime', 'dev-push-target');
        const simDevProfileDir = path.join(simWorkspace, 'runtime', 'dev-push-profile');
        const devEnv = resolveRuntimeEnvConfig({
          isPackaged: false,
          workspaceRoot: simWorkspace,
          envMode: 'development',
          dataDir: simDevDataDir,
          userDataDir: simDevProfileDir,
          env: {}
        });

        const drillStore = new PocketStore(drillEnv.dataDir, { envConfig: drillEnv });
        const testStoreA = new PocketStore(testEnvA.dataDir, { envConfig: testEnvA });
        const testStoreB = new PocketStore(testEnvB.dataDir, { envConfig: testEnvB });
        const devStore = new PocketStore(devEnv.dataDir, { envConfig: devEnv });
        for (const s of [drillStore, testStoreA, testStoreB, devStore]) {
          s.tasks = [];
          s.persistTasks();
        }

        const drillSrv = new LocalAgentServer({ store: drillStore, envConfig: drillEnv });
        const testSrvA = new LocalAgentServer({ store: testStoreA, envConfig: testEnvA });
        const testSrvB = new LocalAgentServer({ store: testStoreB, envConfig: testEnvB });
        const devSrv = new LocalAgentServer({ store: devStore, envConfig: devEnv });

        // 另外在隔离端口区间内尝试启动一个伪装成 production 或错误 service 的假桩（若还有空余隔离端口）
        let fakeProdInIsoRangeSrv = null;
        let fakeProdPostReceived = 0;

        try {
          // 故意让 drillSrv 最先启动占住排在最前面的隔离端口（如 17990），检验盲扫漏洞是否彻底消除
          const drillEp = await drillSrv.start();
          const testEpA = await testSrvA.start();
          const testEpB = await testSrvB.start();
          const devEp = await devSrv.start();
          await verifyTestEndpoint(devEp, devStore.dataDir, 'development');
          await verifyTestEndpoint(testEpA, testStoreA.dataDir, 'test');
          await verifyTestEndpoint(testEpB, testStoreB.dataDir, 'test');
          await verifyTestEndpoint(drillEp, drillStore.dataDir, 'drill');

          for (let p = ISOLATED_PORT_RANGE.min; p <= ISOLATED_PORT_RANGE.max; p++) {
            if ([drillEp.port, testEpA.port, testEpB.port, devEp.port].includes(p)) continue;
            try {
              const candidateSrv = http.createServer((req, res) => {
                if (req.method === 'POST') fakeProdPostReceived++;
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: true, service: 'favorite-pocket-desktop', envMode: 'production', isolated: false, port: p }));
              });
              await new Promise((resolve, reject) => {
                candidateSrv.once('error', reject);
                candidateSrv.listen(p, '127.0.0.1', resolve);
              });
              fakeProdInIsoRangeSrv = candidateSrv;
              break;
            } catch {}
          }

          if (!fakeProdInIsoRangeSrv) {
            markUntested('隔离端口区间无剩余端口启动伪装正式桩以核验身份拒绝');
          }
          const fakeProdIsoPortUrl = `http://127.0.0.1:${fakeProdInIsoRangeSrv.address().port}`;
          const fakeProdDataDir = path.join(simWorkspace, 'runtime', 'fake-production');
          fs.mkdirSync(fakeProdDataDir, { recursive: true });
          const fakeProdEndpoint = {
            url: fakeProdIsoPortUrl,
            service: 'favorite-pocket-desktop',
            instanceId: 'fake-production-instance',
            envMode: 'production',
            isolated: false,
            dataDir: fakeProdDataDir
          };
          fs.writeFileSync(path.join(fakeProdDataDir, 'endpoint.json'), JSON.stringify(fakeProdEndpoint));
          fs.writeFileSync(path.join(fakeProdDataDir, 'api-ingest.json'), JSON.stringify({
            ...fakeProdEndpoint, clientId: 'fake-production-client', token: 'a'.repeat(64)
          }));
          const outsideRangeDataDir = path.join(simWorkspace, 'runtime', 'outside-range');
          fs.mkdirSync(outsideRangeDataDir, { recursive: true });
          const outsideRangeEndpoint = {
            url: 'http://127.0.0.1:18999', instanceId: 'outside-range-instance',
            envMode: 'development', isolated: true, dataDir: outsideRangeDataDir
          };
          fs.writeFileSync(path.join(outsideRangeDataDir, 'endpoint.json'), JSON.stringify(outsideRangeEndpoint));
          fs.writeFileSync(path.join(outsideRangeDataDir, 'api-ingest.json'), JSON.stringify({
            ...outsideRangeEndpoint, clientId: 'outside-range-client', token: 'b'.repeat(64)
          }));
          const formalRangeDataDir = path.join(simWorkspace, 'runtime', 'formal-range');
          fs.mkdirSync(formalRangeDataDir, { recursive: true });
          const formalRangeEndpoint = {
            url: 'http://127.0.0.1:17890', instanceId: 'formal-range-instance',
            envMode: 'development', isolated: true, dataDir: formalRangeDataDir
          };
          fs.writeFileSync(path.join(formalRangeDataDir, 'endpoint.json'), JSON.stringify(formalRangeEndpoint));
          fs.writeFileSync(path.join(formalRangeDataDir, 'api-ingest.json'), JSON.stringify({
            ...formalRangeEndpoint, clientId: 'formal-range-client', token: 'c'.repeat(64)
          }));
          const missingDevEpFile = path.join(simWorkspace, 'runtime', 'dev-not-running', 'endpoint.json');

          const checkRejection = (label, err, regex) => {
            assert(err.code === 1 && !err.killed && !err.signal,
              `${label} 子进程异常 code=${err.code} killed=${err.killed} signal=${err.signal}`);
            const combinedOut = `${err.stdout || ''}\n${err.stderr || ''}`;
            assert(regex.test(combinedOut), `${label} 错误提示不匹配（期望匹配 ${regex}，实际输出: ${combinedOut}）`);
          };
          // 即使超时前打印了预期提示，也不算正常拒绝。下面继续执行两个真实工具。
          assert.throws(() => checkRejection('超时反例', { code: 1, killed: true, stdout: '拒绝' }, /拒绝/), /子进程异常/);
          const expectPushRejected = (label, bin, args, regex) =>
            assert.rejects(execFileAsync(bin, args), err => {
              checkRejection(label, err, regex);
              return true;
            }, `${label} 必须拒绝发送并以非 0 退出`);

          // 5.1 拦截正式保护端口（17890）与区间外端口（例如 18999）与外部非本机地址
          await expectPushRejected(
            'PS1 拦截正式端口 17890',
            'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', pushPs1Path, '-TargetBaseUrl', 'http://127.0.0.1:17890', '-ExpectedInstanceId', 'any', '-DevEndpointPath', path.join(formalRangeDataDir, 'endpoint.json'), '-NoPause'],
            /正式版保护区间/
          );
          await expectPushRejected(
            'Python 拦截区间外端口 18999',
            'python',
            ['-B', demoPyPath, '--url', 'http://127.0.0.1:18999', '--expected-instance-id', 'any', '--dev-endpoint-file', path.join(outsideRangeDataDir, 'endpoint.json')],
            /不在隔离环境允许区间/
          );
          await expectPushRejected(
            'PS1 拦截非本机外部地址',
            'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', pushPs1Path, '-TargetBaseUrl', 'http://example.com:17990', '-ExpectedInstanceId', 'any', '-DevEndpointPath', devStore.endpointFile, '-NoPause'],
            /本机回环地址/
          );

          // 5.2 拦截非隔离正式实例身份
          await expectPushRejected(
            'PS1 拦截伪装在隔离端口上的非隔离正式实例',
            'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', pushPs1Path, '-TargetBaseUrl', fakeProdIsoPortUrl, '-ExpectedInstanceId', 'any', '-DevEndpointPath', path.join(fakeProdDataDir, 'endpoint.json'), '-NoPause'],
            /非隔离正式环境/
          );
          await expectPushRejected(
            'Python 拦截伪装在隔离端口上的非隔离正式实例',
            'python',
            ['-B', demoPyPath, '--url', fakeProdIsoPortUrl, '--expected-instance-id', 'any', '--dev-endpoint-file', path.join(fakeProdDataDir, 'endpoint.json')],
            /非隔离正式实例/
          );
          assert.strictEqual(fakeProdPostReceived, 0, '非隔离正式实例收到的 POST 必须为 0');

          // 5.3 开发版未启动时（即使 17990 上正运行着 drillSrv 和 testSrvA），日常手动默认模式严禁盲扫误推！
          await expectPushRejected(
            'PS1 在开发版未启动时禁止盲扫连接后台 drill/test 实例',
            'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', pushPs1Path, '-DevEndpointPath', missingDevEpFile, '-NoPause'],
            /未找到接口登记文件.*不猜测端口/
          );
          await expectPushRejected(
            'Python 在开发版未启动时禁止盲扫连接后台 drill/test 实例',
            'python',
            ['-B', demoPyPath, '--dev-endpoint-file', missingDevEpFile],
            /未找到运行中的日常开发环境登记信息.*禁止自动扫描端口/
          );

          // 5.4 严禁向恢复演练环境（drill）推送（无论默认模式还是显式传 drill）
          await expectPushRejected(
            'PS1 严禁向 drill 恢复演练实例推送',
            'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', pushPs1Path, '-TargetBaseUrl', drillEp.url, '-ExpectedEnvMode', 'drill', '-ExpectedInstanceId', drillEp.instanceId, '-NoPause'],
            /恢复演练环境/
          );
          await expectPushRejected(
            'Python 严禁向 drill 恢复演练实例推送',
            'python',
            ['-B', demoPyPath, '--url', drillEp.url, '--expected-env', 'drill', '--expected-instance-id', drillEp.instanceId],
            /恢复演练环境/
          );
          assert.strictEqual(drillStore.tasks.length, 0, '恢复演练环境 drillStore 必须保持 0 条被推入');

          // 5.5 日常开发模式严禁误推至 test 实例；自动化测试模式严禁跨实例误推（拿着 A 的 instanceId 推给 B）
          await expectPushRejected(
            'PS1 日常开发模式拒绝连接 test 实例',
            'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', pushPs1Path, '-TargetBaseUrl', testEpA.url, '-DevEndpointPath', testStoreA.endpointFile, '-NoPause'],
            /环境类型不匹配/
          );
          await expectPushRejected(
            'Python 测试模式未传 instanceId 时必须拒绝',
            'python',
            ['-B', demoPyPath, '--url', testEpA.url, '--expected-env', 'test'],
            /必须同时显式绑定/
          );
          await expectPushRejected(
            'PS1 测试模式拦截错误的跨实例 instanceId (防误推至另一测试实例 B)',
            'powershell.exe',
            [
              '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', pushPs1Path,
              '-TargetBaseUrl', testEpB.url,
              '-ExpectedEnvMode', 'test',
              '-ExpectedInstanceId', testEpA.instanceId,
              '-DevEndpointPath', testStoreB.endpointFile,
              '-NoPause'
            ],
            /归属 ID 不匹配/
          );
          await expectPushRejected(
            'Python 测试模式拦截错误的跨实例 instanceId (防误推至另一测试实例 B)',
            'python',
            [
              '-B', demoPyPath,
              '--url', testEpB.url,
              '--expected-env', 'test',
              '--expected-instance-id', testEpA.instanceId,
              '--dev-endpoint-file', testStoreB.endpointFile
            ],
            /归属 ID 不匹配/
          );
          assert.strictEqual(testStoreB.tasks.length, 0, '另一测试实例 testStoreB 必须保持 0 条被误推');

          // 5.6 正向验证 A：日常手动推送默认精准命中已登记且归属匹配的开发环境实例（devSrv）
          await execFileAsync('powershell.exe', [
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', pushPs1Path,
            '-DevEndpointPath', devStore.endpointFile,
            '-NoPause'
          ]);
          assert.strictEqual(devStore.tasks.length, 5, 'push-test.ps1 日常默认模式应将 5 条测试样本精准推入指定开发实例');

          await execFileAsync('python', [
            '-B', demoPyPath,
            '--dev-endpoint-file', devStore.endpointFile
          ]);
          assert.strictEqual(devStore.tasks.length, 7, 'agent-push-demo.py 日常默认模式应将 2 条演示样本精准推入指定开发实例');

          // 5.7 正向验证 B：自动化测试绑定模式精准命中本轮绑定的 testSrvA，不碰 testSrvB / drillSrv / devSrv
          await execFileAsync('powershell.exe', [
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', pushPs1Path,
            '-TargetBaseUrl', testEpA.url,
            '-ExpectedEnvMode', 'test',
            '-ExpectedInstanceId', testEpA.instanceId,
            '-ExpectedDataDir', testStoreA.dataDir,
            '-DevEndpointPath', testStoreA.endpointFile,
            '-NoPause'
          ]);
          assert.strictEqual(testStoreA.tasks.length, 5, 'push-test.ps1 绑定本轮 test 实例后应成功推入 5 条');

          await execFileAsync('python', [
            '-B', demoPyPath,
            '--url', testEpA.url,
            '--expected-env', 'test',
            '--expected-instance-id', testEpA.instanceId,
            '--expected-data-dir', testStoreA.dataDir,
            '--dev-endpoint-file', testStoreA.endpointFile
          ]);
          assert.strictEqual(testStoreA.tasks.length, 7, 'agent-push-demo.py 绑定本轮 test 实例后应成功推入 2 条');
          assert.strictEqual(testStoreB.tasks.length, 0, '并发运行的测试实例 B 仍须保持 0 条');
          assert.strictEqual(drillStore.tasks.length, 0, '并发运行的演练实例仍须保持 0 条');

          // 5.8 只在被测模块中模拟外部调用者。无正式登记与票据时必须明确拒绝，禁止固定端口回退。
          const pyCompatRes = await execFileAsync('python', ['-B', '-c', [
            'import importlib.util, os, sys',
            'assert os.environ["POCKET_ISOLATED_MODE"] == "1" and os.environ["POCKET_ENV"] == "test"',
            'def reject_network(event, args):',
            '    if event.startswith("socket."): raise RuntimeError("unexpected network")',
            'sys.addaudithook(reject_network)',
            'spec = importlib.util.spec_from_file_location("demo", sys.argv[1])',
            'm = importlib.util.module_from_spec(spec)',
            'spec.loader.exec_module(m)',
            'm.os.environ = {}',
            'try:',
            '    m.get_pocket_base_url(require_isolated=False, explicit_url="http://127.0.0.1:17890")',
            'except RuntimeError as exc:',
            '    print(str(exc))',
            'else:',
            '    raise AssertionError("missing endpoint unexpectedly accepted")'
          ].join('\n'), demoPyPath]);
          assert.match(pyCompatRes.stdout, /未找到正式版 endpoint\.json.*不猜测端口/, '无正式登记与票据时不得回退固定端口');
        } finally {
          await drillSrv.stop();
          await testSrvA.stop();
          await testSrvB.stop();
          await devSrv.stop();
          await closeServer(fakeProdInIsoRangeSrv);
          cleanupOwnedIsolatedTempDirs(drillEnv);
          cleanupOwnedIsolatedTempDirs(testEnvA);
          cleanupOwnedIsolatedTempDirs(testEnvB);
        }
      }
    );

    const totalMs = Date.now() - tStart;
    const passCount = results.filter((r) => r.status === 'PASS').length;
    const failCount = results.filter((r) => r.status === 'FAIL').length;
    const untestedCount = results.filter((r) => r.status === 'UNTESTED').length;

    console.log(
      `\n[ISOLATION-SUMMARY] 总计 ${results.length} 项 | PASS=${passCount} | FAIL=${failCount} | UNTESTED=${untestedCount} | 耗时 ${totalMs}ms`
    );

    if (failCount > 0 || untestedCount > 0) {
      console.error('[ISOLATION-GATE-BLOCKED] 存在失败或未执行的关键隔离测试，拒绝输出全量通过！');
      process.exit(1);
    }
    console.log('[ISOLATION-GATE-PASS] 全部关键隔离与异常回归测试均已完整执行并通过。');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error('[ISOLATION-TEST-FATAL]', err);
  process.exit(1);
});
