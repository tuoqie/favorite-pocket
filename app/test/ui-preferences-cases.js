'use strict';
require('../scripts/test-sandbox').assertTestSandbox();
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
module.exports=async ({js,step,win,act,select,scroll,wait,delay,log,position,shot})=>{
  const file=path.join(process.env.UI_EVIDENCE,'preferred.json');
  const ratio=()=>js('(()=>{const r=document.querySelector(".detail-reading").offsetHeight;return r/(r+document.querySelector(".note-card").offsetHeight)})()');
  const wide=await ratio();
  if(step==='run'){
    await act('save-note');
    await delay(200);
    await scroll(29);
    await select(29);
    const before=await position();
    await js("document.querySelector('.detail-split').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}))");
    await js("(()=>{const t=document.querySelector('.note-textarea');t.focus();t.value='组合验证的独立记录';t.dispatchEvent(new Event('input',{bubbles:true}))})()");
    win.webContents.send('ai:progress',{type:'summary-stream',taskId:'t29',partialText:'正在等待完成'});
    await wait("document.querySelector('.detail-summary').textContent.includes('正在等待完成')");
    assert.equal(await js("document.querySelector('.note-textarea').value"),'组合验证的独立记录');
    await act('save-note');
    await select(31);
    const after=await position();
    if(process.env.UI_SUITE==='both'){
      assert.equal(after.id,before.id);
      assert(Math.abs(after.y-before.y)<2.1);
    }
    await shot('combined');
    await select(29);
    assert.equal(await js("document.querySelector('.note-textarea').value"),'组合验证的独立记录');
    log('resize-input-ai-save-select',{before,after,streamObserved:true});
  }
  const preferred=await ratio();
  await act('toggle-zoom');
  await delay(500);
  await select(1);
  const compact=await ratio();
  await act('toggle-zoom');
  await delay(500);
  if (step==='run') fs.writeFileSync(file,JSON.stringify({wide:preferred,compact}));
  else {
    const saved=JSON.parse(fs.readFileSync(file,'utf8'));
    assert(Math.abs(saved.wide-wide)<.02 && Math.abs(saved.compact-compact)<.02);
    await select(29);
    assert.equal(await js("document.querySelector('.note-textarea').value"),'组合验证的独立记录');
  }
  log('persist',{wide:preferred,compact});
};
