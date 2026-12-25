import { afterEach, expect, test } from 'bun:test';
import { Engine, Profiler } from '@synergy/engine';
import { h, options, type VNode } from 'preact';
// Installs hooks of its own around these. Loaded here, so that it does not depend on which test file ran before.
import 'preact/hooks';
import { profileRenders } from '../src/profile';

let engine: Engine | null = null;
afterEach(() => engine?.dispose());

/** There is no page here, so this calls Preact's hooks in the order Preact does: before a component renders, and after it and its children are done. */
test('components that render are samples inside "HUD", nested as they are, even after one that threw', async () => {
  engine = Engine.createHeadless();
  profileRenders();
  const hooks = options as typeof options & { __r?: (vnode: VNode) => void };
  const Panel = () => null;
  const HealthBar = () => null;
  // By the time Preact calls these hooks a vnode has its component (`__c`), which `preact/hooks` reads.
  const mounted = (type: () => null): VNode => Object.assign(h(type, null) as VNode, { __c: {} });
  const panel = mounted(Panel);
  const bar = mounted(HealthBar);
  const render = async (work: () => void) => {
    options.debounceRendering?.(work);
    await Promise.resolve();
  };

  Profiler.enabled = true;
  engine.profiler?.beginFrame(0);
  await render(() => {
    hooks.__r?.(panel);
    hooks.__r?.(bar);
    // `bar` threw: Preact never says that these two are done.
  });
  await render(() => {
    hooks.__r?.(panel);
    hooks.__r?.(bar);
    options.diffed?.(bar);
    options.diffed?.(panel);
  });
  engine.profiler?.finishFrame(0, false);

  const { samples, frames } = Profiler.capture();
  expect(samples).toEqual([
    { name: 'HUD', parent: -1 },
    { name: 'Panel', parent: 0 },
    { name: 'HealthBar', parent: 1 },
  ]);
  // Three numbers a sample, the last of them how often it ran.
  expect(frames[0]?.samples.filter((_, index) => index % 3 === 2)).toEqual([2, 2, 2]);
});
