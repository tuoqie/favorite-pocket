'use strict';

const MAX_KNOWN_IDS = 3000;

// 只有收藏列表的微秒分页时间能用作查询下界。作品发布时间、作品 ID 和本机时钟都不代表收藏时间。
function favoriteTime(cursor) {
  return typeof cursor === 'string' && /^[1-9]\d{15}$/.test(cursor) ? cursor : '';
}

async function readWindow(state, fetchPage, pageLimit, boundarySize, reason) {
  const pending = state.pendingPage || state.resumeScan;
  if (pending && pending.openId !== state.openId) throw new Error('无法确认上轮同步的账号，已暂停补页');
  if (pending?.failures >= 2 && ['scheduled', 'startup'].includes(reason)) {
    throw new Error('收藏翻页连续异常，已暂停自动补页。请在连接恢复后手动同步');
  }

  // 兼容上一版在 knownIds 头部登记的未完成批次。活跃扫描的边界不随 3000 条账本滚动。
  const previous = state.knownIds;
  const prefix = pending?.addedCount || 0;
  if (!pending?.boundary && (prefix > previous.length ||
      (previous.length === MAX_KNOWN_IDS && previous.length - prefix < boundarySize))) {
    throw new Error('上次补页的原收藏边界已丢失，已暂停写入，请先核对同步记录');
  }
  const boundary = pending?.boundary || previous.slice(prefix, prefix + boundarySize);
  const processed = pending?.processed || previous.slice(0, prefix);
  const known = new Set([...previous, ...processed, ...boundary]);
  const provenIds = pending?.provenIds && new Set(pending.provenIds);
  const anchors = new Set(boundary);
  const hits = new Set(pending?.knownTail || []);
  const candidates = pending?.candidates || [];
  const seen = new Set([...processed, ...candidates, ...hits]);
  const order = new Set();
  let confirmed = pending?.confirmed || 0;
  const items = [];
  const visited = new Set(pending?.visited || []);
  const pageEnds = new Set(pending?.pageEnds || []);
  let repeats = pending?.repeats || 0;
  const head = new Set(pending?.head || []);
  let cursor = pending?.cursor || '';
  let firstTime = pending?.firstTime || '';
  const minTime = favoriteTime(state.historyFloor);
  const needsProof = !minTime && !state.historyComplete && !provenIds && boundary.length >= boundarySize;
  const failures = reason === 'manual' ? 0 : (pending?.failures || 0);
  const restart = () => {
    if (!pending) throw new Error('增量收藏翻页信息异常，已暂停本轮同步');
    const resumeScan = {
      openId: state.openId, boundary, processed, firstTime: pending.firstTime,
      provenIds: pending.provenIds, uncertain: pending.uncertain, failures: failures + 1
    };
    return { items: [], restarted: true, resumeScan };
  };

  for (let page = 0; page < pageLimit; page++) {
    visited.add(cursor);
    const data = await fetchPage(cursor, minTime);
    if (data.invalidCursor) return restart();
    // 允许页边重叠。如果换了游标却反复收到同一批作品，不能永远假装有进度。
    const lastId = data.items.at(-1)?.videoId;
    if (data.hasMore) {
      repeats = !lastId || pageEnds.has(lastId) ? repeats + 1 : 0;
      if (repeats >= pageLimit) return restart();
      if (lastId) pageEnds.add(lastId);
    }
    // 只回放已确认的编号时，顶部可能已有更多新收藏，不能提前推进下界。
    if (!cursor && data.hasMore && !provenIds) firstTime = favoriteTime(data.nextCursor);

    let reachedHistory = false;
    for (const item of data.items) {
      const id = item.videoId;
      if (head.size < boundarySize) head.add(id);
      order.add(id);
      if (seen.has(id)) continue;
      seen.add(id);
      if (anchors.has(id)) {
        hits.add(id);
        confirmed = candidates.length + items.length;
        if (hits.size === boundarySize && !minTime) {
          reachedHistory = true;
          break;
        }
      } else if (!known.has(id)) {
        if (!provenIds || provenIds.has(id)) items.push(item);
      }
    }
    if (reachedHistory || !data.hasMore) { cursor = ''; break; }
    if (!/^\d+$/.test(data.nextCursor) || visited.has(data.nextCursor) ||
        (minTime && BigInt(data.nextCursor) <= BigInt(minTime))) {
      return restart();
    }
    cursor = data.nextCursor;
  }

  const common = { openId: state.openId, boundary, firstTime, failures };
  let uncertain = Boolean(pending?.uncertain);
  const continuation = { ...common, cursor, visited: [...visited], head: [...head], pageEnds: [...pageEnds],
    repeats, rechecking: pending?.rechecking };
  // 老账本没有可靠时间下界。重新收藏的旧作品可能排在新增之前，故只能确认到最后一个仍在的旧编号。
  if (needsProof) {
    const collected = [...candidates, ...items.map(it => it.videoId)];
    if (cursor && (!hits.size || confirmed < collected.length)) {
      return { items: [], pendingPage: { ...continuation, processed, knownTail: [...hits], confirmed, candidates: collected } };
    }
    if (!hits.size) {
      return { items: [], missingBoundary: true, resumeScan: { ...common, processed } };
    }
    // 未确认的尾部可能是露出的历史，也可能是旧作品重新置顶后面的新增。保留原时间范围。
    uncertain = confirmed < collected.length;
    if (candidates.length && confirmed) {
      return { items: [], resumeScan: { ...common, processed, uncertain, provenIds: collected.slice(0, confirmed) } };
    }
    items.length = confirmed;
  }

  const ids = [...processed, ...items.map(it => it.videoId)];
  const registered = new Set([...ids, ...previous]);
  const replayDone = provenIds && [...provenIds].every(id => registered.has(id));
  if (replayDone) cursor = '';
  const recent = [...head].filter(id => registered.has(id));
  const knownIds = [...new Set([...recent, ...registered])];
  const progress = { ...common, uncertain, provenIds: pending?.provenIds, processed: ids };
  if (cursor) {
    const pendingPage = { ...continuation, ...progress, knownTail: [...hits] };
    return { items, knownIds, order, pendingPage };
  }
  // 分轮期间页面可能移动，即使旧游标返回成功也可能跳过作品。回到顶部用原边界核对一次。
  if (ids.length && pending?.cursor && !pending.rechecking && !replayDone) {
    return { items, knownIds, order, resumeScan: { ...progress, rechecking: true } };
  }
  return { items, knownIds, order, firstTime: uncertain ? '' : firstTime, uncertain };
}

