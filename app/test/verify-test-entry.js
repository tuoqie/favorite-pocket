'use strict';
require('../scripts/test-sandbox').assertTestSandbox();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createTestSandbox, childEnvironment, assertTestSandbox } = require('../scripts/test-sandbox');
const { checkLocalHook } = require('../scripts/check-local-hook');

const app = path.resolve(__dirname, '..');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-data-entry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(args, env, cwd = app) {
  const result = spawnSync(process.execPath, args, {
    env, cwd, encoding: 'utf8', timeout: 30000, windowsHide: true
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return result;
}

function initHookFixture(t) {
  const root = fixture(t);
  const copy = path.join(root, 'app');
  const scripts = path.join(copy, 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  const template = path.join(scripts, 'pre-commit');
  fs.writeFileSync(template, '#!/bin/sh\necho safe\n');
  const git = spawnSync('git', ['init', '--quiet'], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10000
  });
  assert.equal(git.status, 0, git.stderr);
  return { root, copy, template, hook: path.join(root, '.git', 'hooks', 'pre-commit') };
}

test('本机提交钩子缺失、漂移和自定义路径必须被拦住，独立源码快照允许跳过', t => {
  const sourceOnly = fixture(t);
  const copy = path.join(sourceOnly, 'app');
  fs.mkdirSync(path.join(copy, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(copy, 'scripts', 'pre-commit'), '#!/bin/sh\n');
  assert.equal(checkLocalHook(copy).skipped, true);

  const local = initHookFixture(t);
  assert.throws(() => checkLocalHook(local.copy), /LOCAL_HOOK_UNSAFE.*缺少/);
  fs.writeFileSync(local.hook, '#!/bin/sh\necho stale\n');
  assert.throws(() => checkLocalHook(local.copy), /LOCAL_HOOK_UNSAFE.*不一致/);
  fs.writeFileSync(local.hook, '#!/bin/sh\r\necho safe\r\n');
  assert.equal(checkLocalHook(local.copy).ok, true, '换行格式不应造成假漂移');
  const configured = spawnSync('git', ['config', '--local', 'core.hooksPath', '.custom-hooks'], {
    cwd: local.root, encoding: 'utf8', windowsHide: true, timeout: 10000
  });
  assert.equal(configured.status, 0, configured.stderr);
  assert.throws(() => checkLocalHook(local.copy), /LOCAL_HOOK_UNSAFE.*core\.hooksPath/);
});

test('提交钩子必须同时匹配暂存模板，不能用未暂存修改绕过', t => {
  const local = initHookFixture(t);
  fs.copyFileSync(local.template, local.hook);
  const staged = spawnSync('git', ['add', '--', 'app/scripts/pre-commit'], {
    cwd: local.root, encoding: 'utf8', windowsHide: true, timeout: 10000
  });
  assert.equal(staged.status, 0, staged.stderr);
  assert.equal(checkLocalHook(local.copy, { checkStaged: true }).ok, true);

  fs.writeFileSync(local.template, '#!/bin/sh\necho changed\n');
  fs.copyFileSync(local.template, local.hook);
  assert.equal(checkLocalHook(local.copy).ok, true);
  assert.throws(() => checkLocalHook(local.copy, { checkStaged: true }),
    /LOCAL_HOOK_UNSAFE.*暂存/);
});

test('直接运行拒绝旧目录，安全入口不继承污染且实际完成五项核心业务', t => {
  const data = fixture(t);
  const file = path.join(data, 'tasks.json');
  const before = '[{"id":"unrelated","title":"上一次测试留下的笔记"}]';
  fs.writeFileSync(file, before);
  const env = childEnvironment(data);
  delete env.POCKET_TEST_SANDBOX;
  delete env.POCKET_TEST_RUN_ID;
  Object.assign(env, {
    POCKET_TEST_DATA_DIR: data, POCKET_PORT: '17890', DOUYIN_OPEN_CLI_BIN: 'fake',
    SILICONFLOW_API_KEY: 'offline-canary', HTTPS_PROXY: 'http://invalid.invalid'
  });
  const raw = run(['test/verify-all.js'], env);
  assert.notEqual(raw.status, 0);
  assert.match(raw.stderr, /TEST_SANDBOX_REQUIRED/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const safe = run(['scripts/run-isolated.js', 'verify-all.js'], env);
  assert.equal(safe.status, 0, safe.stderr);
  assert.equal((safe.stdout.match(/\[PASS\] [1-5]\/5/g) || []).length, 5);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('各组隔离目录独立，伪造归属和临时目录越界均停止', () => {
  const first = createTestSandbox();
  const second = createTestSandbox();
  try {
    assert.notEqual(first.env.HOME, second.env.HOME);
    const check = ['-e', 'require(process.argv[1]).assertTestSandbox()', require.resolve('../scripts/test-sandbox')];
    assert.equal(run(check, first.env).status, 0);
    for (const bad of [
      { POCKET_TEST_RUN_ID: second.env.POCKET_TEST_RUN_ID },
      { USERPROFILE: second.env.HOME },
      { TMP: second.env.TEMP },
      { POCKET_ISOLATED_MODE: '0' },
      { POCKET_ENV: 'production' }
    ]) {
      const res = run(check, { ...first.env, ...bad });
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /TEST_SANDBOX_REQUIRED/);
    }
  } finally {
    first.cleanup();
    second.cleanup();
  }
  assertTestSandbox();
});

function copiedApp(t) {
  const root = fixture(t);
  const copy = path.join(root, 'app');
  fs.mkdirSync(copy);
  for (const name of ['scripts', 'test', 'src']) {
    const source = path.join(app, name);
    for (const rel of fs.readdirSync(source, { recursive: true })) {
      const file = path.join(source, rel);
      if (!fs.lstatSync(file).isFile()) continue;
      const target = path.join(copy, name, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(file, target);
    }
  }
  fs.mkdirSync(path.join(copy, 'python'));
  for (const name of ['package.json', 'package-lock.json', 'python/requirements.lock', '.npmrc']) {
    fs.copyFileSync(path.join(app, name), path.join(copy, name));
  }
  const install = 'node_modules/electron/install.js';
  fs.mkdirSync(path.dirname(path.join(copy, install)), { recursive: true });
  fs.copyFileSync(path.join(app, install), path.join(copy, install));
  const env = childEnvironment(root);
  return { root, copy, env };
}

test('npm run check 在隔离测试环境建立前识别调用方的 Git 钩子改道', t => {
  const { root, copy, env } = copiedApp(t);
  const init = spawnSync('git', ['init', '--quiet'], { cwd: root, env, encoding: 'utf8', windowsHide: true });
  assert.equal(init.status, 0, init.stderr);
  fs.copyFileSync(path.join(copy, 'scripts/pre-commit'), path.join(root, '.git/hooks/pre-commit'));
  const cli = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  const result = run([cli, 'run', 'check'], {
    ...env, NPM_CONFIG_OFFLINE: 'true', NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: 'other-hooks'
  }, copy);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /LOCAL_HOOK_UNSAFE.*core\.hooksPath/);
});

test('日常检查拦截策略硬编码、旧依赖和重复实现，修复后再犯仍会被拦', t => {
  const { copy, env } = copiedApp(t);
  const check = () => run(['scripts/check-static.js'], env, copy);
  const js = path.join(copy, 'src/main/store.js');
  const py = path.join(copy, 'src/main/transcribe-audio.py');
  const pkg = path.join(copy, 'package.json');
  const sample = path.join(copy, 'test/verify-favorites.js');
  const retry = path.join(copy, 'src/main/transcription-retry.js');
  const originals = [js, py, pkg, sample, retry].map(file => [file, fs.readFileSync(file)]);
  const info = JSON.parse(fs.readFileSync(pkg, 'utf8'));
  info.devDependencies = { '@electron/packager': '17.0.0' };
  fs.writeFileSync(pkg, JSON.stringify(info));
  fs.appendFileSync(js, '\nconst maxDirectChars = 60_000;\n' +
    'function legacy(url) { return url.match(/(?:\\/(?:video|note)\\/|[?&]modal_id=)(\\d{10,24})/); }\n');
  fs.appendFileSync(py, '\nsegment_seconds = int(cfg_policy.get("segmentSeconds") or 52)\n');
  fs.appendFileSync(py, 'progress_step = 5 * 1024 * 1024\n' +
    'due_by_time = (now_ts - last_report_ts >= 25.0)\nest_minutes = vid_size_mb / 3.0\n');
  fs.appendFileSync(retry, '\nfunction oldBudget() {\n' +
    '  const sizeMin = Math.max(0, Number(streamBytes) || 0) / (1024 * 1024) / 3;\n' +
    '  const min = 5 * 60 * 1000 + remaining * policy.perSegmentBudgetMs;\n' +
    '  return (ffmpegTimeoutSec + 180) * 1000;\n}\n');
  fs.appendFileSync(sample, '\nclass FakeClock {}\n');
  const bad = check();
  assert.notEqual(bad.status, 0);
  for (const rule of ['POLICY_LITERAL', 'RETIRED_DEPENDENCY', 'DUPLICATE_WORK_ID', 'DUPLICATE_FIXTURE']) {
    assert.match(bad.stderr, new RegExp(rule));
  }
  assert.equal((bad.stderr.match(/POLICY_LITERAL.*transcribe-audio\.py:\d+/g) || []).length, 4, bad.stderr);
  assert.equal((bad.stderr.match(/POLICY_LITERAL.*transcription-retry\.js:\d+/g) || []).length, 3, bad.stderr);
  for (const [file, data] of originals) fs.writeFileSync(file, data);
  fs.appendFileSync(js, '\n// const maxDirectChars = 60000;\nfunction minutes(ms) { return ms / 60000; }\n');
  const good = check();
  assert.equal(good.status, 0, good.stderr);
  fs.appendFileSync(js, '\nconst old = TRANSCRIPTION_POLICY.stallTimeoutMs ??\n  180000;\n');
  const again = check();
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /POLICY_LITERAL.*store\.js:\d+/);
});

test('静态入口能拦住未登记脚本、过晚启动保护和绕过入口的命令', t => {
  const { copy, env } = copiedApp(t);
  const check = () => run(['scripts/check-static.js'], env, copy);
  const good = check();
  assert.equal(good.status, 0, good.stderr);
  const extra = path.join(copy, 'test', 'new-demo.js');
  const core = path.join(copy, 'test', 'verify-all.js');
  const original = fs.readFileSync(core, 'utf8');
  const pkg = path.join(copy, 'package.json');
  const json = JSON.parse(fs.readFileSync(pkg, 'utf8'));
  function blocked() {
    const result = check();
    assert.notEqual(result.status, 0, '不安全的样本不能通过检查');
    assert.match(result.stderr, /TEST_ENTRY_UNSAFE/);
  }
  fs.writeFileSync(extra, 'throw Error("静态检查不得执行此文件");');
  blocked();
  fs.unlinkSync(extra);
  fs.writeFileSync(core, 'void 0;\n' + original);
  blocked();
  fs.writeFileSync(core, original + ['const envConfig = ', '{ isolated: false };'].join(''));
  blocked();
  fs.writeFileSync(core, original + ['process.env.', 'POCKET_ISOLATED_MODE = "0";'].join(''));
  blocked();
  fs.writeFileSync(core, original);
  const config = path.join(copy, '.npmrc');
  const safeSettings = fs.readFileSync(config);
  fs.writeFileSync(config, 'ignore-scripts=false\n');
  blocked();
  fs.writeFileSync(config, safeSettings);
  json.scripts['demo:bad'] = 'node test/verify-all.js';
  fs.writeFileSync(pkg, JSON.stringify(json));
  blocked();
});

test('项目根目录和脚本子目录的新演示都要登记，不能只扫顶层', t => {
  const { root, copy } = copiedApp(t);
  const check = () => require('../scripts/check-test-entries').checkTestEntries(copy, require('../scripts/run-isolated').groups);
  check();
  const missed = [];
  for (const rel of ['new-demo.py', 'app/scripts/ui/verify-layout.js', '测试工具/ui/新测试.ps1']) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '0');
    try { check(); missed.push(rel); } catch (err) {
      assert.match(err.message, /TEST_ENTRY_UNSAFE/);
      assert.ok(err.message.includes(path.basename(file)));
    }
    fs.unlinkSync(file);
  }
  assert.deepEqual(missed, []);
  check();
});

test('Python 保护必须在业务加载之前执行，直接运行无归属的副本也被拒绝', t => {
  const { copy } = copiedApp(t);
  const env = childEnvironment(os.homedir());
  const file = path.join(copy, 'test', 'verify-manual-images.py');
  const child = { ...env };
  delete child.POCKET_TEST_RUN_ID;
  const raw = spawnSync('python', ['-I', '-S', '-B', '-X', 'utf8', file], {
    env: child, cwd: copy, encoding: 'utf8', windowsHide: true, timeout: 10000
  });
  assert.equal(raw.status, 1, raw.stderr);
  assert.match(raw.stderr, /TEST_SANDBOX_REQUIRED/);
  const audit = spawnSync('python', ['-I', '-S', '-B', '-X', 'utf8', '-c',
    'import runpy, sys; runpy.run_path("scripts/test-sandbox.py"); sys.audit("socket.connect")'], {
    env, cwd: copy, encoding: 'utf8', windowsHide: true, timeout: 10000
  });
  assert.equal(audit.status, 1);
  assert.match(audit.stderr, /TEST_NETWORK_BLOCKED/);
  fs.writeFileSync(file, 'import json\n' + fs.readFileSync(file, 'utf8'));
  const check = run(['scripts/check-static.js'], env, copy);
  assert.notEqual(check.status, 0);
  assert.match(check.stderr, /TEST_ENTRY_UNSAFE.*verify-manual-images\.py/);
});

test('npm 前置脚本被拒绝，不能在拦截之前写入哨兵文件', t => {
  const { copy, env } = copiedApp(t);
  const manifest = path.join(copy, 'package.json');
  const json = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const sentinel = path.join(copy, 'hook-ran.txt');
  fs.writeFileSync(path.join(copy, 'hook.js'), "require('fs').writeFileSync('hook-ran.txt','ran')");
  json.scripts.pretest = json.scripts.precheck = 'node hook.js';
  fs.writeFileSync(manifest, JSON.stringify(json));
  const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  env.NPM_CONFIG_OFFLINE = 'true';
  env.NPM_CONFIG_UPDATE_NOTIFIER = 'false';
  for (const args of [['test'], ['run', 'check']]) {
    const result = run([cli, ...args], env, copy);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /TEST_ENTRY_UNSAFE.*pre(?:test|check)/);
    assert.equal(fs.existsSync(sentinel), false, args.join(' ') + ' 的前置脚本不应先执行');
  }
});

test('外层 npm 误开生命周期时，提交检查和打包仍禁止先执行 pretest', t => {
  const { copy, env } = copiedApp(t);
  const pkg = path.join(copy, 'package.json');
  const config = JSON.parse(fs.readFileSync(pkg, 'utf8'));
  const sentinel = path.join(copy, 'hook-ran.txt');
  fs.writeFileSync(path.join(copy, 'hook.js'), "require('fs').writeFileSync('hook-ran.txt','ran')");
  config.scripts.pretest = 'node hook.js';
  fs.writeFileSync(pkg, JSON.stringify(config));
  env.NPM_CONFIG_OFFLINE = 'true';
  env.NPM_CONFIG_UPDATE_NOTIFIER = 'false';
  env.NPM_CONFIG_IGNORE_SCRIPTS = 'false';
  const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const template = fs.readFileSync(path.join(copy, 'scripts', 'pre-commit'), 'utf8');
  const gate = template.match(/&& npm ((?:--ignore-scripts )?test)\);/);
  assert.ok(gate, '无法核对提交检查的实际测试命令');
  for (const args of [[cli, ...gate[1].split(' ')], ['scripts/pack-portable.js']]) {
    const result = run(args, env, copy);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /TEST_ENTRY_UNSAFE.*pretest/);
    assert.equal(fs.existsSync(sentinel), false, '测试入口执行前不得产生副作用');
    assert.equal(fs.existsSync(path.join(copy, '..', 'release')), false);
  }
});

