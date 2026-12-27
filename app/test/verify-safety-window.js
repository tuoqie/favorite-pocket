'use strict';
require('../scripts/test-sandbox').assertTestSandbox();
// 可选的隐藏窗口验收。由 Node 建立并拥有独立的模拟数据，子进程只运行未打包的测试入口。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const rows = [{id: 'demo', kind: 'note', title: '只用于临时验证', note: {text:'可恢复的笔记'}, points: []}];
const broken = '[{"id":"unfinished"';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function runWindow(scenario) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-window-'));
  const data = path.join(root, 'data');
  const file = path.join(data, 'tasks.json');
  fs.mkdirSync(data);
  const hasUnreadableTasks = scenario === 'locked' || scenario === 'locked-compact';
  const hasLiveTasks = scenario === 'live' || scenario === 'live-compact';
  fs.writeFileSync(file, hasLiveTasks ? JSON.stringify(rows) : (scenario === 'empty' ? '[]' : broken));
  if (scenario.endsWith('-compact')) {
    fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({zoom:false}));
  }
  const expected = structuredClone(rows);
  if (scenario === 'restore') {
    const {createIsolatedMockSamplePngBuffer} = require('../src/main/tray-icon');
    expected[0].author = '@星野Lab';
    const image = path.join(data, 'images', '模拟 图片#1.png');
    fs.mkdirSync(path.dirname(image));
    fs.writeFileSync(image, createIsolatedMockSamplePngBuffer(80, 60));
    expected[0].imageUrl = require('node:url').pathToFileURL(image).href;
    fs.writeFileSync(file + '.bak', JSON.stringify(expected));
  }
  const env = {
    ...require('../scripts/test-sandbox').childEnvironment(root, os.tmpdir()),
    POCKET_HEADLESS_TEST: '1', POCKET_WINDOW_CASE: scenario,
    POCKET_TEST_DATA_DIR: data, POCKET_TEST_USER_DATA_DIR: path.join(root, 'profile')
  };
  fs.mkdirSync(env.POCKET_TEST_USER_DATA_DIR);
  try {
    const dist = path.join(__dirname, '..', 'node_modules', 'electron', 'dist');
    const exe = path.join(dist, process.platform === 'win32' ? 'electron.exe' : 'electron');
    assert(fs.existsSync(exe), '请先确认本地已安装 Electron，本测试不会下载任何组件。');
    const result = spawnSync(exe, [__filename], {
      env, encoding: 'utf8', timeout: 30000, windowsHide: true, cwd: path.resolve(__dirname, '..')
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, String(result.stdout) + '\n' + result.stderr);
    const proof = JSON.parse(fs.readFileSync(path.join(root, 'proof.json'), 'utf8'));
    assert.equal(proof.scenario, scenario);
    if (hasUnreadableTasks) {
      assert.equal(fs.readFileSync(file, 'utf8'), broken);
      assert.equal(fs.existsSync(path.join(data, 'endpoint.json')), false);
      assert.equal(fs.existsSync(file + '.bak'), false);
    } else if (scenario === 'restore') {
      const archive = fs.readdirSync(data).find(n => /^tasks\.corrupt-/.test(n));
      assert.equal(fs.readFileSync(path.join(data, archive), 'utf8'), broken);
      assert.deepEqual(JSON.parse(fs.readFileSync(file)), expected);
    } else if (hasLiveTasks) {
      assert.equal(fs.readFileSync(file, 'utf8'), 'external-change');
      assert.equal(JSON.parse(fs.readFileSync(file + '.bak'))[0].note.text, '先保存成功');
    } else {
      assert.deepEqual(JSON.parse(fs.readFileSync(file)), []);
    }
    console.log('PASS', JSON.stringify(proof));
  } finally {
    fs.rmSync(root, {recursive:true, force:true, maxRetries:5, retryDelay:150});
  }
}

