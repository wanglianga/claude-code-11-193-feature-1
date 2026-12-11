#!/usr/bin/env node
/**
 * 本题验收脚本（与题目描述的验收协议一一对应）：
 *  - 768×640 Chromium + CDP 4 倍 CPU 降速；
 *  - 同一个冷开的满场样本（全新持久化浏览器资料）跑两轮：
 *      R1 邻座连续点选并跨过一个视野边界，含 40 次/约25ms 拖动的刷新间隔 p95 与落点结算；
 *      R2 楼下首排 -> 楼上末排 -> 立即返回，记录首可选等待、各跳转等待、渲染/额外准备座位数；
 *  - 两轮都检查拖动 p95<=150ms 与切楼可选中<=450ms；
 *  - 核查跨过道拒绝、轮椅-陪同成对预留/整组退回、键盘落点、同资料重开归属。
 *
 * 用法:
 *   node tests/acceptance.cjs                 # 自动启动 tests/serve-dist.cjs 托管 dist
 *   BASE_URL=http://127.0.0.1:8765 node tests/acceptance.cjs   # 对接已运行的交付（含 Docker）
 */
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const RESULT_DIR = path.join(ROOT, 'tests', 'results');
fs.mkdirSync(RESULT_DIR, { recursive: true });

const VIEWPORT = { width: 768, height: 640 };
const CPU_RATE = 4;
const DRAG_STEPS = 40;
const DRAG_INTERVAL_MS = 25;
const P95_LIMIT_MS = 150;
const FLOOR_LIMIT_MS = 450;
const SELECTABLE_TIMEOUT_MS = 2500;

const BASE_URL = process.env.BASE_URL || '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

function startStaticServer(port) {
  const proc = spawn(process.execPath, [path.join(ROOT, 'tests', 'serve-dist.cjs'), String(port)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('static server start timeout')), 8000);
    proc.stdout.on('data', (d) => {
      if (String(d).includes('[serve-dist]')) {
        clearTimeout(timer);
        resolve(proc);
      }
    });
    proc.stderr.on('data', (d) => process.stderr.write(`[serve-dist] ${d}`));
    proc.on('exit', (code) => reject(new Error(`static server exited ${code}`)));
  });
}

// 注入到每个文档：rAF 采样 #seat-layer 的有效位置刷新 + 记录挂载过的座位键。
function initScript() {
  window.__posLog = [];
  let lastTransform = null;
  const tick = () => {
    const layer = document.querySelector('#seat-layer');
    if (layer) {
      const t = getComputedStyle(layer).transform;
      if (t !== lastTransform) {
        lastTransform = t;
        window.__posLog.push({ time: performance.now(), transform: t });
      }
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  window.__posClear = () => {
    window.__posLog = [];
    lastTransform = null;
  };
  window.__mounted = new Set();
  const collect = (root) => {
    if (root.nodeType !== 1) return;
    if (root.matches?.('[data-seat]')) window.__mounted.add(root.getAttribute('data-seat'));
    root.querySelectorAll?.('[data-seat]').forEach((e) => window.__mounted.add(e.getAttribute('data-seat')));
  };
  const observer = new MutationObserver((muts) => {
    for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1) collect(n);
  });
  // init 脚本运行时 documentElement 可能尚未就绪，直接观察 document（Node）最稳妥。
  observer.observe(document, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', () => collect(document));
}

async function mapRect(page) {
  return page.$eval('#map', (el) => {
    const r = el.getBoundingClientRect();
    return {
      x: r.x, y: r.y,
      left: r.left, top: r.top,
      w: r.width, h: r.height,
      width: r.width, height: r.height,
      right: r.right, bottom: r.bottom,
    };
  });
}

async function seatState(page, key) {
  return page.evaluate((k) => {
    const el = document.querySelector(`[data-seat="${k}"]`);
    if (!el) return { exists: false };
    const mapEl = document.querySelector('#map');
    const map = mapEl.getBoundingClientRect();
    const clipLeft = map.left + mapEl.clientLeft;
    const clipTop = map.top + mapEl.clientTop;
    const clipRight = clipLeft + mapEl.clientWidth;
    const clipBottom = clipTop + mapEl.clientHeight;
    const r = el.getBoundingClientRect();
    const fullyInside =
      r.left >= clipLeft - 0.5 &&
      r.top >= clipTop - 0.5 &&
      r.right <= clipRight + 0.5 &&
      r.bottom <= clipBottom + 0.5;
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const top = document.elementFromPoint(cx, cy);
    const hitKey = top ? top.closest?.('[data-seat]')?.getAttribute('data-seat') ?? null : null;
    return {
      exists: true,
      fullyInside,
      hitKey,
      cx,
      cy,
      cls: el.className,
      pressed: el.getAttribute('aria-pressed'),
      text: el.textContent,
    };
  }, key);
}

async function waitSelectable(page, key, timeout = SELECTABLE_TIMEOUT_MS) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeout) {
    last = await seatState(page, key);
    if (last.exists && last.fullyInside && last.hitKey === key) {
      return { ok: true, waitMs: Date.now() - t0, ...last };
    }
    await sleep(8);
  }
  return { ok: false, waitMs: Date.now() - t0, ...(last || {}) };
}

async function clickSeat(page, key) {
  const s = await waitSelectable(page, key);
  if (!s.ok) throw new Error(`座位 ${key} 在超时内不可识别/命中: ${JSON.stringify(s).slice(0, 300)}`);
  await page.mouse.click(s.cx, s.cy);
  await sleep(25);
  return s;
}

async function getStats(page) {
  return page.evaluate(() => {
    const api = window.__SEAT_DESK__;
    return api ? { ...api.telemetry.stats } : null;
  });
}

