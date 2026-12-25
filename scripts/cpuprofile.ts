/**
 * Reads what V8's own profilers record (`.cpuprofile`, `.heapprofile`): which functions the
 * time and the memory went to, by the file and line they were written at. `profile.ts` gets
 * the recordings from Chromium; nothing here needs a browser.
 */
import { existsSync, readFileSync } from 'node:fs';
import { SourceMap } from 'node:module';
import path from 'node:path';

interface CallFrame {
  functionName: string;
  url: string;
  /** Both count from 0. */
  lineNumber: number;
  columnNumber: number;
}

export interface CpuProfile {
  nodes: { id: number; callFrame: CallFrame; children?: number[] }[];
  /** The node that was running at each sample, and the microseconds since the sample before. */
  samples: number[];
  timeDeltas: number[];
}

export interface HeapProfileNode {
  callFrame: CallFrame;
  selfSize: number;
  children: HeapProfileNode[];
}

/** Where a function was written: a path from the project's root and a line counted from 1. */
export type Locate = (frame: CallFrame) => { file: string; line: number } | null;

export interface FunctionCost {
  name: string;
  /** `game/src/behaviours/UnitView.ts:42`, or `''` for the browser's own work. */
  where: string;
  /** Its own part: milliseconds, or bytes. */
  self: number;
  /** With everything it called. */
  total: number;
}

/** `node_modules/.bun/playcanvas@2/node_modules/playcanvas/build/x.js` is `playcanvas/build/x.js`. */
function shorten(file: string): string {
  const at = file.lastIndexOf('node_modules/');
  return at < 0 ? file : file.slice(at + 'node_modules/'.length);
}

/** Finds the source of functions in the build in `dist`, through the source maps beside it. */
export function locateInBuild(root: string, dist: string): Locate {
  const maps = new Map<string, SourceMap | null>();
  const mapOf = (script: string): SourceMap | null => {
    let map = maps.get(script);
    if (map === undefined) {
      const file = path.join(dist, `${script}.map`);
      map = existsSync(file) ? new SourceMap(JSON.parse(readFileSync(file, 'utf8')) as never) : null;
      maps.set(script, map);
    }
    return map;
  };
  return ({ url, lineNumber, columnNumber }) => {
    if (!/^https?:/.test(url)) return null;
    const script = path.basename(new URL(url).pathname);
    const entry = mapOf(script)?.findEntry(lineNumber, columnNumber) as
      { originalSource?: string; originalLine?: number } | undefined;
    if (!entry?.originalSource) return { file: script, line: lineNumber + 1 };
    const file = path.relative(root, path.resolve(dist, entry.originalSource));
    return { file: shorten(file), line: (entry.originalLine ?? 0) + 1 };
  };
}

interface TreeNode {
  callFrame: CallFrame;
  self: number;
  children: TreeNode[];
}

/** Adds up a call tree by function. A function that calls itself is counted once per stack. */
function costs(root: TreeNode, locate: Locate): FunctionCost[] {
  const byKey = new Map<string, FunctionCost>();
  const visit = (node: TreeNode, above: ReadonlySet<string>): number => {
    const { functionName } = node.callFrame;
    const place = locate(node.callFrame);
    const where = place ? `${place.file}:${place.line}` : '';
    const name = functionName || '(anonymous)';
    const key = `${name} ${where}`;
    let cost = byKey.get(key);
    if (!cost) byKey.set(key, (cost = { name, where, self: 0, total: 0 }));
    cost.self += node.self;
    const inside = above.has(key) ? above : new Set([...above, key]);
    let total = node.self;
    for (const child of node.children) total += visit(child, inside);
    if (!above.has(key)) cost.total += total;
    return total;
  };
  for (const child of root.children) visit(child, new Set());
  return [...byKey.values()].sort((a, b) => b.self - a.self);
}

/** The functions of a CPU profile, in milliseconds. Time in which nothing ran is left out. */
export function functionTimes(profile: CpuProfile, locate: Locate): FunctionCost[] {
  const self = new Map<number, number>();
  profile.samples.forEach((id, index) => {
    // A delta says how long the sample before this one lasted, so each node gets the next one's.
    self.set(id, (self.get(id) ?? 0) + Math.max(0, profile.timeDeltas[index + 1] ?? 0) / 1000);
  });
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const build = (id: number): TreeNode => {
    const node = nodes.get(id);
    if (!node) throw new Error(`The CPU profile refers to a node ${id} it does not have.`);
    return { callFrame: node.callFrame, self: self.get(id) ?? 0, children: (node.children ?? []).map(build) };
  };
  const [first] = profile.nodes;
  return first ? costs(build(first.id), locate).filter(({ name }) => name !== '(idle)') : [];
}

/** The functions of a sampled heap profile, in bytes they asked for. */
export function allocations(head: HeapProfileNode, locate: Locate): FunctionCost[] {
  const build = ({ callFrame, selfSize, children }: HeapProfileNode): TreeNode => ({
    callFrame,
    self: selfSize,
    children: children.map(build),
  });
  return costs(build(head), locate);
}

/** The same profile with every function at its place in the source, for Chrome's Performance panel or speedscope. */
export function withSources(profile: CpuProfile, locate: Locate): CpuProfile {
  return {
    ...profile,
    nodes: profile.nodes.map((node) => {
      const place = locate(node.callFrame);
      return place
        ? { ...node, callFrame: { ...node.callFrame, url: place.file, lineNumber: place.line - 1, columnNumber: 0 } }
        : node;
    }),
  };
}
