'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { replace } = require('./data-files');

const stages = new Set(['observing', 'retrying-read', 'retrying-submit', 'submitting',
  'archive-pending', 'archived', 'rejected', 'retained']);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fingerprint = stat => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
const singleFile = stat => stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1;
const safeCode = code => typeof code === 'string' && /^[A-Z_]{1,64}$/.test(code) ? code : '';

function validItems(items, allowed) {
  if (!Array.isArray(items)) return false;
  const seen = new Set();
  for (const item of items) {
    if (!item || !Number.isSafeInteger(item.index) || item.index < 0 || seen.has(item.index) ||
        (allowed && !allowed.has(item.index)) ||
        !['added', 'duplicate', 'rejected', 'failed', 'pending'].includes(item.status) ||
        !['none', 'queued', 'pending'].includes(item.summary)) return false;
    seen.add(item.index);
  }
  return allowed ? seen.size === allowed.size : [...seen].every(i => i < seen.size);
}

function receipt(items, code = '') {
  const count = status => items.filter(item => item.status === status).length;
  return {
    ok: items.every(item => ['added', 'duplicate'].includes(item.status)), code: safeCode(code),
    ingestedCount: count('added'), duplicateCount: count('duplicate'), rejectedCount: count('rejected'),
    failedCount: count('failed'), pendingCount: count('pending'),
    queuedSummarizeCount: items.filter(item => item.summary === 'queued').length,
    items: items.map(({ index, status, summary, code }) => ({ index, status, summary, code: safeCode(code) }))
  };
}

