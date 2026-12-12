import { EventEmitter } from 'node:events';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { AuthValidationError } from '../../src/core/errors.js';
import { getBrowserLaunchCommand, openBrowserUrl } from '../../src/utils/browser.js';

class MockChildProcess extends EventEmitter {
  unref = vi.fn();
}

describe('browser launcher utilities', () => {
  it('constructs platform-specific launch commands without shell invocation', () => {
    const complexUrl =
      'https://leetcode.com/accounts/login/?next=/problems/two-sum/&tags=a&b=1|2^3%204';

    const linux = getBrowserLaunchCommand(complexUrl, 'linux');
    expect(linux).toEqual({ command: 'xdg-open', args: [complexUrl] });

    const mac = getBrowserLaunchCommand(complexUrl, 'darwin');
    expect(mac).toEqual({ command: 'open', args: [complexUrl] });

    const win = getBrowserLaunchCommand(complexUrl, 'win32');
    expect(win).toEqual({
      command: 'rundll32',
      args: ['url.dll,FileProtocolHandler', complexUrl],
    });
    expect(win.command).not.toMatch(/cmd|powershell/i);
    expect(win.args).not.toContain('/c');
    expect(win.args).not.toContain('start');
  });

  it('rejects invalid and non-HTTPS URLs before resolving executables', async () => {
    const resolveExec = vi.fn();

    await expect(openBrowserUrl('not a url', { resolveExecutable: resolveExec })).rejects.toThrow(
      AuthValidationError,
    );
    await expect(
      openBrowserUrl('http://leetcode.com/accounts/login/', { resolveExecutable: resolveExec }),
    ).rejects.toThrow(AuthValidationError);
    await expect(
      openBrowserUrl('file:///etc/passwd', { resolveExecutable: resolveExec }),
    ).rejects.toThrow(AuthValidationError);
    await expect(
      openBrowserUrl('javascript:alert(1)', { resolveExecutable: resolveExec }),
    ).rejects.toThrow(AuthValidationError);

    expect(resolveExec).not.toHaveBeenCalled();
  });

  it('returns false when no browser opener executable is found on PATH', async () => {
    const spawnSpy = vi.fn();
    const ok = await openBrowserUrl('https://leetcode.com/accounts/login/', {
      platform: 'linux',
      resolveExecutable: async () => null,
      spawn: spawnSpy as unknown as typeof import('node:child_process').spawn,
    });

    expect(ok).toBe(false);
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('spawns with shell: false and separate arguments, returning true only on exit code 0', async () => {
    const complexUrl = 'https://leetcode.com/accounts/login/?next=/a&b=c|d^e';
    const spawnCalls: Array<{
      readonly bin: string;
      readonly args: readonly string[];
      readonly opts: SpawnOptions;
    }> = [];

    const ok = await openBrowserUrl(complexUrl, {
      platform: 'win32',
      resolveExecutable: async (cmd) =>
        cmd === 'rundll32' ? 'C:\\Windows\\System32\\rundll32.exe' : null,
      spawn: ((bin: string, args: readonly string[], opts: SpawnOptions) => {
        spawnCalls.push({ bin, args, opts });
        const child = new MockChildProcess();
        queueMicrotask(() => child.emit('exit', 0));
        return child as unknown as ChildProcess;
      }) as unknown as typeof import('node:child_process').spawn,
    });

    expect(ok).toBe(true);
    expect(spawnCalls).toEqual([
      {
        bin: 'C:\\Windows\\System32\\rundll32.exe',
        args: ['url.dll,FileProtocolHandler', complexUrl],
        opts: {
          shell: false,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        },
      },
    ]);
  });

  it('returns false on spawn error, synchronous throw, non-zero exit, and confirmation timeout', async () => {
    const url = 'https://leetcode.com/accounts/login/';

    // Spawn error event
    await expect(
      openBrowserUrl(url, {
        platform: 'linux',
        resolveExecutable: async () => '/usr/bin/xdg-open',
        spawn: (() => {
          const child = new MockChildProcess();
          queueMicrotask(() => child.emit('error', new Error('ENOENT')));
          return child as unknown as ChildProcess;
        }) as unknown as typeof import('node:child_process').spawn,
      }),
    ).resolves.toBe(false);

    // Synchronous spawn throw
    await expect(
      openBrowserUrl(url, {
        platform: 'linux',
        resolveExecutable: async () => '/usr/bin/xdg-open',
        spawn: (() => {
          throw new Error('EACCES');
        }) as unknown as typeof import('node:child_process').spawn,
      }),
    ).resolves.toBe(false);

    // Non-zero exit code
    await expect(
      openBrowserUrl(url, {
        platform: 'linux',
        resolveExecutable: async () => '/usr/bin/xdg-open',
        spawn: (() => {
          const child = new MockChildProcess();
          queueMicrotask(() => child.emit('exit', 4));
          return child as unknown as ChildProcess;
        }) as unknown as typeof import('node:child_process').spawn,
      }),
    ).resolves.toBe(false);

    // Timeout without exit does NOT claim success
    const hungChild = new MockChildProcess();
    await expect(
      openBrowserUrl(url, {
        platform: 'linux',
        timeoutMs: 25,
        resolveExecutable: async () => '/usr/bin/xdg-open',
        spawn: (() => hungChild as unknown as ChildProcess) as unknown as typeof import('node:child_process').spawn,
      }),
    ).resolves.toBe(false);
    expect(hungChild.unref).toHaveBeenCalledTimes(1);
  });
});
