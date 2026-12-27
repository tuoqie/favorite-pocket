const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { createApiAccess } = require('./api-access');
const {
  credentialsFromRequest,
  isLoopbackHost,
  writeCredentialFiles,
  removeCredentialFiles
} = require('./api-auth');
const {
  EnvIsolationError,
  PRODUCTION_PORT_RANGE,
  ISOLATED_PORT_RANGE
} = require('./env-config');

function readBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function protectionSnapshot(store) {
  if (store && typeof store.getProtectionStatus === 'function') {
    return store.getProtectionStatus();
  }
  return {
    readOnly: Boolean(store?.readOnly),
    code: store?.readOnly ? 'STORE_READ_ONLY' : '',
    message: store?.readOnly ? '数据处于只读保护状态，写入操作已暂停。' : '',
    recovered: []
  };
}

function isMutatingRequest(method, pathname) {
  if (method === 'PATCH' || method === 'DELETE') return true;
  if (method !== 'POST') return false;
  return pathname !== '/api/dev/shutdown';
}

function sendStoreError(res, err, store = null) {
  const becameReadOnly = Boolean(store?.readOnly);
  const code = becameReadOnly ? 'STORE_READ_ONLY' : (err?.code || 'INTERNAL_ERROR');
  const statusCode = code === 'STORE_READ_ONLY' ? 423 : code === 'INVALID_TASK_DATE' ? 400 : 500;
  const protection = becameReadOnly ? protectionSnapshot(store) : undefined;
  sendJson(res, statusCode, {
    ok: false,
    code,
    error: protection?.message || err?.message || 'Internal Server Error',
    ...(protection ? { protection, cause: err?.code || 'STORE_IO_ERROR' } : {})
  });
}

class LocalAgentServer {
  static createIfEnabled(options, { isPackaged, execPath = process.execPath }) {
    // 关闭两个入口时保留当前数据格式。标志文件随程序生效，重启后不自动解禁。
    if (isPackaged && fs.existsSync(path.join(path.dirname(execPath), 'disable-ingress.flag'))) return null;
    return new LocalAgentServer(options);
  }

  /**
   * @param {object} opts
   * @param {import('./store').PocketStore} opts.store
   * @param {(ids: string[], opts?: { deep?: boolean }) => void} opts.enqueueSummarize
   * @param {(reason?: string) => void} opts.onChanged
   * @param {() => object} opts.getAiStatus
   */
  constructor({
    store, envConfig, enqueueSummarize, onChanged, getAiStatus,
    onRequestShutdown, onInspectRuntime, apiSecurityEnabled = true, apiAccessTtlMs = 6 * 60 * 60 * 1000,
    restrictedIngest = null
  }) {
    this.store = store;
    this.envConfig = envConfig || store?.envConfig || null;
    this.enqueueSummarize = enqueueSummarize || (() => {});
    this.onChanged = onChanged || (() => {});
    this.getAiStatus = getAiStatus || (() => ({}));
    this.onRequestShutdown = onRequestShutdown || null;
    this.onInspectRuntime = onInspectRuntime || null;
    this.instanceId = this.envConfig?.instanceId || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    this.apiSecurityRequested = apiSecurityEnabled !== false;
    this.apiAccessTtlMs = apiAccessTtlMs;
    this.apiAccess = null;
    this.apiCredentialIssues = null;
    this.apiCredentialTimer = null;
    this.ownsCredentials = false;
    this.restrictedIngest = restrictedIngest;
    this.ownsRestrictedIngest = false;
    this.restrictedResumedOnce = false;
    this.server = null;
    this.port = this.resolveInitialPort();
    this.inboxTimer = null;
  }

  apiContext() {
    return {
      envMode: this.envConfig?.envMode || 'production',
      isolated: Boolean(this.envConfig?.isolated),
      instanceId: this.instanceId
    };
  }

  createDefaultRestrictedIngest() {
    if (this.restrictedIngest) return;
    const { createRestrictedIngest } = require('./restricted-ingest');
    this.restrictedIngest = createRestrictedIngest({
      store: this.store,
      access: this.apiAccess,
      context: this.apiContext(),
      enqueueSummarize: this.enqueueSummarize,
      onChanged: this.onChanged
    });
    this.ownsRestrictedIngest = true;
  }

