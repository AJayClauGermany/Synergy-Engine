# Working in parallel

Several agents can work on this project at the same time on one small server, each in a
worktree of its own, and run every check there without running out of memory. Nothing has
to be started or configured: `bun run check` takes turns with the others by itself.

## How it works

Every check, build and screenshot reserves the memory it needs before it starts
(`scripts/queue.ts`). All checkouts on the machine draw on one budget, **1024 MB** unless
you say otherwise. Whatever fits runs at once; the rest waits, first come, first served:

```
Waiting for memory: checks are running in /srv/game-agent-b. This starts by itself when they are done ...
```

An agent just runs `bun run check` and gets its answer a little later. A check that is
killed gives its memory back, and whatever it had started ends with it.

```bash
bun run queue
```

shows what is running, what is waiting, and what each job needs. The needs are measured on
every run (on Linux), so they follow the game as it grows. A job that needs more than the
whole budget runs alone.

Measured on four cores, memory of all processes together:

| Checks at once | Memory, at most | Time until all are done |
|---|---|---|
| 1 | 660 MB | 6 s |
| 3 | 750 MB | 9 s |
| 6 | 830 MB | 17 s |
| 3, budget of 512 MB | 490 MB | 13 s |

Six at once also pass inside a hard limit of 1000 MB set by the kernel.

## Settings

| Variable | Meaning |
|---|---|
| `SYNERGY_MEMORY_MB` | The budget in MB for all checkouts together. Default 1024. |
| `SYNERGY_QUEUE_DIR` | The folder that holds the queue. Default: one per user in the system's temporary folder. Needed only when agents run with different temporary folders (`TMPDIR`). |

Set them in the shell profile of the server, the same for every agent; they describe the
machine, not the game, so they are not in `.env.schema`. The queue is for processes of one
user on one system. Agents that run as separate users, or each in a container, have a
budget each: divide the memory between them.

Not in the queue: `bun run dev`, which stays open (give each worktree its own port:
`PORT=3001 bun run dev`), and `bun test path/to/one.test.ts`, which is small. For the whole
suite use `bun run check test`, which is queued, not `bun test`.

## A worktree for each agent

```bash
git worktree add ../game-agent-b -b agent-b
```

```bash
cd ../game-agent-b && bun install
```

The packages are linked from Bun's cache, so this takes under a second and little disk.
`bun run hooks`, once in any of the worktrees, makes git run the whole check before every
commit in all of them, in turn. (Not inside a Unity project's repository:
[inside-a-unity-project.md](inside-a-unity-project.md), step 5.)

## Only the tests a change reaches

```bash
bun run check --changed
```

runs all the checks, but of the tests only the files that import something changed since
the branch left `main`, directly or through other files. Commits and uncommitted changes
both count. A change to one game script typically runs 2 files of 47; one to the core of
the engine runs about a quarter of them.

It follows imports and nothing else. A test that reads a file from disk, such as the ones
over `package.json` or the lint rules, is not reached by a change to that file, and
neither is any test by a new `bun.lock`. So this run ends with `OK so far`: use it while
you work, and finish with a plain `bun run check`.

## A server without Bun

Node with npm or pnpm is enough. Bun is a dev dependency of the project, so either of them
installs it into `node_modules`, in the version the project is tested with:

```bash
npm install
```

```bash
npm run check
```

or the same two with `pnpm`. Every `bun run <name>` in the guides is then
`npm run <name>` (options after `--`: `npm run check -- --changed`) or `pnpm run <name>`.
For `bun` itself, use `npx bun` or `pnpm exec bun`.

- **`bun.lock` is the only lockfile.** The `install` check puts the versions it names in
  place, whichever tool installed first. `package-lock.json` and `pnpm-lock.yaml` are
  ignored by git. Add a package with `npx bun add <name>`, so that it lands in `bun.lock`.
- pnpm reads the workspaces from `pnpm-workspace.yaml`, the others from `package.json`.
- CI runs the checks this way too, with npm and with pnpm, on a machine without Bun.

The tests and scripts still run on Bun, not on Node: they use its test runner, type
checker, linter, formatter and bundler. The engine itself does not depend on it. Running
the tests on Node with Vitest was tried: nearly all pass, in several times the time and
more memory, and it would be a second set-up to keep working.
