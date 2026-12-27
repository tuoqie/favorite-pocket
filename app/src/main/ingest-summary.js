'use strict';

// 仅供可信队列使用。任务与排队标记一起提交。旧版 aiStatus 不能作为重试依据。
function createSummaryRecovery(transact) {
  async function list(state) {
    const result = await transact(rows => ({
      value: rows.filter(row => row.ingestSummary === state).map(row => row.id)
    }));
    return result.state === 'unchanged' ? result.value : null;
  }

  async function move(id, from, to) {
    const result = await transact(rows => {
      const index = rows.findIndex(row => row.id === id);
      const task = rows[index];
      if (!task || task.ingestSummary !== from || (from === 'queued' && task.done)) return {};
      const next = rows.slice();
      next[index] = { ...task, ingestSummary: to };
      return { next };
    });
    return result.state;
  }

  // 只有提交方已确认结果落地，或可信恢复入口核对完毕后，才允许核销。
  const confirm = id => move(id, 'pending', 'confirmed');

  async function drain(submit) {
    if (typeof submit !== 'function') throw new TypeError('Missing summary adapter');
    const queued = await list('queued');
    let submitted = 0;
    if (!queued) return { state: 'failed', submitted };
    for (const id of queued) {
      const claimed = await move(id, 'queued', 'pending');
      if (claimed === 'unchanged') continue;
      if (claimed !== 'committed') return { state: claimed, submitted };
      // 不持有写锁等待模型。提交超时、异常、崩溃或回执丢失均保留 pending。
      try {
        submitted++;
        if (await submit(id) === true && await confirm(id) !== 'committed') {
          return { state: 'pending', submitted };
        }
      } catch {
        // 无法证明模型没有收到请求，禁止自动重发。
      }
    }
    const unresolved = await list('pending');
    return { state: !unresolved ? 'failed' : unresolved.length ? 'pending' : 'complete', submitted };
  }

  return { drain, queued: () => list('queued'), pending: () => list('pending'), confirm };
}

module.exports = { createSummaryRecovery };
