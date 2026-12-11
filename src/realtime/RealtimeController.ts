/**
 * 实时库存控制器（单例）：把“消息来源 → 修订闸门账本 → React/DOM 呈现 → 确认校验”
 * 串成一条唯一路径，并向验收脚本暴露稳定的 `window.__REALTIME__` 自动化 API。
 *
 * 来源有两类，账本与闸门完全相同：
 *  1. 本地演练驱动器 SalesFeedSimulator（复刻随附 inventory/sales.js 的 one/storm/snapshot）；
 *  2. BroadcastChannel(`theatre-inventory-feed-v1`) 上的随附另一售票端 /inventory/ 页面。
 *
 * 断线语义：setConnected(false) 后到达的批次进入有序缓存、不进账本、确认被暂停；
 * 重连时先按序冲刷缓存（修订闸门保证乱序/旧消息仍被正确拒绝），再向来源请求快照补齐。
 */
import { InventoryStore, type BatchMetric } from './InventoryStore';
import { SalesFeedSimulator } from './SalesFeedSimulator';
import {
  buildComparisonPlans,
  expectedFinalLedger,
  type ComparisonPlans,
} from './scenarios';
import { describeSeat, normalizeUpdate, type RawInventoryUpdate } from './protocol';

const CHANNEL_NAME = 'theatre-inventory-feed-v1';

export interface ConfirmGate {
  mode: 'classic' | 'realtime';
  enabled: boolean;
  connected: boolean;
  canConfirm: boolean;
  paused: boolean;
  conflicts: Array<{ key: string; label: string }>;
  reason?: string;
}

export interface PlanRunReport {
  label: string;
  batches: number;
  messages: number;
  accepted: number;
  duplicateRejected: number;
  staleRejected: number;
  durationMs: number;
  finalLedger: Record<string, { revision: number; locked: boolean }>;
  expectedLedger: Record<string, { revision: number; locked: boolean }>;
  ledgerMatchesExpected: boolean;
  paintCountsDelta: Record<string, number>;
  paintLatencySamples: number;
  paintLatencyP50: number;
  paintLatencyP95: number;
  paintLatencyMax: number;
}

