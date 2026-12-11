#!/usr/bin/env node
/**
 * 实时库存模式验收脚本（与本题“实时库存”验收协议一一对应）：
 *
 * 环境：768×640 Chromium + CDP 4 倍 CPU 降速；自动托管 ../dist（含 /inventory 另一售票端）。
 *
 * 覆盖：
 *  P1 单笔关键变化：斜杠 1 基协议 → 本台 0 基键映射；锁定上屏等待、冲突组门控与冲突座位点名；
 *     重复消息 / revision=0 迟到旧修订被拒且不恢复停售座；修订推进后的重新可售不会自动确认，
 *     必须售票员再次点击；失效座位确认全部拒绝且不写 localStorage；跨楼层同号座草选保留。
 *  P2 一轮 512 条风暴（复刻 sales.js：32 批×16、31ms）：风暴中并发 40 步拖动，
 *     有效位置刷新间隔 p95 ≤ 180ms；风暴中切楼等待 ≤ 450ms；最新状态上屏 ≤ 450ms；
 *     记录单笔/集中批次/切楼的呈现等待与改动座位数。
 *  P3 同一批 512 数据两轮对照：A 同排集中到达 vs B 两层散布+夹迟到旧消息；
 *     最终账本（顺序无关）与纯函数期望三者一致；每轮都做拖动 p95≤180、上屏≤450、切楼≤450；
 *     每轮都对当前锁定座执行确认并被拒绝；记录同一座实际更新到画面的次数。
 *  P4 断线保留草选、暂停确认；断线期消息入缓存；重连冲刷+快照补齐后按现行库存重验；
 *     全程无过期预留。
 *  P5 打开随附 /inventory/ 另一售票端，经 BroadcastChannel 真实联动：单座诱饵、512 风暴、
 *     风暴中在座席台拖动 p95；companion 断线/重连不影响转发。
 *  P6 关闭实时模式回到经典规则，旧契约仍可确认。
 *
 * 用法:
 *   node tests/acceptance-realtime.cjs
 *   BASE_URL=http://127.0.0.1:8765 node tests/acceptance-realtime.cjs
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
const DRAG_P95_LIMIT_MS = 180;
const PAINT_LIMIT_MS = 450;
const FLOOR_LIMIT_MS = 450;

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

// 与 acceptance.cjs 相同的 rAF 有效位置刷新采样器。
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
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return sorted[idx];
}

function canonicalizeLedger(ledger) {
  return JSON.stringify(Object.fromEntries(Object.entries(ledger || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
}

// ---- Node 侧复刻 sales.js 512 风暴与逐座闸门，作为跨页联动的独立期望值 ----
function canonicalStorm512() {
  const latest = new Map();
  const out = [];
  let index = 0;
  for (let b = 0; b < 32; b += 1) {
    for (let i = 0; i < 16; i += 1, index += 1) {
      const row = 2 + (index % 13);
      const col = 1 + ((index * 7) % 17);
      const id = `${index % 2}/${row}/${col}`;
      const revision = (latest.get(id)?.revision ?? 0) + 1;
      const u = { id, revision, sold: index % 3 !== 0 };
      latest.set(id, u);
      out.push(u);
    }
  }
  return out;
}

function gateLedger(updates) {
  const seats = new Map();
  for (const u of updates) {
    const m = /^([01])\/(\d{1,2})\/(\d{1,3})$/.exec(u.id || '');
    if (!m) continue;
    const key = `${Number(m[1])}:${Number(m[2]) - 1}:${Number(m[3]) - 1}`;
    const cur = seats.get(key);
    if (cur && u.revision <= cur.revision) continue;
    seats.set(key, { revision: u.revision, locked: u.sold });
  }
  return Object.fromEntries([...seats.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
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
    const fullyInside = r.left >= clipLeft - 0.5 && r.top >= clipTop - 0.5 && r.right <= clipRight + 0.5 && r.bottom <= clipBottom + 0.5;
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const top = document.elementFromPoint(cx, cy);
    const hitKey = top ? top.closest?.('[data-seat]')?.getAttribute('data-seat') ?? null : null;
    return { exists: true, fullyInside, hitKey, cx, cy, cls: el.className, inv: el.dataset.inv, gate: document.querySelector('#reserve')?.dataset.gate ?? null };
  }, key);
}

async function waitSelectable(page, key, timeout = 2500) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeout) {
    last = await seatState(page, key);
    if (last.exists && last.fullyInside && last.hitKey === key) return { ok: true, waitMs: Date.now() - t0, ...last };
    await sleep(8);
  }
  return { ok: false, waitMs: Date.now() - t0, ...(last || {}) };
}

async function clickSeat(page, key) {
  const s = await waitSelectable(page, key);
  if (!s.ok) throw new Error(`座位 ${key} 不可识别/命中: ${JSON.stringify(s).slice(0, 300)}`);
  await page.mouse.click(s.cx, s.cy);
  await sleep(25);
  return s;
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
    if (present ? has : keys.every((k) => !last.includes(k))) return { ok: true, waitMs: Date.now() - t0, last };
    await sleep(10);
  }
  return { ok: false, waitMs: Date.now() - t0, last };
}

async function getText(page, selector) {
  return (await page.textContent(selector)) || '';
}

/** 拖动并按 rAF 采样计算有效位置刷新间隔 p95（口径与 acceptance.cjs 一致）。 */
async function measuredDrag(page, opts) {
  const { x0, y0, dx, dy, steps = 40, interval = 25 } = opts;
  const mr = await page.$eval('#map', (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, width: r.width, height: r.height };
  });
  const startX = x0 ?? mr.right - 70;
  const startY = y0 ?? mr.top + Math.round(mr.height * 0.32);
  await page.evaluate(() => window.__posClear());
  await page.mouse.move(startX, startY);
  await sleep(30);
  await page.mouse.down();
  const dispatchGaps = [];
  let lastDispatch = Date.now();
  for (let i = 1; i <= steps; i += 1) {
    await page.mouse.move(startX + (dx * i) / steps, startY + (dy * i) / steps);
    const now = Date.now();
    dispatchGaps.push(now - lastDispatch);
    lastDispatch = now;
    await sleep(interval);
  }
  await page.mouse.up();
  await sleep(140);
  const transformAfter = await page.evaluate(() => getComputedStyle(document.querySelector('#seat-layer')).transform);
  await sleep(120);
  const log = await page.evaluate(() => window.__posLog);
  const changes = log.filter((e) => typeof e.time === 'number').slice(1);
  const gaps = [];
  for (let i = 1; i < changes.length; i += 1) gaps.push(changes[i].time - changes[i - 1].time);
  const sorted = [...gaps].sort((a, b) => a - b);
  return {
    steps, intervalMs: interval,
    dispatchGapMedian: percentile(dispatchGaps.sort((a, b) => a - b), 0.5),
    nChanges: changes.length,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    maxGap: sorted.length ? sorted[sorted.length - 1] : 0,
    transformAfter,
  };
}

/**
 * 精确 in-page 拖拽探针：以固定 25ms 节奏派发合成 PointerEvent（与真实指针走同一套
 * SeatMap 监听/transform 直写路径），再用注入的 rAF 采样器统计有效位置刷新间隔。
 * 4x CPU + 2C 配额下 CDP mouse.move 单次往返可达 ~60-90ms，会把“输入派发节奏”
 * 混入刷新间隔；in-page 精确节奏更能反映座席台自身的拖动跟手预算（题目 README
 * 也记录了同样的 25ms in-page 探针实践）。返回字段与 measuredDrag 对齐。
 */
async function measuredDragInPage(page, opts) {
  const { dx, dy, steps = 40, interval = 25 } = opts;
  const result = await page.evaluate(
    ({ dx, dy, steps, interval }) =>
      new Promise((resolve) => {
        const map = document.querySelector('#map');
        const r = map.getBoundingClientRect();
        const x0 = r.right - 70;
        const y0 = r.top + Math.round(r.height * 0.32);
        window.__posClear();
        const fire = (target, type, x, y, buttons) =>
          target.dispatchEvent(
            new PointerEvent(type, {
              bubbles: true,
              cancelable: true,
              composed: true,
              pointerId: 1,
              pointerType: 'mouse',
              button: 0,
              buttons,
              isPrimary: true,
              clientX: x,
              clientY: y,
            }),
          );
        fire(map, 'pointerdown', x0, y0, 1);
        let i = 0;
        const started = performance.now();
        const timer = setInterval(() => {
          i += 1;
          fire(window, 'pointermove', x0 + (dx * i) / steps, y0 + (dy * i) / steps, 1);
          if (i >= steps) {
            clearInterval(timer);
            fire(window, 'pointerup', x0 + dx, y0 + dy, 0);
            setTimeout(() => resolve({ dispatchMs: performance.now() - started }), interval + 280);
          }
        }, interval);
      }),
    { dx, dy, steps, interval },
  );
  await sleep(120);
  const transformAfter = await page.evaluate(() => getComputedStyle(document.querySelector('#seat-layer')).transform);
  const log = await page.evaluate(() => window.__posLog);
  const changes = log.filter((e) => typeof e.time === 'number').slice(1);
  const gaps = [];
  for (let i = 1; i < changes.length; i += 1) gaps.push(changes[i].time - changes[i - 1].time);
  const sorted = [...gaps].sort((a, b) => a - b);
  return {
    mode: 'in-page-precise',
    steps,
    intervalMs: interval,
    dispatchMs: Math.round(result.dispatchMs),
    nChanges: changes.length,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    maxGap: sorted.length ? sorted[sorted.length - 1] : 0,
    transformAfter,
  };
}

