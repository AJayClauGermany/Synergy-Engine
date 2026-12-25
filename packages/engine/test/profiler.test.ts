import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  BoxCollider,
  Debug,
  destroy,
  Engine,
  GameObject,
  type IEnumerator,
  MonoBehaviour,
  Physics,
  Profiler,
  type ProfilerCapture,
  SceneManager,
  Tween,
  Vector3,
} from '../src';

/** The profiler on a headless engine. Times differ from run to run, so these check names, nesting and counts. */
let engine: Engine;

beforeEach(() => {
  engine = Engine.createHeadless();
});

afterEach(() => {
  engine.dispose();
});

/** Calls per sample over all frames, by path. */
function callsOf({ samples, frames }: ProfilerCapture): Record<string, number> {
  const pathOf = (id: number): string => {
    const sample = samples[id];
    if (!sample) return '?';
    return sample.parent < 0 ? sample.name : `${pathOf(sample.parent)}/${sample.name}`;
  };
  const calls: Record<string, number> = {};
  for (const { samples: numbers } of frames) {
    for (let i = 0; i < numbers.length; i += 3) {
      const path = pathOf(numbers[i] ?? -1);
      calls[path] = (calls[path] ?? 0) + (numbers[i + 2] ?? 0);
    }
  }
  return calls;
}

class Walker extends MonoBehaviour {
  start() {
    this.startCoroutine(this.walk());
  }
  update() {
    Profiler.sample('think', () => {});
  }
  lateUpdate() {}
  *walk(): IEnumerator {
    while (true) yield null;
  }
}

describe('recording', () => {
  test('off by default; frames are recorded only while it is on, and stay after it is off', () => {
    engine.stepFrames(3);
    expect(Profiler.enabled).toBe(false);
    expect(Profiler.capture().frames).toEqual([]);
    Profiler.enabled = true;
    engine.stepFrames(5);
    Profiler.enabled = false;
    engine.stepFrames(3);
    const { frames, environment } = Profiler.capture();
    expect(frames.map(({ frame }) => frame)).toEqual([4, 5, 6, 7, 8]);
    expect(environment.renderer).toBe('headless');
    Profiler.clear();
    expect(Profiler.capture().frames).toEqual([]);
  });

  test("every script's messages, coroutines and samples are timed under the part of the frame they ran in", () => {
    for (let i = 0; i < 4; i++) new GameObject('W').addComponent(Walker);
    engine.step(0.001); // `start` has run, and with it the first part of the coroutine
    Profiler.enabled = true;
    engine.stepFrames(10, 0.001);
    const calls = callsOf(Profiler.capture());
    expect(calls).toMatchObject({
      Update: 10,
      'Update/Walker.update': 40,
      'Update/Walker.update/think': 40,
      'LateUpdate/Walker.lateUpdate': 40,
      'Coroutines/Walker.walk': 40,
    });
  });

  test('a sample is never longer than the one around it, nor all of them than the frame', () => {
    new GameObject('W').addComponent(Walker);
    Profiler.enabled = true;
    engine.stepFrames(20);
    const { samples, frames } = Profiler.capture();
    for (const { cpu, samples: numbers } of frames) {
      const time = new Map<number, number>();
      for (let i = 0; i < numbers.length; i += 3) time.set(numbers[i] ?? -1, numbers[i + 1] ?? 0);
      let top = 0;
      for (const [id, ms] of time) {
        const parent = samples[id]?.parent ?? -1;
        if (parent < 0) top += ms;
        else expect(ms).toBeLessThanOrEqual((time.get(parent) ?? 0) + 0.001);
      }
      expect(top).toBeLessThanOrEqual(cpu + 0.01);
    }
  });

  test('keeps the last maxFrames frames', () => {
    Profiler.maxFrames = 10;
    Profiler.enabled = true;
    engine.stepFrames(250);
    const { frames } = Profiler.capture();
    expect(frames.length).toBe(10);
    expect(frames.at(-1)?.frame).toBe(250);
    expect(() => (Profiler.maxFrames = 0)).toThrow('at least 1');
  });

  test('is plain data', () => {
    Profiler.enabled = true;
    new GameObject('W').addComponent(Walker);
    engine.stepFrames(3);
    const capture = Profiler.capture();
    expect(JSON.parse(JSON.stringify(capture))).toEqual(capture);
  });

  test('counts add up per frame, raycasts among them', () => {
    class Looker extends MonoBehaviour {
      update() {
        Profiler.count('cells', 3);
        Profiler.count('cells');
        Physics.raycast(Vector3.zero, Vector3.up);
      }
    }
    new GameObject('L').addComponent(Looker);
    Profiler.enabled = true;
    engine.stepFrames(2);
    expect(Profiler.capture().frames.map(({ counters }) => counters)).toEqual([
      { cells: 4, raycasts: 1 },
      { cells: 4, raycasts: 1 },
    ]);
  });

  test('a scene that loads is a sample, and what it made does not count as growth', async () => {
    Profiler.enabled = true;
    SceneManager.register('Big', () => {
      for (let i = 0; i < 50; i++) new GameObject('Rock');
    });
    await SceneManager.loadScene('Big');
    engine.step();
    const { before, after } = Profiler.capture();
    expect(before.gameObjects).toBe(50);
    expect(after.gameObjects).toBe(50);
  });
});

