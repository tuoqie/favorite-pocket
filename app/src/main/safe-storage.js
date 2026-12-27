'use strict';

// 同步存储事务只在 Electron ready 后使用系统密钥库。测试显式注入独立替身。
function unavailable() {
  return Object.assign(new Error('无法保护或读取登录凭据，请使用原 Windows 账户重新打开。'), {
    code: 'CREDENTIAL_PROTECTION_FAILED'
  });
}

function encryptBlock(name, block, storage) {
  try {
    if (!storage?.isEncryptionAvailable() ||
        (process.platform === 'linux' && storage.getSelectedStorageBackend() === 'basic_text')) throw unavailable();
    const text = JSON.stringify({ name, block });
    const bytes = storage.encryptString(text);
    if (!bytes.length || storage.decryptString(bytes) !== text) throw unavailable();
    return { pocketProtected: 1, ciphertext: bytes.toString('base64') };
  } catch {
    throw unavailable();
  }
}

function transform(name, value, storage, writing) {
  const settings = name === 'settings.json';
  if (name !== 'auth.json' && !settings) return value;
  const block = settings ? value?.ai : value;
  if (!block || typeof block !== 'object') return value;
  const sealed = Object.hasOwn(block, 'pocketProtected');
  if (!writing && !sealed) return value;
  if (writing && sealed) throw unavailable();
  if (writing && (settings
    ? !['asrApiKey', 'customApiKey', 'proxyUrl', 'customBaseUrl'].some(key => block[key])
    : !Object.keys(block).length)) return value;
  let result;
  try {
    if (writing) {
      result = encryptBlock(name, block, storage);
    } else {
      if (!storage?.isEncryptionAvailable()) throw unavailable();
      if (block.pocketProtected !== 1 || typeof block.ciphertext !== 'string') throw unavailable();
      const bytes = Buffer.from(block.ciphertext, 'base64');
      if (bytes.toString('base64') !== block.ciphertext) throw unavailable();
      const plain = JSON.parse(storage.decryptString(bytes));
      if (plain.name !== name || !plain.block || typeof plain.block !== 'object' || Array.isArray(plain.block)) throw unavailable();
      result = plain.block;
    }
  } catch {
    throw unavailable();
  }
  return settings ? { ...value, ai: result } : result;
}

const seal = (name, value, storage) => transform(name, value, storage, true);
const unseal = (name, value, storage) => transform(name, value, storage, false);

// 先验证可解密，再计划迁移。保留健康且内容不同的旧备份，避免把明文复制到新备份。
function prepareCredentials(name, item, storage) {
  if (!item.value || !['settings.json', 'auth.json'].includes(name)) return;
  const plain = unseal(name, item.value, storage);
  const damaged = item.damaged || item.damagedBackup;
  if (damaged) {
    const block = { originalBytes: damaged.toString('base64') };
    item.archiveBytes = Buffer.from(JSON.stringify(encryptBlock(name + '.corrupt', block, storage)));
  }
  const upgrade = (value, decoded) => {
    if (!value || decoded !== value) return null;
    const protectedValue = seal(name, value, storage);
    return value === protectedValue ? null : Buffer.from(JSON.stringify(protectedValue, null, 2));
  };
  const primary = upgrade(item.value, plain);
  const backup = !item.backupValue || item.raw.equals(item.backupRaw)
    ? primary
    : upgrade(item.backupValue, unseal(name, item.backupValue, storage));
  if (primary || backup) item.upgrade = { primary, backup };
  item.value = plain;
}

module.exports = { seal, unseal, prepareCredentials };
