'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { FakeClock, createFakeProcess } = require('./transcription-fixture');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { childEnvironment } = require('../scripts/test-sandbox');
const { PocketStore } = require('../src/main/store');
const { PocketAiEngine } = require('../src/main/ai-engine');
const {
  monitorTranscriptionProcess,
  cleanupActiveTranscribeJobs,
  resetTranscriberShutdownState,
  IDLE_TIMEOUT_MS,
  STALL_TIMEOUT_MS,
  HARD_TIMEOUT_MS
} = require('../src/main/video-transcriber');
const {
  TRANSCRIPTION_POLICY,
  computeDynamicHardTimeoutMs,
  splitTranscriptIntoChunks,
  selectStartupRetryTaskIds
} = require('../src/main/transcription-retry');

const PYTHON_SCRIPT = path.resolve(__dirname, '../src/main/transcribe-audio.py');
const MAIN_JS_PATH = path.resolve(__dirname, '../src/main/main.js');

function createRng(seed) {
  let state = seed >>> 0;
  return {
    nextFloat() {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return state / 0x100000000;
    },
    int(min, max) {
      return min + Math.floor(this.nextFloat() * (max - min + 1));
    }
  };
}

test('1. 单一配置源一致，且 2.5 小时超长视频在限流慢速下真实跨越 127.5 分钟初始动态上限持续推进至 174+ 分钟不被误杀', async () => {
  assert.equal(IDLE_TIMEOUT_MS, TRANSCRIPTION_POLICY.idleTimeoutMs);
  assert.equal(STALL_TIMEOUT_MS, TRANSCRIPTION_POLICY.stallTimeoutMs);
  assert.equal(HARD_TIMEOUT_MS, TRANSCRIPTION_POLICY.baseSafetyCeilingMs);

  const durationSec = 9000; // 2.5 小时 = 150 分钟
  const totalSegments = 174; // 按 52 秒切片约 174 段
  const initialDynamicCeilingMs = computeDynamicHardTimeoutMs({ durationSec, totalSegments });
  assert.equal(initialDynamicCeilingMs, 7650000); // 127.5 分钟

  const clock = new FakeClock();
  const proc = createFakeProcess();
  let extensions = 0;
  const pending = monitorTranscriptionProcess({
    proc,
    clock,
    onTimeout: () => proc.kill(),
    onDeadlineExtended: () => { extensions++; }
  });

  // 解析出 9000 秒时长与下载切片完成
  clock.advance(2000);
  proc.stderr.emit('data', Buffer.from(`PROGRESS_META:{"kind":"duration","durationSec":${durationSec}}\n`, 'utf8'));
  clock.advance(20000);
  proc.stderr.emit('data', Buffer.from('PROGRESS_META:{"kind":"advance","phase":"download","attempt":1,"bytes":52428800}\n', 'utf8'));
  clock.advance(25000);
  proc.stderr.emit('data', Buffer.from(`PROGRESS_META:{"kind":"segments","totalSegments":${totalSegments},"durationSec":${durationSec}}\n`, 'utf8'));

  // 模拟极端高峰期 429 限流排队：平均每 60 秒完成 1 段（< 180 秒步进阈值），174 段总耗时 10,440,000 ms（174 分钟 > 127.5 分钟初始动态上限！）
  for (let done = 1; done <= totalSegments; done++) {
    clock.advance(60000);
    proc.stderr.emit(
      'data',
      Buffer.from(
        `PROGRESS:正在识别视频人声（已完成 ${done}/${totalSegments} 段）…\n` +
        `PROGRESS_META:{"kind":"advance","phase":"asr","doneSegments":${done},"totalSegments":${totalSegments}}\n`,
        'utf8'
      )
    );
  }

  assert.ok(
    clock.now > initialDynamicCeilingMs + 40 * 60 * 1000,
    `模拟墙钟时间（${clock.now}ms）必须真实超过初始动态总时限（${initialDynamicCeilingMs}ms）40 分钟以上`
  );
  proc.stdout.emit('data', Buffer.from('{"ok":true,"durationSec":9000,"text":"两个半小时跨越初始预算完整逐字稿"}\n', 'utf8'));
  proc.emit('close', 0, null);

  const res = await pending;
  assert.equal(res.ok, true);
  assert.equal(res.text, '两个半小时跨越初始预算完整逐字稿');
  assert.equal(proc.killCount, 0);
  assert.ok(extensions >= 100, `动态延期应真实触发至少 100 次，实际 ${extensions} 次`);
});

test('2. 假活步进看门狗：短视频只发重试心跳但连续 3 分钟无实质段数推进时准时熔断不堵队列', async () => {
  const clock = new FakeClock();
  const proc = createFakeProcess();
  const pending = monitorTranscriptionProcess({
    proc,
    clock,
    onTimeout: () => proc.kill()
  });

  proc.stderr.emit('data', Buffer.from('PROGRESS_META:{"kind":"segments","totalSegments":4,"durationSec":180}\n', 'utf8'));
  clock.advance(10000);
  proc.stderr.emit('data', Buffer.from('PROGRESS_META:{"kind":"advance","phase":"asr","doneSegments":1,"totalSegments":4}\n', 'utf8'));

  // 随后连续每 30 秒发普通心跳保活底层 150s 空闲计时器，但 doneSegments 始终停在 1 不推进
  for (let i = 0; i < 5; i++) {
    clock.advance(30000);
    proc.stderr.emit('data', Buffer.from('PROGRESS:正在避让语音接口限流（等待 12 秒后重试）…\n', 'utf8'));
  }
  clock.advance(30000);

  await assert.rejects(
    pending,
    (err) => err?.code === 'TRANSCRIPTION_STALL_TIMEOUT' && err?.retryable === true
  );
  assert.equal(proc.killCount, 1);
});

test('3. 软件退出停机保护（单元状态机）：主动停机不误写 error，且退出窗口期残余失败回调不可反写覆盖已退还状态', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-shutdown-'));
  t.after(() => {
    resetTranscriberShutdownState();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const envConfig = { envMode: 'test', isolated: true, dataDir: root, dataReadOnly: false };
  const store = new PocketStore(root, { envConfig });
  store.tasks = [{
    id: 'mac-video',
    kind: 'video',
    title: 'AI玩家买Mac，到底怎么选？',
    videoUrl: 'https://www.iesdouyin.com/share/video/7710812371819711782/',
    aiStatus: 'error',
    transcriptionErrorCode: 'TRANSCRIPTION_IDLE_TIMEOUT',
    note: { text: '买前必看' },
    done: false,
    createdAt: Date.now()
  }];
  store.persistTasks();

  let resolveWithLateFailure;
  const inFlightStarted = new Promise((resolve) => {
    const engine1 = new PocketAiEngine({
      store,
      envConfig,
      mockTranscriber: async () => {
        resolve(engine1);
        return await new Promise((res) => { resolveWithLateFailure = res; });
      }
    });
    const retryOpts = () => ({ autoSummarize: true, hasAsrKey: true, isolated: false, readOnly: false });
    const ids = selectStartupRetryTaskIds(store.tasks, retryOpts());
    assert.deepEqual(ids, ['mac-video']);
    engine1.enqueueSummarize(ids, { startupRetry: retryOpts });
  });

  const engine1 = await inFlightStarted;
  const midStore = new PocketStore(root, { envConfig });
  assert.equal(midStore.tasks[0].aiStatus, 'summarizing');
  assert.equal(midStore.tasks[0].transcriptionAutoRetryCount, 1);

  // 触发同步停机保护（如 before-quit）：无须等待异步子进程回调，当场磁盘必须已同步退还计数
  if (typeof engine1.prepareForShutdown === 'function') {
    engine1.prepareForShutdown();
  }
  cleanupActiveTranscribeJobs();

  const immediateDiskTask = new PocketStore(root, { envConfig }).tasks[0];
  assert.equal(immediateDiskTask.aiStatus, 'summarizing');
  assert.equal(immediateDiskTask.transcriptionAutoRetryCount, undefined, 'before-quit 同步阶段必须立即退还启动补试计数落盘');

  // 模拟退出窗口期最后几毫秒，无痕嗅探窗口销毁返回了普通失败结果（非 TRANSCRIPTION_ABORTED_BY_SHUTDOWN 异常）
  resolveWithLateFailure({
    transcript: '',
    reason: '未能解析到该视频的媒体播放流',
    errorCode: 'VIDEO_MEDIA_RESOLVE_FAILED',
    retryable: true
  });
  await new Promise((r) => setTimeout(r, 30));

  resetTranscriberShutdownState();
  const afterLateCallbackStore = new PocketStore(root, { envConfig });
  const savedTask = afterLateCallbackStore.tasks[0];
  assert.equal(savedTask.aiStatus, 'summarizing', '停机窗口期的残余异步回调严禁将已保护的任务反写成 error');
  assert.equal(savedTask.transcriptionAutoRetryCount, undefined);
});

test('4. 非退出停机的子进程意外崩溃：记录退出码与最后一步进度，并允许单次自动补试', async () => {
  const proc = createFakeProcess();
  const pending = monitorTranscriptionProcess({ proc });
  proc.stderr.emit('data', Buffer.from('PROGRESS:正在识别视频人声（已完成 3/8 段）…\n', 'utf8'));
  proc.emit('close', 137, null);

  let caught = null;
  try {
    await pending;
  } catch (err) {
    caught = err;
  }
  assert.equal(caught?.code, 'TRANSCRIPTION_PROCESS_CRASHED');
  assert.equal(caught?.retryable, true);
  assert.match(caught?.message || '', /退出码 137/);
  assert.match(caught?.message || '', /已完成 3\/8 段/);

  const ids = selectStartupRetryTaskIds([{
    id: 'crashed-1',
    kind: 'video',
    done: false,
    transcript: '',
    aiStatus: 'error',
    transcriptionErrorCode: 'TRANSCRIPTION_PROCESS_CRASHED',
    transcriptionAutoRetryCount: 0
  }], { autoSummarize: true, hasAsrKey: true, isolated: false, readOnly: false });
  assert.deepEqual(ids, ['crashed-1']);
});

test('5. 逐字稿先行持久化落盘：大模型总结阶段断网报错不丢文稿，下次重试 0 次重听视频', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-transcript-first-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const envConfig = { envMode: 'test', isolated: true, dataDir: root, dataReadOnly: false };
  const store = new PocketStore(root, { envConfig });
  store.tasks = [{
    id: 'long-lecture',
    kind: 'video',
    title: '两小时公开课',
    videoUrl: 'https://www.douyin.com/video/7900000000000000001',
    aiStatus: 'summarizing',
    done: false,
    createdAt: Date.now()
  }];
  store.persistTasks();

  let transcribeCalls = 0;
  let shouldFailLlm = true;
  const longText = '这是一堂两小时深度课程的完整语音逐字稿，包含了系统工程治理的全部核心方法论与实践数据。';

  const engine = new PocketAiEngine({
    store,
    envConfig,
    mockTranscriber: async () => {
      transcribeCalls++;
      return {
        videoId: '7900000000000000001',
        title: '两小时公开课',
        author: '@工程讲师',
        durationSec: 7200,
        transcript: longText
      };
    },
    mockLlmCompleter: async () => {
      if (shouldFailLlm) {
        throw new Error('模拟大模型网络连接闪断');
      }
      return {
        modelUsedLabel: 'mock/llm',
        rawOutput: JSON.stringify({
          title: '两小时工程公开课精要',
          category: '工程治理',
          summary: '完整提炼了两小时公开课的核心结论。',
          points: ['要点一', '要点二', '要点三']
        })
      };
    }
  });

  engine.enqueueSummarize(['long-lecture'], { deep: false });
  await new Promise((r) => setTimeout(r, 40));

  const afterFail = new PocketStore(root, { envConfig }).tasks[0];
  assert.equal(transcribeCalls, 1);
  assert.equal(afterFail.aiStatus, 'error');
  assert.equal(afterFail.transcript, longText, '大模型报错后，已转写出的逐字稿必须已保存在磁盘中');
  assert.equal(afterFail.durationSec, 7200);

  shouldFailLlm = false;
  engine.enqueueSummarize(['long-lecture'], { deep: true });
  await new Promise((r) => setTimeout(r, 40));

  const afterRecover = new PocketStore(root, { envConfig }).tasks[0];
  assert.equal(transcribeCalls, 1, '已有落盘逐字稿时严禁重复下载和转写视频');
  assert.equal(afterRecover.aiStatus, 'ready');
  assert.equal(afterRecover.summary, '完整提炼了两小时公开课的核心结论。');
});

test('6. 超长逐字稿（>6 万字）自动分段提炼再汇总，开头与 7 万字结尾的独有结论均不丢失', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-chunked-summary-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const envConfig = { envMode: 'test', isolated: true, dataDir: root, dataReadOnly: false };
  const store = new PocketStore(root, { envConfig });

  const headMarker = '【开篇独有锚点：确定性约束优先于文字叮嘱】';
  const fillerSentence = '中间章节详细展开了编译缓存加速、分层测试隔离以及独立工作树并行的具体工程实践案例。';
  const middleFiller = fillerSentence.repeat(1750);
  const tailMarker = '【收尾7万字处终极锚点：盲测消融实验清退冗余文档】';
  const hugeTranscript = `${headMarker}。${middleFiller}${tailMarker}。`;
  assert.ok(hugeTranscript.length > TRANSCRIPTION_POLICY.directSummaryMaxChars + 10000);

  const chunks = splitTranscriptIntoChunks(hugeTranscript, TRANSCRIPTION_POLICY.chunkSummaryTargetChars);
  assert.ok(chunks.length >= 3, `应至少切分为 3 段，实际 ${chunks.length} 段`);
  assert.ok(chunks[0].includes(headMarker));
  assert.ok(chunks[chunks.length - 1].includes(tailMarker));

  store.tasks = [{
    id: 'huge-talk',
    kind: 'video',
    title: '超长技术峰会全程实录',
    videoUrl: 'https://www.douyin.com/video/7900000000000000002',
    aiStatus: 'summarizing',
    done: false,
    createdAt: Date.now()
  }];
  store.persistTasks();

  const llmCalls = [];
  const engine = new PocketAiEngine({
    store,
    envConfig,
    mockTranscriber: async () => ({
      videoId: '7900000000000000002',
      title: '超长技术峰会全程实录',
      author: '@架构师',
      durationSec: 12600,
      transcript: hugeTranscript
    }),
    mockLlmCompleter: async (req) => {
      llmCalls.push(req);
      if (req.phase === 'chunk') {
        const keep = [];
        if (req.userPromptText.includes(headMarker)) keep.push(headMarker);
        if (req.userPromptText.includes(tailMarker)) keep.push(tailMarker);
        return {
          modelUsedLabel: 'mock/chunk',
          rawOutput: keep.length ? keep.join(' + ') : `第${req.chunkIndex + 1}段常规论点摘要`
        };
      }
      return {
        modelUsedLabel: 'mock/final',
        rawOutput: JSON.stringify({
          title: '超长峰会全篇总结',
          category: '工程架构',
          summary: '完整覆盖开篇与收尾核心结论。',
          points: ['开篇：确定性约束', '中段：测试与并行', '收尾：盲测消融']
        })
      };
    }
  });

  await engine.summarizeOneTask('huge-talk', { deep: false });
  const chunkPhaseCalls = llmCalls.filter((c) => c.phase === 'chunk');
  const finalPhaseCalls = llmCalls.filter((c) => c.phase === 'final');
  assert.equal(chunkPhaseCalls.length, chunks.length);
  assert.equal(finalPhaseCalls.length, 1);
  assert.ok(finalPhaseCalls[0].userPromptText.includes(headMarker), '最终汇总输入必须保留开篇核心信息');
  assert.ok(finalPhaseCalls[0].userPromptText.includes(tailMarker), '最终汇总输入必须保留 7 万字结尾处核心信息');
});