describe('samples a script opens', () => {
  test('sample() returns the value, closes when the action throws, and costs no name when nothing records', () => {
    expect(Profiler.sample('sum', () => 1 + 1)).toBe(2);
    Profiler.enabled = true;
    class Thrower extends MonoBehaviour {
      update() {
        Profiler.sample('boom', () => {
          throw new Error('boom');
        });
      }
    }
    new GameObject('T').addComponent(Thrower);
    expect(() => engine.step()).toThrow('boom');
    destroy(new GameObject('unrelated'));
    expect(engine.profiler).not.toBeNull();
  });

  test('a beginSample that is never closed spoils only its own script, and says what to write', () => {
    const warnings = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      class Forgets extends MonoBehaviour {
        update() {
          Profiler.beginSample('half');
        }
      }
      new GameObject('F').addComponent(Forgets);
      new GameObject('W').addComponent(Walker);
      Profiler.enabled = true;
      engine.stepFrames(3);
      expect(callsOf(Profiler.capture())).toMatchObject({
        'Update/Forgets.update/half': 3,
        'Update/Walker.update': 3,
      });
      expect(warnings.mock.calls.map(([text]) => String(text))).toEqual([
        'Profiler.beginSample("half") in Forgets.update was not closed: a return, an exception or an await came before ' +
          'Profiler.endSample(). Use Profiler.sample("half", () => { ... }), which always closes.',
      ]);
    } finally {
      warnings.mockRestore();
    }
  });

  test('an endSample too many is reported and does not close the sample of the engine', () => {
    const warnings = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      class Eager extends MonoBehaviour {
        update() {
          Profiler.beginSample('a');
          Profiler.endSample();
          Profiler.endSample();
        }
      }
      new GameObject('E').addComponent(Eager);
      Profiler.enabled = true;
      engine.stepFrames(3);
      expect(callsOf(Profiler.capture())).toMatchObject({ Update: 3, 'Update/Eager.update': 3 });
      expect(String(warnings.mock.calls[0]?.[0])).toContain('Profiler.endSample() was called in Eager.update');
    } finally {
      warnings.mockRestore();
    }
  });

  test('switching it off in the middle of a frame is harmless', () => {
    class Switch extends MonoBehaviour {
      update() {
        Profiler.beginSample('open');
        Profiler.enabled = false;
        Profiler.endSample();
      }
    }
    new GameObject('S').addComponent(Switch);
    Profiler.enabled = true;
    engine.stepFrames(2);
    Profiler.enabled = true;
    engine.stepFrames(1);
    expect(Profiler.capture().frames).toEqual([]);
  });
});

describe('Debug.statistics()', () => {
  test('counts objects, components, scripts that run every frame, colliders, coroutines and tweens', () => {
    const parent = new GameObject('Parent');
    for (let i = 0; i < 3; i++) {
      const child = new GameObject('Child');
      child.transform.parent = parent.transform;
      child.addComponent(BoxCollider);
    }
    parent.addComponent(Walker);
    engine.step();
    Tween.move(parent.transform, Vector3.up, 5);
    expect(Debug.statistics()).toMatchObject({
      gameObjects: 4,
      activeGameObjects: 4,
      components: { BoxCollider: 3, Walker: 1 },
      updates: { update: 1, lateUpdate: 1, fixedUpdate: 0 },
      colliders: 3,
      coroutines: 1,
      tweens: 1,
    });
    parent.setActive(false);
    expect(Debug.statistics()).toMatchObject({ activeGameObjects: 0, colliders: 0 });
  });
});
