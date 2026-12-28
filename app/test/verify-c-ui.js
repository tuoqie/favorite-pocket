'use strict';
require('../scripts/test-sandbox').assertTestSandbox();
// node scripts/run-isolated.js ui（默认跑 both，支持可选 suite 与本轮沙盒内新目录）
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const delay = ms => new Promise(r => setTimeout(r, ms));
const id = n => 't' + String(n).padStart(2, '0');
const original = n => n <= 2 ? ('第' + n + '条笔记\n').repeat(55) : '原有笔记 ' + n + '\n第二行 ' + n;
const draft = method => '搜索结果中的专属笔记 ' + method + '\n新段落：不会覆盖第 30 条。  ';

function launch() {
  const [suite = 'both', dest = ''] = process.argv.slice(2);
  assert(['baseline','list','split','both'].includes(suite));
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'pocket-test-cui-'));
  const evidence = dest ? path.resolve(dest) : path.join(root,'evidence');
  fs.mkdirSync(evidence);
  const env = {
    ...require('../scripts/test-sandbox').childEnvironment(root, os.tmpdir()),
    POCKET_HEADLESS_TEST: '1',
    POCKET_TEST_DATA_DIR: path.join(root,'data'),
    POCKET_TEST_USER_DATA_DIR: path.join(root,'profile'),
    UI_EVIDENCE: evidence,
    UI_SUITE: suite
  };
  for (const dir of [env.POCKET_TEST_DATA_DIR,env.POCKET_TEST_USER_DATA_DIR]) fs.mkdirSync(dir);
  const now = Date.now();
  const archiveTime = Date.parse('2026-11-20T12:00:00+08:00');
  const archiveKeywords = ['烘焙','发酵','面包','甜点'];
  const rows = Array.from({length:95},(_,i)=>{
    const n=i+1;
    const done = n > 60;
    const archiveKeyword = done ? archiveKeywords[(n-61)%archiveKeywords.length] : '';
    return {id:id(n), title:(archiveKeyword ? archiveKeyword+' · ' : '')+'模拟阅读任务 '+id(n), kind:'text', createdAt:now-n,
      done, completedAt:done?archiveTime-(n-61)*60000:0,
      author:'作者'+(n%2?'春':'夏'), category:'阅读', summary:n===3?'短摘要':(done ? archiveKeyword+'要点与实践方法。' : '长篇内容模拟，阅读要点与实践方法。').repeat(60),
      points:n===3?[]:['从一段文字开始','位置与笔记分开验证'], transcript:n===3?'':'原话'.repeat(160), note:{text:original(n)}};
  });
  fs.writeFileSync(path.join(env.POCKET_TEST_DATA_DIR,'tasks.json'), JSON.stringify(rows));
  fs.writeFileSync(path.join(env.POCKET_TEST_DATA_DIR,'settings.json'), JSON.stringify({zoom:true,pinned:true}));
  const exe = path.resolve(__dirname,'../node_modules/electron/dist/electron.exe');
  assert(fs.existsSync(exe));
  try {
    for (const step of suite==='baseline'?['run']:['run','restart']) {
      const args = ['--user-data-dir='+env.POCKET_TEST_USER_DATA_DIR, __filename];
      const child = spawnSync(exe,args,{cwd:path.resolve(__dirname,'..'),env:{...env,UI_STEP:step},windowsHide:true,timeout:90000,encoding:'utf8'});
      if (child.error) throw child.error;
      assert.equal(child.status,0,child.stderr + child.stdout);
      assert(fs.existsSync(path.join(evidence,step+'.ok')));
      console.log(suite,step,'PASS');
    }
  } finally {
    assert.equal(path.dirname(root),os.tmpdir());
    assert(/^pocket-test-cui-[\w-]+$/.test(path.basename(root)));
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4});
  }
}

