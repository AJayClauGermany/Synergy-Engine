import { type Engine, Profiler } from '@synergy/engine';
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { EditorApplication } from '../EditorApplication';
import { EditorPrefs } from '../EditorPrefs';
import { DEFAULT_BUDGET, type Recorded, treeOf } from '../profile/analyze';
import { formatProfile } from '../profile/format';

/** Frames in the chart: five seconds at 60 a second, as many as Unity's window shows. */
const SHOWN = 300;
const BAR = '#3987e5';
const BAR_OVER = '#ff5a52';
const NOTHING: Recorded = { samples: [], frames: [] };

/** CPU time per frame, one bar each, newest on the right; the dashed line is what a frame may take. */
function FrameChart({
  recorded,
  selected,
  onSelect,
}: {
  recorded: Recorded;
  selected: number | null;
  onSelect: (frame: number | null) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const { frames } = recorded;
  // A loading frame of 200 ms may leave the chart at the top: to scale, it would flatten all the others.
  const top = Math.min(DEFAULT_BUDGET * 4, Math.max(DEFAULT_BUDGET * 1.25, ...frames.map((frame) => frame.cpu)));

  // Drawn on a canvas: three hundred elements renewed four times a second would be what the profiler shows.
  useLayoutEffect(() => {
    const node = canvas.current;
    const context = node?.getContext('2d');
    if (!node || !context) return;
    const ratio = globalThis.devicePixelRatio || 1;
    const { clientWidth: width, clientHeight: height } = node;
    node.width = width * ratio;
    node.height = height * ratio;
    context.scale(ratio, ratio);
    const step = width / SHOWN;
    frames.forEach(({ frame, cpu }, index) => {
      const x = width - (frames.length - index) * step;
      const bar = Math.min(height, Math.max(1, (cpu / top) * height));
      if (frame === selected || frame === hovered) {
        context.fillStyle = 'rgba(255, 255, 255, 0.18)';
        context.fillRect(x, 0, step, height);
      }
      context.fillStyle = cpu > DEFAULT_BUDGET ? BAR_OVER : BAR;
      context.fillRect(x, height - bar, Math.max(1, step - 1), bar);
    });
    const line = Math.round(height - (DEFAULT_BUDGET / top) * height) + 0.5;
    context.strokeStyle = '#8a8a8a';
    context.setLineDash([4, 3]);
    context.beginPath();
    context.moveTo(0, line);
    context.lineTo(width, line);
    context.stroke();
    context.fillStyle = '#d2d2d2';
    context.font = '10px system-ui, sans-serif';
    context.fillText('16.7 ms (60 fps)', 4, line - 4);
  });

  const frameAt = (event: MouseEvent) => {
    const { left, width } = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const fromRight = Math.floor(((left + width - event.clientX) / width) * SHOWN);
    return frames[frames.length - 1 - fromRight]?.frame ?? null;
  };
  const shown = frames.find(({ frame }) => frame === hovered);
  return (
    <div className="ed-chart">
      <canvas
        ref={canvas}
        role="img"
        aria-label="CPU time of each frame; the table has the numbers"
        onMouseMove={(event) => setHovered(frameAt(event))}
        onMouseLeave={() => setHovered(null)}
        onClick={(event) => onSelect(frameAt(event))}
      />
      {shown && (
        <div className="ed-chart-tip">
          <b>{shown.cpu.toFixed(2)} ms</b> CPU
          {shown.gpu !== null && `, ${shown.gpu.toFixed(2)} ms GPU`} · frame {shown.frame}
          {shown.counters['draw calls'] !== undefined && ` · ${shown.counters['draw calls']} draw calls`}
        </div>
      )}
    </div>
  );
}

/**
 * Unity's Profiler window: the CPU time of the last frames as a chart, and what it went to
 * as a table, on average or, after a click on a bar, in that one frame (the game pauses
 * so that the bar stays put). The panels of the editor are part of the HUD's time.
 */
export function ProfilerPanel({ engine, tabs }: { engine: Engine; tabs: ComponentChildren }) {
  const [selected, setSelected] = useState<number | null>(null);
  const [, redraw] = useState(0);
  // What the last recording showed stays in view after it is switched off.
  const last = useRef<Recorded>(NOTHING);
  if (engine.profiler) last.current = engine.profiler.recent(SHOWN);
  const recorded = last.current;
  const recording = engine.profiler !== null;

  useEffect(
    () => EditorApplication.pauseStateChanged.addListener(() => !EditorApplication.isPaused && setSelected(null)),
    [],
  );

  const frame = recorded.frames.find((it) => it.frame === selected) ?? null;
  const rows = treeOf(frame ? { ...recorded, frames: [frame] } : recorded);
  return (
    <section className="ed-panel ed-console" data-interactive>
      <div className="ed-tabs">
        {tabs}
        <button
          type="button"
          className={recording ? 'ed-on' : ''}
          title="Record every frame (reports then say where the time went)"
          onClick={() => {
            engine.run(() => (Profiler.enabled = !recording));
            EditorPrefs.setBool('profiler.record', !recording);
            redraw((version) => version + 1);
          }}
        >
          Record
        </button>
        <button
          type="button"
          onClick={() => {
            engine.run(() => Profiler.clear());
            last.current = NOTHING;
            setSelected(null);
          }}
        >
          Clear
        </button>
        <button
          type="button"
          title="Copy the analysis as text, as a report has it in performance.md"
          onClick={() => {
            const text = engine.run(() => formatProfile(Profiler.capture()));
            void navigator.clipboard?.writeText(text).catch(() => {});
          }}
        >
          Copy
        </button>
        <span className="ed-spacer" />
        <span className="ed-stat">
          {frame ? `frame ${frame.frame}` : `average of ${recorded.frames.length} frames`}
          {frame && (
            <button type="button" onClick={() => setSelected(null)}>
              Show average
            </button>
          )}
        </span>
      </div>
      <div className="ed-profiler-body">
        <FrameChart
          recorded={recorded}
          selected={selected}
          onSelect={(picked) => {
            if (picked === null) return;
            EditorApplication.isPaused = true;
            setSelected(picked);
          }}
        />
        <div className="ed-scroll">
          <table className="ed-samples">
            <thead>
              <tr>
                <th>Sample</th>
                <th title="Its own work, without what is inside it">Own ms</th>
                <th>Total ms</th>
                <th>CPU</th>
                <th>Calls</th>
                <th>Most ms</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.path}>
                  <td style={{ paddingLeft: `${8 + row.depth * 14}px` }}>{row.name}</td>
                  <td>{row.self.toFixed(2)}</td>
                  <td>{row.total.toFixed(2)}</td>
                  <td>{(row.share * 100).toFixed(1)}%</td>
                  <td>{row.calls >= 10 ? Math.round(row.calls) : Number(row.calls.toFixed(1))}</td>
                  <td>{row.max.toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