test('7. Python 转写脚本真实沙盒校验：统一策略默认值与显式覆盖、动态切片超时、磁盘/大文件保护及双候选流断流重下 attempt 协议', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-py-policy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pyEnv = childEnvironment(root);

  const bootstrap = String.raw`
import json
import os
import runpy
import shutil
import subprocess
import sys
import types
from collections import namedtuple

mode = sys.argv[2]
script_path = sys.argv[1]

DiskUsage = namedtuple("DiskUsage", ["total", "used", "free"])
if mode == "low_disk":
    shutil.disk_usage = lambda _p: DiskUsage(100 * 1024**3, 99 * 1024**3, int(1.2 * 1024**3))
else:
    shutil.disk_usage = lambda _p: DiskUsage(500 * 1024**3, 200 * 1024**3, int(80 * 1024**3))

class FakeResp:
    def __init__(self, status_code=200, text="", headers=None, chunks=None, fail_after_chunks=None):
        self.status_code = status_code
        self.text = text
        self.headers = headers or {}
        self._chunks = chunks or []
        self._fail_after = fail_after_chunks
        self.cookies = {"ttwid": ""}
        self.url = "https://www.iesdouyin.com/share/video/7999999999999999999/"
    def raise_for_status(self):
        pass
    def json(self):
        return {"text": "两小时视频片段识别文本"}
    def iter_content(self, chunk_size=131072):
        for idx, c in enumerate(self._chunks):
            if self._fail_after is not None and idx >= self._fail_after:
                raise ConnectionError("first stream dropped mid-download")
            yield c
    def __enter__(self):
        return self
    def __exit__(self, *args):
        return False

play_url = "https://media.invalid/course.mp4?ratio=720p" if mode == "fallback_stream" else "https://media.invalid/course.mp4"
router = {
    "loaderData": {
        "video_(id)/page": {
            "videoInfoRes": {
                "item_list": [{
                    "desc": "两小时完整课程",
                    "author": {"nickname": "讲师"},
                    "video": {
                        "duration": 7200000,
                        "play_addr": {"url_list": [play_url]}
                    }
                }]
            }
        }
    }
}

stream_calls = []
def fake_get(url, **kwargs):
    if "/share/video/" in url:
        return FakeResp(text="<script>window._ROUTER_DATA = " + json.dumps(router) + "</script>")
    stream_calls.append(url)
    if mode == "too_large":
        return FakeResp(headers={"Content-Length": str(int(2.2 * 1024**3))}, chunks=[b"x" * 8192])
    if mode == "fallback_stream":
        mb_chunk = b"v" * (1024 * 1024)
        if len(stream_calls) == 1:
            return FakeResp(headers={"Content-Length": str(50 * 1024 * 1024)}, chunks=[mb_chunk] * 15, fail_after_chunks=12)
        return FakeResp(headers={"Content-Length": str(20 * 1024 * 1024)}, chunks=[mb_chunk] * 12)
    return FakeResp(headers={"Content-Length": "16384"}, chunks=[b"v" * 8192, b"v" * 8192])

req_mod = types.ModuleType("requests")
req_mod.get = fake_get
req_mod.post = lambda *_a, **_kw: FakeResp()
req_mod.RequestException = RuntimeError
req_mod.Timeout = TimeoutError
req_mod.ConnectionError = ConnectionError
req_mod.HTTPError = RuntimeError
sys.modules["requests"] = req_mod

ff_mod = types.ModuleType("imageio_ffmpeg")
ff_mod.get_ffmpeg_exe = lambda: "fake-ffmpeg"
sys.modules["imageio_ffmpeg"] = ff_mod

captured = {}
class FakePopen:
    def __init__(self, cmd, **kwargs):
        captured["cmd"] = cmd
        self.returncode = 0
        out_pattern = cmd[-1]
        seg1 = out_pattern.replace("%03d", "000")
        with open(seg1, "wb") as f:
            f.write(b"a" * 2048)
    def poll(self):
        return 0
    def communicate(self, timeout=None):
        captured["timeout"] = timeout
        return (b"", b"")
subprocess.Popen = FakePopen

sys.argv = [script_path]
runpy.run_path(script_path, run_name="__main__")
if captured:
    sys.stderr.write("CAPTURED_FFMPEG:" + json.dumps(captured) + "\n")
`;

  const runMode = (mode, { scriptPath = PYTHON_SCRIPT, policy } = { policy: TRANSCRIPTION_POLICY }) => {
    const res = childProcess.spawnSync('python', [
      '-I', '-S', '-B', '-X', 'utf8', '-c', bootstrap, scriptPath, mode
    ], {
      cwd: root,
      env: pyEnv,
      input: JSON.stringify({
        shareUrl: 'https://www.douyin.com/video/7999999999999999999',
        apiKey: 'sk-offline-fixture',
        workDir: path.join(root, `work-${mode}`),
        policy
      }),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000
    });
    if (res.error) throw res.error;
    assert.equal(res.status, 0, res.stderr);
    const outJson = JSON.parse(res.stdout.trim().split(/\r?\n/).at(-1));
    return { outJson, stderr: res.stderr };
  };

  // 7a. 磁盘空余不足 2GB 显式阻断
  const lowDisk = runMode('low_disk');
  assert.equal(lowDisk.outJson.ok, false);
  assert.equal(lowDisk.outJson.errorCode, 'TRANSCRIPTION_DISK_SPACE_LOW');
  assert.equal(lowDisk.outJson.retryable, false);

  // 7b. 视频流超过 1.5GB 显式阻断
  const tooLarge = runMode('too_large');
  assert.equal(tooLarge.outJson.ok, false);
  assert.equal(tooLarge.outJson.errorCode, 'VIDEO_STREAM_TOO_LARGE');
  assert.equal(tooLarge.outJson.retryable, false);

  // 7c. 正常 2 小时（7200 秒）视频：FFmpeg 参数无 -t 5400 截断，超时按 120 分钟线性派生为 720 秒
  const normalLong = runMode('normal_2h');
  assert.equal(normalLong.outJson.ok, true);
  assert.equal(normalLong.outJson.durationSec, 7200);
  const capMatch = normalLong.stderr.match(/CAPTURED_FFMPEG:(\{.+\})/);
  assert.ok(capMatch, '应捕获到 FFmpeg 调用参数');
  const ffmpegInfo = JSON.parse(capMatch[1]);
  assert.ok(!ffmpegInfo.cmd.includes('-t'), 'FFmpeg 命令不应再含 -t 90 分钟音频截断参数');
  assert.ok(!ffmpegInfo.cmd.includes('5400'), 'FFmpeg 命令不应再含硬编码 5400 秒');
  assert.equal(ffmpegInfo.timeout, 240 + 120 * 4);

  // 7d. Python 独立调用缺少 policy 时也必须读取同目录统一策略，显式 policy 仍可覆盖
  const policyDir = path.join(root, 'policy-source');
  fs.mkdirSync(policyDir);
  const copiedPython = path.join(policyDir, 'transcribe-audio.py');
  fs.copyFileSync(PYTHON_SCRIPT, copiedPython);
  fs.writeFileSync(path.join(policyDir, 'transcription-policy.json'), JSON.stringify({
    ...TRANSCRIPTION_POLICY,
    segmentSeconds: 37,
    ffmpegBaseTimeoutSec: 321,
    ffmpegPerMinuteTimeoutSec: 7
  }), 'utf8');

  const defaultPolicyRun = runMode('default_json_policy', { scriptPath: copiedPython });
  assert.equal(defaultPolicyRun.outJson.ok, true);
  const defaultPolicyInfo = JSON.parse(
    defaultPolicyRun.stderr.match(/CAPTURED_FFMPEG:(\{.+\})/)[1]
  );
  assert.equal(
    defaultPolicyInfo.cmd[defaultPolicyInfo.cmd.indexOf('-segment_time') + 1],
    '37',
    'stdin 未传 policy 时，Python 切片时长必须读取同目录统一策略文件'
  );
  assert.equal(
    defaultPolicyInfo.timeout,
    321 + 120 * 7,
    'stdin 未传 policy 时，Python FFmpeg 超时必须读取同目录统一策略文件'
  );

  const explicitPolicyRun = runMode('explicit_policy_override', {
    scriptPath: copiedPython,
    policy: {
      ...TRANSCRIPTION_POLICY,
      segmentSeconds: 41,
      ffmpegBaseTimeoutSec: 300,
      ffmpegPerMinuteTimeoutSec: 5
    }
  });
  assert.equal(explicitPolicyRun.outJson.ok, true);
  const explicitPolicyInfo = JSON.parse(
    explicitPolicyRun.stderr.match(/CAPTURED_FFMPEG:(\{.+\})/)[1]
  );
  assert.equal(
    explicitPolicyInfo.cmd[explicitPolicyInfo.cmd.indexOf('-segment_time') + 1],
    '41',
    'stdin 显式 policy 必须覆盖统一策略文件中的切片时长'
  );
  assert.equal(
    explicitPolicyInfo.timeout,
    300 + 120 * 5,
    'stdin 显式 policy 必须覆盖统一策略文件中的 FFmpeg 超时'
  );

  // 7e. 双候选播放流（360p 流中途 12 MiB 断流 -> 自动切回原流从 0 重下）：必须依次发出 attempt=1 与 attempt=2 元数据
  const fallback = runMode('fallback_stream');
  assert.equal(fallback.outJson.ok, true);
  const metas = fallback.stderr
    .split(/\r?\n/)
    .filter((ln) => ln.startsWith('PROGRESS_META:'))
    .map((ln) => JSON.parse(ln.slice('PROGRESS_META:'.length)));
  const attempts = metas.filter((m) => m.kind === 'download_attempt').map((m) => m.attempt);
  assert.deepEqual(attempts, [1, 2], '双候选流回退时 Python 必须依次发出 attempt=1 与 attempt=2 的流切换通知');
  const dlAdvances1 = metas.filter((m) => m.kind === 'advance' && m.phase === 'download' && m.attempt === 1);
  const dlAdvances2 = metas.filter((m) => m.kind === 'advance' && m.phase === 'download' && m.attempt === 2);
  assert.ok(dlAdvances1.length >= 2, '第一候选流断流前应已上报带 attempt=1 的下载字节进度');
  assert.ok(dlAdvances2.length >= 2, '第二候选流重下时应上报带 attempt=2 的下载字节进度');
});

test('8. 慢下载与候选流回退看门狗：未知时长 800 MiB 慢下载顺延总上限，第二地址从零重下重置峰值且空连接不刷活', async () => {
  // 8a. 视频时长未知（durationSec=0），800 MiB 文件以 1 MiB/s 持续下载 800 秒（跨越 720 秒初始上限）
  const clockA = new FakeClock();
  const procA = createFakeProcess();
  let dlExtensions = 0;
  const pendingA = monitorTranscriptionProcess({
    proc: procA,
    clock: clockA,
    onTimeout: () => procA.kill(),
    onDeadlineExtended: () => { dlExtensions++; }
  });

  procA.stderr.emit('data', Buffer.from('PROGRESS_META:{"kind":"download_attempt","attempt":1}\n', 'utf8'));
  const totalBytes = 800 * 1024 * 1024;
  const stepBytes = 5 * 1024 * 1024;
  for (let bytes = stepBytes; bytes <= totalBytes; bytes += stepBytes) {
    clockA.advance(5000); // 1 MiB/s -> 每 5 秒增长 5 MiB，总计 160 * 5s = 800 秒 > 720 秒
    procA.stderr.emit(
      'data',
      Buffer.from(`PROGRESS_META:{"kind":"advance","phase":"download","attempt":1,"bytes":${bytes}}\n`, 'utf8')
    );
  }
  assert.equal(clockA.now, 800000, '下载完成时刻已达 800 秒（超过 720 秒初始硬上限）');
  assert.ok(dlExtensions > 0, '未知时长持续字节下载必须在跨越 12 分钟前顺延总时限');

  procA.stderr.emit('data', Buffer.from(`PROGRESS_META:{"kind":"advance","phase":"ffmpeg","bytes":${totalBytes}}\n`, 'utf8'));
  clockA.advance(45000);
  procA.stderr.emit('data', Buffer.from('PROGRESS_META:{"kind":"segments","totalSegments":10,"durationSec":0}\n', 'utf8'));
  for (let done = 1; done <= 10; done++) {
    clockA.advance(15000);
    procA.stderr.emit('data', Buffer.from(`PROGRESS_META:{"kind":"advance","phase":"asr","doneSegments":${done},"totalSegments":10}\n`, 'utf8'));
  }
  procA.stdout.emit('data', Buffer.from('{"ok":true,"text":"800MiB未知时长慢下载完整逐字稿"}\n', 'utf8'));
  procA.emit('close', 0, null);
  const resA = await pendingA;
  assert.equal(resA.ok, true);
  assert.equal(procA.killCount, 0);

  // 8b. 第一地址下到 100 MiB 后断开，第二地址从零开始每 25 秒收 5 MiB 持续 250 秒（> 180s 且累计 50 MiB < 100 MiB）
  const clockB = new FakeClock();
  const procB = createFakeProcess();
  const pendingB = monitorTranscriptionProcess({
    proc: procB,
    clock: clockB,
    onTimeout: () => procB.kill()
  });

  procB.stderr.emit('data', Buffer.from('PROGRESS_META:{"kind":"download_attempt","attempt":1}\n', 'utf8'));
  clockB.advance(15000);
  procB.stderr.emit('data', Buffer.from(`PROGRESS_META:{"kind":"advance","phase":"download","attempt":1,"bytes":${100 * 1024 * 1024}}\n`, 'utf8'));
  clockB.advance(10000);
  // 第一地址断流，切换第二地址从 0 重新开始
  procB.stderr.emit('data', Buffer.from('PROGRESS_META:{"kind":"download_attempt","attempt":2}\n', 'utf8'));
  for (let step = 1; step <= 10; step++) {
    clockB.advance(25000); // 共推进 250 秒 > 180 秒步进窗口
    const curBytes = step * 5 * 1024 * 1024; // 5 MiB .. 50 MiB（全程低于第一地址的 100 MiB 峰值）
    procB.stderr.emit(
      'data',
      Buffer.from(`PROGRESS_META:{"kind":"advance","phase":"download","attempt":2,"bytes":${curBytes}}\n`, 'utf8')
    );
  }
  procB.stderr.emit('data', Buffer.from('PROGRESS_META:{"kind":"segments","totalSegments":1,"durationSec":120}\n', 'utf8'));
  clockB.advance(5000);
  procB.stderr.emit('data', Buffer.from('PROGRESS_META:{"kind":"advance","phase":"asr","doneSegments":1,"totalSegments":1}\n', 'utf8'));
  procB.stdout.emit('data', Buffer.from('{"ok":true,"text":"第二候选地址回退成功文稿"}\n', 'utf8'));
  procB.emit('close', 0, null);
  const resB = await pendingB;
  assert.equal(resB.ok, true);
  assert.equal(procB.killCount, 0);

  // 8c. 负向保护：连续切换 5 个坏地址但均无任何字节进账（只有 download_attempt 和普通心跳），满 180 秒必须准时熔断
  const clockC = new FakeClock();
  const procC = createFakeProcess();
  const pendingC = monitorTranscriptionProcess({
    proc: procC,
    clock: clockC,
    onTimeout: () => procC.kill()
  });
  procC.stderr.emit('data', Buffer.from('PROGRESS_META:{"kind":"download_attempt","attempt":1}\n', 'utf8'));
  for (let attempt = 2; attempt <= 5; attempt++) {
    clockC.advance(40000);
    procC.stderr.emit('data', Buffer.from(`PROGRESS:正在尝试备用线路 ${attempt}…\nPROGRESS_META:{"kind":"download_attempt","attempt":${attempt}}\n`, 'utf8'));
  }
  clockC.advance(20000); // 4 * 40s + 20s = 180s
  await assert.rejects(
    pendingC,
    (err) => err?.code === 'TRANSCRIPTION_STALL_TIMEOUT' && err?.retryable === true
  );
  assert.equal(procC.killCount, 1);
});