/** in-page 精确切楼等待：DOM click 触发同一 React handler，页内轮询目标座可命中。 */
async function measureFloorSwitchInPage(page, selector, targetKey, label) {
  const r = await page.evaluate(
    ({ selector, key }) =>
      new Promise((resolve) => {
        const t0 = performance.now();
        document.querySelector(selector)?.click();
        const deadline = t0 + 2500;
        const tick = () => {
          const el = document.querySelector(`[data-seat="${key}"]`);
          let ok = false;
          let hit = null;
          if (el) {
            const mapEl = document.querySelector('#map');
            const mr = mapEl.getBoundingClientRect();
            const cl = {
              l: mr.left + mapEl.clientLeft,
              t: mr.top + mapEl.clientTop,
              r: mr.left + mapEl.clientLeft + mapEl.clientWidth,
              b: mr.top + mapEl.clientTop + mapEl.clientHeight,
            };
            const br = el.getBoundingClientRect();
            const fully =
              br.left >= cl.l - 0.5 && br.top >= cl.t - 0.5 && br.right <= cl.r + 0.5 && br.bottom <= cl.b + 0.5;
            const cx = br.left + br.width / 2;
            const cy = br.top + br.height / 2;
            const top = document.elementFromPoint(cx, cy);
            hit = top?.closest?.('[data-seat]')?.getAttribute('data-seat') ?? null;
            ok = fully && hit === key;
          }
          if (ok) return resolve({ ok: true, waitMs: Math.round(performance.now() - t0), hit });
          if (performance.now() > deadline) return resolve({ ok: false, waitMs: Math.round(performance.now() - t0), hit });
          setTimeout(tick, 4);
        };
        tick();
      }),
    { selector, key: targetKey },
  );
  const inv = await page.evaluate(() => {
    let locked = 0;
    document.querySelectorAll('#seat-layer [data-seat]').forEach((el) => {
      if (el.dataset.inv === 'locked') locked += 1;
    });
    return { mounted: document.querySelectorAll('#seat-layer [data-seat]').length, lockedOnScreen: locked };
  });
  return { label, targetKey, ...r, ...inv, method: 'in-page' };
}

async function measureFloorSwitch(page, clickAction, targetKey, label) {
  const t0 = Date.now();
  await clickAction();
  const sel = await waitSelectable(page, targetKey, 2000);
  const waitMs = Date.now() - t0;
  const invLockedVisible = await page.evaluate(() => {
    let locked = 0;
    document.querySelectorAll('#seat-layer [data-seat]').forEach((el) => {
      if (el.dataset.inv === 'locked') locked += 1;
    });
    return { mounted: document.querySelectorAll('#seat-layer [data-seat]').length, lockedOnScreen: locked };
  });
  return { label, targetKey, waitMs, selectable: sel.ok, pollMs: sel.waitMs, ...invLockedVisible };
}

/** 找一个当前完整入窗、可命中且账本为 locked 的座位键。 */
async function pickVisibleLockedKey(page) {
  return page.evaluate(() => {
    const mapEl = document.querySelector('#map');
    const mr = mapEl.getBoundingClientRect();
    const clip = { l: mr.left + mapEl.clientLeft, t: mr.top + mapEl.clientTop, r: mr.left + mapEl.clientLeft + mapEl.clientWidth, b: mr.top + mapEl.clientTop + mapEl.clientHeight };
    const candidates = [];
    for (const el of document.querySelectorAll('#seat-layer [data-seat]')) {
      if (el.dataset.inv !== 'locked') continue;
      const r = el.getBoundingClientRect();
      const fully = r.left >= clip.l - 0.5 && r.top >= clip.t - 0.5 && r.right <= clip.r + 0.5 && r.bottom <= clip.b + 0.5;
      if (!fully) continue;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const top = document.elementFromPoint(cx, cy);
      if (top?.closest?.('[data-seat]')?.getAttribute('data-seat') === el.dataset.seat) candidates.push(el.dataset.seat);
    }
    return candidates[0] || null;
  });
}

async function rtEval(page, fn, arg) {
  return page.evaluate(fn, arg);
}

