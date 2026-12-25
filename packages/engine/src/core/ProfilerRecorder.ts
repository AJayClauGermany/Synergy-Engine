import type { Engine } from './Engine';
import { collectStatistics, type SceneStatistics } from './statistics';
import { typeNameOf } from './typeNames';

/** One named stretch of work. Samples nest: `parent` is an index into the same list, or -1 at the top. */
export interface ProfilerSampleInfo {
  readonly name: string;
  readonly parent: number;
}

/** What one frame did. Times are milliseconds of real time. */
export interface ProfilerFrame {
  /** `Time.frameCount` of this frame. */
  readonly frame: number;
  /** When it began, counted from the start of the recording. */
  readonly at: number;
  /** From the start of this frame to the start of the next: 16.7 at 60 frames per second. 0 for `engine.step()`. */
  readonly interval: number;
  /** What the main thread spent on the game in this frame: scripts, handing work to the GPU, and the HUD. */
  readonly cpu: number;
  /** What the GPU spent, where the browser can say. The reading is a few frames old when it arrives. */
  readonly gpu: number | null;
  /** JavaScript heap in bytes at the end of the frame (Chromium only). */
  readonly heap: number | null;
  /** Draw calls and other counts, the engine's and those of `Profiler.count`. */
  readonly counters: Readonly<Record<string, number>>;
  /** The samples taken, three numbers each: index into `ProfilerCapture.samples`, milliseconds, calls. */
  readonly samples: readonly number[];
}

/** Where a recording was made. Times from two different machines do not compare. */
export interface ProfilerEnvironment {
  /** The active scene when the recording was read. */
  readonly scene: string;
  /** `webgpu`, `webgl2` or `headless`. */
  readonly renderer: string;
  /** The graphics card as the browser names it, or `''`. "SwiftShader" is software: its GPU times mean nothing. */
  readonly gpu: string;
  readonly width: number;
  readonly height: number;
  readonly pixelRatio: number;
  /** The smallest step the clock can show, in milliseconds. A single shorter sample reads as 0 or as one step. */
  readonly clockStep: number;
}

/** A recording as plain data: it survives JSON, so it can be saved, sent and compared. */
export interface ProfilerCapture {
  readonly version: 1;
  readonly environment: ProfilerEnvironment;
  readonly samples: readonly ProfilerSampleInfo[];
  readonly frames: readonly ProfilerFrame[];
  /** The game when recording began or the last scene finished loading, and now. What keeps growing between them is never cleaned up. */
  readonly before: SceneStatistics;
  readonly after: SceneStatistics;
}

interface Node {
  readonly name: string;
  readonly parent: Node | null;
  readonly id: number;
  readonly children: Map<string, Node>;
  ms: number;
  calls: number;
}

interface OpenSample {
  node: Node;
  start: number;
  /** Opened by `Profiler.beginSample`, not by the engine. */
  user: boolean;
}

/** The parts of PlayCanvas's frame statistics that are read here. */
interface RenderStats {
  frame: Record<'cullTime' | 'sortTime' | 'shadowMapTime' | 'forwardTime' | 'materials' | 'shaders', number>;
  drawCalls: { total: number; shadow: number; culled?: number };
}

const now = () => performance.now();
const round = (ms: number) => Math.round(ms * 10_000) / 10_000;

function heapSize(): number | null {
  const { memory } = performance as { memory?: { usedJSHeapSize: number } };
  return memory?.usedJSHeapSize ?? null;
}

/** Browsers blur their clock (0.1 ms in most pages, 0.005 in an isolated one). This measures by how much. */
function clockStep(): number {
  let smallest = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 5; i++) {
    const start = now();
    let next = start;
    for (let spins = 0; next === start && spins < 1_000_000; spins++) next = now();
    if (next > start) smallest = Math.min(smallest, next - start);
  }
  return Number.isFinite(smallest) ? round(smallest) : 0;
}

/** `UnitView.update`, worked out once per class and message instead of on every call. */
const messageNames = new WeakMap<object, Record<string, string>>();
function messageLabel(target: object, message: string): string {
  const type = target.constructor;
  let labels = messageNames.get(type);
  if (!labels) messageNames.set(type, (labels = {}));
  return (labels[message] ??= `${typeNameOf(target)}.${message}`);
}

/**
 * @internal Measures the frames of one engine. `engine.profiler` is this while recording and
 * `null` otherwise, so that a game that is not being profiled pays for one comparison.
 *
 * Whoever opens a sample keeps the number `begin` returned and gives it to `end`, which
 * also closes whatever was left open inside. An exception, or a script that forgets
 * `Profiler.endSample()`, can therefore spoil its own sample and no other.
 */
