'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { PocketStore } = require('../src/main/store');
const { PocketAiEngine } = require('../src/main/ai-engine');
const { selectStartupRetryTaskIds } = require('../src/main/transcription-retry');
const { classifyPythonTranscriptionFailure } = require('../src/main/video-transcriber');

const PYTHON_SCRIPT = path.resolve(__dirname, '../src/main/transcribe-audio.py');
const PYTHON_BOOTSTRAP = String.raw`
import json
import runpy
import sys
import types

script_path = sys.argv[1]
fixture_path = sys.argv[2]
with open(fixture_path, "r", encoding="utf-8") as fixture_file:
    fixtures = json.load(fixture_file)

class FakeCookies:
    def get(self, _name, default=""):
        return default

class FakeRequestException(Exception):
    pass

class FakeTimeout(FakeRequestException):
    pass

class FakeConnectionError(FakeRequestException):
    pass

class FakeHTTPError(FakeRequestException):
    def __init__(self, message, response):
        super().__init__(message)
        self.response = response

class FakeResponse:
    def __init__(self, text="", status_code=200, url="", body=""):
        self.text = text
        self.status_code = status_code
        self.url = url
        self.cookies = FakeCookies()
        self.headers = {}
        self.content = body.encode("utf-8")

    def raise_for_status(self):
        if self.status_code >= 400:
            raise FakeHTTPError(f"fixture HTTP {self.status_code}", self)

def response_from_spec(spec, url):
    error_type = spec.get("__raise", "")
    if error_type == "Timeout":
        raise FakeTimeout("fixture timeout with leaked-sk-network-secret")
    if error_type == "ConnectionError":
        raise FakeConnectionError("fixture connection with leaked-sk-network-secret")
    return FakeResponse(
        text=spec.get("__body", ""),
        body=spec.get("__body", ""),
        status_code=spec.get("__httpStatus", 200),
        url=spec.get("__redirectUrl", url),
    )

def fake_post(url, **_kwargs):
    if url == "https://ttwid.bytedance.com/ttwid/union/register/":
        return FakeResponse(url=url)
    raise AssertionError(f"blocked unexpected POST: {url}")

def fake_get(url, **_kwargs):
    marker = "/share/video/"
    if marker not in url:
        short_name = url.rstrip("/").rsplit("/", 1)[-1]
        short_spec = fixtures.get(f"__short__{short_name}")
        if short_spec is None:
            raise AssertionError(f"blocked unexpected GET: {url}")
        return response_from_spec(short_spec, url)
    item_id = url.split(marker, 1)[1].split("/", 1)[0]
    router_data = fixtures[item_id]
    if "__httpStatus" in router_data or "__raise" in router_data:
        return response_from_spec(router_data, url)
    body = "<script>window._ROUTER_DATA = " + json.dumps(router_data, ensure_ascii=False) + "</script>"
    return FakeResponse(text=body, url=url)

requests_module = types.ModuleType("requests")
requests_module.get = fake_get
requests_module.post = fake_post
requests_module.RequestException = FakeRequestException
requests_module.Timeout = FakeTimeout
requests_module.ConnectionError = FakeConnectionError
requests_module.HTTPError = FakeHTTPError
sys.modules["requests"] = requests_module

ffmpeg_module = types.ModuleType("imageio_ffmpeg")
ffmpeg_module.get_ffmpeg_exe = lambda: (_ for _ in ()).throw(AssertionError("fixture must not run FFmpeg"))
sys.modules["imageio_ffmpeg"] = ffmpeg_module

sys.argv = [script_path]
runpy.run_path(script_path, run_name="__main__")
`;
const PYTHON_AUTH_BOOTSTRAP = String.raw`
import json
import runpy
import sys
import types

class FakeResponse:
    status_code = int(sys.argv[3])
    text = "server echoed leaked-sk-test-secret"
    headers = {}

requests_module = types.ModuleType("requests")
requests_module.post = lambda *_args, **_kwargs: FakeResponse()
requests_module.RequestException = RuntimeError
sys.modules["requests"] = requests_module
ffmpeg_module = types.ModuleType("imageio_ffmpeg")
ffmpeg_module.get_ffmpeg_exe = lambda: "blocked-fixture-ffmpeg"
sys.modules["imageio_ffmpeg"] = ffmpeg_module

module = runpy.run_path(sys.argv[1], run_name="fixture_module")
try:
    module["transcribe_one_siliconflow"](sys.argv[2], "leaked-sk-test-secret", "fixture-model")
except Exception as exc:
    print(json.dumps({
        "error": str(exc),
        "errorCode": getattr(exc, "code", ""),
        "retryable": getattr(exc, "retryable", False),
    }, ensure_ascii=False))
`;

