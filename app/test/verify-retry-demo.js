'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const { selectStartupRetryTaskIds } = require('../src/main/transcription-retry');

const failedTask = {
  id: 'retry-demo-task',
  kind: 'video',
  done: false,
  transcript: '',
  aiStatus: 'error',
  transcriptionErrorCode: 'TRANSCRIPTION_IDLE_TIMEOUT',
  transcriptionAutoRetryCount: 0
};

const isolatedSelected = selectStartupRetryTaskIds([failedTask], {
  autoSummarize: true,
  hasAsrKey: true,
  isolated: true,
  readOnly: false
});

assert.deepEqual(isolatedSelected, [], '真实隔离环境必须继续禁止启动自动补试');
console.log('隔离保护断言通过：真实隔离输入选择 0 条补试任务。');

const demoPath = path.join(__dirname, 'retry-demo.js');
const demo = spawnSync(process.execPath, [demoPath], {
  cwd: path.dirname(__dirname),
  encoding: 'utf8',
  timeout: 15000,
  maxBuffer: 1024 * 1024
});

if (demo.error) throw demo.error;
assert.equal(demo.signal, null, '演示不得超时或被终止');
assert.equal(demo.status, 0, `演示进程失败：\n${demo.stderr || demo.stdout}`);
process.stdout.write(demo.stdout);

const resultLine = demo.stdout.split(/\r?\n/).find(line => line.startsWith('演示结果JSON:'));
assert.ok(resultLine, '演示必须提供结构化结果，禁止空跑假绿');
const result = JSON.parse(resultLine.slice('演示结果JSON:'.length));

assert.equal(result.simulated, true, '必须明确标记为模拟演示');
assert.equal(new Set(result.childPids).size, 3, '必须真实启动三个不同的 Node 子进程');
assert.deepEqual(result.callsByStage, [1, 2, 2], '实际调用累计次数必须是 1 → 2 → 2');
assert.deepEqual(result.retryCountByStage, [0, 1, 1], '补试计数必须是 0 → 1 → 1');
assert.deepEqual(result.selectedByStage, [0, 1, 0], '重启选择数必须是 0 → 1 → 0');
assert.equal(result.notePreserved, true, '保存并重开后必须保留原始记录');
assert.equal(result.safetyChecksPassed, true, '引擎隔离、路径探测和凭据防回填断言必须全部通过');

console.log('自动验收通过：隔离保护未改，三次独立进程的模拟结果为 1 → 2 → 2。');