test('9. 真实跨进程退出停机与重开恢复：before-quit 同步落盘退还补试计数（零 setTimeout 等待异步 taskkill）', async (t) => {
  // 静态契约核验：main.js 的 before-quit 必须在 cleanupActiveTranscribeJobs() 之前同步调用 aiEngine.prepareForShutdown()
  const mainSource = fs.readFileSync(MAIN_JS_PATH, 'utf8');
  const beforeQuitMatch = mainSource.match(/app\.on\('before-quit',\s*\(\)\s*=>\s*\{([\s\S]*?)\n\}\);/);
  assert.ok(beforeQuitMatch, 'main.js 必须注册 before-quit 处理器');
  const body = beforeQuitMatch[1];
  const idxPrepare = body.indexOf('aiEngine.prepareForShutdown()');
  const idxCleanup = body.indexOf('cleanupActiveTranscribeJobs()');
  assert.ok(idxPrepare !== -1, 'main.js before-quit 必须同步调用 aiEngine.prepareForShutdown()');
  assert.ok(idxCleanup !== -1 && idxPrepare < idxCleanup, 'prepareForShutdown() 必须在 cleanupActiveTranscribeJobs() 之前同步执行');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-real-quit-'));
  const dataDir = path.join(root, 'data');
  const subEnv = childEnvironment(root);
  let leakedPyPid = 0;

  t.after(() => {
    if (leakedPyPid > 0) {
      try { process.kill(leakedPyPid); } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 独立子进程 1：启动真实 PocketStore + PocketAiEngine + 真实睡眠 Python 子进程，收到 QUIT 后立即同步执行停机清理并 process.exit(0)
  const worker1Code = `
    'use strict';
    require('../scripts/test-sandbox').assertTestSandbox();
    const { spawn } = require('node:child_process');
    const { PocketStore } = require('../src/main/store');
    const { PocketAiEngine } = require('../src/main/ai-engine');
    const { monitorTranscriptionProcess, cleanupActiveTranscribeJobs } = require('../src/main/video-transcriber');
    const { selectStartupRetryTaskIds } = require('../src/main/transcription-retry');

    const dataDir = process.argv[1];
    const envConfig = { envMode: 'test', isolated: true, dataDir, dataReadOnly: false };
    const store = new PocketStore(dataDir, { envConfig });
    store.tasks = [{
      id: 'real-quit-video',
      kind: 'video',
      title: '真实跨进程退出补试保护验证',
      videoUrl: 'https://www.iesdouyin.com/share/video/7710812371819711782/',
      aiStatus: 'error',
      transcriptionErrorCode: 'TRANSCRIPTION_IDLE_TIMEOUT',
      note: { text: '我的重要学习笔记绝不能丢' },
      done: false,
      createdAt: Date.now()
    }];
    store.persistTasks();

    const engine = new PocketAiEngine({
      store,
      envConfig,
      mockTranscriber: () => new Promise((resolve, reject) => {
        const py = spawn('python', [
          '-I', '-S', '-B', '-X', 'utf8', '-c',
          'import sys, time; sys.stderr.write("PROGRESS:真实子进程拉取音轨中..." + chr(10)); sys.stderr.flush(); time.sleep(30)'
        ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        monitorTranscriptionProcess({
          proc: py,
          onStep: (msg) => {
            if (msg.includes('拉取音轨中')) {
              process.stdout.write('IN_FLIGHT_READY:' + py.pid + '\\n');
            }
          }
        }).then(resolve, reject);
      })
    });

    const retryOpts = () => ({ autoSummarize: true, hasAsrKey: true, isolated: false, readOnly: false });
    const ids = selectStartupRetryTaskIds(store.tasks, retryOpts());
    engine.enqueueSummarize(ids, { startupRetry: retryOpts });

    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      if (String(chunk).includes('QUIT')) {
        if (typeof engine.prepareForShutdown === 'function') {
          engine.prepareForShutdown();
        }
        cleanupActiveTranscribeJobs();
        // 零延迟立即终结主进程，完全不给异步 taskkill 或 Promise.catch 留任何额外事件循环等待
        process.exit(0);
      }
    });
  `;

  const worker1Exit = await new Promise((resolve, reject) => {
    const child = childProcess.spawn(process.execPath, ['-e', worker1Code, dataDir], {
      cwd: __dirname,
      env: subEnv,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let out = '';
    let err = '';
    let sentQuit = false;
    const guardTimer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`worker1 timed out. out=${out} err=${err}`));
    }, 10000);

    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
      const m = out.match(/IN_FLIGHT_READY:(\d+)/);
      if (m && !sentQuit) {
        sentQuit = true;
        leakedPyPid = Number(m[1]);
        try {
          const midTasks = JSON.parse(fs.readFileSync(path.join(dataDir, 'tasks.json'), 'utf8'));
          assert.equal(midTasks[0].aiStatus, 'summarizing');
          assert.equal(midTasks[0].transcriptionAutoRetryCount, 1);
          child.stdin.write('QUIT\n');
        } catch (assertErr) {
          clearTimeout(guardTimer);
          try { child.kill(); } catch {}
          reject(assertErr);
        }
      }
    });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.once('exit', (code) => {
      clearTimeout(guardTimer);
      if (leakedPyPid > 0) {
        try { process.kill(leakedPyPid); } catch {}
        leakedPyPid = 0;
      }
      resolve({ code, out, err });
    });
    child.once('error', (e) => {
      clearTimeout(guardTimer);
      reject(e);
    });
  });

  if (leakedPyPid > 0) {
    try { process.kill(leakedPyPid); } catch {}
    leakedPyPid = 0;
  }
  assert.equal(worker1Exit.code, 0, worker1Exit.err);

  // 子进程 1 已彻底退出：直接检查磁盘 tasks.json
  const diskTasksAfterQuit = JSON.parse(fs.readFileSync(path.join(dataDir, 'tasks.json'), 'utf8'));
  assert.equal(diskTasksAfterQuit.length, 1);
  assert.equal(diskTasksAfterQuit[0].aiStatus, 'summarizing', '退出后磁盘状态应保持 summarizing');
  assert.equal(
    diskTasksAfterQuit[0].transcriptionAutoRetryCount,
    undefined,
    '真实进程立即退出前必须已将唯一一次启动补试计数同步退还清零落盘'
  );
  assert.equal(diskTasksAfterQuit[0].note?.text, '我的重要学习笔记绝不能丢');

  // 独立子进程 2：模拟用户重新打开软件，验证任务能被自动启动补试选中并跑通至 ready 落盘
  const worker2Code = `
    'use strict';
    require('../scripts/test-sandbox').assertTestSandbox();
    const assert = require('node:assert/strict');
    const { PocketStore } = require('../src/main/store');
    const { PocketAiEngine } = require('../src/main/ai-engine');
    const { selectStartupRetryTaskIds } = require('../src/main/transcription-retry');

    (async () => {
      const dataDir = process.argv[1];
      const envConfig = { envMode: 'test', isolated: true, dataDir, dataReadOnly: false };
      const store = new PocketStore(dataDir, { envConfig });
      const retryOpts = () => ({ autoSummarize: true, hasAsrKey: true, isolated: false, readOnly: false });
      const ids = selectStartupRetryTaskIds(store.tasks, retryOpts());
      assert.deepEqual(ids, ['real-quit-video'], '重启后必须成功选中上次因退出中断的任务');

      const engine = new PocketAiEngine({
        store,
        envConfig,
        mockTranscriber: async () => ({
          videoId: '7710812371819711782',
          title: '真实跨进程退出补试保护验证',
          author: '@王不响',
          durationSec: 400,
          transcript: '跨进程真实退出重开后成功恢复转写，完整保留用户原有笔记与唯一补试额度。'
        })
      });
      engine.enqueueSummarize(ids, { startupRetry: retryOpts });
      await new Promise((r) => setTimeout(r, 60));
      const reopened = new PocketStore(dataDir, { envConfig }).tasks[0];
      assert.equal(reopened.aiStatus, 'ready');
      assert.equal(reopened.note.text, '我的重要学习笔记绝不能丢');
      assert.ok(reopened.transcript.includes('成功恢复转写'));
      process.stdout.write('WORKER2_RESUME_OK\\n');
    })().catch((e) => {
      console.error(e);
      process.exit(1);
    });
  `;

  const res2 = childProcess.spawnSync(process.execPath, ['-e', worker2Code, dataDir], {
    cwd: __dirname,
    env: subEnv,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000
  });
  if (res2.error) throw res2.error;
  assert.equal(res2.status, 0, res2.stderr);
  assert.match(res2.stdout, /WORKER2_RESUME_OK/);
});

test('10. 大模型 HTTP 200 空返回与残缺分段严格拦截：禁止沿用旧占位摘要/旧报错假标 ready，且完好保留已落盘逐字稿', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-empty-llm-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const envConfig = { envMode: 'test', isolated: true, dataDir: root, dataReadOnly: false };
  const store = new PocketStore(root, { envConfig });

  const savedTranscriptA = '这是一段已经耗费算力提取成功的真实口播逐字稿，大模型返回空字符串时绝不能丢失它。';
  const filler = '分布式工程治理要求对每一个外部接口返回状态做严格非空与结构校验，绝不把空响应混同于成功。';
  const hugeTranscriptB = `【首段锚点】${filler.repeat(1650)}【尾段锚点】`;
  assert.ok(hugeTranscriptB.length > TRANSCRIPTION_POLICY.directSummaryMaxChars + 5000);

  store.tasks = [
    {
      id: 'empty-direct-1',
      kind: 'video',
      title: '直出空响应测试视频',
      videoUrl: 'https://www.douyin.com/video/7910000000000000001',
      summary: '正在调用内部 AI 引擎解析并展开总结要点…',
      points: ['旧残留占位要点'],
      aiStatus: 'summarizing',
      done: false,
      createdAt: Date.now()
    },
    {
      id: 'empty-json-summary-2',
      kind: 'video',
      title: 'JSON空摘要字段测试视频',
      videoUrl: 'https://www.douyin.com/video/7910000000000000002',
      summary: 'AI 总结暂未完成：上次遗留的旧错误提示文本',
      points: [],
      aiStatus: 'error',
      done: false,
      createdAt: Date.now()
    },
    {
      id: 'empty-middle-chunk-3',
      kind: 'video',
      title: '超长分段中间空响应测试视频',
      videoUrl: 'https://www.douyin.com/video/7910000000000000003',
      summary: '正在调用内部 AI 引擎解析并展开总结要点…',
      aiStatus: 'summarizing',
      done: false,
      createdAt: Date.now()
    }
  ];
  store.persistTasks();

  let llmMode = 'empty_raw';
  let finalCalledForChunk3 = false;
  const engine = new PocketAiEngine({
    store,
    envConfig,
    mockTranscriber: async (url) => {
      if (url.endsWith('0003')) {
        return {
          videoId: '7910000000000000003',
          title: '超长分段中间空响应测试视频',
          durationSec: 10800,
          transcript: hugeTranscriptB
        };
      }
      return {
        videoId: url.slice(-19),
        title: '测试视频',
        durationSec: 360,
        transcript: savedTranscriptA
      };
    },
    mockLlmCompleter: async (req) => {
      if (req.taskId === 'empty-direct-1' && llmMode === 'empty_raw') {
        // 模拟 HTTP 200 但流或接口返回空文本 ""
        return { modelUsedLabel: 'mock/empty', rawOutput: '   ' };
      }
      if (req.taskId === 'empty-json-summary-2') {
        // 模拟 HTTP 200 返回了 JSON 外壳但 summary 为空白
        return { modelUsedLabel: 'mock/empty-field', rawOutput: JSON.stringify({ title: '只有标题', summary: '  ', points: [] }) };
      }
      if (req.taskId === 'empty-middle-chunk-3') {
        if (req.phase === 'chunk') {
          if (req.chunkIndex === 1) {
            // 中间第 2 段 HTTP 200 返回空字符串
            return { modelUsedLabel: 'mock/chunk', rawOutput: '' };
          }
          return { modelUsedLabel: 'mock/chunk', rawOutput: `第${req.chunkIndex + 1}段有效提炼要点` };
        }
        finalCalledForChunk3 = true;
        return {
          modelUsedLabel: 'mock/final',
          rawOutput: JSON.stringify({ title: '残缺汇总', summary: '漏掉中间一段的假成功摘要', points: ['要点'] })
        };
      }
      return {
        modelUsedLabel: 'mock/ok',
        rawOutput: JSON.stringify({ title: '修复后正常标题', summary: '真正有效的新生成结构化摘要。', points: ['真实要点1'] })
      };
    }
  });

  // 10a. 单次直出返回空字符串 "" -> 必须落为 error，绝不能保留旧占位 summary 并假标 ready
  engine.enqueueSummarize(['empty-direct-1'], { deep: false });
  await new Promise((r) => setTimeout(r, 40));
  const t1 = new PocketStore(root, { envConfig }).tasks.find((x) => x.id === 'empty-direct-1');
  assert.equal(t1.aiStatus, 'error', '大模型返回空字符串时严禁标记为 ready');
  assert.equal(t1.transcript, savedTranscriptA, '大模型返回空报错后必须保留已先行落盘的逐字稿');
  assert.notEqual(t1.summary, '正在调用内部 AI 引擎解析并展开总结要点…');

  // 10b. 返回 JSON 但 summary 字段为空 -> 必须落为 error，绝不能沿用旧报错文案假标 ready
  engine.enqueueSummarize(['empty-json-summary-2'], { deep: true });
  await new Promise((r) => setTimeout(r, 40));
  const t2 = new PocketStore(root, { envConfig }).tasks.find((x) => x.id === 'empty-json-summary-2');
  assert.equal(t2.aiStatus, 'error', 'JSON 中 summary 为空时严禁沿用旧 task.summary 假标 ready');
  assert.equal(t2.transcript, savedTranscriptA);

  // 10c. >6 万字分段阅读时中间第 2 段返回空字符串 -> 必须当场中止落为 error，禁止继续请求 final 汇总假标 ready
  engine.enqueueSummarize(['empty-middle-chunk-3'], { deep: false });
  await new Promise((r) => setTimeout(r, 50));
  const t3 = new PocketStore(root, { envConfig }).tasks.find((x) => x.id === 'empty-middle-chunk-3');
  assert.equal(finalCalledForChunk3, false, '中间分段为空时必须立即中止，不得带着残缺分段进入最终汇总');
  assert.equal(t3.aiStatus, 'error', '中间分段返回空内容时严禁标记为 ready');
  assert.equal(t3.transcript, hugeTranscriptB, '7 万字超长逐字稿必须已在磁盘完好保存');
});

