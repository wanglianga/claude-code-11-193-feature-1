// 实时库存 · 另一售票端（在题目随附 inventory/app.js 基础上增加同源 BroadcastChannel 转发
// 与两种对照到达形态；原有按钮、worker 协议、window.inventoryState() 契约保持不变）。
const $ = id => document.getElementById(id);
const room = $('map');
const layer = document.createElement('div');
layer.className = 'layer';
room.append(layer);

const ledger = new Map();
const nodes = new Map();
const selected = new Set();
const feed = new Worker('./sales.js');
let connected = true;
let level = 0;
let offset = 0;
let allocated = 0;
let receivedAt = 0;
let shownAt = 0;
let updateDelay = 0;
let windowStart = null;
let pointer = null;
let completedStorm = 0;
let relayedBatches = 0;
let relayedMessages = 0;

const CHANNEL = 'theatre-inventory-feed-v1';
let bc = null;
try {
  bc = new BroadcastChannel(CHANNEL);
  bc.onmessage = (ev) => {
    const msg = ev.data;
    if (msg && msg.kind === 'snapshot-request') {
      // 座席台重连后请求全量补齐：让原始 worker 重发 latest 快照，onmessage 会转发。
      feed.postMessage('snapshot');
    }
  };
} catch (e) {
  bc = null;
  const out = $('relay-status');
  if (out) { out.textContent = '转发通道不可用：' + e; out.className = 'relay off'; }
}

function relayBatch(batch) {
  if (!bc) return;
  try {
    bc.postMessage({ kind: 'inventory-batch', batch, at: Date.now() });
    relayedBatches += 1;
    relayedMessages += batch.length;
    const out = $('relay-status');
    if (out) out.textContent = `转发通道：已转发 ${relayedBatches} 批 / ${relayedMessages} 条到同站座席台（${CHANNEL}）`;
  } catch (e) {
    const out = $('relay-status');
    if (out) { out.textContent = '转发失败：' + e; out.className = 'relay off'; }
  }
}

const idAt = (floor, row, col) => `${floor}/${row}/${col}`;
const state = id => ledger.get(id)?.sold === true;
function allows(event) {
  return true;
}

function render() {
  const fragment = document.createDocumentFragment();
  nodes.clear();
  for (let row = 1; row <= 38; row++) {
    for (let col = 1; col <= 120; col++) {
      const id = idAt(level, row, col);
      const button = document.createElement('button');
      button.dataset.seat = id;
      button.className = 'seat';
      button.style.left = ((col - 1) * 24) + 'px';
      button.style.top = ((row - 1) * 23) + 'px';
      button.textContent = `R${row}-${col}`;
      fragment.append(button);
      nodes.set(id, button);
      paint(id);
    }
  }
  allocated += nodes.size;
  layer.replaceChildren(fragment);
  shownAt = performance.now();
}

function paint(id) {
  const node = nodes.get(id);
  if (!node) return;
  node.classList.toggle('sold', state(id));
  node.classList.toggle('hot', selected.has(id));
  node.setAttribute('aria-pressed', selected.has(id));
}

function details() {
  const conflicts = [...selected].filter(state);
  $('confirm').disabled = !connected || !selected.size || conflicts.length > 0;
  $('status').textContent = connected ? conflicts.length ? `不可确认 ${conflicts.join(' ')}` : `已选 ${[...selected].join(' ')}` : '断线待核';
}

function receive(batch) {
  receivedAt = performance.now();
  const started = receivedAt;
  for (const event of batch) {
    if (allows(event)) ledger.set(event.id, event);
  }
  render();
  details();
  if (batch.length) requestAnimationFrame(t => { updateDelay = Math.max(updateDelay, t - started); });
}

// worker 的每一批：先无条件转发给座席台（售票源视角），再按本端断线开关更新本页简图。
feed.onmessage = ({ data }) => {
  if (!data.length) completedStorm++;
  relayBatch(data);
  if (connected) receive(data);
};
$('one').onclick = () => feed.postMessage('one');
$('storm').onclick = () => feed.postMessage('storm');
$('floor').onclick = () => { level = 1 - level; render(); details(); };
$('disconnect').onclick = () => { connected = false; details(); };
$('connect').onclick = () => { connected = true; feed.postMessage('snapshot'); details(); };
$('confirm').onclick = () => {
  if ($('confirm').disabled) return;
  $('receipt').textContent = [...selected].join(' ');
  for (const id of selected) ledger.set(id, { id, sold: true, revision: ledger.get(id)?.revision ?? 0 });
  selected.clear();
  render();
  details();
};
room.onclick = event => {
  const id = event.target.dataset.seat;
  if (!id || state(id)) return;
  if (selected.has(id)) selected.delete(id); else selected.add(id);
  paint(id);
  details();
};
room.onpointerdown = event => { pointer = { x: event.clientX, offset }; };
room.onpointermove = event => {
  if (!pointer || event.buttons !== 1) return;
  offset = Math.max(0, Math.min(2184, pointer.offset + pointer.x - event.clientX));
  layer.style.transform = `translateX(${-offset}px)`;
};
room.onpointerup = () => { pointer = null; };

