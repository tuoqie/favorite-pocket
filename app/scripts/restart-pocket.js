const path = require('path');
const { spawn } = require('child_process');

const rootDir = path.resolve(__dirname, '..', '..');

// 重复启动由正式版的单实例锁接管，唤起已有窗口，避免打断保存。
const exePath = path.join(rootDir, 'release', '收藏口袋-win32-x64', '收藏口袋.exe');
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(POCKET_|ELECTRON_RUN_AS_NODE$|NODE_OPTIONS$)/i.test(key)) delete env[key];
}
const child = spawn(exePath, [], {
  detached: true,
  stdio: 'ignore',
  env
});
child.unref();
