/**
 * Records the game while it runs and says where the time goes: which script, which part of
 * rendering, which HUD component, which function on which line, and what to do about it.
 *
 *   bun run profile                                   # build, play 5 seconds in headless Chromium, print the result
 *   bun run profile --scene Frontier --seconds 10
 *   bun run profile --click 640,400 --key Space       # record while something happens
 *   bun run profile --key KeyN --wait 2000 --record --key Space   # reach a state first, then record
 *   bun run profile --scene Frontier --players 2      # two players in a local room; the host is recorded (--on 2: the guest)
 *
 *   bun run profile --name before                     # keep this one as .profiles/before/
 *   bun run profile --compare before                  # after the change: record again and show the difference
 *
 *   bun run profile --live                            # the game a person has open under `bun run dev`, on their machine
 *   bun run profile --read .reports/latest/profile.json   # a recording that exists already
 *
 * Actions (--click x,y / --key Code / --wait ms / --eval js / --on N) run in the order given,
 * during the recording; the ones before `--record` run before it. `--budget 8.3` is what a
 * frame may take (for 120 frames a second; default 16.7 ms). `--throttle 4` slows the
 * processor down four times, for a guess at a weak machine. `--width`, `--height` and
 * `--renderer webgpu` as in `bun run screenshot`.
 *
 * It builds what ships (a release build, with class names kept). There is no graphics card
 * here, so the frame rate means nothing and the default is a small WebGL2 view, which keeps
 * software rendering out of the way: judge the CPU times. `--live` has the real frame rate.
 *
 * `.profiles/<name>/` (default `latest`; the one before becomes `previous`) holds:
 *   profile.md         everything that is printed
 *   profile.json       the recording, for --read and --compare
 *   cpu.cpuprofile     every function; opens in Chrome's Performance panel and on speedscope.app
 */
import { cp, mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { compareProfiles, formatProfile, table } from '../packages/devtools/src/profile/format';
import { DEFAULT_BUDGET } from '../packages/devtools/src/profile/analyze';
import { DEV_ENDPOINTS, type ReportRequest } from '../packages/devtools/src/protocol';
import type { ProfilerCapture } from '../packages/engine/src/core/ProfilerRecorder';
import {
  buildGame,
  launchBrowser,
  loadPlaywright,
  openPlayers,
  type PageAction,
  pageAction,
  runAction,
  serveGame,
  withQuery,
} from './browser';
import {
  allocations,
  type CpuProfile,
  type FunctionCost,
  functionTimes,
  type HeapProfileNode,
  locateInBuild,
  withSources,
} from './cpuprofile';
import { queueThisProcess } from './queue';

const root = path.resolve(import.meta.dir, '..');
const profiles = path.join(root, '.profiles');

// The actions keep their order; parseArgs takes the rest.
const before: PageAction[] = [];
const during: PageAction[] = [];
const rest: string[] = [];
const args = Bun.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const flag = args[i] ?? '';
  if (flag === '--record') {
    before.push(...during.splice(0));
    continue;
  }
  const action = pageAction(flag, () => {
    const next = args[++i];
    if (next === undefined) throw new Error(`${flag} needs a value`);
    return next;
  });
  if (action) during.push(action);
  else rest.push(flag);
}
const { values } = parseArgs({
  args: rest,
  options: {
    scene: { type: 'string', default: '' },
    renderer: { type: 'string', default: 'webgl2' },
    seconds: { type: 'string', default: '5' },
    settle: { type: 'string', default: '1500' },
    width: { type: 'string', default: '640' },
    height: { type: 'string', default: '360' },
    players: { type: 'string', default: '1' },
    budget: { type: 'string', default: String(DEFAULT_BUDGET) },
    throttle: { type: 'string', default: '1' },
    name: { type: 'string', default: 'latest' },
    compare: { type: 'string' },
    'no-build': { type: 'boolean', default: false },
    live: { type: 'boolean', default: false },
    url: { type: 'string', default: `http://localhost:${process.env.PORT || 3000}` },
    read: { type: 'string' },
  },
});
function number(flag: 'seconds' | 'settle' | 'width' | 'height' | 'players' | 'budget' | 'throttle'): number {
  const value = Number(values[flag]);
  if (!(value > 0) && !(flag === 'settle' && value === 0))
    fail(`--${flag} needs a number above 0, not "${values[flag]}".`);
  return value;
}
function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
/** A recording's folder. A name is a name, never a path that leaves `.profiles`. */
function folderOf(name: string): string {
  if (!/^[\w][\w.-]*$/.test(name)) fail(`"${name}" is not a name for a recording: use letters, digits, - and _.`);
  return path.join(profiles, name);
}

