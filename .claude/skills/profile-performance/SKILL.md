---
name: profile-performance
description: >
  Measures where a game on this engine spends its time and memory, and proves whether a
  change made it faster: the frame split by script, rendering and HUD component, the most
  expensive functions with file and line, garbage, leaks, draw calls and textures. Use when
  the game is slow, stutters, drops frames, lags, runs hot or grows in memory, when asked
  to profile, optimise or find bottlenecks, or before writing any optimisation. Not for
  something that is wrong rather than slow (use `debug-a-problem`), or for motion that
  feels sluggish by design (use `game-feel`).
---

# Profiling and optimising

Measure, change one thing, measure again. What looks slow in the code is usually not what
takes the time, and one command says what does. `docs/profiling.md` has every option and
how to read each part.

## Workflow

1. **Find out whose machine it is about.** If a person says it is slow and has
   `bun run dev` open, start with their machine: `bun run profile --live`. If they saved a
   report (F8), read `.reports/latest/performance.md`. Otherwise record it yourself.
2. **Record what is slow, not the idle game.** Reach the situation with actions:
   `bun run profile --scene Frontier --key KeyN --wait 2000 --record --key Space`.
   Keep it for later with `--name before`.
3. **Read "Result" first.** If nothing stands out, say so and stop: there is nothing to
   optimise for that situation. Otherwise take the **first** finding only.
4. **Find the line.** The finding names a sample (`UnitView.update`); the function tables
   name file and line. If the script does several things, split it with
   `Profiler.sample('name', () => ...)` and record again before changing anything.
5. **Change that one thing.** `docs/profiling.md`, "Reading the result", lists the usual
   cause and fix for each place. Prefer doing less work over doing the same work faster.
6. **Prove it**: the same command with `--compare before`. "No clear difference" means the
   change did not help: take it back out, and go to step 4 with that knowledge.

For rules, AI search or pathfinding skip the browser: a script that calls the function a
few hundred times under `bunx bun --cpu-prof-md script.ts`.

## Which tool

| Question | Tool |
|----------|------|
| What takes the time? | `bun run profile` |
| What does this person's machine say (frame rate, GPU)? | `bun run profile --live` |
| How much is in the scene? | `bun run screenshot --stats`, or `Debug.statistics()` |
| Did my change help? | `--name before`, then `--compare before` |
| How often does this happen? | `Profiler.count('name')`, shown per frame |
| Which part of this script? | `Profiler.sample('name', () => ...)` |

## Patterns

Work that depends on a change, done on the change:

```ts
import { MonoBehaviour, Profiler } from '@synergy/engine';

export class RangeDisplay extends MonoBehaviour {
  private shown = '';

  /** Called by whoever moves the unit, not from update(). */
  show(x: number, y: number) {
    const key = `${x},${y}`;
    if (key === this.shown) return;
    this.shown = key;
    Profiler.count('range searches');
    // ...the expensive search
  }
}
```

A long job, spread over frames:

```ts
import { type IEnumerator, MonoBehaviour } from '@synergy/engine';

export class Spawner extends MonoBehaviour {
  *spawnAll(count: number): IEnumerator {
    for (let i = 0; i < count; i++) {
      // ...make one
      if (i % 10 === 9) yield null; // ten a frame
    }
  }
}
```

## Gotchas

- **The frame rate of a headless run read as the game's.** There is no graphics card here;
  drawing runs in software. Judge the CPU milliseconds, and say that the GPU was not
  measured. Only `--live` measures it.
- **An improvement that is noise.** Two runs of the same code differ by 10% or more. Trust
  `--compare`, not two numbers side by side, and record both under the same conditions.
- **The machine was busy.** Tests or a build running beside the recording show up as slow
  frames. When a single slow frame matters, record again: a real one comes back.
- **"(PlayCanvas, not sampled)" is large.** Time in the frame that no sample covers. The
  function table names what it was.
- **The editor in the measurement.** With `--live`, ask for the editor to be closed: its
  windows take time too.
- **Optimising a message that is called often and costs nothing.** Look at own ms, not at
  calls.
- **A test that checks milliseconds.** It fails on another machine. Check a count
  (`Profiler.capture().frames`), as `docs/profiling.md` shows.
- **Breaking the rules for speed.** `apply()` stays pure and deterministic, and state stays
  where it is. A cache that two machines fill differently is a desync.
- **`Physics.raycast` in a loop.** It looks at every collider each time and makes garbage.
  Cast once a frame, or use the grid (`grid.raycast`) for cells.

## Verify

`bun run profile --compare before` names a clear difference in the sample you changed, and
no other sample grew by as much. `bun run check` ends with `PASSED`, with a test that
counts the work where that is possible. Report the numbers before and after, the scene and
actions they are for, and what was not measured (the GPU, unless `--live` was used).