function createInbox({ directory, allowedRoot, submit, isWritable, maxAttempts = 3,
  readFile = file => fs.readFileSync(file), lstat = fs.lstatSync, archive }) {
  if (!path.isAbsolute(directory) || !path.isAbsolute(allowedRoot) ||
      typeof submit !== 'function' || typeof isWritable !== 'function' ||
      !Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new TypeError('Invalid inbox configuration');
  const root = fs.realpathSync(allowedRoot);
  const inbox = fs.realpathSync(directory);
  const relative = path.relative(root, inbox);
  if (!relative || relative.split(path.sep).includes('..') || path.isAbsolute(relative) ||
      !fs.statSync(inbox).isDirectory() || fs.lstatSync(directory).isSymbolicLink()) {
    throw new TypeError('Invalid inbox directory');
  }
  // 可信状态放在收件目录以外。投递者提供的同名文件绝不作为收件凭据。
  const states = path.join(path.dirname(inbox), '.' + path.basename(inbox) + '.receipts');
  const processed = path.join(inbox, 'processed');

  function assertDir(dir) {
    if (fs.realpathSync(dir) !== dir || fs.lstatSync(dir).isSymbolicLink()) throw new Error('Unsafe directory');
  }

  function load(file) {
    try {
      const stat = fs.lstatSync(file);
      if (!singleFile(stat)) return false;
      const state = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (state.version !== 1 || !stages.has(state.stage) || !validItems(state.items) ||
          typeof state.fingerprint !== 'string' || !Number.isSafeInteger(state.attempts) ||
          state.attempts < 0 || (state.stage === 'retrying-submit' && !state.items.some(i => i.status === 'failed')) ||
          (state.stage === 'archive-pending' && (!state.items.length || !receipt(state.items).ok || !state.digest))) {
        return false;
      }
      return state;
    } catch (error) {
      return error.code === 'ENOENT' ? null : false;
    }
  }

  async function processFile(name) {
    const file = path.join(inbox, name);
    const sidecar = name + '.receipt.json';
    const journal = path.join(states, sidecar);
    let state = load(journal);
    let current;
    function row(status, code = '') {
      const result = { file: name, status, code: safeCode(code) };
      if (current) result.receipt = { ...current, sidecar };
      else if (state?.items?.length) result.history = { ...receipt(state.items, state.code), sidecar };
      return result;
    }
    function save(stage, changes = {}) {
      assertDir(states);
      state = { ...state, stage, ...changes };
      replace(journal, Buffer.from(JSON.stringify(state)));
    }
    function stopOrRetry(code, nextStage) {
      const attempts = state.attempts + 1;
      const terminal = attempts >= maxAttempts;
      const invalid = code === 'INVALID_JSON' || code === 'EMPTY_FILE' || code === 'INVALID_UTF8';
      if (terminal && invalid) code = 'INVALID_INBOX_FILE';
      save(terminal ? (invalid ? 'rejected' : 'retained') : nextStage, { attempts, code });
      return row(terminal ? state.stage : nextStage === 'archive-pending' ? nextStage : 'retrying', code);
    }

    if (state === false) return row('state-corrupt', 'STATE_CORRUPT');
    if (state?.stage === 'retained') return row('retained', state.code);
    if (state?.stage === 'submitting') return row('retained', 'RESULT_UNKNOWN');
    let stat;
    try {
      stat = lstat(file);
    } catch {
      state ??= { version: 1, fingerprint: '', attempts: 0, items: [] };
      return stopOrRetry('FILE_BUSY', state.stage || 'retrying-read');
    }
    if (!singleFile(stat)) return row('rejected', 'UNSAFE_FILE');
    const fp = fingerprint(stat);
    if (!state || state.fingerprint !== fp) {
      if (state && !['observing', 'retrying-read', 'rejected', 'archived'].includes(state.stage)) {
        return row('state-conflict', 'SOURCE_CHANGED_AFTER_SUBMIT');
      }
      state = { version: 1, fingerprint: fp, attempts: 0, items: [] };
      save('observing');
      return row('waiting', 'FILE_NOT_STABLE');
    }
    if (state.stage === 'rejected') return row('rejected', state.code);
    if (state.stage === 'archived') return row('archived');

    const sameFile = () => {
      assertDir(inbox);
      const latest = fs.lstatSync(file);
      return singleFile(latest) && fingerprint(latest) === fp;
    };
    let bytes;
    try {
      if (!sameFile()) return row('state-conflict', 'SOURCE_CHANGED');
      bytes = Buffer.from(readFile(file));
      if (!sameFile()) return row('state-conflict', 'SOURCE_CHANGED');
    } catch {
      return stopOrRetry('FILE_BUSY', state.stage);
    }
    const hash = digest(bytes);
    if (state.digest && state.digest !== hash) return row('state-conflict', 'SOURCE_CHANGED_AFTER_SUBMIT');

    if (state.stage !== 'archive-pending') {
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { return stopOrRetry('INVALID_UTF8', 'retrying-read'); }
      if (!text.trim()) return stopOrRetry('EMPTY_FILE', 'retrying-read');
      const fileType = path.extname(name).slice(1).toLowerCase();
      let payload;
      try { payload = fileType === 'json' ? JSON.parse(text) : text; }
      catch { return stopOrRetry('INVALID_JSON', 'retrying-read'); }
      const retryIndexes = state.stage === 'retrying-submit'
        ? state.items.filter(i => i.status === 'failed').map(i => i.index) : null;
      const batch = Array.isArray(payload) ? payload : payload?.tasks;
      const allowed = retryIndexes ? new Set(retryIndexes)
        : Array.isArray(batch) && batch.length ? new Set(batch.keys()) : null;
      save('submitting', { digest: hash });
      let result;
      try { result = await submit(payload, { retryIndexes, fileType, fileTitle: path.parse(name).name }); }
      catch { result = null; }

      if (!result?.items?.length || !validItems(result.items, allowed)) {
        const pending = [...(allowed || [0])].map(index =>
          ({ index, status: 'pending', code: 'RESULT_UNKNOWN', summary: 'pending' }));
        current = receipt(pending, 'RESULT_UNKNOWN');
      } else {
        current = receipt(result.items, result.code);
      }
      if (isWritable() !== true) return row('paused', 'READ_ONLY');
      const merged = new Map(state.items.map(i => [i.index, i]));
      for (const item of current.items) merged.set(item.index, item);
      state.items = [...merged.values()].sort((a, b) => a.index - b.index);
      if (state.items.some(i => i.status === 'failed')) {
        const attempts = state.attempts + 1;
        const exhausted = attempts >= maxAttempts;
        const code = exhausted ? 'ITEM_RETRIES_EXHAUSTED' : 'ITEMS_FAILED';
        save(exhausted ? 'retained' : 'retrying-submit', { attempts, code });
        return row(exhausted ? 'retained' : 'retrying', code);
      }
      if (!receipt(state.items).ok) {
        const code = current.code || 'REVIEW_REQUIRED';
        save('retained', { code });
        return row('retained', code);
      }
      save('archive-pending', { code: '', attempts: 0 });
    }

    try {
      // 提交等待期间若文件被续写或替换，保留新原件，不把它算作刚才提交的内容。
      if (!sameFile() || digest(fs.readFileSync(file)) !== hash) return row('state-conflict', 'SOURCE_CHANGED_AFTER_SUBMIT');
      fs.mkdirSync(processed, { recursive: true });
      assertDir(processed);
      const { name: stem, ext } = path.parse(name);
      let target = path.join(processed, name);
      for (let i = 1; fs.lstatSync(target, { throwIfNoEntry: false }); i++) {
        target = path.join(processed, stem + '-' + i + ext);
      }
      if (archive) archive(file, target);
      else {
        // 目标只允许排他新建。即使上次复制后中断也不读取或覆盖已有归档。
        fs.writeFileSync(target, bytes, { flag: 'wx', flush: true });
        if (!sameFile()) return row('state-conflict', 'SOURCE_CHANGED_AFTER_SUBMIT');
        fs.unlinkSync(file);
      }
    } catch {
      return stopOrRetry('ARCHIVE_FAILED', 'archive-pending');
    }
    save('archived');
    return row('archived');
  }

  async function scan() {
    if (isWritable() !== true) return [{ status: 'paused', code: 'READ_ONLY' }];
    assertDir(inbox);
    fs.mkdirSync(states, { recursive: true });
    assertDir(states);
    const entries = fs.readdirSync(inbox).filter(name => !name.startsWith('.') &&
      !/^readme\.txt$|\.receipt\.json$/i.test(name) && /\.(json|md|txt)$/i.test(name)).sort();
    const results = [];
    for (const name of entries) {
      if (isWritable() !== true) {
        results.push({ status: 'paused', code: 'READ_ONLY' });
        break;
      }
      try {
        assertDir(inbox);
        assertDir(states);
        results.push(await processFile(name));
      } catch {
        results.push({ file: name, status: 'retained', code: 'STATE_UNAVAILABLE' });
      }
    }
    return results;
  }

  return { scan };
}

module.exports = { createInbox };
