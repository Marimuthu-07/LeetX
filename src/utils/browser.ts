import { spawn } from 'node:child_process';
import { AuthValidationError } from '../core/errors.js';
import { resolveExecutable } from './process.js';

const DEFAULT_BROWSER_LAUNCH_TIMEOUT_MS = 5000;

export interface BrowserLaunchDeps {
  readonly platform?: NodeJS.Platform | undefined;
  readonly resolveExecutable?: ((command: string) => Promise<string | null>) | undefined;
  readonly spawn?: typeof spawn | undefined;
  readonly timeoutMs?: number | undefined;
}

export function getBrowserLaunchCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): { readonly command: string; readonly args: readonly string[] } {
  if (platform === 'darwin') {
    return { command: 'open', args: [url] };
  }
  if (platform === 'win32') {
    return { command: 'rundll32', args: ['url.dll,FileProtocolHandler', url] };
  }
  return { command: 'xdg-open', args: [url] };
}

/**
 * Attempts to open an HTTPS URL in the user's default browser without invoking a shell.
 * Returns `true` only when the OS launcher exits cleanly (`0`), and `false` if no
 * opener exists, spawning fails, the launcher exits non-zero, or launch confirmation
 * times out.
 */
export async function openBrowserUrl(
  rawUrl: string,
  deps: BrowserLaunchDeps = {},
): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AuthValidationError('Browser target URL is invalid.');
  }
  if (parsed.protocol !== 'https:') {
    throw new AuthValidationError('Browser target URL must use HTTPS.');
  }

  const platform = deps.platform ?? process.platform;
  const resolveExec = deps.resolveExecutable ?? resolveExecutable;
  const spawnFn = deps.spawn ?? spawn;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_BROWSER_LAUNCH_TIMEOUT_MS;

  const { command, args } = getBrowserLaunchCommand(parsed.toString(), platform);
  const resolvedBin = await resolveExec(command);
  if (!resolvedBin) {
    return false;
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawnFn(resolvedBin, [...args], {
        shell: false,
        detached: true,
        stdio: 'ignore',
        windowsHide: platform === 'win32',
      });
    } catch {
      resolve(false);
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.unref();
      } catch {
        // Ignore if child handle cannot be unreferenced.
      }
      finish(false);
    }, timeoutMs);
    timer.unref();

    child.on('error', () => {
      finish(false);
    });

    child.on('exit', (code) => {
      finish(code === 0);
    });
  });
}
