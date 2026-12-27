'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { decode } = require('../src/main/data-files');

// 只读检查正常退出后的两份快照，不能代替停机、备份和人工核对。
function readSnapshot(dir, name) {
  if (!path.isAbsolute(dir)) throw new Error('必须指定独立副本的绝对路径');
  const file = path.join(dir, name);
  const main = fs.readFileSync(file);
  if (!main.equals(fs.readFileSync(file + '.bak'))) throw new Error('原件与镜像不一致，禁止回退');
  const data = decode(name, main);
  if (!data) throw new Error('副本格式无效，禁止回退');
  return data;
}

function assertSyncRollbackReady(beforeDir, afterDir) {
  const states = [beforeDir, afterDir].map(dir => readSnapshot(dir, 'douyin-sync.json'));
  for (const state of states) {
    if (state.pendingPage != null || state.resumeScan != null || state.historyUncertain) throw new Error('存在未完成的补页或复核，禁止回退');
    if (!state.openId?.trim() || state.baselineInitialized !== true || !Array.isArray(state.knownIds) ||
        state.lastStatus !== 'ok' || !Number.isSafeInteger(state.lastSyncAt) || state.lastSyncAt <= 0) {
      throw new Error('未确认账号和同步成功状态，禁止回退');
    }
  }
  const [before, after] = states;
  if (before.openId !== after.openId || after.lastSyncAt <= before.lastSyncAt || after.lastAddedCount !== 0 ||
      JSON.stringify(before.knownIds) !== JSON.stringify(after.knownIds)) {
    throw new Error('请在同账号下完成补页并再从首页核对一次，确认没有新增、去重记录未变化');
  }
  readSnapshot(afterDir, 'tasks.json');
}

if (require.main === module) {
  try {
    if (process.argv.length !== 4) throw new Error('请提供补齐后的独立副本和再次同步后正常退出的最新副本');
    assertSyncRollbackReady(process.argv[2], process.argv[3]);
    console.log('同步进度预检通过。只检查了副本，仍须另行核对最新笔记、图片和程序版本。');
  } catch (error) {
    console.error(error.code ? '无法安全读取副本，禁止回退' : error.message);
    process.exitCode = 1;
  }
}

module.exports = { assertSyncRollbackReady };
