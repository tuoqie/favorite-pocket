'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { buildPythonInvocation, resolvePythonExecutable } = require('../src/main/video-transcriber');

test('locked runtime excludes the retired MCP server dependency stack', () => {
  const lock = fs.readFileSync(path.join(__dirname, '..', 'python', 'requirements.lock'), 'utf8');
  for (const required of ['requests', 'imageio-ffmpeg', 'dashscope']) {
    assert.match(lock, new RegExp(`^${required}==`, 'm'));
  }
  for (const retired of ['douyin-mcp-server', 'mcp', 'ffmpeg-python', 'uvicorn']) {
    assert.doesNotMatch(lock, new RegExp(`^${retired}==`, 'm'));
  }
});

function managedRuntime(root) {
  const scripts = path.join(root, 'Scripts');
  fs.mkdirSync(scripts, { recursive: true });
  const executable = path.join(scripts, 'python.exe');
  fs.writeFileSync(executable, 'offline fixture');
  const lock = path.join(root, 'requirements.lock');
  fs.writeFileSync(lock, 'fixture-package==1.0 --hash=sha256:fixture\n');
  const lockSha256 = crypto.createHash('sha256').update(fs.readFileSync(lock)).digest('hex');
  fs.writeFileSync(path.join(root, 'pocket-python-runtime.json'), JSON.stringify({
    format: 1,
    pythonVersion: '3.13.7',
    lockSha256
  }));
  return executable;
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-python-runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scriptPath = path.join(root, 'app', 'src', 'main', 'transcribe-audio.py');
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, '# offline fixture');
  return { root, scriptPath };
}

test('explicit project interpreter requires the verified runtime marker', (t) => {
  const { root, scriptPath } = fixture(t);
  const runtime = managedRuntime(path.join(root, 'explicit'));
  assert.equal(resolvePythonExecutable({ scriptPath, env: { POCKET_PYTHON_EXE: runtime } }), runtime);

  fs.appendFileSync(path.join(root, 'explicit', 'requirements.lock'), '# changed\n');
  assert.throws(
    () => resolvePythonExecutable({ scriptPath, env: { POCKET_PYTHON_EXE: runtime } }),
    (err) => err?.code === 'PYTHON_RUNTIME_INVALID'
  );

  const unmarked = path.join(root, 'unmarked.exe');
  fs.writeFileSync(unmarked, 'offline fixture');
  assert.throws(
    () => resolvePythonExecutable({ scriptPath, env: { POCKET_PYTHON_EXE: unmarked } }),
    (err) => err?.code === 'PYTHON_RUNTIME_INVALID'
  );
});

test('source and portable layouts select their own managed runtime before PATH', (t) => {
  const { root, scriptPath } = fixture(t);
  const sourceRuntime = managedRuntime(path.join(root, 'app', 'python', 'runtime'));
  assert.equal(resolvePythonExecutable({ scriptPath, env: {}, execPath: path.join(root, 'other.exe') }), sourceRuntime);

  fs.rmSync(path.join(root, 'app', 'python', 'runtime'), { recursive: true, force: true });
  const portableRuntime = managedRuntime(path.join(root, 'portable', 'python'));
  assert.equal(
    resolvePythonExecutable({ scriptPath, env: {}, execPath: path.join(root, 'portable', '收藏口袋.exe') }),
    portableRuntime
  );
});

test('legacy PATH fallback remains available when no managed runtime is installed', (t) => {
  const { root, scriptPath } = fixture(t);
  assert.equal(resolvePythonExecutable({ scriptPath, env: {}, execPath: path.join(root, 'portable.exe') }), 'python');
});

