/**
 * Shares one memory budget between every check, build and screenshot on this machine, so
 * that several agents, each in a worktree of its own, can work side by side on a small
 * server. `docs/parallel-work.md` is the guide.
 *
 *   bun run queue        who is running, who is waiting, and what each job needs
 *
 * Before a job starts it reserves the memory it needs. Jobs start in the order they asked,
 * as many at once as fit in the budget (SYNERGY_MEMORY_MB, 1024 by default); the rest wait.
 * There is no server process: the queue is a small SQLite file in the system's temporary folder,
 * and whoever is waiting looks after it. A job whose process is gone is dropped, so a check
 * that was killed holds nothing up.
 *
 * What a job needs starts as an estimate and is then measured (Linux only), so the
 * numbers follow the game as it grows.
 */
import { Database } from 'bun:sqlite';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import packageJson from '../package.json';

const DEFAULT_BUDGET_MB = 1024;
const POLL_MS = 100;
/** Set for whatever a job starts: it runs inside memory that is reserved already. */
const HELD = 'SYNERGY_QUEUE_HELD';

/** A job in the queue, waiting or running. */
export interface Job {
  id: number;
  name: string;
  /** The checkout it runs in. */
  folder: string;
  mb: number;
  running: boolean;
}

interface Row {
  id: number;
  pid: number;
  born: string;
  name: string;
  folder: string;
  mb: number;
  running: number;
}

// ---- Processes --------------------------------------------------------------------------

/** Parent and start time of a process, from Linux's /proc; null where there is none. */
function processInfo(pid: number | string): { parent: number; born: string } | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The second field is the program's name in brackets, and may hold spaces itself.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { parent: Number(fields[1]), born: fields[19] ?? '' };
  } catch {
    return null;
  }
}

/** Whether the process that asked is still there, and not a new one that was given its number. */
function isRunning(pid: number, born: string): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    // "Not permitted" means it exists and belongs to someone else.
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  return born === '' || (processInfo(pid)?.born ?? born) === born;
}

/** Memory in use by a process and everything it started, in MB. 0 where it cannot be read. */
export function treeMemory(root: number): number {
  let pids: string[];
  try {
    pids = readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  } catch {
    return 0;
  }
  const children = new Map<number, number[]>();
  for (const pid of pids) {
    const info = processInfo(pid);
    if (info) children.set(info.parent, [...(children.get(info.parent) ?? []), Number(pid)]);
  }
  let kilobytes = 0;
  const left = [root];
  for (let pid = left.pop(); pid !== undefined; pid = left.pop()) {
    left.push(...(children.get(pid) ?? []));
    try {
      // Pss counts memory that several processes share once, split between them.
      kilobytes += Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))?.[1] ?? 0);
    } catch {
      // It ended in the meantime.
    }
  }
  return Math.ceil(kilobytes / 1024);
}

// ---- The queue --------------------------------------------------------------------------

export class MemoryQueue {
  readonly #db: Database;

