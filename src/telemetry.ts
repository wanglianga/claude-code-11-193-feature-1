/**
 * 轻量运行遥测：供随仓库附带的 Playwright 验收脚本读取真实落点、
 * 渲染座位数与跳转等待，不参与任何业务逻辑。
 */
import {
  AISLE_AFTER_COL,
  AISLE_GAP,
  ANCHOR_COL,
  ANCHOR_ROW,
  COLS,
  PITCH,
  ROWS,
  WHEELCHAIR,
  contentHeight,
  contentWidth,
  xOf,
  yOf,
  type Level,
} from './model/theatre';

export interface MapLiveStats {
  level: Level;
  scrollX: number;
  scrollY: number;
  viewW: number;
  viewH: number;
  c0: number;
  r0: number;
  c1: number;
  r1: number;
  rendered: number;
  fullyVisible: number;
  extraPrepared: number;
}

export interface JumpRecord {
  seq: number;
  kind: 'floor' | 'button' | 'keyboard' | 'row-jump' | 'drag';
  level: Level;
  targetKey?: string;
  at: number;
  rendered: number;
  fullyVisible: number;
  extraPrepared: number;
  waitMs?: number;
}

class DeskTelemetry {
  stats: MapLiveStats = {
    level: 0,
    scrollX: 0,
    scrollY: 0,
    viewW: 690,
    viewH: 414,
    c0: 0,
    r0: 0,
    c1: 0,
    r1: 0,
    rendered: 0,
    fullyVisible: 0,
    extraPrepared: 0,
  };

  jumps: JumpRecord[] = [];
  private seq = 0;

  updateStats(patch: Partial<MapLiveStats>): void {
    this.stats = { ...this.stats, ...patch };
  }

  recordJump(rec: Omit<JumpRecord, 'seq' | 'at'>): JumpRecord {
    const full: JumpRecord = { ...rec, seq: (this.seq += 1), at: performance.now() };
    this.jumps.push(full);
    if (this.jumps.length > 300) this.jumps.shift();
    return full;
  }

  resetJumps(): void {
    this.jumps = [];
    this.seq = 0;
  }

  geometry = {
    PITCH,
    AISLE_GAP,
    ANCHOR_COL,
    ANCHOR_ROW,
    ROWS,
    COLS,
    totalSeats: ROWS * COLS * 2,
    AISLE_AFTER_COL,
    WHEELCHAIR,
    xOf,
    yOf,
    contentWidth,
    contentHeight,
  };
}

export const telemetry = new DeskTelemetry();

export interface SeatDeskApi {
  telemetry: DeskTelemetry;
  /** 实时库存控制器（仅在接入实时模式后有消息流；始终存在）。 */
  realtime?: unknown;
  getReserved: () => string[];
  getSelection: () => string[];
  getFocus: () => { level: Level; row: number; col: number };
  /** 与点击“确认预留”完全相同的入口（含实时库存失效座位拒绝逻辑）。 */
  reserve?: () => void;
}

declare global {
  interface Window {
    __SEAT_DESK__?: SeatDeskApi;
  }
}
