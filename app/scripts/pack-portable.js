'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const appRoot = path.resolve(__dirname, '..');
const release = path.resolve(appRoot, '..', 'release');
const appName = '收藏口袋-win32-x64';
const exeName = '收藏口袋.exe';
const modules = path.join(appRoot, 'node_modules');
const source = path.join(appRoot, 'src');
const electronDist = path.join(modules, 'electron', 'dist');
const skipModules = new Set(['electron', '@electron', '@electron-internal', '.bin', 'app-builder-bin', '7zip-bin', '.package-lock.json']);

// 必须先跑完检查。命令行和直接调用此脚本都走同一入口，失败时不创建输出目录。
function checkProject() {
  if (process.env.POCKET_PACK_IN_PROGRESS) throw new Error('测试不能再次触发打包。');
  console.log('[PACK-CHECK] npm test');
  const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const result = spawnSync(process.execPath, [cli, '--ignore-scripts', 'test'], {
    cwd: appRoot, stdio: 'inherit', windowsHide: true,
    env: { ...process.env, POCKET_PACK_IN_PROGRESS: '1', NPM_CONFIG_OFFLINE: 'true', NPM_CONFIG_IF_PRESENT: 'false' }
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('npm test 未通过，已停止打包。');
}

function requireDirectory(dir) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('只允许普通目录：' + dir);
}

function copyFile(src, dst) {
  if (!fs.lstatSync(src).isFile()) throw new Error('不能复制链接或特殊文件：' + src);
  fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
}

function copyTree(src, dst) {
  requireDirectory(src);
  fs.mkdirSync(dst);
  for (const ent of fs.readdirSync(src, {withFileTypes:true})) {
    const name = ent.name;
    if (name === '__pycache__' || name === '.cache' || /\.py[co]$/i.test(name)) continue;
    // 只打包现有运行源码，避免把误放在源码目录下的笔记、配置和私人图片带走。
    if (src === source && !['main', 'renderer'].includes(name)) continue;
    if (src === path.join(source, 'main') && name !== 'transcription-policy.json' && !/^[\w-]+\.(?:js|py)$/.test(name)) continue;
    if (src === path.join(source, 'renderer') && name !== 'index.html') continue;
    if (src === modules && skipModules.has(name)) continue;
    if (src === electronDist && name === 'electron.exe') continue;
    if (src === path.join(electronDist, 'resources') && ['app','app.asar','default_app.asar'].includes(name)) continue;
    const from = path.join(src, name);
    const to = path.join(dst, name);
    if (ent.isDirectory()) copyTree(from, to);
    else copyFile(from, to);
  }
}

function digest(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function includeNotices(out) {
  const root = path.dirname(appRoot);
  const listing = 'docs/windows/manifest.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(root, listing), 'utf8'));
  for (const required of ['LICENSE', 'THIRD_PARTY.md', 'docs/third-party/NOTICE_INDEX.csv',
    'docs/windows/README.md', 'docs/windows/ffmpeg/tas/ffmpeg/COPYING.GPLv2',
    'docs/windows/ffmpeg/tas/LICENSING.md', 'docs/windows/ffmpeg/tas/manifest.json',
    'docs/windows/ffmpeg/tas/versions.lock', 'docs/windows/ffmpeg/TAS-FFMPEG-9.0.2-NOTICE.md',
    'docs/windows/ffmpeg/tas/share/tas-ffmpeg/configure-command.txt',
    'docs/windows/ffmpeg/tas/share/tas-ffmpeg/config.h', 'docs/windows/ffmpeg/toolchain/README.md',
    'docs/windows/python/PYTHON-3.13.7-EMBEDDABLE-LICENSE.txt']) {
    if (!manifest[required]) throw new Error('许可清单不完整：' + required);
  }
  for (const [rel, expected] of Object.entries(manifest)) {
    if (!/^(LICENSE|THIRD_PARTY\.md|docs\/(?:THIRD_PARTY_(?:NODE|PYTHON)\.csv|(?:third-party|windows)\/[^\\:]+))$/.test(rel) ||
        rel.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('非法声明路径');
    const src = path.join(root, rel);
    const dst = path.join(out, 'licenses', rel);
    if (fs.realpathSync.native(src).toLowerCase() !== src.toLowerCase() || digest(src) !== expected) {
      throw new Error('许可文件与核验清单不符：' + rel);
    }
    fs.mkdirSync(path.dirname(dst), {recursive:true});
    copyFile(src, dst);
  }
  copyFile(path.join(root, listing), path.join(out, 'licenses', listing));
  copyFile(path.join(root, 'docs', 'WINDOWS.md'), path.join(out, '使用说明.md'));
  for (const file of ['LICENSE', 'LICENSES.chromium.html']) {
    if (!fs.statSync(path.join(out, file)).size) throw new Error('缺少 Electron 许可：' + file);
  }
}

function buildEmbeddedPython(kit, out, target) {
  requireDirectory(kit);
  const archives = fs.readdirSync(kit).filter(file => /^python-.*\.zip$/i.test(file));
  if (archives.length !== 1) throw new Error('离线材料必须含一份官方 Python 嵌入包。');
  const root = path.join(out, 'python');
  const result = spawnSync(path.join(appRoot, 'python', 'runtime', 'Scripts', 'python.exe'), [
    '-I', '-B', '-X', 'utf8', path.join(__dirname, 'build-embedded-python.py'), 'build',
    '--archive', path.join(kit, archives[0]), '--wheels', path.join(kit, 'wheels'),
    '--target', root, '--work', path.join(path.dirname(out), 'build-work'),
    '--source-script', path.join(target, 'src', 'main', 'transcribe-audio.py')
  ], {cwd:appRoot, stdio:'inherit', windowsHide:true});
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('内置 Python 构建或复验失败。');
  const python = path.join(root, 'Scripts', 'python.exe');
  const ffmpeg = 'Scripts/ffmpeg-tas/ffmpeg.exe';
  const binaries = path.dirname(path.join(root, ffmpeg));
  const tas = JSON.parse(fs.readFileSync(path.join(out, 'licenses', 'docs/windows/ffmpeg/tas/manifest.json'), 'utf8'));
  const ffmpegSizes = {};
  for (const name of fs.readdirSync(binaries)) {
    const file = path.join(binaries, name);
    if (!fs.lstatSync(file).isFile() || digest(file) !== tas.artifacts_sha256['bin/' + name]) {
      throw new Error('FFmpeg 文件校验失败：' + name);
    }
    ffmpegSizes[name] = fs.statSync(file).size;
  }
  if (!ffmpegSizes['ffmpeg.exe'] || Object.keys(ffmpegSizes).length !== 8) throw new Error('FFmpeg 组件不完整。');
  const marker = JSON.parse(fs.readFileSync(path.join(root, 'pocket-python-runtime.json'), 'utf8'));
  const lock = digest(path.join(target, 'python', 'requirements.lock'));
  if (marker.format !== 1 || marker.portable !== true || marker.lockSha256 !== lock ||
      digest(path.join(root, 'requirements.lock')) !== lock) throw new Error('内置环境与当前转写依赖锁不一致。');
  const manifest = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
  manifest.pocketEmbeddedPython = {pythonSha256:digest(python), ffmpeg, ffmpegSizes};
  fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', {flag:'wx'});
}

function pack() {
  const embedded = process.argv.length === 3 && process.argv[2] === '--embedded';
  if (!embedded && process.argv.length !== 2) throw new Error('仅支持自动分配的新目录，不能指定输出位置。');
  const kit = process.env.POCKET_PORTABLE_KIT || '';
  if (embedded && !path.isAbsolute(kit)) throw new Error('请用 POCKET_PORTABLE_KIT 指定离线材料的绝对路径。');
  checkProject();
  requireDirectory(modules);
  requireDirectory(path.join(modules, 'electron'));
  requireDirectory(electronDist);
  fs.mkdirSync(release, {recursive:true});
  requireDirectory(release);
  // mkdtemp 创建全新目录，不寻找、覆盖或清理任何旧程序和旧数据。
  const stage = fs.mkdtempSync(path.join(release, '.staging-'));
  const out = path.join(stage, appName);
  console.log('[PACK-STAGING]', stage);
  copyTree(electronDist, out);
  const target = path.join(out, 'resources', 'app');
  fs.mkdirSync(target);
  if (!embedded) copyFile(path.join(appRoot, 'package.json'), path.join(target, 'package.json'));
  copyTree(source, path.join(target, 'src'));
  // 开发环境的 venv 不能跨电脑复制。独立版另从核验过的离线原件构建。
  for (const [dir, files] of [['python', ['requirements.lock', 'README.md']], ['scripts', ['install-python-runtime.py']]]) {
    requireDirectory(path.join(appRoot, dir));
    fs.mkdirSync(path.join(target, dir));
    for (const file of files) copyFile(path.join(appRoot, dir, file), path.join(target, dir, file));
  }
  for (const file of ['main/main.js', 'main/env-config.js', 'main/preload.js', 'main/transcription-policy.json', 'renderer/index.html']) {
    if (!fs.lstatSync(path.join(target, 'src', file)).isFile()) throw new Error('缺少必要的程序文件：' + file);
  }
  copyTree(modules, path.join(target, 'node_modules'));
  if (embedded) {
    includeNotices(out);
    buildEmbeddedPython(kit, out, target);
  }

  // 先复制不可执行的临时文件。最后一步才标明可进行隔离验收。
  const temp = path.join(out, 'runtime.partial');
  copyFile(path.join(electronDist,'electron.exe'), temp);
  fs.renameSync(temp, path.join(out, exeName));
  const ready = {format:1, executable:appName + '/' + exeName};
  fs.writeFileSync(path.join(stage, 'stage-ready.json'), JSON.stringify(ready), {flag:'wx'});
  console.log('[PACK-READY] 仅供隔离验收，未替换原程序：', path.join(out, exeName));
}

try { pack(); }
catch (err) {
  console.error('[PACK-BLOCKED]', err.message);
  process.exitCode = 1;
}
