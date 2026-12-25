import { afterEach, describe, expect, test } from 'bun:test';
import { Engine, GameObject, MonoBehaviour, Profiler, type ProfilerCapture, type ProfilerFrame } from '@synergy/engine';
import { LogCapture } from '../src/logs';
import { analyzeProfile, UNSAMPLED } from '../src/profile/analyze';
import { compareProfiles, formatProfile } from '../src/profile/format';
import { buildReport } from '../src/report';

/** What a recording is said to mean. The recordings are written by hand, so the times are known. */
const scene = {
  gameObjects: 10,
  activeGameObjects: 10,
  components: { Unit: 5 },
  updates: { update: 5, lateUpdate: 0, fixedUpdate: 0 },
  coroutines: 0,
  tweens: 0,
  colliders: 0,
  meshes: 5,
  triangles: 100,
  materials: 1,
  distinctMeshes: 1,
  lights: 1,
  shadowLights: 0,
  textures: 1,
  largestTextures: [],
  graphicsMemory: { textures: 0, geometry: 0, buffers: 0 },
};

const SAMPLES = [
  { name: 'Update', parent: -1 },
  { name: 'Unit.update', parent: 0 },
  { name: 'Render', parent: -1 },
  { name: 'HUD', parent: -1 },
  { name: 'Panel', parent: 3 },
];
const UPDATE = 0;
const UNIT = 1;
const RENDER = 2;
const HUD = 3;
const PANEL = 4;

/** `count` frames that all take `cpu` ms; `change` makes some of them different. */
function recording(
  count: number,
  frame: Partial<ProfilerFrame>,
  change: (index: number) => Partial<ProfilerFrame> = () => ({}),
  extra: Partial<ProfilerCapture> = {},
): ProfilerCapture {
  return {
    version: 1,
    environment: {
      scene: 'Test',
      renderer: 'webgl2',
      gpu: 'Some GPU',
      width: 800,
      height: 600,
      pixelRatio: 1,
      clockStep: 0.1,
    },
    samples: SAMPLES,
    frames: Array.from({ length: count }, (_, index) => ({
      frame: index + 1,
      at: index * 16.7,
      interval: 16.7,
      cpu: 1,
      gpu: 2,
      heap: null,
      counters: {},
      samples: [],
      ...frame,
      ...change(index),
    })),
    before: scene,
    after: scene,
    ...extra,
  };
}
const titles = (capture: ProfilerCapture) =>
  analyzeProfile(capture).findings.map(({ level, title }) => `${level}: ${title}`);

describe('the numbers', () => {
  test("a sample's own time leaves out what is inside it, and the rest of the frame has a row", () => {
    const { tree, cpu } = analyzeProfile(recording(10, { cpu: 10, samples: [UPDATE, 6, 1, UNIT, 4, 8, RENDER, 3, 1] }));
    expect(cpu).toEqual({ mean: 10, median: 10, p95: 10, max: 10 });
    expect(tree.map(({ path, self, total, calls }) => [path, self, total, calls])).toEqual([
      ['Update', 2, 6, 1],
      ['Update/Unit.update', 4, 4, 8],
      ['Render', 3, 3, 1],
      [UNSAMPLED, 1, 1, 1],
    ]);
  });

  test('a sample that ran in some frames is averaged over all of them, with its most kept', () => {
    const { tree } = analyzeProfile(recording(10, { cpu: 5 }, (i) => (i === 0 ? { samples: [UPDATE, 5, 1] } : {})));
    expect(tree[0]).toMatchObject({ path: 'Update', total: 0.5, max: 5, calls: 0.1, seen: 1 });
  });
});

