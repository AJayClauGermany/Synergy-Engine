import type { ProfilerCapture, ProfilerFrame, SceneStatistics } from '@synergy/engine';

/**
 * What a recording says, worked out from its plain data. Nothing here needs the engine, so
 * the page, `scripts/profile.ts` and tests all use it.
 */

/** Milliseconds a frame may take at 60 frames per second. */
export const DEFAULT_BUDGET = 1000 / 60;

export interface Spread {
  readonly mean: number;
  readonly median: number;
  /** Nineteen frames in twenty are at or below this. */
  readonly p95: number;
  readonly max: number;
}

/** One sample over the whole recording. Times are milliseconds per frame. */
export interface SampleRow {
  /** Its name with those of the samples around it: `Update/UnitView.update`. */
  readonly path: string;
  readonly name: string;
  readonly depth: number;
  /** Average per frame, with everything inside it. */
  readonly total: number;
  /** Average per frame, without the samples inside it: its own work. */
  readonly self: number;
  /** The most it took in one frame. */
  readonly max: number;
  /** Average calls per frame. */
  readonly calls: number;
  /** `self` as a part of all CPU time, 0 to 1. */
  readonly share: number;
  /** In how many frames it ran. */
  readonly seen: number;
}

export interface SlowFrame {
  readonly frame: ProfilerFrame;
  /** The samples that took more than they usually do, the largest difference first. */
  readonly causes: readonly { readonly path: string; readonly ms: number; readonly usual: number }[];
}

export type FindingLevel = 'problem' | 'warning' | 'note';

/** Something worth knowing, and what to do about it. */
export interface Finding {
  readonly level: FindingLevel;
  readonly title: string;
  readonly detail: string;
}

export interface ProfileAnalysis {
  readonly frames: number;
  readonly budget: number;
  /** Real time between frames; `null` when they were stepped by hand (headless). */
  readonly interval: Spread | null;
  readonly cpu: Spread;
  readonly gpu: Spread | null;
  /** Frames whose CPU time alone was over the budget. */
  readonly overBudget: number;
  /** A software renderer: how long a frame took says nothing about a player's machine. */
  readonly software: boolean;
  /** As a tree, in order: a sample, then what is inside it, the most expensive first. */
  readonly tree: readonly SampleRow[];
  /** The same samples by their own work, the most expensive first. */
  readonly hottest: readonly SampleRow[];
  readonly counters: Readonly<Record<string, Spread>>;
  /** Memory the page asked for per frame, and how often it was cleaned up. `null` where the browser does not say. */
  readonly allocation: { readonly bytesPerFrame: number; readonly collections: number } | null;
  readonly slowest: readonly SlowFrame[];
  readonly findings: readonly Finding[];
}

/** The name given to CPU time inside the frame that no sample covers. */
export const UNSAMPLED = '(PlayCanvas, not sampled)';

function spread(values: readonly number[]): Spread {
  if (values.length === 0) return { mean: 0, median: 0, p95: 0, max: 0 };
  const sorted = values.toSorted((a, b) => a - b);
  const at = (part: number) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * part) - 1)] ?? 0;
  return {
    mean: values.reduce((sum, value) => sum + value, 0) / values.length,
    median: at(0.5),
    p95: at(0.95),
    max: sorted.at(-1) ?? 0,
  };
}

/** The part of a recording that says what ran when. */
export type Recorded = Pick<ProfilerCapture, 'samples' | 'frames'>;

/** The path of every sample in a recording, by its index. */
function pathsOf(capture: Recorded): string[] {
  const paths: string[] = [];
  for (const { name, parent } of capture.samples) paths.push(parent < 0 ? name : `${paths[parent] ?? ''}/${name}`);
  return paths;
}

interface FrameSample {
  id: number;
  total: number;
  self: number;
  calls: number;
}

/** One frame's samples with the time that is their own. */
function samplesOf(capture: Recorded, frame: ProfilerFrame): FrameSample[] {
  const byId = new Map<number, FrameSample>();
  for (let i = 0; i < frame.samples.length; i += 3) {
    const [id = 0, total = 0, calls = 0] = frame.samples.slice(i, i + 3);
    byId.set(id, { id, total, self: total, calls });
  }
  for (const { id, total } of byId.values()) {
    const parent = byId.get(capture.samples[id]?.parent ?? -1);
    if (parent) parent.self = Math.max(0, parent.self - total);
  }
  return [...byId.values()];
}

