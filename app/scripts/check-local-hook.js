'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function reject(detail) {
  throw new Error('LOCAL_HOOK_UNSAFE ' + detail);
}

function normalizeHook(raw) {
  return String(raw).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function runGit(root, args) {
  return spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
}

function samePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function checkLocalHook(appRoot, { checkStaged = false } = {}) {
  const app = path.resolve(appRoot);
  const root = path.dirname(app);
  const marker = path.join(root, '.git');
  const template = path.join(app, 'scripts', 'pre-commit');
  if (!fs.existsSync(marker)) return { skipped: true, reason: 'source-snapshot' };
  if (!fs.existsSync(template) || !fs.statSync(template).isFile()) {
    reject('缺少仓库模板 app/scripts/pre-commit');
  }

  const top = runGit(root, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0 || !samePath(top.stdout.trim(), root)) {
    reject('app 必须位于当前 Git 仓库根目录的直属子目录');
  }
  const configured = runGit(root, ['config', '--get', 'core.hooksPath']);
  if (configured.status === 0 && configured.stdout.trim()) {
    reject('检测到有效 core.hooksPath，请恢复默认路径后再同步提交钩子');
  }
  if (configured.status !== 0 && configured.status !== 1) {
    reject('无法读取有效 core.hooksPath 配置');
  }

  const hookResult = runGit(root, ['rev-parse', '--git-path', 'hooks/pre-commit']);
  if (hookResult.status !== 0 || !hookResult.stdout.trim()) {
    reject('无法确定本机 pre-commit 路径');
  }
  const hook = path.resolve(root, hookResult.stdout.trim());
  if (!fs.existsSync(hook)) {
    reject('缺少本机 pre-commit，请把 app/scripts/pre-commit 同步到 .git/hooks/pre-commit');
  }
  const stat = fs.lstatSync(hook);
  if (!stat.isFile() || stat.isSymbolicLink()) reject('本机 pre-commit 必须是普通文件');

  const expected = normalizeHook(fs.readFileSync(template, 'utf8'));
  const actual = normalizeHook(fs.readFileSync(hook, 'utf8'));
  if (actual !== expected) {
    reject('本机 pre-commit 与 app/scripts/pre-commit 不一致，请重新同步');
  }

  if (checkStaged) {
    const staged = runGit(root, ['show', ':app/scripts/pre-commit']);
    if (staged.status !== 0) reject('暂存区缺少 app/scripts/pre-commit');
    if (normalizeHook(staged.stdout) !== actual) {
      reject('本机 pre-commit 与暂存模板不一致，请完整暂存模板后重试');
    }
  }
  return { ok: true, hook };
}

if (require.main === module) {
  try {
    const staged = process.argv.includes('--staged');
    const args = process.argv.slice(2).filter(arg => arg !== '--staged');
    const result = checkLocalHook(args[0] || path.resolve(__dirname, '..'), { checkStaged: staged });
    console.log(result.skipped ? '[LOCAL-HOOK-SKIP] 独立源码快照没有 .git。' :
      '[LOCAL-HOOK-PASS] 本机提交钩子与仓库模板一致。');
  } catch (err) {
    console.error('[LOCAL-HOOK-BLOCKED] ' + err.message);
    process.exitCode = 1;
  }
}

module.exports = { checkLocalHook };
