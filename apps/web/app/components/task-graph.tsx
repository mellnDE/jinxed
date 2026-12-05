'use client';
import Link from 'next/link';
import { useMemo, useState } from 'react';

export interface GNode {
  id: string;
  title: string;
  state: string;
  nodeType: string;
}
export interface GEdge {
  from: string;
  to: string;
  type: string;
}

const W = 190;
const H = 54;
const GX = 60;
const GY = 26;

/**
 * Task DAG (spec §16.3): layered layout (longest path from the roots), zoom and pan, search/state filter, click →
 * task. The accessible alternative is the table rendered next to it by the server (same data). Large graphs are
 * bounded by the read model (500 nodes) and only the filtered set is drawn.
 */
export function TaskGraphView({
  projectId,
  nodes,
  edges,
}: {
  projectId: string;
  nodes: GNode[];
  edges: GEdge[];
}) {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [q, setQ] = useState('');
  const [state, setState] = useState('');
  const shown = useMemo(
    () =>
      nodes.filter(
        (n) =>
          (!q || n.title.toLowerCase().includes(q.toLowerCase()) || n.id.startsWith(q)) &&
          (!state || n.state === state),
      ),
    [nodes, q, state],
  );
  const layout = useMemo(() => {
    const ids = new Set(shown.map((n) => n.id));
    const es = edges.filter((e) => ids.has(e.from) && ids.has(e.to));
    const level = new Map<string, number>();
    for (const n of shown) level.set(n.id, 0);
    for (let i = 0; i < shown.length; i++) {
      let changed = false;
      for (const e of es) {
        const l = (level.get(e.from) ?? 0) + 1;
        if (l > (level.get(e.to) ?? 0) && l < 50) {
          level.set(e.to, l);
          changed = true;
        }
      }
      if (!changed) break;
    }
    const rows = new Map<number, string[]>();
    for (const n of shown) {
      const l = level.get(n.id) ?? 0;
      rows.set(l, [...(rows.get(l) ?? []), n.id]);
    }
    const pos = new Map<string, { x: number; y: number }>();
    for (const [l, list] of rows)
      list.forEach((id, i) => pos.set(id, { x: i * (W + GX), y: l * (H + GY) }));
    const width = Math.max(...[...rows.values()].map((r) => r.length), 1) * (W + GX);
    const height = Math.max(rows.size, 1) * (H + GY);
    return { pos, es, width, height };
  }, [shown, edges]);
  const states = [...new Set(nodes.map((n) => n.state))].sort();
  const btn = 'rounded border border-border px-2 py-0.5 text-sm hover:bg-elevated';
  return (
    <div>
      <div className="flex flex-wrap items-end gap-2 text-sm">
        <label>
          <span className="block text-muted">Search</span>
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="rounded border border-border bg-bg px-2 py-1"
            placeholder="title or id prefix"
          />
        </label>
        <label>
          <span className="block text-muted">State</span>
          <select
            value={state}
            onChange={(e) => setState(e.target.value)}
            className="rounded border border-border bg-bg px-2 py-1"
          >
            <option value="">all</option>
            {states.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <div role="group" aria-label="Zoom and pan" className="flex gap-1">
          <button
            type="button"
            className={btn}
            onClick={() => setZoom((z) => Math.min(2.5, z * 1.25))}
            aria-label="Zoom in"
          >
            +
          </button>
          <button
            type="button"
            className={btn}
            onClick={() => setZoom((z) => Math.max(0.3, z / 1.25))}
            aria-label="Zoom out"
          >
            −
          </button>
          <button
            type="button"
            className={btn}
            onClick={() => setPan((p) => ({ ...p, x: p.x + 120 }))}
            aria-label="Pan left"
          >
            ←
          </button>
          <button
            type="button"
            className={btn}
            onClick={() => setPan((p) => ({ ...p, x: p.x - 120 }))}
            aria-label="Pan right"
          >
            →
          </button>
          <button
            type="button"
            className={btn}
            onClick={() => setPan((p) => ({ ...p, y: p.y + 80 }))}
            aria-label="Pan up"
          >
            ↑
          </button>
          <button
            type="button"
            className={btn}
            onClick={() => setPan((p) => ({ ...p, y: p.y - 80 }))}
            aria-label="Pan down"
          >
            ↓
          </button>
          <button
            type="button"
            className={btn}
            onClick={() => {
              setZoom(1);
              setPan({ x: 0, y: 0 });
            }}
          >
            Reset
          </button>
        </div>
        <span className="text-xs text-muted">
          {shown.length} of {nodes.length} tasks
        </span>
      </div>
      <div
        className="mt-3 overflow-hidden rounded border border-border bg-bg"
        style={{ height: 420 }}
      >
        <svg
          role="img"
          aria-label={`Task graph with ${shown.length} tasks; the table below lists the same tasks`}
          width="100%"
          height="100%"
        >
          <defs>
            <marker
              id="arrow"
              viewBox="0 0 10 10"
              refX="10"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--jx-muted)" />
            </marker>
          </defs>
          <g transform={`translate(${20 + pan.x} ${20 + pan.y}) scale(${zoom})`}>
            {layout.es.map((e, i) => {
              const a = layout.pos.get(e.from)!;
              const b = layout.pos.get(e.to)!;
              return (
                <line
                  key={i}
                  x1={a.x + W / 2}
                  y1={a.y + H}
                  x2={b.x + W / 2}
                  y2={b.y}
                  stroke={e.type === 'verification' ? 'var(--jx-accent)' : 'var(--jx-muted)'}
                  strokeDasharray={e.type === 'dependency' ? '4 3' : undefined}
                  markerEnd="url(#arrow)"
                />
              );
            })}
            {shown.map((n) => {
              const p = layout.pos.get(n.id)!;
              return (
                <Link key={n.id} href={`/projects/${projectId}/tasks/${n.id}`}>
                  <g transform={`translate(${p.x} ${p.y})`}>
                    <rect
                      width={W}
                      height={H}
                      rx="6"
                      fill="var(--jx-surface)"
                      stroke="var(--jx-border)"
                    />
                    <text x="8" y="18" fill="var(--jx-text)" fontSize="12">
                      {n.title.length > 26 ? `${n.title.slice(0, 25)}…` : n.title}
                    </text>
                    <text x="8" y="36" fill="var(--jx-muted)" fontSize="11">
                      {n.nodeType} · {n.state}
                    </text>
                  </g>
                </Link>
              );
            })}
          </g>
        </svg>
      </div>
      <p className="mt-1 text-xs text-muted">
        Edges: solid = delegation, dashed = dependency, accent = verification (subject → review
        task).
      </p>
    </div>
  );
}