async function getText(page, selector) {
  return (await page.textContent(selector)) || '';
}

async function storageKeys(page) {
  return page.evaluate(() => {
    try {
      const v = JSON.parse(localStorage.getItem('theatre-reserved') || '[]');
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  });
}

async function waitStorage(page, keys, present, timeout = 1500) {
  const t0 = Date.now();
  let last = [];
  while (Date.now() - t0 < timeout) {
    last = await storageKeys(page);
    const has = keys.every((k) => last.includes(k));
    if (present ? has : keys.every((k) => !last.includes(k))) return { ok: true, waitMs: Date.now() - t0 };
    await sleep(10);
  }
  return { ok: false, waitMs: Date.now() - t0, last };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return sorted[idx];
}

/** 40 次、约 25ms 间隔的拖动；返回有效位置刷新间隔统计与结算情况。 */
async function measuredDrag(page, opts) {
  const { x0, y0, dx, dy, steps = DRAG_STEPS, interval = DRAG_INTERVAL_MS } = opts;
  if (![x0, y0, dx, dy].every(Number.isFinite)) {
    throw new Error(`measuredDrag 收到非有限坐标: ${JSON.stringify({ x0, y0, dx, dy })}`);
  }
  const before = await getStats(page);
  await page.evaluate(() => window.__posClear());
  await page.mouse.move(x0, y0);
  await sleep(30);
  await page.mouse.down();
  const dispatchGaps = [];
  let lastDispatch = Date.now();
  for (let i = 1; i <= steps; i += 1) {
    await page.mouse.move(x0 + (dx * i) / steps, y0 + (dy * i) / steps);
    const now = Date.now();
    dispatchGaps.push(now - lastDispatch);
    lastDispatch = now;
    await sleep(interval);
  }
  await page.mouse.up();
  await sleep(140);
  const transformAfter = await page.evaluate(
    () => getComputedStyle(document.querySelector('#seat-layer')).transform,
  );
  await sleep(160);
  const transformLater = await page.evaluate(
    () => getComputedStyle(document.querySelector('#seat-layer')).transform,
  );
  const log = await page.evaluate(() => window.__posLog);
  const changes = log.filter((e) => typeof e.time === 'number').slice(1); // 去掉 clear 后的基线帧
  const gaps = [];
  for (let i = 1; i < changes.length; i += 1) gaps.push(changes[i].time - changes[i - 1].time);
  const sorted = [...gaps].sort((a, b) => a - b);
  const matrix = (t) => {
    const m = /matrix\(([^)]+)\)/.exec(t || '');
    if (!m) return null;
    const parts = m[1].split(',').map((n) => Number.parseFloat(n));
    return { tx: parts[4], ty: parts[5] };
  };
  const ma = matrix(transformAfter);
  // 期望落点在页面内用真实几何函数计算（函数不能经 evaluate 序列化回 Node）。
  const expected = await page.evaluate(
    ({ before, dx, dy }) => {
      const g = window.__SEAT_DESK__.telemetry.geometry;
      const maxX = Math.max(0, g.contentWidth(before.level) - before.viewW);
      const maxY = Math.max(0, g.contentHeight - before.viewH);
      return {
        x: Math.min(maxX, Math.max(0, before.scrollX - dx)),
        y: Math.min(maxY, Math.max(0, before.scrollY - dy)),
      };
    },
    { before, dx, dy },
  );
  const finalAtExpected = ma
    ? Math.abs(-ma.tx - expected.x) <= 1.5 && Math.abs(-ma.ty - expected.y) <= 1.5
    : false;
  return {
    steps,
    intervalMs: interval,
    dispatchGapMedian: percentile(dispatchGaps.sort((a, b) => a - b), 0.5),
    nChanges: changes.length,
    gaps,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    maxGap: sorted.length ? sorted[sorted.length - 1] : 0,
    settled: transformAfter === transformLater,
    finalAtExpected,
    expected,
    actualMatrix: ma,
    transformAfter,
  };
}

async function measureJump(page, action, targetKey, label) {
  const t0 = Date.now();
  await action();
  const sel = await waitSelectable(page, targetKey);
  const waitMs = Date.now() - t0;
  await sleep(20);
  const stats = await getStats(page);
  return {
    label,
    targetKey,
    waitMs,
    selectable: sel.ok,
    selectablePollMs: sel.waitMs,
    rendered: stats?.rendered ?? null,
    fullyVisible: stats?.fullyVisible ?? null,
    extraPrepared: stats?.extraPrepared ?? null,
    scroll: stats ? { x: Math.round(stats.scrollX), y: Math.round(stats.scrollY) } : null,
  };
}

async function resetMounted(page) {
  await page.evaluate(() => {
    window.__mounted.clear();
    document.querySelectorAll('#seat-layer [data-seat]').forEach((e) => window.__mounted.add(e.dataset.seat));
  });
}
const mountedCount = (page) => page.evaluate(() => window.__mounted.size);