  activateApiSecurity(persistCredentials = true) {
    if (!this.apiSecurityRequested || this.apiAccess) return;
    const context = this.apiContext();
    this.apiAccess = createApiAccess(context, { ttlMs: this.apiAccessTtlMs });
    this.apiCredentialIssues = {
      ingest: this.apiAccess.grant('local-ingest', ['ingest']),
      read: this.apiAccess.grant('local-read', ['read'])
    };
    this.createDefaultRestrictedIngest();
    if (persistCredentials && !this.store.readOnly) {
      try {
        this.renewApiCredentials();
      } catch (err) {
        if (!this.store.readOnly) throw err;
        this.resetApiSecurityForReadOnly();
        return;
      }
    }
    const delay = Math.max(1000, Math.floor(this.apiAccessTtlMs / 2));
    this.apiCredentialTimer = setInterval(() => {
      if (!this.store.readOnly) {
        try { this.renewApiCredentials(); } catch {}
      }
    }, delay);
    this.apiCredentialTimer.unref?.();
  }

  renewApiCredentials() {
    if (!this.apiAccess || this.store.readOnly) return null;
    const credentials = {
      ingest: this.apiCredentialIssues.ingest(),
      read: this.apiCredentialIssues.read()
    };
    if (!credentials.ingest || !credentials.read) throw new Error('Unable to issue API credentials');
    try {
      writeCredentialFiles(this.store, this.apiContext(), credentials);
      this.ownsCredentials = true;
    } catch (err) {
      removeCredentialFiles(this.store);
      this.ownsCredentials = false;
      this.restrictedIngest?.stop?.();
      if (this.ownsRestrictedIngest) {
        this.restrictedIngest = null;
        this.ownsRestrictedIngest = false;
      }
      this.apiAccess.close();
      this.apiAccess = null;
      this.apiCredentialIssues = null;
      clearInterval(this.apiCredentialTimer);
      this.apiCredentialTimer = null;
      throw err;
    }
    return true;
  }

  issueTestCredentialsForProcess(action) {
    if (this.envConfig?.envMode !== 'test' || !this.envConfig?.isolated || !this.apiAccess) {
      throw new Error('Process-only API credentials are restricted to isolated tests');
    }
    const clientId = `test-${action}-${Date.now().toString(36)}`;
    const issue = this.apiAccess.grant(clientId, [action]);
    const value = issue();
    return { clientId: value.clientId, token: value.token };
  }

  deactivateApiSecurity() {
    clearInterval(this.apiCredentialTimer);
    this.apiCredentialTimer = null;
    this.restrictedIngest?.stop?.();
    if (this.ownsRestrictedIngest) {
      this.restrictedIngest = null;
      this.ownsRestrictedIngest = false;
    }
    this.apiAccess?.close();
    this.apiAccess = null;
    this.apiCredentialIssues = null;
    if (this.ownsCredentials) removeCredentialFiles(this.store);
    this.ownsCredentials = false;
  }

  resetApiSecurityForReadOnly() {
    this.deactivateApiSecurity();
    if (this.apiSecurityRequested) this.activateApiSecurity();
  }

  setApiSecurityEnabled(enabled) {
    this.apiSecurityRequested = Boolean(enabled);
    if (!this.apiSecurityRequested) {
      this.stopInboxWatcher();
      this.restrictedResumedOnce = false;
      this.deactivateApiSecurity();
    }
    else if (this.server) {
      this.activateApiSecurity();
      if (!this.store.readOnly) this.startInboxWatcher();
    }
  }

  resolveInitialPort() {
    if (this.envConfig && this.envConfig.isolated) {
      const min = this.envConfig.portRange?.min || ISOLATED_PORT_RANGE.min;
      const max = this.envConfig.portRange?.max || ISOLATED_PORT_RANGE.max;
      const savedPort = Number(this.store?.settings?.port);
      if (Number.isInteger(savedPort) && savedPort >= min && savedPort <= max) {
        return savedPort;
      }
      return min;
    }
    const savedPort = Number(this.store.settings.port);
    const { min, max } = PRODUCTION_PORT_RANGE;
    return Number.isInteger(savedPort) && savedPort >= min && savedPort <= max ? savedPort : min;
  }