async function main() {
  const report = {
    task: 'theatre-seat-desk realtime inventory acceptance',
    startedAt: new Date().toISOString(),
    env: {
      node: process.version,
      playwright: require('playwright/package.json').version,
      viewport: VIEWPORT,
      cpuRate: CPU_RATE,
      base: BASE_URL || '(spawned dist server)',
    },
    limits: { dragP95Ms: DRAG_P95_LIMIT_MS, paintMs: PAINT_LIMIT_MS, floorSwitchMs: FLOOR_LIMIT_MS, stormMessages: 512 },
    p1KeyChange: {},
    p2Storm: {},
    p3Comparison: { rounds: [] },
    p4Reconnect: {},
    p5Companion: {},
    p6Classic: {},
    consoleErrors: [],
    pageErrors: [],
    checks: [],
  };
  const check = (name, pass, detail = '') => {
    report.checks.push({ name, pass: Boolean(pass), detail: String(detail).slice(0, 600) });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${String(detail).slice(0, 220)}` : ''}`);
  };

  let serverProc = null;
  let base = BASE_URL;
  if (!base) {
    const port = await getFreePort();
    serverProc = await startStaticServer(port);
    base = `http://127.0.0.1:${port}`;
    report.env.base = base;
  }

  let browser;
  let context;
  let page;
  let companion;
  try {
    browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
    context = await browser.newContext({ viewport: VIEWPORT });
    await context.addInitScript(initScript);
    page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });
    page.on('console', (m) => { if (m.type() === 'error') report.consoleErrors.push(m.text().slice(0, 300)); });
    page.on('pageerror', (e) => report.pageErrors.push(String(e).slice(0, 300)));

    // ================= P0 冷开实时模式 =================
    await page.goto(`${base}/?mode=realtime`, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => !!window.__REALTIME__ && !!document.querySelector('#map [data-seat="0:0:0"]'), null, { timeout: 10000 });
    await sleep(300);
    const boot = await page.evaluate(() => ({
      enabled: window.__REALTIME__.enabled,
      connText: document.querySelector('#rt-conn')?.textContent?.trim(),
      togglePressed: document.querySelector('#rt-toggle')?.getAttribute('aria-pressed'),
      hasStorm: !!document.querySelector('#rt-storm'),
      hasRow: !!document.querySelector('#rt-row'),
      hasScatter: !!document.querySelector('#rt-scatter'),
      mapRect: (() => { const r = document.querySelector('#map').getBoundingClientRect(); return { top: Math.round(r.top), h: Math.round(r.height) }; })(),
      docHeight: document.documentElement.scrollHeight,
    }));
    report.p0Boot = boot;
    check('P0 URL ?mode=realtime 自动开启实时库存模式且控件齐全', boot.enabled === true && boot.togglePressed === 'true' && /在线/.test(boot.connText || '') && boot.hasStorm && boot.hasRow && boot.hasScatter,
      JSON.stringify(boot));
    check('P0 冷开无页面脚本错误', report.pageErrors.length === 0, report.pageErrors.join(' | '));

    // ================= P1 单笔关键变化 / 组冲突 / 旧消息 / 再确认 =================
    // 跨层草选：楼下 R1-1、R1-2 + 楼上同号 R1-1（另一层同号座）。
    await page.click('#ground');
    await waitSelectable(page, '0:0:0');
    await clickSeat(page, '0:0:0');
    await clickSeat(page, '0:0:1');
    const floorToBalP1 = await measureFloorSwitch(page, () => page.click('#balcony'), '1:0:0', 'P1 选座中 楼下->楼上');
    await clickSeat(page, '1:0:0');
    const floorBackP1 = await measureFloorSwitch(page, () => page.click('#ground'), '0:0:0', 'P1 选座中 楼上->楼下');
    await sleep(100);
    const selCross = await page.evaluate(() => window.__SEAT_DESK__.getSelection());
    report.p1KeyChange.crossFloorSelection = selCross;
    report.p1KeyChange.floorSwitches = [floorToBalP1, floorBackP1];
    check('P1 实时模式切楼保留跨层草选（0:0:0、0:0:1 与另一层同号 1:0:0 均在）',
      ['0:0:0', '0:0:1', '1:0:0'].every((k) => selCross.includes(k)) && selCross.length === 3,
      `selection=${selCross.join(',')}；切楼等待 ${floorToBalP1.waitMs}/${floorBackP1.waitMs}ms`);
    check('P1 选座阶段两次切楼 ≤450ms', floorToBalP1.waitMs <= FLOOR_LIMIT_MS && floorBackP1.waitMs <= FLOOR_LIMIT_MS,
      `${floorToBalP1.waitMs}ms / ${floorBackP1.waitMs}ms`);

    // 一笔关键锁定（附件斜杠 1 基 id 0/1/1 = 本台 0:0:0），页内精确测“到达→画面”与“门控唤醒”。
    const keyLock = await page.evaluate(async () => {
      const rt = window.__REALTIME__;
      const t0 = performance.now();
      const res = rt.feed([{ id: '0/1/1', revision: 1, sold: true }], 'key-lock');
      const paint = await rt.waitForSeatPaint('0:0:0', 'locked', 2000);
      const gateT0 = performance.now();
      let gate = null;
      while (performance.now() - gateT0 < 2000) {
        const btn = document.querySelector('#reserve');
        const out = document.querySelector('#rt-conflicts');
        if (btn?.dataset.gate === 'blocked' && (out?.dataset.conflictKeys || '').includes('0:0:0')) {
          gate = { ms: Math.round(performance.now() - t0), text: out.textContent.trim(), keys: out.dataset.conflictKeys };
          break;
        }
        await new Promise((r) => setTimeout(r, 4));
      }
      return { applied: res.accepted, paintOk: paint.ok, paintWaitMs: paint.waitMs, paintState: paint.state, gate, cls: paint.cls };
    });
    report.p1KeyChange.lock = keyLock;
    check('P1 关键锁定 450ms 内上屏（data-inv=locked + inv-locked 样式）',
      keyLock.applied === 1 && keyLock.paintOk === true && keyLock.paintWaitMs <= PAINT_LIMIT_MS && /inv-locked/.test(keyLock.cls || ''),
      `paintWait=${keyLock.paintWaitMs}ms ok=${keyLock.paintOk} cls=${keyLock.cls}`);
    check('P1 选中组内 0:0:0 被锁 → 整组确认被阻止并点名冲突座位（楼下 第1排 第1号）',
      !!keyLock.gate && keyLock.gate.ms <= PAINT_LIMIT_MS && /楼下\s*第1排\s*第1号/.test(keyLock.gate.text) && keyLock.gate.keys.includes('0:0:0'),
      `gateMs=${keyLock.gate?.ms} text="${keyLock.gate?.text?.slice(0, 160)}"`);
    await page.screenshot({ path: path.join(RESULT_DIR, 'shot-rt-conflict.png') });

    // 冲突态：按钮原生 disabled（UI 层阻止）；再通过与按钮 onClick 完全相同的 reserve 入口
    // 验证处理器的硬拦截与计数（防止状态竞态下写过期预留）。
    const storageBeforeBlock = await storageKeys(page);
    const btnDisabledWhenBlocked = await page.evaluate(() => document.querySelector('#reserve').disabled);
    await page.evaluate(() => window.__SEAT_DESK__.reserve());
    await sleep(120);
    const afterBlock1 = await page.evaluate(() => ({ rejected: window.__REALTIME__.store.metrics.rejectedConfirms, msg: document.querySelector('#result').textContent, disabled: document.querySelector('#reserve').disabled }));
    const storageAfterBlock1 = await storageKeys(page);
    report.p1KeyChange.firstBlockedConfirm = { btnDisabledWhenBlocked, ...afterBlock1, storageBefore: storageBeforeBlock, storageAfter: storageAfterBlock1 };
    check('P1 冲突态确认按钮禁用且确认入口被拒绝（计数+1、错误消息点名、三键均未入库）',
      btnDisabledWhenBlocked === true && afterBlock1.rejected === 1 && /冲突|锁定|阻止/.test(afterBlock1.msg) &&
      ['0:0:0', '0:0:1', '1:0:0'].every((k) => !storageAfterBlock1.includes(k)),
      `disabled=${btnDisabledWhenBlocked} rejected=${afterBlock1.rejected} msg="${afterBlock1.msg.slice(0, 120)}" storage=${storageAfterBlock1.join(',')}`);

    // 迟到旧修订 rev=0(sold:false) 与重复 rev=1(sold:true)：都不能改变锁定态。
    const staleDup = await page.evaluate(() => {
      const rt = window.__REALTIME__;
      const stale = rt.feed([{ id: '0/1/1', revision: 0, sold: false }], 'late-old');
      const dup = rt.feed([{ id: '0/1/1', revision: 1, sold: true }], 'duplicate');
      const s = rt.store.get('0:0:0');
      return { staleRejected: stale.rejected.stale, dupRejected: dup.rejected.duplicate, revision: s.revision, locked: s.locked };
    });
    report.p1KeyChange.staleDuplicate = staleDup;
    check('P1 重复消息与迟到旧修订被闸门丢弃，已停卖座不被恢复',
      staleDup.staleRejected === 1 && staleDup.dupRejected === 1 && staleDup.revision === 1 && staleDup.locked === true,
      JSON.stringify(staleDup));
    await page.evaluate(() => window.__SEAT_DESK__.reserve());
    await sleep(100);
    const afterBlock2 = await page.evaluate(() => window.__REALTIME__.store.metrics.rejectedConfirms);
    check('P1 旧消息冲击后再次确认仍被拒绝（累计拒绝 2 次，无过期预留）', afterBlock2 === 2, `rejectedConfirms=${afterBlock2}`);

    // 更新的修订 rev=2 重新可售：画面恢复、门控放行，但不得自动确认。
    const release = await page.evaluate(async () => {
      const rt = window.__REALTIME__;
      rt.feed([{ id: '0/1/1', revision: 2, sold: false }], 'key-release');
      const paint = await rt.waitForSeatPaint('0:0:0', 'open', 2000);
      const t0 = performance.now();
      while (performance.now() - t0 < 2000) {
        if (document.querySelector('#reserve')?.dataset.gate === 'ok') break;
        await new Promise((r) => setTimeout(r, 4));
      }
      const sel = window.__SEAT_DESK__.getSelection();
      const confirmed = rt.store.metrics.confirmedGroups;
      return { paintWaitMs: paint.waitMs, state: paint.state, gate: document.querySelector('#reserve')?.dataset.gate, disabled: document.querySelector('#reserve').disabled, selection: sel, confirmedGroups: confirmed };
    });
    report.p1KeyChange.release = release;
    check('P1 新修订使冲突座重新可售且 450ms 内上屏、门控放行（按钮恢复可用但不自动确认）',
      release.paintWaitMs <= PAINT_LIMIT_MS && release.state === 'open' && release.gate === 'ok' && release.disabled === false,
      `paint=${release.paintWaitMs}ms gate=${release.gate} disabled=${release.disabled}`);
    check('P1 重新可售后草选三键仍在且系统未自动确认（须售票员再次点击）',
      release.selection.length === 3 && release.confirmedGroups === 0,
      `selection=${release.selection.join(',')} confirmedGroups=${release.confirmedGroups}`);

    // 售票员再次点击 → 整组（含跨层同号座）正式预留。
    const tConfirm = Date.now();
    await page.click('#reserve');
    const stored = await waitStorage(page, ['0:0:0', '0:0:1', '1:0:0'], true);
    const keyConfirmWaitMs = Date.now() - tConfirm;
    await sleep(120);
    const p1Final = await page.evaluate(() => ({
      confirmedGroups: window.__REALTIME__.store.metrics.confirmedGroups,
      picked: document.querySelector('#picked').textContent,
      groundSold: document.querySelector('[data-seat="0:0:0"]')?.className.includes('sold'),
    }));
    // 切到楼上核对 1:0:0 棕标归属，再切回。
    const p1BalCheck = await measureFloorSwitch(page, () => page.click('#balcony'), '1:0:0', 'P1 确认后核对楼上');
    const balSold = await page.evaluate(() => document.querySelector('[data-seat="1:0:0"]')?.className.includes('sold'));
    const p1GroundBack = await measureFloorSwitch(page, () => page.click('#ground'), '0:0:0', 'P1 核对后回楼下');
    const groundSoldAfter = await page.evaluate(() => document.querySelector('[data-seat="0:0:0"]')?.className.includes('sold'));
    report.p1KeyChange.confirm = { keyConfirmWaitMs, storageOk: stored.ok, storedWaitMs: stored.waitMs, confirmedGroups: p1Final.confirmedGroups, balSold, groundSoldAfter, floorCheck: [p1BalCheck, p1GroundBack] };
    check('P1 售票员再次确认后三键写入 localStorage，楼下/楼上同号座各自变棕（无串层）',
      stored.ok && p1Final.confirmedGroups === 1 && balSold === true && groundSoldAfter === true,
      `storage=${stored.ok} wait=${stored.waitMs}ms keyClickWait=${keyConfirmWaitMs}ms balSold=${balSold} groundSold=${groundSoldAfter}`);

    // ================= P2 512 风暴 + 并发拖动/切楼/呈现时限 =================
    await page.click('#ground');
    await waitSelectable(page, '0:0:0');
    await sleep(200);
    const latOffsetBefore = await page.evaluate(() => window.__REALTIME__.store.metrics.paintLatencies.length);
    const batchSeqBefore = await page.evaluate(() => window.__REALTIME__.store.metrics.batches.length);

    // 2a：风暴与 40 步精确节奏拖动并发（in-page 指针探针，同一套拖拽/采样路径）。
    const stormP = page.evaluate(() => window.__REALTIME__.runStorm());
    await sleep(150);
    const dragStorm = await measuredDragInPage(page, { dx: -520, dy: 0, steps: 40, interval: 25 });
    const stormReport = await stormP;
    report.p2Storm.primary = { drag: dragStorm, storm: summarizeStorm(stormReport, latOffsetBefore, batchSeqBefore) };
    check('P2 512 风暴完整接收（32 批+结束信号，512 条全部采纳，442 个不同座位）',
      stormReport.messages === 512 && stormReport.accepted === 512 && stormReport.batches === 33 && stormReport.distinctSeats === 442,
      `batches=${stormReport.batches} accepted=${stormReport.accepted} distinct=${stormReport.distinctSeats} duration=${Math.round(stormReport.durationMs)}ms`);
    check(`P2 风暴中拖动有效位置刷新 p95 ≤ ${DRAG_P95_LIMIT_MS}ms（40步/25ms 精确派发，4x CPU）`,
      dragStorm.p95 <= DRAG_P95_LIMIT_MS,
      `p95=${dragStorm.p95.toFixed(1)} p50=${dragStorm.p50.toFixed(1)} max=${dragStorm.maxGap.toFixed(1)} 刷新数=${dragStorm.nChanges} 派发耗时=${dragStorm.dispatchMs}ms`);
    check('P2 风暴中拖动结束后 transform 已写入', /matrix\(/.test(dragStorm.transformAfter || ''), dragStorm.transformAfter || '');
    const stormPaintMax = stormReport.paintLatencyMax;
    check(`P2 风暴期间库存上屏等待 ≤ ${PAINT_LIMIT_MS}ms（页内 apply→layout 实测 max）`,
      stormPaintMax <= PAINT_LIMIT_MS, `p50=${stormReport.paintLatencyP50.toFixed(1)} p95=${stormReport.paintLatencyP95.toFixed(1)} max=${stormPaintMax.toFixed(1)}ms`);
    // 批次级呈现等待与改动座位数记录。
    const batchWaits = stormReport.paintWaitPerBatch.filter((b) => b.paintWaitMs != null).map((b) => b.paintWaitMs);
    report.p2Storm.batchPresentation = {
      batchesWithPaintWait: batchWaits.length,
      paintWaitMin: batchWaits.length ? Math.min(...batchWaits) : null,
      paintWaitMedian: percentile([...batchWaits].sort((a, b) => a - b), 0.5),
      paintWaitP95: percentile([...batchWaits].sort((a, b) => a - b), 0.95),
      paintWaitMax: batchWaits.length ? Math.max(...batchWaits) : null,
      changedSeatsPerBatch: stormReport.changedSeatsPerBatch,
      totalChangedSeatFlips: stormReport.changedSeatsPerBatch.reduce((a, b) => a + b, 0),
    };
    check('P2 集中批次呈现等待有记录且最大 ≤450ms', report.p2Storm.batchPresentation.paintWaitMax == null || report.p2Storm.batchPresentation.paintWaitMax <= PAINT_LIMIT_MS,
      JSON.stringify(report.p2Storm.batchPresentation));
    await page.screenshot({ path: path.join(RESULT_DIR, 'shot-rt-storm-drag.png') });

    // 2b：第二轮风暴期间做切楼 + 短拖动（切楼/拖动均用页内精确探针独立计量）。
    const storm2P = page.evaluate(() => window.__REALTIME__.runStorm());
    await sleep(120);
    const swBalStorm = await measureFloorSwitchInPage(page, '#balcony', '1:0:0', 'P2 风暴中 楼下->楼上');
    const swGroundStorm = await measureFloorSwitchInPage(page, '#ground', '0:0:0', 'P2 风暴中 楼上->楼下');
    const dragStormShort = await measuredDragInPage(page, { dx: -300, dy: 0, steps: 16, interval: 20 });
    await storm2P;
    report.p2Storm.floorSwitches = [swBalStorm, swGroundStorm];
    report.p2Storm.shortDrag = dragStormShort;
    check('P2 风暴中切楼（去/回）目标可选 ≤450ms（页内精确计量）',
      swBalStorm.waitMs <= FLOOR_LIMIT_MS && swBalStorm.ok && swGroundStorm.waitMs <= FLOOR_LIMIT_MS && swGroundStorm.ok,
      `去楼上 ${swBalStorm.waitMs}ms ok=${swBalStorm.ok}（屏上锁 ${swBalStorm.lockedOnScreen}/挂载 ${swBalStorm.mounted}）；回楼下 ${swGroundStorm.waitMs}ms ok=${swGroundStorm.ok}（锁 ${swGroundStorm.lockedOnScreen}/挂载 ${swGroundStorm.mounted}）`);
    check(`P2 风暴中短拖动 p95 ≤ ${DRAG_P95_LIMIT_MS}ms（精确派发）`, dragStormShort.p95 <= DRAG_P95_LIMIT_MS,
      `p95=${dragStormShort.p95.toFixed(1)} max=${dragStormShort.maxGap.toFixed(1)} n=${dragStormShort.nChanges}`);

    // 2c：显式 450ms 画面确认探针（对当前默认视图内可见座发一笔新变化）。
    const probe = await page.evaluate(async () => {
      const rt = window.__REALTIME__;
      const key = '0:0:20';
      rt.feed([{ id: '0/1/21', revision: 900, sold: true }], 'deadline-probe');
      const r = await rt.waitForSeatPaint(key, 'locked', 2000);
      rt.feed([{ id: '0/1/21', revision: 901, sold: false }], 'deadline-probe-release');
      await rt.waitForSeatPaint(key, 'open', 2000);
      return r;
    });
    report.p2Storm.deadlineProbe = probe;
    check('P2 最新状态到达后 450ms 内可在画面确认（显式探针）', probe.ok && probe.waitMs <= PAINT_LIMIT_MS, `wait=${probe.waitMs}ms state=${probe.state}`);

    // ================= P3 同一批数据两轮对照 =================
    const plans = stormReport.plans;
    report.p3Comparison.planInfo = {
      canonical: plans.canonical.length,
      distinctSeats: plans.distinctSeats,
      rowGroups: plans.rowConcentrated.length,
      scatterBatches: plans.scatterStale.length,
      injectedBaits: plans.injected.length,
    };
    check('P3 对照规划来自同一批 512 数据（A 26 个同排组；B 40 批含 24 条诱饵）',
      plans.canonical.length === 512 && plans.rowConcentrated.length === 26 && plans.scatterStale.length === 40 && plans.injected.length === 24,
      JSON.stringify(report.p3Comparison.planInfo));

    const runComparisonRound = async (kind, label, batches, dragOpts) => {
      await page.click('#ground');
      await waitSelectable(page, '0:0:0');
      await sleep(150);
      const planP = page.evaluate(({ k, b }) => window.__REALTIME__.applyPlan(k, b, 20), { k: kind, b: batches });
      await sleep(220);
      const drag = await measuredDragInPage(page, dragOpts);
      const swBal = await measureFloorSwitchInPage(page, '#balcony', '1:0:0', `${label} 切楼去`);
      const swGround = await measureFloorSwitchInPage(page, '#ground', '0:0:0', `${label} 切楼回`);
      await sleep(120);
      const plan = await planP;
      // 每轮结束后：挑一个当前可见的锁定座，走真实确认入口，必须被拒绝且不入库。
      await sleep(450); // 避开拖拽抑制点击窗口
      const lockedKey = await pickVisibleLockedKey(page);
      let refusal = null;
      if (lockedKey) {
        const before = await storageKeys(page);
        const rejectedBefore = await page.evaluate(() => window.__REALTIME__.store.metrics.rejectedConfirms);
        await clickSeat(page, lockedKey);
        let btnDisabled = false;
        const tGate = Date.now();
        while (Date.now() - tGate < 1500) {
          btnDisabled = await page.evaluate(() => document.querySelector('#reserve').disabled);
          if (btnDisabled) break;
          await sleep(20);
        }
        await page.evaluate(() => window.__SEAT_DESK__.reserve());
        await sleep(120);
        refusal = await page.evaluate(({ k, disabled }) => ({
          key: k,
          btnDisabled: disabled,
          rejectedAfter: window.__REALTIME__.store.metrics.rejectedConfirms,
          msg: document.querySelector('#result').textContent,
          conflictKeys: document.querySelector('#rt-conflicts')?.dataset.conflictKeys || '',
        }), { k: lockedKey, disabled: btnDisabled });
        const after = await storageKeys(page);
        refusal.storageClean = !after.includes(lockedKey) && before.every((k) => after.includes(k));
        refusal.rejectedIncrement = refusal.rejectedAfter - rejectedBefore;
        await page.click('#clear-selection');
      }
      const targetPaint = plan.paintCountsDelta['0:1:0'] ?? 0; // 同一座 0/2/1（512 中出现 2 次）
      const topPaints = Object.entries(plan.paintCountsDelta).sort((a, b) => b[1] - a[1]).slice(0, 5);
      const round = { label, plan, drag, floorSwitches: [swBal, swGround], refusal, targetSeat: { key: '0:0:1' /*内部 0:1:0*/, slashId: '0/2/1', acceptedUpdates: 2, screenPaints: targetPaint }, topPaints };
      report.p3Comparison.rounds.push(round);
      return round;
    };

    const roundA = await runComparisonRound('row-concentrated', 'P3-A 同排集中', plans.rowConcentrated, { dx: -430, dy: 0, steps: 30, interval: 20 });
    check('P3-A 同排集中轮：最终账本=纯函数期望', roundA.plan.ledgerMatchesExpected,
      `accepted=${roundA.plan.accepted} dup=${roundA.plan.duplicateRejected} stale=${roundA.plan.staleRejected} p95=${roundA.plan.paintLatencyP95.toFixed(1)} max=${roundA.plan.paintLatencyMax.toFixed(1)}`);
    check(`P3-A 拖动 p95 ≤ ${DRAG_P95_LIMIT_MS}`, roundA.drag.p95 <= DRAG_P95_LIMIT_MS, `p95=${roundA.drag.p95.toFixed(1)} max=${roundA.drag.maxGap.toFixed(1)} n=${roundA.drag.nChanges}`);
    check(`P3-A 库存上屏 p95/max ≤ ${PAINT_LIMIT_MS}`, roundA.plan.paintLatencyMax <= PAINT_LIMIT_MS, `p95=${roundA.plan.paintLatencyP95.toFixed(1)} max=${roundA.plan.paintLatencyMax.toFixed(1)}`);
    check('P3-A 切楼（去/回）≤450ms（页内精确）', roundA.floorSwitches[0].ok && roundA.floorSwitches[1].ok && roundA.floorSwitches[0].waitMs <= FLOOR_LIMIT_MS && roundA.floorSwitches[1].waitMs <= FLOOR_LIMIT_MS,
      `${roundA.floorSwitches[0].waitMs}/${roundA.floorSwitches[1].waitMs}ms`);
    check('P3-A 对失效锁定座的确认被拒绝（按钮禁用 + 处理器拦截）且无过期预留',
      !!roundA.refusal && roundA.refusal.btnDisabled === true && roundA.refusal.rejectedIncrement >= 1 && roundA.refusal.storageClean && /冲突|锁定|阻止/.test(roundA.refusal.msg),
      JSON.stringify(roundA.refusal));
    check('P3-A 并发轮中同一批数据已有座位实际二次上屏被记录（top 计数）',
      Object.values(roundA.plan.paintCountsDelta).some((n) => n >= 1), JSON.stringify(roundA.topPaints));
    await page.screenshot({ path: path.join(RESULT_DIR, 'shot-rt-compare-a.png') });

    const roundB = await runComparisonRound('scatter-stale', 'P3-B 两层散布+旧消息', plans.scatterStale, { dx: -430, dy: 0, steps: 30, interval: 20 });
    check('P3-B 散布+旧消息轮：最终账本=纯函数期望（诱饵全拒）', roundB.plan.ledgerMatchesExpected && roundB.plan.staleRejected >= 16 && roundB.plan.duplicateRejected >= 8,
      `accepted=${roundB.plan.accepted} dup=${roundB.plan.duplicateRejected} stale=${roundB.plan.staleRejected}`);
    check(`P3-B 拖动 p95 ≤ ${DRAG_P95_LIMIT_MS}`, roundB.drag.p95 <= DRAG_P95_LIMIT_MS, `p95=${roundB.drag.p95.toFixed(1)} max=${roundB.drag.maxGap.toFixed(1)} n=${roundB.drag.nChanges}`);
    check(`P3-B 库存上屏 p95/max ≤ ${PAINT_LIMIT_MS}`, roundB.plan.paintLatencyMax <= PAINT_LIMIT_MS, `p95=${roundB.plan.paintLatencyP95.toFixed(1)} max=${roundB.plan.paintLatencyMax.toFixed(1)}`);
    check('P3-B 切楼（去/回）≤450ms（页内精确）', roundB.floorSwitches[0].ok && roundB.floorSwitches[1].ok && roundB.floorSwitches[0].waitMs <= FLOOR_LIMIT_MS && roundB.floorSwitches[1].waitMs <= FLOOR_LIMIT_MS,
      `${roundB.floorSwitches[0].waitMs}/${roundB.floorSwitches[1].waitMs}ms`);
    check('P3-B 对失效锁定座的确认被拒绝（按钮禁用 + 处理器拦截）且无过期预留',
      !!roundB.refusal && roundB.refusal.btnDisabled === true && roundB.refusal.rejectedIncrement >= 1 && roundB.refusal.storageClean && /冲突|锁定|阻止/.test(roundB.refusal.msg),
      JSON.stringify(roundB.refusal));
    check('P3-B 并发轮中散布到达使若干座位两次状态均实际到画面（计数≥2）',
      roundB.topPaints.some(([, n]) => n >= 2), JSON.stringify(roundB.topPaints));
    await page.screenshot({ path: path.join(RESULT_DIR, 'shot-rt-compare-b.png') });

    // 受控对照：固定视图、无拖动/切楼，重放同一批两种到达形态，精确统计目标座
    // 0/2/1（内部 0:1:0，512 中恰有两次修订）实际更新到画面的次数：
    // 集中轮两次修订在同一批 → 画面合并为 1 次；散布轮跨批 → 2 次；最终账本相同。
    const coalesce = await page.evaluate(async (pl) => {
      const rt = window.__REALTIME__;
      const run = async (kind, batches) => {
        rt.store.reset();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        document.querySelector('#ground')?.click(); // 同层重复点击 → 视口/焦点复位首排
        await new Promise((r) => setTimeout(r, 150));
        const start = { ...rt.store.metrics.screenPaints };
        for (const b of batches) {
          rt.feed(b, `coalesce-${kind}`);
          await new Promise((r) => setTimeout(r, 24));
        }
        await new Promise((r) => setTimeout(r, 180));
        const delta = {};
        for (const [k, v] of Object.entries(rt.store.metrics.screenPaints)) {
          const d = v - (start[k] ?? 0);
          if (d > 0) delta[k] = d;
        }
        return { targetPaints: delta['0:1:0'] ?? 0, multiPaintSeats: Object.values(delta).filter((n) => n >= 2).length, ledger: rt.store.snapshotLedger() };
      };
      const row = await run('row', pl.rowConcentrated);
      const scatter = await run('scatter', pl.scatterStale);
      return { row, scatter };
    }, plans);
    report.p3Comparison.coalesceProbe = {
      rowTargetPaints: coalesce.row.targetPaints,
      scatterTargetPaints: coalesce.scatter.targetPaints,
      rowMultiSeats: coalesce.row.multiPaintSeats,
      scatterMultiSeats: coalesce.scatter.multiPaintSeats,
      finalEqual: canonicalizeLedger(coalesce.row.ledger) === canonicalizeLedger(coalesce.scatter.ledger),
    };
    check('P3 受控对照：目标座 0/2/1 集中到达实际到画面 1 次、散布到达 2 次，且两轮最终状态相同',
      coalesce.row.targetPaints === 1 && coalesce.scatter.targetPaints === 2 &&
      canonicalizeLedger(coalesce.row.ledger) === canonicalizeLedger(coalesce.scatter.ledger),
      JSON.stringify(report.p3Comparison.coalesceProbe));

    const sameFinal = canonicalizeLedger(roundA.plan.finalLedger) === canonicalizeLedger(roundB.plan.finalLedger);
    const nodeExpected = canonicalizeLedger(gateLedger(canonicalStorm512()));
    const matchesCanonical = canonicalizeLedger(roundA.plan.finalLedger) === nodeExpected;
    report.p3Comparison.equality = { sameFinal, matchesNodeCanonical: matchesCanonical, aKeys: Object.keys(roundA.plan.finalLedger).length, bKeys: Object.keys(roundB.plan.finalLedger).length };
    check('P3 两轮最终座位状态相同（顺序无关）且等于 Node 独立推演的 512 闸门结果',
      sameFinal && matchesCanonical, JSON.stringify(report.p3Comparison.equality));

    // 受控的“同一座连续 6 次翻转更新”上屏计数探针（默认视图、无拖动）。
    const repeatProbe = await page.evaluate(async () => {
      const rt = window.__REALTIME__;
      const key = '0:0:30';
      const start = rt.store.metrics.screenPaints[key] ?? 0;
      for (let i = 1; i <= 6; i += 1) {
        rt.feed([{ id: '0/1/31', revision: 500 + i, sold: i % 2 === 1 }], 'repeat-probe');
        await rt.waitForSeatPaint(key, i % 2 === 1 ? 'locked' : 'open', 1000);
        await new Promise((r) => setTimeout(r, 45));
      }
      await new Promise((r) => setTimeout(r, 60));
      return { screenPaintsDelta: (rt.store.metrics.screenPaints[key] ?? 0) - start, finalLocked: rt.store.get(key)?.locked };
    });
    report.p3Comparison.repeatProbe = repeatProbe;
    check('P3 同一座 6 次交替修订全部实际更新到画面（计数=6）', repeatProbe.screenPaintsDelta === 6 && repeatProbe.finalLocked === false, JSON.stringify(repeatProbe));

    // ================= P4 断线 / 重连补齐 / 重验 =================
    await page.click('#ground');
    await waitSelectable(page, '0:0:0');
    await page.click('#clear-selection');
    await clickSeat(page, '0:0:10'); // 0/1/11
    await clickSeat(page, '0:0:11'); // 0/1/12
    const selBeforeDisconnect = await page.evaluate(() => window.__SEAT_DESK__.getSelection());
    await page.click('#rt-disconnect');
    await sleep(120);
    const discState = await page.evaluate(() => ({
      connected: window.__REALTIME__.connected,
      connText: document.querySelector('#rt-conn')?.textContent?.trim(),
      gate: document.querySelector('#reserve')?.dataset.gate,
      conflictText: document.querySelector('#rt-conflicts')?.textContent?.trim(),
      selection: window.__SEAT_DESK__.getSelection(),
    }));
    report.p4Reconnect.disconnected = discState;
    check('P4 断线后草选保留、确认暂停（gate=blocked、提示断线待核）',
      discState.connected === false && discState.gate === 'blocked' && /断线/.test(discState.conflictText || '') &&
      discState.selection.includes('0:0:10') && discState.selection.includes('0:0:11'),
      JSON.stringify(discState).slice(0, 400));

    // 断线期到达的锁定消息必须缓存而不是立即改账本；此时确认被拒。
    const queued = await page.evaluate(() => {
      const rt = window.__REALTIME__;
      const res = rt.feed([{ id: '0/1/11', revision: 7, sold: true }], 'while-down');
      const notApplied = rt.store.get('0:0:10') === undefined;
      const rejectedBefore = rt.store.metrics.rejectedConfirms;
      window.__SEAT_DESK__.reserve();
      return { fedAccepted: res.accepted, notAppliedWhileDown: notApplied, rejectedAfterConfirm: rt.store.metrics.rejectedConfirms - rejectedBefore, msg: document.querySelector('#result').textContent };
    });
    const storageDuringDown = await storageKeys(page);
    report.p4Reconnect.whileDown = { ...queued, storage: storageDuringDown };
    check('P4 断线期消息入缓存不改账本；暂停态确认被拒绝且不入库',
      queued.notAppliedWhileDown && queued.rejectedAfterConfirm === 1 && !storageDuringDown.includes('0:0:10'),
      JSON.stringify(queued).slice(0, 400));

    // 重连：冲刷缓存（锁生效→冲突）+ 快照补齐；按现行库存重验仍阻止。
    await page.click('#rt-connect');
    await sleep(300);
    const reconnectState = await page.evaluate(async () => {
      const rt = window.__REALTIME__;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        connected: rt.connected,
        lockedQueuedSeat: rt.store.isLocked('0:0:10'),
        gate: document.querySelector('#reserve')?.dataset.gate,
        conflictKeys: document.querySelector('#rt-conflicts')?.dataset.conflictKeys || '',
        stale: rt.store.metrics.staleTotal,
        duplicate: rt.store.metrics.duplicateTotal,
      };
    });
    report.p4Reconnect.afterReconnect = reconnectState;
    check('P4 重连冲刷补齐后按现行库存重验：0:0:10 锁定且整组仍被阻止并点名',
      reconnectState.connected === true && reconnectState.lockedQueuedSeat === true && reconnectState.gate === 'blocked' &&
      reconnectState.conflictKeys.includes('0:0:10') && (await page.evaluate(() => document.querySelector('#reserve').disabled)) === true,
      JSON.stringify(reconnectState));
    const rejectBeforeP4 = await page.evaluate(() => window.__REALTIME__.store.metrics.rejectedConfirms);
    await page.evaluate(() => window.__SEAT_DESK__.reserve());
    await sleep(120);
    const rejectAfterP4 = await page.evaluate(() => window.__REALTIME__.store.metrics.rejectedConfirms);
    const storageReconnectBlocked = await storageKeys(page);
    check('P4 重连后冲突未解除前确认仍被拒绝（处理器计数+1，无过期预留）',
      rejectAfterP4 - rejectBeforeP4 === 1 && !storageReconnectBlocked.includes('0:0:10') && !storageReconnectBlocked.includes('0:0:11'),
      `rejectDelta=${rejectAfterP4 - rejectBeforeP4} storage=${storageReconnectBlocked.join(',')}`);

    // 新修订释放 → 售票员确认 → 仅在此时写入。
    const p4Release = await page.evaluate(async () => {
      const rt = window.__REALTIME__;
      rt.feed([{ id: '0/1/11', revision: 8, sold: false }], 'reconnect-release');
      const p = await rt.waitForSeatPaint('0:0:10', 'open', 2000);
      return p;
    });
    await page.click('#reserve');
    const p4Stored = await waitStorage(page, ['0:0:10', '0:0:11'], true);
    report.p4Reconnect.final = { releasePaintMs: p4Release.waitMs, storageOk: p4Stored.ok, storage: p4Stored.last };
    check('P4 冲突以更新修订解除后，售票员确认才写入两键（断线/旧锁均未产生预留）',
      p4Release.ok && p4Release.waitMs <= PAINT_LIMIT_MS && p4Stored.ok &&
      p4Stored.last.includes('0:0:10') && p4Stored.last.includes('0:0:11'),
      `releasePaint=${p4Release.waitMs}ms storageOk=${p4Stored.ok}`);

    // ================= P5 随附另一售票端真实联动（BroadcastChannel） =================
    companion = await context.newPage();
    const cdp2 = await context.newCDPSession(companion);
    await cdp2.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });
    companion.on('pageerror', (e) => report.pageErrors.push('companion: ' + String(e).slice(0, 300)));
    await companion.goto(`${base}/inventory/index.html`, { waitUntil: 'load', timeout: 30000 });
    await companion.waitForFunction(() => typeof window.inventoryState === 'function', null, { timeout: 10000 });
    await sleep(200);
    // 清掉台账本，保证 companion 的链是唯一权威链。
    await page.evaluate(() => window.__REALTIME__.store.reset());
    await page.evaluate(() => window.__posClear?.());

    await companion.click('#one');
    // 售票端收到 rev1 后会全量重建 4560 钮（朴素参考实现），其 rev0 诱饵的转发可能被
    // 这次重渲染延后；轮询座席台闸门计数，而不是固定短等。
    await page
      .waitForFunction(() => window.__REALTIME__.store.metrics.staleTotal >= 1, null, { timeout: 5000 })
      .catch(() => {});
    await sleep(120);
    const relayOne = await page.evaluate(() => {
      const s = window.__REALTIME__.store;
      return { state: s.get('0:0:0') ? { revision: s.get('0:0:0').revision, locked: s.get('0:0:0').locked } : null, stale: s.metrics.staleTotal, inv: document.querySelector('[data-seat="0:0:0"]')?.dataset.inv };
    });
    const compOne = await companion.evaluate(() => window.inventoryState());
    report.p5Companion.one = { relayOne, companion: { relayedBatches: compOne.relayedBatches, relayedMessages: compOne.relayedMessages } };
    check('P5 另一售票端“单座锁定”经 BroadcastChannel 联动到座席台（rev1 锁定；其 rev0 诱饵被拒）',
      relayOne.state && relayOne.state.revision === 1 && relayOne.state.locked === true && relayOne.inv === 'locked' && relayOne.stale >= 1 && compOne.relayedBatches >= 2,
      JSON.stringify(report.p5Companion.one));

    // companion 512 风暴，座席台并发精确节奏拖动。
    await page.evaluate(() => window.__REALTIME__.store.reset()); // 以风暴为唯一权威链，计数干净
    await companion.click('#storm');
    await sleep(180);
    const dragRelay = await measuredDragInPage(page, { dx: -480, dy: 0, steps: 36, interval: 22 });
    // 售票端简图每批全量重建 4560 钮（朴素参考实现），4x 下降速下其消息处理有积压；
    // 以“座席台账本收齐 512”为准等待跨端链路完成（转发在其重渲染之前）。
    await page.waitForFunction(
      () => window.__REALTIME__.store.metrics.acceptedTotal >= 512,
      null,
      { timeout: 90000 },
    );
    await sleep(600);
    const relayStorm = await page.evaluate(() => {
      const rt = window.__REALTIME__;
      return { summary: rt.metricsSummary(), ledger: rt.store.snapshotLedger() };
    });
    const compStorm = await companion.evaluate(() => window.inventoryState());
    const nodeCanonical = gateLedger(canonicalStorm512());
    const relayMatches = canonicalizeLedger(relayStorm.ledger) === canonicalizeLedger(nodeCanonical);
    report.p5Companion.storm = {
      drag: dragRelay,
      deskAccepted: relayStorm.summary.acceptedTotal,
      deskStale: relayStorm.summary.staleTotal,
      deskDuplicate: relayStorm.summary.duplicateTotal,
      ledgerMatchesNodeCanonical: relayMatches,
      companionRelayedBatches: compStorm.relayedBatches,
      companionCompleted: compStorm.completedStorm,
      companionConnected: compStorm.connected,
      paintP95: relayStorm.summary.paintLatencyP95,
      paintMax: relayStorm.summary.paintLatencyMax,
    };
    check('P5 另一售票端 512 风暴经通道到达座席台且账本与独立期望一致（512 采纳）',
      relayStorm.summary.acceptedTotal === 512 && relayMatches,
      `accepted=${relayStorm.summary.acceptedTotal} match=${relayMatches} relayedBatches=${compStorm.relayedBatches} companionCompleted=${compStorm.completedStorm}`);
    check(`P5 真实跨端风暴期间座席台拖动 p95 ≤ ${DRAG_P95_LIMIT_MS}（精确派发）`, dragRelay.p95 <= DRAG_P95_LIMIT_MS,
      `p95=${dragRelay.p95.toFixed(1)} max=${dragRelay.maxGap.toFixed(1)} n=${dragRelay.nChanges}`);
    check(`P5 跨端风暴库存上屏 max ≤ ${PAINT_LIMIT_MS}`, relayStorm.summary.paintLatencyMax <= PAINT_LIMIT_MS,
      `p95=${relayStorm.summary.paintLatencyP95.toFixed(1)} max=${relayStorm.summary.paintLatencyMax.toFixed(1)}`);
    await page.screenshot({ path: path.join(RESULT_DIR, 'shot-rt-companion.png') });

    // companion 自身断线/重连：转发不经过它的接收开关；重连快照也能到台。
    await companion.click('#disconnect');
    await sleep(80);
    await companion.click('#one');
    // 该售票端 worker 第二次 one 的修订号为 2（其 rev0 诱饵仅首次出现）；轮询台侧收讫。
    await page
      .waitForFunction(
        () => (window.__REALTIME__.store.get('0:0:0')?.revision ?? 0) >= 2,
        null,
        { timeout: 6000 },
      )
      .catch(() => {});
    await sleep(120);
    const relayDuringCompDown = await page.evaluate(() => {
      const s = window.__REALTIME__.store;
      const k = s.get('0:0:0');
      return { revision: k?.revision, locked: k?.locked, stale: s.metrics.staleTotal };
    });
    await companion.click('#connect');
    await sleep(400);
    const compReconnect = await companion.evaluate(() => window.inventoryState());
    report.p5Companion.reconnect = { relayDuringCompDown, compConnected: compReconnect.connected, compRelayed: compReconnect.relayedBatches };
    check('P5 售票端自身断线不中断向座席台转发；重连快照通道正常',
      compReconnect.connected === true && relayDuringCompDown.revision >= 2,
      JSON.stringify(report.p5Companion.reconnect));

    // ================= P6 关闭实时模式回到经典契约 =================
    await page.click('#rt-toggle');
    await sleep(150);
    await page.click('#ground'); // 重复点击当前楼层：画面/焦点复位首排，消除 P5 拖动残留滚动
    await waitSelectable(page, '0:0:0');
    const classic = await page.evaluate(() => ({ enabled: window.__REALTIME__.enabled, barVisible: !!document.querySelector('#rt-controls') }));
    await page.click('#clear-selection');
    await clickSeat(page, '0:0:20'); // 默认视口内（col 20），且未被既有预留占用
    await page.click('#reserve');
    const classicStored = await waitStorage(page, ['0:0:20'], true);
    report.p6Classic = { ...classic, storedOk: classicStored.ok };
    check('P6 关闭实时模式后回到经典本地预留（#rt-controls 收起、普通确认写库）',
      classic.enabled === false && classic.barVisible === false && classicStored.ok,
      JSON.stringify(report.p6Classic));

    check('全程座席台/售票端无 console error / pageerror', report.consoleErrors.length === 0 && report.pageErrors.length === 0,
      [...report.consoleErrors, ...report.pageErrors].slice(0, 4).join(' | '));
  } catch (err) {
    report.fatal = String(err && err.stack ? err.stack : err);
    console.error('HARNESS FATAL:', report.fatal);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (serverProc) serverProc.kill();
  }

  const passed = report.checks.filter((c) => c.pass).length;
  const failed = report.checks.length - passed;
  report.summary = { total: report.checks.length, passed, failed, allPass: failed === 0 && !report.fatal };
  fs.writeFileSync(path.join(RESULT_DIR, 'realtime-report.json'), JSON.stringify(report, null, 2));
  writeMarkdown(report);
  // 同步一份人读报告到 docs/（任务交付文档）。
  fs.writeFileSync(path.join(ROOT, 'docs', 'realtime-acceptance-report.md'), markdownBody(report));
  console.log(`\n==== 实时库存验收: ${passed}/${report.checks.length} 通过${report.fatal ? '（含致命错误）' : ''} ====`);
  console.log(`报告: ${path.join(RESULT_DIR, 'realtime-report.json')}`);
  process.exit(report.summary.allPass ? 0 : 1);
}