async function main() {
  const report = {
    task: 'theatre-seat-desk acceptance',
    startedAt: new Date().toISOString(),
    env: {
      node: process.version,
      playwright: require('playwright/package.json').version,
      viewport: VIEWPORT,
      cpuRate: CPU_RATE,
      base: BASE_URL || '(spawned dist server)',
    },
    limits: { refreshP95Ms: P95_LIMIT_MS, floorSwitchMs: FLOOR_LIMIT_MS },
    cold: {},
    round1: {},
    round2: {},
    ruleChecks: {},
    reopen: {},
    consoleErrors: [],
    pageErrors: [],
    checks: [],
  };
  const check = (name, pass, detail = '') => {
    report.checks.push({ name, pass: Boolean(pass), detail: String(detail).slice(0, 500) });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${String(detail).slice(0, 180)}` : ''}`);
  };

  let serverProc = null;
  let base = BASE_URL;
  if (!base) {
    const port = await getFreePort();
    serverProc = await startStaticServer(port);
    base = `http://127.0.0.1:${port}`;
    report.env.base = base;
  }

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-desk-profile-'));
  let context;
  let page;
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      headless: true,
      viewport: VIEWPORT,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
    page = context.pages()[0] || (await context.newPage());
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });
    page.on('console', (m) => {
      if (m.type() === 'error') report.consoleErrors.push(m.text().slice(0, 300));
    });
    page.on('pageerror', (e) => report.pageErrors.push(String(e).slice(0, 300)));
    await context.addInitScript(initScript);

    // ---------------- 冷开（同一个满场样本） ----------------
    const tCold0 = Date.now();
    await page.goto(base + '/', { waitUntil: 'load', timeout: 30000 });
    const coldSeat = await waitSelectable(page, '0:0:0', 6000);
    const coldWallMs = Date.now() - tCold0;
    await sleep(350);
    const coldStats = await getStats(page);
    report.cold = { wallToFirstSelectableMs: coldWallMs, pollWaitMs: coldSeat.waitMs, ...coldStats };
    check('冷开后首个可选画面出现 0:0:0', coldSeat.ok, `wall=${coldWallMs}ms poll=${coldSeat.waitMs}ms`);
    check(
      '模型为全场两层 9120 座',
      await page.evaluate(() => window.__SEAT_DESK__?.telemetry.geometry.totalSeats === 9120),
    );
    check('冷开无页面脚本错误', report.pageErrors.length === 0, report.pageErrors.join(' | '));

    // 穷尽命中核查：当前视口内“完整落入图内”的每一个座位都必须能被 elementFromPoint 命中到自身。
    const hitSweep = async (label) =>
      page.evaluate((label) => {
        const mapEl = document.querySelector('#map');
        const mr = mapEl.getBoundingClientRect();
        const clip = {
          l: mr.left + mapEl.clientLeft,
          t: mr.top + mapEl.clientTop,
          r: mr.left + mapEl.clientLeft + mapEl.clientWidth,
          b: mr.top + mapEl.clientTop + mapEl.clientHeight,
        };
        const seats = [...document.querySelectorAll('#seat-layer [data-seat]')];
        let total = 0;
        let hitOk = 0;
        const bad = [];
        const kinds = { normal: 0, wheel: 0, companion: 0, sold: 0 };
        for (const el of seats) {
          const r = el.getBoundingClientRect();
          const fully =
            r.left >= clip.l - 0.5 &&
            r.top >= clip.t - 0.5 &&
            r.right <= clip.r + 0.5 &&
            r.bottom <= clip.b + 0.5;
          if (!fully) continue;
          total += 1;
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const top = document.elementFromPoint(cx, cy);
          const k = top?.closest?.('[data-seat]')?.getAttribute('data-seat') ?? null;
          if (k === el.dataset.seat) hitOk += 1;
          else if (bad.length < 12) bad.push({ key: el.dataset.seat, got: k, top: `${top?.tagName}#${top?.id || ''}` });
          if (el.classList.contains('wheel')) kinds.wheel += 1;
          if (el.classList.contains('companion')) kinds.companion += 1;
          if (el.classList.contains('sold')) kinds.sold += 1;
          if (el.classList.contains('seat') && !el.classList.contains('wheel') && !el.classList.contains('companion') && !el.classList.contains('sold')) kinds.normal += 1;
        }
        return { label, total, hitOk, bad, kinds, wheelText: document.querySelector('.seat.wheel')?.textContent ?? null, rendered: seats.length };
      }, label);
    const sweepCold = await hitSweep('cold-ground-default');
    report.cold.hitSweep = sweepCold;
    check('冷开默认视图：每个完整入窗座位都可识别并命中', sweepCold.total >= 400 && sweepCold.hitOk === sweepCold.total,
      `${sweepCold.hitOk}/${sweepCold.total}（DOM ${sweepCold.rendered}）异常=${JSON.stringify(sweepCold.bad)}`);
    check('冷开图上普通/W/陪同三类标志可分辨（W 文本）',
      sweepCold.kinds.wheel >= 1 && sweepCold.kinds.companion >= 1 && sweepCold.wheelText === 'W' && sweepCold.kinds.normal > 300,
      JSON.stringify(sweepCold.kinds));

    // ================= 第一轮：邻座连续点选（跨视野边界） =================
    const r1 = report.round1;
    r1.drag = null;
    r1.boundary = null;
    r1.reserve = null;
    r1.floorSwitches = [];

    await page.click('#ground');
    await waitSelectable(page, '0:0:0');
    await resetMounted(page);

    const mr1 = await mapRect(page);
    const drag1 = await measuredDrag(page, {
      x0: mr1.right - 70,
      y0: mr1.top + Math.round(mr1.height * 0.32),
      dx: -500,
      dy: 0,
    });
    r1.drag = drag1;
    check(
      'R1 拖动刷新间隔 p95 ≤ 150ms（40次/约25ms，4x CPU）',
      drag1.p95 <= P95_LIMIT_MS,
      `p95=${drag1.p95.toFixed(1)}ms p50=${drag1.p50.toFixed(1)} max=${drag1.maxGap.toFixed(1)} 刷新数=${drag1.nChanges} 派发中位间隔=${drag1.dispatchGapMedian.toFixed(1)}ms`,
    );
    check('R1 拖动结束后落到最终位置且静止', drag1.settled && drag1.finalAtExpected,
      `settled=${drag1.settled} expected=${JSON.stringify(drag1.expected)} actual=${JSON.stringify(drag1.actualMatrix)}`);

    // 动态选取跨当前右视野边界的连续段（第 13 排，row=12）。
    const edge = await page.evaluate(() => {
      const g = window.__SEAT_DESK__.telemetry.geometry;
      const s = window.__SEAT_DESK__.telemetry.stats;
      const row = 12;
      let edgeCol = 0;
      for (let c = 0; c < g.COLS; c += 1) {
        if (g.xOf(s.level, c) + g.PITCH <= s.scrollX + s.viewW - 0.5) edgeCol = c;
      }
      return { row, edgeCol, level: s.level, scrollX: Math.round(s.scrollX) };
    });
    const block = [];
    for (let c = edge.edgeCol - 3; c <= edge.edgeCol + 5; c += 1) block.push(`0:${edge.row}:${c}`);
    const firstHalf = block.slice(0, 4);
    const secondHalf = block.slice(4);
    const clickWaits = [];
    const renderedSamples = [];
    for (const k of firstHalf) {
      const s = await clickSeat(page, k);
      clickWaits.push({ key: k, waitMs: s.waitMs });
      const st = await getStats(page);
      renderedSamples.push(st.rendered);
    }
    // 跨过视野边界：再向左拖 170px，让后半段进入图内。
    const mr1b = await mapRect(page);
    await measuredDrag(page, { x0: mr1b.right - 120, y0: mr1b.top + 200, dx: -170, dy: 0, steps: 12, interval: 18 });
    for (const k of secondHalf) {
      const s = await clickSeat(page, k);
      clickWaits.push({ key: k, waitMs: s.waitMs });
      const st = await getStats(page);
      renderedSamples.push(st.rendered);
    }
    const pickedR1 = await getText(page, '#picked');
    const pressedAll = [];
    for (const k of block) pressedAll.push((await seatState(page, k)).pressed === 'true');
    r1.boundary = {
      row: edge.row + 1,
      colsDisplay: block.map((k) => Number(k.split(':')[2]) + 1),
      blockKeys: block,
      crossedViewportBoundary: true,
      clickWaits,
      picked: pickedR1,
      allPressed: pressedAll.every(Boolean),
      maxRendered: Math.max(...renderedSamples),
      distinctMounted: await mountedCount(page),
    };
    check('R1 邻座连续点选整段 9 座全部 aria-pressed（跨视野边界）', r1.boundary.allPressed,
      `排${r1.boundary.row} 座号${r1.boundary.colsDisplay.join(',')}；picked含全段=${block.every((k) => pickedR1.includes(k))}`);

    // 整组确认预留
    const tRes = Date.now();
    await page.click('#reserve');
    const resWait = await waitStorage(page, block, true);
    r1.reserve = { waitMs: Date.now() - tRes, storageOk: resWait.ok };
    const soldAfter = [];
    for (const k of block) soldAfter.push((await seatState(page, k)).cls.includes('sold'));
    check('R1 整组确认后 9 键写入 localStorage 且图上变棕(sold)', resWait.ok && soldAfter.every(Boolean),
      `storage=${resWait.ok} wait=${resWait.waitMs}ms sold=${soldAfter.join(',')}`);

    // 点回组内中间座（已留），用“退回高亮整组”整组退回
    await clickSeat(page, block[4]);
    await page.click('#release');
    const relWait = await waitStorage(page, block, false);
    const soldAfterRelease = [];
    for (const k of block) {
      const s = await seatState(page, k);
      soldAfterRelease.push(s.exists ? s.cls.includes('sold') : false);
    }
    check('R1 普通连座按整组退回（9 键全部移除、棕色消失）',
      relWait.ok && soldAfterRelease.every((v) => !v), `storageCleared=${relWait.ok} wait=${relWait.waitMs} 残留sold=${soldAfterRelease.some(Boolean)}`);

    // R1 也必须通过切楼预算（去楼上再回楼下）
    const swToBal = await measureJump(page, () => page.click('#balcony'), '1:0:0', 'R1 楼下->楼上');
    r1.floorSwitches.push(swToBal);
    check('R1 切楼后正确楼层座位可选 ≤450ms', swToBal.waitMs <= FLOOR_LIMIT_MS && swToBal.selectable,
      `${swToBal.waitMs}ms target=${swToBal.targetKey} rendered=${swToBal.rendered} extra=${swToBal.extraPrepared}`);
    const swToGround = await measureJump(page, () => page.click('#ground'), '0:0:0', 'R1 楼上->楼下');
    r1.floorSwitches.push(swToGround);
    check('R1 返回楼下切楼 ≤450ms', swToGround.waitMs <= FLOOR_LIMIT_MS && swToGround.selectable,
      `${swToGround.waitMs}ms rendered=${swToGround.rendered} extra=${swToGround.extraPrepared}`);
    await page.screenshot({ path: path.join(RESULT_DIR, 'shot-r1.png') });

    // ================= 第二轮：楼层 + 首末排往返远跳 =================
    const r2 = report.round2;
    r2.drag = null;
    r2.jumps = [];
    await page.click('#ground');
    await waitSelectable(page, '0:0:0');
    await resetMounted(page);

    const mr2 = await mapRect(page);
    const drag2 = await measuredDrag(page, {
      x0: mr2.left + 150,
      y0: mr2.bottom - 72,
      dx: 0,
      dy: -380,
    });
    r2.drag = drag2;
    check(
      'R2 拖动刷新间隔 p95 ≤ 150ms（纵向 40 次/约25ms）',
      drag2.p95 <= P95_LIMIT_MS,
      `p95=${drag2.p95.toFixed(1)}ms max=${drag2.maxGap.toFixed(1)} 刷新数=${drag2.nChanges}`,
    );
    check('R2 拖动结束落到最终位置且静止', drag2.settled && drag2.finalAtExpected,
      `settled=${drag2.settled} expected=${JSON.stringify(drag2.expected)} actual=${JSON.stringify(drag2.actualMatrix)}`);

    // 规定起点：楼下首排（切楼按钮同时把画面/焦点复位）
    await page.click('#ground');
    const groundFirst = await waitSelectable(page, '0:0:0');
    r2.startGroundFirst = { waitMs: groundFirst.waitMs, ok: groundFirst.ok };

    const j1 = await measureJump(page, () => page.click('#balcony'), '1:0:0', '远跳1 楼下首排 -> 楼上首排(切楼)');
    r2.jumps.push(j1);
    check('R2 切楼预算：楼上正确楼层座位可选 ≤450ms', j1.waitMs <= FLOOR_LIMIT_MS && j1.selectable,
      `${j1.waitMs}ms rendered=${j1.rendered} fully=${j1.fullyVisible} extraPrepared=${j1.extraPrepared}`);

    const j2 = await measureJump(page, () => page.click('#last'), '1:37:119', '远跳2 楼上 -> 楼上末排末座');
    r2.jumps.push(j2);
    const coordsLast = await getText(page, '#coordinates');
    check('R2 远跳落点正确（坐标读数 1 · 37 · 119 且目标可命中）',
      j2.selectable && coordsLast.replace(/\s/g, '') === '1·37·119',
      `wait=${j2.waitMs}ms coords="${coordsLast.trim()}" rendered=${j2.rendered} extra=${j2.extraPrepared}`);
    // 末排末座真实点选一次，证明“出现在图上且可选”
    await clickSeat(page, '1:37:119');
    const pickedLast = await getText(page, '#picked');
    check('R2 楼上末排末座可点选并入 picked', pickedLast.includes('1:37:119'), pickedLast.slice(0, 120));
    await page.click('#clear-selection');

    // 马上返回楼下首排（已看过区域）
    const j3 = await measureJump(page, () => page.click('#ground'), '0:0:0', '远跳3 楼上末排 -> 楼下首排(返回已看区)');
    r2.jumps.push(j3);
    const coordsBack = await getText(page, '#coordinates');
    check('R2 返回切楼 ≤450ms 且落点回到楼下首排',
      j3.waitMs <= FLOOR_LIMIT_MS && j3.selectable && coordsBack.replace(/\s/g, '') === '0·0·0',
      `${j3.waitMs}ms coords="${coordsBack.trim()}" rendered=${j3.rendered} fully=${j3.fullyVisible} extraPrepared(最终可选画面前额外准备)=${j3.extraPrepared}`);
    r2.distinctMounted = await mountedCount(page);
    r2.firstSelectableWaitCold = report.cold.wallToFirstSelectableMs;
    await page.screenshot({ path: path.join(RESULT_DIR, 'shot-r2.png') });

    // ================= 规则核查 =================
    const rc = report.ruleChecks;

    // --- 跨过道拒绝（楼下 60/61） ---
    await page.click('#centre');
    await waitSelectable(page, '0:0:59');
    const sweepAisleGround = await hitSweep('ground-aisle');
    rc.hitSweepGroundAisle = sweepAisleGround;
    check('楼下过道视野：每个完整入窗座位（含过道两侧）均可命中',
      sweepAisleGround.hitOk === sweepAisleGround.total && sweepAisleGround.total > 300,
      `${sweepAisleGround.hitOk}/${sweepAisleGround.total} 异常=${JSON.stringify(sweepAisleGround.bad)}`);
    await clickSeat(page, '0:0:59');
    await clickSeat(page, '0:0:60');
    const msgGroundAisle = await getText(page, '#result');
    const pickedAisleGround = await getText(page, '#picked');
    const p60 = await seatState(page, '0:0:60');
    const p59 = await seatState(page, '0:0:59');
    rc.crossAisleGround = { message: msgGroundAisle, picked: pickedAisleGround, seat60Pressed: p60.pressed };
    check('跨过道拒绝（楼下 第1排60号→61号）',
      /过道/.test(msgGroundAisle) && !pickedAisleGround.includes('0:0:60') && p60.pressed !== 'true' && p59.pressed === 'true',
      msgGroundAisle.slice(0, 160));
    await page.click('#clear-selection');

    // --- 跨过道拒绝（楼上 47/48，过道位置不同） ---
    await page.click('#balcony');
    await waitSelectable(page, '1:0:0');
    await page.click('#centre');
    await waitSelectable(page, '1:0:46');
    const sweepAisleBalcony = await hitSweep('balcony-aisle');
    rc.hitSweepBalconyAisle = sweepAisleBalcony;
    check('楼上过道视野（47/48，位置不同于楼下）：完整入窗座位均可命中',
      sweepAisleBalcony.hitOk === sweepAisleBalcony.total && sweepAisleBalcony.total > 300,
      `${sweepAisleBalcony.hitOk}/${sweepAisleBalcony.total} 异常=${JSON.stringify(sweepAisleBalcony.bad)}`);
    await clickSeat(page, '1:0:46');
    await clickSeat(page, '1:0:47');
    const msgBalAisle = await getText(page, '#result');
    const pickedAisleBal = await getText(page, '#picked');
    const p47b = await seatState(page, '1:0:47');
    rc.crossAisleBalcony = { message: msgBalAisle, picked: pickedAisleBal };
    check('跨过道拒绝（楼上 第1排47号→48号，过道位置与楼下不同）',
      /过道/.test(msgBalAisle) && !pickedAisleBal.includes('1:0:47'), msgBalAisle.slice(0, 160));
    await page.click('#clear-selection');
    await page.click('#ground');
    await waitSelectable(page, '0:0:0');

    // --- 轮椅对成对预留 + 成对退回（楼下第4排 5/6 号） ---
    await page.click('#wheel');
    const wheelTarget = await waitSelectable(page, '0:3:4');
    const coordsWheel = await getText(page, '#coordinates');
    await clickSeat(page, '0:3:4');
    const pickedWheel = await getText(page, '#picked');
    const wBtn = await seatState(page, '0:3:4');
    const cBtn = await seatState(page, '0:3:5');
    rc.wheelPairSelect = { coords: coordsWheel, picked: pickedWheel, wClass: wBtn.cls, cClass: cBtn.cls };
    check('轮椅位落点正确（0 · 3 · 4）且 W/陪同成对选中',
      wheelTarget.ok && coordsWheel.replace(/\s/g, '') === '0·3·4' &&
      pickedWheel.includes('0:3:4') && pickedWheel.includes('0:3:5') &&
      wBtn.pressed === 'true' && cBtn.pressed === 'true' && /wheel/.test(wBtn.cls),
      `coords="${coordsWheel.trim()}" picked="${pickedWheel}" Wclass="${wBtn.cls}"`);
    await page.click('#reserve');
    const wheelStored = await waitStorage(page, ['0:3:4', '0:3:5'], true);
    const wSold = (await seatState(page, '0:3:4')).cls.includes('sold');
    const cSold = (await seatState(page, '0:3:5')).cls.includes('sold');
    check('轮椅对成对预留（两键入库、W 与陪同均棕色）', wheelStored.ok && wSold && cSold,
      `storage=${wheelStored.ok} Wsold=${wSold} companionSold=${cSold}`);
    await clickSeat(page, '0:3:4'); // 高亮回到 W（已留）
    await page.click('#release');
    const wheelReleased = await waitStorage(page, ['0:3:4', '0:3:5'], false);
    const wSold2 = (await seatState(page, '0:3:4')).cls.includes('sold');
    const cSold2 = (await seatState(page, '0:3:5')).cls.includes('sold');
    check('轮椅对成对退回（一次退回两键、棕色同时消失）', wheelReleased.ok && !wSold2 && !cSold2,
      `cleared=${wheelReleased.ok} Wsold=${wSold2} companionSold=${cSold2}`);

    // --- 为“重开归属”保留同号跨楼层两组预留（楼下/楼上 第20排 11-13 号，键前缀不同） ---
    const keepGround = ['0:19:10', '0:19:11', '0:19:12'];
    await page.fill('#row-jump', '20');
    await page.click('#row-jump-btn');
    for (const k of keepGround) await clickSeat(page, k);
    await page.click('#reserve');
    await waitStorage(page, keepGround, true);

    await page.click('#balcony');
    await waitSelectable(page, '1:0:0');
    await page.fill('#row-jump', '20');
    await page.click('#row-jump-btn');
    await waitSelectable(page, '1:19:10');
    const keepBal = ['1:19:10', '1:19:11', '1:19:12'];
    for (const k of keepBal) await clickSeat(page, k);
    await page.click('#reserve');
    await waitStorage(page, keepBal, true);
    await page.screenshot({ path: path.join(RESULT_DIR, 'shot-balcony-reserved.png') });

    // --- 键盘逐座移动 / 指定排跳转 / 落点识别 ---
    await page.click('#ground');
    await waitSelectable(page, '0:0:0');
    await page.click('#wheel');
    await waitSelectable(page, '0:3:4');
    await page.focus('#map');
    await page.keyboard.press('ArrowRight');
    await sleep(30);
    await page.keyboard.press('ArrowRight');
    await sleep(30);
    const coordsKb1 = (await getText(page, '#coordinates')).trim();
    const activeKb = await page.evaluate(() => document.activeElement?.getAttribute('data-seat') ?? null);
    const focusedKb = await page.evaluate(() => document.querySelector('.seat.focused')?.getAttribute('data-seat') ?? null);
    await page.keyboard.press('ArrowDown');
    await sleep(30);
    const coordsKb2 = (await getText(page, '#coordinates')).trim();
    const focusedKb2 = await page.evaluate(() => document.querySelector('.seat.focused')?.getAttribute('data-seat') ?? null);
    check('键盘逐座移动落点（→→ 到 0:3:6，↓ 到 0:4:6；坐标/焦点环/activeElement 一致）',
      coordsKb1 === '0 · 3 · 6' && activeKb === '0:3:6' && focusedKb === '0:3:6' &&
      coordsKb2 === '0 · 4 · 6' && focusedKb2 === '0:4:6',
      `after→→ coords="${coordsKb1}" active=${activeKb} focused=${focusedKb}; after↓ coords="${coordsKb2}" focused=${focusedKb2}`);
    await page.keyboard.press('Enter');
    await sleep(40);
    const pickedKb = await getText(page, '#picked');
    const kbEnterPressed = (await seatState(page, '0:4:6')).pressed === 'true';
    check('键盘 Enter 选择焦点座（0:4:6 入组且 aria-pressed）', pickedKb.includes('0:4:6') && kbEnterPressed, pickedKb.slice(0, 120));
    await page.click('#clear-selection');

    await page.fill('#row-jump', '38');
    await page.click('#row-jump-btn');
    const coordsRow38 = (await getText(page, '#coordinates')).trim();
    const row38Sel = await waitSelectable(page, '0:37:6');
    await page.fill('#row-jump', '1');
    await page.locator('#row-jump').press('Enter');
    await sleep(40);
    const coordsRow1 = (await getText(page, '#coordinates')).trim();
    await page.focus('#map');
    await page.keyboard.press('End');
    await sleep(40);
    const coordsEnd = (await getText(page, '#coordinates')).trim();
    const focusedEnd = await page.evaluate(() => document.querySelector('.seat.focused')?.getAttribute('data-seat') ?? null);
    rc.keyboard = { coordsKb1, activeKb, focusedKb, coordsKb2, focusedKb2, pickedKb, coordsRow38, row38Selectable: row38Sel.ok, coordsRow1, coordsEnd, focusedEnd };
    check('跳到指定排（38排→坐标 0·37·6 且目标可选；输入1回车→首排）',
      coordsRow38 === '0 · 37 · 6' && row38Sel.ok && coordsRow1 === '0 · 0 · 6',
      `row38 coords="${coordsRow38}" selectable=${row38Sel.ok}; row1 coords="${coordsRow1}"`);
    check('End 键跳到本行末座（0:0:119）', coordsEnd === '0 · 0 · 119' && focusedEnd === '0:0:119',
      `coords="${coordsEnd}" focused=${focusedEnd}`);

    // ---------------- 同资料重开核对归属 ----------------
    const storageBeforeReopen = await storageKeys(page);
    await context.close();

    const ctx2 = await chromium.launchPersistentContext(profileDir, {
      headless: true,
      viewport: VIEWPORT,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
    const page2 = ctx2.pages()[0] || (await ctx2.newPage());
    const cdp2 = await ctx2.newCDPSession(page2);
    await cdp2.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });
    const tReopen0 = Date.now();
    await page2.goto(base + '/', { waitUntil: 'load', timeout: 30000 });
    await waitSelectable(page2, '0:0:0', 6000);
    const reopenWallMs = Date.now() - tReopen0;
    await sleep(300);
    const storageAfterReopen = await page2.evaluate(() => JSON.parse(localStorage.getItem('theatre-reserved') || '[]'));
    const groundExistsSold = await page2.evaluate((k) => {
      const el = document.querySelector(`[data-seat="${k}"]`);
      return el ? { exists: true, sold: el.className.includes('sold') } : { exists: false };
    }, '0:19:10');
    report.reopen = {
      profileDir,
      reopenWallMs,
      storageBeforeReopen,
      storageAfterReopen,
      groundDefaultViewMarker: groundExistsSold,
    };
    check('重开后 localStorage 保留跨楼层同号两组（6 键）',
      keepGround.every((k) => storageAfterReopen.includes(k)) && keepBal.every((k) => storageAfterReopen.includes(k)),
      `reopen=${reopenWallMs}ms keys=${storageAfterReopen.join(',')}`);
    check('重开默认楼下视图即见楼下预留棕标（0:19:10，虚拟窗口已挂载）',
      groundExistsSold.exists && groundExistsSold.sold, JSON.stringify(groundExistsSold));

    // 重开后导航到楼下第20排核对
    await page2.fill('#row-jump', '20');
    await page2.click('#row-jump-btn');
    const gRe = [];
    for (const k of keepGround) {
      const s = await waitSelectable(page2, k);
      gRe.push(s.ok && (await seatState(page2, k)).cls.includes('sold'));
    }
    check('重开后楼下第20排整组棕标正确', gRe.every(Boolean), gRe.join(','));
    await page2.screenshot({ path: path.join(RESULT_DIR, 'shot-reopen-ground.png') });

    // 切楼上同号排核对归属：楼上键必须是 sold，且 DOM 中不存在楼下键
    await page2.click('#balcony');
    await waitSelectable(page2, '1:0:0');
    await page2.fill('#row-jump', '20');
    await page2.click('#row-jump-btn');
    const bRe = [];
    for (const k of keepBal) {
      const s = await waitSelectable(page2, k);
      bRe.push(s.ok && (await seatState(page2, k)).cls.includes('sold'));
    }
    const groundKeyAbsentOnBalcony = await page2.evaluate(() => !document.querySelector('[data-seat="0:19:10"]'));
    const balKeyIsBalcony = await page2.evaluate(() => {
      const el = document.querySelector('[data-seat="1:19:10"]');
      return el?.getAttribute('data-level') === '1' && el.className.includes('sold');
    });
    check('重开后楼上同号排棕标归属楼上（data-level=1），楼下同号座不在该层图上',
      bRe.every(Boolean) && groundKeyAbsentOnBalcony && balKeyIsBalcony,
      `balconySold=${bRe.join(',')} groundKeyAbsent=${groundKeyAbsentOnBalcony} balAttributed=${balKeyIsBalcony}`);
    await page2.screenshot({ path: path.join(RESULT_DIR, 'shot-reopen-balcony.png') });

    report.ruleChecks.consoleErrors = report.consoleErrors;
    report.ruleChecks.pageErrors = report.pageErrors;
    check('全程无 console error / pageerror', report.consoleErrors.length === 0 && report.pageErrors.length === 0,
      [...report.consoleErrors, ...report.pageErrors].slice(0, 3).join(' | '));

    await ctx2.close();
    await context.close().catch(() => {});
  } catch (err) {
    report.fatal = String(err && err.stack ? err.stack : err);
    console.error('HARNESS FATAL:', report.fatal);
  } finally {
    if (serverProc) serverProc.kill();
  }

  const passed = report.checks.filter((c) => c.pass).length;
  const failed = report.checks.length - passed;
  report.summary = { total: report.checks.length, passed, failed, allPass: failed === 0 && !report.fatal };

  fs.writeFileSync(path.join(RESULT_DIR, 'acceptance-report.json'), JSON.stringify(report, null, 2));
  writeMarkdownReport(report);
  console.log(`\n==== 验收结果: ${passed}/${report.checks.length} 通过${report.fatal ? '（含致命错误）' : ''} ====`);
  console.log(`报告: ${path.join(RESULT_DIR, 'acceptance-report.json')}`);
  process.exit(report.summary.allPass ? 0 : 1);
}

