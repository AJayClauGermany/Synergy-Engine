import { type Engine, Gizmos, Profiler, ScreenCapture } from '@synergy/engine';
import { render } from 'preact';
import { EditorApplication } from './EditorApplication';
import { EditorPrefs } from './EditorPrefs';
import { Editor, type EditorActions } from './editor/Editor';
import { EDITOR_STYLE } from './editor/styles';
import { Feedback } from './feedback/Feedback';
import { FeedbackOverlay } from './feedback/FeedbackOverlay';
import { watchPreactTree } from './feedback/hud';
import { DevServerLink } from './link';
import { LogCapture } from './logs';
import { buildReport, type ReportExtra } from './report';
import { Selection } from './Selection';

export interface AttachEditorOptions {
  /** The log to show and save. Default: a new capture, installed now. Start one earlier with `startLogCapture()`. */
  logs?: LogCapture;
  /** Open the editor straight away. Default: as it was left, or when the URL has `?editor`. */
  open?: boolean;
  /** Written at the top of `.logs/game.log`, e.g. the build id. */
  header?: string;
  /**
   * What feedback (F7) says about where the game was, besides the scene and the frame:
   * the screen it is on, whose turn it is. Read when the prompt is made.
   *
   *   attachEditor(engine, { feedbackContext: () => ({ Screen: flow.value.screen }) });
   */
  feedbackContext?: () => Readonly<Record<string, unknown>>;
}

/** What `attachEditor` returns, also reachable from the browser console as `synergy.editor`. */
export interface EditorHandle {
  readonly logs: LogCapture;
  readonly isOpen: boolean;
  open(): void;
  close(): void;
  toggle(): void;
  /**
   * Saves a report (`.reports/<time>/` and `.reports/latest/`) and resolves to its folder.
   * With `seconds`, that much play is recorded first and its `performance.md` is about
   * exactly that; without, it is about the last ten seconds or so.
   */
  report(note?: string, seconds?: number): Promise<string | null>;
  /**
   * Notes made by clicking things in the game, and the prompt they become (F7 opens the
   * picker). From the console: `synergy.editor.feedback.note(x, y, 'comment')`, then
   * `await synergy.editor.feedback.save()`.
   */
  readonly feedback: Feedback;
  /** Whether the feedback picker is open. */
  readonly isPicking: boolean;
  /** Opens or closes the feedback picker. The notes are kept either way. */
  pick(open?: boolean): void;
  /** Saves the game view to `.screenshots/` and resolves to its path. */
  screenshot(name?: string): Promise<string | null>;
  /** Takes the editor away and gives the page back as it was. */
  detach(): void;
}

let early: LogCapture | null = null;

/**
 * Starts recording the console now, before the engine exists, so that a failure while the
 * game starts is in the log too. `attachEditor` picks this capture up.
 */
export function startLogCapture(): LogCapture {
  if (!early) {
    early = new LogCapture();
    early.install();
  }
  return early;
}

const editable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

/**
 * Attaches the editor to a running engine: Unity's editor windows over the game, for
 * development builds. Nothing shows until it is opened, so the game looks as it ships.
 *
 *   `            open or close the editor (Hierarchy, Inspector, Console, Game)
 *   F7           feedback: click anything in the game, comment, copy the prompt for an agent
 *   F8           save a report: screenshot, log, hierarchy, HUD text, your note
 *   F9           save a screenshot
 *   Ctrl+P       play / pause          Ctrl+Shift+P  pause          Ctrl+Alt+P  step
 *
 * It also streams the log to `.logs/game.log` through the dev server, lets
 * `bun run report` ask this page for a report, and makes `Debug.break()`,
 * `Application.isEditor`, gizmos and `ScreenCapture.captureScreenshot` work.
 */
