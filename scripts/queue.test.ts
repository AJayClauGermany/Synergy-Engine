import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describeQueue, MemoryQueue, treeMemory } from './queue';

let directory = '';
let queue: MemoryQueue;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'synergy-queue-test-'));
  queue = new MemoryQueue(directory, 1000, 'my-game');
});
afterEach(() => {
  queue.close();
  rmSync(directory, { recursive: true, force: true });
});

const running = (from: MemoryQueue) =>
  from
    .jobs()
    .filter((job) => job.running)
    .map((job) => job.name);

describe('the memory budget', () => {
  test('as many jobs run at once as fit, and the next one starts when one ends', () => {
    const lint = queue.add('lint', '/a', 400);
    queue.add('test', '/a', 500);
    queue.add('lint', '/b', 400);
    expect(running(queue)).toEqual(['lint', 'test']);
    queue.remove(lint);
    expect(running(queue)).toEqual(['test', 'lint']);
  });

  test('a small job does not overtake a large one that is waiting', () => {
    const first = queue.add('test', '/a', 600);
    queue.add('screenshot', '/b', 700);
    queue.add('format', '/c', 50);
    expect(running(queue)).toEqual(['test']);
    queue.remove(first);
    expect(running(queue)).toEqual(['screenshot', 'format']);
  });

  test('a job larger than the whole budget runs, alone', () => {
    const small = queue.add('format', '/a', 50);
    queue.add('screenshot', '/b', 5000);
    queue.add('lint', '/c', 50);
    expect(running(queue)).toEqual(['format']);
    queue.remove(small);
    expect(running(queue)).toEqual(['screenshot']);
  });

  test('another checkout sees the same queue', () => {
    queue.add('test', '/a', 900);
    expect(running(queue)).toEqual(['test']);
    const other = new MemoryQueue(directory, 1000, 'my-game');
    other.add('test', '/b', 900);
    expect(other.jobs().map((job) => [job.folder, job.running])).toEqual([
      ['/a', true],
      ['/b', false],
    ]);
    other.close();
  });

  test('a job whose process was killed gives its memory back', async () => {
    const child = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)']);
    queue.add('test', '/a', 900, child.pid);
    queue.add('test', '/b', 900);
    expect(queue.jobs().map((job) => job.running)).toEqual([true, false]);
    child.kill('SIGKILL');
    await child.exited;
    expect(queue.jobs().map((job) => [job.folder, job.running])).toEqual([['/b', true]]);
  });
});

describe('what a job needs', () => {
  test('starts as the estimate, rises at once and falls slowly', () => {
    expect(queue.need('test', 240)).toBe(240);
    queue.measured('test', 300);
    expect(queue.need('test', 240)).toBe(300);
    queue.measured('test', 100);
    expect(queue.need('test', 240)).toBe(270);
    queue.measured('test', 0); // could not be measured
    expect(queue.need('test', 240)).toBe(270);
  });

  test('is kept apart for each game', () => {
    queue.measured('test', 900);
    const other = new MemoryQueue(directory, 1000, 'other-game');
    expect(other.need('test', 240)).toBe(240);
    other.close();
  });

  test('is measured for a process with everything it started', () => {
    const memory = treeMemory(process.pid);
    if (process.platform === 'linux') expect(memory).toBeGreaterThan(10);
    else expect(memory).toBe(0);
  });

  test('is shown with the queue', () => {
    queue.measured('lint', 200);
    queue.add('lint', '/a', 200);
    const text = describeQueue(queue);
    expect(text).toContain('200 of 1000 MB reserved');
    expect(text).toMatch(/running {2}lint .*200 MB {2}\/a/);
    expect(text).toContain('Measured needs in MB: lint 200');
  });
});

test('separate processes take turns, and what a job starts does not queue again', async () => {
  // Each job starts a second one inside itself, which would wait for ever if it queued.
  const code = `
    import { inQueue, queueThisProcess } from ${JSON.stringify(path.join(import.meta.dir, 'queue.ts'))};
    if (process.argv.includes('inner')) { await queueThisProcess('inner', 80); process.exit(0); }
    await inQueue('job', 80, async (env) => {
      const from = Date.now();
      await Bun.spawn([process.execPath, process.argv[1], 'inner'], { env }).exited;
      await Bun.sleep(50);
      console.log(from + ' ' + Date.now());
    });`;
  const script = path.join(directory, 'job.ts');
  await Bun.write(script, code);
  const env: Record<string, string | undefined> = {
    ...process.env,
    SYNERGY_QUEUE_DIR: path.join(directory, 'shared'),
    SYNERGY_MEMORY_MB: '100',
  };
  delete env.SYNERGY_QUEUE_HELD; // set when these tests themselves run in `bun run check`
  const outputs = await Promise.all(
    [1, 2, 3].map(() => new Response(Bun.spawn([process.execPath, script], { env, stderr: 'inherit' }).stdout).text()),
  );
  const spans = outputs.map((text) => text.trim().split(' ').map(Number)).toSorted((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
  expect(spans.flat()).toHaveLength(6);
  for (const [index, span] of spans.entries()) {
    if (index > 0) expect(span[0] ?? 0).toBeGreaterThanOrEqual(spans[index - 1]?.[1] ?? Infinity);
  }
});
