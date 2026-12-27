'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { isPathInsideDir } = require('./env-config');

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function isValidTaskDate(value) {
  // 旧任务可以省略日期，由存储层根据创建时间补算。兼容未补零的月、日。
  if (value == null || value === '') return true;
  if (typeof value !== 'string' || !/^\d{4}-\d{1,2}-\d{1,2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

const validators = {
  'tasks.json': rows => Array.isArray(rows) && rows.every(t =>
    isObject(t) && typeof t.id === 'string' && t.id.trim() && isValidTaskDate(t.createdDate) &&
    (t.note == null || (isObject(t.note) && typeof t.note.text === 'string')) &&
    (t.points == null || Array.isArray(t.points)) &&
    (t.imageUrls == null || Array.isArray(t.imageUrls))),
  'settings.json': obj => isObject(obj) && (obj.ai == null || isObject(obj.ai)) &&
    (obj.douyinSync == null || isObject(obj.douyinSync)),
  'auth.json': isObject,
  'douyin-sync.json': obj => isObject(obj) && (obj.knownIds == null || Array.isArray(obj.knownIds))
};
const DATA_FILES = Object.keys(validators);
const busy = new Set(['EBUSY', 'EPERM', 'EACCES']);
const pause = new Int32Array(new SharedArrayBuffer(4));

function problem(code, file) {
  const err = new Error(code + ': ' + path.basename(file));
  err.code = code;
  return err;
}

function retryBusy(operation, beforeAttempt) {
  for (let retry = 0; ; retry++) {
    beforeAttempt?.();
    try {
      return operation();
    } catch (err) {
      if (!busy.has(err.code) || retry >= 5) throw err;
      Atomics.wait(pause, 0, 0, 40);
    }
  }
}

// 只把 ENOENT 解释为缺失。占用和系统错误不能进入损坏文件恢复流程。
function readBytes(file) {
  if (!isPathInsideDir(file, path.dirname(file), { allowEqual: false })) {
    throw problem('ENV_FILE_READ_BLOCKED', file);
  }
  try {
    return retryBusy(() => fs.readFileSync(file));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function decode(name, bytes) {
  if (!bytes) return null;
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return validators[name](value) ? value : null;
  } catch {
    return null;
  }
}

function hasOldData(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  if (names.some(n => /(\.corrupt|\.bak($|\.)|\.json\.tmp|^(settings|auth|douyin-sync|endpoint)\.json$)/i.test(n))) return true;
  for (const sub of ['images', 'inbox/processed']) {
    const child = path.join(dir, sub);
    if (!isPathInsideDir(child, dir)) throw problem('ENV_FILE_READ_BLOCKED', child);
    try {
      if (fs.readdirSync(child).length) return true;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  return false;
}

// 先检查整组文件，再决定是否允许落盘，避免先写设置、随后才发现任务损坏。
function inspect(file, {requireExistingTasks = false} = {}) {
  const name = path.basename(file);
  const raw = readBytes(file);
  const value = decode(name, raw);
  const backup = readBytes(file + '.bak');
  const restored = decode(name, backup);
  const copies = name === 'settings.json' || name === 'auth.json' ? { backupRaw: backup, backupValue: restored } : {};
  if (value !== null) return { file, value, raw, ...copies, repairBackup: restored === null, damagedBackup: restored === null ? backup : null };
  if (restored !== null) return { file, value: restored, raw: backup, ...copies, restore: true, damaged: raw };
  if (raw || backup) throw problem('STORE_DATA_INVALID', file);
  if (name === 'tasks.json' && (requireExistingTasks || hasOldData(path.dirname(file)))) {
    throw problem('STORE_TASKS_MISSING', file);
  }
  return { file, value: null, raw: null };
}

function stage(file, bytes) {
  const tmp = file + '.tmp.' + randomUUID();
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600, flush: true });
    return tmp;
  } catch (err) {
    if (err.code !== 'EEXIST') removeTemp(tmp);
    throw err;
  }
}

function removeTemp(tmp) {
  if (!tmp) return;
  try {
    retryBusy(() => fs.unlinkSync(tmp));
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('未能清理本次写入的临时文件', err.code);
  }
}

// 所有暂存内容写好后再替换。备份替换若单独失败，主文件已提交，必须如实提示。
function replace(file, bytes, mirror = false, expected = undefined) {
  let primaryTmp, backupTmp;
  try {
    primaryTmp = retryBusy(() => stage(file, bytes));
    if (mirror) backupTmp = retryBusy(() => stage(file + '.bak', bytes));
    // 占用解除前，其他程序可能刚好存了新版。每次尝试替换前都重新核对原件。
    const verify = expected === undefined ? null : () => checkUnchanged(file, expected);
    retryBusy(() => fs.renameSync(primaryTmp, file), verify);
    primaryTmp = null;
    if (mirror) {
      try {
        retryBusy(() => fs.renameSync(backupTmp, file + '.bak'));
        backupTmp = null;
      } catch (err) {
        err.primaryCommitted = true;
        throw err;
      }
    }
  } finally {
    removeTemp(primaryTmp);
    removeTemp(backupTmp);
  }
}

function archiveDamage(file, damaged, suffix = '') {
  if (!damaged) return;
  const archive = file.slice(0, -5) + suffix + '.corrupt-' + Date.now() + '-' + randomUUID().slice(0, 8) + '.json';
  replace(archive, damaged);
}

function applyInspection(item) {
  const { file, restore, damaged, raw, repairBackup, damagedBackup } = item;
  if (!raw) return;
  if (item.upgrade) {
    const expected = restore ? damaged : raw;
    checkUnchanged(file, expected);
    checkUnchanged(file + '.bak', item.backupRaw);
    if (restore) archiveDamage(file, item.archiveBytes || damaged);
    if (repairBackup) archiveDamage(file, item.archiveBytes || damagedBackup, '.bak');
    const { primary, backup } = item.upgrade;
    if (backup) replace(file + '.bak', backup, false, item.backupRaw);
    if (primary) replace(file, primary, false, expected);
    return;
  }
  if (!restore) {
    if (repairBackup) {
      checkUnchanged(file + '.bak', damagedBackup);
      archiveDamage(file, item.archiveBytes || damagedBackup, '.bak');
      replace(file + '.bak', raw, false, damagedBackup);
    }
    return;
  }
  checkUnchanged(file, damaged);
  archiveDamage(file, item.archiveBytes || damaged);
  replace(file, raw, false, damaged);
}

function checkUnchanged(file, expected) {
  const actual = readBytes(file);
  if (expected ? !actual?.equals(expected) : actual !== null) throw problem('STORE_DATA_CHANGED', file);
}

module.exports = { DATA_FILES, isValidTaskDate, inspect, applyInspection, decode, replace };
