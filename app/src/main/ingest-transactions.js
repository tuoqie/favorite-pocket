'use strict';

// 同一实例的收件、投递和总结共用一个写入入口。load 必须读取最新快照，
// save(next, before) 需在写入时核对原件并原子替换。只有明确没写入才返回 false。
function createTransactions(store) {
  let tail = Promise.resolve();

  async function execute(plan) {
    let change;
    try {
      if (store.isWritable() !== true) return { state: 'failed' };
      const rows = await store.load();
      if (!Array.isArray(rows)) return { state: 'failed' };
      change = plan(rows);
      if (!change.next) return { state: 'unchanged', value: change.value };
      if (store.isWritable() !== true) return { state: 'failed' };
      const saved = await store.save(change.next, rows);
      const state = saved === true ? 'committed' : saved === false ? 'failed' : 'pending';
      return { state, value: change.value };
    } catch {
      // 主文件已落盘但备份或回执失败时，不能报告“未写入”。
      return change?.next ? { state: 'pending', value: change.value } : { state: 'failed' };
    }
  }

  return function transact(plan) {
    const result = tail.then(() => execute(plan));
    tail = result.then(() => undefined);
    return result;
  };
}

module.exports = { createTransactions };
