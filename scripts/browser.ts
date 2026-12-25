/**
 * The game in a headless Chromium, for the tools that look at it: `screenshot.ts` and
 * `profile.ts`. Builds it, serves it, opens one page per player and drives them.
 */
import path from 'node:path';
import { createDevToolsServer } from './devserver';

/** One thing to do in the page. They run in the order they were given on the command line. */
export type PageAction =
  | { kind: 'click'; x: number; y: number }
  | { kind: 'key'; code: string }
  | { kind: 'wait'; ms: number }
  | { kind: 'eval'; source: string }
  | { kind: 'on'; player: number };

/** The action a command-line flag stands for, or `null` for a flag that is not one. */
export function pageAction(flag: string, value: () => string): PageAction | null {
  switch (flag) {
    case '--click': {
      const [x, y] = value().split(',').map(Number);
      return { kind: 'click', x: x ?? 0, y: y ?? 0 };
    }
    case '--key':
      return { kind: 'key', code: value() };
    case '--wait':
      return { kind: 'wait', ms: Number(value()) };
    case '--eval':
      return { kind: 'eval', source: value() };
    case '--on':
      return { kind: 'on', player: Math.trunc(Number(value())) };
    default:
      return null;
  }
}

// Playwright is deliberately not a dependency of the template (it is large and only
// tools need it), so describe the few members used here instead of importing its types.
export interface PageLike {
  on(event: 'console', handler: (message: { type(): string; text(): string }) => void): void;
  on(event: 'pageerror', handler: (error: Error) => void): void;
  goto(url: string, options: { waitUntil: 'load' }): Promise<unknown>;
  waitForFunction(check: () => boolean, arg: undefined, options: { timeout: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  evaluate(source: string): Promise<unknown>;
  screenshot(options: { path: string }): Promise<unknown>;
  mouse: { click(x: number, y: number): Promise<void> };
  keyboard: { press(key: string): Promise<void> };
}
/** Chromium's own protocol, for what Playwright does not wrap. */
export interface DevToolsSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
}
export interface ContextLike {
  newPage(): Promise<PageLike>;
  newCDPSession(page: PageLike): Promise<DevToolsSession>;
}
interface BrowserLike {
  // One context for every player: pages of one context share an origin's storage and
  // BroadcastChannel, like windows of one browser profile.
  newContext(options: { viewport: { width: number; height: number }; deviceScaleFactor: number }): Promise<ContextLike>;
  close(): Promise<void>;
}
interface PlaywrightLike {
  chromium: { launch(options: { args: string[]; executablePath?: string }): Promise<BrowserLike> };
}

/** Playwright, or the end of the process with how to install it. */
export async function loadPlaywright(): Promise<PlaywrightLike> {
  try {
    const moduleName = 'playwright';
    return (await import(moduleName)) as PlaywrightLike;
  } catch {
    console.error('Playwright is not installed. Run: bun add -d playwright && bunx playwright install chromium');
    process.exit(2);
  }
}

export function launchBrowser(playwright: PlaywrightLike, extraArgs: readonly string[] = []): Promise<BrowserLike> {
  return playwright.chromium.launch({
    // Software WebGL and WebGPU (SwiftShader), so this works on machines and CI runners
    // without a GPU, and checks the same renderer players get: the game prefers WebGPU.
    args: [
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      '--enable-unsafe-webgpu',
      '--enable-features=Vulkan',
      '--use-vulkan=swiftshader',
      '--use-webgpu-adapter=swiftshader',
      ...extraArgs,
    ],
    // Set CHROMIUM_PATH to use a specific browser binary instead of Playwright's own.
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
}

/** Builds the game into `dist/`. A build that fails ends the process with its exit code. */
export function buildGame(root: string, flags: readonly string[]): void {
  const build = Bun.spawnSync(['bun', 'run', 'scripts/build.ts', ...flags], {
    cwd: root,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);
}

/**
 * Serves `dist/`. A --devtools build talks to the dev server; it is answered the same way
 * here, so that `synergy.editor.report('...')` saves a report as it would under `bun run dev`.
 *
 * `isolated` sends the headers that make the page "cross-origin isolated". Browsers then
 * show it a clock with steps of 0.005 ms, where other pages get 0.1.
 */
export function serveGame(root: string, { isolated = false } = {}): ReturnType<typeof Bun.serve> {
  const dist = path.join(root, 'dist');
  const devtools = createDevToolsServer(root, { writeLog: false });
  const headers: Record<string, string> = isolated
    ? { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' }
    : {};
  return Bun.serve({
    port: 0,
    websocket: devtools.websocket,
    async fetch(request, server) {
      if (devtools.upgrade(request, server)) return undefined;
      const answer = await devtools.handle(request);
      if (answer) return answer;
      const { pathname } = new URL(request.url);
      const requested = path.join(dist, pathname === '/' ? 'index.html' : path.normalize(pathname));
      const file = Bun.file(requested);
      const inside = requested.startsWith(dist + path.sep);
      return inside && (await file.exists())
        ? new Response(file, { headers })
        : new Response('Not found', { status: 404 });
    },
  });
}

/** `url` with more in its query string. Empty values are left out. */
export function withQuery(url: string, query: Record<string, string>): string {
  const full = new URL(url);
  for (const [name, value] of Object.entries(query)) if (value) full.searchParams.set(name, value);
  return full.href;
}

/** One player's page, with everything it logged as `[  1.234s] LEVEL text`. */
export interface Player {
  number: number;
  page: PageLike;
  logLines: string[];
  printedLines: number;
}

/**
 * Opens a page for each player and waits until the game says it is ready; with several,
 * until player 1 hosts and the others have joined. What a page logs as an error is added to `errors`.
 */
export async function openPlayers(
  context: ContextLike,
  url: string,
  count: number,
  errors: string[],
): Promise<[Player, ...Player[]]> {
  const started = performance.now();
  const multiplayer = count > 1;
  const roomCode = `T${crypto.randomUUID().replace(/-/g, '').slice(0, 5).toUpperCase()}`;
  const playerUrl = (number: number) => {
    if (!multiplayer) return url;
    return withQuery(
      url,
      number === 1 ? { net: 'local', host: roomCode } : { net: 'local', join: roomCode, player: String(number) },
    );
  };
  const open = async (number: number): Promise<Player> => {
    const player: Player = { number, page: await context.newPage(), logLines: [], printedLines: 0 };
    const tag = multiplayer ? `player ${number}: ` : '';
    const logLine = (level: string, text: string) => {
      const seconds = ((performance.now() - started) / 1000).toFixed(3).padStart(8);
      player.logLines.push(`[${seconds}s] ${level.toUpperCase().padEnd(5)} ${text}`);
    };
    player.page.on('console', (message) => {
      const type = message.type() === 'warning' ? 'warn' : message.type();
      logLine(type, message.text());
      if (type === 'error') errors.push(tag + message.text());
    });
    player.page.on('pageerror', (error) => {
      logLine('error', `Uncaught ${String(error)}`);
      errors.push(`${tag}${String(error)}`);
    });
    return player;
  };
  const players: [Player, ...Player[]] = [await open(1)];
  for (let number = 2; number <= count; number++) players.push(await open(number));

  // Every page loads at once, as the windows of a test would; joiners wait for the host.
  await Promise.all(
    players.map(async ({ page, number }) => {
      await page.goto(playerUrl(number), { waitUntil: 'load' });
      await page.waitForFunction(() => document.documentElement.dataset.ready === 'true', undefined, {
        timeout: 30_000,
      });
    }),
  );
  if (!multiplayer) return players;
  await Promise.all(
    players.map(async ({ page, number }) => {
      try {
        await page.waitForFunction(
          () => ['hosting', 'joined'].includes(document.documentElement.dataset.net ?? ''),
          undefined,
          { timeout: 20_000 },
        );
      } catch {
        const state = await page.evaluate('document.documentElement.dataset.net ?? "(not reported)"');
        throw new Error(
          `Player ${number} did not connect (data-net is ${String(state)}). The game must host or join from ` +
            '?host= / ?join= and report it with data-net (see game/src/localPlay.ts).',
        );
      }
    }),
  );
  return players;
}

/** Does one action as `current`, and returns the player the next one is for. */
export async function runAction(action: PageAction, current: Player, players: readonly Player[]): Promise<Player> {
  const { page } = current;
  switch (action.kind) {
    case 'on': {
      const next = players[action.player - 1];
      if (!next) throw new Error(`--on ${action.player}: there are ${players.length} player(s); use --players.`);
      return next;
    }
    case 'wait':
      await page.waitForTimeout(action.ms);
      return current;
    case 'click':
      await page.mouse.click(action.x, action.y);
      break;
    case 'key':
      await page.keyboard.press(action.code);
      break;
    case 'eval':
      console.log(`${action.source} => ${JSON.stringify(await page.evaluate(action.source))}`);
      break;
  }
  // Give the game a couple of frames to react before the next step.
  await page.waitForTimeout(100);
  return current;
}