test('11. 100 组随机恶劣时序属性测试（Property-Based Testing）：慢下载/多轮断流切换/跨初始预算长课 0 误杀，假活停滞 100% 熔断', async () => {
  const rng = createRng(0x20261224);
  let crossedInitialCeilingCount = 0;

  // 前 65 组：合法但极度恶劣的慢推进序列（必须 65/65 全部成功 ok: true 且 killCount === 0）
  for (let caseIdx = 0; caseIdx < 65; caseIdx++) {
    const clock = new FakeClock();
    const proc = createFakeProcess();
    let extended = 0;
    const knownDurAtStart = caseIdx % 3 === 0 ? 0 : rng.int(600, 10800);
    const totalSegments = rng.int(12, 190);
    const initialCeiling = knownDurAtStart > 0
      ? computeDynamicHardTimeoutMs({ durationSec: knownDurAtStart })
      : HARD_TIMEOUT_MS;

    const pending = monitorTranscriptionProcess({
      proc,
      clock,
      initialDurationSec: 0,
      onTimeout: () => proc.kill(),
      onDeadlineExtended: () => { extended++; }
    });

    if (knownDurAtStart > 0) {
      clock.advance(rng.int(500, 4000));
      proc.stderr.emit('data', Buffer.from(`PROGRESS_META:{"kind":"duration","durationSec":${knownDurAtStart}}\n`, 'utf8'));
    }

    // 随机 1~3 次下载候选流尝试（前几次中途断流，最后一次慢速完成，部分未知时长用例故意下载 > 750 秒跨越 12 分钟）
    const attemptsCount = rng.int(1, 3);
    for (let att = 1; att <= attemptsCount; att++) {
      proc.stderr.emit('data', Buffer.from(`PROGRESS_META:{"kind":"download_attempt","attempt":${att}}\n`, 'utf8'));
      const steps = (att === attemptsCount && knownDurAtStart === 0 && caseIdx % 2 === 0)
        ? rng.int(26, 36) // 26~36 步 * 30~40s = 780~1440s > 720s 初始上限
        : rng.int(2, 8);
      let bytes = 0;
      for (let s = 0; s < steps; s++) {
        clock.advance(rng.int(15000, 45000)); // 始终 < 180,000ms 步进窗口
        bytes += (att === 1 ? rng.int(15, 40) : rng.int(2, 6)) * 1024 * 1024;
        proc.stderr.emit(
          'data',
          Buffer.from(`PROGRESS_META:{"kind":"advance","phase":"download","attempt":${att},"bytes":${bytes}}\n`, 'utf8')
        );
      }
    }

    // FFmpeg 抽音轨阶段（期间每 30 秒普通心跳，持续 30~210 秒）
    proc.stderr.emit('data', Buffer.from(`PROGRESS_META:{"kind":"advance","phase":"ffmpeg","bytes":${120 * 1024 * 1024}}\n`, 'utf8'));
    const ffmpegBeats = rng.int(1, 7);
    for (let b = 0; b < ffmpegBeats; b++) {
      clock.advance(30000);
      proc.stderr.emit('data', Buffer.from('PROGRESS:正在剥离画面并切分人声片段（处理中）…\n', 'utf8'));
    }

    // ASR 分段慢推进阶段（部分用例每段耗时 55~95 秒，使总耗时大幅超越 initialCeiling）
    proc.stderr.emit(
      'data',
      Buffer.from(`PROGRESS_META:{"kind":"segments","totalSegments":${totalSegments},"durationSec":${knownDurAtStart}}\n`, 'utf8')
    );
    const slowAsr = caseIdx % 2 === 1;
    for (let done = 1; done <= totalSegments; done++) {
      const gap = slowAsr ? rng.int(55000, 95000) : rng.int(8000, 35000);
      clock.advance(gap);
      proc.stderr.emit(
        'data',
        Buffer.from(`PROGRESS_META:{"kind":"advance","phase":"asr","doneSegments":${done},"totalSegments":${totalSegments}}\n`, 'utf8')
      );
    }

    if (clock.now > initialCeiling) {
      crossedInitialCeilingCount++;
      assert.ok(extended > 0, `属性测试组 #${caseIdx} 总耗时超越初始上限但未记录到延期事件`);
    }

    proc.stdout.emit('data', Buffer.from(`{"ok":true,"caseIdx":${caseIdx},"text":"ok"}\n`, 'utf8'));
    proc.emit('close', 0, null);
    const res = await pending;
    assert.equal(res.ok, true, `属性测试活跃组 #${caseIdx} 不应失败`);
    assert.equal(proc.killCount, 0, `属性测试活跃组 #${caseIdx} 不应被杀进程`);
  }

  assert.ok(crossedInitialCeilingCount >= 25, `至少应有 25 组随机序列真实跨过初始动态总时限，实际 ${crossedInitialCeilingCount} 组`);

  // 后 35 组：在下载中途或 ASR 中途陷入 >= 180 秒假活停滞（只刷普通心跳或空连接切换），必须 35/35 全部准时熔断
  for (let caseIdx = 65; caseIdx < 100; caseIdx++) {
    const clock = new FakeClock();
    const proc = createFakeProcess();
    const stallInDownload = caseIdx % 2 === 0;
    const pending = monitorTranscriptionProcess({
      proc,
      clock,
      onTimeout: () => proc.kill()
    });

    if (stallInDownload) {
      proc.stderr.emit('data', Buffer.from('PROGRESS_META:{"kind":"download_attempt","attempt":1}\n', 'utf8'));
      clock.advance(10000);
      proc.stderr.emit('data', Buffer.from(`PROGRESS_META:{"kind":"advance","phase":"download","attempt":1,"bytes":${10 * 1024 * 1024}}\n`, 'utf8'));
      // 随后连续 7 次每 30 秒只发相同字节数或普通心跳（无实质字节增长），共 210 秒 >= 180 秒
      for (let i = 0; i < 7; i++) {
        clock.advance(30000);
        proc.stderr.emit(
          'data',
          Buffer.from(
            `PROGRESS:下载等待中 ${i}…\nPROGRESS_META:{"kind":"advance","phase":"download","attempt":1,"bytes":${10 * 1024 * 1024}}\n`,
            'utf8'
          )
        );
      }
    } else {
      const segs = rng.int(5, 40);
      const stuckAt = rng.int(1, segs - 1);
      proc.stderr.emit('data', Buffer.from(`PROGRESS_META:{"kind":"segments","totalSegments":${segs},"durationSec":600}\n`, 'utf8'));
      clock.advance(12000);
      proc.stderr.emit('data', Buffer.from(`PROGRESS_META:{"kind":"advance","phase":"asr","doneSegments":${stuckAt},"totalSegments":${segs}}\n`, 'utf8'));
      // 随后连续 7 次每 30 秒只发限流等待心跳和重复的 stuckAt 段数，共 210 秒 >= 180 秒
      for (let i = 0; i < 7; i++) {
        clock.advance(30000);
        proc.stderr.emit(
          'data',
          Buffer.from(
            `PROGRESS:限流重试等待中 ${i}…\nPROGRESS_META:{"kind":"advance","phase":"asr","doneSegments":${stuckAt},"totalSegments":${segs}}\n`,
            'utf8'
          )
        );
      }
    }

    await assert.rejects(
      pending,
      (err) => err?.code === 'TRANSCRIPTION_STALL_TIMEOUT' && err?.retryable === true,
      `属性测试停滞组 #${caseIdx} 必须以 TRANSCRIPTION_STALL_TIMEOUT 熔断`
    );
    assert.equal(proc.killCount, 1, `属性测试停滞组 #${caseIdx} 必须终止卡死进程`);
  }
});

async function waitForFile(filePath, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 12));
  }
  throw new Error(`等待同步信号文件超时: ${path.basename(filePath)}`);
}

async function waitForCondition(predicate, timeoutMs = 6000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 12));
  }
  throw new Error(`等待条件超时: ${label}`);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function loadSandboxedTranscriberForJobTest(sandboxRoot, inProject = false) {
  const sandboxHome = path.join(sandboxRoot, 'home');
  const sandboxTmp = path.join(sandboxRoot, 'tmp');
  const execPath = path.join(sandboxRoot, inProject ? 'release/收藏口袋' : 'portable', 'pocket.exe');
  if (inProject) {
    fs.mkdirSync(path.join(sandboxRoot, 'data'));
    fs.writeFileSync(path.join(sandboxRoot, 'data', 'tasks.json'), '[]');
  }
  fs.mkdirSync(sandboxHome, { recursive: true });
  fs.mkdirSync(sandboxTmp, { recursive: true });
  fs.mkdirSync(path.dirname(execPath), { recursive: true });

  const runtime = {
    env: { TEMP: sandboxTmp, TMP: sandboxTmp, TMPDIR: sandboxTmp },
    pid: process.pid,
    kill: (pid, signal) => { assert.equal(signal, 0); return process.kill(pid, 0); },
    execPath,
    platform: process.platform,
    versions: { electron: 'simulated' },
    type: 'browser'
  };

  const modules = {
    fs,
    path,
    crypto: require('node:crypto'),
    string_decoder: require('node:string_decoder'),
    os: {
      ...os,
      homedir: () => sandboxHome,
      tmpdir: () => sandboxTmp
    },
    electron: { app: { isPackaged: true } },
    child_process: {
      spawn(bin, args, opts = {}) {
        assert.equal(bin, 'python', '仅允许启动离线沙盒 Python');
        const targetScript = args[0];
        assert.ok(
          targetScript && path.resolve(targetScript).startsWith(path.resolve(sandboxRoot)),
          '仅允许执行本次测试沙盒内的离线脚本'
        );
        const env = childEnvironment(sandboxRoot);
        for (const key of ['TEMP', 'TMP', 'TMPDIR']) {
          const rel = path.relative(sandboxRoot, fs.realpathSync(opts.env[key]));
          assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
          env[key] = opts.env[key];
        }
        return childProcess.spawn(
          'python',
          ['-I', '-S', '-B', '-X', 'utf8', ...args],
          {
            cwd: sandboxRoot,
            env,
            windowsHide: true,
            stdio: opts.stdio || ['pipe', 'pipe', 'pipe']
          }
        );
      },
      execFile: childProcess.execFile
    }
  };
  modules['./transcription-policy.json'] = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../src/main/transcription-policy.json'), 'utf8')
  );

  function loadMainModule(name) {
    const file = path.resolve(__dirname, '../src/main', `${name}.js`);
    const entry = { exports: {} };
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
      module: entry,
      exports: entry.exports,
      process: runtime,
      __dirname: path.dirname(file),
      __filename: file,
      Buffer,
      URL,
      Promise,
      console,
      setTimeout,
      clearTimeout,
      require(id) {
        const cleanId = id.replace(/^node:/, '');
        assert.ok(Object.hasOwn(modules, cleanId), `缺少沙盒模块映射: ${cleanId}`);
        return modules[cleanId];
      }
    }, { filename: file, timeout: 4000 });
    modules[`./${name}`] = entry.exports;
    return entry.exports;
  }

  const policy = loadMainModule('env-config');
  loadMainModule('douyin-url');
  loadMainModule('transcription-retry');
  const video = loadMainModule('video-transcriber');
  const simCfg = policy.resolveRuntimeEnvConfig({
    isPackaged: true,
    execPath,
    defaultUserDataDir: sandboxHome,
    env: runtime.env
  });
  video.setTranscriberEnvConfig(simCfg);
  return { video, simCfg, sandboxTmp, runtime };
}

test('转写临时媒体跟着安装目录走，子进程使用独立目录，成功和失败都回收', async (t) => {
  for (const inProject of [false, true]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-asr-安装 目录-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const { video, simCfg, sandboxTmp, runtime } = loadSandboxedTranscriberForJobTest(root, inProject);
    const base = inProject ? root : path.join(root, 'portable');
    const expected = path.join(base, 'runtime', 'asr-temp');
    const image = path.join(base, 'data', 'images', 'keep.png');
    fs.mkdirSync(path.dirname(image), { recursive: true });
    fs.writeFileSync(image, 'image');
    const scriptPath = path.join(root, 'offline.py');
    fs.writeFileSync(scriptPath, [
      'import json, os, sys, tempfile',
      'job = json.load(sys.stdin)',
      'folder = job["workDir"]',
      'for name in ("stream.mp4", "seg_001.mp3"):',
      '    with open(os.path.join(folder, name), "wb") as out: out.write(b"media")',
      'print(json.dumps(dict(ok=job["model"]=="success", folder=folder, temp=tempfile.gettempdir(),',
      '    env=[os.environ[k] for k in ("TEMP","TMP","TMPDIR")], media=os.path.getsize(os.path.join(folder,"stream.mp4")))))'
    ].join('\n'));
    const jobs = await Promise.all(['success', 'failure'].map(model =>
      video.runPythonAudioTranscribe({ scriptPath, envConfig: simCfg, model })));
    assert.notEqual(jobs[0].folder, jobs[1].folder);
    for (const [i, job] of jobs.entries()) {
      assert.equal(job.ok, i === 0);
      assert.equal(job.media, 5);
      assert.equal(path.dirname(job.folder), expected);
      assert.equal(job.temp, job.folder);
      assert.ok(job.env.every(dir => dir === job.folder));
      assert.equal(fs.existsSync(job.folder), false);
    }
    assert.deepEqual(runtime.env, { TEMP: sandboxTmp, TMP: sandboxTmp, TMPDIR: sandboxTmp });
    assert.deepEqual(fs.readdirSync(sandboxTmp), []);
    assert.equal(fs.readFileSync(image, 'utf8'), 'image');
  }
});

