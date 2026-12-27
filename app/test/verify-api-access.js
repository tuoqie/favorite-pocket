'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const test = require('node:test');
const assert = require('node:assert/strict');
const { inspect } = require('node:util');
const { existsSync } = require('node:fs');
const path = require('node:path');

const target = path.join(__dirname, '../src/main/api-access.js');
const context = { envMode: 'test', isolated: true, instanceId: 'fixture-a' };
const management = ['update', 'delete', 'clearCompleted', 'summarize', 'sync'];
const unauthenticated = { allowed: false, code: 'UNAUTHORIZED' };
const forbidden = { allowed: false, code: 'FORBIDDEN' };

function fixture(options = {}, env = context) {
  assert.ok(existsSync(target), 'B1 独立权限模块尚未实现');
  const { createApiAccess } = require('../src/main/api-access');
  let time = 100;
  const access = createApiAccess(env, { ttlMs: 10, now: () => time, ...options });
  const check = (ticket, action, changes = {}) => access.authorize({
    ...env, clientId: ticket?.clientId, token: ticket?.token, action, ...changes
  });
  return { access, check, advance: ms => { time += ms; } };
}

test('仅投递和只读互不越权，来路自称管理也无效', () => {
  const { access, check } = fixture();
  const push = access.grant('sender', ['ingest'])();
  const read = access.grant('reviewer', ['read'])();
  assert.deepEqual(check(push, 'ingest'), { allowed: true, clientId: 'sender' });
  assert.deepEqual(check(read, 'read'), { allowed: true, clientId: 'reviewer' });
  assert.deepEqual(check(push, 'read', { role: 'admin', source: 'manual', actions: ['read'] }), forbidden);
  assert.deepEqual(check(read, 'ingest'), forbidden);
  assert.deepEqual(check(push, 'read', { clientId: 'reviewer' }), unauthenticated);
  for (const action of management) {
    assert.deepEqual(check(push, action), forbidden);
    assert.deepEqual(check(read, action), forbidden);
  }
});

test('管理默认关闭，混入禁用权限不能得到部分授权', () => {
  const { access } = fixture();
  for (const action of management) {
    assert.throws(() => access.grant('app', ['ingest', action]), TypeError);
  }
});

test('管理操作必须逐项开启、逐项授予，未授予的操作仍拒绝', () => {
  for (const action of management) {
    const { access, check } = fixture({ enabledManagement: [action] });
    const ticket = access.grant('operator', [action])();
    assert.equal(check(ticket, action).allowed, true);
    for (const other of ['ingest', 'read', ...management].filter(a => a !== action)) {
      assert.deepEqual(check(ticket, other), forbidden);
      if (management.includes(other)) assert.throws(() => access.grant('other', [other]), TypeError);
    }
  }
  const { access, check } = fixture({ enabledManagement: management });
  const scoped = access.grant('operator', ['update'])();
  assert.deepEqual(check(scoped, 'delete'), forbidden);
});

test('投递加读取必须显式组合，授权后修改原数组不能提权', () => {
  const actions = ['ingest', 'read'];
  const enabledManagement = ['delete'];
  const { access, check } = fixture({ enabledManagement });
  const ticket = access.grant('two', actions)();
  actions.push('delete');
  enabledManagement.push('sync');
  assert.equal(check(ticket, 'read').allowed, true);
  assert.equal(check(ticket, 'ingest').allowed, true);
  assert.deepEqual(check(ticket, 'delete'), forbidden);
  assert.throws(() => access.grant('other', ['sync']), TypeError);
});

test('未声明的操作、文件访问、测试控制和通配符全部拒绝', () => {
  const { access, check } = fixture({ enabledManagement: management });
  const ticket = access.grant('all', ['ingest', 'read', ...management])();
  for (const action of ['*', 'admin', 'readFile', 'shutdown', 'inspect', 'constructor', '__proto__', '', null, ['read']]) {
    assert.deepEqual(check(ticket, action), forbidden);
    assert.throws(() => access.grant('other', [action]), TypeError);
  }
});

test('缺失、错误或类型不对的凭据一律拒绝，非法请求不调用业务', () => {
  const { access, check } = fixture();
  const push = access.grant('sender', ['ingest'])();
  let ingested = 0;
  const dispatch = decision => { if (decision.allowed) ingested++; };
  for (const bad of [null, {}, undefined, 'request']) {
    assert.deepEqual(access.authorize(bad), unauthenticated);
  }
  for (const token of ['', undefined, null, {}, [push.token], push.token + ' ', push.token.slice(1), push.token.split('').reverse().join('') + 'x']) {
    const result = check(push, 'ingest', { token });
    assert.deepEqual(result, unauthenticated);
    dispatch(result);
  }
  dispatch(check(push, 'delete'));
  dispatch(check(push, 'ingest', { clientId: 'unknown' }));
  assert.equal(ingested, 0);
  dispatch(check(push, 'ingest'));
  assert.equal(ingested, 1);
});

