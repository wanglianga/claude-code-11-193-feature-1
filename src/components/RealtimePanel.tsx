import { useState, useSyncExternalStore } from 'react';
import { realtime } from '../realtime/RealtimeController';

/**
 * 实时库存模式工具条：模式开关、链路状态、演练驱动器、两套对照场景与冲突提示。
 * 所有按钮都接 realtime 单例；验收脚本也可直接调用 window.__REALTIME__ 的等价 API。
 * 条内统计文本随账本版本重渲染（每批最多一次），座席图本身的高频投影不走这里。
 */
export function RealtimePanel({ selection }: { selection: readonly string[] }) {
  useSyncExternalStore(realtime.uiSubscribe, realtime.getUiVersion);
  useSyncExternalStore(realtime.store.subscribe, realtime.store.getVersion);
  const [busy, setBusy] = useState<string | null>(null);

  const enabled = realtime.enabled;
  const connected = realtime.connected;
  const gate = realtime.evaluateSelection(selection);
  const metrics = realtime.store.metrics;
  const latSorted = [...metrics.paintLatencies].sort((a, b) => a - b);
  const p95Latency = latSorted.length
    ? latSorted[Math.min(latSorted.length - 1, Math.ceil(0.95 * latSorted.length) - 1)]
    : 0;
  const lastBatch = metrics.batches[metrics.batches.length - 1];

  const run = async (name: string, fn: () => Promise<unknown> | void) => {
    if (busy) return;
    setBusy(name);
    try {
      await fn();
    } finally {
      setBusy(null);
    }
  };

  const runComparison = async (kind: 'row' | 'scatter') => {
    const plans = realtime.getStormPlans() ?? (await realtime.runStorm()).plans;
    if (kind === 'row') {
      await realtime.applyPlan('row-concentrated', plans.rowConcentrated, 24);
    } else {
      await realtime.applyPlan('scatter-stale', plans.scatterStale, 24);
    }
  };

  const conflictText = !enabled
    ? '实时库存模式关闭：座席台按本地预留规则工作（与既有验收一致）。'
    : gate.paused
      ? '断线待核：草选已保留，确认已暂停；重连补齐后按现行库存重新校验整组。'
      : gate.conflicts.length > 0
        ? `冲突座位：${gate.conflicts.map((c) => c.label).join('；')}。已暂时阻止整组确认；该座重新可售后仍需售票员再次点击“确认预留”，另一层同号座保留无需重选。`
        : selection.length > 0
          ? `草选 ${selection.length} 座现行库存均为可售，可点击“确认预留（整组）”。`
          : '实时库存在线：先在图上点选一组座位（可跨楼层保留同号座），再观察锁定/释放。';

  return (
    <section
      id="realtime-bar"
      className={`rt-bar ${enabled ? 'rt-on' : 'rt-off'} ${!connected && enabled ? 'rt-down' : ''}`}
      aria-label="实时库存模式"
    >
      <div className="rt-row rt-main">
        <button
          id="rt-toggle"
          type="button"
          className={`rt-toggle ${enabled ? 'active' : ''}`}
          aria-pressed={enabled}
          onClick={() => (enabled ? realtime.disable() : realtime.enable())}
        >
          <span className="rt-toggle-dot" aria-hidden="true" />
          {enabled ? '实时库存模式：开启' : '开启实时库存模式'}
        </button>
        <span id="rt-conn" className={`rt-conn ${enabled && !connected ? 'is-down' : enabled ? 'is-up' : ''}`}>
          <i className="rt-dot" aria-hidden="true" />
          {!enabled ? '模式关闭' : connected ? '库存链路在线' : '断线 · 确认暂停'}
        </span>
        <a
          id="rt-companion"
          className="rt-link"
          href="inventory/index.html"
          target="_blank"
          rel="noreferrer"
          title="打开随附的另一售票端（实时库存演练页，与本台同源于 BroadcastChannel / 同一协议）"
        >
          另一售票端 /inventory/ ↗
        </a>
        <output id="rt-stats" className="rt-stats" aria-label="实时库存计数">
          {enabled
            ? `消息 ${metrics.messagesTotal} · 采纳 ${metrics.acceptedTotal} · 重复拒 ${metrics.duplicateTotal} · 旧修订拒 ${metrics.staleTotal} · 账本座 ${realtime.store.seats.size} · 上屏p95 ${p95Latency.toFixed(0)}ms${
                lastBatch ? ` · 末批改动 ${lastBatch.changedSeats}` : ''
              }`
            : '协议：每条更新含楼层/座号、该座递增修订号与可售状态；跨座修订不可比较。'}
        </output>
      </div>

      {enabled && (
        <div className="rt-row rt-controls">
          <button id="rt-one" type="button" disabled={busy !== null} onClick={() => run('one', () => realtime.runOneDrill())}>
            单座关键变化
          </button>
          <button
            id="rt-storm"
            type="button"
            disabled={busy !== null}
            onClick={() => run('storm', () => realtime.runStorm())}
          >
            发送 512 条更新风暴
          </button>
          <button
            id="rt-row"
            type="button"
            disabled={busy !== null}
            title="用同一批 512 数据：同排修订集中到达"
            onClick={() => run('row', () => runComparison('row'))}
          >
            对照A 同排集中
          </button>
          <button
            id="rt-scatter"
            type="button"
            disabled={busy !== null}
            title="用同一批 512 数据：两层散布且夹迟到旧消息"
            onClick={() => run('scatter', () => runComparison('scatter'))}
          >
            对照B 两层散布+旧消息
          </button>
          <button id="rt-disconnect" type="button" disabled={!connected || busy !== null} onClick={() => realtime.setConnected(false)}>
            模拟断线
          </button>
          <button id="rt-connect" type="button" disabled={connected || busy !== null} onClick={() => realtime.setConnected(true)}>
            重连补齐
          </button>
          <output
            id="rt-conflicts"
            className={`rt-conflicts ${gate.conflicts.length > 0 ? 'has-conflict' : gate.paused ? 'is-paused' : 'is-ok'}`}
            role="status"
            aria-live="polite"
            data-conflict-keys={gate.conflicts.map((c) => c.key).join(',')}
          >
            {conflictText}
          </output>
        </div>
      )}
    </section>
  );
}
