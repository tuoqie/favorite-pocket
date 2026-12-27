'use strict';
const fs = require('node:fs');
const path = require('node:path');

const fullSuite = ['check', 'verify-all.js', 'verify-env-isolation.js', 'safety', 'pack',
  'retry', 'favorites', 'images', 'rollback', 'guards', 'access'];

// 只读检查，不加载测试文件。新增测试先登记到 run-isolated.js，再通过统一入口执行。
function checkTestEntries(app, groups) {
  const reject = detail => { throw new Error('TEST_ENTRY_UNSAFE ' + detail); };
  const prefix = 'node scripts/run-isolated.js ';
  const pkg = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
  const jobs = pkg.scripts || {};
  const config = path.join(app, '.npmrc');
  const settings = fs.existsSync(config) ? fs.readFileSync(config, 'utf8').split(/\r?\n/) : [];
  const hooks = settings.filter(line => /^\s*ignore[-_]scripts\s*=/i.test(line));
  if (hooks.length !== 1 || hooks[0].trim() !== 'ignore-scripts=true') {
    reject('项目配置必须禁止 npm 自动运行前后置脚本');
  }
  if (jobs.check !== prefix + 'check' || jobs.test !== prefix + fullSuite.join(' ')) {
    reject('check 或 test 未完整接入隔离入口');
  }
  for (const [key, command] of Object.entries(jobs)) {
    if (['dev', 'start'].includes(key) && command === 'electron .') continue;
    if (key === 'pack' && command === 'node scripts/pack-portable.js') continue;
    if (/^(pre|post)/.test(key)) reject(key + ' 禁止自动执行前后置脚本');
    if (!command.startsWith(prefix) ||
        !command.slice(prefix.length).split(' ').every(name => Object.hasOwn(groups, name))) {
      reject(key + ' 必须使用统一入口和已登记的组名');
    }
  }
  const registered = new Set([
    'favorite-sample.js', 'independent-runtime-probe.js', 'transcription-fixture.js', 'safe-storage-fixture.js',
    'ui-divider-cases.js', 'ui-list-cases.js', 'ui-preferences-cases.js'
  ]);
  for (const spec of Object.values(groups)) {
    if (spec.files) spec.files.forEach(file => registered.add('verify-' + file + '.js'));
    if (spec.file?.startsWith('test/')) registered.add(spec.file.slice(5));
  }
  const dir = path.join(app, 'test');
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !registered.delete(entry.name)) reject('未登记的测试或演示 ' + entry.name);
    const source = fs.readFileSync(path.join(dir, entry.name), 'utf8');
    if (entry.name.endsWith('.py')) {
      const header = source.replace(/\r\n/g, '\n').replace(/^"""[^"\n]*"""\n/, '');
      if (!header.startsWith('import runpy\nfrom pathlib import Path\n' +
          'runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts" / "test-sandbox.py"))\n')) {
        reject(entry.name + ' 必须先启动 Python 隔离检查');
      }
      continue;
    }
    if (!/^(?:'use strict';\s*)?require\('\.\.\/scripts\/test-sandbox'\)\.assertTestSandbox\(\);/.test(source)) {
      reject(entry.name + ' 必须先校验本轮测试环境，再加载其他模块');
    }
    if (/\.\.\.\s*process\.env\b|(?:delete\s+process\.env\.POCKET_|process\.env\.POCKET_\w+\s*=(?!=))|\benvConfig\s*[:=]\s*\{[^{}]*\bisolated\s*:\s*false\b/.test(source)) {
      reject(entry.name + ' 不得继承整份主机环境、覆盖隔离变量或给服务关闭隔离');
    }
  }
  if (registered.size) reject('缺少已登记测试 ' + [...registered].join(', '));
  // 只枚举约定的脚本位置。项目和 app 顶层不向下进入数据、产物或其他工作目录。
  const root = path.dirname(app);
  const known = new Set([
    'agent-push-demo.py', '启动收藏口袋.bat', '测试工具/测试样本-Codex输出.txt', '测试工具/push-test.ps1', '测试工具/方式二-一键推送测试.bat',
    ...['check-static.js', 'check-sync-rollback.js', 'check-test-entries.js', 'check-local-hook.js', 'check-project-rules.js',
      'ensure-electron-bin.js', 'install-python-runtime.py', 'setup-windows.py', 'build-embedded-python.py',
      'pack-portable.js', 'pre-commit', 'restart-pocket.js', 'run-isolated.js', 'safe-test.cmd',
      'test-sandbox.js', 'test-sandbox.py'].map(file => 'app/scripts/' + file)
  ]);
  function scan(folder, recursive) {
    if (!fs.existsSync(folder)) return;
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      const rel = path.relative(root, file).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (recursive && entry.name !== '__pycache__') scan(file, true);
      } else if ((recursive || /\.(?:[cm]?[jt]sx?|pyw?|ps1|bat|cmd|sh|vbs)$/i.test(entry.name)) &&
          (!entry.isFile() || !known.has(rel))) {
        reject('新测试或演示请放入 app/test 并登记 ' + rel);
      }
    }
  }
  scan(root, false);
  scan(app, false);
  scan(path.join(app, 'scripts'), true);
  scan(path.join(root, '测试工具'), true);
}

module.exports = { checkTestEntries, fullSuite };