  constructor(
    directory: string,
    readonly budget: number,
    /** Games measure their jobs apart: a larger game needs more for the same check. */
    readonly project: string,
  ) {
    mkdirSync(directory, { recursive: true });
    this.#db = new Database(path.join(directory, 'queue.sqlite'), { create: true, strict: true });
    this.#db.run('PRAGMA busy_timeout = 10000');
    this.#db.run('PRAGMA synchronous = OFF'); // it need not outlive a crash of the machine
    this.#db.run(`CREATE TABLE IF NOT EXISTS jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, pid INTEGER, born TEXT,
      name TEXT, folder TEXT, mb INTEGER, running INTEGER DEFAULT 0)`);
    this.#db.run('CREATE TABLE IF NOT EXISTS needs (project TEXT, name TEXT, mb INTEGER, PRIMARY KEY (project, name))');
  }

  /** Joins the queue. The job may start once `jobs` lists it as running. */
  add(name: string, folder: string, mb: number, pid = process.pid): number {
    const { lastInsertRowid } = this.#db
      .query('INSERT INTO jobs (pid, born, name, folder, mb) VALUES (?, ?, ?, ?, ?)')
      .run(pid, processInfo(pid)?.born ?? '', name, folder, mb);
    return Number(lastInsertRowid);
  }

  remove(id: number): void {
    this.#db.query('DELETE FROM jobs WHERE id = ?').run(id);
  }

  /** Everything in the queue, in order, after dropping the dead and starting what fits. */
  jobs(): Job[] {
    return this.#db
      .transaction((): Job[] => {
        const rows = this.#db.query<Row, []>('SELECT * FROM jobs ORDER BY id').all();
        const alive = rows.filter((row) => {
          if (isRunning(row.pid, row.born)) return true;
          this.remove(row.id);
          return false;
        });
        let used = alive.reduce((sum, row) => sum + (row.running ? row.mb : 0), 0);
        for (const row of alive) {
          if (row.running) continue;
          // Strictly in order: letting small jobs past would keep a large one waiting for
          // ever. One that is larger than the whole budget runs alone.
          if (used > 0 && used + row.mb > this.budget) break;
          this.#db.query('UPDATE jobs SET running = 1 WHERE id = ?').run(row.id);
          row.running = 1;
          used += row.mb;
        }
        return alive.map(({ id, name, folder, mb, running }) => ({ id, name, folder, mb, running: running === 1 }));
      })
      .immediate();
  }

  /** What a job needs: as last measured, or `estimate` when it never was. */
  need(name: string, estimate: number): number {
    const row = this.#db
      .query<{ mb: number }, [string, string]>('SELECT mb FROM needs WHERE project = ? AND name = ?')
      .get(this.project, name);
    return row?.mb ?? estimate;
  }

  /** Records what a job used. A higher number counts at once, a lower one step by step. */
  measured(name: string, mb: number): void {
    if (mb <= 0) return;
    const need = Math.max(mb, Math.round(this.need(name, mb) * 0.9));
    this.#db.query('INSERT OR REPLACE INTO needs (project, name, mb) VALUES (?, ?, ?)').run(this.project, name, need);
  }

  needs(): { name: string; mb: number }[] {
    return this.#db
      .query<{ name: string; mb: number }, [string]>('SELECT name, mb FROM needs WHERE project = ? ORDER BY mb DESC')
      .all(this.project);
  }

  close(): void {
    this.#db.close();
  }
}

let shared: MemoryQueue | undefined;

/** The queue of this machine. Checkouts share it by using the same folder. */
function machineQueue(): MemoryQueue {
  shared ??= new MemoryQueue(
    process.env.SYNERGY_QUEUE_DIR || path.join(tmpdir(), `synergy-queue-${userInfo().uid}`),
    Number(process.env.SYNERGY_MEMORY_MB) || DEFAULT_BUDGET_MB,
    packageJson.name,
  );
  return shared;
}

const ROOT = path.resolve(import.meta.dir, '..');
let announced = false;

/** Says once why nothing seems to happen, if it is another checkout that is in the way. */
function announce(jobs: readonly Job[]): void {
  const others = new Set(jobs.filter((job) => job.running && job.folder !== ROOT).map((job) => job.folder));
  if (announced || others.size === 0) return;
  announced = true;
  console.error(
    `Waiting for memory: checks are running in ${[...others].join(', ')}. ` +
      'This starts by itself when they are done (`bun run queue` shows the queue).',
  );
}

/** Waits until the memory for a job is free and takes it. Returns the job's number. */
async function enter(name: string, estimate: number): Promise<number> {
  const queue = machineQueue();
  const id = queue.add(name, ROOT, queue.need(name, estimate));
  for (;;) {
    const jobs = queue.jobs();
    if (jobs.some((job) => job.id === id && job.running)) return id;
    announce(jobs);
    await Bun.sleep(POLL_MS);
  }
}

/**
 * Runs a job once its memory is free. `estimate` is what it needs in MB, used until it has
 * been measured. `run` gets the environment for the process it starts, and a function to
 * call with that process's number, so that it can be measured.
 */
export async function inQueue<T>(
  name: string,
  estimate: number,
  run: (env: Record<string, string | undefined>, measure: (pid: number) => void) => Promise<T>,
): Promise<T> {
  const env = { ...process.env, [HELD]: '1' };
  if (process.env[HELD]) return run(env, () => {});

  const id = await enter(name, estimate);
  let peak = 0;
  let timer: Timer | undefined;
  try {
    const result = await run(env, (pid) => {
      timer = setInterval(() => (peak = Math.max(peak, treeMemory(pid))), POLL_MS);
    });
    machineQueue().measured(name, peak);
    return result;
  } finally {
    clearInterval(timer);
    machineQueue().remove(id);
  }
}

/** For a script that is one job from here to its end: waits for the memory, and gives it back on exit. */
export async function queueThisProcess(name: string, estimate: number): Promise<void> {
  if (process.env[HELD]) return;
  const id = await enter(name, estimate);
  process.env[HELD] = '1';
  let peak = 0;
  setInterval(() => (peak = Math.max(peak, treeMemory(process.pid))), POLL_MS).unref();
  process.on('exit', () => {
    machineQueue().measured(name, peak);
    machineQueue().remove(id);
  });
}

/** What `bun run queue` prints. */
export function describeQueue(queue: MemoryQueue): string {
  const jobs = queue.jobs();
  const line = (job: Job) =>
    `  ${job.running ? 'running' : 'waiting'}  ${job.name.padEnd(10)}  ${job.mb} MB  ${job.folder}`;
  const used = jobs.reduce((sum, job) => sum + (job.running ? job.mb : 0), 0);
  const needs = queue.needs().map(({ name, mb }) => `${name} ${mb}`);
  return [
    `${used} of ${queue.budget} MB reserved (SYNERGY_MEMORY_MB sets the budget).`,
    ...(jobs.length > 0 ? jobs.map(line) : ['  Nothing is running.']),
    ...(needs.length > 0 ? [`Measured needs in MB: ${needs.join(', ')}`] : []),
  ].join('\n');
}

if (import.meta.main) console.log(describeQueue(machineQueue()));
