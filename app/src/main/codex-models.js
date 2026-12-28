'use strict';

// 与 Codex 的模型目录协议对齐。这里只请求账号的清单，不调用生成接口。
const MODELS_URL = 'https://chatgpt.com/backend-api/codex/models?client_version=0.180.0';

async function fetchCodexModels(credential, builtins, signal) {
  const response = await fetch(MODELS_URL, {
    headers: {
      Authorization: 'Bearer ' + credential.access,
      'ChatGPT-Account-Id': credential.accountId,
      Accept: 'application/json'
    },
    signal, redirect: 'error', credentials: 'omit', cache: 'no-store'
  });
  if (!response.ok) throw new Error('无法获取订阅模型');
  const { models } = await response.json();
  if (!Array.isArray(models)) throw new Error('模型清单格式无效');

  // 仅使用本地 SDK 的聊天协议和服务地址。远端不能覆盖请求地址、请求头或凭据。
  const known = builtins.filter(m => m.type === 'chat' && m.api === 'openai-codex-responses');
  const unique = new Map();
  for (const item of models) {
    const id = item?.slug;
    if (item?.visibility !== 'list' || typeof id !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id) || unique.has(id)) continue;
    const local = known.find(m => m.id === id);
    const template = local || known.at(-1);
    const input = item.input_modalities ?? local?.input ?? ['text'];
    if (!template || !Array.isArray(input) || !input.includes('text')) continue;
    const name = typeof item.display_name === 'string' ? item.display_name.trim().slice(0, 100) : '';
    unique.set(id, {
      priority: Number.isFinite(item.priority) ? item.priority : Infinity,
      model: { ...template, id, name: name || id, input: input.includes('image') ? ['text', 'image'] : ['text'] }
    });
  }
  // 空目录也是账号的有效答复，不能继续使用上次缓存的型号。
  return [...unique.values()].sort((a, b) => a.priority - b.priority).map(item => item.model);
}

module.exports = { fetchCodexModels };
