const { contextBridge, ipcRenderer } = require('electron');

async function invokeWrite(channel, ...args) {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (result?.writeFailure?.code === 'STORE_READ_ONLY') throw result.writeFailure;
  return result;
}

contextBridge.exposeInMainWorld('pocketBridge', {
  // 窗口鼠标穿透与交互控制
  setIgnoreMouse: (ignore) => ipcRenderer.send('window:set-ignore-mouse', Boolean(ignore)),
  focusWindow: () => ipcRenderer.send('window:focus'),
  openExternal: (url) => ipcRenderer.invoke('system:open-external', url),
  pickLocalFile: (kind) => invokeWrite('system:pick-file', kind),

  // 任务与笔记读写
  getBootstrap: () => ipcRenderer.invoke('pocket:bootstrap'),
  createTask: (payload) => invokeWrite('pocket:create-task', payload),
  ingestBatchText: (rawText) => invokeWrite('pocket:ingest-batch-text', rawText),
  saveNote: (id, text) => invokeWrite('pocket:save-note', { id, text }),
  setDone: (id, done) => invokeWrite('pocket:set-done', { id, done }),
  deferTask: (id) => invokeWrite('pocket:defer-task', id),
  deleteTask: (id) => invokeWrite('pocket:delete-task', id),
  clearCompleted: () => invokeWrite('pocket:clear-completed'),

  // 设置更新（拉链高度记忆、钉住开关、单双栏记忆、AI 配置）
  updateSettings: (patch) => invokeWrite('pocket:update-settings', patch),

  // pi-ai / Codex OAuth 连接与内部总结
  getAiStatus: () => ipcRenderer.invoke('ai:status'),
  refreshCodexModels: () => invokeWrite('ai:refresh-codex-models'),
  startOAuthLogin: (providerId, method) => invokeWrite('ai:oauth-login', { providerId, method }),
  submitOAuthCode: (code) => invokeWrite('ai:oauth-code', code),
  cancelOAuthLogin: () => ipcRenderer.invoke('ai:oauth-cancel'),
  logoutProvider: (providerId) => invokeWrite('ai:oauth-logout', providerId),
  summarizeTask: (id, deep) => invokeWrite('ai:summarize-task', { id, deep }),
  summarizeDraft: (draft) => invokeWrite('ai:summarize-draft', draft),
  syncDouyinFavorites: (count) => invokeWrite('ai:sync-douyin-favorites', count),

  // 抖音自动同步状态与面板内两阶段扫码登录
  getDouyinStatus: () => ipcRenderer.invoke('douyin:status'),
  beginDouyinQrLogin: (force = false) => invokeWrite('douyin:qr-begin', Boolean(force)),
  completeDouyinQrLogin: () => invokeWrite('douyin:qr-complete'),

  // 主进程实时事件订阅（外部 Agent 推入新任务、跨零点刷新、AI 流式进度、托盘命令）
  onStatePush: (cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on('pocket:push-state', fn);
    return () => ipcRenderer.removeListener('pocket:push-state', fn);
  },
  onAiProgress: (cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on('ai:progress', fn);
    return () => ipcRenderer.removeListener('ai:progress', fn);
  },
  onHostCommand: (cb) => {
    const fn = (_e, cmd) => cb(cmd);
    ipcRenderer.on('pocket:host-command', fn);
    return () => ipcRenderer.removeListener('pocket:host-command', fn);
  }
});
