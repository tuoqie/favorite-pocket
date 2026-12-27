'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const assert = require('node:assert/strict');
const { FakeClock, createFakeProcess } = require('./transcription-fixture');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { PocketStore } = require('../src/main/store');
const { PocketAiEngine } = require('../src/main/ai-engine');
const {
  runPythonAudioTranscribe,
  monitorTranscriptionProcess,
  IDLE_TIMEOUT_MS,
  HARD_TIMEOUT_MS
} = require('../src/main/video-transcriber');
const {
  selectStartupRetryTaskIds
} = require('../src/main/transcription-retry');

test('idle transcription timeout exposes a stable retryable error code', async () => {
  assert.equal(IDLE_TIMEOUT_MS, 150000);
  const clock = new FakeClock();
  const proc = createFakeProcess();
  const pending = monitorTranscriptionProcess({
    proc,
    idleTimeoutMs: IDLE_TIMEOUT_MS,
    hardTimeoutMs: HARD_TIMEOUT_MS,
    onTimeout: () => proc.kill(),
    clock
  });
  clock.advance(IDLE_TIMEOUT_MS);

  await assert.rejects(
    pending,
    (err) => err?.code === 'TRANSCRIPTION_IDLE_TIMEOUT' && err?.retryable === true
  );
  assert.equal(proc.killCount, 1);
});

test('hard transcription timeout wins while progress keeps the idle timer alive', async () => {
  assert.equal(HARD_TIMEOUT_MS, 720000);
  const clock = new FakeClock();
  const proc = createFakeProcess();
  const progress = [];
  const pending = monitorTranscriptionProcess({
    proc,
    idleTimeoutMs: IDLE_TIMEOUT_MS,
    hardTimeoutMs: HARD_TIMEOUT_MS,
    onStep: (message) => progress.push(message),
    onTimeout: () => proc.kill(),
    clock
  });
  for (let index = 0; index < 4; index++) {
    clock.advance(IDLE_TIMEOUT_MS - 1);
    proc.stderr.emit('data', Buffer.from(`PROGRESS:offline heartbeat ${index + 1}\n`, 'utf8'));
  }
  clock.advance(HARD_TIMEOUT_MS - clock.now);

  await assert.rejects(
    pending,
    (err) => err?.code === 'TRANSCRIPTION_HARD_TIMEOUT' && err?.retryable === true
  );
  assert.deepEqual(progress, [
    'offline heartbeat 1',
    'offline heartbeat 2',
    'offline heartbeat 3',
    'offline heartbeat 4'
  ]);
  assert.equal(proc.killCount, 1);
});

test('progress and JSON result still complete normally before either timeout', async () => {
  const clock = new FakeClock();
  const proc = createFakeProcess();
  const progress = [];
  const pending = monitorTranscriptionProcess({
    proc,
    idleTimeoutMs: IDLE_TIMEOUT_MS,
    hardTimeoutMs: HARD_TIMEOUT_MS,
    onStep: (message) => progress.push(message),
    clock
  });
  clock.advance(IDLE_TIMEOUT_MS - 1);
  proc.stderr.emit('data', Buffer.from('PROGRESS:offline completed\n', 'utf8'));
  proc.stdout.emit('data', Buffer.from('{"ok":true,"text":"offline result"}\n', 'utf8'));
  proc.emit('close', 0);

  assert.deepEqual(await pending, { ok: true, text: 'offline result' });
  assert.deepEqual(progress, ['offline completed']);
  clock.advance(HARD_TIMEOUT_MS);
  assert.equal(proc.killCount, 0);
});

test('isolated transcriber still blocks the Python subprocess entry', async () => {
  const result = await runPythonAudioTranscribe({
    shareUrl: 'https://test.invalid/offline',
    apiKey: 'sk-offline-test',
    envConfig: { isolated: true, dataReadOnly: false }
  });
  assert.equal(result.isolatedBlocked, true);
});

