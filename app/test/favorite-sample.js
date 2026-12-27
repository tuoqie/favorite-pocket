'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { PocketStore } = require('../src/main/store');
const { DouyinAutoSyncManager } = require('../src/main/douyin-sync');

const id = n => String(7600000000000000000n + BigInt(n));
const range = (first, count) => Array.from({ length: count }, (_, i) => first + i);
const auth = account => ({ ok: true, data: { logged_in: true, credential_status: 'valid', open_id: account } });

function sample(t, count = 300, { bound = true } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-favorites-changes-'));
  const envConfig = { dataDir, isolated: true, envMode: 'test', dataReadOnly: false };
  t.after(() => {
    assert.equal(path.dirname(dataDir), os.tmpdir());
    assert.match(path.basename(dataDir), /^pocket-test-favorites-changes-/);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const s = {
    account: 'A', rows: range(1, count), queued: [], pages: [], downloaded: [],
    status: () => auth(s.account),
    response(cursor) {
      const offset = Number(cursor);
      const items = s.rows.slice(offset, offset + 30);
      return { ok: true, data: { open_id: s.account, data: {
        Items: items.map(n => typeof n === 'number' ? { aweme_id: id(n), desc: 'sample ' + n } : n),
        HasMore: offset + 30 < s.rows.length, Cursor: String(offset + 30)
      } } };
    },
    reopen() {
      s.store = new PocketStore(dataDir, { envConfig });
      s.manager = new DouyinAutoSyncManager({
        store: s.store, envConfig,
        cliRunner: async args => {
          if (args[0] === 'auth') return s.status();
          assert.deepEqual(args.slice(0, 2), ['user', 'favorites']);
          const input = args.find(a => a.startsWith('@'));
          const request = input ? fs.readFileSync(input.slice(1), 'utf8') : '';
          const cursor = request.match(/"MaxTime":(\d+)/)?.[1] || '';
          s.pages.push(cursor);
          return s.response(cursor, request, args);
        },
        imageDownloader: async (_urls, _dir, name) => {
          s.downloaded.push(name);
          if (s.onImage) await s.onImage();
          return 'file:///' + name + '.jpg';
        },
        enqueueSummarize: ids => s.queued.push(...ids)
      });
    },
    async start() {
      const res = await s.manager.syncNow();
      assert.equal(res.ok, true, res.message);
      assert.equal(res.syncedCount, Math.min(count, 10));
      s.queued.length = s.pages.length = 0;
    },
    async rounds(n) {
      const results = [];
      for (let i = 0; i < n; i++) {
        results.push(await s.manager.syncNow());
        s.reopen();
      }
      return results;
    },
    ids() { return s.store.tasks.map(x => x.videoId).filter(Boolean); }
  };
  s.reopen();
  if (bound) {
    s.store.writeJsonAtomic(s.manager.syncFile, { openId: 'A', baselineInitialized: false, knownIds: [] });
    s.manager.state = s.manager.loadState();
  }
  s.store.tasks = [];
  s.store.persistTasks();
  s.store.settings.ai.autoSummarize = true;
  s.store.writeJsonAtomic(s.store.settingsFile, s.store.settings);
  return s;
}

module.exports = { sample, auth, range, id };