function fmtMs(v) {
  return v == null ? '—' : `${Number(v).toFixed(1)}ms`;
}

function writeMarkdownReport(r) {
  const lines = [];
  lines.push('# 座席核对台 Playwright 验收记录');
  lines.push('');
  lines.push(`- 时间：${r.startedAt}`);
  lines.push(`- 环境：${r.env.node} / Playwright ${r.env.playwright}，视口 ${r.env.viewport.width}×${r.env.viewport.height}，CPU 降速 ${r.env.cpuRate}×`);
  lines.push(`- 交付地址：${r.env.base}`);
  lines.push(`- 预算：拖动有效刷新 p95 ≤ ${r.limits.refreshP95Ms}ms；切楼目标可选 ≤ ${r.limits.floorSwitchMs}ms`);
  lines.push(`- 结论：**${r.summary.allPass ? '全部通过' : '存在失败'}**（${r.summary.passed}/${r.summary.total}）`);
  lines.push('');
  const c = r.cold;
  lines.push('## 冷开首个可选画面');
  lines.push('');
  lines.push('| 指标 | 值 |');
  lines.push('| --- | --- |');
  lines.push(`| goto→首个可选（墙钟） | ${fmtMs(c.wallToFirstSelectableMs)} |`);
  lines.push(`| 轮询命中等待 | ${fmtMs(c.pollWaitMs)} |`);
  lines.push(`| 当时 DOM 座位数 / 完整入窗 / 额外准备 | ${c.rendered} / ${c.fullyVisible} / ${c.extraPrepared} |`);
  lines.push('');
  for (const [key, title] of [['round1', '第一轮：邻座连续点选（跨视野边界）'], ['round2', '第二轮：楼层与首末排往返远跳']]) {
    const rd = r[key];
    lines.push(`## ${title}`);
    lines.push('');
    if (rd.drag) {
      const d = rd.drag;
      lines.push('### 40 次拖动性能');
      lines.push('');
      lines.push('| 指标 | 值 |');
      lines.push('| --- | --- |');
      lines.push(`| 派发间隔中位数（目标 ~25ms） | ${fmtMs(d.dispatchGapMedian)} |`);
      lines.push(`| 有效位置刷新次数 | ${d.nChanges} |`);
      lines.push(`| 刷新间隔 p50 / p95 / max | ${fmtMs(d.p50)} / **${fmtMs(d.p95)}** / ${fmtMs(d.maxGap)} |`);
      lines.push(`| 结束后静止 | ${d.settled} |`);
      lines.push(`| 落到最终位置（期望 ${JSON.stringify(d.expected)}，实际矩阵 ${JSON.stringify(d.actualMatrix)}） | ${d.finalAtExpected} |`);
      lines.push('');
    }
    if (rd.boundary) {
      const b = rd.boundary;
      lines.push('### 邻座连续点选（跨视野边界）');
      lines.push('');
      lines.push(`- 第 ${b.row} 排，连续座号 ${b.colsDisplay.join('、')}（共 ${b.blockKeys.length} 座）`);
      lines.push(`- 整段 aria-pressed：${b.allPressed}`);
      lines.push(`- 本轮参与座图显示：峰值 DOM 座位 ${b.maxRendered}；累计挂载过的座位键 ${b.distinctMounted}`);
      lines.push(`- 各次点选命中等待：${b.clickWaits.map((w) => `${w.key}=${w.waitMs}ms`).join('，')}`);
      lines.push('');
    }
    if (rd.reserve) lines.push(`- 整组预留写入等待：${rd.reserve.waitMs}ms（storage ok=${rd.reserve.storageOk}）`);
    if (rd.floorSwitches) {
      lines.push('');
      lines.push('### 切楼预算');
      lines.push('');
      lines.push('| 跳转 | 等待 | 可选 | DOM座位 | 完整入窗 | 额外准备 |');
      lines.push('| --- | --- | --- | --- | --- | --- |');
      for (const j of rd.floorSwitches) lines.push(`| ${j.label} | ${fmtMs(j.waitMs)} | ${j.selectable} | ${j.rendered} | ${j.fullyVisible} | ${j.extraPrepared} |`);
      lines.push('');
    }
    if (rd.jumps) {
      lines.push('### 远跳等待与座图座位数');
      lines.push('');
      lines.push('| 跳转 | 目标 | 等待 | 可选 | DOM座位 | 完整入窗 | 最终可选画面前额外准备 |');
      lines.push('| --- | --- | --- | --- | --- | --- | --- |');
      for (const j of rd.jumps) {
        lines.push(`| ${j.label} | ${j.targetKey} | ${fmtMs(j.waitMs)} | ${j.selectable} | ${j.rendered} | ${j.fullyVisible} | ${j.extraPrepared} |`);
      }
      lines.push('');
      lines.push(`- 本轮累计参与显示的座位键数：${rd.distinctMounted}`);
    }
  }
  if (r.reopen && r.reopen.reopenWallMs != null) {
    lines.push('## 同资料重开归属');
    lines.push('');
    lines.push(`- 重开墙钟：${fmtMs(r.reopen.reopenWallMs)}`);
    lines.push(`- 重开后存储键：${(r.reopen.storageAfterReopen || []).join('、')}`);
    lines.push(`- 默认楼下视图 0:19:10 标记：${JSON.stringify(r.reopen.groundDefaultViewMarker)}`);
    lines.push('');
  }
  lines.push('## 检查项');
  lines.push('');
  lines.push('| 结果 | 检查 | 细节 |');
  lines.push('| --- | --- | --- |');
  for (const c of r.checks) lines.push(`| ${c.pass ? '✅' : '❌'} | ${c.name} | ${(c.detail || '').replace(/\|/g, '\\|')} |`);
  lines.push('');
  fs.writeFileSync(path.join(RESULT_DIR, 'acceptance-report.md'), lines.join('\n'));
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