// 重扫时既有顶部新作品，也可能有两条已导入作品之间的漏项。仅给新任务排时间，不改已有记录。
function positionItems(state, tasks, order, items, spacing) {
  const active = state.pendingPage || state.resumeScan;
  const processed = new Set(active?.processed || []);
  const times = new Map(tasks.filter(t => processed.has(t.videoId)).map(t => [t.videoId, t.createdAt]));
  const fresh = new Map(items.map(item => [item.videoId, item]));
  let next = state.pendingPage?.nextCreatedAt;
  let gap = [];
  function place(until) {
    if (!gap.length) return;
    if (next == null) next = Math.max(Date.now(), (until || 0) + spacing * gap.length);
    const upper = next + spacing;
    // 缺口可能横跨两轮。即使较旧的一侧还没翻到，也不能越过已入库的相邻作品。
    if (!until) {
      for (const time of times.values()) if (time < upper && (!until || time > until)) until = time;
    }
    const step = until && until < upper ? Math.min(spacing, (upper - until) / (gap.length + 1)) : spacing;
    for (const [i, item] of gap.entries()) item.createdAt = upper - step * (i + 1);
    next = gap.at(-1).createdAt - spacing;
    gap = [];
  }
  for (const id of order || []) {
    if (fresh.has(id)) gap.push(fresh.get(id));
    if (times.has(id)) {
      place(times.get(id));
      next = times.get(id) - spacing;
    }
  }
  place();
  return next;
}

module.exports = { readWindow, favoriteTime, positionItems, MAX_KNOWN_IDS };