  async start() {
    if (!this.apiSecurityRequested) {
      throw Object.assign(new Error('本机接口安全开关未开启'), { code: 'API_DISABLED' });
    }
    this.activateApiSecurity(false);
    let minPort;
    let maxPort;
    if (this.envConfig && this.envConfig.isolated) {
      minPort = this.envConfig.portRange?.min || ISOLATED_PORT_RANGE.min;
      maxPort = this.envConfig.portRange?.max || ISOLATED_PORT_RANGE.max;
      if (minPort < ISOLATED_PORT_RANGE.min || maxPort > ISOLATED_PORT_RANGE.max || minPort > maxPort) {
        throw new EnvIsolationError(
          'ENV_PORT_OUT_OF_RANGE',
          `隔离环境端口配置非法 (${minPort}~${maxPort})，必须在 ${ISOLATED_PORT_RANGE.min}~${ISOLATED_PORT_RANGE.max} 之间`
        );
      }
    } else {
      minPort = PRODUCTION_PORT_RANGE.min;
      maxPort = PRODUCTION_PORT_RANGE.max;
    }

    const startCandidate = this.resolveInitialPort();
    const candidates = [];
    for (let p = startCandidate; p <= maxPort; p++) candidates.push(p);
    for (let p = minPort; p < startCandidate; p++) candidates.push(p);

    let bound = false;
    for (let idx = 0; idx < candidates.length; idx++) {
      const p = candidates[idx];
      try {
        await this.listenOn(p);
        this.port = p;
        bound = true;
        break;
      } catch (err) {
        if (err.code !== 'EADDRINUSE') {
          this.deactivateApiSecurity();
          throw err;
        }
      }
    }

    if (!bound) {
      this.deactivateApiSecurity();
      if (this.envConfig && this.envConfig.isolated) {
        throw new EnvIsolationError(
          'ENV_PORT_EXHAUSTED',
          `隔离环境允许的端口区间 (${minPort}~${maxPort}) 已全部被占用，已安全停止（严禁进入正式版端口区间）`,
          { minPort, maxPort }
        );
      }
      throw new Error(`端口区间 ${minPort}~${maxPort} 已全部被占用`);
    }

    if (!this.store.readOnly) {
      try {
        this.renewApiCredentials();
      } catch (err) {
        if (!this.store.readOnly) {
          await this.stop();
          throw err;
        }
        this.resetApiSecurityForReadOnly();
      }
    }

    const endpointInfo = {
      service: 'favorite-pocket-desktop',
      instanceId: this.instanceId,
      url: `http://127.0.0.1:${this.port}`,
      tasksEndpoint: `http://127.0.0.1:${this.port}/api/tasks`,
      port: this.port,
      envMode: this.envConfig?.envMode || 'production',
      isolated: Boolean(this.envConfig?.isolated),
      envBadge: this.envConfig?.envBadge || '',
      dataDir: this.store.dataDir,
      inboxDir: this.store.inboxDir,
      tasksJsonPath: this.store.tasksFile,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      apiAuthorizationRequired: Boolean(this.apiAccess),
      credentialFiles: this.apiAccess && !this.store.readOnly ? {
        ingest: 'api-ingest.json', read: 'api-read.json'
      } : undefined,
      protection: protectionSnapshot(this.store)
    };
    if (!this.store.readOnly) {
      try {
        this.store.writeJsonAtomic(this.store.endpointFile, endpointInfo);
      } catch (err) {
        if (!this.store.readOnly && err?.code !== 'STORE_READ_ONLY') throw err;
        if (this.store.readOnly && this.apiAccess) {
          this.resetApiSecurityForReadOnly();
          delete endpointInfo.credentialFiles;
        }
        endpointInfo.protection = protectionSnapshot(this.store);
      }
    }

    if (!this.store.readOnly) this.startInboxWatcher();
    return endpointInfo;
  }