test('startup retry selection uses stable error state and enforces one claimed attempt', () => {
  const base = {
    kind: 'video',
    done: false,
    transcript: '',
    aiStatus: 'error',
    transcriptionErrorCode: 'TRANSCRIPTION_IDLE_TIMEOUT',
    transcriptionAutoRetryCount: 0
  };
  const tasks = [
    { ...base, id: 'idle' },
    { ...base, id: 'hard', transcriptionErrorCode: 'TRANSCRIPTION_HARD_TIMEOUT' },
    { ...base, id: 'media-resolve', transcriptionErrorCode: 'VIDEO_MEDIA_RESOLVE_FAILED' },
    { ...base, id: 'exhausted', transcriptionAutoRetryCount: 1 },
    { ...base, id: 'done', done: true },
    { ...base, id: 'has-transcript', transcript: 'already complete' },
    { ...base, id: 'transcript-interrupted', aiStatus: 'summarizing', transcript: 'already transcribed' },
    { ...base, id: 'auth-error', transcriptionErrorCode: 'ASR_AUTH_FAILED' },
    { ...base, id: 'legacy-message-only', transcriptionErrorCode: undefined, summary: '连续 150 秒无进度响应' },
    { ...base, id: 'interrupted', aiStatus: 'summarizing', transcriptionErrorCode: '' },
    { ...base, id: 'note-interrupted', kind: 'note', aiStatus: 'summarizing' }
  ];

  assert.deepEqual(
    selectStartupRetryTaskIds(tasks, {
      autoSummarize: true,
      hasAsrKey: true,
      isolated: false,
      readOnly: false
    }),
    ['idle', 'hard', 'media-resolve', 'transcript-interrupted', 'interrupted', 'note-interrupted']
  );
  assert.deepEqual(selectStartupRetryTaskIds(tasks, { autoSummarize: false, hasAsrKey: true }), []);
  assert.deepEqual(selectStartupRetryTaskIds(tasks, { autoSummarize: true, hasAsrKey: false }), ['note-interrupted']);
  assert.deepEqual(selectStartupRetryTaskIds(tasks, { autoSummarize: true, hasAsrKey: true, isolated: true }), []);
  assert.deepEqual(selectStartupRetryTaskIds(tasks, { autoSummarize: true, hasAsrKey: true, readOnly: true }), []);
});

function retryFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-retry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const envConfig = { envMode: 'test', isolated: true, dataDir: root, dataReadOnly: false };
  const store = new PocketStore(root, { envConfig });
  store.tasks = ['a', 'b'].map(id => ({
    id, kind: 'video', title: id, videoUrl: 'https://test.invalid/' + id,
    aiStatus: 'error', transcriptionErrorCode: 'TRANSCRIPTION_HARD_TIMEOUT',
    note: { text: '原始记录' }, done: false, createdAt: Date.now()
  }));
  store.persistTasks();
  const calls = [];
  const engine = new PocketAiEngine({ store, envConfig, mockTranscriber: async url => {
    calls.push(url);
    return { transcript: '', reason: '模拟超时', errorCode: 'TRANSCRIPTION_IDLE_TIMEOUT', retryable: true };
  } });
  const options = { autoSummarize: true, hasAsrKey: true };
  const startup = { startupRetry: () => options };
  return { store, engine, options, startup, calls, reopen: () => new PocketStore(root, { envConfig }) };
}