const IDS = {
  temporary: '7123456789012345678',
  permanent: '7123456789012345679',
  auth: '7123456789012345680',
  unknown: '7123456789012345681',
  http404: '7123456789012345682',
  emptyFilter: '7123456789012345683',
  detailTimeout: '7123456789012345684',
  detailConnection: '7123456789012345685',
  detail429: '7123456789012345686',
  detail503: '7123456789012345687',
  detail401: '7123456789012345688',
  detail403: '7123456789012345689',
  detail500: '7123456789012345690',
  detail502: '7123456789012345691',
  detail504: '7123456789012345692'
};

function routerData(videoInfoRes) {
  return { loaderData: { 'video_(id)/page': { videoInfoRes } } };
}

function createFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-video-errors-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixturePath = path.join(root, 'responses.json');
  fs.writeFileSync(fixturePath, JSON.stringify({
    [IDS.temporary]: routerData({
      item_list: [{ desc: '临时无播放流', author: { nickname: '测试作者' }, video: { duration: 8000, play_addr: { url_list: [] } } }]
    }),
    [IDS.permanent]: routerData({
      item_list: [], filter_list: [{ detail_msg: '作品已删除' }]
    }),
    [IDS.auth]: routerData({
      item_list: [{ desc: '需要语音识别授权', author: { nickname: '测试作者' }, video: {
        duration: 8000,
        play_addr: { url_list: ['https://media.invalid/test.mp4'] }
      } }]
    }),
    [IDS.unknown]: routerData({ item_list: [], filter_list: [{ detail_msg: '受地区规则限制' }] }),
    [IDS.http404]: { __httpStatus: 404 },
    [IDS.emptyFilter]: routerData({ item_list: [], filter_list: [{}] }),
    [IDS.detailTimeout]: { __raise: 'Timeout' },
    [IDS.detailConnection]: { __raise: 'ConnectionError' },
    [IDS.detail429]: { __httpStatus: 429, __body: 'leaked-sk-network-secret' },
    [IDS.detail503]: { __httpStatus: 503, __body: 'leaked-sk-network-secret' },
    [IDS.detail401]: { __httpStatus: 401, __body: 'leaked-sk-network-secret' },
    [IDS.detail403]: { __httpStatus: 403, __body: 'leaked-sk-network-secret' },
    [IDS.detail500]: { __httpStatus: 500, __body: 'leaked-sk-network-secret' },
    [IDS.detail502]: { __httpStatus: 502, __body: 'leaked-sk-network-secret' },
    [IDS.detail504]: { __httpStatus: 504, __body: 'leaked-sk-network-secret' },
    __short__timeout: { __raise: 'Timeout' },
    __short__connection: { __raise: 'ConnectionError' },
    __short__503: { __httpStatus: 503, __body: 'leaked-sk-network-secret' }
  }), 'utf8');
  return { root, fixturePath };
}

function minimalPythonEnv(root) {
  return require('../scripts/test-sandbox').childEnvironment(root);
}

