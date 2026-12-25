import type { ProfilerCapture, SceneStatistics } from '@synergy/engine';
import { analyzeProfile, DEFAULT_BUDGET, type ProfileAnalysis, type Spread } from './analyze';

const ms = (value: number) => (value > 0 && value < 0.005 ? '<0.01' : value.toFixed(2));
const count = (value: number) =>
  value >= 10 || Number.isInteger(value) ? String(Math.round(value)) : value.toFixed(1);
const megabytes = (value: number) => `${(value / 1024 / 1024).toFixed(1)} MB`;

/** A Markdown table. The first column is text, the rest are numbers. */
export function table(head: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (cells: readonly string[]) => `| ${cells.join(' | ')} |`;
  return [line(head), line(head.map((_, index) => (index === 0 ? '---' : '--:'))), ...rows.map(line)].join('\n');
}

/** `Debug.statistics()` as text. */
export function formatStatistics(stats: SceneStatistics): string {
  const components = Object.entries(stats.components)
    .sort((a, b) => b[1] - a[1])
    .map(([name, number]) => `${name} ${number}`);
  const { textures, geometry, buffers } = stats.graphicsMemory;
  return [
    `- GameObjects: ${stats.gameObjects} (${stats.activeGameObjects} active)`,
    `- Components: ${components.slice(0, 20).join(', ') || 'none'}${components.length > 20 ? `, and ${components.length - 20} more types` : ''}`,
    `- Called every frame: update ${stats.updates.update}, lateUpdate ${stats.updates.lateUpdate}, fixedUpdate ${stats.updates.fixedUpdate} scripts; ${stats.coroutines} coroutines, ${stats.tweens} tweens`,
    `- Colliders: ${stats.colliders}`,
    `- Meshes: ${stats.meshes} (${stats.triangles} triangles), ${stats.materials} materials, ${stats.distinctMeshes} different pairs of the two`,
    `- Lights: ${stats.lights}, ${stats.shadowLights} with shadows`,
    `- Graphics memory: textures ${megabytes(textures)}, geometry ${megabytes(geometry)}, buffers ${megabytes(buffers)}`,
    `- Textures: ${stats.textures}. Largest: ${
      stats.largestTextures
        .slice(0, 3)
        .map(({ name, width, height, bytes }) => `${name} ${width}x${height} ${megabytes(bytes)}`)
        .join(', ') || 'none'
    }`,
  ].join('\n');
}

/** The one line that says whether there is anything to do. */
export function verdictOf({ frames, cpu, gpu, budget, software }: ProfileAnalysis): string {
  if (frames === 0) return 'Nothing was recorded.';
  const limit = `${ms(budget)} ms a frame may take`;
  if (cpu.p95 > budget) return `Too slow on the CPU: ${ms(cpu.p95)} ms (95th percentile) of the ${limit}.`;
  if (!software && gpu && gpu.p95 > budget)
    return `Too slow on the GPU: ${ms(gpu.p95)} ms (95th percentile) of the ${limit}.`;
  return `The CPU keeps up on this machine: ${ms(cpu.p95)} ms (95th percentile) of the ${limit}.`;
}

