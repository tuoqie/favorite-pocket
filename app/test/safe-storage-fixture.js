'use strict';
require('../scripts/test-sandbox').assertTestSandbox();
const { randomUUID } = require('node:crypto');

// Node 单元测试没有 Electron。令牌只在本轮测试进程中有效。
function fakeSafeStorage() {
  const contents = new Map();
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'test',
    encryptString(text) {
      const token = randomUUID();
      contents.set(token, text);
      return Buffer.from(token);
    },
    decryptString(bytes) {
      if (!contents.has(bytes.toString())) throw new Error('unknown account');
      return contents.get(bytes.toString());
    }
  };
}

module.exports = { fakeSafeStorage };
