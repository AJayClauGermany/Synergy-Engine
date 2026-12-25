import type * as pc from 'playcanvas';
import type { Engine } from './Engine';
import { existingGameObjectOf } from './GameObject';
import { Transform } from './Transform';
import { typeNameOf } from './typeNames';

/** One texture and what it takes in graphics memory. */
export interface TextureStatistics {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
}

/** What the game holds at one moment: `Debug.statistics()`. Plain data. */
export interface SceneStatistics {
  readonly gameObjects: number;
  /** Of those, the ones that are active together with all their parents. */
  readonly activeGameObjects: number;
  /** How many of each component there are, by class name (without the Transforms). */
  readonly components: Readonly<Record<string, number>>;
  /** Scripts that are called every frame, by message. */
  readonly updates: { readonly update: number; readonly lateUpdate: number; readonly fixedUpdate: number };
  readonly coroutines: number;
  readonly tweens: number;
  /** Colliders in play. Each `Physics.raycast` looks at every one of them. */
  readonly colliders: number;
  /** Meshes in the world, seen by the camera or not. Each one in view is a draw call. */
  readonly meshes: number;
  readonly triangles: number;
  /** Different materials among those meshes. */
  readonly materials: number;
  /** Different pairs of mesh and material. Far fewer than `meshes` means many copies of the same thing. */
  readonly distinctMeshes: number;
  readonly lights: number;
  /** Lights that draw everything again into a shadow map. */
  readonly shadowLights: number;
  readonly textures: number;
  /** The ten that take the most memory, render targets and shadow maps included. */
  readonly largestTextures: readonly TextureStatistics[];
  /** Graphics memory in bytes. */
  readonly graphicsMemory: { readonly textures: number; readonly geometry: number; readonly buffers: number };
}

/** @internal The numbers behind `Debug.statistics()`. Visits every object, so not something to do each frame. */
export function collectStatistics(engine: Engine): SceneStatistics {
  const { app, lifecycle, coroutines, tweens } = engine;
  let gameObjects = 0;
  let activeGameObjects = 0;
  let lights = 0;
  let shadowLights = 0;
  const components: Record<string, number> = {};
  const visit = (node: pc.GraphNode): void => {
    const gameObject = existingGameObjectOf(node);
    if (gameObject) {
      gameObjects++;
      if (gameObject.activeInHierarchy) activeGameObjects++;
      for (const component of gameObject._components) {
        if (component instanceof Transform) continue;
        const name = typeNameOf(component);
        components[name] = (components[name] ?? 0) + 1;
      }
      const light = (node as pc.Entity).light;
      if (light?.enabled && gameObject.activeInHierarchy) {
        lights++;
        if (light.castShadows) shadowLights++;
      }
    }
    for (const child of node.children) visit(child);
  };
  visit(app.root);

  // The layers hold what is drawn, whoever put it there: renderers, tilemaps, sprites.
  const instances = new Set<pc.MeshInstance>();
  for (const layer of app.scene.layers?.layerList ?? []) {
    for (const instance of layer.meshInstances) instances.add(instance);
  }
  const materials = new Set<unknown>();
  const pairs = new Map<unknown, Set<unknown>>();
  let distinctMeshes = 0;
  let triangles = 0;
  for (const { mesh, material } of instances) {
    materials.add(material);
    let seen = pairs.get(mesh);
    if (!seen) pairs.set(mesh, (seen = new Set()));
    if (!seen.has(material)) distinctMeshes++;
    seen.add(material);
    triangles += Math.floor((mesh?.primitive?.[0]?.count ?? 0) / 3);
  }

  const device = app.graphicsDevice;
  const textures = [...(device.textures as Iterable<pc.Texture>)];
  const memory = (device as unknown as { _vram: { tex: number; vb: number; ib: number; ub: number; sb: number } })
    ._vram;
  return {
    gameObjects,
    activeGameObjects,
    components,
    updates: lifecycle.updateCounts,
    coroutines: coroutines.count,
    tweens: tweens.count,
    colliders: engine.colliders.size,
    meshes: instances.size,
    triangles,
    materials: materials.size,
    distinctMeshes,
    lights,
    shadowLights,
    textures: textures.length,
    largestTextures: textures
      .map(({ name, width, height, gpuSize }) => ({ name: name || '(unnamed)', width, height, bytes: gpuSize }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 10),
    graphicsMemory: {
      textures: memory.tex,
      geometry: memory.vb + memory.ib,
      buffers: memory.ub + memory.sb,
    },
  };
}
