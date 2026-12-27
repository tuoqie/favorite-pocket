'use strict';
require('../scripts/test-sandbox').assertTestSandbox();
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
module.exports=async ({js,step,win,act,select,scroll,wait,delay,log,position,shot})=>{
  const file=path.join(process.env.UI_EVIDENCE,'preferred.json');
  const stored=()=>{
    const settings=JSON.parse(fs.readFileSync(path.join(process.env.POCKET_TEST_DATA_DIR,'settings.json'),'utf8'));
    return [settings.detailRatioWide,settings.detailRatioSingle];
  };
  const saved=step==='restart' ? JSON.parse(fs.readFileSync(file,'utf8')) : null;
  if (step==='restart') {
    assert.deepEqual(stored(),saved.stored,'重开后必须读回原来的双栏和单栏比例');
    await select(29);
  }
  const wideLayout='.shell.is-zoomed .split-layout';
  const singleLayout='.shell:not(.is-zoomed) .single-layout';
  const ready=selector=>wait(`document.querySelector('${selector}') && !document.querySelector('.drawer').getAnimations().length`);
  const measure=async (layout,id)=>{
    await ready(layout+' [data-act=ai-deep][data-id='+id+']');
    const [reading,note]=await js("['.detail-reading','.note-card'].map(s=>document.querySelector(s).offsetHeight)");
    assert(reading>0 && note>0,'分隔条两侧必须可见');
    return {id,reading,note,ratio:reading/(reading+note)};
  };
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
  // 两次都在同一任务、同一布局下量取实际高度，切换速度由桌面环境决定。
  const wide=await measure(wideLayout,'t29');
  await act('toggle-zoom');
  await ready(singleLayout+' [data-act=select][data-id=t01]');
  await select(1);
  const compact=await measure(singleLayout,'t01');
  await act('toggle-zoom');
  await ready(wideLayout+' .detail-split');
  const current={wide,compact,stored:stored()};
  assert(current.stored.every(value=>Number.isFinite(value) && value>0 && value<1),JSON.stringify(current));
  assert(Math.abs(wide.ratio-current.stored[0])<.02 && Math.abs(compact.ratio-current.stored[1])<.02,
    '两个模式的实际高度应与设置文件内各自的比例一致');
  if (step==='run') {
    fs.writeFileSync(file,JSON.stringify(current));
    // 重开时一个旧值过时、另一个消失，均不能改变已保存的应用设置。
    await js("localStorage.setItem('pocket.detailRatio.wide','0.71');localStorage.removeItem('pocket.detailRatio.single')");
  } else {
    assert.deepEqual(current.stored,saved.stored,'切换布局不得改变分隔条偏好');
    assert(Math.abs(saved.wide.ratio-wide.ratio)<.02 && Math.abs(saved.compact.ratio-compact.ratio)<.02,
      JSON.stringify({saved,current}));
    await select(29);
    await ready(wideLayout+' [data-act=ai-deep][data-id=t29]');
    assert.equal(await js("document.querySelector('.note-textarea').value"),'组合验证的独立记录');
  }
  log('persist',current);
};