const budget = number('budget');
const readCapture = async (file: string): Promise<ProfilerCapture> => {
  const source = Bun.file(file);
  if (!(await source.exists())) fail(`${path.relative(process.cwd(), file)} does not exist.`);
  return (await source.json()) as ProfilerCapture;
};
// Looked at first: finding out after the recording that there is nothing to compare with is too late.
const baseline = values.compare ? await readCapture(path.join(folderOf(values.compare), 'profile.json')) : null;

/** What was recorded, and Markdown that only this kind of recording has. */
interface Recording {
  capture: ProfilerCapture;
  extra: string[];
  cpuProfile?: CpuProfile;
}

/** Asks the page a person has open for a recording. */
async function recordLive(): Promise<Recording> {
  const seconds = number('seconds');
  console.log(`Recording the open game for ${seconds} s...`);
  const request: ReportRequest = { note: `bun run profile --live, ${seconds} s`, seconds };
  const response = await fetch(new URL(DEV_ENDPOINTS.requestReport, values.url), {
    method: 'POST',
    body: JSON.stringify(request),
  }).catch(() =>
    fail(
      `No dev server at ${values.url}. Start it with \`bun run dev\` and open the game in a browser, or leave out --live.`,
    ),
  );
  const answer = (await response.json().catch(() => ({}))) as { path?: string; error?: string };
  if (!response.ok || !answer.path) fail(answer.error ?? `The dev server answered ${response.status}.`);
  const capture = await readCapture(path.join(root, answer.path, 'profile.json'));
  return {
    capture,
    extra: [
      `A development build on a person's machine; the whole report is in \`${answer.path}/\`. ` +
        'For the time per function run `bun run profile` without --live.',
      '',
    ],
  };
}

/** The profiler's own work: true, but nobody's to fix, and gone when nothing records. */
const isProfiler = ({ name, where }: FunctionCost) =>
  /core\/(Profiler|ProfilerRecorder|statistics)\.ts/.test(where) || name === 'get memory';