export interface StormReport {
  durationMs: number;
  batches: number;
  messages: number;
  accepted: number;
  duplicateRejected: number;
  staleRejected: number;
  changedSeatsPerBatch: number[];
  paintWaitPerBatch: Array<{ seq: number; paintWaitMs?: number; changedSeats: number }>;
  paintLatencyP50: number;
  paintLatencyP95: number;
  paintLatencyMax: number;
  distinctSeats: number;
  plans: ComparisonPlans;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const nextFrames = (n = 2) =>
  new Promise<void>((resolve) => {
    let left = n;
    const tick = () => {
      left -= 1;
      if (left <= 0) resolve();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return sorted[idx];
}

class RealtimeController {
  readonly store = new InventoryStore();
  readonly sim = new SalesFeedSimulator();

  enabled = false;
  connected = true;
  source: 'local' | 'relay' = 'local';
  /** App 每渲染同步一次当前草选键，用于判断批次是否触及选中组（决定是否唤醒 UI）。 */
  selectionKeys: readonly string[] = [];

  private uiVersion = 0;
  private uiListeners = new Set<() => void>();
  private bc: BroadcastChannel | null = null;
  /** 断线期间到达的批次（有序缓存）。 */
  private queuedBatches: RawInventoryUpdate[][] = [];
  private stormDone: (() => void) | null = null;

  constructor() {
    this.sim.onBatch = (batch) => {
      this.ingest(batch, 'local-sim');
      if (batch.length === 0 && this.stormDone) {
        const done = this.stormDone;
        this.stormDone = null;
        // 等最后一批的 React 提交与布局效果把逐座上屏时间回填到批次指标后再结算。
        void (async () => {
          await sleep(120);
          await nextFrames(3);
          done();
        })();
      }
    };
  }

  // ---- React 粗粒度订阅（仅模式/连接/选中组冲突变化时唤醒 App） ----
  uiSubscribe = (listener: () => void): (() => void) => {
    this.uiListeners.add(listener);
    return () => this.uiListeners.delete(listener);
  };

  getUiVersion = (): number => this.uiVersion;

  private bumpUi(): void {
    this.uiVersion += 1;
    this.uiListeners.forEach((l) => l());
  }

  setSelectionKeys(keys: readonly string[]): void {
    this.selectionKeys = keys;
  }

  // ---- 模式开关 ----
  enable(): void {
    if (this.enabled) return;
    this.enabled = true;
    this.connected = true;
    this.source = 'local';
    this.openRelay();
    this.bumpUi();
  }

  disable(): void {
    if (!this.enabled) return;
    this.enabled = false;
    this.sim.stop();
    this.closeRelay();
    this.queuedBatches = [];
    this.bumpUi();
  }

  /** 断线/重连按钮与验收 API 共用。 */
  setConnected(next: boolean): void {
    if (!this.enabled || this.connected === next) return;
    this.connected = next;
    if (next) {
      // 重连补齐：先有序冲刷断线缓存（闸门逐座判修订），再请求来源全量快照。
      const queued = this.queuedBatches;
      this.queuedBatches = [];
      for (const batch of queued) this.store.receiveBatch(batch, { source: 'reconnect-queue' });
      if (this.source === 'relay' && this.bc) {
        try {
          this.bc.postMessage({ kind: 'snapshot-request' });
        } catch {
          /* 通道不可用时仅靠缓存补齐 */
        }
      } else {
        this.sim.snapshot();
      }
    }
    this.bumpUi();
  }

  // ---- BroadcastChannel 另一售票端 ----
  private openRelay(): void {
    if (typeof BroadcastChannel === 'undefined') return;
    try {
      this.bc = new BroadcastChannel(CHANNEL_NAME);
      this.bc.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as
          | { kind?: string; batch?: RawInventoryUpdate[] }
          | null;
        if (!msg || typeof msg !== 'object' || !Array.isArray(msg.batch)) return;
        if (msg.kind === 'inventory-batch' || msg.kind === 'inventory-snapshot') {
          this.ingest(msg.batch, msg.kind === 'inventory-snapshot' ? 'companion-snapshot' : 'companion');
        }
      };
    } catch {
      this.bc = null;
    }
  }

  private closeRelay(): void {
    try {
      this.bc?.close();
    } catch {
      /* noop */
    }
    this.bc = null;
  }

  /** 供 /inventory 售票端页面探测通道名（仅文档/调试用）。 */
  readonly channelName = CHANNEL_NAME;

  // ---- 消息入口（所有来源唯一路径） ----
  /** 外部/验收脚本直接投递一批原始更新（走同一闸门与断线缓存语义）。 */
  feed(batch: RawInventoryUpdate[], source = 'harness'): ReturnType<InventoryStore['receiveBatch']> {
    return this.ingest(batch, source);
  }

  private ingest(batch: RawInventoryUpdate[], source: string) {
    if (!this.enabled) {
      // 模式未开启时不接收实时库存（经典核对台行为不受影响）。
      return this.store.receiveBatch([], { source });
    }
    if (!this.connected) {
      this.queuedBatches.push(batch);
      return {
        total: batch.length,
        accepted: 0,
        rejected: { duplicate: 0, stale: 0, bad: 0 },
        touchedKeys: [],
        updatedKeys: [],
        changedKeys: [],
        applied: [],
        rejectedItems: [],
        receivedAt: performance.now(),
        appliedAt: performance.now(),
      };
    }
    const result = this.store.receiveBatch(batch, { source });
    if (batch.some((u) => this.updateTouchesSelection(u))) this.bumpUi();
    return result;
  }

  private updateTouchesSelection(u: RawInventoryUpdate): boolean {
    if (this.selectionKeys.length === 0) return false;
    const norm = normalizeUpdate(u, 0);
    return norm !== null && this.selectionKeys.includes(norm.key);
  }

  // ---- 确认前的现行库存校验（UI 门控与 reserve 处理器共用） ----
  evaluateSelection(keys: readonly string[]): ConfirmGate {
    if (!this.enabled) {
      return { mode: 'classic', enabled: false, connected: true, canConfirm: keys.length > 0, paused: false, conflicts: [] };
    }
    if (!this.connected) {
      return {
        mode: 'realtime',
        enabled: true,
        connected: false,
        canConfirm: false,
        paused: true,
        conflicts: [],
        reason: '断线待核：草选已保留，重连补齐现行库存后才能确认。',
      };
    }
    const conflicts = keys
      .filter((k) => this.store.isLocked(k))
      .map((k) => ({ key: k, label: describeSeat(k) }));
    return {
      mode: 'realtime',
      enabled: true,
      connected: true,
      canConfirm: keys.length > 0 && conflicts.length === 0,
      paused: false,
      conflicts,
      reason:
        conflicts.length > 0
          ? `选中组内 ${conflicts.length} 席被网络锁定：${conflicts.map((c) => c.label).join('；')}。整组确认已阻止，冲突解除后仍需售票员再次点击确认。`
          : undefined,
    };
  }

  // ---- 演练场景 ----
  /** 点击“单座锁定”按钮的等价驱动（含 65ms 迟到 rev=0 诱饵）。 */
  async runOneDrill(): Promise<{ waitedMs: number }> {
    this.sim.one();
    await sleep(150);
    return { waitedMs: 150 };
  }

  /** 运行完整 512 条风暴（精确复刻附件时序），结束后返回汇总与对照规划。 */
  runStorm(): Promise<StormReport> {
    return new Promise<StormReport>((resolve) => {
      const seqStart = this.store.metrics.batches.length;
      const latStart = this.store.metrics.paintLatencies.length;
      const t0 = performance.now();
      this.stormDone = () => {
        const durationMs = performance.now() - t0;
        const batches = this.store.metrics.batches.slice(seqStart);
        const lats = this.store.metrics.paintLatencies.slice(latStart);
        const plans = buildComparisonPlans(this.sim.stormBatches);
        resolve({
          durationMs,
          batches: batches.length,
          messages: this.sim.flatStorm().length,
          accepted: batches.reduce((a, b) => a + b.accepted, 0),
          duplicateRejected: batches.reduce((a, b) => a + b.rejectedDuplicate, 0),
          staleRejected: batches.reduce((a, b) => a + b.rejectedStale, 0),
          changedSeatsPerBatch: batches.map((b) => b.changedSeats),
          paintWaitPerBatch: batches.map((b) => ({ seq: b.seq, paintWaitMs: b.paintWaitMs, changedSeats: b.changedSeats })),
          paintLatencyP50: percentile([...lats].sort((a, b) => a - b), 0.5),
          paintLatencyP95: percentile([...lats].sort((a, b) => a - b), 0.95),
          paintLatencyMax: lats.length ? Math.max(...lats) : 0,
          distinctSeats: plans.distinctSeats,
          plans,
        });
      };
      const started = this.sim.storm();
      if (!started) {
        this.stormDone = null;
        // 已有风暴在跑：直接用当前已收集数据结算。
        const batches = this.store.metrics.batches.slice(seqStart);
        resolve({
          durationMs: 0,
          batches: batches.length,
          messages: this.sim.flatStorm().length,
          accepted: batches.reduce((a, b) => a + b.accepted, 0),
          duplicateRejected: 0,
          staleRejected: 0,
          changedSeatsPerBatch: batches.map((b) => b.changedSeats),
          paintWaitPerBatch: batches.map((b) => ({ seq: b.seq, paintWaitMs: b.paintWaitMs, changedSeats: b.changedSeats })),
          paintLatencyP50: 0,
          paintLatencyP95: 0,
          paintLatencyMax: 0,
          distinctSeats: new Set(this.sim.flatStorm().map((u) => u.id)).size,
          plans: buildComparisonPlans(this.sim.stormBatches),
        });
      }
    });
  }

  /** 取得最近一次风暴的两套对照规划（同一批 512 数据）。 */
  getStormPlans(): ComparisonPlans | null {
    return this.sim.flatStorm().length === 512 ? buildComparisonPlans(this.sim.stormBatches) : null;
  }

  /**
   * 按指定到达形态投递一批规划数据；先重置账本并等两帧建立空画面基线，
   * 再按 gapMs 节奏投递（让逐座上屏计数真实发生），最后等待画面提交并汇总。
   */
  async applyPlan(label: string, batches: RawInventoryUpdate[][], gapMs = 24): Promise<PlanRunReport> {
    this.store.reset();
    await nextFrames(2);
    const paintStart = { ...this.store.metrics.screenPaints };
    const t0 = performance.now();
    for (const batch of batches) {
      this.feed(batch, `plan:${label}`);
      if (gapMs > 0) await sleep(gapMs);
    }
    await nextFrames(3);
    const durationMs = performance.now() - t0;
    const ledger = this.store.snapshotLedger();
    const expected = expectedFinalLedger(batches.flat());
    const paintCountsDelta: Record<string, number> = {};
    for (const [k, v] of Object.entries(this.store.metrics.screenPaints)) {
      const d = v - (paintStart[k] ?? 0);
      if (d > 0) paintCountsDelta[k] = d;
    }
    const lats = [...this.store.metrics.paintLatencies].sort((a, b) => a - b);
    return {
      label,
      batches: batches.length,
      messages: batches.flat().length,
      accepted: this.store.metrics.acceptedTotal,
      duplicateRejected: this.store.metrics.duplicateTotal,
      staleRejected: this.store.metrics.staleTotal,
      durationMs,
      finalLedger: ledger,
      expectedLedger: expected,
      ledgerMatchesExpected: JSON.stringify(ledger) === JSON.stringify(expected),
      paintCountsDelta,
      paintLatencySamples: lats.length,
      paintLatencyP50: percentile(lats, 0.5),
      paintLatencyP95: percentile(lats, 0.95),
      paintLatencyMax: lats.length ? lats[lats.length - 1] : 0,
    };
  }

  /** 轮询某个已挂载座位的 data-inv 投影，返回“接收调用后→画面可确认”的等待。 */
  async waitForSeatPaint(
    key: string,
    state: 'locked' | 'open',
    timeoutMs = 2000,
  ): Promise<{ ok: boolean; waitMs: number; state: string | null; cls: string }> {
    const t0 = performance.now();
    let last: { state: string | null; cls: string } = { state: null, cls: '' };
    while (performance.now() - t0 < timeoutMs) {
      const el = document.querySelector<HTMLElement>(`[data-seat="${key}"]`);
      if (el) {
        last = { state: el.dataset.inv ?? 'none', cls: el.className };
        if (last.state === state) {
          return { ok: true, waitMs: Math.round(performance.now() - t0), ...last };
        }
      }
      await sleep(4);
    }
    return { ok: false, waitMs: Math.round(performance.now() - t0), ...last };
  }

  /** 验收用：当前指标的可序列化摘要。 */
  metricsSummary() {
    const lats = [...this.store.metrics.paintLatencies].sort((a, b) => a - b);
    return {
      enabled: this.enabled,
      connected: this.connected,
      seats: this.store.seats.size,
      messagesTotal: this.store.metrics.messagesTotal,
      acceptedTotal: this.store.metrics.acceptedTotal,
      duplicateTotal: this.store.metrics.duplicateTotal,
      staleTotal: this.store.metrics.staleTotal,
      badTotal: this.store.metrics.badTotal,
      rejectedConfirms: this.store.metrics.rejectedConfirms,
      confirmedGroups: this.store.metrics.confirmedGroups,
      batches: this.store.metrics.batches as BatchMetric[],
      paintLatencyP50: percentile(lats, 0.5),
      paintLatencyP95: percentile(lats, 0.95),
      paintLatencyMax: lats.length ? lats[lats.length - 1] : 0,
      screenPaints: { ...this.store.metrics.screenPaints },
    };
  }
}

export const realtime = new RealtimeController();

declare global {
  interface Window {
    __REALTIME__?: RealtimeController;
  }
}

if (typeof window !== 'undefined') {
  window.__REALTIME__ = realtime;
}
