/**
 * Opens the game in headless Chromium, optionally drives it, and saves a screenshot.
 * This is how an agent (or CI) checks what the game actually looks like.
 *
 *   bun run screenshot                                  # build, serve dist/, capture .screenshots/game.png
 *   bun run screenshot --out shots/turn2.png --click 640,400 --key Space --wait 500
 *   bun run screenshot --url http://localhost:3000      # capture an already running dev server
 *   bun run screenshot --scene MyScene --eval "synergy.GameObject.find('Board') !== null"
 *   bun run screenshot --hierarchy                      # also print the scene as text (Debug.hierarchy())
 *   bun run screenshot --stats                          # how much is in the game: objects, meshes, textures (Debug.statistics())
 *   bun run screenshot --renderer webgl2                # force WebGL2 (the game prefers WebGPU)
 *   bun run screenshot --devtools                       # a build with the editor, opened (Hierarchy, Inspector, Console)
 *   bun run screenshot --key Space --logs               # print what the page logged so far
 *   bun run screenshot --scene Frontier --players 2     # two players in a local room: game-p1.png, game-p2.png
 *   bun run screenshot --players 2 --on 2 --click 640,400 --on 1 --wait 500   # act as player 2, then look as 1
 *
 * Several players (Unity's Multiplayer Play Mode, headless): `--players N` opens N pages of
 * one browser. Player 1 hosts a local room (`?net=local&host=CODE`), the others join it
 * (`?join=CODE&player=2`, ...; see game/src/localPlay.ts), and the run waits until each
 * page reports itself connected (`data-net` on its root element). Actions apply to the
 * player chosen with `--on N` (player 1 to begin with). Each player gets its own image
 * and log: `game-p1.png`, `game-p1.log`, `game-p2.png`, ...
 *
 * Size: --width, --height (CSS pixels) and --scale (device pixel ratio; use 2 for a sharp image to share).
 * The build keeps class names so messages are readable; --release tests the minified build that ships.
 * Actions (--click x,y / --key Code / --wait ms / --eval js / --hierarchy / --stats / --logs) run in the order given.
 * `--eval` prints the expression's JSON result; `synergy` is the engine API plus `engine`.
 * `--hierarchy` prints every GameObject with its components, position and script fields:
 * often quicker to check than the image, and it can be repeated between other actions.
 * Everything the page logged is saved next to the image (`.screenshots/game.log` for
 * `game.png`), one line per message with its level, so a run can be read afterwards.
 * Exits with code 1 if the page logs an error, so it doubles as a smoke test.
 *
 * Needs Playwright with Chromium: `bun add -d playwright && bunx playwright install chromium`
 * (already present in Claude Code cloud sessions).
 */
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { formatStatistics } from '../packages/devtools/src/profile/format';
import type { SceneStatistics } from '../packages/engine/src/core/statistics';
import {
  buildGame,
  launchBrowser,
  loadPlaywright,
  openPlayers,
  type PageAction,
  pageAction,
  runAction,
  serveGame,
  withQuery,
} from './browser';
import { queueThisProcess } from './queue';

type Action = PageAction | { kind: 'hierarchy' } | { kind: 'stats' } | { kind: 'logs' };

const root = path.resolve(import.meta.dir, '..');
const options = {
  url: '',
  out: '.screenshots/game.png',
  width: 1280,
  height: 720,
  scale: 1,
  scene: '',
  renderer: '',
  settle: 600,
  build: true,
  release: false,
  devtools: false,
  players: 1,
};
const actions: Action[] = [];

const args = Bun.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const flag = args[i];
  const value = () => {
    const next = args[++i];
    if (next === undefined) throw new Error(`${flag} needs a value`);
    return next;
  };
  switch (flag) {
    case '--url':
      options.url = value();
      break;
    case '--out':
      options.out = value();
      break;
    case '--width':
      options.width = Number(value());
      break;
    case '--height':
      options.height = Number(value());
      break;
    case '--scale':
      options.scale = Number(value());
      break;
    case '--scene':
      options.scene = value();
      break;
    case '--renderer':
      options.renderer = value();
      break;
    case '--settle':
      options.settle = Number(value());
      break;
    case '--no-build':
      options.build = false;
      break;
    case '--release':
      options.release = true;
      break;
    case '--devtools':
      options.devtools = true;
      break;
    case '--hierarchy':
      actions.push({ kind: 'hierarchy' });
      break;
    case '--stats':
      actions.push({ kind: 'stats' });
      break;
    case '--logs':
      actions.push({ kind: 'logs' });
      break;
    case '--players':
      options.players = Math.max(1, Math.min(8, Math.trunc(Number(value()))));
      break;
    default: {
      const action = pageAction(flag ?? '', value);
      if (!action) throw new Error(`Unknown option ${flag}. See the comment at the top of scripts/screenshot.ts.`);
      actions.push(action);
    }
  }
}

const playwright = await loadPlaywright();

// Chromium is the largest thing this project runs: one screenshot at a time on a small machine.
await queueThisProcess('screenshot', 600);

// Serve a fresh production build unless pointed at a running server.
let server: ReturnType<typeof Bun.serve> | null = null;
let url = options.url;
if (!url) {
  // Class names are kept so that errors and --hierarchy can be read; --release builds exactly what ships.
  if (options.build)
    buildGame(root, [...(options.release ? [] : ['--keep-names']), ...(options.devtools ? ['--devtools'] : [])]);
  server = serveGame(root);
  url = server.url.href;
}
url = withQuery(url, { scene: options.scene, renderer: options.renderer, editor: options.devtools ? '1' : '' });

const browser = await launchBrowser(playwright);
const errors: string[] = [];
let exitCode = 0;
const multiplayer = options.players > 1;

try {
  const context = await browser.newContext({
    viewport: { width: options.width, height: options.height },
    deviceScaleFactor: options.scale,
  });
  const players = await openPlayers(context, url, options.players, errors);
  const [first] = players;
  await first.page.waitForTimeout(options.settle);
  const device = await first.page.evaluate('synergy.engine.app.graphicsDevice.deviceType');

  let current = first;
  for (const action of actions) {
    if (action.kind === 'hierarchy') {
      console.log(await current.page.evaluate('synergy.Debug.hierarchy()'));
    } else if (action.kind === 'stats') {
      console.log(formatStatistics((await current.page.evaluate('synergy.Debug.statistics()')) as SceneStatistics));
    } else if (action.kind === 'logs') {
      console.log(current.logLines.slice(current.printedLines).join('\n') || '(nothing logged since the last --logs)');
      current.printedLines = current.logLines.length;
    } else {
      current = await runAction(action, current, players);
    }
  }

  const base = path.resolve(root, options.out).replace(/\.png$/i, '');
  await mkdir(path.dirname(base), { recursive: true });
  for (const player of players) {
    const name = multiplayer ? `${base}-p${player.number}` : base;
    await player.page.screenshot({ path: `${name}.png` });
    await Bun.write(`${name}.log`, player.logLines.length > 0 ? `${player.logLines.join('\n')}\n` : '');
    console.log(
      `Saved ${path.relative(process.cwd(), `${name}.png`)} (${options.width}x${options.height} at ${options.scale}x, ` +
        `${String(device)}) and its log, ${path.relative(process.cwd(), `${name}.log`)} (${player.logLines.length} lines)`,
    );
  }
} catch (error) {
  errors.push(String(error));
} finally {
  await browser.close();
  await server?.stop(true);
}

if (errors.length > 0) {
  console.error(`The page reported ${errors.length} error(s):`);
  for (const error of errors) console.error(`  ${error}`);
  exitCode = 1;
}
process.exit(exitCode);
