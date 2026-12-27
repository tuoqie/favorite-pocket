'use strict';
const fs = require('node:fs');
const path = require('node:path');

// 已清零的几类旧写法，逐处检查。删掉一处不能抵消别处新增的一处。
const fields = [
  'idleTimeoutMs', 'stallTimeoutMs', 'baseSafetyCeilingMs', 'downloadActiveWindowMs',
  'dynamicBaseOverheadMs', 'perSegmentBudgetMs', 'durationFactorMsPerSec',
  'remainingSegmentBaseMs', 'downloadProgressBytes', 'downloadProgressSec',
  'segmentSeconds', 'ffmpegBaseTimeoutSec', 'ffmpegPerMinuteTimeoutSec',
  'ffmpegMinBaseSec', 'ffmpegMinPerMinuteSec', 'ffmpegMiBPerMinute', 'ffmpegGraceSec',
  'maxTempStreamBytes', 'minFreeDiskBytes', 'lowPriorityDurationSec',
  'directSummaryMaxChars', 'chunkSummaryTargetChars'
];
const bindings = [
  'IDLE_TIMEOUT_MS', 'STALL_TIMEOUT_MS', 'HARD_TIMEOUT_MS', 'maxDirectChars', 'targetChunkChars',
  'segment_seconds', 'ffmpeg_base_timeout', 'ffmpeg_per_min_timeout', 'max_stream_bytes', 'min_free_disk_bytes',
  'progress_step'
];
const literal = '\\s*(?:\\(\\s*)*[+-]?\\d';
const field = '(?:' + fields.join('|') + ')';
const assignment = new RegExp('\\b(?:' + [...fields, ...bindings].join('|') + ')\\s*=' + literal, 'g');
const property = new RegExp('(?:^|[{,])[ \\t]*["\']?' + field + '["\']?\\s*:' + literal, 'gm');
const fallback = new RegExp('\\b' + field + '\\b["\'\\]\\s)]*(?:\\?\\?|\\|\\||\\bor\\b)' + literal, 'g');
const getDefault = new RegExp('\\.get\\(\\s*["\']' + field + '["\']\\s*,' + literal, 'g');

function checkProjectRules(app, files) {
  const problems = [];
  const read = name => fs.readFileSync(path.join(app, name), 'utf8');
  const config = 'src/main/transcription-policy.json';
  const policy = JSON.parse(read(config));
  for (const key of fields) {
    if (!Number.isSafeInteger(policy[key]) || policy[key] <= 0) {
      problems.push('[POLICY_CONFIG] ' + config + ' 请为 ' + key + ' 提供正整数');
    }
  }
  for (const file of [...files, 'package.json', 'package-lock.json', 'python/requirements.lock']) {
    const name = path.relative(app, path.resolve(app, file)).replaceAll('\\', '/');
    const main = name.startsWith('src/main/') && /\.(?:py|js)$/.test(name);
    const test = name.startsWith('test/') && name.endsWith('.js');
    if (!main && !test && !['package.json', 'package-lock.json', 'python/requirements.lock'].includes(name)) continue;
    // 只查已知的赋值、配置项与备用值，不按数字全局查找，保留行号。
    const source = (main || test)
      ? read(name).replace(/^[ \t]*(?:\/\/|#).*|\/\*[\s\S]*?\*\//gm, s => s.replace(/[^\n]/g, ' '))
      : read(name);
    function report(rule, pattern, hint) {
      for (const hit of source.matchAll(pattern)) {
        const line = source.slice(0, hit.index).split('\n').length;
        problems.push('[' + rule + '] app/' + name + ':' + line + ' ' + hint);
      }
    }
    if (main) {
      const hint = '转写参数请读取 ' + config + '，不要另写默认值';
      report('POLICY_LITERAL', assignment, hint);
      report('POLICY_LITERAL', property, hint);
      report('POLICY_LITERAL', fallback, hint);
      report('POLICY_LITERAL', getDefault, hint);
      // 以前直接嵌在公式里的参数。仅检查转写模块的特定运算，分钟换算等普通数字不受影响。
      if (name === 'src/main/transcribe-audio.py') {
        report('POLICY_LITERAL', /\b(?:now_ts\s*-\s*last_report_ts\s*>=|vid_size_mb\s*\/)\s*\d/g, hint);
      }
      if (name === 'src/main/transcription-retry.js') {
        report('POLICY_LITERAL', /\b(?:ffmpegTimeoutSec\s*\+|sizeMin\s*=[^\n;]*\/\s*\(1024\s*\*\s*1024\)\s*\/)\s*\d/g, hint);
        report('POLICY_LITERAL', /\b\d[\d_]*(?:\s*\*\s*\d+)*\s*\+\s*remaining\s*\*\s*policy\.perSegmentBudgetMs\b/g, hint);
      }
      if (name !== 'src/main/douyin-url.js' && name.endsWith('.js')) {
        report('DUPLICATE_WORK_ID', /video\|note[^\n;]*modal_id=[^\n;]*\\d\{10,24\}/g, '分享和转写请复用 douyin-url.js 的 extractWorkId');
      }
    } else if (test && name !== 'test/transcription-fixture.js') {
      report('DUPLICATE_FIXTURE', /^[ \t]*(?:class\s+FakeClock|function\s+createFakeProcess)\b/gm, '请复用 transcription-fixture.js');
    } else if (name.endsWith('requirements.lock')) {
      report('RETIRED_DEPENDENCY', /^(?:douyin[-_]mcp[-_]server|mcp|ffmpeg[-_]python|uvicorn)\b/gim, '请移除旧 MCP 转写依赖');
    } else if (name.endsWith('.json')) {
      report('RETIRED_DEPENDENCY', /"(?:[^"]*node_modules\/)?@electron\/packager"\s*:/g, '请使用 scripts/pack-portable.js 并同步依赖锁');
    }
  }
  return problems;
}

module.exports = { checkProjectRules };