export function attachEditor(engine: Engine, options: AttachEditorOptions = {}): EditorHandle {
  const logs = options.logs ?? startLogCapture();
  // Before the HUD first renders, so the picker knows which component drew each element.
  watchPreactTree();
  const style = document.createElement('style');
  style.textContent = EDITOR_STYLE;
  document.head.append(style);
  const root = document.createElement('div');
  root.id = 'synergy-editor';
  document.body.append(root);

  const container = engine.canvas.parentElement;
  const originalStyle = container?.getAttribute('style') ?? null;
  let isOpen = false;
  let isPicking = false;
  let viewObserver: ResizeObserver | null = null;
  let toast: { text: string; timer: ReturnType<typeof setTimeout> } | null = null;

  const say = (text: string) => {
    if (toast) clearTimeout(toast.timer);
    toast = { text, timer: setTimeout(() => ((toast = null), draw()), 5000) };
    draw();
  };
  const copy = (text: string) => void navigator.clipboard?.writeText(text).catch(() => {});

  const saveReport = async (note: string, extra: ReportExtra = {}) => {
    const report = await buildReport(engine, logs, note, extra);
    return { report, folder: await link.saveReport(report) };
  };
  const feedback = new Feedback(engine, {
    saveReport: async (note, extra) => (await saveReport(note, extra)).folder,
    context: options.feedbackContext,
  });
  const copyFeedback = async () => {
    const { prompt, folder } = await feedback.save();
    copy(prompt);
    say(
      folder
        ? `The prompt is on the clipboard: paste it to your agent. Saved with pictures to ${folder}.`
        : 'The prompt is on the clipboard: paste it to your agent. (No dev server, so no pictures were saved.)',
    );
  };
  const setPicking = (value: boolean) => {
    if (isPicking === value) return;
    isPicking = value;
    draw();
  };

  const handle: EditorHandle = {
    logs,
    feedback,
    get isPicking() {
      return isPicking;
    },
    pick: (open) => setPicking(open ?? !isPicking),
    get isOpen() {
      return isOpen;
    },
    open: () => setOpen(true),
    close: () => setOpen(false),
    toggle: () => setOpen(!isOpen),
    async report(note = '', seconds = 0) {
      if (seconds > 0) {
        engine.run(() => {
          Profiler.enabled = true;
          // Screens go up to 240 Hz; the frames of the whole recording have to fit.
          Profiler.maxFrames = Math.max(Profiler.maxFrames, Math.ceil(seconds * 250));
          Profiler.clear();
        });
        await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      }
      const { report, folder } = await saveReport(note);
      if (folder) {
        copy(folder);
        say(`Report saved to ${folder} (also .reports/latest). Its path is on the clipboard.`);
      } else {
        copy(`${report.files['summary.md'] ?? ''}\n\n## Log\n\n${report.files['log.txt'] ?? ''}`);
        say('No dev server to save to: the summary and log are on the clipboard instead.');
      }
      return folder;
    },
    async screenshot(name) {
      const saved = await engine.run(() => ScreenCapture.captureScreenshot(name ?? ''));
      say(saved ? `Screenshot saved: ${saved}` : 'The game view could not be read.');
      return saved;
    },
    detach() {
      setOpen(false);
      setPicking(false);
      stopLink();
      engine.editor = null;
      removeEventListener('keydown', onKey, true);
      engine.app.systems.off('postUpdate', drawGizmos);
      offSelect();
      offErrors();
      offBadge();
      render(null, root);
      root.remove();
      style.remove();
    },
  };

  const link = new DevServerLink(logs, (note, seconds) => handle.report(note, seconds));
  const stopLink = link.start(
    `=== Synergy log ${new Date().toISOString()} ${location.href}${options.header ? ` ${options.header}` : ''} ===`,
  );

  // Always recording, so that a report made just after a stutter has the stutter in it. The
  // editor's Profiler switches it off for whoever wants the last few microseconds back.
  engine.run(() => {
    if (EditorPrefs.getBool('profiler.record', true)) Profiler.enabled = true;
  });

  engine.editor = {
    pause: () => {
      EditorApplication.isPaused = true;
      if (!isOpen) setOpen(true);
    },
    saveScreenshot: (name, dataUrl) => link.saveScreenshot(dataUrl, name || undefined),
  };

  // Gizmos are drawn after every lateUpdate, and once more when the selection changes
  // while paused, since nothing else would draw the frame.
  const drawGizmos = () => {
    if (isOpen && EditorPrefs.getBool('game.gizmos', true)) Gizmos._drawAll(Selection.activeGameObject);
  };
  engine.app.systems.on('postUpdate', drawGizmos);
  const offSelect = Selection.selectionChanged.addListener(() => {
    if (EditorApplication.isPaused && !engine.isHeadless) {
      engine.run(drawGizmos);
      engine.app.render();
    }
  });

  // Unity's Error Pause: stop on the frame an error is logged, with the editor open on it.
  const offErrors = logs.subscribe((entry, repeated) => {
    if (repeated || entry.level !== 'error' || !EditorPrefs.getBool('console.errorPause', false)) return;
    if (!EditorApplication.isPaused) engine.editor?.pause();
  });

  const actions: EditorActions = {
    report: async (note) => {
      await handle.report(note);
    },
    screenshot: async () => {
      await handle.screenshot();
    },
    close: () => setOpen(false),
    feedback: () => setPicking(!isPicking),
    gameView(element) {
      viewObserver?.disconnect();
      viewObserver = null;
      if (!element || !container) return;
      // The canvas stays where it is in the page; it is laid over the Game panel, so the
      // HUD (which sits on the same parent) and the mouse position follow it.
      const place = () => {
        const rect = element.getBoundingClientRect();
        Object.assign(container.style, {
          position: 'fixed',
          left: `${rect.left}px`,
          top: `${rect.top}px`,
          width: `${rect.width}px`,
          height: `${rect.height}px`,
        });
      };
      viewObserver = new ResizeObserver(place);
      viewObserver.observe(element);
      place();
    },
  };

  function draw(): void {
    const errors = logs.counts.error;
    render(
      <>
        {isOpen && <Editor engine={engine} logs={logs} actions={actions} />}
        {isPicking && (
          <FeedbackOverlay feedback={feedback} actions={{ copy: copyFeedback, close: () => setPicking(false) }} />
        )}
        {!isOpen && errors > 0 && (
          <button
            type="button"
            className="synergy-editor-badge"
            title="Open the editor (`)"
            onClick={() => setOpen(true)}
          >
            ⛔ {errors} {errors === 1 ? 'error' : 'errors'} · press ` to see
          </button>
        )}
        {toast && <div className="synergy-editor-toast">{toast.text}</div>}
      </>,
      root,
    );
  }

  function setOpen(value: boolean): void {
    if (isOpen === value) return;
    isOpen = value;
    EditorPrefs.setBool('open', value);
    if (!value && container) {
      viewObserver?.disconnect();
      viewObserver = null;
      if (originalStyle === null) container.removeAttribute('style');
      else container.setAttribute('style', originalStyle);
    }
    draw();
  }

  // The badge only has to change when an error arrives.
  const offBadge = logs.subscribe((entry, repeated) => {
    if (!isOpen && !repeated && entry.level === 'error') draw();
  });

  function onKey(event: KeyboardEvent): void {
    const typing = editable(event.target);
    const ctrl = event.ctrlKey || event.metaKey;
    let handled = true;
    if (event.code === 'F7') setPicking(!isPicking);
    else if (event.code === 'Escape' && isPicking && !typing) setPicking(false);
    else if (event.code === 'F8') void handle.report();
    else if (event.code === 'F9') void handle.screenshot();
    else if (typing) handled = false;
    else if (event.code === 'Backquote' && !ctrl) handle.toggle();
    else if (ctrl && event.code === 'KeyP' && event.altKey) EditorApplication.step();
    else if (ctrl && event.code === 'KeyP' && event.shiftKey) EditorApplication.isPaused = !EditorApplication.isPaused;
    else if (ctrl && event.code === 'KeyP') EditorApplication.isPaused = !EditorApplication.isPaused;
    else handled = false;
    if (handled) {
      // Keep the browser's own meaning of the key (print, devtools) and the game's out of it.
      event.preventDefault();
      event.stopPropagation();
    }
  }
  addEventListener('keydown', onKey, true);

  const fromUrl = new URLSearchParams(location.search).has('editor');
  setOpen(options.open ?? (fromUrl || EditorPrefs.getBool('open', false)));
  draw();
  return handle;
}
