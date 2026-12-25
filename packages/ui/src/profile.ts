import { Engine, Profiler } from '@synergy/engine';
import { options, type VNode } from 'preact';

/** The one internal hook used here: Preact calls `options.__r` just before it renders a component. */
interface InternalOptions {
  __r?: (vnode: VNode) => void;
}

/** Components being rendered, outermost first, each with its open sample. */
const rendering: { vnode: VNode; mark: number }[] = [];
let watching = false;

/** What to call a component, or `null` for Preact's own (a context's provider), whose names a bundler shortens. */
function nameOf({ type }: VNode): string | null {
  const name = typeof type === 'function' ? type.displayName || type.name : '';
  return name.length < 3 ? null : name;
}

/**
 * Shows the HUD in the profiler: a sample "HUD" for each time Preact updates the page, and
 * inside it one per component that rendered. That is where a component that renders every
 * frame shows up. Preact renders after the engine's frame, so no script's time includes it.
 *
 * It rests on one of Preact's internal fields; in a version that names it differently the
 * components are missing and the "HUD" sample still has their time.
 */
export function profileRenders(): void {
  if (watching) return;
  watching = true;

  const schedule = options.debounceRendering ?? queueMicrotask;
  options.debounceRendering = (render) =>
    schedule(() => {
      Profiler.sample('HUD', render);
      // A component that threw never reached `diffed`.
      rendering.length = 0;
    });

  const internal = options as InternalOptions;
  const beforeRender = internal.__r;
  internal.__r = (vnode) => {
    // (A component that sets its own state while rendering is rendered again at once.)
    const profiler = Engine.current?.profiler;
    const name = profiler ? nameOf(vnode) : null;
    if (profiler && name && rendering.at(-1)?.vnode !== vnode) rendering.push({ vnode, mark: profiler.begin(name) });
    beforeRender?.(vnode);
  };
  const afterDiff = options.diffed;
  options.diffed = (vnode) => {
    afterDiff?.(vnode);
    const last = rendering.at(-1);
    if (last?.vnode !== vnode) return;
    rendering.pop();
    Engine.current?.profiler?.end(last.mark);
  };
}