export class ProfilerRecorder {
  capacity = 600;
  private readonly nodes: Node[] = [];
  private readonly root: Node = { name: '', parent: null, id: -1, children: new Map(), ms: 0, calls: 0 };
  private current = this.root;
  private readonly open: OpenSample[] = [];
  private depth = 0;
  private touched: Node[] = [];
  private counters: Record<string, number> = {};
  private frames: ProfilerFrame[] = [];
  private startedAt = now();
  private frameStart: number | null = null;
  /** When the engine's part of the frame ended; the HUD may still draw after it. */
  private loopEnd: number | null = null;
  /** Time in outermost samples since `loopEnd`. */
  private late = 0;
  private before: SceneStatistics;
  private readonly clockStep = clockStep();
  private readonly warned = new Set<string>();

  constructor(private readonly engine: Engine) {
    this.before = collectStatistics(engine);
  }

  // ---- Samples ------------------------------------------------------------------------

  /** Opens a sample inside the one that is open now. Give the result to `end`. */
  begin(name: string, user = false): number {
    const mark = this.depth;
    let node = this.current.children.get(name);
    if (!node) {
      node = { name, parent: this.current, id: this.nodes.length, children: new Map(), ms: 0, calls: 0 };
      this.nodes.push(node);
      this.current.children.set(name, node);
    }
    this.current = node;
    const slot = this.open[this.depth++];
    // The slots are reused: a profiler that makes garbage would measure itself.
    if (slot) {
      slot.node = node;
      slot.user = user;
      slot.start = now();
    } else {
      this.open.push({ node, user, start: now() });
    }
    return mark;
  }

  /** Opens a sample for a message sent to a script: `UnitView.update`. */
  beginMessage(target: object, message: string): number {
    return this.begin(messageLabel(target, message));
  }

  end(mark: number): void {
    const time = now();
    while (this.depth > mark + 1) {
      const left = this.open[this.depth - 1];
      if (left?.user) this.complain(left.node, mark >= 0 ? this.open[mark]?.node : undefined);
      this.pop(time);
    }
    if (this.depth > mark && mark >= 0) this.pop(time);
  }

  /** `Profiler.endSample()`: closes the sample a script opened last. */
  endUser(): void {
    if (this.open[this.depth - 1]?.user && this.depth > 0) {
      this.end(this.depth - 1);
    } else if (this.frames.length > 0) {
      // (In the first frame the matching beginSample may have come before recording did.)
      this.warnOnce(
        `end ${this.current.name}`,
        `Profiler.endSample() was called${this.current.name ? ` in ${this.current.name}` : ''} with no sample open. ` +
          'Each call needs a Profiler.beginSample(name) before it, in the same message.',
      );
    }
  }

  /** Time that something else measured, as a sample inside `parent` (a path from the top). */
  private add(path: readonly string[], ms: number): void {
    let node = this.root;
    for (const name of path) {
      const next = node.children.get(name);
      if (next) {
        node = next;
        continue;
      }
      const made: Node = { name, parent: node, id: this.nodes.length, children: new Map(), ms: 0, calls: 0 };
      this.nodes.push(made);
      node.children.set(name, made);
      node = made;
    }
    if (node.calls === 0) this.touched.push(node);
    node.ms += ms;
    node.calls++;
  }

  private pop(time: number): void {
    const sample = this.open[--this.depth];
    if (!sample) return;
    const { node } = sample;
    const ms = time - sample.start;
    if (node.calls === 0) this.touched.push(node);
    node.ms += ms;
    node.calls++;
    this.current = node.parent ?? this.root;
    if (this.depth === 0 && this.loopEnd !== null) this.late += ms;
  }

  count(name: string, amount: number): void {
    this.counters[name] = (this.counters[name] ?? 0) + amount;
  }