function runPythonMain(root, fixturePath, itemIdOrUrl) {
  const shareUrl = /^https?:/i.test(itemIdOrUrl)
    ? itemIdOrUrl
    : `https://www.douyin.com/video/${itemIdOrUrl}`;
  const result = childProcess.spawnSync('python', [
    '-I', '-S', '-B', '-X', 'utf8', '-c', PYTHON_BOOTSTRAP, PYTHON_SCRIPT, fixturePath
  ], {
    cwd: root,
    env: minimalPythonEnv(root),
    input: JSON.stringify({
      shareUrl,
      apiKey: '',
      workDir: path.join(root, `work-${path.basename(new URL(shareUrl).pathname)}`)
    }),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
}

function runPythonAuthFailure(root, statusCode) {
  const audioPath = path.join(root, 'fixture.mp3');
  fs.writeFileSync(audioPath, Buffer.alloc(1024, 1));
  const result = childProcess.spawnSync('python', [
    '-I', '-S', '-B', '-X', 'utf8', '-c', PYTHON_AUTH_BOOTSTRAP, PYTHON_SCRIPT, audioPath, String(statusCode)
  ], {
    cwd: root,
    env: minimalPythonEnv(root),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
}

function extractClassifiedResults(t) {
  const { root, fixturePath } = createFixture(t);
  const classify = itemId => classifyPythonTranscriptionFailure(runPythonMain(root, fixturePath, itemId));
  return {
    root,
    temporary: classify(IDS.temporary),
    permanent: classify(IDS.permanent),
    auth: classify(IDS.auth),
    unknown: classify(IDS.unknown),
    http404: classify(IDS.http404),
    emptyFilter: classify(IDS.emptyFilter)
  };
}

test('Python 主解析入口用固定响应返回临时、永久失效和缺少授权原始结果', t => {
  const { root, fixturePath } = createFixture(t);
  const temporary = runPythonMain(root, fixturePath, IDS.temporary);
  const permanent = runPythonMain(root, fixturePath, IDS.permanent);
  const auth = runPythonMain(root, fixturePath, IDS.auth);
  const unknown = runPythonMain(root, fixturePath, IDS.unknown);
  const http404 = runPythonMain(root, fixturePath, IDS.http404);
  const emptyFilter = runPythonMain(root, fixturePath, IDS.emptyFilter);

  assert.equal(temporary.error, '作品详情中未找到可用的视频播放流地址');
  assert.equal(permanent.error, '无法读取该作品：作品已删除');
  assert.equal(auth.missingAsrKey, true);
  assert.equal(auth.error, '尚未配置硅基流动语音识别 API Key');
  assert.equal(unknown.error, '无法读取该作品：受地区规则限制');
  assert.equal(unknown.errorCode, '');
  assert.equal(unknown.retryable, false);
  assert.equal(http404.error, 'fixture HTTP 404');
  assert.equal(http404.errorCode, '');
  assert.equal(http404.retryable, false);
  assert.equal(emptyFilter.error, '无法读取该作品：平台未提供具体原因');
  assert.equal(emptyFilter.errorCode, '');
  assert.equal(emptyFilter.retryable, false);
  assert.equal(fs.readdirSync(root).some(name => name.startsWith('work-')), false, 'Python 必须清理自己的工作目录');
});

test('JS 视频转写把固定 Python 结果转换为共享错误码和正确重试类别', t => {
  const { temporary, permanent, auth, unknown, http404, emptyFilter } = extractClassifiedResults(t);

  assert.deepEqual(
    { code: temporary.errorCode, retryable: temporary.retryable },
    { code: 'VIDEO_MEDIA_RESOLVE_FAILED', retryable: true }
  );
  assert.deepEqual(
    { code: permanent.errorCode, retryable: permanent.retryable },
    { code: 'VIDEO_MEDIA_UNAVAILABLE', retryable: false }
  );
  assert.deepEqual(
    { code: auth.errorCode, retryable: auth.retryable, missingAsrKey: auth.missingAsrKey },
    { code: 'ASR_AUTH_FAILED', retryable: false, missingAsrKey: true }
  );
  assert.deepEqual({ code: unknown.errorCode, retryable: unknown.retryable }, { code: '', retryable: false });
  assert.deepEqual({ code: http404.errorCode, retryable: http404.retryable }, { code: '', retryable: false });
  assert.deepEqual({ code: emptyFilter.errorCode, retryable: emptyFilter.retryable }, { code: '', retryable: false });
});

test('ASR 401/403 鉴权失败使用稳定码且不会回显服务正文中的密钥', t => {
  const { root } = createFixture(t);
  for (const statusCode of [401, 403]) {
    const pythonResult = runPythonAuthFailure(root, statusCode);
    const result = classifyPythonTranscriptionFailure(pythonResult);
    assert.equal(result.errorCode, 'ASR_AUTH_FAILED');
    assert.equal(result.retryable, false);
    assert.equal(result.reason, `视频语音提取未完成：硅基流动语音识别密钥鉴权失败 (${statusCode})`);
    assert.equal(JSON.stringify(result).includes('leaked-sk-test-secret'), false);
  }
});

test('ASR 非鉴权错误也不向任务摘要透传上游正文', t => {
  const { root } = createFixture(t);
  const failure = runPythonAuthFailure(root, 400);
  assert.match(failure.error, /400/);
  assert.equal(JSON.stringify(failure).includes('leaked-sk-test-secret'), false);
});

test('地址解析只把明确暂时性请求错误归为可补试，401/403、404 与未知错误均不盲试', t => {
  const { root, fixturePath } = createFixture(t);
  const cases = [
    [IDS.detailTimeout, 'VIDEO_MEDIA_RESOLVE_FAILED', true],
    [IDS.detailConnection, 'VIDEO_MEDIA_RESOLVE_FAILED', true],
    [IDS.detail429, 'VIDEO_MEDIA_RESOLVE_FAILED', true],
    [IDS.detail500, 'VIDEO_MEDIA_RESOLVE_FAILED', true],
    [IDS.detail502, 'VIDEO_MEDIA_RESOLVE_FAILED', true],
    [IDS.detail503, 'VIDEO_MEDIA_RESOLVE_FAILED', true],
    [IDS.detail504, 'VIDEO_MEDIA_RESOLVE_FAILED', true],
    ['https://v.douyin.com/timeout/', 'VIDEO_MEDIA_RESOLVE_FAILED', true],
    ['https://v.douyin.com/connection/', 'VIDEO_MEDIA_RESOLVE_FAILED', true],
    ['https://v.douyin.com/503/', 'VIDEO_MEDIA_RESOLVE_FAILED', true],
    [IDS.detail401, 'VIDEO_MEDIA_ACCESS_DENIED', false],
    [IDS.detail403, 'VIDEO_MEDIA_ACCESS_DENIED', false],
    [IDS.http404, '', false]
  ];
  for (const [input, errorCode, retryable] of cases) {
    const pythonResult = runPythonMain(root, fixturePath, input);
    const result = classifyPythonTranscriptionFailure(pythonResult);
    assert.equal(result.errorCode, errorCode, String(input));
    assert.equal(result.retryable, retryable, String(input));
    assert.equal(JSON.stringify(result).includes('leaked-sk-network-secret'), false, String(input));
  }
});

test('地址请求分类从固定 Python 响应落盘，重开只选择明确临时错误', async t => {
  const { root, fixturePath } = createFixture(t);
  const results = {
    temporaryRequest: classifyPythonTranscriptionFailure(runPythonMain(root, fixturePath, IDS.detail503)),
    accessDenied: classifyPythonTranscriptionFailure(runPythonMain(root, fixturePath, IDS.detail401)),
    notFound: classifyPythonTranscriptionFailure(runPythonMain(root, fixturePath, IDS.http404))
  };
  const dataDir = path.join(root, 'request-data');
  const envConfig = { envMode: 'test', isolated: true, dataDir, dataReadOnly: false };
  const store = new PocketStore(dataDir, { envConfig });
  store.tasks = Object.keys(results).map(id => ({
    id, kind: 'video', title: id, videoUrl: `https://test.invalid/${id}`,
    aiStatus: 'summarizing', done: false, createdAt: Date.now()
  }));
  store.persistTasks();
  const engine = new PocketAiEngine({
    store,
    envConfig,
    mockTranscriber: async url => results[url.split('/').at(-1)]
  });
  for (const id of Object.keys(results)) await engine.summarizeOneTask(id, { deep: true });

  const reopened = new PocketStore(dataDir, { envConfig });
  assert.deepEqual(reopened.tasks.map(task => [task.id, task.transcriptionErrorCode]), [
    ['temporaryRequest', 'VIDEO_MEDIA_RESOLVE_FAILED'],
    ['accessDenied', 'VIDEO_MEDIA_ACCESS_DENIED'],
    ['notFound', undefined]
  ]);
  assert.deepEqual(selectStartupRetryTaskIds(reopened.tasks, {
    autoSummarize: true, hasAsrKey: true, isolated: false, readOnly: false
  }), ['temporaryRequest']);
});

test('分类结果落盘重开后只自动补试临时失败一次，永久和授权不补试，手动仍可重试', async t => {
  const { root, temporary, permanent, auth } = extractClassifiedResults(t);
  const dataDir = path.join(root, 'data');
  const envConfig = { envMode: 'test', isolated: true, dataDir, dataReadOnly: false };
  const store = new PocketStore(dataDir, { envConfig });
  store.tasks = Object.keys({ temporary, permanent, auth }).map(id => ({
    id,
    kind: 'video',
    title: id,
    videoUrl: `https://test.invalid/${id}`,
    aiStatus: 'summarizing',
    done: false,
    createdAt: Date.now()
  }));
  store.persistTasks();

  const results = { temporary, permanent, auth };
  const calls = [];
  const engine = new PocketAiEngine({
    store,
    envConfig,
    mockTranscriber: async url => {
      const id = url.split('/').at(-1);
      calls.push(id);
      return results[id];
    }
  });
  for (const id of Object.keys(results)) await engine.summarizeOneTask(id, { deep: true });

  const reopened = new PocketStore(dataDir, { envConfig });
  assert.deepEqual(
    reopened.tasks.map(task => [task.id, task.transcriptionErrorCode]),
    [
      ['temporary', 'VIDEO_MEDIA_RESOLVE_FAILED'],
      ['permanent', 'VIDEO_MEDIA_UNAVAILABLE'],
      ['auth', 'ASR_AUTH_FAILED']
    ]
  );
  const retryOptions = { autoSummarize: true, hasAsrKey: true, isolated: false, readOnly: false };
  assert.deepEqual(selectStartupRetryTaskIds(reopened.tasks, retryOptions), ['temporary']);

  await engine.summarizeOneTask('temporary', { startupRetry: () => retryOptions });
  const afterAutomaticRetry = new PocketStore(dataDir, { envConfig });
  assert.equal(afterAutomaticRetry.tasks.find(task => task.id === 'temporary').transcriptionAutoRetryCount, 1);
  assert.deepEqual(selectStartupRetryTaskIds(afterAutomaticRetry.tasks, retryOptions), []);

  await engine.summarizeOneTask('temporary', { deep: true });
  const afterManualRetry = new PocketStore(dataDir, { envConfig });
  assert.equal(afterManualRetry.tasks.find(task => task.id === 'temporary').transcriptionAutoRetryCount, undefined);
  assert.deepEqual(calls, ['temporary', 'permanent', 'auth', 'temporary', 'temporary']);
});