/** A recording as a Markdown page: what to do first, then the numbers it rests on. */
export function formatProfile(capture: ProfilerCapture, budget = DEFAULT_BUDGET): string {
  const analysis = analyzeProfile(capture, budget);
  const { environment, after } = capture;
  const { interval, cpu, gpu, software, frames, allocation } = analysis;
  const seconds = ((capture.frames.at(-1)?.at ?? 0) - (capture.frames[0]?.at ?? 0)) / 1000;
  const row = (name: string, { median, p95, max, mean }: Spread) => [name, ms(median), ms(mean), ms(p95), ms(max)];
  const out = [
    '## Result',
    '',
    `**${verdictOf(analysis)}**`,
    '',
    ...(analysis.findings.length > 0
      ? analysis.findings.map(({ level, title, detail }, index) => `${index + 1}. **${level}**: ${title}. ${detail}`)
      : ['Nothing stands out. There is no reason to optimise anything for this machine.']),
    '',
    '## Frames',
    '',
    `${frames} frames of the scene "${environment.scene}" in ${seconds.toFixed(1)} s, ${environment.renderer}${environment.gpu ? ` (${environment.gpu})` : ''}, ` +
      `${environment.width}x${environment.height} at ${environment.pixelRatio}x. The clock's smallest step was ${environment.clockStep} ms.`,
    ...(software
      ? [
          '',
          'The graphics ran in software here, so the frame rate and GPU time say nothing about a real machine. The CPU times do.',
        ]
      : []),
    '',
    table(
      ['ms per frame', 'median', 'mean', 'p95', 'max'],
      [
        row('CPU: scripts, rendering calls, HUD', cpu),
        ...(gpu ? [row(software ? 'GPU (software: ignore)' : 'GPU', gpu)] : []),
        ...(interval ? [row('Between frames', interval)] : []),
      ],
    ),
    '',
    '## Where the CPU time goes',
    '',
    'Per frame, on average. "own" leaves out what is indented below it.',
    '',
    table(
      ['sample', 'own ms', 'total ms', 'share', 'calls', 'most ms'],
      analysis.tree
        .filter(({ total, max }) => total >= cpu.mean / 1000 || max >= 0.1)
        .slice(0, 60)
        .map(({ name, depth, self, total, share, calls, max }) => [
          `${'· '.repeat(depth)}${name}`,
          ms(self),
          ms(total),
          `${(share * 100).toFixed(1)}%`,
          count(calls),
          ms(max),
        ]),
    ),
    '',
  ];
  if (analysis.slowest.length > 0) {
    out.push(
      '## The slowest frames',
      '',
      ...analysis.slowest.map(({ frame, causes }) => {
        const why = causes.map(({ path, ms: took, usual }) => `\`${path}\` ${ms(took)} ms (usually ${ms(usual)})`);
        return `- Frame ${frame.frame}, ${(frame.at / 1000).toFixed(2)} s in: ${ms(frame.cpu)} ms. ${why.join(', ') || 'No sample explains it.'}`;
      }),
      '',
    );
  }
  const counters = Object.entries(analysis.counters);
  if (counters.length > 0 || allocation) {
    out.push(
      '## Counts per frame',
      '',
      table(
        ['count', 'median', 'mean', 'p95', 'max'],
        [
          ...counters.map(([name, { median, mean, p95, max }]) => [name, ...[median, mean, p95, max].map(count)]),
          ...(allocation ? [['new memory (kB)', '', count(allocation.bytesPerFrame / 1024), '', '']] : []),
        ],
      ),
      '',
    );
  }
  out.push('## What was in the game', '', formatStatistics(after), '');
  return out.join('\n');
}

const signed = (value: number) => `${value > 0 ? '+' : ''}${value.toFixed(2)}`;
const change = (from: number, to: number) =>
  from > 0 ? `${signed(((to - from) / from) * 100).replace(/\.\d+$/, '')}%` : 'new';

/**
 * Two recordings side by side, for before and after a change. Two runs of the same code
 * differ too, so a small difference is said to be one.
 */
export function compareProfiles(before: ProfilerCapture, after: ProfilerCapture): string {
  const from = analyzeProfile(before);
  const to = analyzeProfile(after);
  const out = ['## Compared', ''];
  const { environment: a } = before;
  const { environment: b } = after;
  const where = (it: typeof a) =>
    `"${it.scene}" in ${it.renderer}, ${it.width}x${it.height}${it.gpu ? ` on ${it.gpu}` : ''}`;
  if (where(a) !== where(b)) {
    out.push(`**These do not compare:** one is ${where(a)}, the other ${where(b)}. Record both the same way.`, '');
  }
  const delta = to.cpu.median - from.cpu.median;
  const clear = Math.abs(delta) > Math.max(0.05, from.cpu.median * 0.1);
  out.push(
    clear
      ? `**The CPU takes ${delta < 0 ? 'less' : 'more'} time: ${ms(from.cpu.median)} → ${ms(to.cpu.median)} ms a frame (median, ${change(from.cpu.median, to.cpu.median)}).**`
      : `**No clear difference: ${ms(from.cpu.median)} → ${ms(to.cpu.median)} ms a frame (median). Two runs of the same code differ by this much.**`,
    '',
  );
  const old = new Map(from.tree.map((row) => [row.path, row]));
  const paths = new Set([...from.tree, ...to.tree].map((row) => row.path));
  const now = new Map(to.tree.map((row) => [row.path, row]));
  const rows = [...paths]
    .map((path) => ({ path, was: old.get(path)?.self ?? 0, is: now.get(path)?.self ?? 0 }))
    .filter(({ was, is }) => Math.abs(is - was) >= Math.max(0.01, was * 0.1))
    .sort((x, y) => Math.abs(y.is - y.was) - Math.abs(x.is - x.was))
    .slice(0, 15);
  if (rows.length > 0) {
    out.push(
      table(
        ['own ms per frame', 'before', 'after', 'difference', ''],
        rows.map(({ path, was, is }) => [path, ms(was), ms(is), signed(is - was), change(was, is)]),
      ),
      '',
    );
  }
  const names = new Set([...Object.keys(from.counters), ...Object.keys(to.counters)]);
  const counts = [...names]
    .map((name) => ({ name, was: from.counters[name]?.mean ?? 0, is: to.counters[name]?.mean ?? 0 }))
    .filter(({ was, is }) => Math.abs(is - was) > Math.max(0.5, was * 0.02));
  if (counts.length > 0) {
    out.push(
      table(
        ['count per frame (mean)', 'before', 'after', ''],
        counts.map(({ name, was, is }) => [name, count(was), count(is), change(was, is)]),
      ),
      '',
    );
  }
  return out.join('\n');
}