  private complain(node: Node, inside: Node | undefined): void {
    this.warnOnce(
      `begin ${node.name}`,
      `Profiler.beginSample("${node.name}")${inside ? ` in ${inside.name}` : ''} was not closed: a return, an exception or ` +
        `an await came before Profiler.endSample(). Use Profiler.sample("${node.name}", () => { ... }), which always closes.`,
    );
  }

  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    console.warn(message);
  }

  // ---- Frames -------------------------------------------------------------------------

  /** A frame begins; the one before it is finished. `interval` is the real time between the two. */
  beginFrame(interval: number): void {
    this.finishFrame(interval, true);
    this.frameStart = now();
  }

  /** The engine is done with this frame. What the HUD still draws before the next one is added to it. */
  endLoop(): void {
    if (this.frameStart !== null) this.loopEnd = now();
  }

  /** Files the open frame. `rendered` says whether PlayCanvas's counters are about it. */
  finishFrame(interval: number, rendered: boolean): void {
    const start = this.frameStart;
    this.frameStart = null;
    if (this.depth > 0) this.end(-1);
    if (start !== null) {
      const { engine } = this;
      const loopEnd = this.loopEnd ?? now();
      if (rendered && !engine.isHeadless) this.addRenderStats();
      const samples: number[] = [];
      for (const node of this.touched) samples.push(node.id, round(node.ms), node.calls);
      this.frames.push({
        frame: engine.time.frameCount,
        at: round(start - this.startedAt),
        interval: round(interval),
        cpu: round(loopEnd - start + this.late),
        gpu: engine.app.graphicsDevice.gpuProfiler?.frameTime ?? null,
        heap: heapSize(),
        counters: this.counters,
        samples,
      });
      // Dropped a hundred at a time: moving the whole list every frame would show up in it.
      if (this.frames.length >= this.capacity + 100) this.frames.splice(0, this.frames.length - this.capacity);
    }
    this.forgetFrame();
  }

  private forgetFrame(): void {
    for (const node of this.touched) {
      node.ms = 0;
      node.calls = 0;
    }
    this.touched = [];
    this.counters = {};
    this.loopEnd = null;
    this.late = 0;
  }

  /** PlayCanvas keeps its own times inside `render()`. They become samples under "Render". */
  private addRenderStats(): void {
    const { frame, drawCalls } = this.engine.app.stats as unknown as RenderStats;
    if (this.root.children.get('Render')?.calls) {
      this.add(['Render', 'Culling'], frame.cullTime);
      this.add(['Render', 'Sorting'], frame.sortTime);
      this.add(['Render', 'Shadow maps'], frame.shadowMapTime);
      this.add(['Render', 'Draw calls'], frame.forwardTime);
    }
    Object.assign(this.counters, {
      'draw calls': drawCalls.total,
      'shadow draw calls': drawCalls.shadow,
      'meshes culled': drawCalls.culled ?? 0,
      'material switches': frame.materials,
      'shader switches': frame.shaders,
    });
  }

  /** Forgets every frame and starts the clock again. */
  clear(): void {
    this.frames = [];
    this.startedAt = now();
    // The frame that is open began before the clock did.
    this.frameStart = null;
    this.before = collectStatistics(this.engine);
  }

  /** A scene has loaded: what there is now is what it starts with, not something that grew. */
  sceneLoaded(): void {
    this.before = collectStatistics(this.engine);
  }

  /** Recording stopped: a frame that is half measured is dropped. */
  pause(): void {
    this.depth = 0;
    this.current = this.root;
    this.frameStart = null;
    this.forgetFrame();
  }

  /** The last `count` frames and the samples in them, without the rest of a capture: cheap enough to show live. */
  recent(count = this.capacity): Pick<ProfilerCapture, 'samples' | 'frames'> {
    const frames = this.frames.slice(-count);
    // Only the samples these frames hold, with their parents, numbered again from 0.
    const used = new Set<Node>();
    for (const { samples } of frames) {
      for (let i = 0; i < samples.length; i += 3) {
        for (let node = this.nodes[samples[i] ?? -1]; node && node !== this.root; node = node.parent ?? undefined) {
          if (used.has(node)) break;
          used.add(node);
        }
      }
    }
    // A parent is always made before its children, so the order of the ids is the order of the tree.
    const kept = this.nodes.filter((node) => used.has(node));
    const newId = new Map(kept.map((node, index) => [node.id, index]));
    return {
      samples: kept.map((node) => ({ name: node.name, parent: newId.get(node.parent?.id ?? -1) ?? -1 })),
      frames: frames.map((frame) => ({
        ...frame,
        samples: frame.samples.map((value, index) => (index % 3 === 0 ? (newId.get(value) ?? -1) : value)),
      })),
    };
  }

  capture(): ProfilerCapture {
    const { engine } = this;
    const device = engine.app.graphicsDevice as {
      deviceType?: string;
      unmaskedRenderer?: string;
      gpuAdapter?: { info?: { description?: string; device?: string; vendor?: string; architecture?: string } };
      maxPixelRatio?: number;
    };
    const adapter = device.gpuAdapter?.info;
    return {
      version: 1,
      environment: {
        scene: engine.scenes.activeScene.name,
        renderer: engine.isHeadless ? 'headless' : String(device.deviceType),
        gpu:
          device.unmaskedRenderer ||
          adapter?.description ||
          [adapter?.vendor, adapter?.architecture, adapter?.device].filter(Boolean).join(' '),
        ...engine.canvasSize,
        pixelRatio: engine.isHeadless ? 1 : (device.maxPixelRatio ?? 1),
        clockStep: this.clockStep,
      },
      ...this.recent(),
      before: this.before,
      after: collectStatistics(engine),
    };
  }
}