/** CPU time of a frame that is in none of its samples. */
function unsampled(capture: Recorded, frame: ProfilerFrame): number {
  let covered = 0;
  for (let i = 0; i < frame.samples.length; i += 3) {
    if ((capture.samples[frame.samples[i] ?? -1]?.parent ?? 0) < 0) covered += frame.samples[i + 1] ?? 0;
  }
  return Math.max(0, frame.cpu - covered);
}

/** The samples of some frames as rows: averages per frame, in the order of the tree. */
export function treeOf(capture: Recorded): SampleRow[] {
  const { frames, samples } = capture;
  const paths = pathsOf(capture);
  const count = Math.max(1, frames.length);
  const cpu = frames.reduce((sum, frame) => sum + frame.cpu, 0);
  const sums = samples.map(() => ({ total: 0, self: 0, max: 0, calls: 0, seen: 0 }));
  let rest = 0;
  let mostRest = 0;
  for (const frame of frames) {
    const outside = unsampled(capture, frame);
    rest += outside;
    mostRest = Math.max(mostRest, outside);
    for (const { id, total, self, calls } of samplesOf(capture, frame)) {
      const sum = sums[id];
      if (!sum) continue;
      sum.total += total;
      sum.self += self;
      sum.max = Math.max(sum.max, total);
      sum.calls += calls;
      sum.seen++;
    }
  }
  const rows: SampleRow[] = [];
  const add = (parent: number, depth: number) => {
    const children = samples
      .flatMap((sample, id) => (sample.parent === parent && (sums[id]?.seen ?? 0) > 0 ? [id] : []))
      .sort((a, b) => (sums[b]?.total ?? 0) - (sums[a]?.total ?? 0));
    for (const id of children) {
      const sum = sums[id];
      if (!sum) continue;
      rows.push({
        path: paths[id] ?? '',
        name: samples[id]?.name ?? '',
        depth,
        total: sum.total / count,
        self: sum.self / count,
        max: sum.max,
        calls: sum.calls / count,
        share: cpu > 0 ? sum.self / cpu : 0,
        seen: sum.seen,
      });
      add(id, depth + 1);
    }
  };
  add(-1, 0);
  if (frames.length > 0) {
    rows.push({
      path: UNSAMPLED,
      name: UNSAMPLED,
      depth: 0,
      total: rest / count,
      self: rest / count,
      max: mostRest,
      calls: 1,
      share: cpu > 0 ? rest / cpu : 0,
      seen: frames.length,
    });
  }
  return rows;
}

function slowestFrames(capture: ProfilerCapture, tree: readonly SampleRow[], cpu: Spread): SlowFrame[] {
  const paths = pathsOf(capture);
  const usual = new Map(tree.map((row) => [row.path, row.self]));
  return capture.frames
    .filter((frame) => frame.cpu > Math.max(cpu.median * 2, cpu.median + 2))
    .sort((a, b) => b.cpu - a.cpu)
    .slice(0, 5)
    .map((frame) => ({
      frame,
      causes: [
        ...samplesOf(capture, frame).map(({ id, self }) => ({ path: paths[id] ?? '', ms: self })),
        { path: UNSAMPLED, ms: unsampled(capture, frame) },
      ]
        .map(({ path, ms: took }) => ({ path, ms: took, usual: usual.get(path) ?? 0 }))
        .filter(({ ms, usual: normal }) => ms - normal > 0.2)
        .sort((a, b) => b.ms - b.usual - (a.ms - a.usual))
        .slice(0, 3),
    }));
}

