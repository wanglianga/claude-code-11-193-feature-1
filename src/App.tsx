import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { SeatMap, type SeatMapHandle } from './components/SeatMap';
import { RealtimePanel } from './components/RealtimePanel';
import { telemetry } from './telemetry';
import { realtime } from './realtime/RealtimeController';
import {
  AISLE_AFTER_COL,
  WHEELCHAIR,
  deriveGroups,
  groupKeysContaining,
  isCrossAisleAdjacency,
  loadReserved,
  parseSeatKey,
  persistReserved,
  seatKey,
  wheelchairPairKeys,
  type Level,
} from './model/theatre';

type Tone = 'info' | 'success' | 'error';

const LEVEL_NAME: Record<Level, string> = { 0: '楼下', 1: '楼上' };

export default function App() {
  const [level, setLevel] = useState<Level>(0);
  const [focus, setFocus] = useState({ row: 0, col: 0 });
  const [selection, setSelection] = useState<string[]>([]);
  const [reserved, setReserved] = useState<Set<string>>(() => loadReserved());
  const [message, setMessage] = useState('冷开完成：全场两层 9120 座已就绪。可拖图、点选或用方向键移动。');
  const [tone, setTone] = useState<Tone>('info');

  // 实时模式的粗粒度 UI 版本（开关/断线/选中组冲突变化）；高频库存投影在 SeatMap 内订阅。
  useSyncExternalStore(realtime.uiSubscribe, realtime.getUiVersion);

  const mapRef = useRef<SeatMapHandle | null>(null);
  const windowReadoutRef = useRef<HTMLParagraphElement | null>(null);
  const rowInputRef = useRef<HTMLInputElement | null>(null);

  const reservedRef = useRef(reserved);
  reservedRef.current = reserved;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const levelRef = useRef(level);
  levelRef.current = level;
  const focusRef = useRef(focus);
  focusRef.current = focus;

  // 实时控制器需要知道当前草选，才能在批次触及选中组时唤醒冲突提示。
  useEffect(() => {
    realtime.setSelectionKeys(selection);
  }, [selection]);

  // 支持 ?mode=realtime / #realtime 直达实时库存验收模式（验收脚本与人工演练共用）。
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('mode') === 'realtime' || window.location.hash.includes('realtime')) {
      realtime.enable();
    }
  }, []);

  // 预留集合变化即持久化（键格式与复现附件 theatre-reserved 完全兼容）。
  useEffect(() => {
    persistReserved(reserved);
  }, [reserved]);

  // 供验收脚本/控制台读取真实状态与遥测；reserveRef 让外部也能调用与按钮完全相同的确认入口。
  const reserveRef = useRef<() => void>(() => {});
  useEffect(() => {
    window.__SEAT_DESK__ = {
      telemetry,
      realtime,
      getReserved: () => [...reservedRef.current],
      getSelection: () => [...selectionRef.current],
      getFocus: () => ({ level: levelRef.current, ...focusRef.current }),
      reserve: () => reserveRef.current(),
    };
  }, []);

  const groups = useMemo(() => deriveGroups(reserved), [reserved]);

  // 实时模式下确认按钮的门控投影（实际拦截在 reserveSelection 内，外部 API 同路径）。
  const confirmGate = realtime.evaluateSelection(selection);
  const confirmBlocked = confirmGate.mode === 'realtime' && !confirmGate.canConfirm;

  /** 切楼：经典模式清空当前未确认选择、焦点回到该层首排首座；
   *  实时库存模式下保留草选——两层同号座是不同键，题目要求“另一层同号座无需重选”。 */
  const switchLevel = (next: Level) => {
    if (next === level) {
      // 重复点击当前楼层也把画面与焦点复位到首排，便于重现“楼下首排”起点。
      setFocus({ row: 0, col: 0 });
      mapRef.current?.jumpTo(0, 0, 'button');
      return;
    }
    setLevel(next);
    if (!realtime.enabled) setSelection([]);
    setFocus({ row: 0, col: 0 });
    setTone('info');
    setMessage(
      realtime.enabled
        ? `已切换到${LEVEL_NAME[next]}：草选跨层保留（两层同号座位键前缀不同）；实时库存按楼层独立校验。`
        : `已切换到${LEVEL_NAME[next]}：两层同号座位与过道位置独立，当前显示的是${LEVEL_NAME[next]}座席图。`,
    );
  };

  /** 点选/键盘 Enter 统一入口：负责焦点、已留拦截、轮椅成对、跨过道拒绝、普通连座累加。 */
  const chooseSeat = useCallback((row: number, col: number) => {
    const lvl = levelRef.current;
    const key = seatKey(lvl, row, col);
    setFocus({ row, col });

    if (reservedRef.current.has(key)) {
      setTone('info');
      setMessage(`${LEVEL_NAME[lvl]} 第${row + 1}排第${col + 1}号已是预留座（棕色），不能重复选择；可用“退回高亮整组”释放。`);
      return;
    }

    const pair = wheelchairPairKeys(lvl, row, col);
    if (pair) {
      const current = selectionRef.current;
      const allSelected = pair.every((k) => current.includes(k));
      if (allSelected) {
        setSelection(current.filter((k) => !pair.includes(k)));
        setTone('info');
        setMessage(`已取消轮椅位与登记陪同位的成对选择（${pair.join('、')}）。`);
      } else {
        const base = current.filter((k) => !pair.includes(k));
        setSelection([...base, ...pair]);
        const w = WHEELCHAIR[lvl];
        setTone('success');
        setMessage(
          `轮椅位与登记陪同位必须成对：已同时加入 ${LEVEL_NAME[lvl]} 第${row + 1}排第${w.col + 1}号(W) 与第${w.companionCol + 1}号(陪同)。`,
        );
      }
      return;
    }

    const current = selectionRef.current;
    if (current.includes(key)) {
      setSelection(current.filter((k) => k !== key));
      setTone('info');
      setMessage(`已取消 ${key} 的选择。`);
      return;
    }

    // 跨过道拒绝：与已选座位列差 1 但分属过道两侧时，即使号码连续也不成组。
    const coord = { level: lvl, row, col };
    const cross = current
      .map(parseSeatKey)
      .find((s) => s !== null && isCrossAisleAdjacency(s, coord));
    if (cross) {
      setTone('error');
      setMessage(
        `跨过道拒绝：${LEVEL_NAME[lvl]} 第${row + 1}排第${cross.col + 1}号与第${col + 1}号分列过道两侧，号码连续也不算连座，不能并入同一组。`,
      );
      return;
    }

    setSelection([...current, key]);
    setTone('success');
    setMessage(`已点选 ${LEVEL_NAME[lvl]} 第${row + 1}排第${col + 1}号（${key}），可继续点选同段相邻座位组成连座。`);
  }, []);

  const reserveSelection = () => {
    const current = selectionRef.current;
    if (current.length === 0) {
      setTone('error');
      setMessage('当前没有待确认的座位：请先在座席图上点选一组可一起入场的座位。');
      return;
    }

    // 实时库存模式：确认前按“现行账本 + 链路状态”重验整组。
    // 任何一席被锁/停售或链路断线未补齐，都拒绝整组确认并点名冲突座，绝不写过期预留。
    const gate = realtime.evaluateSelection(current);
    if (gate.mode === 'realtime' && !gate.canConfirm) {
      realtime.store.recordConfirmRejected();
      setTone('error');
      setMessage(gate.reason ?? '当前库存校验未通过，整组确认已阻止。');
      return;
    }

    const next = new Set(reservedRef.current);
    current.forEach((k) => next.add(k));
    setReserved(next);
    setSelection([]);
    realtime.store.recordConfirmedGroup(current.length);
    setTone('success');
    setMessage(
      gate.mode === 'realtime'
        ? `已按现行库存整组确认预留 ${current.length} 座：${current.join('、')}。确认前已逐座通过最新修订校验，记录写入本浏览器。`
        : `已按整组确认预留 ${current.length} 座：${current.join('、')}。记录已写入本浏览器，关页重开仍可核对归属。`,
    );
  };
  reserveRef.current = reserveSelection;

  /** 退回指定键集合（面板分组按钮使用）。 */
  const releaseKeys = (keys: string[], label?: string) => {
    const next = new Set(reservedRef.current);
    keys.forEach((k) => next.delete(k));
    setReserved(next);
    setTone('success');
    setMessage(`已整组退回${label ? `：${label}` : ''}（${keys.length} 座：${keys.join('、')}），存储与图上标志已同步。`);
  };

  /** 退回当前高亮焦点所在的整组（普通连续段 / 轮椅对）。 */
  const releaseFocusedGroup = () => {
    const lvl = levelRef.current;
    const { row, col } = focusRef.current;
    const key = seatKey(lvl, row, col);
    const pair = wheelchairPairKeys(lvl, row, col);
    const target = pair ?? groupKeysContaining(reservedRef.current, key);
    const hasAny = target.some((k) => reservedRef.current.has(k));
    if (!hasAny) {
      setTone('error');
      setMessage(`高亮位 ${LEVEL_NAME[lvl]} 第${row + 1}排第${col + 1}号 当前未预留，没有可退回的整组。`);
      return;
    }
    const label = pair ? '轮椅位+登记陪同位（成对）' : '同段连续座组';
    releaseKeys(target, label);
  };

  const clearSelection = () => {
    if (selectionRef.current.length === 0) return;
    setSelection([]);
    setTone('info');
    setMessage('已清空当前未确认选择（不影响已预留记录）。');
  };

  const jumpToAisle = () => {
    const lvl = levelRef.current;
    // 复现附件语义：到过道左侧最后一座（楼下 60 号 / 楼上 47 号）。
    mapRef.current?.jumpTo(0, AISLE_AFTER_COL[lvl], 'button');
  };

  const jumpToWheelchair = () => {
    const w = WHEELCHAIR[levelRef.current];
    mapRef.current?.jumpTo(w.row, w.col, 'button');
  };

  const jumpToLastRow = () => {
    mapRef.current?.jumpTo(37, 119, 'button');
  };

  const jumpToRowInput = () => {
    const raw = rowInputRef.current?.value.trim() ?? '';
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 38) {
      setTone('error');
      setMessage('请输入 1–38 之间的排号再跳转。');
      return;
    }
    mapRef.current?.jumpTo(n - 1, focusRef.current.col, 'row-jump');
    setTone('info');
    setMessage(`已跳到第 ${n} 排（保持当前座号 ${focusRef.current.col + 1}）。`);
  };

  return (
    <main className="desk-shell">
      <header className="topbar">
        <h1>剧院满场座席核对与预留台</h1>
        <div className="floor-switch" role="group" aria-label="楼层切换">
          <button
            id="ground"
            type="button"
            className={level === 0 ? 'floor-btn active' : 'floor-btn'}
            aria-pressed={level === 0}
            onClick={() => switchLevel(0)}
          >
            楼下 <span className="floor-meta">38排 · 过道60/61</span>
          </button>
          <button
            id="balcony"
            type="button"
            className={level === 1 ? 'floor-btn active' : 'floor-btn'}
            aria-pressed={level === 1}
            onClick={() => switchLevel(1)}
          >
            楼上 <span className="floor-meta">38排 · 过道47/48</span>
          </button>
        </div>
        <div className="persist-status" id="persist-status" title="预留记录保存在本浏览器 localStorage（键 theatre-reserved）">
          <span className="dot" /> 本地预留 {reserved.size} 座 · 关页保留
        </div>
      </header>

      <div className="toolbar">
        <div className="nav-buttons">
          <button id="centre" type="button" onClick={jumpToAisle}>到过道</button>
          <button id="wheel" type="button" onClick={jumpToWheelchair}>到轮椅位</button>
          <button id="last" type="button" onClick={jumpToLastRow}>跳到末排</button>
          <span className="row-jump">
            <label htmlFor="row-jump">指定排</label>
            <input
              id="row-jump"
              ref={rowInputRef}
              type="number"
              min={1}
              max={38}
              defaultValue={1}
              inputMode="numeric"
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  jumpToRowInput();
                }
              }}
            />
            <button id="row-jump-btn" type="button" onClick={jumpToRowInput}>跳到该排</button>
          </span>
        </div>
        <div className="legend" aria-label="图例">
          <span className="legend-item"><i className="swatch sw-normal" />普通座</span>
          <span className="legend-item"><i className="swatch sw-wheel">W</i>轮椅位</span>
          <span className="legend-item"><i className="swatch sw-companion" />陪同位</span>
          <span className="legend-item"><i className="swatch sw-sold" />已预留</span>
          <span className="legend-item"><i className="swatch sw-selected" />本组选中</span>
          <span className="legend-item"><i className="swatch sw-focused" />键盘/焦点</span>
          <span className="legend-item"><i className="swatch sw-inv-locked" />网络锁定</span>
        </div>
      </div>

      <RealtimePanel selection={selection} />

      <SeatMap
        ref={mapRef}
        level={level}
        focus={focus}
        selection={selection}
        reserved={reserved}
        windowReadoutRef={windowReadoutRef}
        onFocus={setFocus}
        onSeatSelect={chooseSeat}
      />

      <div className="statusbar">
        <p id="coordinates" aria-label="当前楼层与焦点行列（0 基）">
          {level} · {focus.row} · {focus.col}
        </p>
        <p id="window" ref={windowReadoutRef} aria-label="视口滚动位置（格）">0 · 0</p>
        <output id="picked" aria-label="当前选中座位键">{selection.join('、')}</output>
      </div>

      <div className="actionbar">
        <button
          id="reserve"
          type="button"
          className={`primary${confirmBlocked ? ' is-gate-blocked' : ''}`}
          disabled={confirmBlocked}
          data-gate={confirmBlocked ? 'blocked' : 'ok'}
          onClick={reserveSelection}
        >
          确认预留（整组）
        </button>
        <button id="release" type="button" onClick={releaseFocusedGroup}>
          退回高亮整组
        </button>
        <button id="clear-selection" type="button" onClick={clearSelection}>
          清空选择
        </button>
        <output id="result" className={`result tone-${tone}`} role="status" aria-live="polite">
          {message}
        </output>
      </div>

      <section className="reserved-panel" aria-label="已预留分组记录">
        <h2>已预留分组（同一浏览器重开仍在；按整组退回）</h2>
        <div id="reserved-groups" className="group-list">
          {groups.length === 0 ? (
            <span className="empty-hint">暂无预留：点选连座或轮椅对后点击“确认预留”。</span>
          ) : (
            groups.map((g) => (
              <span className={`group-chip ${g.kind === 'wheelchair-pair' ? 'chip-pair' : ''}`} key={g.id}>
                <span className="group-label">{g.label}</span>
                <span className="group-keys">{g.keys.join('、')}</span>
                <button
                  type="button"
                  className="group-release"
                  data-release-group={g.keys.join(',')}
                  onClick={() => releaseKeys(g.keys, g.label)}
                >
                  退回
                </button>
              </span>
            ))
          )}
        </div>
      </section>
    </main>
  );
}
