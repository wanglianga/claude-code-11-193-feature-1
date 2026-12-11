import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import {
  AISLE_AFTER_COL,
  ANCHOR_COL,
  ANCHOR_ROW,
  COLS,
  PITCH,
  ROWS,
  contentHeight,
  contentWidth,
  seatKey,
  seatKind,
  xOf,
  yOf,
  type Level,
  type SeatKind,
} from '../model/theatre';
import { telemetry } from '../telemetry';
import { realtime } from '../realtime/RealtimeController';

export interface SeatMapHandle {
  /** 把目标座移动到锚点位置（按钮/排跳转使用），并更新焦点坐标。 */
  jumpTo: (row: number, col: number, kind?: 'button' | 'row-jump') => void;
}

interface SeatMapProps {
  level: Level;
  focus: { row: number; col: number };
  selection: readonly string[];
  reserved: ReadonlySet<string>;
  windowReadoutRef: RefObject<HTMLParagraphElement | null>;
  onFocus: (focus: { row: number; col: number }) => void;
  onSeatSelect: (row: number, col: number) => void;
}

interface ViewRange {
  c0: number;
  r0: number;
  c1: number;
  r1: number;
}

interface DragSession {
  id: number;
  startX: number;
  startY: number;
  originX: number;
  originY: number;
  moved: boolean;
}

const OVERSCAN_CELLS = 2;
const DRAG_WINDOW_COMMIT_MS = 80;
const TAP_SLOP_PX = 5;
const KEY_VISIBLE_MARGIN = 6;

const clamp = (v: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, v));

function computeRange(level: Level, x: number, y: number, w: number, h: number): ViewRange {
  const pad = OVERSCAN_CELLS * PITCH;
  let c0 = 0;
  while (c0 < COLS && xOf(level, c0) + PITCH < x - pad) c0 += 1;
  let c1 = COLS - 1;
  while (c1 > 0 && xOf(level, c1) > x + w + pad) c1 -= 1;
  const r0 = clamp(Math.floor((y - pad) / PITCH), 0, ROWS - 1);
  const r1 = clamp(Math.ceil((y + h + pad) / PITCH) - 1, 0, ROWS - 1);
  return { c0, r0, c1, r1 };
}

interface SeatButtonProps {
  keyId: string;
  level: Level;
  row: number;
  col: number;
  kind: SeatKind;
  left: number;
  top: number;
  className: string;
  label: string;
  pressed: boolean;
  /** 实时库存投影：'locked'=网络锁定 'open'=可售（有修订记录） 'none'=无库存消息。 */
  invState: 'locked' | 'open' | 'none';
  /** 草选组内被实时库存锁定的冲突座。 */
  conflict: boolean;
  title?: string;
  onSelect: (row: number, col: number) => void;
}

/**
 * 单个座位按钮。React.memo 保证拖动期间只有视口窗口变化时才挂载/卸载边缘座位，
 * 已存在的座位节点不参与重渲染（拖动位移直接写 layer transform，不走 React）。
 * 实时库存批次到达时，只有 invState/conflict 等原始 props 变化的座位会真正重渲染。
 */
const SeatButton = memo(function SeatButton(props: SeatButtonProps) {
  const { keyId, level, row, col, kind, left, top, className, label, pressed, invState, conflict, title, onSelect } = props;
  return (
    <button
      type="button"
      data-seat={keyId}
      data-level={level}
      data-row={row}
      data-col={col}
      data-kind={kind}
      data-inv={invState}
      data-conflict={conflict ? 'true' : undefined}
      className={className}
      style={{ left, top }}
      aria-label={label}
      aria-pressed={pressed}
      title={title}
      tabIndex={-1}
      onClick={() => onSelect(row, col)}
    >
      {kind === 'wheel' ? 'W' : col + 1}
    </button>
  );
});