function allocationOf(frames: readonly ProfilerFrame[]): ProfileAnalysis['allocation'] {
  let bytes = 0;
  let collections = 0;
  let steps = 0;
  for (let i = 1; i < frames.length; i++) {
    const before = frames[i - 1]?.heap ?? null;
    const after = frames[i]?.heap ?? null;
    if (before === null || after === null) return null;
    if (after > before) {
      bytes += after - before;
      steps++;
    } else if (after < before) {
      collections++;
    }
  }
  // Without `--enable-precise-memory-info` Chrome shows one rounded number for minutes.
  return steps > frames.length / 4 ? { bytesPerFrame: bytes / steps, collections } : null;
}

// ---- Findings ---------------------------------------------------------------------------------

const ms = (value: number) => `${value.toFixed(2)} ms`;
const percent = (value: number) => `${Math.round(value * 100)}%`;
const bytes = (value: number) =>
  value >= 1024 * 1024 ? `${(value / 1024 / 1024).toFixed(1)} MB` : `${Math.round(value / 1024)} kB`;

/** The editor's own components, which render inside the same HUD sample as the game's. */
const EDITOR_COMPONENTS = new Set(['HUD/Editor', 'HUD/FeedbackOverlay']);
const isEditor = ({ path }: SampleRow) => [...EDITOR_COMPONENTS].some((it) => path === it || path.startsWith(`${it}/`));

/** What to do about a sample that takes a lot, by what kind of sample it is. */
function adviceFor(row: SampleRow, after: SceneStatistics): string {
  if (row.path.startsWith('HUD'))
    return 'Render it less often: read a smaller `Observable`, or set one only when what is shown changes (skill `hud-ui`).';
  switch (row.path) {
    case 'Render/Shadow maps':
      return `${after.shadowLights} light(s) draw every caster again: turn shadows off for lights or renderers that do not need them.`;
    case 'Render/Draw calls':
      return `${after.meshes} meshes with ${after.materials} materials. Draw fewer: share materials, put static ground in a \`Tilemap\`, hide what is out of view.`;
    case 'Mouse events':
      return `The mouse is tested against all ${after.colliders} colliders each frame. Use fewer: one for a board, with \`grid.raycast(ray)\` for its cells.`;
    case UNSAMPLED:
      return 'This is PlayCanvas and the browser between the samples (sending work to the GPU, input). The function table says which.';
    default:
      return /^[A-Z]\w*\.\w+$/.test(row.name)
        ? 'Look for the expensive line in the function table of `bun run profile`, or name parts of it with `Profiler.sample`.'
        : 'The function table of `bun run profile` says which functions this is.';
  }
}

function grew(before: SceneStatistics, after: SceneStatistics): Finding[] {
  const kinds = {
    GameObjects: [before.gameObjects, after.gameObjects],
    coroutines: [before.coroutines, after.coroutines],
    tweens: [before.tweens, after.tweens],
    textures: [before.textures, after.textures],
  } as const;
  return Object.entries(kinds).flatMap(([kind, [from, to]]) => {
    if (to < from + 20 || to < from * 1.2) return [];
    const most = Object.entries(after.components)
      .map(([name, count]) => ({ name, more: count - (before.components[name] ?? 0) }))
      .filter(({ more }) => more > 0)
      .sort((a, b) => b.more - a.more)
      .slice(0, 3)
      .map(({ name, more }) => `${name} +${more}`);
    return [
      {
        level: 'warning' as const,
        title: `${kind} grew from ${from} to ${to} since the recording began or the scene loaded`,
        detail:
          `${kind === 'GameObjects' && most.length > 0 ? `Most of them: ${most.join(', ')}. ` : ''}` +
          'Fine if the game was being built up. If this goes on while nothing new is on screen, something is made and never destroyed.',
      },
    ];
  });
}

