# Profiling: where the time goes

The engine records how long each part of a frame takes, the counterpart of Unity's
Profiler window and `Profiler` class. One command plays the game, says what is slow and
what to do about it, in text an agent can act on:

```bash
bun run profile
```

It builds the game as it ships, plays five seconds in headless Chromium and prints the
result. The first section is the answer: a verdict, then findings with the largest first.

| You want | Run |
|----------|-----|
| The game as it stands | `bun run profile` (`--scene Frontier`, `--seconds 10`) |
| What happens during an action | `bun run profile --click 640,400 --key Space` |
| To reach a state first, then record | `bun run profile --key KeyN --wait 2000 --record --key Space` |
| Two players, the host recorded | `bun run profile --scene Frontier --players 2` (`--on 2`: the guest) |
| Whether a change helped | `bun run profile --name before`, change it, `bun run profile --compare before` |
| **The game a person has open, on their machine** | `bun run profile --live` (needs `bun run dev` and an open page) |
| A recording a person saved with F8 | `.reports/latest/performance.md`, or `bun run profile --read .reports/latest/profile.json` |
| A slow machine, roughly | `bun run profile --throttle 4` |
| Another target than 60 frames a second | `--budget 8.3` (milliseconds a frame may take) |
| What the scene holds: objects, triangles, textures | `bun run screenshot --stats` |
| Rules or pathfinding, without a browser | `bunx bun --cpu-prof-md script.ts` ([below](#code-that-needs-no-browser)) |

`.profiles/latest/` keeps the last one: `profile.md` (what was printed), `profile.json`
(the data) and `cpu.cpuprofile` (every function; opens in Chrome's Performance panel). The
one before it is `.profiles/previous/`.

## Reading the result

1. **Result.** The verdict compares the 95th percentile of the CPU time with the budget.
   "Nothing stands out" is an answer: stop there. Findings are `problem` (over budget, or
   a leak), `warning` (large, or will hurt on a slower machine) and `note`.
2. **Where the CPU time goes.** The engine's phases, with every script message below its
   phase (`UnitView.update`), rendering split into culling, sorting, shadow maps and draw
   calls, and the HUD per component. **own** leaves out what is indented below.
3. **The most expensive functions**, and **the project's own functions**, with file and
   line. This says which line of the slow sample to change.
4. **What asks for memory.** Garbage has to be collected, which is a pause now and then.
5. **Per frame** and **The scene**: draw calls, raycasts, messages; objects, triangles,
   textures.

| The time is in | Usual cause | What helps |
|----------------|-------------|------------|
| One script's `update` | Work repeated each frame that changes rarely | Do it when the state changes, or every few frames; look things up once in `awake` |
| Many calls of a cheap `update` | One script per object | One manager that loops over the objects |
| `Render`, with many draw calls | Many separate meshes or materials | Share materials and meshes; tiles in a `Tilemap`; fewer objects in view |
| `Render/Shadow maps` | Every caster is drawn again | Fewer shadow casters or lights with shadows |
| `HUD` | A component rendered every frame | Set an `Observable` only when its value changes; move `useObservable` into the small component that shows it |
| Single slow frames | A burst: a whole path search, spawning, loading | Spread it over frames with a coroutine; make it before it is needed |
| The GPU (with `--live`) | Pixels or triangles | A smaller device pixel ratio, fewer transparent layers, smaller shadow maps |
| Something that grew (objects, tweens, textures) | Never destroyed | `destroy` it, or reuse it |

## What the numbers can and cannot say

- **There is no graphics card in a headless run.** Its frame rate and GPU time are those
  of software rendering, and the report says to ignore them. The CPU times are real. For
  the frame rate and the GPU, `--live` on a person's machine is the only answer.
- **Two runs of the same code differ**, by 10% or more on a busy machine.
  `--compare` says "No clear difference" for a change that is within that. Do not report
  one as an improvement.
- **Compare like with like**: the same scene, actions, seconds and size. `--compare` warns
  when the scene, renderer or size differ.
- **A development build is slower** than what ships, and the editor costs time itself:
  close it before `--live`. `bun run profile` without `--live` measures a release build.
- **A browser rounds its clock**, to 0.1 ms on an ordinary page. A sample shorter than that
  is right on average and not in a single frame. Headless runs have a 0.005 ms clock.
- **`--throttle` is a guess.** It slows the CPU by a factor; it is not a phone.

## Looking inside one script

The engine times each message as a whole. To split one up, name its parts:

```ts
import { MonoBehaviour, Profiler } from '@synergy/engine';

export class Scout extends MonoBehaviour {
  private targets: number[] = [];

  update() {
    const best = Profiler.sample('choose target', () => Math.max(...this.targets));
    Profiler.count('targets looked at', this.targets.length);
    if (best > 0) this.targets.pop();
  }
}
```

They appear below `Scout.update` and among the numbers per frame, in every tool above.
When nothing records, they cost next to nothing, so useful ones can stay.

| Unity | Synergy |
|-------|---------|
| `Profiler.BeginSample(name)` / `EndSample()` | `Profiler.beginSample(name)` / `endSample()` |
| `using (marker.Auto()) { ... }` | `Profiler.sample(name, () => ...)`: returns the result, ends when it throws |
| `ProfilerCounterValue` | `Profiler.count(name, amount)`: a sum per frame |
| `Profiler.enabled` | same. Off in a release build until set |
| Profiler window, "Frame Count" | the editor's Profiler tab; `Profiler.maxFrames` (600) |
| Rendering statistics, Memory Profiler | `Debug.statistics()`: objects, meshes, triangles, textures, graphics memory |

A sample cannot span a `yield` or an `await`: it measures one stretch of work.

## Holding a fix in a test

Times differ between machines, so a test that checks them fails at random. Counts do not.
Record on a headless engine and check how often something happened:

```ts
import { expect, test } from 'bun:test';
import { Engine, Profiler } from '@synergy/engine';

test('the units do not search for a path every frame', () => {
  const engine = Engine.createHeadless();
  try {
    Profiler.enabled = true;
    engine.stepFrames(60);
    const searches = Profiler.capture().frames.map(({ counters }) => counters['path searches'] ?? 0);
    expect(searches.reduce((sum, count) => sum + count, 0)).toBeLessThan(5);
  } finally {
    engine.dispose();
  }
});
```

The engine counts `raycasts` by itself, and netcode counts `messages sent`,
`bytes sent`, `messages received` and `bytes received`.

## Code that needs no browser

Rules, an AI's search or pathfinding run faster under Bun alone. Write a small script
that calls the function a few hundred times, and let Bun print a profile as Markdown:

```bash
bunx bun --cpu-prof-md --cpu-prof-dir=.profiles/rules script.ts
```

`--heap-prof-md` does the same for memory. Make the script run for half a second at least:
the profiler looks once a millisecond. (Use `bunx bun`: the project's own Bun, which may be
newer than the one on the machine.)

## For a person

In a development build press <kbd>`</kbd> and open the **Profiler** tab beside the Console.
The bars are frames, the dashed line is the budget. Hover a bar for its numbers; click one
to pause the game and see that frame in the table; **Show average** goes back. **Copy** puts
the whole analysis on the clipboard, ready to paste to an agent.

It records all the time, the last 600 frames, so F8 right after a stutter has the stutter
in it. **Record** switches that off, and the browser remembers it.

## How it works

`ProfilerRecorder` (`packages/engine/src/core/ProfilerRecorder.ts`) hangs on the engine as
`engine.profiler`, which is `null` when nothing records: the engine then pays for one
comparison per message. While recording, a message costs about 0.1 microseconds more. A
frame runs from PlayCanvas's `frameupdate` to the next one, so HUD rendering that happens
after drawing counts. PlayCanvas's own timings are added below `Render`;
`packages/ui/src/profile.ts` times Preact. The analysis
(`packages/devtools/src/profile/analyze.ts`) takes plain data, so the page, the reports and
`scripts/profile.ts` agree. To add a finding, add it there with a test in
`packages/devtools/test/profile.test.ts`.