test('portable bundle uses only its own Python and FFmpeg even when other runtimes exist', t => {
  const { root } = fixture(t);
  // Windows 的临时目录可能使用 8.3 短名，正常包样本应使用真实路径。
  const folder = path.join(fs.realpathSync.native(root), '中文 含空格');
  const app = path.join(folder, 'resources', 'app');
  const scriptPath = path.join(app, 'src', 'main', 'transcribe-audio.py');
  const execPath = path.join(folder, '收藏口袋.exe');
  const executable = managedRuntime(path.join(folder, 'python'));
  const other = managedRuntime(path.join(root, 'other'));
  const bin = path.join(folder, 'python', 'Scripts', 'ffmpeg-tas');
  fs.mkdirSync(bin);
  const ffmpeg = path.join(bin, 'ffmpeg.exe');
  const files = ['ffmpeg.exe', 'avcodec-63.dll', 'avdevice-63.dll', 'avfilter-12.dll',
    'avformat-63.dll', 'avutil-61.dll', 'swresample-7.dll', 'swscale-10.dll'];
  for (const file of files) fs.writeFileSync(path.join(bin, file), 'bundled');
  const meta = path.join(app, 'python');
  fs.mkdirSync(meta, {recursive:true});
  fs.copyFileSync(path.join(folder, 'python', 'requirements.lock'), path.join(meta, 'requirements.lock'));
  const marker = path.join(folder, 'python', 'pocket-python-runtime.json');
  fs.writeFileSync(marker, JSON.stringify({ ...JSON.parse(fs.readFileSync(marker)), portable: true }));
  const manifest = path.join(app, 'package.json');
  fs.writeFileSync(manifest, JSON.stringify({pocketEmbeddedPython:{
    pythonSha256: crypto.createHash('sha256').update(fs.readFileSync(executable)).digest('hex'),
    ffmpeg: 'Scripts/ffmpeg-tas/ffmpeg.exe',
    ffmpegSizes: Object.fromEntries(files.map(file => [file, 7]))
  }}));
  const env = { POCKET_PYTHON_EXE: other, IMAGEIO_FFMPEG_EXE: 'elsewhere' };
  const params = { scriptPath, execPath, env };
  fs.renameSync(manifest, manifest + '.old');
  assert.throws(() => buildPythonInvocation(params), {code:'PYTHON_RUNTIME_INVALID'});
  fs.renameSync(manifest + '.old', manifest);
  const call = buildPythonInvocation(params);
  assert.equal(call.executable, executable);
  assert.equal(call.ffmpeg, ffmpeg);
  assert.deepEqual(call.args, ['-I', '-B', '-X', 'utf8', scriptPath]);
  fs.renameSync(ffmpeg, ffmpeg + '.old');
  assert.throws(() => buildPythonInvocation(params), {code:'PYTHON_RUNTIME_INVALID'});
  fs.renameSync(ffmpeg + '.old', ffmpeg);
  for (const file of files.slice(1)) {
    const dll = path.join(bin, file);
    fs.renameSync(dll, dll + '.old');
    assert.throws(() => buildPythonInvocation(params), {code:'PYTHON_RUNTIME_INVALID'});
    fs.writeFileSync(dll, 'short');
    assert.throws(() => buildPythonInvocation(params), {code:'PYTHON_RUNTIME_INVALID'});
    fs.unlinkSync(dll);
    fs.renameSync(dll + '.old', dll);
  }
  assert.equal(buildPythonInvocation(params).ffmpeg, ffmpeg);
  fs.appendFileSync(executable, 'changed');
  assert.throws(() => resolvePythonExecutable(params), {code:'PYTHON_RUNTIME_INVALID'});
  fs.unlinkSync(executable);
  assert.throws(() => resolvePythonExecutable({...params, env:{}}), {code:'PYTHON_RUNTIME_INVALID'});
});

test('transcription process uses the selected interpreter with isolated Python flags', (t) => {
  const { root, scriptPath } = fixture(t);
  const runtime = managedRuntime(path.join(root, 'runtime'));
  assert.deepEqual(
    buildPythonInvocation({ scriptPath, env: { POCKET_PYTHON_EXE: runtime } }),
    { executable: runtime, args: ['-I', '-B', '-X', 'utf8', scriptPath], managed: true }
  );
});

test('legacy PATH interpreter keeps its original non-isolated invocation', (t) => {
  const { root, scriptPath } = fixture(t);
  assert.deepEqual(
    buildPythonInvocation({ scriptPath, env: {}, execPath: path.join(root, 'portable.exe') }),
    { executable: 'python', args: [scriptPath], managed: false }
  );
});