function findingsOf(capture: ProfilerCapture, analysis: Omit<ProfileAnalysis, 'findings'>): Finding[] {
  const { cpu, gpu, interval, budget, frames, software, counters, allocation, slowest, hottest, tree } = analysis;
  const { before, after } = capture;
  const found: Finding[] = [];
  const add = (level: FindingLevel, title: string, detail: string) => found.push({ level, title, detail });
  if (frames === 0) return [{ level: 'problem', title: 'No frames were recorded', detail: 'Is the game paused?' }];

  // Whose time is it? Everything below only matters in the light of this.
  if (cpu.p95 > budget) {
    add(
      'problem',
      `The CPU takes longer than a frame may: ${ms(cpu.p95)} at the 95th percentile, of ${ms(budget)}`,
      `${analysis.overBudget} of ${frames} frames were over. The samples below say where the time goes; start with the largest.`,
    );
  }
  if (!software && gpu && gpu.p95 > budget) {
    add(
      'problem',
      `The GPU takes longer than a frame may: ${ms(gpu.p95)} at the 95th percentile, of ${ms(budget)}`,
      'Changing scripts will not help. Try a smaller window: if that is faster it is the pixels (overdraw, transparency, pixel ratio), if not the geometry and shadows.',
    );
  }
  if (!software && interval && interval.median > budget * 1.3 && cpu.p95 < budget && (gpu?.p95 ?? 0) < budget) {
    add(
      'warning',
      `Frames come every ${ms(interval.median)}, though the CPU needs only ${ms(cpu.median)} of that`,
      gpu
        ? 'The rest is outside the game: a slow display, a tab in the background, or other work in the page (network handlers, timers).'
        : 'This browser does not say how long the GPU took: it is the likely cause. A smaller window that runs faster confirms it.',
    );
  }

  // In a frame with half its time to spare the largest part is no reason to change anything.
  for (const row of cpu.p95 > budget / 2 ? hottest : []) {
    if (row.self < budget * 0.1 || row.share < 0.2 || isEditor(row)) continue;
    add(
      cpu.p95 > budget ? 'problem' : 'warning',
      `\`${row.path}\` takes ${ms(row.self)} per frame, ${percent(row.share)} of the CPU time`,
      `${row.calls >= 2 ? `${Math.round(row.calls)} calls a frame, ${ms(row.self / row.calls)} each. ` : ''}${adviceFor(row, after)}${
        row.calls >= 100
          ? ' One script that goes through a list, or an event in place of asking every frame, saves the calls.'
          : ''
      }`,
    );
  }
  for (const row of tree) {
    // (One that is expensive enough to be named above has its number of calls there.)
    if (
      row.calls < 100 ||
      row.self < budget * 0.03 ||
      row.self >= budget * 0.1 ||
      !/^\w+\.(update|lateUpdate|fixedUpdate)$/.test(row.name)
    )
      continue;
    add(
      'warning',
      `\`${row.name}\` is called ${Math.round(row.calls)} times a frame`,
      `Together ${ms(row.self)}. One script that goes through a list, or an event in place of asking every frame, saves the calls.`,
    );
  }

  const [worst] = slowest;
  if (worst && worst.frame.cpu > budget / 2) {
    const [cause] = worst.causes;
    // Software rendering runs on the same processor, and now and then takes it away from the
    // game in the middle of a call. That shows up as a slow frame in whatever was running.
    const rendering = !cause || cause.path.startsWith('Render') || cause.path === UNSAMPLED;
    add(
      software && rendering ? 'note' : worst.frame.cpu > budget ? 'problem' : 'warning',
      `Single frames are much slower than the rest: up to ${ms(worst.frame.cpu)}, where ${ms(cpu.median)} is usual`,
      cause
        ? `In frame ${worst.frame.frame} it was \`${cause.path}\`: ${ms(cause.ms)} instead of ${ms(cause.usual)}. ${
            software && rendering
              ? 'Without a graphics card that is usually this machine and not the game. Record again: a real one comes back.'
              : rendering
                ? 'A player sees this as a stutter. Something was drawn for the first time (a shader compiled, a texture uploaded), or memory was cleaned up.'
                : 'A player sees this as a stutter. Spread the work over frames, or do it while loading.'
          }`
        : 'No sample explains it. Memory being cleaned up looks like this.',
    );
  }

  if (frames >= 30) {
    const every = tree.filter((row) => row.path.startsWith('HUD/') && row.seen > frames * 0.8 && !isEditor(row));
    // A component that renders takes the ones inside along: name the outermost.
    for (const row of every.filter((it) => !every.some((other) => it.path.startsWith(`${other.path}/`)))) {
      add(
        row.total > budget * 0.05 ? 'warning' : 'note',
        `The HUD component \`${row.name}\` renders in every frame`,
        `${ms(row.total)} per frame. ${adviceFor(row, after)}`,
      );
    }
  }
  if (tree.some((row) => row.path === 'HUD/Editor')) {
    add('note', 'The editor was open', 'Its panels are part of the HUD time. Close it (`) before recording.');
  }

  const steps = Math.max(0, ...stepsPerFrame(capture));
  if (steps >= 8) {
    add(
      'warning',
      'FixedUpdate reached its limit of 8 steps in a frame',
      'The simulation cannot keep up, so game time ran slower than real time. Make fixedUpdate cheaper, or raise Time.fixedDeltaTime.',
    );
  }
  const drawCalls = counters['draw calls']?.median ?? 0;
  if (drawCalls >= 500) {
    add(
      'warning',
      `${Math.round(drawCalls)} draw calls a frame`,
      `There are ${after.meshes} meshes but only ${after.distinctMeshes} different pairs of mesh and material. ` +
        'Many copies of one thing are cheaper as a `Tilemap`, one merged mesh, or a PlayCanvas batch group (`engine.app.batcher`).',
    );
  }
  const raycasts = counters.raycasts?.median ?? 0;
  if (raycasts * after.colliders >= 5000) {
    add(
      'warning',
      `${Math.round(raycasts)} raycasts a frame, each against ${after.colliders} colliders`,
      'There is no spatial index: a raycast looks at every collider. Cast less often, use a layer mask, or ask the grid.',
    );
  }
  if (allocation && allocation.bytesPerFrame > 100 * 1024) {
    add(
      'warning',
      `${bytes(allocation.bytesPerFrame)} of new memory a frame`,
      `It was cleaned up ${allocation.collections} times, each a short pause. The allocation table of \`bun run profile\` says which functions; keep arrays and objects in fields where a loop makes them anew.`,
    );
  }
  for (const texture of after.largestTextures) {
    if (texture.bytes < 32 * 1024 * 1024) continue;
    add(
      'note',
      `The texture "${texture.name}" takes ${bytes(texture.bytes)}`,
      `${texture.width}x${texture.height}. Use a smaller one if it is never that large on screen.`,
    );
  }
  found.push(...grew(before, after));
  const order: Record<FindingLevel, number> = { problem: 0, warning: 1, note: 2 };
  return found.sort((a, b) => order[a.level] - order[b.level]);
}

