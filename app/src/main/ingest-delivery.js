'use strict';

const { randomUUID } = require('node:crypto');
const { prepareBatch, identityKeys } = require('./ingest-content');

function receipt(items, code) {
  const count = status => items.filter(item => item.status === status).length;
  const ingestedCount = count('added');
  const duplicateCount = count('duplicate');
  const rejectedCount = count('rejected');
  const failedCount = count('failed');
  const pendingCount = count('pending');
  const ok = !code && !rejectedCount && !failedCount && !pendingCount;
  let statusCode = ingestedCount ? 201 : 200;
  if (!ok) {
    if (code === 'UNAUTHORIZED') statusCode = 401;
    else if (code === 'FORBIDDEN') statusCode = 403;
    else if (rejectedCount === items.length) statusCode = 400;
    else if (failedCount === items.length) statusCode = 503;
    else if (pendingCount === items.length) statusCode = 202;
    else statusCode = 207;
  }
  return {
    ok, statusCode, ...(code ? { code } : {}), items,
    ingestedCount, duplicateCount, rejectedCount, failedCount, pendingCount,
    queuedSummarizeCount: items.filter(item => item.summary === 'queued').length
  };
}

function createDelivery({ access, context, transact, autoSummarize = false, acceptsTask }) {
  const { envMode, isolated, instanceId } = context;

  async function deliver(payload, source, authorize, retryIndexes, fileTitle) {
    const denied = authorize();
    if (denied) return receipt([], denied);
    const { entries, code } = prepareBatch(payload, { autoSummarize });
    for (const entry of entries) {
      if (!entry.code && acceptsTask && !acceptsTask(entry.task, entry.summarize)) entry.code = 'RESOURCE_DENIED';
    }
    // 重试下标仅由可信收件器产生。仍要先检查整份原件的日期。
    const indexes = retryIndexes ?? entries.map((_, i) => i);
    if (!Array.isArray(indexes) || !indexes.length || new Set(indexes).size !== indexes.length ||
        indexes.some(i => !Number.isSafeInteger(i) || i < 0 || i >= entries.length)) {
      return receipt([], 'INVALID_BATCH');
    }
    const items = indexes.map(index => entries[index].code
      ? { index, status: 'rejected', summary: 'none', code: entries[index].code }
      : { index, status: 'failed', summary: 'none' });
    if (code || items.every(item => item.status === 'rejected')) return receipt(items, code);

    const { state, value } = await transact(rows => {
      const revoked = authorize();
      if (revoked) return { value: revoked };
      const known = new Set();
      for (const task of rows) {
        // 旧同步记录的已存作品号可信，即使其短链本身不能离线解析。
        if (typeof task.videoId === 'string' && /^\d{8,24}$/.test(task.videoId)) known.add('work:' + task.videoId);
        for (const key of identityKeys(task)) known.add(key);
        for (const key of task.ingestKeys || []) known.add(key);
      }
      const staged = new Set();
      const additions = [];
      for (const item of items) {
        if (item.status === 'rejected') continue;
        const { task, keys, summarize } = entries[item.index];
        if (keys.some(key => known.has(key))) {
          item.status = 'duplicate';
          continue;
        }
        // 依赖本批新增的重复项也要等待写入确认。
        if (keys.some(key => staged.has(key))) {
          item.status = 'repeat';
          continue;
        }
        for (const key of keys) staged.add(key);
        // 纯文档延用文件名作显示标题，仍按原文防重，改名重投也不会新增。
        if (fileTitle && entries.length === 1 && !task.title && !task.videoUrl && !task.videoId) task.title = fileTitle;
        additions.push({ ...task, id: randomUUID(), source, ingestKeys: keys,
          ingestSummary: summarize ? 'queued' : 'none' });
        item.status = 'new';
      }
      return additions.length ? { next: additions.concat(rows) } : {};
    });
    if (value) return receipt([], value);
    for (const item of items) {
      if (item.status !== 'new' && item.status !== 'repeat') continue;
      if (state !== 'committed') {
        item.status = state === 'pending' ? 'pending' : 'failed';
        if (item.status === 'pending' && entries[item.index].summarize) item.summary = 'pending';
      } else if (item.status === 'repeat') {
        item.status = 'duplicate';
      } else {
        item.status = 'added';
        if (entries[item.index].summarize) item.summary = 'queued';
      }
    }
    return receipt(items);
  }

  // B3 只将 post 暴露给已解析请求。环境、操作、来源和重试范围都不读请求体。
  function post(credentials, payload) {
    const request = { envMode, isolated, instanceId, action: 'ingest',
      clientId: credentials?.clientId, token: credentials?.token, origin: credentials?.origin };
    return deliver(payload, 'api', () => {
      const decision = access.authorize(request);
      return decision.allowed === true ? null : decision.code || 'UNAUTHORIZED';
    });
  }

  function receive(payload, { retryIndexes, fileTitle } = {}) {
    return deliver(payload, 'inbox', () => null, retryIndexes, typeof payload === 'string' ? fileTitle : '');
  }

  return { post, receive };
}

module.exports = { createDelivery };
