import { access, constants, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { RunError, type BrowserChannel } from '@disco-lurk/core';
import { acquireProfileLock, type ProfileLock } from './profile-lock';

type LaunchPersistentContextOptions = NonNullable<Parameters<typeof chromium.launchPersistentContext>[1]>;

export const DISCLAIM_LAUNCHER_ENV = 'LURK_DISCLAIM_LAUNCHER';
export const DISCLAIM_TARGET_ENV = 'LURK_DISCLAIM_TARGET';

interface LaunchOptions {
  profileDir: string;
  runId: string;
  channel: BrowserChannel;
  headless: boolean;
  executablePath?: string;
  env?: Record<string, string>;
  proxy?: string;
}

export interface BrowserSession {
  context: BrowserContext;
  page: Page;
  lock: ProfileLock;
  /** Closes the browser, then releases the Profile lock. */
  close(): Promise<void>;
}

/** Headed windows are 1200 wide and as tall as the screen; headless uses a fixed tall viewport. */
export const HEADED_WIDTH = 1200;
const HEADLESS_VIEWPORT = { width: 1280, height: 1600 } as const;

/** Hides the automation flag; the browser's own user agent is kept. */
export const LAUNCH_ARGS = ['--disable-blink-features=AutomationControlled'];
export const IGNORE_DEFAULT_ARGS = ['--enable-automation'];

function macosBrowserCandidates(channel: BrowserChannel, home?: string): string[] {
  const app =
    channel === 'chrome'
      ? 'Google Chrome.app/Contents/MacOS/Google Chrome'
      : 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
  return [`/Applications/${app}`, ...(home ? [join(home, 'Applications', app)] : [])];
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * On macOS desktop runs, the Tauri shell sets `LURK_DISCLAIM_LAUNCHER` to its own binary so Chrome
 * or Edge is exec'd with `responsibility_spawnattrs_setdisclaim`. Without disclaiming, macOS TCC
 * attributes the browser's own bundle/data checks to DiscoLurk ("已阻止修改 Mac 上的 App").
 */
export async function resolveMacDisclaimLaunch(
  opts: Pick<LaunchOptions, 'channel' | 'executablePath'>,
  deps: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    isExecutable?: (path: string) => Promise<boolean>;
  } = {},
): Promise<{ executablePath: string; env: Record<string, string> } | null> {
  if ((deps.platform ?? process.platform) !== 'darwin') return null;
  const sourceEnv = deps.env ?? process.env;
  const launcher = sourceEnv[DISCLAIM_LAUNCHER_ENV];
  if (!launcher) return null;
  const check = deps.isExecutable ?? isExecutableFile;
  if (!(await check(launcher))) return null;

  const candidates = opts.executablePath ? [opts.executablePath] : macosBrowserCandidates(opts.channel, sourceEnv.HOME);
  let target: string | null = null;
  for (const candidate of candidates) {
    if (await check(candidate)) {
      target = candidate;
      break;
    }
  }
  if (!target) return null;

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v !== undefined && k !== DISCLAIM_LAUNCHER_ENV) env[k] = v;
  }
  env[DISCLAIM_TARGET_ENV] = target;
  return { executablePath: launcher, env };
}

/**
 * Signals stay with the CLI's stop handlers: a first Ctrl+C is a graceful stop that still reads the
 * progress page, so Playwright must not close the browser on SIGINT/SIGTERM/SIGHUP by itself.
 */
export function launchOptions(opts: Omit<LaunchOptions, 'profileDir' | 'runId'>): LaunchPersistentContextOptions {
  return {
    ...(opts.executablePath ? { executablePath: opts.executablePath } : { channel: opts.channel }),
    ...(opts.env ? { env: opts.env } : {}),
    headless: opts.headless,
    args: opts.headless ? LAUNCH_ARGS : [...LAUNCH_ARGS, `--window-size=${HEADED_WIDTH},1000`],
    ignoreDefaultArgs: IGNORE_DEFAULT_ARGS,
    viewport: opts.headless ? HEADLESS_VIEWPORT : null,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    ...(opts.proxy ? { proxy: { server: opts.proxy } } : {}),
  };
}

/** One app-owned Profile directory, locked for the lifetime of the browser. */
export async function launchProfile(opts: LaunchOptions): Promise<BrowserSession> {
  await mkdir(opts.profileDir, { recursive: true });
  const lock = await acquireProfileLock(opts.profileDir, opts.runId);
  let context: BrowserContext;
  try {
    const disclaimed = await resolveMacDisclaimLaunch(opts);
    const launch = disclaimed ? { ...opts, executablePath: disclaimed.executablePath, env: disclaimed.env } : opts;
    context = await chromium.launchPersistentContext(opts.profileDir, launchOptions(launch));
  } catch (err) {
    await lock.release();
    const message = String((err as Error).message ?? err);
    if (/is not found at|Chromium distribution .* is not found|executable doesn't exist/i.test(message)) {
      throw new RunError('browser-missing', message.split('\n')[0]!);
    }
    throw err;
  }
  const page = context.pages()[0] ?? (await context.newPage());
  if (!opts.headless) await setWindowSize(page, HEADED_WIDTH);
  return {
    context,
    page,
    lock,
    async close() {
      try {
        await context.close();
      } finally {
        await lock.release();
      }
    },
  };
}

/** Resizes the real window (headed); the page then lays out exactly as a user's window would. */
export async function setWindowSize(page: Page, width: number, height?: number): Promise<{ width: number; height: number }> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const h = height ?? (await page.evaluate(() => screen.availHeight));
    const { windowId } = (await cdp.send('Browser.getWindowForTarget')) as { windowId: number };
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { width, height: h } });
    return { width, height: h };
  } finally {
    await cdp.detach().catch(() => {});
  }
}
