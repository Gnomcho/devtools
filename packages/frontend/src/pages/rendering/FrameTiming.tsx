import { useRef, useState } from 'react';
import { useDevtoolStore } from '../../App';
import { SaveCollapsibleSection } from '../../components/collapsible/collapsible-section';
import { useInterval } from '../../lib/interval';

/** Mirrors `FrameTimingReport` in packages/backend/src/perf/frameTiming.ts. */
interface FrameTimingReport {
  displayFps: number;
  fps: number;
  frames: number;
  js: number;
  render: number;
  gpu: number | null;
  devtools: number;
  cpu: number;
  total: number;
  p95: number;
  worst: number;
  maxFps: number | null;
  maxFpsOverlap: number | null;
  bound: 'cpu' | 'gpu' | null;
  gpuMethod: 'timer-query' | 'submitted-work-done' | null;
  gpuNote: string | null;
  rendersPerFrame: number;
}

const POLL_MS = 500;
const HISTORY = 60;
const COLORS = { js: '#F5A524', render: '#E72264', gpu: '#38BDF8' } as const;

const fmtFps = (fps: number) => Math.round(fps).toLocaleString('en-US');
const fmtMs = (ms: number) => (ms < 10 ? ms.toFixed(2) : ms.toFixed(1));

const parts = (r: FrameTimingReport) => [
  { key: 'js', label: 'JS', value: r.js, color: COLORS.js },
  { key: 'render', label: 'Render', value: r.render, color: COLORS.render },
  { key: 'gpu', label: 'GPU', value: r.gpu ?? 0, color: COLORS.gpu },
];

const TIPS = {
  maxFps:
    'Frames per second the page could draw if nothing capped it: 1000 ms divided by what one frame costs (JS + render + GPU, done one after the other). The display refresh rate caps the real FPS in a browser.',
  floor:
    'Measured at the current frame rate. With more work per second the CPU and GPU clock up (Apple silicon also moves the page to its fast cores), so an uncapped loop usually runs faster: treat the estimate as a floor.',
  overlap:
    'The CPU and GPU can work at the same time (the GPU draws one frame while the CPU prepares the next), so the slower of the two is the real limit.',
  js: 'Time in requestAnimationFrame callbacks (the Pixi ticker, your update code, tweens on it), without rendering and without the devtools. Loops that kept the original requestAnimationFrame before the devtools loaded (GSAP’s ticker) are not seen.',
  render: 'CPU time inside renderer.render(): walking the scene, batching and issuing the draw calls.',
  gpu: 'Time the GPU spent running the frame’s draw calls.',
  now: 'Frames drawn per second now, and how much of the time between two display frames the measured work fills.',
  devtools: 'What the devtools themselves add to every render. Left out of the numbers above.',
};

export const FrameTimingSection = () => (
  <SaveCollapsibleSection title="Frame Time" storageKey="rendering:frameTime" defaultCollapsed={false}>
    <FrameTimingBody />
  </SaveCollapsibleSection>
);

/** Mounted only while the section is open; the page stops measuring a few seconds after it closes. */
const FrameTimingBody = () => {
  const bridge = useDevtoolStore.use.bridge()!;
  const [report, setReport] = useState<FrameTimingReport | null>(null);
  const history = useRef<FrameTimingReport[]>([]);

  useInterval(async () => {
    const res = await bridge<FrameTimingReport | null>(`window.__PIXI_DEVTOOLS_WRAPPER__?.perf?.get() ?? null`);
    if (res?.frames) history.current = [...history.current.slice(1 - HISTORY), res];
    setReport(res ?? null);
  }, POLL_MS);

  if (!report) {
    return <div className="text-muted-foreground border-border border-b px-4 py-3 text-xs">Measuring…</div>;
  }
  if (!report.frames) {
    return (
      <div className="text-muted-foreground border-border border-b px-4 py-3 text-xs">
        Nothing rendered in the last second. Frame time shows up while the page draws.
      </div>
    );
  }

  const budget = report.displayFps > 0 ? 1000 / report.displayFps : 0;

  return (
    <div className="border-border flex flex-col gap-2 border-b px-4 py-3 text-xs">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <div className="flex items-baseline gap-2" title={TIPS.maxFps}>
          <span className="text-muted-foreground uppercase tracking-wide">Max FPS</span>
          <span className="text-2xl font-bold tabular-nums">
            {report.maxFps === null ? '–' : `≈ ${fmtFps(report.maxFps)}`}
          </span>
        </div>
        {report.maxFpsOverlap !== null && (
          <span className="text-muted-foreground" title={TIPS.overlap}>
            up to {fmtFps(report.maxFpsOverlap)} if CPU and GPU overlap · {report.bound === 'gpu' ? 'GPU' : 'CPU'}-bound
          </span>
        )}
        <span className="text-muted-foreground ml-auto tabular-nums" title={TIPS.now}>
          now {fmtFps(report.fps)} fps · {fmtMs(report.total)} of {fmtMs(budget)} ms per frame (
          {budget ? Math.round((report.total / budget) * 100) : 0}%)
        </span>
      </div>

      <PartBars report={report} />

      <div className="text-muted-foreground tabular-nums">
        frame p95 {fmtMs(report.p95)} ms · worst {fmtMs(report.worst)} ms
      </div>

      <HistoryChart history={history.current} />

      <div className="text-muted-foreground flex flex-wrap gap-x-4">
        <span title={TIPS.floor}>estimate at the current load; uncapped usually runs faster</span>
        <span title={TIPS.devtools}>devtools overhead {fmtMs(report.devtools)} ms/frame, left out</span>
        {report.gpu === null && report.gpuNote && <span>GPU not measured: {report.gpuNote}</span>}
        {report.rendersPerFrame > 1.05 && (
          <span title="renderer.render() ran more than once per displayed frame; every run counts towards the frame.">
            {report.rendersPerFrame.toFixed(1)} renders per frame
          </span>
        )}
      </div>
    </div>
  );
};

