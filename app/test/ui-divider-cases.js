'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const assert = require('node:assert/strict');

module.exports = async function verifyDividerCases({ win, js, wait, delay, shot, log }) {
  const MIN_READING_HEIGHT = 120;
  const MIN_NOTE_HEIGHT = 160;
  const HEIGHT_TOLERANCE = 2;

  const evaluate = source => js(`(${source})()`);
  const getLayout = () => evaluate(`() => {
    const pane = document.querySelector('.detail-body');
    const reading = document.querySelector('.detail-reading');
    const split = document.querySelector('.detail-split');
    const note = document.querySelector('.note-card');
    const textarea = document.querySelector('.note-textarea');
    if (!pane || !reading || !split || !note || !textarea) return null;
    const paneRect = pane.getBoundingClientRect();
    const readingRect = reading.getBoundingClientRect();
    const splitRect = split.getBoundingClientRect();
    const noteRect = note.getBoundingClientRect();
    return {
      pane: { x: paneRect.x, y: paneRect.y, width: paneRect.width, height: paneRect.height },
      reading: {
        x: readingRect.x,
        y: readingRect.y,
        width: readingRect.width,
        height: readingRect.height,
        scrollHeight: reading.scrollHeight,
        scrollTop: reading.scrollTop
      },
      split: {
        x: splitRect.x,
        y: splitRect.y,
        width: splitRect.width,
        height: splitRect.height,
        ariaValueNow: split.getAttribute('aria-valuenow'),
        ariaValueMin: split.getAttribute('aria-valuemin'),
        ariaValueMax: split.getAttribute('aria-valuemax')
      },
      note: {
        x: noteRect.x,
        y: noteRect.y,
        width: noteRect.width,
        height: noteRect.height,
        scrollHeight: note.scrollHeight
      },
      textarea: {
        value: textarea.value,
        scrollTop: textarea.scrollTop,
        scrollHeight: textarea.scrollHeight,
        clientHeight: textarea.clientHeight
      }
    };
  }`);

  const sendMouse = (type, x, y, extra = {}) => {
    win.webContents.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), ...extra });
  };

  const dragDivider = async (deltaY, options = {}) => {
    const before = await getLayout();
    assert(before, '详情分隔线及两个区域必须存在');
    const startX = before.split.x + before.split.width / 2;
    const startY = before.split.y + before.split.height / 2;
    const endX = options.endX ?? startX;
    const endY = options.endY ?? (startY + deltaY);
    sendMouse('mouseMove', startX, startY);
    await delay(65);
    sendMouse('mouseDown', startX, startY, { button: 'left', clickCount: 1 });
    await delay(30);
    sendMouse('mouseMove', endX, endY, { button: 'left' });
    await delay(50);
    if (options.abort) {
      // 隐藏窗口的 pointermove 会合并到下一帧，先让预览完成绘制。
      await win.webContents.capturePage();
      await delay(140);
      const preview = await getLayout();
      log('preview-'+options.abort, {before:before.reading.height,preview:preview.reading.height});
      assert(Math.abs(preview.reading.height - before.reading.height) > 12);
      if (options.abort === 'blur') await js("window.dispatchEvent(new Event('blur'))");
      else await js(`document.querySelector('.detail-split').dispatchEvent(
        new PointerEvent('${options.abort}', {bubbles:true,pointerId:1,pointerType:'mouse'}))`);
      await delay(40);
    }
    sendMouse('mouseUp', endX, endY, { button: 'left', clickCount: 1 });
    await delay(100);
    return { before, after: await getLayout() };
  };

  const clickTask = async id => {
    const clicked = await evaluate(`() => {
      const button = document.querySelector('[data-act="select"][data-id="${id}"]');
      if (!button) return false;
      button.click();
      return true;
    }`);
    assert.equal(clicked, true, `任务 ${id} 应在当前列表中`);
    await wait(`Boolean(document.querySelector('.detail-split'))`);
    await wait(`document.querySelector('[data-act="ai-deep"]')?.dataset.id === '${id}'`);
  };

  const setZoomMode = async zoomed => {
    const current = await evaluate(`() => document.querySelector('.shell')?.classList.contains('is-zoomed')`);
    if (current === zoomed) return;
    const clicked = await evaluate(`() => {
      const button = document.querySelector('[data-act="toggle-zoom"]');
      if (!button) return false;
      button.click();
      return true;
    }`);
    assert.equal(clicked, true, '单双栏切换按钮应存在');
    await wait(`document.querySelector('.shell')?.classList.contains('is-zoomed') === ${zoomed}`);
    await delay(450);
    if (!zoomed) {
      await wait(`Boolean(document.querySelector('[data-act="select"][data-id="t01"]'))`);
      await clickTask('t01');
    } else {
      await wait(`Boolean(document.querySelector('.detail-split'))`);
    }
  };

  await wait(`Boolean(document.querySelector('.detail-split') && document.querySelector('.detail-reading') && document.querySelector('.note-card'))`);
  const preferences = () => js("pocketBridge.getBootstrap().then(({settings:s})=>[s.detailRatioWide,s.detailRatioSingle])");
  const initial = await getLayout();
  assert(initial, '双栏长内容详情应渲染可调整区域');
  assert(initial.reading.height >= MIN_READING_HEIGHT - HEIGHT_TOLERANCE, '首次打开时阅读区不应小于 120px');
  assert(initial.note.height >= MIN_NOTE_HEIGHT - HEIGHT_TOLERANCE, '首次打开时记录区不应小于 160px');
  const initialRatio = initial.reading.height / (initial.reading.height + initial.note.height);
  assert(initialRatio >= 0.55 && initialRatio <= 0.65, `长内容默认阅读区应约占 60%，实际为 ${initialRatio.toFixed(3)}`);
  assert.equal(initial.split.ariaValueMin, String(MIN_READING_HEIGHT), '分隔线应向辅助技术说明阅读区最小值');
  assert(initial.split.ariaValueNow, '分隔线应提供当前尺寸值');
  await shot('divider-default-long');
  await log('divider-default-long', { initial, initialRatio });

  async function reload() {
    const didReload = new Promise(resolve => win.webContents.once('did-finish-load', resolve));
    win.webContents.reloadIgnoringCache();
    await didReload;
    win.webContents.send('pocket:host-command', { action: 'open-drawer' });
    await wait("document.querySelector('.shell.is-open .detail-split') && !document.querySelector('.drawer').getAnimations().length");
  }

  // 只有旧版偏好时应按模式接续，后续重置不能被残留旧值覆盖。
  await js("localStorage.setItem('pocket.detailRatio.wide','0.42');localStorage.setItem('pocket.detailRatio.single','0.57')");
  await reload();
  assert.deepEqual(await preferences(), [0.42, 0.57], '旧版单栏和双栏比例应迁入应用设置');
  const imported = await getLayout();
  assert(Math.abs(imported.reading.height / (imported.reading.height + imported.note.height) - 0.42) < 0.02);
  log('divider-migrated', await preferences());

  const dragDown = await dragDivider(90);
  assert(dragDown.after.reading.height > dragDown.before.reading.height + 40, '真实鼠标向下拖动应增大阅读区');
  assert(dragDown.after.note.height < dragDown.before.note.height - 40, '真实鼠标向下拖动应缩小记录区');
  await shot('divider-dragged');
  await log('divider-real-mouse-drag', dragDown);

  const dragToBottom = await dragDivider(0, { endY: initial.pane.y + initial.pane.height - 8 });
  assert(Math.abs(dragToBottom.after.note.height - MIN_NOTE_HEIGHT) < HEIGHT_TOLERANCE, '向下拖到极限应到达记录区最小高度');
  const dragToTop = await dragDivider(0, { endY: initial.pane.y + 8 });
  await log('divider-minimum-sizes', { bottom: dragToBottom.after, top: dragToTop.after });
  assert(Math.abs(dragToTop.after.reading.height - MIN_READING_HEIGHT) < HEIGHT_TOLERANCE, '向上拖到极限应到达阅读区最小高度');

  const splitForKeyboard = await getLayout();
  await evaluate(`() => document.querySelector('.detail-split')?.focus()`);
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Down' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Down' });
  await delay(80);
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Down' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Down' });
  await delay(80);
  const afterKeyboard = await getLayout();
  log('divider-keyboard', {before:splitForKeyboard.reading.height, after:afterKeyboard.reading.height});
  assert(afterKeyboard.reading.height > splitForKeyboard.reading.height + 18, '连续两次方向键都应增大阅读区');
  assert.equal(await evaluate(`() => document.activeElement?.classList.contains('detail-split')`), true, '键盘调整后焦点应保留在分隔线上');

  const beforeReset = await getLayout();
  const resetX = beforeReset.split.x + beforeReset.split.width / 2;
  const resetY = beforeReset.split.y + beforeReset.split.height / 2;
  sendMouse('mouseMove', resetX, resetY);
  sendMouse('mouseDown', resetX, resetY, { button: 'left', clickCount: 1 });
  sendMouse('mouseUp', resetX, resetY, { button: 'left', clickCount: 1 });
  sendMouse('mouseDown', resetX, resetY, { button: 'left', clickCount: 2 });
  sendMouse('mouseUp', resetX, resetY, { button: 'left', clickCount: 2 });
  await delay(120);
  const afterReset = await getLayout();
  const resetRatio = afterReset.reading.height / (afterReset.reading.height + afterReset.note.height);
  assert(resetRatio >= 0.55 && resetRatio <= 0.65, `双击应恢复长内容默认比例，实际为 ${resetRatio.toFixed(3)}`);
  await log('divider-double-click-reset', { beforeReset, afterReset, resetRatio });
  await reload();
  assert.deepEqual(await preferences(), [null, 0.57], '双击仅重置当前模式，重载不得复活旧偏好');
  const reset = await getLayout();
  assert(Math.abs(reset.reading.height - afterReset.reading.height) < HEIGHT_TOLERANCE, '重载后应保留默认布局');

  await evaluate(`() => {
    document.querySelector('.detail-reading').scrollTop = 0;
    document.querySelector('.note-textarea').scrollTop = 0;
  }`);
  await shot('divider-reset');
  const beforeWheel = await getLayout();
  sendMouse('mouseMove',beforeWheel.reading.x+80,beforeWheel.reading.y+60);
  await delay(80);
  win.webContents.sendInputEvent({
    type: 'mouseWheel',
    x: Math.round(beforeWheel.reading.x + beforeWheel.reading.width / 2),
    y: Math.round(beforeWheel.reading.y + beforeWheel.reading.height / 2),
    deltaY: -180,
    canScroll: true
  });
  await shot('reading-wheel');
  await delay(250);
  const betweenWheels = await getLayout();
  sendMouse('mouseMove',beforeWheel.note.x+80,beforeWheel.note.y+60);
  await delay(100);
  win.webContents.sendInputEvent({
    type: 'mouseWheel',
    x: Math.round(betweenWheels.note.x + betweenWheels.note.width / 2),
    y: Math.round(betweenWheels.note.y + betweenWheels.note.height / 2),
    deltaY: -180,
    canScroll: true
  });
  await shot('note-wheel');
  await delay(250);
  const scrolled = await getLayout();
  log('wheel-positions', [beforeWheel,betweenWheels,scrolled].map(o=>[o.reading.scrollTop,o.textarea.scrollTop]));
  assert(betweenWheels.reading.scrollTop > 0, '鼠标滚轮应能滚动长总结阅读区');
  assert.equal(betweenWheels.textarea.scrollTop, 0, '滚动总结时不应带动笔记输入框');
  assert(scrolled.textarea.scrollTop > 0, '鼠标滚轮应能滚动长笔记输入框');
  assert.equal(scrolled.reading.scrollTop, betweenWheels.reading.scrollTop, '滚动笔记时不应继续带动总结区');
  assert.equal(scrolled.reading.scrollTop <= scrolled.reading.scrollHeight, true);
  assert.equal(scrolled.textarea.scrollTop <= scrolled.textarea.scrollHeight, true);
  await log('divider-independent-scroll', scrolled);

  await dragDivider(70);
  const preferred = await getLayout();
  const preferredRatio = preferred.reading.height / (preferred.reading.height + preferred.note.height);
  await clickTask('t02');
  const switched = await getLayout();
  const switchedRatio = switched.reading.height / (switched.reading.height + switched.note.height);
  assert(Math.abs(switchedRatio - preferredRatio) <= 0.03, '同一双栏模式切换任务应沿用用户调整比例');
  await clickTask('t01');
  const returned = await getLayout();
  const returnedRatio = returned.reading.height / (returned.reading.height + returned.note.height);
  assert(Math.abs(returnedRatio - preferredRatio) <= 0.03, '切回原任务应沿用双栏偏好');

  await setZoomMode(false);
  const compactBeforeDrag = await getLayout();
  const compactDrag = await dragDivider(-65);
  const compactPreferredRatio = compactDrag.after.reading.height / (compactDrag.after.reading.height + compactDrag.after.note.height);
  assert(compactPreferredRatio < compactBeforeDrag.reading.height / (compactBeforeDrag.reading.height + compactBeforeDrag.note.height) - 0.04, '单栏应能独立调整比例');
  await setZoomMode(true);
  const wideAfterCompact = await getLayout();
  const wideAfterCompactRatio = wideAfterCompact.reading.height / (wideAfterCompact.reading.height + wideAfterCompact.note.height);
  assert(Math.abs(wideAfterCompactRatio - preferredRatio) <= 0.03, '单栏调整不得覆盖双栏偏好');
  await setZoomMode(false);
  const compactRestored = await getLayout();
  const compactRestoredRatio = compactRestored.reading.height / (compactRestored.reading.height + compactRestored.note.height);
  assert(Math.abs(compactRestoredRatio - compactPreferredRatio) <= 0.03, '再次进入单栏应恢复单栏偏好');
  await setZoomMode(true);
  await log('divider-separate-mode-preferences', {
    preferredRatio,
    compactPreferredRatio,
    wideAfterCompactRatio,
    compactRestoredRatio
  });

  await reload();
  const wideAfterReload = await getLayout();
  const wideAfterReloadRatio = wideAfterReload.reading.height / (wideAfterReload.reading.height + wideAfterReload.note.height);
  assert(Math.abs(wideAfterReloadRatio - preferredRatio) <= 0.03, '重新加载后应保留双栏偏好');
  await setZoomMode(false);
  const compactAfterReload = await getLayout();
  const compactAfterReloadRatio = compactAfterReload.reading.height / (compactAfterReload.reading.height + compactAfterReload.note.height);
  assert(Math.abs(compactAfterReloadRatio - compactPreferredRatio) <= 0.03, '重新加载后应保留单栏偏好');
  await setZoomMode(true);
  await log('divider-persistent-mode-preferences', { wideAfterReloadRatio, compactAfterReloadRatio });

  // 默认布局下短文自然收缩，用户自定布局保留比例。
  await evaluate(`() => document.querySelector('.detail-split').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await clickTask('t03');
  const shortContent = await getLayout();
  const shortRatio = shortContent.reading.height / (shortContent.reading.height + shortContent.note.height);
  assert(shortRatio < 0.55, `短内容阅读区应自然收缩，实际比例为 ${shortRatio.toFixed(3)}`);
  assert(shortContent.note.height >= MIN_NOTE_HEIGHT - HEIGHT_TOLERANCE, '短内容仍须保留记录区最小高度');
  await shot('divider-short-content');
  await clickTask('t01');

  const originalBounds = win.getBounds();
  try {
    win.setBounds({ ...originalBounds, height: Math.min(originalBounds.height, 560) });
    await delay(150);
    const compact = await getLayout();
    assert(compact, '窗口变矮后可调整区域仍应存在');
    assert(compact.reading.height >= MIN_READING_HEIGHT - HEIGHT_TOLERANCE, '窗口变矮后阅读区仍须满足最小高度');
    assert(compact.note.height >= MIN_NOTE_HEIGHT - HEIGHT_TOLERANCE, '窗口变矮后记录区仍须满足最小高度');
    assert.equal(await evaluate(`() => {
      const pane = document.querySelector('.detail-pane');
      const actions = document.querySelector('.detail-actions');
      return Boolean(pane && actions && actions.getBoundingClientRect().bottom <= pane.getBoundingClientRect().bottom + 2);
    }`), true, '窗口变矮后底部操作仍应可达');
    await shot('divider-compact-window');
    await log('divider-compact-window', compact);
  } finally {
    win.setBounds(originalBounds);
    await delay(150);
  }

  const compositionResult = await evaluate(`async () => {
    const textarea = document.querySelector('.note-textarea');
    window.__dividerCompositionNode = textarea;
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    textarea.value += '中文输入候选';
    textarea.setSelectionRange(4, 10);
    textarea.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      data: '中文输入候选',
      inputType: 'insertCompositionText',
      isComposing: true
    }));
    return { value: textarea.value };
  }`);
  const snapshot = await js(`window.pocketBridge.getBootstrap().then(v => v.snapshot)`);
  win.webContents.send('pocket:push-state', { snapshot });
  await delay(120);
  const inputStatus = () => evaluate(`() => {
    const textarea = document.querySelector('.note-textarea');
    return {
      value: textarea?.value,
      focused: document.activeElement === textarea,
      selection: [textarea.selectionStart, textarea.selectionEnd],
      sameNode: textarea === window.__dividerCompositionNode
    };
  }`);
  const compositionAfterPush = await inputStatus();
  assert.deepEqual(compositionAfterPush.selection,[4,10]);
  assert.equal(compositionAfterPush.value, compositionResult.value, '中文合成期间后台快照不得丢失未完成输入');
  assert.equal(compositionAfterPush.focused, true, '中文合成期间后台快照不得夺走输入焦点');
  assert.equal(compositionAfterPush.sameNode, true, '中文合成期间后台快照不得替换正在输入的文本框');
  await evaluate(`() => {
    const textarea = document.querySelector('.note-textarea');
    textarea?.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文输入候选' }));
  }`);
  await log('divider-composition-push', compositionAfterPush);

  const beforePushDrag = await getLayout();
  const pushStartX = beforePushDrag.split.x + beforePushDrag.split.width / 2;
  const pushStartY = beforePushDrag.split.y + beforePushDrag.split.height / 2;
  sendMouse('mouseMove', pushStartX, pushStartY);
  sendMouse('mouseDown', pushStartX, pushStartY, { button: 'left', clickCount: 1 });
  await delay(30);
  win.webContents.send('pocket:push-state', { snapshot });
  await delay(50);
  sendMouse('mouseMove', pushStartX, pushStartY + 65, { button: 'left' });
  sendMouse('mouseUp', pushStartX, pushStartY + 65, { button: 'left', clickCount: 1 });
  await delay(120);
  const afterPushDrag = await getLayout();
  const inputAfterDrag = await inputStatus();
  assert.deepEqual(inputAfterDrag,compositionAfterPush);
  log('drag-selection-and-focus',inputAfterDrag);
  assert(afterPushDrag.reading.height > beforePushDrag.reading.height + 25, '拖动中收到后台快照后仍应完成本次调整');
  await log('divider-background-push-during-drag', { beforePushDrag, afterPushDrag });

  const outside = await dragDivider(-80, { endX: -20, endY: -20 });
  const recoveryAfterOutside = await dragDivider(45);
  assert(recoveryAfterOutside.after.reading.height > recoveryAfterOutside.before.reading.height + 15, '鼠标拖出窗口并松开后，下一次拖动仍应正常');
  await log('divider-pointer-outside', { outside, recoveryAfterOutside });

  for (const abort of ['pointercancel','lostpointercapture','blur']) {
    const stored = await preferences();
    const {before, after} = await dragDivider(48, {abort});
    assert(Math.abs(before.reading.height-after.reading.height)<2, abort);
    assert.deepEqual(await preferences(),stored,abort);
    log('abort-'+abort,{before:before.reading.height,after:after.reading.height,stored});
  }
  const recoveryAfterCancel = await dragDivider(45);
  assert(recoveryAfterCancel.after.reading.height > recoveryAfterCancel.before.reading.height + 15, 'pointercancel 后下一次拖动仍应正常');
  await log('divider-pointer-cancel', recoveryAfterCancel);

  await shot('divider-final');
};
