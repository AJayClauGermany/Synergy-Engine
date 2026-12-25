import { ProfilerRecorder, type ProfilerCapture } from './ProfilerRecorder';
import { currentEngine, currentEngineOrNull } from './runtime';

const RECORDER = 'profiler';

/**
 * Unity's `Profiler`: how long each part of a frame takes. While it records, the engine
 * times its own phases and every script message by itself (`UnitView.update`), so most
 * questions need no code. To look inside one script, name a part of it:
 *
 *   update() {
 *     const path = Profiler.sample('find path', () => findPath(from, to, options));
 *   }
 *
 * `bun run profile` records the game in a browser and says where the time went; a
 * development build records all the time, for its reports and the editor's Profiler
 * (docs/profiling.md). When nothing records, a sample costs next to nothing, so useful
 * ones can stay in the code.
 *
 * In a test, on a headless engine:
 *
 *   Profiler.enabled = true;
 *   engine.stepFrames(100);
 *   const { frames, samples } = Profiler.capture();
 */
export class Profiler {
  /**
   * Whether frames are being recorded. Off by default, in a release build too: it can be
   * switched on there. Switching it off keeps what was recorded.
   */
  static get enabled(): boolean {
    return (currentEngineOrNull()?.profiler ?? null) !== null;
  }

  static set enabled(value: boolean) {
    const engine = currentEngine();
    if (value === (engine.profiler !== null)) return;
    const gpu = engine.app.graphicsDevice.gpuProfiler;
    if (gpu) gpu.enabled = value;
    if (value) {
      engine.profiler = Profiler.recorder();
    } else {
      engine.profiler?.pause();
      engine.profiler = null;
    }
  }

  /** How many frames are kept; older ones are dropped. Default 600. Unity: "Frame Count" in its preferences. */
  static get maxFrames(): number {
    return Profiler.recorder().capacity;
  }

  static set maxFrames(value: number) {
    if (!(value >= 1)) throw new RangeError(`Profiler.maxFrames must be at least 1, not ${value}.`);
    Profiler.recorder().capacity = Math.trunc(value);
  }

  /**
   * Starts a named sample inside the message that is running. Every way out has to reach
   * `endSample`, exceptions included, and it cannot span a `yield` or an `await`:
   * `Profiler.sample` takes care of the first and rules out the second.
   */
  static beginSample(name: string): void {
    currentEngineOrNull()?.profiler?.begin(name, true);
  }

  /** Ends the sample `beginSample` started last. */
  static endSample(): void {
    currentEngineOrNull()?.profiler?.endUser();
  }

  /**
   * Runs `action` as a named sample and returns what it returns. Not in Unity, where
   * `using (marker.Auto())` does this. Time spent after an `await` inside is not counted.
   */
  static sample<T>(name: string, action: () => T): T {
    const profiler = currentEngineOrNull()?.profiler;
    if (!profiler) return action();
    const mark = profiler.begin(name);
    try {
      return action();
    } finally {
      profiler.end(mark);
    }
  }

  /**
   * Adds to a number that is kept per frame: paths searched, cells visited, bytes sent.
   * A count is the same on every machine, which a time is not, so it is what a test can
   * check. Unity: `ProfilerCounterValue`.
   */
  static count(name: string, amount = 1): void {
    currentEngineOrNull()?.profiler?.count(name, amount);
  }

  /** What was recorded so far, as plain data. The frame that is running is not in it. */
  static capture(): ProfilerCapture {
    return Profiler.recorder().capture();
  }

  /** Forgets what was recorded. Recording goes on if it was on. */
  static clear(): void {
    Profiler.recorder().clear();
  }

  private static recorder(): ProfilerRecorder {
    const engine = currentEngine();
    let recorder = engine.cache.get(RECORDER) as ProfilerRecorder | undefined;
    if (!recorder) engine.cache.set(RECORDER, (recorder = new ProfilerRecorder(engine)));
    return recorder;
  }
}