function stepsPerFrame(capture: ProfilerCapture): number[] {
  const id = capture.samples.findIndex((sample) => sample.name === 'FixedUpdate' && sample.parent < 0);
  return capture.frames.map(({ samples }) => {
    for (let i = 0; i < samples.length; i += 3) if (samples[i] === id) return samples[i + 2] ?? 0;
    return 0;
  });
}

/** Works out what a recording says. `budget` is how many milliseconds a frame may take. */
export function analyzeProfile(capture: ProfilerCapture, budget = DEFAULT_BUDGET): ProfileAnalysis {
  const { frames, environment } = capture;
  const cpu = spread(frames.map((frame) => frame.cpu));
  const intervals = frames.map((frame) => frame.interval).filter((interval) => interval > 0);
  const gpuTimes = frames.map((frame) => frame.gpu).filter((time) => time !== null);
  const names = new Set(frames.flatMap((frame) => Object.keys(frame.counters)));
  const tree = treeOf(capture);
  const analysis = {
    frames: frames.length,
    budget,
    interval: intervals.length > 0 ? spread(intervals) : null,
    cpu,
    gpu: gpuTimes.length > 0 ? spread(gpuTimes) : null,
    overBudget: frames.filter((frame) => frame.cpu > budget).length,
    software: /swiftshader|llvmpipe|software/i.test(environment.gpu),
    tree,
    hottest: tree.toSorted((a, b) => b.self - a.self),
    counters: Object.fromEntries(
      [...names].map((name) => [name, spread(frames.map((frame) => frame.counters[name] ?? 0))]),
    ),
    allocation: allocationOf(frames),
    slowest: slowestFrames(capture, tree, cpu),
  };
  return { ...analysis, findings: findingsOf(capture, analysis) };
}