const gpuTip = (r: FrameTimingReport) =>
  r.gpu === null
    ? `GPU time not measured (${r.gpuNote ?? 'unknown'}); the estimate counts the CPU only.`
    : r.gpuMethod === 'submitted-work-done'
      ? `${TIPS.gpu} WebGPU here can only time submit → work done, so this reads a little high.`
      : `${TIPS.gpu} Measured with a WebGL timer query.`;

/**
 * JS, render and GPU as one bar each, one under the other; a bar's length is its share of the frame.
 * The width eases over one poll interval, so the bars glide from reading to reading.
 */
const PartBars = ({ report }: { report: FrameTimingReport }) => {
  const total = report.js + report.render + (report.gpu ?? 0) || 1;
  const rows = [
    { ...parts(report)[0], tip: TIPS.js, missing: false, prefix: '' },
    { ...parts(report)[1], tip: TIPS.render, missing: false, prefix: '' },
    {
      ...parts(report)[2],
      tip: gpuTip(report),
      missing: report.gpu === null,
      prefix: report.gpuMethod === 'submitted-work-done' ? '≤ ' : '',
    },
  ];
  return (
    <div className="grid grid-cols-[auto_1fr_auto_auto] items-center gap-x-3 gap-y-1.5 tabular-nums">
      {rows.map((row) => (
        <div key={row.key} className="contents" title={row.tip}>
          <span className="flex items-center gap-1.5">
            <span className="inline-block size-2.5 rounded-sm" style={{ background: row.color }} />
            {row.label}
          </span>
          <div className="bg-muted h-2.5 w-full overflow-hidden rounded-sm">
            <div
              className="h-full rounded-sm transition-[width] duration-500 ease-out"
              style={{ width: `${row.missing ? 0 : (row.value / total) * 100}%`, background: row.color }}
            />
          </div>
          <span className="text-right">{row.missing ? 'n/a' : `${row.prefix}${fmtMs(row.value)} ms`}</span>
          <span className="text-muted-foreground w-9 text-right">
            {row.missing ? '' : `${Math.round((row.value / total) * 100)}%`}
          </span>
        </div>
      ))}
    </div>
  );
};

/** The last 30 s, one stacked column per poll, scaled to the slowest one. */
const HistoryChart = ({ history }: { history: FrameTimingReport[] }) => {
  const height = 40;
  // headroom above the tallest column keeps the labels clear of the bars
  const top = Math.max(...history.map((r) => r.js + r.render + (r.gpu ?? 0)), 0.01) * 1.35;
  const offset = HISTORY - history.length;
  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${HISTORY} ${height}`}
        preserveAspectRatio="none"
        className="bg-muted h-10 w-full rounded-sm"
        role="img"
        aria-label="Frame time over the last 30 seconds"
      >
        {history.map((r, i) => {
          let y = height;
          return parts(r).map((p) => {
            const h = (p.value / top) * height;
            y -= h;
            return <rect key={`${i}-${p.key}`} x={offset + i + 0.1} y={y} width={0.8} height={h} fill={p.color} />;
          });
        })}
      </svg>
      <span className="text-muted-foreground pointer-events-none absolute left-1 top-0.5 text-[10px] tabular-nums">
        {fmtMs(top)} ms
      </span>
      <span className="text-muted-foreground pointer-events-none absolute right-1 top-0.5 text-[10px]">last 30 s</span>
    </div>
  );
};
