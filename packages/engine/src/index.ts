// Synergy Engine: a Unity-style API for TypeScript, running on PlayCanvas.
// Import everything from '@synergy/engine'.

export * from './math';

export { Engine, type EngineOptions } from './core/Engine';
export { EngineObject, isAlive } from './core/EngineObject';
export { nameType, typeNameOf } from './core/typeNames';
export { GameObject, gameObjectOf } from './core/GameObject';
export { Component, Behaviour, type ComponentClass, type ConcreteComponentClass } from './core/Component';
export { MonoBehaviour } from './core/MonoBehaviour';
export type { UseCamelCase } from './core/messageNames';
export { Transform, Space } from './core/Transform';
export { PrimitiveType } from './core/hooks';
export {
  Coroutine,
  YieldInstruction,
  CustomYieldInstruction,
  WaitForSeconds,
  WaitForSecondsRealtime,
  WaitForEndOfFrame,
  WaitForFixedUpdate,
  WaitUntil,
  WaitWhile,
  type IEnumerator,
  type Yieldable,
} from './core/Coroutine';
export { Time } from './core/Time';
export { Input, KeyCode, Screen } from './core/Input';
export { Debug } from './core/Debug';
export { Profiler } from './core/Profiler';
export type { ProfilerCapture, ProfilerEnvironment, ProfilerFrame, ProfilerSampleInfo } from './core/ProfilerRecorder';
export type { SceneStatistics, TextureStatistics } from './core/statistics';
export { Application, LogType } from './core/Application';
export { Gizmos } from './core/Gizmos';
export { ScreenCapture } from './core/ScreenCapture';
export type { HierarchyOptions } from './core/hierarchy';
export { RenderSettings } from './core/RenderSettings';
export { UnityEvent, Observable, type ReadonlyValue } from './core/events';
export { Tween, Ease, LoopType, type EaseFunction } from './core/Tween';
export { Scene, SceneManager, LoadSceneMode, type SceneBuilder, type SceneDefinition } from './core/SceneManager';
export {
  Prefab,
  instantiate,
  destroy,
  destroyImmediate,
  dontDestroyOnLoad,
  findAnyObjectByType,
  findFirstObjectByType,
  findObjectsByType,
  FindObjectsInactive,
  FindObjectsSortMode,
  findObjectOfType,
  findObjectsOfType,
} from './core/Object';

export { Camera, CameraClearFlags } from './components/Camera';
export { Light, LightType, LightShadows } from './components/Light';
export { Mesh, Material, MeshFilter, MeshRenderer, type Texture } from './components/rendering';
export { Sprite, type SpriteRect, type SpriteOptions } from './components/Sprite';
export { SpriteRenderer } from './components/SpriteRenderer';
export { AudioClip, AudioSource, AudioListener } from './components/Audio';
import './components/primitives';

export { Collider, BoxCollider, SphereCollider, CapsuleCollider, type RaycastHit } from './physics/Collider';
export { Physics, LayerMask } from './physics/Physics';

export { Assets, Model } from './assets/Assets';

export { Canvas, CanvasScaler, RenderMode, ScaleMode } from './ui/Canvas';
export { RectTransform, type Rect } from './ui/RectTransform';
export { Image } from './ui/Image';

export {
  CellLayout,
  CellSwizzle,
  type GridShape,
  hexCellSize,
  Hex,
  Square,
  findPath,
  findReachable,
  Reachable,
  type PathfindingOptions,
  type PathResult,
} from './grid';
export { Grid, type GridHit } from './tilemap/Grid';
export { Tilemap, TileBase, Tile, TileFlags, type TileData } from './tilemap/Tilemap';
export { TilemapRenderer } from './tilemap/TilemapRenderer';
export {
  TilePalette,
  createTilemaps,
  tilemapsToData,
  type TilePaletteLoadOptions,
  type BuiltTilemaps,
} from './tilemap/TilePalette';

export {
  Catalog,
  type SpriteData,
  type SpriteSheetData,
  type TileDefinition,
  type TilePaletteData,
  type TilemapLayerData,
  type TilemapData,
  type LayerCell,
  layerNamed,
  layerTileAt,
  layerCells,
  encodeLayer,
  checkTilemapData,
  checkTilePaletteData,
} from './data';