async function verify(win, scenario, root) {
  const js = code => win.webContents.executeJavaScript(code);
  const info = await js('window.pocketBridge.getBootstrap()');
  const hasLiveTasks = scenario === 'live' || scenario === 'live-compact';
  assert.equal(info.envInfo.isolated, true);
  assert.equal(info.envInfo.envMode, 'test');
  assert.equal(info.endpoint.pid, process.pid);
  assert.equal(path.relative(path.join(root, 'data'), info.envInfo.dataDir), '');
  assert(info.endpoint.port >= 17990 && info.endpoint.port <= 18000);
  win.webContents.send('pocket:host-command', {action:'open-drawer'});
  for (let i = 0; i < 40 && !(await js('!!document.querySelector("[data-act=open-create]")')); i++) await delay(80);
  if (scenario === 'live-compact') {
    await js('document.querySelector("[data-act=select]").click()');
    await delay(100);
  }
  if (hasLiveTasks) {
    await js('(' + function () {
      const ta = document.querySelector('.note-textarea');
      for (const text of ['第一版', '第二版', '先保存成功']) {
        ta.value = text;
        ta.dispatchEvent(new Event('input', {bubbles:true}));
        if (text === '先保存成功') document.querySelector('[data-act=save-note]').click();
        else ta.dispatchEvent(new KeyboardEvent('keydown', {bubbles:true, ctrlKey:true, key:'Enter'}));
      }
    }.toString() + ')()');
    const currentText = () => js('window.pocketBridge.getBootstrap().then(v=>v.snapshot.tasks[0].note.text)');
    for (let i = 0; i < 30 && (await currentText()) !== '先保存成功'; i++) await delay(100);
    await delay(250);
    assert.equal(await currentText(), '先保存成功');
    fs.writeFileSync(path.join(root, 'data', 'tasks.json'), 'external-change');
    await js('(' + function () {
      const ta = document.querySelector('.note-textarea');
      ta.value = '保留这份尚未写进文件的草稿';
      ta.dispatchEvent(new Event('input', {bubbles:true}));
    }.toString() + ')()');
  }
  for (let i = 0; i < 40 && !(await js('!!document.querySelector(".protection-banner")')); i++) await delay(80);
  const banner = await js('document.querySelector(".protection-banner")?.textContent.trim()');
  const buttonDisabled = await js('document.querySelector("[data-act=open-create]")?.disabled');
  const locked = hasLiveTasks || scenario === 'locked' || scenario === 'locked-compact';
  if (locked) assert.match(banner, /所有写入已暂停/);
  else if (scenario === 'restore') assert.match(banner, /已从健康备份恢复/);
  else assert.equal(banner, undefined);
  assert.equal(buttonDisabled, locked);
  const emptyText = await js('[...document.querySelectorAll(".empty-box")].map(el=>el.textContent.trim())');
  if (scenario === 'locked' || scenario === 'locked-compact') {
    assert(emptyText.length >= 1);
    assert(emptyText.every(text => /记录暂时无法读取/.test(text)));
    assert(emptyText.every(text => /请保留原文件/.test(text) && /暂停保存/.test(text)));
    assert(emptyText.every(text => !/已全部清空|列表为空|暂无任务|新建|自动推送/.test(text)));
    assert.equal(await js('document.querySelector(".shell").classList.contains("is-zoomed")'), scenario === 'locked');
  }
  if (scenario === 'empty') {
    assert(emptyText.some(text => /待处理已全部清空/.test(text)));
    assert(emptyText.every(text => !/记录暂时无法读取/.test(text)));
  }
  // 文案变化不能让无关错误被吃掉，也不能让真实只读错误漏报。
  const handled = await js('(' + function () {
    return [{code:'STORE_READ_ONLY', message:'changed wording'}, {code:'OTHER', message:'只读保护'}].map(reason => {
      const event = new PromiseRejectionEvent('unhandledrejection', {promise:Promise.resolve(), reason, cancelable:true});
      window.dispatchEvent(event);
      return event.defaultPrevented;
    });
  }.toString() + ')()');
  assert.deepEqual(handled, [true,false]);
  if (hasLiveTasks) {
    const draft = await js('(' + function () {
      const ta = document.querySelector('.note-textarea');
      return [ta.value, ta.readOnly, ta.disabled];
    }.toString() + ')()');
    assert.deepEqual(draft, ['保留这份尚未写进文件的草稿', true, false]);
    if (scenario === 'live') {
      await js('document.querySelector("[data-act=toggle-search]").click()');
      await js('(' + function () {
        const input = document.querySelector('.search-input');
        input.value = '肯定找不到';
        input.dispatchEvent(new Event('input', {bubbles:true}));
      }.toString() + ')()');
      assert.match(await js('document.querySelector(".rows-scroll .empty-box")?.textContent.trim()'), /未找到匹配任务.*换个关键词试试.*暂停保存/);
      await js('(' + function () {
        const input = document.querySelector('.search-input');
        input.value = '';
        input.dispatchEvent(new Event('input', {bubbles:true}));
      }.toString() + ')()');
    }
    if (scenario === 'live-compact') {
      await js('document.querySelector("[data-act=back]").click()');
      await delay(100);
    }
    await js('document.querySelector("[data-act=filter][data-val=done]").click()');
    await delay(100);
    const filteredEmpty = await js('[...document.querySelectorAll(".empty-box")].map(el=>el.textContent.trim())');
    assert(filteredEmpty.length >= 1);
    assert(filteredEmpty.every(text => /当前筛选暂无可显示任务/.test(text) && /暂停保存/.test(text)));
    assert(filteredEmpty.every(text => !/已全部清空|列表为空|暂无任务|新建|自动推送/.test(text)));
    assert.equal(await js('document.querySelector(".shell").classList.contains("is-zoomed")'), scenario === 'live');
  }
  const latest = await js('window.pocketBridge.getBootstrap()');
  assert.equal(latest.endpoint.instanceId, info.endpoint.instanceId);
  const base = 'http://127.0.0.1:' + info.endpoint.port;
  const health = await require('../scripts/test-sandbox').verifyTestEndpoint(info.endpoint, info.envInfo.dataDir, 'test', locked);
  assert.equal(locked ? info.endpoint.pid : health.pid, process.pid);
  assert.equal(locked ? latest.snapshot.protection.readOnly : health.protection.readOnly, locked);
  assert.equal(locked ? latest.snapshot.total : health.total, ['locked', 'locked-compact', 'empty'].includes(scenario) ? 0 : 1);
  if (locked) {
    assert.equal(await js("window.pocketBridge.saveNote('demo', '不能写入').then(()=>'',e=>e.code)"), 'STORE_READ_ONLY');
    const denial = await fetch(base + '/api/tasks/demo', {method:'PATCH', redirect:'error', body:JSON.stringify({note:'不应写入'})});
    assert.equal(denial.status, 403, '未开放的外部管理接口应在进入只读业务保护前拒绝');
  } else if (scenario === 'restore') {
    assert.equal(info.snapshot.tasks[0].note.text, rows[0].note.text);
    const imageWidth = () => js('document.querySelector(".detail-image-frame img")?.naturalWidth');
    for (let i = 0; i < 30 && !(await imageWidth()); i++) await delay(80);
    assert.equal(await imageWidth(), 80);
    const {readTaskImageBlocks} = require('../src/main/ai-engine');
    const blocks = readTaskImageBlocks(info.snapshot.tasks[0], 1, {envMode:'test', isolated:true, dataDir:info.envInfo.dataDir});
    assert.equal(blocks[0].data, fs.readFileSync(path.join(root, 'data', 'images', '模拟 图片#1.png')).toString('base64'));
    // 恢复后，作者名只在作者栏出现也能搜回原任务。
    await js('document.querySelector("[data-act=toggle-search]").click()');
    const search = text => js('(' + function (query) {
      const input = document.querySelector('.search-input');
      input.value = query;
      input.dispatchEvent(new Event('input', {bubbles:true}));
      return [...document.querySelectorAll('.rows-scroll [data-act=select]')].map(el => el.dataset.id);
    }.toString() + ')(' + JSON.stringify(text) + ')');
    assert.deepEqual(await search('山川Lab'), []);
    assert.deepEqual(await search('  星野lab  '), ['demo'], '应能按作者找回已恢复的任务');
  }
  const protection = locked ? latest.snapshot.protection : health.protection;
  fs.writeFileSync(path.join(root, 'proof.json'), JSON.stringify({scenario, buttonDisabled, readOnly:locked, code:protection.code, emptyText}));
}

if (process.versions.electron) {
  const {app} = require('electron');
  const root = path.dirname(process.env.POCKET_TEST_DATA_DIR || '');
  const scenario = process.env.POCKET_WINDOW_CASE;
  assert.equal(path.relative(os.tmpdir(), path.dirname(root)), '');
  assert(/^pocket-test-window-/.test(path.basename(root)) && ['locked', 'locked-compact', 'restore', 'live', 'live-compact', 'empty'].includes(scenario));
  assert.equal(process.env.POCKET_ENV, 'test');
  assert.equal(process.env.POCKET_ISOLATED_MODE, '1');
  assert.equal(process.env.POCKET_HEADLESS_TEST, '1');
  app.setPath('userData', path.join(root, 'profile'));
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-background-networking');
  app.once('browser-window-created', (_event, win) => {
    win.webContents.once('did-finish-load', () => {
      verify(win, scenario, root).then(() => app.quit(), err => {console.error(err); app.exit(1);});
    });
  });
  require('../src/main/main');
} else {
  for (const scenario of ['locked', 'locked-compact', 'restore', 'live', 'live-compact', 'empty']) runWindow(scenario);
}