test('转写临时目录不可用或被重定向时不启动下载，不借用系统盘，也不碰链接目标', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-asr-boundary-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { video, simCfg, sandboxTmp } = loadSandboxedTranscriberForJobTest(root, true);
  const runtimeDir = path.join(root, 'runtime');
  const target = path.join(root, 'data');
  const scriptPath = path.join(root, 'must-not-run.py');
  fs.writeFileSync(scriptPath, 'open("unexpected", "w").close()\nprint("{}")');
  const check = async () => {
    await assert.rejects(async () => video.runPythonAudioTranscribe({ scriptPath, envConfig: simCfg }), /转写临时目录/);
    assert.deepEqual(fs.readdirSync(sandboxTmp), []);
    assert.deepEqual(fs.readdirSync(target), ['tasks.json']);
    assert.equal(fs.existsSync(path.join(root, 'unexpected')), false);
  };
  fs.writeFileSync(runtimeDir, 'keep');
  await check();
  assert.equal(fs.readFileSync(runtimeDir, 'utf8'), 'keep');
  fs.unlinkSync(runtimeDir);
  fs.symlinkSync(target, runtimeDir, 'junction');
  try { await check(); } finally { fs.unlinkSync(runtimeDir); }
  fs.mkdirSync(runtimeDir);
  const linked = path.join(runtimeDir, 'asr-temp');
  fs.symlinkSync(target, linked, 'junction');
  try { await check(); } finally { fs.unlinkSync(linked); }
});

test('下次转写只清理已登记且两个进程均退出的遗留媒体，保留未登记、在用和链接目录', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-asr-orphans-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { video, simCfg, sandboxTmp } = loadSandboxedTranscriberForJobTest(root, true);
  const scratch = path.join(root, 'runtime', 'asr-temp');
  fs.mkdirSync(scratch, { recursive: true });
  const ended = () => {
    const proc = childProcess.spawnSync('python', ['-I', '-B', '-S', '-c', 'pass'],
      { env: childEnvironment(root), cwd: root, windowsHide: true });
    assert.equal(proc.status, 0);
    assert.equal(isPidAlive(proc.pid), false);
    return proc.pid;
  };
  const owner = ended();
  const worker = ended();
  const marker = '.owner.json';
  function sample(parent, child, base = scratch) {
    const dir = fs.mkdtempSync(path.join(base, 'pocket_asr_'));
    const file = path.join(dir, 'stream.mp4');
    fs.writeFileSync(file, 'keep');
    if (parent) fs.writeFileSync(dir + marker,
      JSON.stringify({ folder: path.basename(dir), owner: parent, worker: child }));
    fs.utimesSync(dir, 1, 1);
    return file;
  }
  const abandoned = sample(owner, worker);
  const protectedFiles = [sample(process.pid, worker), sample(owner, process.pid),
    sample(null, null), sample(owner, worker, sandboxTmp)];
  const target = path.join(root, 'data');
  const link = path.join(scratch, 'pocket_asr_123abc');
  fs.writeFileSync(link + marker, JSON.stringify({ folder: path.basename(link), owner, worker }));
  fs.symlinkSync(target, link, 'junction');
  const scriptPath = path.join(root, 'read-owner.py');
  fs.writeFileSync(scriptPath, [
    'import json, os, sys',
    'path = json.load(sys.stdin)["workDir"]',
    'f = path + ".owner.json"',
    'print(json.dumps({"worker": os.getpid(), "dir":path, "marker":json.load(open(f)) if os.path.exists(f) else None}))'
  ].join('\n'));
  try {
    const result = await video.runPythonAudioTranscribe({ scriptPath, envConfig: simCfg });
    assert.equal(fs.existsSync(path.dirname(abandoned)), false);
    assert.deepEqual(JSON.parse(JSON.stringify(result.marker)), {
      folder: path.basename(result.dir), owner: process.pid, worker: result.worker
    });
    assert.equal(fs.existsSync(result.dir), false);
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.equal(fs.readFileSync(path.join(target, 'tasks.json'), 'utf8'), '[]');
    for (const file of protectedFiles) assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
  } finally { fs.unlinkSync(link); }
});

test('媒体被占用且超过即时重试窗口，解除占用并重开后仍可回收', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-asr-locked-'));
  const options = { env: childEnvironment(root), cwd: root, windowsHide: true };
  const first = loadSandboxedTranscriberForJobTest(root);
  const worker = path.join(root, 'work.py');
  const next = path.join(root, 'next.py');
  const finished = childProcess.spawnSync('python', ['-I', '-S', '-B', '-c', 'pass'], options);
  assert.equal(finished.status, 0);
  first.runtime.pid = finished.pid; // 模拟上次运行的主进程已经退出。
  fs.writeFileSync(worker, [
    'import json, os, sys, time, shutil',
    'folder = json.load(sys.stdin)["workDir"]',
    'audio = os.path.join(folder, "seg_001.mp3")',
    'with open(audio, "wb") as f: f.write(b"temporary")',
    'with open("path.json", "w") as f: json.dump(audio, f)',
    'os.rename("path.json", "ready")',
    'for _ in range(500):',
    '    if os.path.exists("locked"): break',
    '    time.sleep(0.01)',
    'assert os.path.exists("locked")',
    'shutil.rmtree(folder, ignore_errors=True)',
    'print(json.dumps({"ok":True, "audio":audio}))'
  ].join('\n'));
  fs.writeFileSync(next, 'import sys\nsys.stdin.read()\nprint(\'{"ok":true}\')');
  const hold = childProcess.spawn('python', ['-I', '-S', '-B', '-c', [
    'import json, time, os, sys',
    'for _ in range(500):',
    '    if os.path.exists("ready"): break',
    '    time.sleep(0.01)',
    'with open(json.load(open("ready")), "rb") as f:',
    '    open("locked", "w").close()',
    '    sys.stdin.read()'
  ].join('\n')], options);
  const closed = new Promise(resolve => hold.once('close', resolve));
  t.after(async () => {
    hold.stdin.end();
    await closed;
    fs.rmSync(root, { recursive:true, force:true });
  });
  const result = await first.video.runPythonAudioTranscribe({ scriptPath: worker });
  assert.equal(result.ok, true);
  if (process.platform === 'win32') {
    await new Promise(resolve => setTimeout(resolve, 2200));
    assert.equal(fs.readFileSync(result.audio, 'utf8'), 'temporary');
  }
  hold.stdin.end();
  assert.equal(await closed, 0);
  const reopened = loadSandboxedTranscriberForJobTest(root);
  assert.equal((await reopened.video.runPythonAudioTranscribe({ scriptPath: next })).ok, true);
  assert.equal(fs.existsSync(path.dirname(result.audio)), false, '重开后未回收已释放的音轨目录');
  assert.deepEqual(fs.readdirSync(path.join(root, 'portable', 'runtime', 'asr-temp')), []);
});