  listenOn(port) {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        this.handleRequest(req, res).catch((err) => {
          sendStoreError(res, err, this.store);
        });
      });
      srv.once('error', reject);
      srv.listen(port, '127.0.0.1', () => {
        srv.removeListener('error', reject);
        this.server = srv;
        resolve();
      });
    });
  }

  authorizeRequest(req, action) {
    const credentials = credentialsFromRequest(req);
    return this.apiAccess.authorize({
      ...this.apiContext(),
      ...credentials,
      action
    });
  }

  sendAuthorizationError(res, decision) {
    const forbidden = decision?.code === 'FORBIDDEN';
    return sendJson(res, forbidden ? 403 : 401, {
      ok: false,
      code: forbidden ? 'FORBIDDEN' : 'UNAUTHORIZED',
      error: forbidden ? '该调用方未授权执行此操作' : '本机接口凭据无效或已过期'
    });
  }

  actionForRequest(method, pathname) {
    if (method === 'GET' && pathname === '/api/tasks') return 'read';
    if (method === 'POST' && pathname === '/api/tasks') return 'ingest';
    return null;
  }

  async handleRequest(req, res) {
    const parsed = new URL(req.url || '/', `http://127.0.0.1:${this.port}`);
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';

    if (!this.apiAccess) {
      return sendJson(res, 503, { ok: false, code: 'API_DISABLED', error: '本机接口已停用' });
    }

    if (!isLoopbackHost(req, this.port)) {
      return sendJson(res, 400, { ok: false, code: 'INVALID_HOST', error: '请求 Host 不是当前本机服务' });
    }
    if (Object.prototype.hasOwnProperty.call(req.headers || {}, 'origin') || req.method === 'OPTIONS') {
      return sendJson(res, 403, { ok: false, code: 'WEB_ORIGIN_DENIED', error: '本机接口不接受网页跨域请求' });
    }

    const isTestControl = this.envConfig?.isolated &&
      (pathname === '/api/dev/runtime-inspect' || pathname === '/api/dev/shutdown');

    if (this.apiAccess && !isTestControl && req.method === 'GET' &&
        (pathname === '/' || pathname === '/api/health')) {
      const supplied = credentialsFromRequest(req);
      if (!supplied.clientId && !supplied.token) {
        return sendJson(res, 200, {
          ok: true,
          service: 'favorite-pocket-desktop',
          port: this.port,
          envMode: this.envConfig?.envMode || 'production',
          isolated: Boolean(this.envConfig?.isolated),
          authorizationRequired: true,
          readOnly: Boolean(this.store.readOnly)
        });
      }
      const identity = this.authorizeRequest(req, 'read');
      const ingestIdentity = identity.allowed ? null : this.authorizeRequest(req, 'ingest');
      const accepted = identity.allowed ? 'read' : (ingestIdentity?.allowed ? 'ingest' : '');
      if (!accepted) return this.sendAuthorizationError(res, ingestIdentity || identity);
      const base = {
        ok: true,
        service: 'favorite-pocket-desktop',
        instanceId: this.instanceId,
        port: this.port,
        pid: process.pid,
        envMode: this.envConfig?.envMode || 'production',
        isolated: Boolean(this.envConfig?.isolated),
        envBadge: this.envConfig?.envBadge || '',
        dataDir: this.store.dataDir,
        protection: protectionSnapshot(this.store)
      };
      if (accepted === 'ingest') return sendJson(res, 200, base);
      const snap = this.store.getSnapshot();
      return sendJson(res, 200, {
        ...base,
        today: snap.today,
        total: snap.total,
        remaining: snap.remaining,
        doneCount: snap.doneCount,
        overdueCount: snap.overdueCount,
        ai: this.getAiStatus()
      });
    }

    if (this.apiAccess && !isTestControl) {
      const action = this.actionForRequest(req.method, pathname);
      if (!action) return sendJson(res, 403, { ok: false, code: 'FORBIDDEN', error: '该本机接口操作未开放' });
      const decision = this.authorizeRequest(req, action);
      if (!decision.allowed) return this.sendAuthorizationError(res, decision);
    }

    if (isMutatingRequest(req.method, pathname) && this.store.readOnly) {
      const protection = protectionSnapshot(this.store);
      return sendJson(res, 423, {
        ok: false,
        code: 'STORE_READ_ONLY',
        error: protection.message || '数据处于只读保护状态，写入操作已暂停。',
        protection
      });
    }

    if (isMutatingRequest(req.method, pathname) && typeof this.store.assertWritable === 'function') {
      try {
        this.store.assertWritable(`local-agent:${req.method}:${pathname}`);
      } catch (err) {
        return sendStoreError(res, err, this.store);
      }
    }

    if (this.envConfig?.isolated && (pathname === '/api/dev/runtime-inspect' || pathname === '/api/dev/shutdown')) {
      const viewing = pathname === '/api/dev/runtime-inspect' && req.method === 'GET' &&
        !parsed.searchParams.has('uiAction') && !parsed.searchParams.has('selectId');
      const testControl = req.method === 'POST' && this.envConfig.envMode === 'test' &&
        !req.headers?.origin && req.headers?.['x-pocket-test-instance'] === this.instanceId;
      if (!viewing && !testControl) return sendJson(res, 403, { ok:false, code:'TEST_CONTROL_DENIED' });
    }

    if (pathname === '/api/dev/runtime-inspect' && this.envConfig?.isolated && typeof this.onInspectRuntime === 'function') {
      const selectId = parsed.searchParams.get('selectId') || '';
      const uiAction = parsed.searchParams.get('uiAction') || '';
      const info = await this.onInspectRuntime({ selectId, uiAction });
      return sendJson(res, 200, { ok: true, ...info });
    }

    if (req.method === 'POST' && pathname === '/api/dev/shutdown' && this.envConfig?.isolated) {
      sendJson(res, 200, { ok: true, shuttingDown: true, pid: process.pid, envMode: this.envConfig.envMode });
      if (typeof this.onRequestShutdown === 'function') {
        setTimeout(() => this.onRequestShutdown(), 60);
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/tasks') {
      const status = parsed.searchParams.get('status') || 'all';
      const q = parsed.searchParams.get('q') || '';
      const hasNote = parsed.searchParams.get('hasNote') === 'true' || parsed.searchParams.get('hasNote') === '1';
      const overdueOnly = parsed.searchParams.get('overdueOnly') === 'true' || parsed.searchParams.get('overdueOnly') === '1';
      const snap = this.store.getSnapshot({ status, q, hasNote, overdueOnly });
      return sendJson(res, 200, { ok: true, ...snap });
    }

    if (req.method === 'POST' && pathname === '/api/tasks') {
      const rawBody = await readBody(req);
      let restrictedPayload = rawBody;
      try { restrictedPayload = rawBody ? JSON.parse(rawBody) : {}; } catch {}
      const result = await this.restrictedIngest.post(credentialsFromRequest(req), restrictedPayload);
      const { statusCode = 500, ...body } = result || {};
      return sendJson(res, statusCode, body);
    }

    return sendJson(res, 404, { ok: false, error: `未知接口路径: ${req.method} ${pathname}` });
  }

  startInboxWatcher() {
    if (this.store.readOnly || this.inboxTimer) return;
    let ready = Promise.resolve();
    if (!this.restrictedResumedOnce) {
      this.restrictedResumedOnce = true;
      ready = Promise.resolve(this.restrictedIngest.resume());
    }
    const scan = () => ready.then(() => this.restrictedIngest.scanInbox()).catch(() => {});
    void scan();
    this.inboxTimer = setInterval(() => void scan(), 3000);
    this.inboxTimer.unref?.();
  }

  stopInboxWatcher() {
    clearInterval(this.inboxTimer);
    this.inboxTimer = null;
  }

  onProtectionChanged(status = protectionSnapshot(this.store)) {
    if (status.readOnly) {
      this.stopInboxWatcher();
      if (this.apiAccess) this.resetApiSecurityForReadOnly();
    } else if (this.server) {
      if (this.apiAccess && !this.store.readOnly) this.renewApiCredentials();
      this.startInboxWatcher();
    }
  }

  scanInbox() {
    if (this.store.readOnly) return;
    return this.restrictedIngest.scanInbox();
  }

  async stop() {
    this.stopInboxWatcher();
    this.restrictedResumedOnce = false;
    if (this.server) {
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
    }
    this.deactivateApiSecurity();
  }
}

module.exports = { LocalAgentServer };