test('重试真正开始才计次，重开后没有第二次，手动仍可重试，成功后清零', async t => {
  const { store, engine, options, startup, calls, reopen } = retryFixture(t);
  engine.running = true;
  engine.enqueueSummarize(['b'], startup);
  assert.equal(reopen().tasks[1].transcriptionAutoRetryCount, undefined);
  engine.running = false;
  await engine.drainQueue();
  const restarted = reopen();
  assert.equal(restarted.tasks[1].transcriptionErrorCode, 'TRANSCRIPTION_IDLE_TIMEOUT');
  assert.equal(restarted.tasks[1].transcriptionAutoRetryCount, 1);
  assert.deepEqual(selectStartupRetryTaskIds(restarted.tasks, options), ['a']);
  engine.running = true;
  engine.enqueueSummarize(['b'], { deep: true });
  engine.running = false;
  await engine.drainQueue();
  assert.equal(calls.length, 2);
  assert.equal(reopen().tasks[1].transcriptionAutoRetryCount, undefined);
  store.applyAiSummaryResult('b', { aiStatus: 'ready', transcript: '模拟成功文稿' });
  const done = reopen().tasks[1];
  assert.equal(done.transcriptionErrorCode, undefined);
  assert.equal(done.transcriptionAutoRetryCount, undefined);
  assert.equal(done.note.text, '原始记录');
});

test('等待队列期间已完成、关闭自动总结或缺凭据的任务不再执行', async t => {
  const { engine, store, options, startup, calls } = retryFixture(t);
  for (const flag of ['done', 'autoSummarize', 'hasAsrKey', 'isolated', 'readOnly']) {
    engine.running = true;
    engine.enqueueSummarize(['b'], startup);
    assert.equal(engine.queue.length, 1);
    const target = flag === 'done' ? store.tasks[1] : options;
    const previous = target[flag];
    target[flag] = !previous;
    engine.running = false;
    await engine.drainQueue();
    target[flag] = previous;
    assert.equal(calls.length, 0, flag);
  }
});

test('启动恢复不重复安排正在执行的手动任务，也不打断后续任务', async t => {
  const { engine, startup, calls } = retryFixture(t);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const original = engine.mockTranscriber;
  engine.mockTranscriber = async url => { await held; return original(url); };
  engine.running = true;
  engine.enqueueSummarize(['a'], { deep: true });
  engine.running = false;
  const pending = engine.drainQueue();
  engine.enqueueSummarize(['a', 'b'], startup);
  release();
  await pending;
  assert.deepEqual(calls, ['https://test.invalid/a', 'https://test.invalid/b']);
});

test('补试耗尽后重复导入同一条记录，重开不会重新获得补试次数', async t => {
  const { store, engine, options, startup, reopen } = retryFixture(t);
  await engine.summarizeOneTask('b', startup);
  store.ingestTasks([{ id: 'b', kind: 'video', videoUrl: 'https://test.invalid/b', summarize: false }]);
  const restored = reopen().tasks;
  assert.equal(restored.length, 2);
  assert.equal(restored.find(t => t.id === 'b').transcriptionAutoRetryCount, 1);
  assert.deepEqual(selectStartupRetryTaskIds(restored, options), ['a']);
});

test('超时结果会等待进程终止回调', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket_asr_cleanup-test-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const clock = new FakeClock();
  const proc = createFakeProcess();
  let finishTermination;
  let settled = false;
  let caughtError;

  const pending = monitorTranscriptionProcess({
    proc,
    idleTimeoutMs: IDLE_TIMEOUT_MS,
    hardTimeoutMs: HARD_TIMEOUT_MS,
    clock,
    onTimeout: () => new Promise((resolve) => {
      finishTermination = () => {
        fs.rmSync(tempDir, { recursive: true, force: true });
        resolve();
      };
    })
  });
  const observed = pending.catch((err) => {
    settled = true;
    caughtError = err;
  });

  clock.advance(IDLE_TIMEOUT_MS);
  await Promise.resolve();
  assert.equal(settled, false, '超时结果不能早于进程终止回调返回');
  assert.equal(fs.existsSync(tempDir), true, '进程尚未释放前临时目录应保持原状');

  finishTermination();
  await observed;
  assert.equal(caughtError?.code, 'TRANSCRIPTION_IDLE_TIMEOUT');
  assert.equal(fs.existsSync(tempDir), false, '返回超时结果前应完成临时目录清理');
});