// ---------- 同一批 512 数据的两种到达形态（对照实验，与座席台 scenarios.ts 同算法） ----------

/** 复刻 sales.js storm 的确定性 512 条（含逐座修订链），返回 32 个原始批次。 */
function buildCanonicalStormBatches() {
  const latest = new Map();
  const batches = [];
  let index = 0;
  for (let b = 0; b < 32; b++) {
    const batch = [];
    for (let i = 0; i < 16; i++, index++) {
      const row = 2 + (index % 13);
      const col = 1 + ((index * 7) % 17);
      const id = `${index % 2}/${row}/${col}`;
      const revision = (latest.get(id)?.revision ?? 0) + 1;
      const update = { id, revision, sold: index % 3 !== 0 };
      latest.set(id, update);
      batch.push(update);
    }
    batches.push(batch);
  }
  return batches;
}

function deliverScenarioBatches(batches, gapMs) {
  return new Promise(resolve => {
    let i = 0;
    const timer = setInterval(() => {
      const batch = batches[i];
      relayBatch(batch);
      if (connected) receive(batch);
      i += 1;
      if (i >= batches.length) { clearInterval(timer); resolve(); }
    }, gapMs);
  });
}

function rowConcentratedPlan(canonical) {
  const groups = new Map();
  for (const u of canonical.flat()) {
    const m = /^([01])\/(\d{1,2})\//.exec(u.id);
    const gk = `${m[1]}/${m[2]}`;
    if (!groups.has(gk)) groups.set(gk, []);
    groups.get(gk).push(u);
  }
  return [...groups.keys()].sort((a, b) => {
    const [f1, r1] = a.split('/').map(Number);
    const [f2, r2] = b.split('/').map(Number);
    return f1 - f2 || r1 - r2;
  }).map(k => groups.get(k));
}

function scatterStalePlan(canonicalBatches) {
  const plan = canonicalBatches.map(b => [...b]);
  const lure = [];
  for (const u of canonicalBatches.flat()) {
    if (u.id && !lure.includes(u.id) && lure.length < 2) lure.push(u.id);
  }
  const extras = [];
  canonicalBatches.forEach((batch, bi) => {
    if (bi % 4 !== 3 || !batch.length) return;
    const bait = [{ ...batch[0] }]; // 重发本批首条 → 重复消息
    for (const id of lure) bait.push({ id, revision: 0, sold: false }); // 迟到旧修订诱饵
    extras.push({ at: bi + 1, batch: bait });
  });
  for (let i = extras.length - 1; i >= 0; i--) plan.splice(extras[i].at, 0, extras[i].batch);
  return plan;
}

let scenarioBusy = false;
$('storm-row').onclick = async () => {
  if (scenarioBusy) return;
  scenarioBusy = true;
  $('storm-row').disabled = true;
  try {
    const canonical = buildCanonicalStormBatches();
    await deliverScenarioBatches(rowConcentratedPlan(canonical), 24);
  } finally {
    scenarioBusy = false;
    $('storm-row').disabled = false;
  }
};
$('storm-scatter').onclick = async () => {
  if (scenarioBusy) return;
  scenarioBusy = true;
  $('storm-scatter').disabled = true;
  try {
    const canonical = buildCanonicalStormBatches();
    await deliverScenarioBatches(scatterStalePlan(canonical), 24);
  } finally {
    scenarioBusy = false;
    $('storm-scatter').disabled = false;
  }
};

window.inventoryState = () => ({
  level, offset, allocated, receivedAt, shownAt, updateDelay, connected, completedStorm,
  relayedBatches, relayedMessages,
  selected: [...selected],
  first: [...ledger.values()].filter(seat => seat.id === '0/1/1' || seat.id === '1/1/1'),
  batchKeys: [...ledger.keys()].filter(id => id.split('/')[1] !== '1').length,
  active: !$('confirm').disabled,
  relayChannel: CHANNEL,
});
render();
details();