// 只在这个隔离窗口模拟订阅的返回值。选择、保存、重开走真实渲染页和主进程。
async function verifyModelPicker({win,js,log,wait,shot,act,boot,step}) {
  const previous = 'gpt-6.2-astra';
  const next = 'gpt-6.3-astra';
  if (step === 'restart') {
    assert.equal(boot.ai.activeModelId, next);
    log('model-reopen', { modelId: boot.ai.activeModelId });
    return;
  }
  await js('pocketBridge.updateSettings({ai:{modelId:"gpt-6.2-astra"}})');
  const ipc = win.webContents.ipc;
  let mode = 'initial';
  let calls = 0;
  const status = async () => {
    const ai = await js('pocketBridge.getBootstrap().then(b=>b.ai)');
    const codex = ai.providers.find(p => p.id === 'openai-codex');
    ai.connected = codex.connected = true;
    if (mode !== 'initial') {
      codex.fromSubscription = true;
      codex.models = [{id:previous, name:'GPT-6.2 Astra'}];
      if (mode !== 'removed') codex.models.push({id:next, name:'GPT-6.3 Astra'});
      codex.recommendedModel = previous;
      if (mode === 'empty') {
        codex.models = [];
        codex.recommendedModel = '';
      }
    }
    return ai;
  };
  ipc.handle('ai:status', status);
  ipc.handle('ai:refresh-codex-models', async () => {
    calls++;
    if (mode === 'initial') mode = 'updated';
    return { ok: mode !== 'failure' };
  });
  try {
    await act('open-ai');
    await wait('!!document.querySelector(".ai-model-select")');
    assert(await js('!!document.querySelector("[data-act=refresh-codex-models]")'), '缺少订阅模型刷新入口');
    await wait('!!document.querySelector(".ai-model-select:not(:disabled) option[value=\\"gpt-6.3-astra\\"]")');
    assert.equal(await js('document.querySelector(".ai-model-select").value'), previous);
    assert.equal(calls, 1);
    await js('document.querySelector(".ai-model-select").scrollIntoView({block:"center"})');
    await shot('codex-catalog');
    await js('(()=>{const el=document.querySelector(".ai-model-select");el.value="gpt-6.3-astra";el.dispatchEvent(new Event("change",{bubbles:true}));})()');
    await wait('pocketBridge.getBootstrap().then(b => b.ai.activeModelId === "gpt-6.3-astra")');
    await wait('document.querySelector(".ai-model-select:not(:disabled)")?.value==="gpt-6.3-astra"');
    await js('document.querySelector(".proxy-url-input").value="未提交的测试内容"');
    mode = 'failure';
    await act('refresh-codex-models');
    await wait('document.querySelector(".model-catalog-status")?.textContent.includes("刷新失败")');
    assert.equal(await js('document.querySelector(".ai-model-select").value'), next);
    assert.equal(await js('document.querySelector(".proxy-url-input").value'), '未提交的测试内容');
    mode = 'removed';
    await act('refresh-codex-models');
    await wait('document.querySelector(".model-catalog-status")?.textContent.includes("重新选择")');
    assert.equal(await js('document.querySelector(".ai-model-select").value'), next);
    assert.equal(await js('pocketBridge.getBootstrap().then(b=>b.ai.activeModelId)'), next);
    assert.equal(calls, 3);
    await shot('codex-unlisted');
    mode = 'empty';
    await act('refresh-codex-models');
    await wait('document.querySelector(".model-catalog-status")?.textContent.includes("暂无可用")');
    assert(await js('document.querySelector(".ai-model-select").disabled'));
    assert.equal(await js('pocketBridge.getBootstrap().then(b=>b.ai.activeModelId)'), next);
    mode = 'updated';
    await act('refresh-codex-models');
    await wait('document.querySelector(".ai-model-select:not(:disabled)")?.value==="gpt-6.3-astra"');
    assert.equal(calls, 5);
    log('model-picker',{calls,previous,next,preserved:true});
    await act('cancel-panel');
    await wait('!!document.querySelector(".note-textarea")');
  } finally {
    ipc.removeHandler('ai:status');
    ipc.removeHandler('ai:refresh-codex-models');
  }
}