test('12. 真实 Python→Node 慢下载边界正例：前两路耗 160 秒失败，第三路首个 128 KiB 真写入即上报，越过原第 180 秒仍完成', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-py-node-3rd-ok-'));
  const syncDir = path.join(root, 'sync');
  fs.mkdirSync(syncDir, { recursive: true });
  const pyEnv = childEnvironment(root);

  const releaseAll = () => {
    for (const f of ['go_1', 'go_2', 'go_chunk2']) {
      try { fs.writeFileSync(path.join(syncDir, f), '1'); } catch {}
    }
  };

  const bootstrap = String.raw`
import json
import os
import runpy
import shutil
import subprocess
import sys
import time
import types
from collections import namedtuple

script_path = sys.argv[1]
sync_dir = sys.argv[2]
work_dir = sys.argv[3]

def touch(name, content="1"):
    with open(os.path.join(sync_dir, name), "w", encoding="utf-8") as fh:
        fh.write(str(content))

def wait_flag(name, limit_sec=8.0):
    target = os.path.join(sync_dir, name)
    end = time.monotonic() + limit_sec
    while time.monotonic() < end:
        if os.path.exists(target):
            return
        time.sleep(0.01)

DiskUsage = namedtuple("DiskUsage", ["total", "used", "free"])
shutil.disk_usage = lambda _p: DiskUsage(500 * 1024**3, 200 * 1024**3, int(80 * 1024**3))

class FakeResp:
    def __init__(self, status_code=200, text="", headers=None, stream_fn=None):
        self.status_code = status_code
        self.text = text
        self.headers = headers or {}
        self._stream_fn = stream_fn
        self.cookies = {"ttwid": ""}
        self.url = "https://www.iesdouyin.com/share/video/7920000000000000012/"
    def raise_for_status(self):
        pass
    def json(self):
        return {"text": "第三路末秒首块128KiB真实写入救活逐字稿"}
    def iter_content(self, chunk_size=131072):
        if self._stream_fn is not None:
            yield from self._stream_fn()
    def __enter__(self):
        return self
    def __exit__(self, *args):
        return False

router = {
    "loaderData": {
        "video_(id)/page": {
            "videoInfoRes": {
                "item_list": [{
                    "desc": "三候选流交界验证",
                    "author": {"nickname": "测试"},
                    "video": {
                        "duration": 0,
                        "play_addr": {
                            "url_list": [
                                "https://cdn1.invalid/stream1.mp4",
                                "https://cdn2.invalid/stream2.mp4",
                                "https://cdn3.invalid/stream3.mp4"
                            ]
                        }
                    }
                }]
            }
        }
    }
}

def stream_third():
    # 第 1 块：真实产出 128 KiB（远小于 5 MiB 旧门槛）
    yield b"v" * 131072
    # 进入第 2 轮生成器迭代时，transcribe-audio.py 已完成第 1 块磁盘写入与 stderr 上报判断
    tmp_vid = os.path.join(work_dir, "stream.mp4")
    touch("chunk1_written", os.path.getsize(tmp_vid) if os.path.exists(tmp_vid) else 0)
    wait_flag("go_chunk2")
    yield b"v" * 131072

def fake_get(url, **kwargs):
    if "/share/video/" in url:
        return FakeResp(text="<script>window._ROUTER_DATA = " + json.dumps(router) + "</script>")
    if "cdn1.invalid" in url:
        touch("req_1")
        wait_flag("go_1")
        return FakeResp(status_code=503)
    if "cdn2.invalid" in url:
        touch("req_2")
        wait_flag("go_2")
        return FakeResp(status_code=503)
    return FakeResp(status_code=200, headers={"Content-Length": "262144"}, stream_fn=stream_third)

req_mod = types.ModuleType("requests")
req_mod.get = fake_get
req_mod.post = lambda *_a, **_kw: FakeResp()
req_mod.RequestException = RuntimeError
req_mod.Timeout = TimeoutError
req_mod.ConnectionError = ConnectionError
req_mod.HTTPError = RuntimeError
sys.modules["requests"] = req_mod

ff_mod = types.ModuleType("imageio_ffmpeg")
ff_mod.get_ffmpeg_exe = lambda: "fake-ffmpeg"
sys.modules["imageio_ffmpeg"] = ff_mod

class FakePopen:
    def __init__(self, cmd, **kwargs):
        self.returncode = 0
        seg0 = cmd[-1].replace("%03d", "000")
        with open(seg0, "wb") as f:
            f.write(b"a" * 2048)
    def poll(self):
        return 0
    def communicate(self, timeout=None):
        return (b"", b"")
subprocess.Popen = FakePopen

sys.argv = [script_path]
runpy.run_path(script_path, run_name="__main__")
`;

  const workDir = path.join(root, 'work-12');
  const py = childProcess.spawn(
    'python',
    ['-I', '-S', '-B', '-X', 'utf8', '-c', bootstrap, PYTHON_SCRIPT, syncDir, workDir],
    { cwd: root, env: pyEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
  );

  t.after(() => {
    releaseAll();
    try { py.kill(); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });

  let rawStderr = '';
  py.stderr.on('data', (d) => { rawStderr += d.toString('utf8'); });

  const clock = new FakeClock();
  let timedOut = false;
  const pending = monitorTranscriptionProcess({
    proc: py,
    clock,
    onTimeout: () => {
      timedOut = true;
      releaseAll();
      try { py.kill(); } catch {}
    }
  });
  pending.catch(() => {});

  py.stdin.write(JSON.stringify({
    shareUrl: 'https://www.douyin.com/video/7920000000000000012',
    apiKey: 'sk-offline-fixture',
    workDir,
    policy: TRANSCRIPTION_POLICY
  }));
  py.stdin.end();

  await waitForFile(path.join(syncDir, 'req_1'));
  await waitForCondition(() => /"attempt":\s*1\b/.test(rawStderr), 4000, 'attempt 1 meta');
  clock.advance(80000); // 虚拟时间 t = 80s
  fs.writeFileSync(path.join(syncDir, 'go_1'), '1');

  await waitForFile(path.join(syncDir, 'req_2'));
  await waitForCondition(() => /"attempt":\s*2\b/.test(rawStderr), 4000, 'attempt 2 meta');
  clock.advance(80000); // 虚拟时间 t = 160s（距 180s 熔断仅剩 20s）
  fs.writeFileSync(path.join(syncDir, 'go_2'), '1');

  await waitForFile(path.join(syncDir, 'chunk1_written'));
  const diskWrittenFirst = Number(fs.readFileSync(path.join(syncDir, 'chunk1_written'), 'utf8'));
  assert.equal(diskWrittenFirst, 131072, '第三路首个 128 KiB 必须已真实写入磁盘临时文件');
  // 留 50ms 墙钟排空子进程 stderr 管道，然后推进虚拟时钟 25s 跨过 180s（达 185s）
  await new Promise((r) => setTimeout(r, 50));
  clock.advance(25000); // 虚拟时间 t = 185s > 180s
  fs.writeFileSync(path.join(syncDir, 'go_chunk2'), '1');

  const res = await pending;
  assert.equal(timedOut, false);
  assert.equal(res.ok, true);
  assert.equal(res.text, '第三路末秒首块128KiB真实写入救活逐字稿');

  const metas = rawStderr
    .split(/\r?\n/)
    .filter((ln) => ln.startsWith('PROGRESS_META:'))
    .map((ln) => JSON.parse(ln.slice('PROGRESS_META:'.length)));
  const attempt3Advances = metas.filter((m) => m.kind === 'advance' && m.phase === 'download' && m.attempt === 3);
  assert.equal(attempt3Advances.length, 1, '256 KiB 流在首块 128 KiB 即报后，未满 5 MiB / 25s 墙钟前应节流不重复刷报');
  assert.equal(attempt3Advances[0].bytes, 131072);
});

test('13. 真实 Python→Node 慢下载边界负例（防回归）：三路候选均无真实字节写入，第 180 秒准时按停滞熔断', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-py-node-all-empty-'));
  const syncDir = path.join(root, 'sync');
  fs.mkdirSync(syncDir, { recursive: true });
  const pyEnv = childEnvironment(root);

  const releaseAll = () => {
    for (const f of ['go_1', 'go_2', 'go_3']) {
      try { fs.writeFileSync(path.join(syncDir, f), '1'); } catch {}
    }
  };

  const bootstrap = String.raw`
import json
import os
import runpy
import shutil
import sys
import time
import types
from collections import namedtuple

script_path = sys.argv[1]
sync_dir = sys.argv[2]

def touch(name):
    with open(os.path.join(sync_dir, name), "w", encoding="utf-8") as fh:
        fh.write("1")

def wait_flag(name, limit_sec=8.0):
    target = os.path.join(sync_dir, name)
    end = time.monotonic() + limit_sec
    while time.monotonic() < end:
        if os.path.exists(target):
            return
        time.sleep(0.01)

DiskUsage = namedtuple("DiskUsage", ["total", "used", "free"])
shutil.disk_usage = lambda _p: DiskUsage(500 * 1024**3, 200 * 1024**3, int(80 * 1024**3))

class FakeResp:
    def __init__(self, status_code=200, text="", chunks=None, hang_flag=None):
        self.status_code = status_code
        self.text = text
        self.headers = {}
        self._chunks = chunks or []
        self._hang_flag = hang_flag
        self.cookies = {"ttwid": ""}
        self.url = "https://www.iesdouyin.com/share/video/7920000000000000013/"
    def raise_for_status(self):
        pass
    def iter_content(self, chunk_size=131072):
        if self._hang_flag:
            touch("req_3_stream")
            wait_flag(self._hang_flag)
        for c in self._chunks:
            yield c
    def __enter__(self):
        return self
    def __exit__(self, *args):
        return False

router = {
    "loaderData": {
        "video_(id)/page": {
            "videoInfoRes": {
                "item_list": [{
                    "desc": "三路全空熔断验证",
                    "author": {"nickname": "测试"},
                    "video": {
                        "duration": 0,
                        "play_addr": {
                            "url_list": [
                                "https://cdn1.invalid/empty1.mp4",
                                "https://cdn2.invalid/empty2.mp4",
                                "https://cdn3.invalid/empty3.mp4"
                            ]
                        }
                    }
                }]
            }
        }
    }
}

def fake_get(url, **kwargs):
    if "/share/video/" in url:
        return FakeResp(text="<script>window._ROUTER_DATA = " + json.dumps(router) + "</script>")
    if "cdn1.invalid" in url:
        touch("req_1")
        wait_flag("go_1")
        return FakeResp(status_code=502)
    if "cdn2.invalid" in url:
        touch("req_2")
        wait_flag("go_2")
        return FakeResp(status_code=200, chunks=[b"", b""])
    return FakeResp(status_code=200, chunks=[], hang_flag="go_3")

req_mod = types.ModuleType("requests")
req_mod.get = fake_get
req_mod.post = lambda *_a, **_kw: FakeResp()
req_mod.RequestException = RuntimeError
req_mod.Timeout = TimeoutError
req_mod.ConnectionError = ConnectionError
req_mod.HTTPError = RuntimeError
sys.modules["requests"] = req_mod

ff_mod = types.ModuleType("imageio_ffmpeg")
ff_mod.get_ffmpeg_exe = lambda: "fake-ffmpeg"
sys.modules["imageio_ffmpeg"] = ff_mod

sys.argv = [script_path]
runpy.run_path(script_path, run_name="__main__")
`;

  const py = childProcess.spawn(
    'python',
    ['-I', '-S', '-B', '-X', 'utf8', '-c', bootstrap, PYTHON_SCRIPT, syncDir],
    { cwd: root, env: pyEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
  );

  // 熔断结果可能早于 Python 退出，等它释放工作目录后再清理。
  const closed = new Promise((resolve) => py.once('close', resolve));
  t.after(async () => {
    releaseAll();
    try { py.kill(); } catch {}
    await closed;
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }, { timeout: 5000 });

  let rawStderr = '';
  py.stderr.on('data', (d) => { rawStderr += d.toString('utf8'); });

  const clock = new FakeClock();
  let killed = 0;
  const pending = monitorTranscriptionProcess({
    proc: py,
    clock,
    onTimeout: () => {
      killed++;
      releaseAll();
      try { py.kill(); } catch {}
    }
  });
  pending.catch(() => {});

  py.stdin.write(JSON.stringify({
    shareUrl: 'https://www.douyin.com/video/7920000000000000013',
    apiKey: 'sk-offline-fixture',
    workDir: path.join(root, 'work-13'),
    policy: TRANSCRIPTION_POLICY
  }));
  py.stdin.end();

  await waitForFile(path.join(syncDir, 'req_1'));
  await waitForCondition(() => /"attempt":\s*1\b/.test(rawStderr), 4000, 'attempt 1');
  clock.advance(70000); // t = 70s
  fs.writeFileSync(path.join(syncDir, 'go_1'), '1');

  await waitForFile(path.join(syncDir, 'req_2'));
  await waitForCondition(() => /"attempt":\s*2\b/.test(rawStderr), 4000, 'attempt 2');
  clock.advance(70000); // t = 140s
  fs.writeFileSync(path.join(syncDir, 'go_2'), '1');

  await waitForFile(path.join(syncDir, 'req_3_stream'));
  await waitForCondition(() => /"attempt":\s*3\b/.test(rawStderr), 4000, 'attempt 3');
  await new Promise((r) => setTimeout(r, 40));

  clock.advance(39999); // t = 179,999ms 尚未到 180s
  assert.equal(killed, 0, '第 179.999 秒尚未满 180 秒停滞阈值时不应提前误杀');
  clock.advance(1); // t = 180,000ms 准时熔断

  await assert.rejects(
    pending,
    (err) => err?.code === 'TRANSCRIPTION_STALL_TIMEOUT' && err?.retryable === true
  );
  assert.equal(killed, 1);
});

test('14. 真实 Python→Node DashScope 后端验证：5 段慢识别超 180 秒（虚拟 250 秒）仍完成，且失败段显式报错不静默跳过', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-dashscope-real-'));
  const syncDir = path.join(root, 'sync');
  fs.mkdirSync(syncDir, { recursive: true });
  const pyEnv = childEnvironment(root);

  const releaseAll = () => {
    for (let i = 1; i <= 5; i++) {
      try { fs.writeFileSync(path.join(syncDir, `asr_go_${i}`), '1'); } catch {}
    }
  };

  const bootstrap = String.raw`
import json
import os
import runpy
import shutil
import subprocess
import sys
import time
import types
from collections import namedtuple

script_path = sys.argv[1]
sync_dir = sys.argv[2]
fail_seg = int(sys.argv[3])

def touch(name):
    if not sync_dir:
        return
    with open(os.path.join(sync_dir, name), "w", encoding="utf-8") as fh:
        fh.write("1")

def wait_flag(name, limit_sec=8.0):
    if not sync_dir:
        return
    target = os.path.join(sync_dir, name)
    end = time.monotonic() + limit_sec
    while time.monotonic() < end:
        if os.path.exists(target):
            return
        time.sleep(0.01)

DiskUsage = namedtuple("DiskUsage", ["total", "used", "free"])
shutil.disk_usage = lambda _p: DiskUsage(500 * 1024**3, 200 * 1024**3, int(80 * 1024**3))

class FakeResp:
    def __init__(self, text="", chunks=None):
        self.status_code = 200
        self.text = text
        self.headers = {"Content-Length": "16384"}
        self._chunks = chunks or []
        self.cookies = {"ttwid": ""}
        self.url = "https://www.iesdouyin.com/share/video/7920000000000000014/"
    def raise_for_status(self):
        pass
    def iter_content(self, chunk_size=131072):
        for c in self._chunks:
            yield c
    def __enter__(self):
        return self
    def __exit__(self, *args):
        return False

router = {
    "loaderData": {
        "video_(id)/page": {
            "videoInfoRes": {
                "item_list": [{
                    "desc": "百炼后端分段测试",
                    "author": {"nickname": "讲师"},
                    "video": {
                        "duration": 300000,
                        "play_addr": {"url_list": ["https://cdn.invalid/dash.mp4"]}
                    }
                }]
            }
        }
    }
}

def fake_get(url, **kwargs):
    if "/share/video/" in url:
        return FakeResp(text="<script>window._ROUTER_DATA = " + json.dumps(router) + "</script>")
    return FakeResp(chunks=[b"v" * 16384])

def fake_post(url, **kwargs):
    if "ttwid" in url:
        return FakeResp()
    raise AssertionError(f"dashscope mode must not call siliconflow ASR post: {url}")

req_mod = types.ModuleType("requests")
req_mod.get = fake_get
req_mod.post = fake_post
req_mod.RequestException = RuntimeError
req_mod.Timeout = TimeoutError
req_mod.ConnectionError = ConnectionError
req_mod.HTTPError = RuntimeError
sys.modules["requests"] = req_mod

ff_mod = types.ModuleType("imageio_ffmpeg")
ff_mod.get_ffmpeg_exe = lambda: "fake-ffmpeg"
sys.modules["imageio_ffmpeg"] = ff_mod

class FakePopen:
    def __init__(self, cmd, **kwargs):
        self.returncode = 0
        for i in range(5):
            seg = cmd[-1].replace("%03d", f"{i:03d}")
            with open(seg, "wb") as f:
                f.write(b"a" * 2048)
    def poll(self):
        return 0
    def communicate(self, timeout=None):
        return (b"", b"")
subprocess.Popen = FakePopen

dash_mod = types.ModuleType("dashscope")
call_idx = {"n": 0}

class FakeDashConversation:
    @staticmethod
    def call(**kwargs):
        call_idx["n"] += 1
        k = call_idx["n"]
        assert kwargs["model"] == "qwen3-asr-flash"
        assert kwargs["messages"][1]["content"][0]["audio"].startswith("file://")
        assert kwargs["asr_options"] == {"enable_lid": True, "enable_itn": True, "language": "zh"}
        touch(f"asr_start_{k}")
        wait_flag(f"asr_go_{k}")
        if fail_seg == k:
            return types.SimpleNamespace(status_code=401, message="模拟百炼分片鉴权或限流失败", output=None)
        message = types.SimpleNamespace(content=[{"text": f"百炼第{k}段识别原话"}])
        choice = types.SimpleNamespace(message=message)
        return types.SimpleNamespace(status_code=200, message="", output=types.SimpleNamespace(choices=[choice]))

dash_mod.MultiModalConversation = FakeDashConversation
sys.modules["dashscope"] = dash_mod

sys.argv = [script_path]
runpy.run_path(script_path, run_name="__main__")
`;

  const py = childProcess.spawn(
    'python',
    ['-I', '-S', '-B', '-X', 'utf8', '-c', bootstrap, PYTHON_SCRIPT, syncDir, '0'],
    { cwd: root, env: pyEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
  );

  t.after(() => {
    releaseAll();
    try { py.kill(); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });

  const clock = new FakeClock();
  let timedOut = false;
  const pending = monitorTranscriptionProcess({
    proc: py,
    clock,
    onTimeout: () => {
      timedOut = true;
      releaseAll();
      try { py.kill(); } catch {}
    }
  });
  pending.catch(() => {});

  py.stdin.write(JSON.stringify({
    shareUrl: 'https://www.douyin.com/video/7920000000000000014',
    apiKey: 'sk-dashscope-offline',
    provider: 'dashscope',
    workDir: path.join(root, 'work-14a'),
    policy: TRANSCRIPTION_POLICY
  }));
  py.stdin.end();

  for (let segIdx = 1; segIdx <= 5; segIdx++) {
    if (timedOut) break;
    await waitForFile(path.join(syncDir, `asr_start_${segIdx}`));
    if (segIdx >= 2) {
      // 确保前一段完成后的 stderr 机读进度已通过 OS 管道送达 Node
      await new Promise((r) => setTimeout(r, 45));
    }
    clock.advance(50000); // 每段虚拟耗时 50 秒，5 段合计 250 秒 > 180 秒
    fs.writeFileSync(path.join(syncDir, `asr_go_${segIdx}`), '1');
  }

  const res = await pending;
  assert.equal(timedOut, false);
  assert.equal(clock.now, 250000, '虚拟时钟已走完 250 秒（越过 180 秒步进阈值）');
  assert.equal(res.ok, true);
  assert.equal(res.text, '百炼第1段识别原话 百炼第2段识别原话 百炼第3段识别原话 百炼第4段识别原话 百炼第5段识别原话');

  // 14b. 第 2 段识别失败（success=False）时严禁静默跳过拼成残缺 ok=true
  const failRun = childProcess.spawnSync(
    'python',
    ['-I', '-S', '-B', '-X', 'utf8', '-c', bootstrap, PYTHON_SCRIPT, '', '2'],
    {
      cwd: root,
      env: pyEnv,
      input: JSON.stringify({
        shareUrl: 'https://www.douyin.com/video/7920000000000000014',
        apiKey: 'sk-dashscope-offline',
        provider: 'dashscope',
        workDir: path.join(root, 'work-14b'),
        policy: TRANSCRIPTION_POLICY
      }),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000
    }
  );
  if (failRun.error) throw failRun.error;
  assert.equal(failRun.status, 0, failRun.stderr);
  const failJson = JSON.parse(failRun.stdout.trim().split(/\r?\n/).at(-1));
  assert.equal(failJson.ok, false, 'DashScope 任一分段识别失败时严禁静默跳过假报 ok=true');
  assert.match(failJson.error || '', /2\/5|分片/);
  assert.ok(!failJson.error.includes('模拟百炼分片鉴权或限流失败'), '上游错误详情不得进入任务结果');
});

test('15. 真实 Node→Python 嗅探时长下传链路：runPythonAudioTranscribe 下传 6000 秒时长使本地 FFmpeg 实际采用 640 秒超时', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-sniff-duration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const { video, simCfg } = loadSandboxedTranscriberForJobTest(root);
  const stdinDumpPath = path.join(root, 'received_stdin.json');
  const ffmpegDumpPath = path.join(root, 'captured_ffmpeg.json');
  const wrapperPyPath = path.join(root, 'sniff_duration_wrapper.py');

  fs.writeFileSync(wrapperPyPath, String.raw`# -*- coding: utf-8 -*-
import io
import json
import runpy
import shutil
import subprocess
import sys
import types
from collections import namedtuple

REAL_SCRIPT = ${JSON.stringify(PYTHON_SCRIPT)}
STDIN_DUMP = ${JSON.stringify(stdinDumpPath)}
FFMPEG_DUMP = ${JSON.stringify(ffmpegDumpPath)}

raw_stdin = sys.stdin.read()
with open(STDIN_DUMP, "w", encoding="utf-8") as fh:
    fh.write(raw_stdin)
sys.stdin = io.StringIO(raw_stdin)

DiskUsage = namedtuple("DiskUsage", ["total", "used", "free"])
shutil.disk_usage = lambda _p: DiskUsage(500 * 1024**3, 200 * 1024**3, int(80 * 1024**3))

class FakeResp:
    def __init__(self):
        self.status_code = 200
        self.headers = {"Content-Length": str(24 * 1024 * 1024)}
        self.cookies = {"ttwid": ""}
    def raise_for_status(self):
        pass
    def json(self):
        return {"text": "嗅探100分钟低码率音轨识别文本"}
    def iter_content(self, chunk_size=131072):
        # 24 MiB 低码率流：若只按体积估算仅 240 + (24/3)*4 = 272 秒；按已知 6000 秒时长应为 240 + 100*4 = 640 秒
        mb = b"v" * (1024 * 1024)
        for _ in range(24):
            yield mb
    def __enter__(self):
        return self
    def __exit__(self, *args):
        return False

req_mod = types.ModuleType("requests")
req_mod.get = lambda *_a, **_kw: FakeResp()
req_mod.post = lambda *_a, **_kw: FakeResp()
req_mod.RequestException = RuntimeError
req_mod.Timeout = TimeoutError
req_mod.ConnectionError = ConnectionError
req_mod.HTTPError = RuntimeError
sys.modules["requests"] = req_mod

ff_mod = types.ModuleType("imageio_ffmpeg")
ff_mod.get_ffmpeg_exe = lambda: "fake-ffmpeg"
sys.modules["imageio_ffmpeg"] = ff_mod

class FakePopen:
    def __init__(self, cmd, **kwargs):
        self.cmd = cmd
        self.returncode = 0
        seg0 = cmd[-1].replace("%03d", "000")
        with open(seg0, "wb") as f:
            f.write(b"a" * 2048)
    def poll(self):
        return 0
    def communicate(self, timeout=None):
        with open(FFMPEG_DUMP, "w", encoding="utf-8") as fh:
            json.dump({"timeout": timeout, "cmd": self.cmd}, fh)
        return (b"", b"")
subprocess.Popen = FakePopen

sys.argv = [REAL_SCRIPT]
runpy.run_path(REAL_SCRIPT, run_name="__main__")
`, 'utf8');

  const pyRes = await video.runPythonAudioTranscribe({
    mediaUrl: 'https://offline-sniffed.invalid/100min-lowbitrate.m4a',
    apiKey: 'sk-offline-fixture',
    referer: 'https://www.bilibili.com/video/BV1offline',
    durationSec: 6000,
    scriptPath: wrapperPyPath,
    envConfig: simCfg
  });

  const receivedPayload = JSON.parse(fs.readFileSync(stdinDumpPath, 'utf8'));
  const capturedFfmpeg = JSON.parse(fs.readFileSync(ffmpegDumpPath, 'utf8'));

  assert.deepEqual(
    {
      stdinDurationSec: receivedPayload.durationSec,
      ffmpegTimeoutSec: capturedFfmpeg.timeout,
      resultDurationSec: pyRes.durationSec,
      ok: pyRes.ok
    },
    {
      stdinDurationSec: 6000,
      ffmpegTimeoutSec: 640,
      resultDurationSec: 6000,
      ok: true
    },
    'Node runPythonAudioTranscribe 必须向 Python 下传 6000 秒时长并使本地 FFmpeg 采用 640 秒超时（而非 272 秒）'
  );
});

test('16. 大模型空壳分段与非字符串摘要字段严格拦截（且不误伤合法纯文本分段）：保留逐字稿，严禁借旧摘要或 [object Object] 标 ready', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-shell-json-llm-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const envConfig = { envMode: 'test', isolated: true, dataDir: root, dataReadOnly: false };
  const store = new PocketStore(root, { envConfig });

  const shortTranscript = '这是一段已成功提取的口播逐字稿原文，任何模型输出格式异常都必须完好保留在磁盘中。';
  const filler = '大规模工程系统需要严格校验外部模型输出的字段类型与语义有效性，拒绝空壳结构与隐式类型转换。';
  const headAnchor = '【开篇核心锚点：显式类型校验】';
  const tailAnchor = '【收尾核心锚点：全链路闭环】';
  const hugeTranscript = `${headAnchor}。${filler.repeat(1650)}${tailAnchor}。`;
  assert.ok(hugeTranscript.length > TRANSCRIPTION_POLICY.directSummaryMaxChars + 5000);

  store.tasks = [
    {
      id: 'chunk-json-shell',
      kind: 'video',
      title: '中间段JSON空壳测试',
      videoUrl: 'https://www.douyin.com/video/7930000000000000001',
      summary: '正在调用内部 AI 引擎解析并展开总结要点…',
      aiStatus: 'summarizing',
      done: false,
      createdAt: Date.now()
    },
    {
      id: 'chunk-empty-fence',
      kind: 'video',
      title: '中间段空代码围栏测试',
      videoUrl: 'https://www.douyin.com/video/7930000000000000002',
      summary: '正在调用内部 AI 引擎解析并展开总结要点…',
      aiStatus: 'summarizing',
      done: false,
      createdAt: Date.now()
    },
    {
      id: 'final-object-summary',
      kind: 'video',
      title: '最终摘要为对象测试',
      videoUrl: 'https://www.douyin.com/video/7930000000000000003',
      summary: '正在调用内部 AI 引擎解析并展开总结要点…',
      points: ['旧占位要点'],
      aiStatus: 'summarizing',
      done: false,
      createdAt: Date.now()
    },
    {
      id: 'final-array-summary',
      kind: 'video',
      title: '最终摘要为数组测试',
      videoUrl: 'https://www.douyin.com/video/7930000000000000004',
      summary: 'AI 总结暂未完成：旧错误文案',
      aiStatus: 'error',
      done: false,
      createdAt: Date.now()
    },
    {
      id: 'chunk-valid-plaintext',
      kind: 'video',
      title: '合法纯文本分段不误伤测试',
      videoUrl: 'https://www.douyin.com/video/7930000000000000005',
      summary: '正在调用内部 AI 引擎解析并展开总结要点…',
      aiStatus: 'summarizing',
      done: false,
      createdAt: Date.now()
    }
  ];
  store.persistTasks();

  const finalCallsByTask = new Map();
  const engine = new PocketAiEngine({
    store,
    envConfig,
    mockTranscriber: async (url) => {
      const isHuge = url.endsWith('0001') || url.endsWith('0002') || url.endsWith('0005');
      return {
        videoId: url.slice(-19),
        title: '测试视频',
        durationSec: isHuge ? 10800 : 420,
        transcript: isHuge ? hugeTranscript : shortTranscript
      };
    },
    mockLlmCompleter: async (req) => {
      if (req.phase === 'final') {
        finalCallsByTask.set(req.taskId, (finalCallsByTask.get(req.taskId) || 0) + 1);
      }
      if (req.taskId === 'chunk-json-shell') {
        if (req.phase === 'chunk') {
          if (req.chunkIndex === 1) {
            return { modelUsedLabel: 'mock/chunk', rawOutput: '{"summary":"  ","points":[]}' };
          }
          return { modelUsedLabel: 'mock/chunk', rawOutput: `第${req.chunkIndex + 1}段合法纯文本提炼要点` };
        }
        return {
          modelUsedLabel: 'mock/final',
          rawOutput: JSON.stringify({ title: '漏段标题', summary: '漏掉第二段空壳后的假成功摘要', points: ['要点1'] })
        };
      }
      if (req.taskId === 'chunk-empty-fence') {
        if (req.phase === 'chunk') {
          if (req.chunkIndex === 1) {
            return { modelUsedLabel: 'mock/chunk', rawOutput: '```json\n   \n```' };
          }
          return { modelUsedLabel: 'mock/chunk', rawOutput: `第${req.chunkIndex + 1}段合法纯文本提炼要点` };
        }
        return {
          modelUsedLabel: 'mock/final',
          rawOutput: JSON.stringify({ title: '漏段标题', summary: '漏掉空围栏段后的假成功摘要', points: ['要点1'] })
        };
      }
      if (req.taskId === 'final-object-summary') {
        return {
          modelUsedLabel: 'mock/obj',
          rawOutput: JSON.stringify({ title: '对象摘要反例', summary: {}, points: [{}] })
        };
      }
      if (req.taskId === 'final-array-summary') {
        return {
          modelUsedLabel: 'mock/arr',
          rawOutput: JSON.stringify({ title: '数组摘要反例', summary: ['非字符串数组项'], points: [] })
        };
      }
      if (req.taskId === 'chunk-valid-plaintext') {
        if (req.phase === 'chunk') {
          const notes = [`- 第 ${req.chunkIndex + 1} 段纯文本核心论点与关键数据`];
          if (req.userPromptText.includes(headAnchor)) notes.push(`- 保留 ${headAnchor}`);
          if (req.userPromptText.includes(tailAnchor)) notes.push(`- 保留 ${tailAnchor}`);
          return { modelUsedLabel: 'mock/chunk', rawOutput: notes.join('\n') };
        }
        assert.ok(req.userPromptText.includes(headAnchor), '合法纯文本分段首段信息必须送达最终汇总');
        assert.ok(req.userPromptText.includes(tailAnchor), '合法纯文本分段尾段信息必须送达最终汇总');
        return {
          modelUsedLabel: 'mock/final',
          rawOutput: JSON.stringify({
            title: '超长纯文本分段汇总通过',
            category: '工程实践',
            summary: '完整保留合法纯文本分段并产出有效结构化总结。',
            points: ['开篇显式校验', '全链路闭环']
          })
        };
      }
      throw new Error(`unexpected taskId ${req.taskId}`);
    }
  });

  for (const id of ['chunk-json-shell', 'chunk-empty-fence', 'final-object-summary', 'final-array-summary', 'chunk-valid-plaintext']) {
    engine.enqueueSummarize([id], { deep: false });
    await new Promise((r) => setTimeout(r, 45));
  }

  const diskTasks = new Map(new PocketStore(root, { envConfig }).tasks.map((x) => [x.id, x]));

  const tShell = diskTasks.get('chunk-json-shell');
  const tFence = diskTasks.get('chunk-empty-fence');
  const tObj = diskTasks.get('final-object-summary');
  const tArr = diskTasks.get('final-array-summary');
  const tValid = diskTasks.get('chunk-valid-plaintext');

  assert.equal(tShell.transcript, hugeTranscript, '中间段空壳报错后必须保留 7 万字逐字稿');
  assert.equal(tFence.transcript, hugeTranscript, '中间段空围栏报错后必须保留 7 万字逐字稿');
  assert.equal(tObj.transcript, shortTranscript, '最终对象摘要报错后必须保留逐字稿');
  assert.equal(tArr.transcript, shortTranscript, '最终数组摘要报错后必须保留逐字稿');
  assert.equal(tValid.transcript, hugeTranscript, '合法纯文本分段汇总必须保留完整逐字稿');

  assert.deepEqual(
    {
      chunkJsonShell: { status: tShell.aiStatus, finalCalls: finalCallsByTask.get('chunk-json-shell') || 0 },
      chunkEmptyFence: { status: tFence.aiStatus, finalCalls: finalCallsByTask.get('chunk-empty-fence') || 0 },
      finalObjectSummary: { status: tObj.aiStatus, hasObjectString: String(tObj.summary || '').includes('[object Object]') },
      finalArraySummary: { status: tArr.aiStatus },
      validPlaintext: { status: tValid.aiStatus, summary: tValid.summary }
    },
    {
      chunkJsonShell: { status: 'error', finalCalls: 0 },
      chunkEmptyFence: { status: 'error', finalCalls: 0 },
      finalObjectSummary: { status: 'error', hasObjectString: false },
      finalArraySummary: { status: 'error' },
      validPlaintext: { status: 'ready', summary: '完整保留合法纯文本分段并产出有效结构化总结。' }
    },
    '空壳分段与对象/数组摘要字段均须落为 error（不得转 [object Object] 或借旧摘要标 ready），合法纯文本分段必须正常 ready'
  );
});

