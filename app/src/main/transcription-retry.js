'use strict';

// 与独立 Python 调用共用一份策略。无输出、无实质进展、总预算分别计时。
const TRANSCRIPTION_POLICY = Object.freeze(require('./transcription-policy.json'));

const RETRYABLE_ERRORS = new Set([
  'TRANSCRIPTION_IDLE_TIMEOUT',
  'TRANSCRIPTION_STALL_TIMEOUT',
  'TRANSCRIPTION_HARD_TIMEOUT',
  'TRANSCRIPTION_PROCESS_CRASHED',
  'VIDEO_MEDIA_RESOLVE_FAILED'
]);

/**
 * 根据已知视频秒数与总切片数动态派生安全总上限（不再用固定的 12 分钟一刀切长视频）
 */
function computeDynamicHardTimeoutMs({
  durationSec = 0,
  totalSegments = 0,
  policy = TRANSCRIPTION_POLICY
} = {}) {
  const dur = Math.max(0, Number(durationSec) || 0);
  const segs = Math.max(0, Math.round(Number(totalSegments) || 0));
  if (dur <= 0 && segs <= 0) {
    return policy.baseSafetyCeilingMs;
  }
  const byDuration = dur > 0
    ? policy.dynamicBaseOverheadMs + Math.ceil(dur * policy.durationFactorMsPerSec)
    : 0;
  const bySegments = segs > 0
    ? policy.dynamicBaseOverheadMs + segs * policy.perSegmentBudgetMs
    : 0;
  return Math.max(policy.baseSafetyCeilingMs, byDuration, bySegments);
}

/**
 * 当云端语音识别每完成一个新片段时，按剩余段数计算从当前时刻起应保留的最小剩余安全窗口
 */
function computeRemainingSegmentWindowMs({
  doneSegments = 0,
  totalSegments = 0,
  policy = TRANSCRIPTION_POLICY
} = {}) {
  const total = Math.max(0, Math.round(Number(totalSegments) || 0));
  const done = Math.max(0, Math.min(total, Math.round(Number(doneSegments) || 0)));
  const remaining = Math.max(0, total - done);
  return Math.max(
    policy.stallTimeoutMs * 2,
    policy.remainingSegmentBaseMs + remaining * policy.perSegmentBudgetMs
  );
}

/**
 * 当媒体流处于活跃字节下载阶段时，从当前时刻起应保留的最小滚动安全窗口
 */
function computeDownloadActiveWindowMs(policy = TRANSCRIPTION_POLICY) {
  const p = policy || TRANSCRIPTION_POLICY;
  return Math.max(
    (Number(p.stallTimeoutMs) || TRANSCRIPTION_POLICY.stallTimeoutMs) * 2,
    Number(p.downloadActiveWindowMs) || TRANSCRIPTION_POLICY.downloadActiveWindowMs
  );
}

/**
 * 当下载完毕进入本地 FFmpeg 抽离音轨切片阶段时，按时长与文件体积派生安全窗口（与 Python 侧公式同源）
 */
function computeFfmpegPhaseWindowMs({
  durationSec = 0,
  streamBytes = 0,
  policy = TRANSCRIPTION_POLICY
} = {}) {
  const p = policy || TRANSCRIPTION_POLICY;
  const baseSec = Math.max(TRANSCRIPTION_POLICY.ffmpegMinBaseSec, Number(p.ffmpegBaseTimeoutSec) || TRANSCRIPTION_POLICY.ffmpegBaseTimeoutSec);
  const perMinSec = Math.max(TRANSCRIPTION_POLICY.ffmpegMinPerMinuteSec, Number(p.ffmpegPerMinuteTimeoutSec) || TRANSCRIPTION_POLICY.ffmpegPerMinuteTimeoutSec);
  const durMin = Math.max(0, Number(durationSec) || 0) / 60;
  const sizeMin = Math.max(0, Number(streamBytes) || 0) / (1024 * 1024) / TRANSCRIPTION_POLICY.ffmpegMiBPerMinute;
  const estMinutes = Math.max(durMin, sizeMin);
  const ffmpegTimeoutSec = Math.max(baseSec, Math.round(baseSec + estMinutes * perMinSec));
  return (ffmpegTimeoutSec + TRANSCRIPTION_POLICY.ffmpegGraceSec) * 1000;
}

/**
 * 将超长逐字稿按自然句读/段落边界切分为若干分段，绝不静默砍掉结尾内容
 */
function splitTranscriptIntoChunks(text, targetChars = TRANSCRIPTION_POLICY.chunkSummaryTargetChars) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  const limit = Math.max(200, Math.round(Number(targetChars) || TRANSCRIPTION_POLICY.chunkSummaryTargetChars));
  if (clean.length <= limit) return [clean];

  const chunks = [];
  let cursor = 0;
  const minBreakOffset = Math.floor(limit * 0.6);
  const breakChars = new Set(['\n', '。', '！', '？', '；', '.', '!', '?', ';', '，', ',', ' ']);

  while (cursor < clean.length) {
    const remaining = clean.length - cursor;
    if (remaining <= limit) {
      const tail = clean.slice(cursor).trim();
      if (tail) chunks.push(tail);
      break;
    }
    let end = cursor + limit;
    let splitAt = -1;
    for (let i = end; i >= cursor + minBreakOffset; i--) {
      if (breakChars.has(clean[i - 1])) {
        splitAt = i;
        break;
      }
    }
    if (splitAt <= cursor) {
      splitAt = end;
    }
    const piece = clean.slice(cursor, splitAt).trim();
    if (piece) chunks.push(piece);
    cursor = splitAt;
  }
  return chunks;
}

function canResumeTask(task, options) {
  if (!task || task.done || !options.autoSummarize || options.isolated || options.readOnly) return false;
  if (['queued', 'pending'].includes(task.ingestSummary)) return false;
  if (['note', 'image', 'file', 'text'].includes(task.kind)) return task.aiStatus === 'summarizing';
  if (task.kind !== 'video' || !options.hasAsrKey) return false;
  if (task.transcript) return task.aiStatus === 'summarizing';
  if (task.transcriptionAutoRetryCount) return false;
  return task.aiStatus === 'summarizing' ||
    (task.aiStatus === 'error' && RETRYABLE_ERRORS.has(task.transcriptionErrorCode));
}

function selectStartupRetryTaskIds(tasks, options) {
  return tasks.filter(task => canResumeTask(task, options)).map(task => task.id);
}

module.exports = {
  TRANSCRIPTION_POLICY,
  RETRYABLE_ERRORS,
  computeDynamicHardTimeoutMs,
  computeRemainingSegmentWindowMs,
  computeDownloadActiveWindowMs,
  computeFfmpegPhaseWindowMs,
  splitTranscriptIntoChunks,
  canResumeTask,
  selectStartupRetryTaskIds
};