export const SeatMap = forwardRef<SeatMapHandle, SeatMapProps>(function SeatMap(
  { level, focus, selection, reserved, windowReadoutRef, onFocus, onSeatSelect },
  ref,
) {
  const mapRef = useRef<HTMLDivElement | null>(null);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef({ x: 0, y: 0 });
  const sizeRef = useRef({ w: 690, h: 414 });
  const levelRef = useRef<Level>(level);
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  const onSeatSelectRef = useRef(onSeatSelect);
  onSeatSelectRef.current = onSeatSelect;
  const dragRef = useRef<DragSession | null>(null);
  // 拖动期间位移每事件直接写 transform；虚拟窗口（挂载哪些座位）按 80ms 节流提交，
  // 松手时立即提交。overscan=2 格足以覆盖一个节流窗口内的位移，边缘不会露空。
  const commitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressClickUntilRef = useRef(0);
  const firstFocusEffect = useRef(true);

  const [range, setRange] = useState<ViewRange>({ c0: 0, r0: 0, c1: 31, r1: 19 });

  // 实时库存账本版本：每批消息经修订闸门应用后自增，驱动座位 data-inv / 锁定样式投影。
  // 拖动位移仍直写 transform，不经过 React；这里的重渲染只影响库存属性变化的座位。
  const invVersion = useSyncExternalStore(realtime.store.subscribe, realtime.store.getVersion);

  const applyTransform = useCallback(() => {
    const layer = layerRef.current;
    if (layer) {
      layer.style.transform = `translate3d(${-scrollRef.current.x}px, ${-scrollRef.current.y}px, 0)`;
    }
  }, []);

  const syncReadout = useCallback(() => {
    const p = windowReadoutRef.current;
    if (p) {
      // 与基线 #window 的 “横向格数 · 纵向格数” 语义一致（按节距换算的滚动量）。
      p.textContent = `${Math.round(scrollRef.current.x / PITCH)} · ${Math.round(
        scrollRef.current.y / PITCH,
      )}`;
    }
  }, [windowReadoutRef]);

  const commitView = useCallback(() => {
    const { x, y } = scrollRef.current;
    const { w, h } = sizeRef.current;
    const lvl = levelRef.current;
    const next = computeRange(lvl, x, y, w, h);
    setRange((prev) =>
      prev.c0 === next.c0 && prev.r0 === next.r0 && prev.c1 === next.c1 && prev.r1 === next.r1
        ? prev
        : next,
    );
    // 座位数全部由几何关系推导，避免每次拖动帧对数百按钮调用 getBoundingClientRect 强制布局。
    let fullyCols = 0;
    for (let c = next.c0; c <= next.c1; c += 1) {
      if (xOf(lvl, c) >= x - 0.5 && xOf(lvl, c) + PITCH <= x + w + 0.5) fullyCols += 1;
    }
    let fullyRows = 0;
    for (let r = next.r0; r <= next.r1; r += 1) {
      if (yOf(r) >= y - 0.5 && yOf(r) + PITCH <= y + h + 0.5) fullyRows += 1;
    }
    const rendered = (next.c1 - next.c0 + 1) * (next.r1 - next.r0 + 1);
    const fullyVisible = fullyCols * fullyRows;
    telemetry.updateStats({
      level: lvl,
      scrollX: x,
      scrollY: y,
      viewW: w,
      viewH: h,
      ...next,
      rendered,
      fullyVisible,
      extraPrepared: rendered - fullyVisible,
    });
    syncReadout();
  }, [syncReadout]);

  const scheduleRangeUpdate = useCallback(() => {
    if (commitTimerRef.current !== null) return;
    commitTimerRef.current = setTimeout(() => {
      commitTimerRef.current = null;
      commitView();
    }, DRAG_WINDOW_COMMIT_MS);
  }, [commitView]);

  /** 统一的视口定位：anchor = 按钮/排跳转（目标位于左 4 格、上 2 格）；ensure = 键盘逐座（仅在出界时最小滚动）。 */
  const navigateTo = useCallback(
    (row: number, col: number, mode: 'anchor' | 'ensure', kind: 'button' | 'keyboard' | 'row-jump') => {
      const lvl = levelRef.current;
      const { w, h } = sizeRef.current;
      const sx = xOf(lvl, col);
      const sy = yOf(row);
      let nx: number;
      let ny: number;
      if (mode === 'anchor') {
        nx = sx - ANCHOR_COL * PITCH;
        ny = sy - ANCHOR_ROW * PITCH;
      } else {
        nx = scrollRef.current.x;
        ny = scrollRef.current.y;
        if (sx < nx + KEY_VISIBLE_MARGIN) nx = sx - KEY_VISIBLE_MARGIN;
        else if (sx + PITCH > nx + w - KEY_VISIBLE_MARGIN) nx = sx + PITCH - w + KEY_VISIBLE_MARGIN;
        if (sy < ny + KEY_VISIBLE_MARGIN) ny = sy - KEY_VISIBLE_MARGIN;
        else if (sy + PITCH > ny + h - KEY_VISIBLE_MARGIN) ny = sy + PITCH - h + KEY_VISIBLE_MARGIN;
      }
      const maxX = Math.max(0, contentWidth(lvl) - w);
      const maxY = Math.max(0, contentHeight - h);
      scrollRef.current = { x: clamp(nx, 0, maxX), y: clamp(ny, 0, maxY) };
      applyTransform();
      commitView();
      onFocusRef.current({ row, col });
      telemetry.recordJump({
        kind,
        level: lvl,
        targetKey: seatKey(lvl, row, col),
        rendered: layerRef.current?.querySelectorAll('[data-seat]').length ?? 0,
        fullyVisible: 0,
        extraPrepared: 0,
      });
    },
    [applyTransform, commitView],
  );

  useImperativeHandle(
    ref,
    () => ({
      jumpTo: (row, col, kind = 'button') => navigateTo(row, col, 'anchor', kind),
    }),
    [navigateTo],
  );

  // 切楼：原子切换到新楼层并把视口归零（两层过道几何不同，杜绝沿用上一层位移/命中）。
  useLayoutEffect(() => {
    levelRef.current = level;
    scrollRef.current = { x: 0, y: 0 };
    applyTransform();
    commitView();
  }, [level, applyTransform, commitView]);

  // 原生拖拽：位移直接写 transform（每帧一次 rAF 合并窗口计算），拖动期间不触发座位树 React 渲染。
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const s = scrollRef.current;
      dragRef.current = {
        id: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        originX: s.x,
        originY: s.y,
        moved: false,
      };
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerEnd);
      window.addEventListener('pointercancel', onPointerEnd);
    };

    const onPointerMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.id) return;
      const dx = e.clientX - d.startX;
      const dy = e.clientY - d.startY;
      if (!d.moved && Math.hypot(dx, dy) < TAP_SLOP_PX) return;
      d.moved = true;
      const lvl = levelRef.current;
      const { w, h } = sizeRef.current;
      const maxX = Math.max(0, contentWidth(lvl) - w);
      const maxY = Math.max(0, contentHeight - h);
      scrollRef.current = {
        x: clamp(d.originX - dx, 0, maxX),
        y: clamp(d.originY - dy, 0, maxY),
      };
      applyTransform();
      syncReadout();
      scheduleRangeUpdate();
    };

    const onPointerEnd = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.id) return;
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerEnd);
      window.removeEventListener('pointercancel', onPointerEnd);
      dragRef.current = null;
      if (commitTimerRef.current !== null) {
        clearTimeout(commitTimerRef.current);
        commitTimerRef.current = null;
      }
      commitView();
      if (d.moved) suppressClickUntilRef.current = performance.now() + 400;
    };

    // 拖拽产生的 click 会在捕获阶段被吞掉，避免松手时误点座位；纯点击不拦截。
    const onCaptureClick = (e: MouseEvent) => {
      if (performance.now() < suppressClickUntilRef.current) {
        e.stopPropagation();
        e.preventDefault();
        suppressClickUntilRef.current = 0;
      }
    };

    map.addEventListener('pointerdown', onPointerDown);
    map.addEventListener('click', onCaptureClick, true);

    const ro = new ResizeObserver(() => {
      sizeRef.current = { w: map.clientWidth, h: map.clientHeight };
      commitView();
    });
    ro.observe(map);
    sizeRef.current = { w: map.clientWidth, h: map.clientHeight };
    commitView();

    return () => {
      map.removeEventListener('pointerdown', onPointerDown);
      map.removeEventListener('click', onCaptureClick, true);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerEnd);
      window.removeEventListener('pointercancel', onPointerEnd);
      ro.disconnect();
      if (commitTimerRef.current !== null) clearTimeout(commitTimerRef.current);
    };
  }, [applyTransform, commitView, scheduleRangeUpdate, syncReadout]);

  // 焦点座移动 DOM 焦点并加上可见焦点环（键盘落点可被 activeElement / data-focused 识别）。
  const focusKey = seatKey(level, focus.row, focus.col);
  useEffect(() => {
    if (firstFocusEffect.current) {
      firstFocusEffect.current = false;
      return;
    }
    const el = layerRef.current?.querySelector<HTMLButtonElement>(
      `[data-seat="${focusKey}"]`,
    );
    el?.focus({ preventScroll: true });
  }, [focusKey]);

  // 库存投影真实提交到 DOM 后，统计逐座“实际更新到画面”的次数与接收→上屏等待。
  // 用 MutationObserver 只监听 data-inv 属性变化（不做每帧/每批全量扫描）；
  // 图层随切楼以 key 重建，因此 effect 依赖 level 重新观察新图层；新挂载座位的初始
  // data-inv 属于插入时的初始属性，不会计为一次更新。
  useLayoutEffect(() => {
    const layer = layerRef.current;
    if (!layer || typeof MutationObserver === 'undefined') return;
    const mo = new MutationObserver((mutations) => {
      const paintedAt = performance.now();
      const changes: Array<{ key: string; paintedAt: number }> = [];
      const seen = new Set<string>();
      for (const m of mutations) {
        const el = m.target as HTMLElement;
        const key = el.getAttribute?.('data-seat');
        if (key && !seen.has(key)) {
          seen.add(key);
          changes.push({ key, paintedAt });
        }
      }
      if (changes.length > 0) realtime.store.observePaintChanges(changes);
    });
    mo.observe(layer, { attributes: true, attributeFilter: ['data-inv'], subtree: true });
    return () => mo.disconnect();
  }, [level]);

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const targetIsMap = e.target === e.currentTarget;
    if (e.key === 'Enter' || e.key === ' ') {
      // 焦点在座位按钮上时交给原生 click，避免与这里的选择重复触发。
      if (targetIsMap) {
        e.preventDefault();
        onSeatSelectRef.current(focus.row, focus.col);
      }
      return;
    }
    let nr = focus.row;
    let nc = focus.col;
    let handled = true;
    const visibleRows = Math.max(1, Math.round(sizeRef.current.h / PITCH) - 2);
    switch (e.key) {
      case 'ArrowRight':
        nc = Math.min(COLS - 1, nc + 1);
        break;
      case 'ArrowLeft':
        nc = Math.max(0, nc - 1);
        break;
      case 'ArrowDown':
        nr = Math.min(ROWS - 1, nr + 1);
        break;
      case 'ArrowUp':
        nr = Math.max(0, nr - 1);
        break;
      case 'Home':
        nc = 0;
        break;
      case 'End':
        nc = COLS - 1;
        break;
      case 'PageDown':
        nr = Math.min(ROWS - 1, nr + visibleRows);
        break;
      case 'PageUp':
        nr = Math.max(0, nr - visibleRows);
        break;
      default:
        handled = false;
    }
    if (!handled) return;
    e.preventDefault();
    navigateTo(nr, nc, 'ensure', 'keyboard');
  };

  const seats: React.ReactNode[] = [];
  const selectedSet = new Set(selection);
  const focusedKey = focusKey;
  for (let row = range.r0; row <= range.r1; row += 1) {
    for (let col = range.c0; col <= range.c1; col += 1) {
      const keyId = seatKey(level, row, col);
      const kind = seatKind(level, row, col);
      const invSeat = realtime.enabled ? realtime.store.get(keyId) : undefined;
      const invState: 'locked' | 'open' | 'none' = invSeat
        ? invSeat.locked
          ? 'locked'
          : 'open'
        : 'none';
      const invLocked = invState === 'locked';
      const conflict = selectedSet.has(keyId) && invLocked;
      const classes = [
        'seat',
        reserved.has(keyId) ? 'sold' : '',
        kind === 'wheel' ? 'wheel' : '',
        kind === 'companion' ? 'companion' : '',
        selectedSet.has(keyId) ? 'selected' : '',
        keyId === focusedKey ? 'focused' : '',
        invLocked ? 'inv-locked' : '',
        conflict ? 'inv-conflict' : '',
      ]
        .filter(Boolean)
        .join(' ');
      const baseTitle =
        kind === 'wheel'
          ? '轮椅位：与登记陪同位（第6号）成对预留/退回'
          : kind === 'companion'
            ? '轮椅登记陪同位：与第5号轮椅位成对预留/退回'
            : undefined;
      const invTitle = invSeat
        ? `实时库存修订 r${invSeat.revision}：${invLocked ? '网络已锁/停售' : '可售'}`
        : undefined;
      const title = [baseTitle, invTitle].filter(Boolean).join('；') || undefined;
      seats.push(
        <SeatButton
          key={keyId}
          keyId={keyId}
          level={level}
          row={row}
          col={col}
          kind={kind}
          left={xOf(level, col)}
          top={yOf(row)}
          className={classes}
          label={`第${row + 1}排${col + 1}号`}
          pressed={selectedSet.has(keyId)}
          invState={invState}
          conflict={conflict}
          title={title}
          onSelect={onSeatSelect}
        />,
      );
    }
  }

  const aisleBoundary = AISLE_AFTER_COL[level];
  const aisleStripLeft = xOf(level, aisleBoundary) + PITCH;
  const aisleStripWidth = xOf(level, aisleBoundary + 1) - aisleStripLeft;

  return (
    <div
      id="map"
      ref={mapRef}
      tabIndex={0}
      role="application"
      aria-label="座席图：可拖动平移，方向键逐座移动，Enter 选择"
      onKeyDown={handleKeyDown}
    >
      <div
        id="seat-layer"
        ref={layerRef}
        key={`layer-${level}`}
        style={{ width: contentWidth(level), height: contentHeight }}
      >
        <div
          className="aisle-strip"
          aria-hidden="true"
          style={{ left: aisleStripLeft, width: aisleStripWidth, height: contentHeight }}
        >
          <span className="aisle-label">过道</span>
        </div>
        {seats}
      </div>
    </div>
  );
});
