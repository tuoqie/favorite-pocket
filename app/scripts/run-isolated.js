'use strict';
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createTestSandbox } = require('./test-sandbox');

// 固定入口与既有通过数下限。普通脚本另核对实际走到最后一步的输出。
const groups = {
  check: { file: 'scripts/check-static.js', proof: /\[PASS\] L0/ },
  'verify-all.js': { file: 'test/verify-all.js', proof: /\[PASS\] 5\/5/ },
  'verify-env-isolation.js': { file: 'test/verify-env-isolation.js', proof: /PASS=10 \| FAIL=0 \| UNTESTED=0/ },
  safety: { files: ['data-safety', 'readonly-server', 'readonly-services'], min: 28 },
  pack: { files: ['portable'], min: 14 },
  retry: { files: ['transcription-retry', 'video-errors', 'retry-demo', 'long-video-transcribe', 'python-runtime'], min: 45 },
  access: { files: ['api-access', 'ingest-content', 'ingest-delivery', 'ingest-inbox', 'ingest-integration', 'ingest-parsing', 'ingest-summary', 'ingest-transactions', 'restricted-ingest', 'api-http-guard'], min: 99 },
  favorites: { files: ['favorites', 'favorite-account', 'favorite-history', 'favorite-cursor'], min: 48 },
  images: { file: 'test/verify-manual-images.py', proof: /Ran 1 test[\s\S]*\bOK\b/ },
  rollback: { files: ['rollback-flow'], min: 1 },
  guards: { files: ['runtime-guard', 'test-entry'], min: 22 },
  window: { file: 'test/verify-safety-window.js', proof: /(?:^PASS \{.+\}\r?\n){6}/m },
  ui: { file: 'test/verify-c-ui.js', proof: /^both run PASS\r?\nboth restart PASS\r?$/m },
  staged: { file: 'test/verify-staged-exe.js', proof: /"totalAfterRestart": 3/ },
  demo: { file: 'test/retry-demo.js', proof: /"callsByStage":\[1,2,2\]/ }
};

function run(group, extra) {
  const spec = groups[group];
  const python = spec.file?.endsWith('.py');
  const args = spec.files
    ? ['--test', '--test-reporter=spec', ...spec.files.map(name => 'test/verify-' + name + '.js')]
    : [...(python ? ['-I', '-S', '-B', '-X', 'utf8'] : []), spec.file, ...extra];
  const sandbox = createTestSandbox();
  try {
    const result = spawnSync(python ? 'python' : process.execPath, args, {
      cwd: path.resolve(__dirname, '..'), windowsHide: true, env: sandbox.env,
      encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
    });
    if (result.error) throw result.error;
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    if (result.status !== 0) return result.status || 1;
    const log = result.stdout + result.stderr;
    if (spec.files) {
      const count = Number(log.match(/^\S+\s+pass (\d+)\s*$/m)?.[1]);
      if (!(count >= spec.min) || /^\S+\s+(?:fail|cancelled|skipped|todo) [1-9]/m.test(log)) {
        throw new Error(group + ' 通过数不足或有跳过项目');
      }
    } else if (!spec.proof.test(log)) {
      throw new Error(group + ' 缺少业务完成证据');
    }
    return 0;
  } finally {
    sandbox.cleanup();
  }
}

function main(args) {
  if (args.length === 1 && args[0] === '--all') args = require('./check-test-entries').fullSuite;
  const staged = args[0] === 'staged';
  const names = staged ? ['staged'] : args;
  if (!args.length || (staged && args.length !== 2) ||
      !names.every(name => Object.hasOwn(groups, name) && (name !== 'staged' || staged))) {
    throw new Error('只允许登记的测试组，候选验收需指定本次候选程序完整路径。');
  }
  // 先在调用者的 Git 环境核对钩子。沙箱会重设 HOME 且不继承 Git 配置。
  if (names.includes('check')) {
    try {
      require('./check-local-hook').checkLocalHook(path.resolve(__dirname, '..'));
    } catch (err) {
      console.error('[提交检查] ' + err.message);
      return 1;
    }
  }
  if (names[0] !== 'check') require('./check-test-entries').checkTestEntries(path.resolve(__dirname, '..'), groups);
  for (const name of names) {
    const code = run(name, staged ? args.slice(1) : []);
    if (code) return code;
  }
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { groups };