/** `costs` as a table; `all` is what the shares are of, `scale` turns the numbers into `unit` per frame. */
function functionTable(
  title: string,
  note: string,
  { costs, all, scale, unit }: { costs: readonly FunctionCost[]; all: number; scale: number; unit: 'ms' | 'kB' },
): string[] {
  const show = (value: number) => (value / scale).toFixed(unit === 'ms' ? 3 : 1);
  const rows = costs
    .filter(({ total }) => total > all * 0.003)
    .slice(0, 20)
    .map(({ name, where, self, total }) => [
      `${name}${where ? ` \`${where}\`` : ''}`,
      show(self),
      show(total),
      `${((self / all) * 100).toFixed(1)}%`,
    ]);
  return [`## ${title}`, '', note, '', table(['function', `own ${unit}`, `with calls ${unit}`, 'own share'], rows), ''];
}

/**
 * The project's own functions by all they cause, which a list by own time hides among
 * PlayCanvas's. The frame loop itself causes everything, so it is left out.
 */
function ownCode(costs: readonly FunctionCost[]): FunctionCost[] {
  return costs
    .filter(({ name, where }) => /^(game|packages)\//.test(where) && name !== '_send')
    .filter(({ where }) => !/core\/(Engine|Lifecycle)\.ts/.test(where))
    .toSorted((a, b) => b.total - a.total);
}

async function recordHeadless(): Promise<Recording> {
  const seconds = number('seconds');
  const throttle = number('throttle');
  const playwright = await loadPlaywright();
  await queueThisProcess('profile', 700);
  if (!values['no-build']) buildGame(root, ['--keep-names']);
  const server = serveGame(root, { isolated: true });
  const browser = await launchBrowser(playwright, ['--enable-precise-memory-info']);
  const errors: string[] = [];
  try {
    const context = await browser.newContext({
      viewport: { width: number('width'), height: number('height') },
      deviceScaleFactor: 1,
    });
    const url = withQuery(server.url.href, { scene: values.scene, renderer: values.renderer });
    const players = await openPlayers(context, url, Math.min(8, Math.trunc(number('players'))), errors);
    let [current] = players as [(typeof players)[number]];
    // The first frames build the scene and compile shaders and code: that is loading, not playing.
    await current.page.waitForTimeout(number('settle'));
    for (const action of before) current = await runAction(action, current, players);

    const recorded = current.page;
    const session = await context.newCDPSession(recorded);
    if (throttle > 1) await session.send('Emulation.setCPUThrottlingRate', { rate: throttle });
    await session.send('Profiler.enable');
    await session.send('Profiler.setSamplingInterval', { interval: 250 });
    await session.send('HeapProfiler.startSampling', {
      samplingInterval: 8192,
      // Without these only what is still in use at the end is listed, and garbage is the point.
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
    await session.send('Profiler.start');
    await recorded.evaluate(
      `synergy.Profiler.enabled = true; synergy.Profiler.maxFrames = ${Math.ceil(seconds * 250)}`,
    );
    // Starting the recorders is a slow frame of its own.
    await recorded.waitForTimeout(300);
    await recorded.evaluate('synergy.Profiler.clear()');
    const end = performance.now() + seconds * 1000;
    for (const action of during) current = await runAction(action, current, players);
    await recorded.waitForTimeout(Math.max(0, end - performance.now()));
    const capture = JSON.parse(
      (await recorded.evaluate('JSON.stringify(synergy.Profiler.capture())')) as string,
    ) as ProfilerCapture;
    const { profile } = (await session.send('Profiler.stop')) as { profile: CpuProfile };
    const heap = (await session.send('HeapProfiler.stopSampling')) as { profile: { head: HeapProfileNode } };

    const locate = locateInBuild(root, path.join(root, 'dist'));
    const frames = Math.max(1, capture.frames.length);
    const functions = functionTimes(profile, locate).filter((cost) => !isProfiler(cost));
    const memory = allocations(heap.profile.head, locate).filter((cost) => cost.where !== '' && !isProfiler(cost));
    const sum = (costs: readonly FunctionCost[]) => costs.reduce((total, { self }) => total + self, 0);
    const time = { all: sum(functions), scale: frames, unit: 'ms' as const };
    const extra = [
      ...(throttle > 1 ? [`The processor was slowed down ${throttle} times.`, ''] : []),
      ...functionTable(
        'The most expensive functions',
        'Milliseconds per frame, sampled. The line is where the function begins. "(program)" is the browser itself, "(garbage collector)" is cleaning up memory.',
        { costs: functions, ...time },
      ),
      ...functionTable(
        "The project's own functions, with everything they call",
        'The same, for `game/` and `packages/` only, by what each one causes.',
        { costs: ownCode(functions), ...time },
      ),
      ...functionTable(
        'What asks for memory',
        'Kilobytes per frame, estimated from samples. All of it has to be cleaned up again.',
        { costs: memory, all: sum(memory), scale: frames * 1024, unit: 'kB' },
      ),
    ];
    const logged = players.flatMap(({ logLines }) => logLines.filter((line) => /\] (ERROR|WARN) /.test(line)));
    if (logged.length > 0) {
      const shown = [...new Set(logged.map((line) => line.replace(/^\[.*?\] /, '')))].slice(0, 8);
      extra.push('## Errors and warnings the page logged', '', '```', ...shown, '```', '');
    }
    return { capture, extra, cpuProfile: withSources(profile, locate) };
  } finally {
    await browser.close();
    await server.stop(true);
  }
}

let recording: Recording;
if (values.read) recording = { capture: await readCapture(path.resolve(values.read)), extra: [] };
else if (values.live) recording = await recordLive();
else recording = await recordHeadless();

const { capture, extra, cpuProfile } = recording;
const text = [
  `# Profile${values.scene ? ` of ${values.scene}` : ''}`,
  '',
  ...(baseline ? [compareProfiles(baseline, capture)] : []),
  formatProfile(capture, budget),
  ...extra,
].join('\n');
console.log(text);

if (!values.read) {
  const folder = folderOf(values.name);
  if (values.name === 'latest') {
    const previous = path.join(profiles, 'previous');
    await rm(previous, { recursive: true, force: true });
    await rename(folder, previous).catch(() => {}); // there is none the first time
  }
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  await Bun.write(path.join(folder, 'profile.md'), text);
  await Bun.write(path.join(folder, 'profile.json'), JSON.stringify(capture));
  if (cpuProfile) await Bun.write(path.join(folder, 'cpu.cpuprofile'), JSON.stringify(cpuProfile));
  if (values.name !== 'latest') {
    const latest = path.join(profiles, 'latest');
    await rm(latest, { recursive: true, force: true });
    await cp(folder, latest, { recursive: true });
  }
  console.log(
    `Saved ${path.relative(process.cwd(), folder)}/: profile.md (this text), profile.json${cpuProfile ? ', cpu.cpuprofile' : ''}`,
  );
  if (!values.compare) {
    console.log(
      values.name === 'latest'
        ? 'Before changing anything, keep it with `--name before`; afterwards `bun run profile --compare before`.'
        : `After the change: bun run profile --compare ${values.name}`,
    );
  }
}
process.exit(0);