describe('the findings', () => {
  test('a game that keeps up has none, and is told to leave it at that', () => {
    const fine = recording(100, { cpu: 3, samples: [UPDATE, 1, 1, UNIT, 0.5, 5] });
    expect(titles(fine)).toEqual([]);
    expect(formatProfile(fine)).toContain('There is no reason to optimise anything');
  });

  test('too slow on the CPU names the script that takes the time', () => {
    const slow = recording(100, { cpu: 20, samples: [UPDATE, 17, 1, UNIT, 16, 8] });
    expect(titles(slow)).toEqual([
      'problem: The CPU takes longer than a frame may: 20.00 ms at the 95th percentile, of 16.67 ms',
      'problem: `Update/Unit.update` takes 16.00 ms per frame, 80% of the CPU time',
    ]);
  });

  test('too slow on the GPU says that scripts are not the reason; a software renderer is not judged', () => {
    const slow = recording(100, { cpu: 3, gpu: 30, interval: 33 });
    expect(titles(slow)).toEqual([
      'problem: The GPU takes longer than a frame may: 30.00 ms at the 95th percentile, of 16.67 ms',
    ]);
    const software = { ...slow, environment: { ...slow.environment, gpu: 'Google SwiftShader' } };
    expect(titles(software)).toEqual([]);
  });

  test('a stutter is put down to what took longer than it usually does', () => {
    const stutter = recording(100, { cpu: 2, samples: [UPDATE, 1.5, 1, UNIT, 1, 5] }, (i) =>
      i === 50 ? { cpu: 41, samples: [UPDATE, 40.5, 1, UNIT, 40, 5] } : {},
    );
    const { slowest, findings } = analyzeProfile(stutter);
    expect(slowest.map(({ frame, causes }) => [frame.frame, causes[0]?.path])).toEqual([[51, 'Update/Unit.update']]);
    expect(findings[0]?.detail).toContain('In frame 51 it was `Update/Unit.update`: 40.00 ms');
  });

  test('a HUD component that renders in every frame is named; one that renders now and then is not', () => {
    const panel = { samples: [HUD, 1, 1, PANEL, 0.9, 1] };
    expect(titles(recording(100, { cpu: 2, ...panel }))).toEqual([
      'warning: The HUD component `Panel` renders in every frame',
    ]);
    expect(titles(recording(100, { cpu: 2 }, (i) => (i % 10 === 0 ? panel : {})))).toEqual([]);
  });

  test('objects that pile up are named by their components', () => {
    const after = { ...scene, gameObjects: 210, components: { Unit: 5, Bullet: 200 } };
    const [finding] = analyzeProfile(recording(100, {}, undefined, { after })).findings;
    expect(finding?.title).toStartWith('GameObjects grew from 10 to 210');
    expect(finding?.detail).toContain('Bullet +200');
  });

  test('memory is counted where the heap is measured, and not where the browser repeats one number', () => {
    const growing = recording(100, {}, (i) => ({ heap: 10_000_000 + (i % 20) * 500_000 }));
    expect(analyzeProfile(growing).allocation).toEqual({ bytesPerFrame: 500_000, collections: 4 });
    expect(titles(growing)).toEqual(['warning: 488 kB of new memory a frame']);
    expect(analyzeProfile(recording(100, { heap: 10_000_000 })).allocation).toBeNull();
  });

  test('no frames is a finding, not an exception', () => {
    expect(titles(recording(0, {}))).toEqual(['problem: No frames were recorded']);
    expect(formatProfile(recording(0, {}))).toContain('Nothing was recorded.');
  });
});

describe('comparing', () => {
  const slow = recording(100, { cpu: 10, samples: [UPDATE, 9, 1, UNIT, 8, 5] });
  const fast = recording(100, { cpu: 4, samples: [UPDATE, 3, 1, UNIT, 2, 5] });

  test('says what became faster', () => {
    const text = compareProfiles(slow, fast);
    expect(text).toContain('**The CPU takes less time: 10.00 → 4.00 ms a frame (median, -60%).**');
    expect(text).toContain('| Update/Unit.update | 8.00 | 2.00 | -6.00 | -75% |');
  });

  test('the same again is no difference, and two different scenes do not compare', () => {
    expect(compareProfiles(slow, slow)).toContain('No clear difference');
    const elsewhere = { ...slow, environment: { ...slow.environment, scene: 'Other' } };
    expect(compareProfiles(slow, elsewhere)).toContain('These do not compare');
  });
});

describe('a report', () => {
  let engine: Engine | null = null;
  afterEach(() => {
    engine?.dispose();
    engine = null;
  });

  test('has the performance of the frames before it while the profiler records, and nothing about it otherwise', async () => {
    class Unit extends MonoBehaviour {
      update() {}
    }
    engine = Engine.createHeadless();
    new GameObject('U').addComponent(Unit);
    engine.stepFrames(5);
    expect(Object.keys((await buildReport(engine, new LogCapture())).files)).not.toContain('performance.md');
    Profiler.enabled = true;
    engine.stepFrames(5);
    const { files } = await buildReport(engine, new LogCapture());
    // Real times, so neither the verdict nor which samples are large enough to be listed is certain.
    expect(files['summary.md']).toContain('- Performance, last 5 frames: ');
    expect(files['performance.md']).toStartWith('## Result');
    const capture = JSON.parse(files['profile.json'] ?? '') as ProfilerCapture;
    expect(capture.frames.length).toBe(5);
    expect(capture.samples.map(({ name }) => name)).toContain('Unit.update');
  });
});