test('17. 生产作业登记退出清理补证：runPythonAudioTranscribe 登记作业后触发 cleanupActiveTranscribeJobs，先验核实父进程、后代进程与 pocket_asr_* 临时目录均无残留', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-prod-job-cleanup-'));
  const { video, simCfg, sandboxTmp } = loadSandboxedTranscriberForJobTest(root);
  const treeInfoPath = path.join(root, 'spawned_tree.json');
  const treePyPath = path.join(root, 'tree_worker.py');

  let recordedParentPid = 0;
  let recordedDescendantPid = 0;

  // t.after 仅作为断言完成或异常中断后的最后兜底，绝不在先验检查前干预进程
  t.after(() => {
    video.resetTranscriberShutdownState();
    for (const pid of [recordedDescendantPid, recordedParentPid]) {
      if (pid > 0 && isPidAlive(pid)) {
        try { process.kill(pid); } catch {}
      }
    }
    return fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  });

  fs.writeFileSync(treePyPath, String.raw`# -*- coding: utf-8 -*-
import json
import os
import subprocess
import sys
import time

INFO_PATH = ${JSON.stringify(treeInfoPath)}
cfg = json.loads(sys.stdin.read())
work_dir = cfg["workDir"]
os.makedirs(work_dir, exist_ok=True)
with open(os.path.join(work_dir, "stream.mp4"), "wb") as fh:
    fh.write(b"v" * 32768)

# 拉起真实后代子进程（模拟 FFmpeg 子进程）
descendant = subprocess.Popen(
    [sys.executable, "-I", "-S", "-B", "-c", "import time; time.sleep(45)"],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)
with open(INFO_PATH, "w", encoding="utf-8") as fh:
    json.dump({
        "parentPid": os.getpid(),
        "descendantPid": descendant.pid,
        "workDir": work_dir,
    }, fh)

sys.stderr.write("PROGRESS:生产登记作业及后代子进程运行中...\n")
sys.stderr.flush()
time.sleep(45)
`, 'utf8');

  const pending = video.runPythonAudioTranscribe({
    mediaUrl: 'https://offline.invalid/prod-registered-job.mp4',
    apiKey: 'sk-offline-fixture',
    scriptPath: treePyPath,
    envConfig: simCfg
  });
  pending.catch(() => {});

  await waitForFile(treeInfoPath);
  const treeInfo = JSON.parse(fs.readFileSync(treeInfoPath, 'utf8'));
  recordedParentPid = Number(treeInfo.parentPid);
  recordedDescendantPid = Number(treeInfo.descendantPid);
  const workDir = String(treeInfo.workDir);

  // 触发清理前核对父进程、后代进程和便携版内的临时文件。
  assert.ok(path.basename(workDir).startsWith('pocket_asr_'));
  assert.equal(path.dirname(workDir), path.join(root, 'portable', 'runtime', 'asr-temp'));
  assert.deepEqual(fs.readdirSync(sandboxTmp), []);
  assert.equal(isPidAlive(recordedParentPid), true, '清理前父 Python 进程应处于存活状态');
  assert.equal(isPidAlive(recordedDescendantPid), true, '清理前后代子进程应处于存活状态');
  assert.equal(fs.existsSync(path.join(workDir, 'stream.mp4')), true, '清理前临时媒体文件应存在于磁盘');

  // 调用生产清理函数（不手工杀任何 PID）
  video.cleanupActiveTranscribeJobs();

  await assert.rejects(
    pending,
    (err) => err?.code === 'TRANSCRIPTION_ABORTED_BY_SHUTDOWN' && err?.abortedByShutdown === true
  );

  // 等待异步 taskkill /T /F 与 rmDirWithRetry 完成，然后由外部先验核对进程树与临时目录均已被生产代码彻底清理
  await waitForCondition(
    () => !isPidAlive(recordedParentPid) && !isPidAlive(recordedDescendantPid) && !fs.existsSync(workDir),
    5000,
    'parentPid, descendantPid and pocket_asr_* workDir cleaned by production cleanupActiveTranscribeJobs'
  );

  assert.equal(isPidAlive(recordedParentPid), false, '父 Python 进程必须已被生产清理函数终止');
  assert.equal(isPidAlive(recordedDescendantPid), false, '后代子进程必须已被生产清理函数整树终止无残留');
  assert.equal(fs.existsSync(workDir), false, '生产登记的 pocket_asr_* 临时目录必须已被彻底删除');
});

