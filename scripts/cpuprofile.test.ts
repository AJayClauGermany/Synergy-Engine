import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { allocations, type CpuProfile, functionTimes, locateInBuild, withSources } from './cpuprofile';

const frame = (functionName: string, columnNumber = 0, url = 'http://localhost:1/main.js') => ({
  functionName,
  url,
  lineNumber: 0,
  columnNumber,
});
const nowhere = () => null;

// main() calls find(), which calls itself once; the samples are 1 ms apart.
const profile: CpuProfile = {
  nodes: [
    { id: 1, callFrame: frame('(root)', 0, ''), children: [2, 5] },
    { id: 2, callFrame: frame('main'), children: [3] },
    { id: 3, callFrame: frame('find', 10), children: [4] },
    { id: 4, callFrame: frame('find', 10) },
    { id: 5, callFrame: frame('(idle)', 0, '') },
  ],
  samples: [2, 3, 4, 4, 5, 2],
  timeDeltas: [0, 1000, 1000, 1000, 1000, 1000],
};

test('time goes to the function that ran, and to its callers once, recursion included', () => {
  expect(functionTimes(profile, nowhere)).toEqual([
    { name: 'find', where: '', self: 3, total: 3 },
    { name: 'main', where: '', self: 1, total: 4 },
  ]);
});

test('memory goes to the function that asked for it', () => {
  const head = {
    callFrame: frame('(root)', 0, ''),
    selfSize: 0,
    children: [
      {
        callFrame: frame('main'),
        selfSize: 100,
        children: [{ callFrame: frame('find'), selfSize: 900, children: [] }],
      },
    ],
  };
  expect(allocations(head, nowhere)).toEqual([
    { name: 'find', where: '', self: 900, total: 900 },
    { name: 'main', where: '', self: 100, total: 1000 },
  ]);
});

test('a function in the build is found in its source, through the source map', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'synergy-cpuprofile-'));
  try {
    // Column 0 is line 1 of Unit.ts, column 10 is line 3 of a package's file.
    const map = {
      version: 3,
      names: [],
      sources: ['../game/src/Unit.ts', '../node_modules/.bun/lib@1/node_modules/lib/index.js'],
      mappings: 'AAAA,UCEA',
    };
    await Bun.write(path.join(root, 'dist/main.js.map'), JSON.stringify(map));
    const locate = locateInBuild(root, path.join(root, 'dist'));
    expect(locate(frame('main'))).toEqual({ file: 'game/src/Unit.ts', line: 1 });
    expect(locate(frame('find', 10))).toEqual({ file: 'lib/index.js', line: 3 });
    expect(locate(frame('other', 0, 'http://localhost:1/unknown.js'))).toEqual({ file: 'unknown.js', line: 1 });
    expect(locate(frame('(program)', 0, ''))).toBeNull();
    expect(withSources(profile, locate).nodes[2]?.callFrame).toMatchObject({ url: 'lib/index.js', lineNumber: 2 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