test('Windows 安全入口在 Node 启动之前清理预加载，仍明确请求全量测试', t => {
  const root = fixture(t);
  const env = childEnvironment(root);
  const preload = path.join(root, 'preload.cjs');
  const sentinel = path.join(root, 'preloaded.txt');
  fs.copyFileSync(path.join(app, 'scripts', 'safe-test.cmd'), path.join(root, 'safe-test.cmd'));
  fs.writeFileSync(preload, "require('fs').writeFileSync('preloaded.txt','ran');");
  env.NODE_OPTIONS = '--require=./preload.cjs';
  assert.equal(run(['-e', '0'], env, root).status, 0);
  assert.ok(fs.existsSync(sentinel), '正向对照没走到预加载');
  fs.unlinkSync(sentinel);
  fs.writeFileSync(path.join(root, 'run-isolated.js'), 'console.log(JSON.stringify(process.argv.slice(2)))');
  const result = spawnSync(env.ComSpec, ['/d', '/c', 'safe-test.cmd'], {
    cwd: root, env, encoding: 'utf8', timeout: 15000, windowsHide: true
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(sentinel), false);
  assert.deepEqual(JSON.parse(result.stdout), ['--all']);
});

test('Node 网络保护只放行隔离端口，连错端口和外部请求在连接前停止', () => {
  // 最底层只记次数，红灯阶段同样不发生任何真实连接。
  const probe = [
    "const net = require('node:net'); const allowed = [];",
    "net.Socket.prototype.connect = target => { allowed.push(target); };",
    "require(process.argv[1]).assertTestSandbox();",
    "for (const [host, port] of [['127.0.0.1', 17990], ['127.0.0.1', 17890], ['fixture.invalid', 17990]]) {",
    "  try { new net.Socket().connect({host, port}); } catch (err) { if (err.code !== 'TEST_NETWORK_BLOCKED') throw err; }",
    "}",
    "console.log(JSON.stringify(allowed));"
  ].join('\n');
  const result = run(['-e', probe, require.resolve('../scripts/test-sandbox')], childEnvironment(os.homedir()));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [{ host: '127.0.0.1', port: 17990 }]);
});