test('只要携带网页来源，即使凭据有效也不放行', () => {
  const { access, check } = fixture();
  const ticket = access.grant('sender', ['ingest'])();
  for (const origin of ['https://example.invalid', 'http://localhost', 'null', '', null, []]) {
    assert.deepEqual(check(ticket, 'ingest', { origin }), forbidden);
  }
});

test('轮换只影响自己的权限，旧凭据立即失效', () => {
  const { access, check } = fixture();
  const renew = access.grant('one', ['ingest']);
  const first = renew();
  const other = access.grant('two', ['ingest'])();
  const next = renew('two', ['read']);
  assert.ok(next.token !== first.token);
  assert.deepEqual(check(first, 'ingest'), unauthenticated);
  assert.equal(check(other, 'ingest').allowed, true);
  assert.deepEqual(check(next, 'ingest'), { allowed: true, clientId: 'one' });
  assert.deepEqual(check(next, 'read'), forbidden);
});

test('到期边界拒绝，原获准调用方可以重新获取同范围凭据', () => {
  const { access, check, advance } = fixture();
  const renew = access.grant('reviewer', ['read']);
  const old = renew();
  advance(9);
  assert.equal(check(old, 'read').allowed, true);
  advance(1);
  assert.deepEqual(check(old, 'read'), unauthenticated);
  advance(50);
  const fresh = renew();
  assert.equal(check(fresh, 'read').allowed, true);
  assert.deepEqual(check(fresh, 'ingest'), forbidden);
  assert.deepEqual(check(old, 'read'), unauthenticated);
});

test('撤销后旧凭据和旧签发入口都失效，同名重新授权也不会复活', () => {
  const { access, check } = fixture();
  const issue = access.grant('sender', ['read']);
  const old = issue();
  access.revoke('sender');
  assert.deepEqual(check(old, 'read'), unauthenticated);
  assert.equal(issue(), null);
  const replacement = access.grant('sender', ['ingest'])();
  assert.equal(issue(), null);
  assert.deepEqual(check(old, 'read'), unauthenticated);
  assert.deepEqual(check(replacement, 'read'), forbidden);
  assert.equal(check(replacement, 'ingest').allowed, true);
});

test('直接变更授权也要作废旧凭据和旧签发入口', () => {
  const { access, check } = fixture();
  const issue = access.grant('sender', ['read']);
  const old = issue();
  const replacement = access.grant('sender', ['ingest'])();
  assert.deepEqual(check(old, 'read'), unauthenticated);
  assert.equal(issue(), null);
  assert.equal(check(replacement, 'ingest').allowed, true);
});

test('不同环境和实例之间不串用，伪造请求中的归属也无效', () => {
  const a = fixture();
  const ticket = a.access.grant('sender', ['ingest'])();
  for (const env of [{ ...context, instanceId: 'fixture-b' }, { ...context, envMode: 'development' },
    { ...context, envMode: 'drill' }]) {
    const b = fixture({}, env);
    const other = b.access.grant('sender', ['ingest'])();
    assert.equal(b.check(other, 'ingest').allowed, true);
    assert.deepEqual(b.check(ticket, 'ingest'), unauthenticated);
    assert.deepEqual(a.check(other, 'ingest'), unauthenticated);
    assert.deepEqual(a.check(ticket, 'ingest', env), unauthenticated);
  }
  for (const invalid of [{ instanceId: undefined }, { envMode: undefined }, { isolated: false }, { isolated: undefined }]) {
    assert.deepEqual(a.check(ticket, 'ingest', invalid), unauthenticated);
  }
});

test('停用后不能继续签发，重启同名实例也不接受旧凭据', () => {
  const a = fixture();
  const issue = a.access.grant('sender', ['ingest']);
  const ticket = issue();
  a.access.close();
  assert.equal(issue(), null);
  assert.deepEqual(a.check(ticket, 'ingest'), unauthenticated);
  assert.throws(() => a.access.grant('sender', ['read']));
  const b = fixture();
  const fresh = b.access.grant('sender', ['ingest'])();
  assert.deepEqual(b.check(ticket, 'ingest'), unauthenticated);
  assert.equal(b.check(fresh, 'ingest').allowed, true);
});

