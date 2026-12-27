'use strict';

const fs = require('node:fs');
const { toLocalDateStr } = require('./store');
const { createTransactions } = require('./ingest-transactions');
const { createDelivery } = require('./ingest-delivery');
const { createInbox } = require('./ingest-inbox');
const { createSummaryRecovery } = require('./ingest-summary');

function materialize(row) {
  const createdAt = row.createdAt ?? Date.now();
  const videoUrl = row.videoUrl || (row.videoId
    ? 'https://www.douyin.com/' + (row.kind === 'note' ? 'note/' : 'video/') + row.videoId : '');
  const kind = row.kind || (videoUrl ? (/\/note\//.test(videoUrl) ? 'note' : 'video') : 'text');
  const queued = row.ingestSummary === 'queued';
  const title = row.title || (row.summary || row.rawText || '').split(/\r?\n/)[0].slice(0, 32) ||
    (videoUrl ? '新传入视频待总结' : '未命名待办');
  return {
    ...row, title, kind, videoUrl, createdAt, createdDate: row.createdDate || toLocalDateStr(createdAt),
    author: row.author || 'Agent 推送', category: row.category || (videoUrl ? '视频学习' : '日常待办'),
    aiStatus: queued ? 'summarizing' : 'ready',
    summary: row.summary || (queued ? '正在调用内部 AI 引擎解析并展开总结要点…' : title),
    points: row.points || [], imageUrls: [], done: false, note: null
  };
}

// 外部投递不会把任意链接交给后台浏览器或下载器。手动新建不走这个入口。
function acceptsTask(task, summarize) {
  if (!task.videoUrl || !summarize) return true;
  const url = new URL(task.videoUrl);
  return !url.port && url.protocol === 'https:' &&
    ['www.douyin.com', 'douyin.com', 'v.douyin.com', 'www.iesdouyin.com', 'iesdouyin.com'].includes(url.hostname);
}

function createRestrictedIngest({ store, access, context, enqueueSummarize, onChanged }) {
  let closed = false;
  let inbox;
  let scanning;
  const isWritable = () => !closed && !store.readOnly && !context.dataReadOnly;
  // HTTP、文件、恢复使用同一队列。同步 UI 写入仍通过 PocketStore 的原件校验；
  // 两次微任务之间若已有更新，不用旧快照覆盖新记录。
  let revision;
  const transact = createTransactions({
    isWritable,
    load() {
      revision = store.committed.get(store.tasksFile);
      return store.tasks;
    },
    save(next, before) {
      if (!isWritable() || store.tasks !== before || revision !== store.committed.get(store.tasksFile)) return false;
      const added = next.length - before.length;
      for (let i = 0; i < added; ++i) next[i] = materialize(next[i]);
      try {
        store.writeJsonAtomic(store.tasksFile, next);
      } catch (err) {
        if (err.primaryCommitted) throw err;
        return false;
      }
      store.tasks = next;
      return true;
    }
  });
  const recovery = createSummaryRecovery(transact);
  function delivery() {
    return createDelivery({ access, context, transact, acceptsTask,
      autoSummarize: Boolean(store.settings.ai?.autoSummarize) });
  }

  async function dispatch() {
    // 引擎串行运行。未真正开始的任务保留 queued，退出后仍可恢复。
    const ids = await recovery.queued();
    if (ids?.length && isWritable()) enqueueSummarize(ids, { deep: false, ingestClaim: true });
  }

  async function accepted(result) {
    if (result.ingestedCount) {
      onChanged('agent-ingest');
      if (result.queuedSummarizeCount) await dispatch();
    }
    return result;
  }

  async function resume() {
    if (!isWritable()) return;
    // 上次提交后失去回执的请求需人工决定是否重试，不能因为重启再次计费。
    const result = await transact(rows => {
      let changed = false;
      const next = rows.map(row => {
        if (row.ingestSummary !== 'pending' || row.aiStatus !== 'summarizing') return row;
        changed = true;
        return { ...row, aiStatus: 'error', summary: '上次总结结果未确认，请核对后再手动重试。' };
      });
      return changed ? { next } : {};
    });
    if (result.state === 'committed') onChanged('agent-recovery');
    if (store.settings.ai?.autoSummarize) await dispatch();
  }

  async function scanInbox() {
    if (!isWritable()) return [];
    if (scanning) return scanning;
    inbox ??= createInbox({
      directory: store.inboxDir, allowedRoot: store.dataDir, isWritable,
      submit: (payload, opts) => delivery().receive(payload, opts).then(accepted),
      readFile(file) {
        if (fs.lstatSync(file).size > 25 * 1024 * 1024) throw new Error('Inbox file too large');
        return fs.readFileSync(file);
      }
    });
    scanning = inbox.scan().finally(() => { scanning = null; });
    return scanning;
  }

  return {
    post: (credentials, payload) => delivery().post(credentials, payload).then(accepted),
    scanInbox, resume,
    stop() { closed = true; }
  };
}

module.exports = { createRestrictedIngest };
