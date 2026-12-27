'use strict';

const { createHash } = require('node:crypto');
const { isValidTaskDate } = require('./data-files');
const { parseCodexFavoritesOutput, parseSharedVideoText } = require('./store');

const RESERVED_SOURCES = new Set([
  'api', 'codex-list', 'inbox', 'inbox-codex', 'manual',
  'douyin-cli', 'douyin-sync', 'internal', 'system'
]);
const LOCAL_PATH = /^(?:[a-zA-Z]:[\\/]|\\\\|file:)/i;
const PATH_FIELDS = new Set(['filePath', 'localPath', 'attachmentPath']);
const RESOURCE_FIELDS = new Set(['imageUrl', 'imageUrls', 'thumbnail', 'cover']);
const STATE_FIELDS = new Set([
  'note', 'completed', 'done', 'status', 'aiStatus', 'aiError',
  'summaryAttempts', 'deleted', 'updatedAt'
]);
const TEXT_FIELDS = ['title', 'category', 'author', 'duration', 'publishedAt', 'rawText', 'summary'];

function rejected(code) {
  return { code };
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeForFingerprint(value) {
  return cleanText(value).replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n');
}

function linksInText(line) {
  // 先完整保留 @ 前的登录信息交给 canonicalUrl 拒绝，不能在其中的括号处截出另一个网址。
  const urls = line.match(/(?:https?|file):\/\/(?:[^\s/?#]*@)?[^\s"'<>）】，。！？、；)`]+/gi) || [];
  return urls.flatMap(url => url.split(/,(?=(?:https?|file):\/\/)/i))
    .map(stripTrailingMarks);
}

function stripTrailingMarks(value) {
  return value.replace(/[，。！？、；）】)\],.;!?]+$/, '');
}

function isWorkHost(hostname) {
  return /(^|\.)(?:ies)?douyin\.com$/i.test(hostname);
}

function workIdsFromUrl(value) {
  let parsed;
  try {
    parsed = new URL(cleanText(value));
  } catch {
    return [];
  }
  if (!isWorkHost(parsed.hostname)) return [];
  const ids = [];
  // 旧任务中的中文标点可能已经被 URL 序列化为百分号编码。
  let pathname = parsed.pathname;
  try { pathname = decodeURI(pathname); } catch { /* 保留原路径，不能据此猜测编号 */ }
  const pathId = stripTrailingMarks(pathname).match(/\/(?:video|note)\/(\d{8,24})(?:\/|$)/i)?.[1];
  if (pathId) ids.push(pathId);
  for (const candidate of parsed.searchParams.getAll('modal_id')) {
    const id = stripTrailingMarks(candidate);
    if (/^\d{8,24}$/.test(id)) ids.push(id);
  }
  return [...new Set(ids)];
}

function canonicalUrl(value) {
  const raw = cleanText(value);
  if (!raw) return '';
  let parsed;
  try {
    parsed = new URL(raw);
    const clean = stripTrailingMarks(raw);
    if (raw !== clean && isWorkHost(parsed.hostname)) parsed = new URL(clean);
  } catch {
    return '';
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return '';
  parsed.protocol = 'https:';
  parsed.hostname = parsed.hostname.toLowerCase();
  parsed.hash = '';
  for (const key of [...parsed.searchParams.keys()]) {
    if (/^(?:utm_.+|from|share_.+|timestamp|checksum)$/i.test(key)) parsed.searchParams.delete(key);
  }
  parsed.searchParams.sort();
  parsed.pathname = parsed.pathname.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/';
  return parsed.toString().replace(/\/$/, '');
}

function identityKeys(task) {
  if (!task || typeof task !== 'object' || Array.isArray(task)) return [];
  const keys = [];
  const explicitId = cleanText(task.videoId);
  const url = cleanText(task.videoUrl || task.videoInput);
  const urlIds = workIdsFromUrl(url);
  const validExplicitId = /^\d{8,24}$/.test(explicitId) ? explicitId : '';
  const verifiedPair = !validExplicitId || !url || (urlIds.length === 1 && urlIds[0] === validExplicitId);
  const workId = verifiedPair ? (validExplicitId || (urlIds.length === 1 ? urlIds[0] : '')) : '';
  if (workId) keys.push(`work:${workId}`);
  const normalizedUrl = canonicalUrl(url);
  if (normalizedUrl) keys.push(`url:${normalizedUrl}`);
  if (!keys.length) {
    const content = {
      title: normalizeForFingerprint(task.title),
      rawText: normalizeForFingerprint(task.rawText ?? task.content),
      summary: normalizeForFingerprint(task.summary),
      author: normalizeForFingerprint(task.author),
      points: Array.isArray(task.points) ? task.points.map(normalizeForFingerprint).filter(Boolean) : [],
      hashtags: Array.isArray(task.hashtags) ? task.hashtags.map(normalizeForFingerprint).filter(Boolean) : []
    };
    if (Object.values(content).some(value => Array.isArray(value) ? value.length : value)) {
      keys.push(`text:${createHash('sha256').update(JSON.stringify(content)).digest('hex')}`);
    }
  }
  return [...new Set(keys)];
}

function parseBlock(block) {
  const items = [];
  const metadata = [];
  let title = '';
  let author = '';
  let item = {};
  function add(key, value) {
    // 编号和链接可配成同一条，遇到下一份同类字段必须先保留前一条。
    if (Object.hasOwn(item, key)) {
      items.push(item);
      item = {};
    }
    item[key] = value;
  }
  for (const line of block) {
    const header = line.match(/^(?:\*\*)?\d+\s*[.、)）]\s*(.+?)(?:\*\*)?$/);
    const field = line.match(/^(标题|作者|视频发布时间|发布时间|视频\s*ID|作品\s*ID|分享链接|链接)\s*[：:]\s*(.*)$/i);
    const key = field?.[1].replace(/\s+/g, '').toLowerCase();
    const content = field?.[2].replace(/`/g, '').replace(/^\*\*|\*\*$/g, '').trim();
    const links = linksInText(line);
    if (header && !title) title = header[1].replace(/\*\*/g, '').trim();
    if (key === '标题' && !title) title = content;
    if (key === '作者' && content) author = content.startsWith('@') ? content : '@' + content;
    if (key?.endsWith('id')) add('videoId', content);
    if (key?.endsWith('链接') && content && (!links.length || LOCAL_PATH.test(content))) {
      add('videoInput', content);
      continue;
    }
    for (const url of links) add('videoInput', url);
    if (!links.length && (header || key === '标题' || key === '作者' || key?.endsWith('时间'))) {
      metadata.push(line);
    }
  }
  if (Object.keys(item).length) items.push(item);
  if (!items.length) return [title ? { title, rawText: block.join('\n'), summarize: true } : {}];

  // 旧解析器会重排并去重。只复用首条作品的展示信息，不从它接收链接、编号或状态。
  const first = items[0];
  const id = first.videoId || workIdsFromUrl(first.videoInput)[0];
  if (metadata.length && /^\d{8,24}$/.test(id)) {
    const [info] = parseCodexFavoritesOutput([...metadata, '视频 ID：' + id].join('\n'));
    if (info) {
      const { kind, category, duration, publishedAt, hashtags, rawText } = info;
      Object.assign(first, { kind, title: info.title, author: info.author,
        category, duration, publishedAt, hashtags, rawText });
    }
  }
  return items.map((entry, i) => ({ ...(i === 0 ? { title, author } : {}), ...entry, summarize: true }));
}

function parseStructuredText(value) {
  const entire = cleanText(value);
  if (/^\d{8,24}$/.test(entire)) return [{ videoId: entire, summarize: true }];
  const lines = entire.replace(/\r\n?/g, '\n')
    .replace(/(\[[^\]\n]+\])[ \t]*\n[ \t]*(\(https?:\/\/[^)\s]+\))/gi, '$1$2').split('\n');
  const blocks = [];
  let current = [];
  let currentHasIdentity = false;
  let hasStructuredSignal = false;
  for (const sourceLine of lines) {
    const line = sourceLine.trim()
      .replace(/^[>*+-]\s+/, '')
      .replace(/^#{1,6}\s+/, '')
      .replace(/^\*\*(.+)\*\*$/, '$1')
      .replace(/^__(.+)__$/, '$1');
    if (!line) continue;
    const header = line.match(/^(?:\*\*)?(\d+)\s*[.、)）]\s*(.+?)(?:\*\*)?$/);
    const titleStart = /^标题\s*[：:]/.test(line);
    if ((header || (titleStart && currentHasIdentity)) && current.length) {
      // 列表前言不占回执下标。带字段或链接的条目仍要逐条检查。
      if (hasStructuredSignal || currentHasIdentity) blocks.push(current);
      current = [];
      currentHasIdentity = false;
    }
    if (header || /^(?:标题|作者|视频\s*ID|作品\s*ID|分享链接|链接)\s*[：:]/i.test(line)) {
      hasStructuredSignal = true;
    }
    current.push(line);
    if (/(?:视频\s*ID|作品\s*ID|分享链接|链接)\s*[：:]|(?:https?|file):\/\//i.test(line)) {
      currentHasIdentity = true;
    }
  }
  if (current.length) blocks.push(current);

  if (hasStructuredSignal) return blocks.flatMap(parseBlock);

  const loose = [];
  let pending = [];
  for (const rawLine of String(value || '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.trim();
    const urls = linksInText(line);
    if (!urls.length) {
      if (line) pending.push(line);
      continue;
    }
    for (const [index, videoUrl] of urls.entries()) {
      const prefix = index === 0 && pending.length ? `${pending.join('\n')}\n` : '';
      loose.push({ videoUrl, rawText: index === 0 ? prefix + line : videoUrl, summarize: true });
      if (index === 0) pending = [];
    }
  }
  if (pending.length && loose.length) {
    loose[loose.length - 1].rawText += `\n${pending.join('\n')}`;
  }
  return loose.length ? loose : [{ rawText: cleanText(value) }];
}

function unpackInput(input) {
  if (typeof input === 'string') {
    return input.trim() ? { items: parseStructuredText(input) } : null;
  }
  if (Array.isArray(input)) return input.length ? { items: input } : null;
  if (!input || typeof input !== 'object') return null;

  let error = '';
  if (Object.hasOwn(input, 'source')) {
    const source = cleanText(input.source);
    if (typeof input.source !== 'string' || !/^[a-zA-Z0-9._-]{1,64}$/.test(source)) {
      error = 'INVALID_SOURCE';
    }
    if (RESERVED_SOURCES.has(source.toLowerCase())) {
      error = 'INTERNAL_SOURCE_DENIED';
    }
  }
  const wrapped = Object.hasOwn(input, 'tasks') || Object.hasOwn(input, 'rawBatchText') ||
    Object.hasOwn(input, 'codexOutput');
  if (wrapped) {
    if (Object.hasOwn(input, 'id')) error = 'EXTERNAL_ID_DENIED';
    else if ([...PATH_FIELDS].some(name => Object.hasOwn(input, name))) error = 'LOCAL_PATH_DENIED';
    else if ([...RESOURCE_FIELDS].some(name => Object.hasOwn(input, name))) error = 'RESOURCE_DENIED';
    else if ([...STATE_FIELDS].some(name => Object.hasOwn(input, name))) error = 'EXISTING_STATE_DENIED';
    else if (Object.hasOwn(input, 'forceSummarize')) error = 'MANAGEMENT_DENIED';
    else if (Object.hasOwn(input, 'internalSource')) error = 'INTERNAL_SOURCE_DENIED';
  }
  if (Object.hasOwn(input, 'tasks')) {
    return Array.isArray(input.tasks) && input.tasks.length ? { items: input.tasks, error } : null;
  }
  const text = typeof input.rawBatchText === 'string'
    ? input.rawBatchText
    : (typeof input.codexOutput === 'string' ? input.codexOutput : null);
  if (text !== null) return text.trim() ? { items: parseStructuredText(text), error } : null;
  return Object.keys(input).length ? { items: [input] } : null;
}

function hasInvalidDate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  if (!isValidTaskDate(raw.createdDate)) return true;
  if (!Object.hasOwn(raw, 'createdAt')) return false;
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) return true;
  const created = new Date(raw.createdAt);
  if (Number.isNaN(created.getTime())) return true;
  const localDate = `${created.getFullYear()}-${created.getMonth() + 1}-${created.getDate()}`;
  return !isValidTaskDate(localDate);
}

function deniedField(raw) {
  if (Object.hasOwn(raw, 'id')) return 'EXTERNAL_ID_DENIED';
  if ([...PATH_FIELDS].some(name => Object.hasOwn(raw, name))) return 'LOCAL_PATH_DENIED';
  if ([...RESOURCE_FIELDS].some(name => Object.hasOwn(raw, name))) return 'RESOURCE_DENIED';
  if ([...STATE_FIELDS].some(name => Object.hasOwn(raw, name))) return 'EXISTING_STATE_DENIED';
  if (Object.hasOwn(raw, 'forceSummarize')) return 'MANAGEMENT_DENIED';
  if (Object.hasOwn(raw, 'source') || Object.hasOwn(raw, 'internalSource')) return 'INTERNAL_SOURCE_DENIED';
  return '';
}

function prepareItem(raw, autoSummarize) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return rejected('INVALID_CONTENT');
  const denied = deniedField(raw);
  if (denied) return rejected(denied);
  if (Object.hasOwn(raw, 'summarize') && typeof raw.summarize !== 'boolean') return rejected('INVALID_CONTENT');

  let videoUrl = cleanText(raw.videoUrl);
  const videoInput = cleanText(raw.videoInput);
  if (videoUrl && linksInText(videoUrl).length > 1) return rejected('IDENTITY_CONFLICT');
  let inputUrl = '';
  if (videoInput) {
    if (LOCAL_PATH.test(videoInput)) return rejected('LOCAL_PATH_DENIED');
    const urls = linksInText(videoInput);
    if (urls.length > 1) return rejected('IDENTITY_CONFLICT');
    inputUrl = urls[0] || '';
    if (!inputUrl) return rejected('INVALID_CONTENT');
    if (!videoUrl) videoUrl = inputUrl;
  }
  if (videoUrl && !canonicalUrl(videoUrl)) {
    return rejected(LOCAL_PATH.test(videoUrl)
      ? 'LOCAL_PATH_DENIED' : 'INVALID_CONTENT');
  }

  if (Object.hasOwn(raw, 'videoId') && typeof raw.videoId !== 'string') {
    return rejected('INVALID_CONTENT');
  }
  const videoId = cleanText(raw.videoId);
  if (videoId && !/^\d{8,24}$/.test(videoId)) return rejected('INVALID_CONTENT');
  const urlIds = workIdsFromUrl(videoUrl);
  const inputIds = workIdsFromUrl(inputUrl);
  if (urlIds.length > 1 || inputIds.length > 1) return rejected('IDENTITY_CONFLICT');
  const urlId = urlIds[0] || '';
  const inputId = inputIds[0] || '';
  if (inputUrl && canonicalUrl(inputUrl) !== canonicalUrl(videoUrl) &&
      (!inputId || !urlId || inputId !== urlId)) return rejected('IDENTITY_CONFLICT');
  if (videoId && videoUrl && urlIds.length !== 1) return rejected('IDENTITY_CONFLICT');
  if (videoId && urlId && videoId !== urlId) return rejected('IDENTITY_CONFLICT');

  const task = {};
  for (const name of TEXT_FIELDS) {
    const value = cleanText(raw[name]);
    if (value) task[name] = value;
  }
  if (!task.title && videoInput) {
    const { extractedTitle } = parseSharedVideoText(videoInput);
    if (extractedTitle) task.title = extractedTitle;
  }
  if (!task.rawText) {
    const content = cleanText(raw.content);
    if (content) task.rawText = content;
  }
  for (const name of ['points', 'hashtags']) {
    if (Array.isArray(raw[name])) {
      const values = raw[name].map(cleanText).filter(Boolean);
      if (values.length) task[name] = values;
    }
  }
  if (['text', 'video', 'note'].includes(raw.kind)) task.kind = raw.kind;
  if (videoUrl) task.videoUrl = canonicalUrl(videoUrl);
  if (videoId || urlId) task.videoId = videoId || urlId;
  if (Object.hasOwn(raw, 'createdDate')) task.createdDate = raw.createdDate;
  if (Object.hasOwn(raw, 'createdAt')) task.createdAt = raw.createdAt;

  const keys = identityKeys(task);
  if (!keys.length) return rejected('INVALID_CONTENT');
  return {
    task,
    keys,
    summarize: Object.hasOwn(raw, 'summarize') ? raw.summarize : autoSummarize === true && !task.summary
  };
}

function prepareBatch(input, { autoSummarize = false } = {}) {
  const unpacked = unpackInput(input);
  if (!unpacked) return { entries: [rejected('INVALID_BATCH')], code: 'INVALID_BATCH' };
  if (unpacked.items.some(hasInvalidDate)) {
    return {
      entries: unpacked.items.map(() => rejected('INVALID_TASK_DATE')),
      code: 'INVALID_TASK_DATE'
    };
  }
  if (unpacked.error) {
    return { entries: unpacked.items.map(() => rejected(unpacked.error)) };
  }
  return { entries: unpacked.items.map(raw => prepareItem(raw, autoSummarize)) };
}

module.exports = { prepareBatch, identityKeys };