test('18. 摘要与分段解析深层绕过拦截：字段内部代码围栏、带说明前缀 JSON 空壳及独立 {} 均须落为 error（不误伤外层围栏与多行纯文本）', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-v4-summary-bypass-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const envConfig = { envMode: 'test', isolated: true, dataDir: root, dataReadOnly: false };
  const store = new PocketStore(root, { envConfig });

  const shortTranscript = '这是一段已提取并落盘的视频人声逐字稿，遇到任何 JSON 字段内嵌围栏或空壳绕过都必须完好保留。';
  const filler = '确定性语法扫描必须先按 JSON 字符串转义边界识别完整结构，防止字段内部代码围栏劫持解析器。';
  const headAnchor = '【开篇锚点：JSON词法优先】';
  const tailAnchor = '【收尾锚点：外层围栏兼容】';
  const hugeTranscript = `${headAnchor}。${filler.repeat(1650)}${tailAnchor}。`;
  assert.ok(hugeTranscript.length > TRANSCRIPTION_POLICY.directSummaryMaxChars + 5000);

  const taskSpecs = [
    { id: 'final-fence-in-array', huge: false, rawFinal: '{"summary":["```结论```"]}' },
    { id: 'final-fence-in-points', huge: false, rawFinal: '{"summary":{},"points":["```示例```"]}' },
    { id: 'final-bare-empty-brace', huge: false, rawFinal: '{}' },
    { id: 'final-prefixed-empty-json', huge: false, rawFinal: '结果如下\n{"summary":"  ","points":[]}' },
    { id: 'chunk-prefixed-empty-json', huge: true, badChunk: '结果如下\n{"summary":"  ","points":[]}' },
    { id: 'chunk-bare-empty-brace', huge: true, badChunk: '{}' },
    { id: 'chunk-fence-in-points', huge: true, badChunk: '{"summary":{},"points":["```示例```"]}' },
    {
      id: 'valid-outer-fenced-json',
      huge: true,
      fencedChunk: true,
      rawFinal: '```json\n' + JSON.stringify({
        title: '外层围栏正常解析',
        category: '工程治理',
        summary: '外层代码围栏包裹的合法 JSON 摘要，即使正文提及 ```code``` 语法也能正常解析。',
        points: ['保留开篇锚点', '保留收尾锚点']
      }) + '\n```'
    },
    {
      id: 'valid-multiline-plaintext',
      huge: false,
      rawFinal: '合法多行纯文本首行核心结论概要。\n- 关键论据与执行要点一\n- 关键论据与执行要点二'
    }
  ];

  store.tasks = taskSpecs.map((spec, idx) => ({
    id: spec.id,
    kind: 'video',
    title: `测试任务-${spec.id}`,
    videoUrl: `https://www.douyin.com/video/794000000000000000${idx + 1}`,
    summary: '正在调用内部 AI 引擎解析并展开总结要点…',
    points: ['旧占位要点'],
    aiStatus: 'summarizing',
    done: false,
    createdAt: Date.now()
  }));
  store.persistTasks();

  const specById = new Map(taskSpecs.map((s) => [s.id, s]));
  const finalCalls = new Map();

  const engine = new PocketAiEngine({
    store,
    envConfig,
    mockTranscriber: async (url) => {
      const idx = Number(url.slice(-1)) - 1;
      const spec = taskSpecs[idx];
      return {
        videoId: url.slice(-19),
        title: `测试任务-${spec.id}`,
        durationSec: spec.huge ? 10800 : 360,
        transcript: spec.huge ? hugeTranscript : shortTranscript
      };
    },
    mockLlmCompleter: async (req) => {
      const spec = specById.get(req.taskId);
      if (req.phase === 'chunk') {
        if (spec.badChunk && req.chunkIndex === 1) {
          return { modelUsedLabel: 'mock/chunk', rawOutput: spec.badChunk };
        }
        const lines = [
          `- 第 ${req.chunkIndex + 1} 段提炼核心观点`,
          req.userPromptText.includes(headAnchor) ? `- 含 ${headAnchor}` : '',
          req.userPromptText.includes(tailAnchor) ? `- 含 ${tailAnchor}` : ''
        ].filter(Boolean).join('\n');
        return {
          modelUsedLabel: 'mock/chunk',
          rawOutput: spec.fencedChunk ? `\`\`\`markdown\n${lines}\n\`\`\`` : lines
        };
      }
      finalCalls.set(req.taskId, (finalCalls.get(req.taskId) || 0) + 1);
      if (spec.rawFinal !== undefined) {
        return { modelUsedLabel: 'mock/final', rawOutput: spec.rawFinal };
      }
      return {
        modelUsedLabel: 'mock/final',
        rawOutput: JSON.stringify({ title: '漏网假成功', summary: '中间段空壳漏网后的假成功摘要', points: ['漏网'] })
      };
    }
  });

  for (const spec of taskSpecs) {
    engine.enqueueSummarize([spec.id], { deep: false });
    await new Promise((r) => setTimeout(r, 45));
  }

  const saved = new Map(new PocketStore(root, { envConfig }).tasks.map((x) => [x.id, x]));
  for (const spec of taskSpecs) {
    const item = saved.get(spec.id);
    assert.equal(
      item.transcript,
      spec.huge ? hugeTranscript : shortTranscript,
      `任务 ${spec.id} 的已落盘逐字稿必须完整保留`
    );
  }

  assert.deepEqual(
    {
      finalFenceInArray: saved.get('final-fence-in-array').aiStatus,
      finalFenceInPoints: saved.get('final-fence-in-points').aiStatus,
      finalBareEmptyBrace: saved.get('final-bare-empty-brace').aiStatus,
      finalPrefixedEmptyJson: saved.get('final-prefixed-empty-json').aiStatus,
      chunkPrefixedEmptyJson: {
        status: saved.get('chunk-prefixed-empty-json').aiStatus,
        finalCalls: finalCalls.get('chunk-prefixed-empty-json') || 0
      },
      chunkBareEmptyBrace: {
        status: saved.get('chunk-bare-empty-brace').aiStatus,
        finalCalls: finalCalls.get('chunk-bare-empty-brace') || 0
      },
      chunkFenceInPoints: {
        status: saved.get('chunk-fence-in-points').aiStatus,
        finalCalls: finalCalls.get('chunk-fence-in-points') || 0
      },
      validOuterFencedJson: {
        status: saved.get('valid-outer-fenced-json').aiStatus,
        summary: saved.get('valid-outer-fenced-json').summary
      },
      validMultilinePlaintext: {
        status: saved.get('valid-multiline-plaintext').aiStatus,
        summary: saved.get('valid-multiline-plaintext').summary,
        pointsCount: saved.get('valid-multiline-plaintext').points.length
      }
    },
    {
      finalFenceInArray: 'error',
      finalFenceInPoints: 'error',
      finalBareEmptyBrace: 'error',
      finalPrefixedEmptyJson: 'error',
      chunkPrefixedEmptyJson: { status: 'error', finalCalls: 0 },
      chunkBareEmptyBrace: { status: 'error', finalCalls: 0 },
      chunkFenceInPoints: { status: 'error', finalCalls: 0 },
      validOuterFencedJson: {
        status: 'ready',
        summary: '外层代码围栏包裹的合法 JSON 摘要，即使正文提及 ```code``` 语法也能正常解析。'
      },
      validMultilinePlaintext: {
        status: 'ready',
        summary: '合法多行纯文本首行核心结论概要。',
        pointsCount: 2
      }
    },
    '字段内嵌代码围栏、带前缀 JSON 空壳与独立 {} 均须拦截为 error（中间段立即中止不调 final），合法外层围栏与多行纯文本不得误伤'
  );
});

function asrResponseFixture(t, provider) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-asr-schema-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pyEnv = childEnvironment(root);

  const bootstrap = String.raw`
import json
import os
import runpy
import shutil
import subprocess
import sys
import types
from collections import namedtuple

script_path = sys.argv[1]
case_mode = sys.argv[2]

DiskUsage = namedtuple("DiskUsage", ["total", "used", "free"])
shutil.disk_usage = lambda _p: DiskUsage(500 * 1024**3, 200 * 1024**3, int(80 * 1024**3))

class FakeResp:
    def __init__(self, text="", chunks=None):
        self.status_code = 200
        self.text = text
        self.headers = {"Content-Length": "16384"}
        self._chunks = chunks or []
        self.cookies = {"ttwid": ""}
        self.url = "https://www.iesdouyin.com/share/video/7940000000000000019/"
    def raise_for_status(self):
        pass
    def iter_content(self, chunk_size=131072):
        for c in self._chunks:
            yield c
    def __enter__(self):
        return self
    def __exit__(self, *args):
        return False

router = {
    "loaderData": {
        "video_(id)/page": {
            "videoInfoRes": {
                "item_list": [{
                    "desc": "百炼协议校验测试",
                    "author": {"nickname": "讲师"},
                    "video": {
                        "duration": 180000,
                        "play_addr": {"url_list": ["https://cdn.invalid/dash-schema.mp4"]}
                    }
                }]
            }
        }
    }
}

def fake_get(url, **kwargs):
    if "/share/video/" in url:
        return FakeResp(text="<script>window._ROUTER_DATA = " + json.dumps(router) + "</script>")
    return FakeResp(chunks=[b"v" * 16384])

req_mod = types.ModuleType("requests")
req_mod.get = fake_get

def fake_post(url, files=None, **kwargs):
    if files is None:
        return FakeResp()  # 原有的游客标识请求
    # 根据分片名返回结果，并发时请求顺序不固定。
    name = files["file"][0]
    if name == "seg_001.mp3":
        data = {"missing_text_key": {}, "none_text_val": {"text": None},
                "valid_silence": {"text": ""}, "normal": {"text": "第二段原话"}}[case_mode]
    else:
        data = {"text": {"seg_000.mp3": "第一段开场完整原话", "seg_002.mp3": "第三段收尾完整原话"}[name]}
    return types.SimpleNamespace(status_code=200, json=lambda: data)

req_mod.post = fake_post
req_mod.RequestException = RuntimeError
req_mod.Timeout = TimeoutError
req_mod.ConnectionError = ConnectionError
req_mod.HTTPError = RuntimeError
sys.modules["requests"] = req_mod

ff_mod = types.ModuleType("imageio_ffmpeg")
ff_mod.get_ffmpeg_exe = lambda: "fake-ffmpeg"
sys.modules["imageio_ffmpeg"] = ff_mod

class FakePopen:
    def __init__(self, cmd, **kwargs):
        self.returncode = 0
        for i in range(3):
            seg = cmd[-1].replace("%03d", f"{i:03d}")
            with open(seg, "wb") as f:
                f.write(b"a" * 2048)
    def poll(self):
        return 0
    def communicate(self, timeout=None):
        return (b"", b"")
subprocess.Popen = FakePopen

dash_mod = types.ModuleType("dashscope")
idx_box = {"n": 0}

class FakeDashConversation:
    @staticmethod
    def call(**kwargs):
        idx_box["n"] += 1
        k = idx_box["n"]
        assert kwargs["messages"][1]["content"][0]["audio"].startswith("file://")
        if k == 1:
            content = [{"text": "第一段开场完整原话"}]
        elif k == 2 and case_mode == "no_choices":
            return types.SimpleNamespace(status_code=200, message="", output=types.SimpleNamespace(choices=[]))
        elif k == 2 and case_mode == "missing_content":
            content = []
        elif k == 2 and case_mode == "missing_text_key":
            content = [{}]
        elif k == 2 and case_mode == "none_text_val":
            content = [{"text": None}]
        elif k == 2 and case_mode == "valid_silence":
            content = [{"text": ""}]
        else:
            content = [{"text": "第三段收尾完整原话"}]
        message = types.SimpleNamespace(content=content)
        choice = types.SimpleNamespace(message=message)
        return types.SimpleNamespace(status_code=200, message="", output=types.SimpleNamespace(choices=[choice]))

dash_mod.MultiModalConversation = FakeDashConversation
sys.modules["dashscope"] = dash_mod

sys.argv = [script_path]
runpy.run_path(script_path, run_name="__main__")
`;

  return (mode) => {
    const res = childProcess.spawnSync(
      'python',
      ['-I', '-S', '-B', '-X', 'utf8', '-c', bootstrap, PYTHON_SCRIPT, mode],
      {
        cwd: root,
        env: pyEnv,
        input: JSON.stringify({
          shareUrl: 'https://www.douyin.com/video/7940000000000000019',
          apiKey: 'offline-test',
          provider,
          workDir: path.join(root, `work-${mode}`),
          policy: TRANSCRIPTION_POLICY
        }),
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10000
      }
    );
    if (res.error) throw res.error;
    assert.equal(res.status, 0, res.stderr);
    return {
      json: JSON.parse(res.stdout.trim().split(/\r?\n/).at(-1)),
      stderr: res.stderr
    };
  };
}

test('19. DashScope SDK 漏段保护与合法静音段区分：缺 choices、content、text 或 text 非字符串须报错中止，显式 text="" 正常通过', (t) => {
  const runCase = asrResponseFixture(t, 'dashscope');
  const noChoices = runCase('no_choices');
  const missingContent = runCase('missing_content');
  const missingKey = runCase('missing_text_key');
  const noneVal = runCase('none_text_val');
  const validSilence = runCase('valid_silence');

  assert.deepEqual(
    {
      noChoicesOk: noChoices.json.ok,
      missingContentOk: missingContent.json.ok,
      missingKeyOk: missingKey.json.ok,
      noneValOk: noneVal.json.ok,
      validSilenceOk: validSilence.json.ok,
      validSilenceText: validSilence.json.text
    },
    {
      noChoicesOk: false,
      missingContentOk: false,
      missingKeyOk: false,
      noneValOk: false,
      validSilenceOk: true,
      validSilenceText: '第一段开场完整原话 第三段收尾完整原话'
    },
    'DashScope 返回缺 choices、content、text 或 text=None 时必须判败，显式 text="" 必须正常通过'
  );
});

test('20. 硅基流动三段转写：缺失或空值 text 不得计为完成，保留合法静音和正常语序', (t) => {
  const runCase = asrResponseFixture(t, 'siliconflow');
  const normal = runCase('normal').json;
  const silent = runCase('valid_silence').json;
  assert.equal(normal.ok, true, normal.error);
  assert.equal(normal.text, '第一段开场完整原话 第二段原话 第三段收尾完整原话');
  assert.equal(silent.ok, true, silent.error);
  assert.equal(silent.text, '第一段开场完整原话 第三段收尾完整原话');
  const missing = runCase('missing_text_key');
  const none = runCase('none_text_val');
  assert.deepEqual([missing.json.ok, none.json.ok], [false, false]);
  for (const { json, stderr } of [missing, none]) {
    assert.equal(json.text, undefined);
    assert.match(json.error, /硅基流动.*text/);
    assert.doesNotMatch(stderr, /"doneSegments":\s*3\b/);
  }
});