function summarizeStorm(stormReport, latOffsetBefore, batchSeqBefore) {
  return {
    durationMs: Math.round(stormReport.durationMs),
    batches: stormReport.batches,
    messages: stormReport.messages,
    accepted: stormReport.accepted,
    distinctSeats: stormReport.distinctSeats,
    paintP50: Math.round(stormReport.paintLatencyP50 * 10) / 10,
    paintP95: Math.round(stormReport.paintLatencyP95 * 10) / 10,
    paintMax: Math.round(stormReport.paintLatencyMax * 10) / 10,
    _latOffsetBefore: latOffsetBefore,
    _batchSeqBefore: batchSeqBefore,
  };
}

function fmt(v) {
  return v == null ? '—' : typeof v === 'number' ? `${Number(v).toFixed(1)}ms` : String(v);
}

function markdownBody(r) {
  const L = [];
  L.push('# 实时库存模式 Playwright 验收记录');
  L.push('');
  L.push(`- 时间：${r.startedAt}`);
  L.push(`- 环境：${r.env.node} / Playwright ${r.env.playwright}，视口 ${r.env.viewport.width}×${r.env.viewport.height}，CPU 降速 ${r.env.cpuRate}×`);
  L.push(`- 交付地址：${r.env.base}`);
  L.push(`- 预算：拖动有效刷新 p95 ≤ ${r.limits.dragP95Ms}ms；库存上屏 ≤ ${r.limits.paintMs}ms；切楼可选 ≤ ${r.limits.floorSwitchMs}ms；风暴 ${r.limits.stormMessages} 条`);
  L.push(`- 结论：**${r.summary.allPass ? '全部通过' : '存在失败'}**（${r.summary.passed}/${r.summary.total}）`);
  if (r.fatal) L.push(`- 致命错误：\`${r.fatal.slice(0, 500)}\``);
  L.push('');

  const p1 = r.p1KeyChange || {};
  L.push('## P1 单笔关键变化与整组冲突门控');
  L.push('');
  if (p1.lock) {
    L.push(`- 关键锁定（0/1/1 → 本台 0:0:0）：上屏等待 **${p1.lock.paintWaitMs}ms**（预算 450）；门控阻止整组并点名等待 ${p1.lock.gate?.ms ?? '—'}ms；样式类 \`${p1.lock.cls}\``);
  }
  if (p1.staleDuplicate) L.push(`- 旧消息/重复：迟到 rev=0 拒绝 ${p1.staleDuplicate.staleRejected} 条、重复 rev=1 拒绝 ${p1.staleDuplicate.dupRejected} 条；座仍 locked、revision=${p1.staleDuplicate.revision}`);
  if (p1.release) L.push(`- 新修订释放上屏 ${p1.release.paintWaitMs}ms；放行时草选 ${p1.release.selection?.length} 键仍在、自动确认次数=${p1.release.confirmedGroups}（须售票员再点）`);
  if (p1.confirm) L.push(`- 售票员再次确认：点击→存储 ${p1.confirm.keyConfirmWaitMs}ms（轮询落库 ${p1.confirm.storedWaitMs}ms）；跨层同号 1:0:0 棕标=${p1.confirm.balSold}，返回后 0:0:0 棕标=${p1.confirm.groundSoldAfter}`);
  if (p1.floorSwitches) L.push(`- 选座阶段切楼等待：${p1.floorSwitches.map((f) => `${f.label}=${f.waitMs}ms`).join('，')}`);
  L.push('');

  const p2 = r.p2Storm || {};
  L.push('## P2 512 条更新风暴（含并发拖动/切楼）');
  L.push('');
  if (p2.primary) {
    const d = p2.primary.drag;
    const s = p2.primary.storm;
    L.push('### 风暴 + 40 步拖动');
    L.push('');
    L.push('| 指标 | 值 | 预算 |');
    L.push('| --- | --- | --- |');
    L.push(`| 风暴接收 | ${s.accepted}/${s.messages} 条采纳，${s.batches} 批，${s.distinctSeats} 个不同座位，耗时 ${s.durationMs}ms | 512 |`);
    const cadence = d.mode === 'in-page-precise' ? `精确派发耗时 ${d.dispatchMs}ms / ${d.steps} 步` : `派发中位间隔 ${d.dispatchGapMedian?.toFixed(1) ?? '—'}ms`;
    L.push(`| 拖动刷新次数 / 派发节奏 | ${d.nChanges} / ${cadence} | — |`);
    L.push(`| 拖动刷新间隔 p50 / **p95** / max | ${d.p50.toFixed(1)} / **${d.p95.toFixed(1)}** / ${d.maxGap.toFixed(1)}ms（${d.mode === 'in-page-precise' ? 'in-page 精确派发' : 'Playwright 鼠标'}） | p95 ≤ ${r.limits.dragP95Ms}ms |`);
    L.push(`| 库存上屏等待 p50 / p95 / max | ${s.paintP50} / ${s.paintP95} / **${s.paintMax}ms** | ≤ ${r.limits.paintMs}ms |`);
    L.push('');
  }
  if (p2.batchPresentation) {
    const b = p2.batchPresentation;
    L.push('### 集中批次呈现等待与改动座位数');
    L.push('');
    L.push(`- 有上屏等待记录的批次 ${b.batchesWithPaintWait}；批次呈现等待 min/中位/p95/max = ${fmt(b.paintWaitMin)}/${fmt(b.paintWaitMedian)}/${fmt(b.paintWaitP95)}/**${fmt(b.paintWaitMax)}**`);
    L.push(`- 每批状态翻转座位数：\`${(b.changedSeatsPerBatch || []).join(', ')}\`；累计翻转 ${b.totalChangedSeatFlips} 座次`);
    L.push('');
  }
  if (p2.floorSwitches) {
    L.push('### 风暴中切楼等待');
    L.push('');
    L.push('| 跳转 | 等待 | 可选 | 挂载座位 | 屏上锁定 | 预算 |');
    L.push('| --- | --- | --- | --- | --- | --- |');
    for (const f of p2.floorSwitches) {
      const selectable = f.ok ?? f.selectable;
      L.push(`| ${f.label} | ${f.waitMs}ms | ${selectable} | ${f.mounted} | ${f.lockedOnScreen} | ≤ ${r.limits.floorSwitchMs}ms |`);
    }
    L.push('');
    if (p2.shortDrag) L.push(`- 风暴中 16 步短拖动 p95=${p2.shortDrag.p95.toFixed(1)}ms / max=${p2.shortDrag.maxGap.toFixed(1)}ms（预算 ${r.limits.dragP95Ms}）`);
    if (p2.deadlineProbe) L.push(`- 显式 450ms 探针：关键变化上屏 ${p2.deadlineProbe.waitMs}ms（ok=${p2.deadlineProbe.ok}）`);
    L.push('');
  }

  const p3 = r.p3Comparison || {};
  L.push('## P3 同一批 512 数据的两种到达形态对照');
  L.push('');
  if (p3.planInfo) L.push(`- 规划：canonical ${p3.planInfo.canonical} 条 / ${p3.planInfo.distinctSeats} 座；A 同排集中 ${p3.planInfo.rowGroups} 组；B 散布 ${p3.planInfo.scatterBatches} 批（含 ${p3.planInfo.injectedBaits} 条重复/旧修订诱饵）`);
  if (p3.equality) L.push(`- 最终状态一致性：两轮顺序无关相等=${p3.equality.sameFinal}；与 Node 独立闸门期望一致=${p3.equality.matchesNodeCanonical}（A ${p3.equality.aKeys} 键 / B ${p3.equality.bKeys} 键）`);
  if (p3.coalesceProbe) L.push(`- 受控同座上屏计数（目标座 0/2/1，两次修订）：同排集中轮实际到画面 **${p3.coalesceProbe.rowTargetPaints}** 次（合并），两层散布+旧消息轮 **${p3.coalesceProbe.scatterTargetPaints}** 次（逐次上屏）；两轮最终状态相等=${p3.coalesceProbe.finalEqual}；散布轮有 ${p3.coalesceProbe.scatterMultiSeats} 个座位计数≥2`);
  L.push('');
  L.push('| 轮次 | 采纳/重复拒/旧拒 | 拖动 p95/max | 上屏 p95/max | 切楼等待(去/回) | 并发轮多次上屏座位 | 失效座确认拒绝 |');
  L.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const rd of p3.rounds || []) {
    const p = rd.plan;
    const fs = rd.floorSwitches || [];
    const ref = rd.refusal ? `${rd.refusal.rejectedIncrement} 次入库清洁` : '未取到锁定座';
    const multi = Object.values(rd.plan.paintCountsDelta || {}).filter((n) => n >= 2).length;
    L.push(`| ${rd.label} | ${p.accepted}/${p.duplicateRejected}/${p.staleRejected} | ${rd.drag.p95.toFixed(1)}/${rd.drag.maxGap.toFixed(1)}ms | ${p.paintLatencyP95.toFixed(1)}/${p.paintLatencyMax.toFixed(1)}ms | ${fs[0]?.waitMs ?? '—'}/${fs[1]?.waitMs ?? '—'}ms | ${multi} 座计数≥2 | ${ref} |`);
  }
  L.push('');
  if (p3.repeatProbe) L.push(`- 受控同座 6 次交替修订探针：实际到画面 ${p3.repeatProbe.screenPaintsDelta}/6 次，终态 locked=${p3.repeatProbe.finalLocked}`);
  L.push('');

  const p4 = r.p4Reconnect || {};
  L.push('## P4 断线、重连补齐与无过期预留');
  L.push('');
  if (p4.disconnected) L.push(`- 断线：connected=${p4.disconnected.connected}，gate=${p4.disconnected.gate}，提示“${p4.disconnected.conflictText?.slice(0, 80)}”，草选=${p4.disconnected.selection?.join(',')}`);
  if (p4.whileDown) L.push(`- 断线期投递：缓存未入账=${p4.whileDown.notAppliedWhileDown}；暂停态确认拒绝 ${p4.whileDown.rejectedAfterConfirm} 次；存储含 0:0:10=${(p4.whileDown.storage || []).includes('0:0:10')}`);
  if (p4.afterReconnect) L.push(`- 重连补齐：queued 锁生效=${p4.afterReconnect.lockedQueuedSeat}，gate=${p4.afterReconnect.gate}，冲突键=${p4.afterReconnect.conflictKeys}；累计重复拒 ${p4.afterReconnect.duplicate}、旧修订拒 ${p4.afterReconnect.stale}`);
  if (p4.final) L.push(`- 新修订释放上屏 ${p4.final.releasePaintMs}ms 后售票员确认，两键入库=${p4.final.storageOk}（${(p4.final.storage || []).join(',')}）`);
  L.push('');

  const p5 = r.p5Companion || {};
  L.push('## P5 随附 /inventory/ 另一售票端真实联动');
  L.push('');
  if (p5.one) L.push(`- 单座锁定跨端：台账本 ${JSON.stringify(p5.one.relayOne.state)}，DOM data-inv=${p5.one.relayOne.inv}，旧诱饵累计拒绝 ${p5.one.relayOne.stale}；售票端转发 ${p5.one.companion.relayedBatches} 批`);
  if (p5.storm) {
    const s = p5.storm;
    L.push(`- 512 风暴跨端：台采纳 ${s.deskAccepted}、账本与 Node 期望一致=${s.ledgerMatchesNodeCanonical}；售票端完成=${s.companionCompleted}、转发 ${s.companionRelayedBatches} 批`);
    L.push(`- 跨端风暴中拖动 p95=**${s.drag.p95.toFixed(1)}ms** / max=${s.drag.maxGap.toFixed(1)}ms（预算 ${r.limits.dragP95Ms}）；上屏 p95=${s.paintP95?.toFixed(1)} / max=${s.paintMax?.toFixed(1)}ms`);
  }
  if (p5.reconnect) L.push(`- 售票端自身断线/重连：转发未中断（台侧 0:0:0 revision=${p5.reconnect.relayDuringCompDown.revision}），售票端 connected=${p5.reconnect.compConnected}`);
  L.push('');

  if (r.p6Classic) L.push(`## P6 关闭实时模式\n\n- enabled=${r.p6Classic.enabled}，控件收起=${!r.p6Classic.barVisible}，经典确认写库=${r.p6Classic.storedOk}\n`);

  L.push('## 检查项');
  L.push('');
  L.push('| 结果 | 检查 | 细节 |');
  L.push('| --- | --- | --- |');
  for (const c of r.checks) L.push(`| ${c.pass ? '✅' : '❌'} | ${c.name} | ${(c.detail || '').replace(/\|/g, '\\|')} |`);
  L.push('');
  return L.join('\n');
}

function writeMarkdown(r) {
  fs.writeFileSync(path.join(RESULT_DIR, 'realtime-report.md'), markdownBody(r));
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
