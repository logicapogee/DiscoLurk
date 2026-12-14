import { describe, expect, it } from 'vitest';
import { DISCLAIM_LAUNCHER_ENV, DISCLAIM_TARGET_ENV, launchOptions, resolveMacDisclaimLaunch } from './browser';

describe('launch options', () => {
  it.each([true, false])('leave SIGINT, SIGTERM and SIGHUP to the CLI (headless %s)', (headless) => {
    const opts = launchOptions({ channel: 'chrome', headless });
    expect(opts).toMatchObject({ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
  });

  it('passes through executablePath and env when provided', () => {
    const opts = launchOptions({
      channel: 'chrome',
      headless: true,
      executablePath: '/Applications/DiscoLurk.app/Contents/MacOS/disco-lurk',
      env: { PATH: '/usr/bin', [DISCLAIM_TARGET_ENV]: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
    });
    expect(opts.executablePath).toBe('/Applications/DiscoLurk.app/Contents/MacOS/disco-lurk');
    expect(opts.channel).toBeUndefined();
    expect(opts.env).toEqual({
      PATH: '/usr/bin',
      [DISCLAIM_TARGET_ENV]: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    });
  });
});

describe('macOS disclaim launch resolution', () => {
  const launcher = '/Applications/DiscoLurk.app/Contents/MacOS/disco-lurk';
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const edge = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';

  it('routes system Chrome through the disclaim launcher on macOS when configured', async () => {
    const res = await resolveMacDisclaimLaunch(
      { channel: 'chrome' },
      {
        platform: 'darwin',
        env: { PATH: '/usr/bin', HOME: '/Users/alice', [DISCLAIM_LAUNCHER_ENV]: launcher },
        isExecutable: async (p) => p === launcher || p === chrome,
      },
    );
    expect(res).toEqual({
      executablePath: launcher,
      env: { PATH: '/usr/bin', HOME: '/Users/alice', [DISCLAIM_TARGET_ENV]: chrome },
    });
  });

  it('falls back to ~/Applications when /Applications does not have the browser', async () => {
    const userEdge = '/Users/alice/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
    const res = await resolveMacDisclaimLaunch(
      { channel: 'msedge' },
      {
        platform: 'darwin',
        env: { HOME: '/Users/alice', [DISCLAIM_LAUNCHER_ENV]: launcher },
        isExecutable: async (p) => p === launcher || p === userEdge,
      },
    );
    expect(res?.env[DISCLAIM_TARGET_ENV]).toBe(userEdge);
  });

  it('returns null on non-macOS platforms or when launcher/browser is missing', async () => {
    expect(
      await resolveMacDisclaimLaunch(
        { channel: 'chrome' },
        {
          platform: 'linux',
          env: { [DISCLAIM_LAUNCHER_ENV]: launcher },
          isExecutable: async () => true,
        },
      ),
    ).toBeNull();
    expect(
      await resolveMacDisclaimLaunch(
        { channel: 'msedge' },
        {
          platform: 'darwin',
          env: { [DISCLAIM_LAUNCHER_ENV]: launcher },
          isExecutable: async (p) => p === launcher,
        },
      ),
    ).toBeNull();
    expect(
      await resolveMacDisclaimLaunch(
        { channel: 'chrome' },
        {
          platform: 'darwin',
          env: {},
          isExecutable: async (p) => p === chrome || p === edge,
        },
      ),
    ).toBeNull();
  });
});