async function verify(win, root) {
  const {UI_SUITE:suite,UI_STEP:step,UI_EVIDENCE:dest} = process.env;
  const js = code => win.webContents.executeJavaScript(code);
  const log = (name,result) => fs.appendFileSync(path.join(dest,'results.jsonl'),JSON.stringify({step,name,result})+'\n');
  const wait = async code => {
    for(let i=0;i<80;i++){if(await js(code))return;await delay(50);}
    throw Error('timeout: '+code);
  };
  const capture = async () => {
    // 隐藏窗口刚打开时合成器可能尚未提供首帧。仅重试此错误，仍要求截图成功。
    for (let attempt=1; ; attempt++) {
      try {
        return await win.webContents.capturePage();
      } catch (error) {
        if (error.message !== 'UnknownVizError' || attempt >= 4) throw error;
        log('retry-frame',{attempt});
        await delay(220);
      }
    }
  };
  const shot = async name => {
    if (name.startsWith('archive-')) {
      // 隐藏窗口的首帧可能刚开始过渡。等真实界面完成动画再取证。
      for (let i=0; i<12; i++) {
        await capture();
        await delay(80);
        if (await js('document.querySelector(".archive-space").getAnimations({subtree:true}).every(a=>a.playState!=="running")')) break;
      }
      assert(await js('[...document.querySelectorAll(".archive-rack .spread > *")].every(el=>getComputedStyle(el).opacity==="1")'));
    }
    await capture();
    await delay(160);
    const frame = await capture();
    assert(!frame.isEmpty());
    fs.writeFileSync(path.join(dest,step+'-'+name+'.png'),frame.toPNG());
  };
  // 两个独立进程都必须使用本次测试的持久化目录。
  const profile = path.join(root,'profile');
  const sessionDir = path.join(profile,'session');
  const app = require('electron').app;
  assert.equal(path.relative(profile,app.getPath('userData')),'');
  assert.equal(path.relative(sessionDir,app.getPath('sessionData')),'');
  assert(win.webContents.session.isPersistent());
  assert.equal(path.relative(sessionDir,win.webContents.session.getStoragePath()),'');
  assert.equal(win.webContents.getURL(),require('node:url').pathToFileURL(path.resolve(__dirname,'../src/renderer/index.html')).href);
  const boot = await js('window.pocketBridge.getBootstrap()');
  assert.equal(boot.envInfo.envMode,'test');
  assert.equal(boot.envInfo.isolated,true);
  assert.equal(boot.endpoint.pid,process.pid);
  assert.equal(path.relative(path.join(root,'data'),boot.envInfo.dataDir),'');
  assert(boot.endpoint.port>=17990 && boot.endpoint.port<=18000);
  const registration=JSON.parse(fs.readFileSync(path.join(root,'data','endpoint.json'),'utf8'));
  assert(boot.endpoint.instanceId);
  assert.equal(registration.port,boot.endpoint.port);
  const sandbox=require('../scripts/test-sandbox');
  const anonymousHealth=await (await fetch('http://127.0.0.1:'+registration.port+'/api/health',{redirect:'error'})).json();
  assert.equal(anonymousHealth.authorizationRequired,true);
  assert.equal(Object.hasOwn(anonymousHealth,'instanceId'),false);
  const credentials=sandbox.readTestCredentials(path.join(root,'data'),'read',registration,'test');
  const health=await (await fetch('http://127.0.0.1:'+registration.port+'/api/health',{
    redirect:'error',headers:sandbox.testCredentialHeaders(credentials)
  })).json();
  for(const info of [registration,health]){
    assert.equal(info.instanceId,boot.endpoint.instanceId);
    assert.equal(info.pid,process.pid);
    assert.equal(info.envMode,'test');
    assert.equal(info.isolated,true);
    assert.equal(path.relative(path.join(root,'data'),info.dataDir),'');
  }
  log('health-identity',{registration:true,bootstrap:true,health:true});
  const removed = step==='restart' && suite!=='split';
  assert.equal(boot.snapshot.tasks.length,removed ? 94 : 95);
  assert.equal(boot.snapshot.tasks.some(t=>t.id==='t35'), !removed);
  log('isolated',{pid:process.pid,mode:boot.envInfo.envMode,port:boot.endpoint.port,tasks:boot.snapshot.tasks.length});
  win.webContents.setBackgroundThrottling(false);
  win.setBounds({width:988,height:820});
  win.webContents.send('pocket:host-command',{action:'open-drawer'});
  await wait('document.querySelector(".is-open .rows-scroll") && document.querySelector(".note-textarea")');
  await capture();
  await delay(550);
  await capture();
  await delay(150);
  const click = async selector => {await js('document.querySelector('+JSON.stringify(selector)+').click()');await delay(85);};
  const act = name => click('[data-act="'+name+'"]');
  const select = n => click('[data-act="select"][data-id="'+id(n)+'"]');
  const position = () => js('('+function(){
    const el=document.querySelector('.rows-scroll');
    const top=el.getBoundingClientRect().top;
    const first=[...el.querySelectorAll('[data-row-id]')].find(r=>r.getBoundingClientRect().bottom>top);
    return {top:el.scrollTop,id:first?.dataset.rowId,y:first?.getBoundingClientRect().top-top,
      active:el.querySelector('.active')?.dataset.rowId,title:document.querySelector('.detail-title')?.textContent};
  }.toString()+')()');
  const scroll = async n => {
    await js("document.querySelector('[data-row-id="+id(n)+"]').scrollIntoView({block:'center'})");
    await delay(100);
  };
  const ctx={win,js,log,wait,delay,shot,click,act,select,position,scroll,step,boot,id,original,draft};
  if (suite==='both') await verifyModelPicker(ctx);
  if (suite==='baseline') {
    await scroll(30);
    const before=await position();
    await shot('before');
    await select(30);
    const after=await position();
    log('jump',{before,after});
    await shot('after');
    assert(before.top>0 && after.top===0 && after.active==='t30');
    await act('toggle-zoom');
    await delay(450);
    await scroll(30);
    const single=await position();
    await select(30);
    await act('back');
    log('back',{before:single,after:await position()});
    assert(single.top>0 && (await position()).top===0);
  } else {
    if (suite!=='split') await require('./ui-list-cases')(ctx);
    if (suite!=='list' && step==='run') await require('./ui-divider-cases')(ctx);
    if (suite!=='list') await require('./ui-preferences-cases')(ctx);
    if (step==='restart') {
      // 仅损坏本次生成的临时样本，验证写入失败时仍保留原任务草稿。
      await select(30);
      await act('toggle-search');
      await js(`(()=>{const input=document.querySelector('.search-input');input.value='t41';
        input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await select(41);
      fs.writeFileSync(path.join(root,'data','tasks.json'),'external-change');
      await js(`(()=>{const t=document.querySelector('.note-textarea');
        t.focus();t.value='模拟失败，原任务草稿保留';t.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      if (suite==='split') await act('save-note');
      else await act('clear-search');
      await wait('!!document.querySelector(".protection-banner")');
      assert.equal(await js("document.querySelector('.note-textarea').value"),'模拟失败，原任务草稿保留');
      assert.equal(await js("document.querySelector('.note-textarea').readOnly"),true);
      assert.equal(await js("document.querySelector('[data-act=save-note]').disabled"),true);
      assert.equal(await js("document.querySelector('[data-act=ai-deep]').dataset.id"),'t41');
      assert.equal(fs.readFileSync(path.join(root,'data','tasks.json'),'utf8'),'external-change');
      await shot('protected');
      log('write-failure',{sameTask:true,draft:true,readOnly:true,originalPreserved:true});
    }
  }
  fs.writeFileSync(path.join(dest,step+'.ok'),suite);
}

if (!process.versions.electron) launch();
else {
  const {app} = require('electron');
  const root = process.env.USERPROFILE;
  assert.equal(path.relative(os.tmpdir(),path.dirname(root)),'');
  assert(/^pocket-test-cui-/.test(path.basename(root)));
  assert.equal(process.env.POCKET_ENV,'test');
  assert.equal(process.env.POCKET_ISOLATED_MODE,'1');
  assert.equal(process.env.POCKET_HEADLESS_TEST,'1');
  assert.equal(process.env.POCKET_TEST_DATA_DIR,path.join(root,'data'));
  assert.equal(process.env.POCKET_TEST_USER_DATA_DIR,path.join(root,'profile'));
  app.setPath('userData',path.join(root,'profile'));
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-smooth-scrolling');
  app.commandLine.appendSwitch('disable-background-networking');
  app.once('browser-window-created',(_e,win)=>{
    win.webContents.once('did-finish-load',()=>{
      verify(win,root).then(()=>app.quit(),e=>{console.error(e);app.exit(1);});
    });
  });
  require('../src/main/main');
}