test('配置不明、错配或有效期非法时拒绝初始化', () => {
  for (const env of [{}, { ...context, envMode: 'unknown' }, { ...context, isolated: false },
    { ...context, instanceId: ' ' }, { ...context, envMode: 'production' }]) {
    assert.throws(() => fixture({}, env), TypeError);
  }
  for (const options of [{ ttlMs: 0 }, { ttlMs: NaN }, { ttlMs: Infinity }, { ttlMs: '10' },
    { enabledManagement: ['*'] }, { enabledManagement: 'delete' }, { enabledManagement: ['read'] }]) {
    assert.throws(() => fixture(options), TypeError);
  }
  const { access } = fixture();
  assert.throws(() => access.grant('', ['ingest']), TypeError);
  assert.throws(() => access.grant('sender', []), TypeError);
  assert.throws(() => access.grant('sender', 'read'), TypeError);
});

test('空槽不能绕过管理开关或授予缺失的操作', () => {
  const { access } = fixture();
  assert.throws(() => access.grant('sender', new Array(1)), TypeError);
  assert.throws(() => fixture({ enabledManagement: new Array(1) }), TypeError);
});

test('无效时间不能签发凭据或放行请求，时钟恢复后必须重新领取', () => {
  let stamp = 1;
  const { access, check } = fixture({ now: () => stamp });
  const issue = access.grant('sender', ['ingest']);
  for (const value of [null, '0', -Infinity, NaN, Infinity]) {
    const old = issue();
    stamp = value;
    assert.deepEqual(check(old, 'ingest'), unauthenticated);
    assert.equal(issue(), null);
    stamp = 1;
    assert.deepEqual(check(old, 'ingest'), unauthenticated);
  }
});

test('仅重新领取失败也要作废旧凭据，恢复后可再次领取', () => {
  let time = 1;
  const { access, check } = fixture({ now: () => time });
  const issue = access.grant('sender', ['ingest']);
  const old = issue();
  time = NaN;
  assert.equal(issue(), null);
  time = 2;
  assert.deepEqual(check(old, 'ingest'), unauthenticated);
  assert.equal(check(issue(), 'ingest').allowed, true);
});

for (const operation of ['重新签发', '验证']) {
  test(`${operation}时取时间抛错，旧凭据作废，恢复后可重领且不影响其他调用方`, () => {
    let broken = false;
    const { access, check } = fixture({ now: () => {
      if (broken) throw new Error('模拟取时异常');
      return 1;
    } });
    const issue = access.grant('sender', ['ingest']);
    const old = issue();
    const other = access.grant('reader', ['read'])();
    let calls = 0;
    function dispatch(ticket) {
      const decision = check(ticket, 'ingest');
      if (decision.allowed) calls++;
      return decision;
    }

    broken = true;
    if (operation === '重新签发') assert.equal(issue(), null);
    else assert.deepEqual(dispatch(old), unauthenticated);
    broken = false;

    assert.deepEqual(dispatch(old), unauthenticated);
    assert.equal(calls, 0);
    assert.equal(check(other, 'read').allowed, true);
    const fresh = issue();
    assert.equal(dispatch(fresh).allowed, true);
    assert.equal(calls, 1);
    assert.deepEqual(check(fresh, 'read'), forbidden);
  });
}

test('同名调用方在模拟正式与测试环境互拒，仅使用内存标签', () => {
  const isolated = fixture();
  const simulated = fixture({}, { ...context, envMode: 'production', isolated: false });
  const a = isolated.access.grant('same', ['read'])();
  const b = simulated.access.grant('same', ['read'])();
  assert.equal(isolated.check(a, 'read').allowed, true);
  assert.equal(simulated.check(b, 'read').allowed, true);
  assert.deepEqual(isolated.check(b, 'read'), unauthenticated);
  assert.deepEqual(simulated.check(a, 'read'), unauthenticated);
  assert.deepEqual(simulated.check(b, 'read', context), unauthenticated);
  assert.deepEqual(isolated.check(a, 'read', { envMode: 'production', isolated: false }), unauthenticated);
});

test('模拟凭据不进入默认输出、授权结果、错误或日志', t => {
  const seen = [];
  for (const method of ['log', 'info', 'debug', 'warn', 'error']) {
    t.mock.method(console, method, (...args) => seen.push(args));
  }
  const { access, check } = fixture();
  const ticket = access.grant('sender', ['ingest'])();
  assert.ok(typeof ticket.token === 'string' && ticket.token.length > 0);
  const output = [ticket, access, check(ticket, 'ingest'), check(ticket, 'read'), check(ticket, 'ingest', { token: ticket.token + 'x' })];
  assert.throws(() => access.grant('invalid', [ticket.token]), error => {
    output.push(error.stack);
    return error instanceof TypeError;
  });
  assert.ok(!JSON.stringify(output).includes(ticket.token));
  assert.ok(!inspect(output, { depth: null }).includes(ticket.token));
  assert.equal(seen.length, 0);
});
