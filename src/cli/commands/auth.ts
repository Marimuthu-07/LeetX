import { password } from '@inquirer/prompts';
import chalk from 'chalk';
import type { Command } from 'commander';
import { isValidHeaderToken, type AuthStatus } from '../../auth/auth-status.js';
import { LeetCodeAuthService } from '../../auth/leetcode-auth-service.js';
import {
  InvalidCredentialsError,
  KeychainUnavailableError,
  NonInteractiveTerminalError,
} from '../../core/errors.js';
import { openBrowserUrl } from '../../utils/browser.js';
import { isInteractiveTerminal } from '../prompts/confirm.js';

export const LEETCODE_LOGIN_URL = 'https://leetcode.com/accounts/login/';

export interface AuthPromptIo {
  isInteractive(): boolean;
  promptSecret(message: string): Promise<string>;
}

export interface AuthServiceLike {
  getStatus(): Promise<AuthStatus>;
  validateSession(): Promise<AuthStatus>;
  isStoreAvailable(): Promise<boolean>;
  loginWithCredentials(candidate: {
    readonly leetcodeSession: string;
    readonly csrfToken: string;
  }): Promise<AuthStatus>;
  clearCredentials(): Promise<boolean>;
}

export interface AuthCommandDependencies {
  readonly createAuthService?: (() => AuthServiceLike) | undefined;
  readonly openBrowser?: ((url: string) => Promise<boolean>) | undefined;
  readonly prompt?: AuthPromptIo | undefined;
}

export interface AuthStatusCommandOptions {
  validate?: boolean;
  json?: boolean;
}

export interface AuthLoginCommandOptions {
  browser?: boolean;
  json?: boolean;
}

export interface AuthLogoutCommandOptions {
  json?: boolean;
}

const DEFAULT_PROMPT_IO: AuthPromptIo = {
  isInteractive: isInteractiveTerminal,
  promptSecret: (message: string) =>
    password({ message, mask: '*' }, { output: process.stderr }),
};

function formatAuthState(status: AuthStatus): string {
  switch (status.state) {
    case 'authenticated':
      return chalk.green('authenticated');
    case 'unauthenticated':
      return chalk.yellow('unauthenticated');
    case 'expired':
      return chalk.red('expired');
    case 'unverified':
      return status.credentialsMalformed ? chalk.red('unverified (malformed)') : chalk.yellow('unverified');
    case 'unavailable':
      return chalk.red('unavailable');
  }
}

function shouldStatusExitNonZero(status: AuthStatus, validatedOnline: boolean): boolean {
  if (validatedOnline) {
    return !status.authenticated;
  }
  return status.state === 'unavailable' || status.credentialsMalformed === true;
}

export function registerAuthCommand(
  program: Command,
  deps: AuthCommandDependencies = {},
): void {
  const createAuthService = deps.createAuthService ?? (() => new LeetCodeAuthService());
  const openBrowser = deps.openBrowser ?? openBrowserUrl;
  const prompt = deps.prompt ?? DEFAULT_PROMPT_IO;

  const authCmd = program
    .command('auth')
    .description('Manage LeetCode session authentication in the OS credential store');

  authCmd
    .command('status')
    .description('Inspect LeetCode authentication status (offline by default)')
    .option('--validate', 'Validate stored session credentials online against LeetCode')
    .option('--json', 'Output authentication status as JSON')
    .action(async (options: AuthStatusCommandOptions) => {
      const authService = createAuthService();
      const validatedOnline = Boolean(options.validate);
      const status = validatedOnline
        ? await authService.validateSession()
        : await authService.getStatus();

      if (options.json) {
        console.log(JSON.stringify(status, null, 2));
      } else {
        console.log(chalk.bold('LeetCode Authentication Status'));
        console.log(`  Provider: ${status.providerId}`);
        console.log(`  State:    ${formatAuthState(status)}`);
        if (status.username) {
          console.log(`  Username: ${status.username}`);
        }
        if (status.checkedAt) {
          console.log(`  Checked:  ${status.checkedAt}`);
        }
        if (status.reason) {
          console.log(`  Details:  ${status.reason}`);
        }
      }

      if (shouldStatusExitNonZero(status, validatedOnline)) {
        process.exitCode = 1;
      }
    });

  authCmd
    .command('login')
    .description('Sign in via your browser and store LeetCode session cookies in the OS keyring')
    .option('--no-browser', 'Do not launch a browser automatically')
    .option('--json', 'Output authentication result as JSON')
    .action(async (options: AuthLoginCommandOptions) => {
      if (!prompt.isInteractive()) {
        throw new NonInteractiveTerminalError(
          'leetx auth login requires an interactive terminal for masked credential entry.',
        );
      }

      const authService = createAuthService();
      if (!(await authService.isStoreAvailable())) {
        throw new KeychainUnavailableError('initialize');
      }

      if (options.browser !== false) {
        const opened = await openBrowser(LEETCODE_LOGIN_URL);
        if (opened) {
          if (!options.json) {
            console.log(chalk.cyan(`Opened ${LEETCODE_LOGIN_URL} in your browser.`));
          }
        } else {
          console.error(
            chalk.yellow(
              `Could not open a browser automatically. Open ${LEETCODE_LOGIN_URL} manually.`,
            ),
          );
        }
      } else if (!options.json) {
        console.log(chalk.cyan(`Open ${LEETCODE_LOGIN_URL} in your browser and sign in.`));
      }

      if (!options.json) {
        console.log(
          'After signing in, open browser DevTools -> Cookies for https://leetcode.com and enter:',
        );
      }

      const rawSession = await prompt.promptSecret('LEETCODE_SESSION cookie value:');
      const leetcodeSession = rawSession.trim();
      if (!isValidHeaderToken(leetcodeSession)) {
        throw new InvalidCredentialsError(
          'LEETCODE_SESSION value is empty or contains invalid characters.',
        );
      }

      const rawCsrf = await prompt.promptSecret('csrftoken cookie value:');
      const csrfToken = rawCsrf.trim();
      if (!isValidHeaderToken(csrfToken)) {
        throw new InvalidCredentialsError(
          'csrftoken value is empty or contains invalid characters.',
        );
      }

      const status = await authService.loginWithCredentials({
        leetcodeSession,
        csrfToken,
      });

      if (options.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }

      console.log(
        chalk.green(
          `Authenticated as ${status.username ?? 'unknown'}. Credentials saved to the OS keyring.`,
        ),
      );
    });

  authCmd
    .command('logout')
    .description('Remove locally stored LeetCode credentials from the OS keyring')
    .option('--json', 'Output logout result as JSON')
    .action(async (options: AuthLogoutCommandOptions) => {
      const authService = createAuthService();
      const cleared = await authService.clearCredentials();
      const message = cleared
        ? 'Removed locally stored LeetCode credentials from the OS keyring. Your LeetCode browser session remains unchanged.'
        : 'No locally stored LeetCode credentials were found. Your LeetCode browser session remains unchanged.';

      if (options.json) {
        console.log(
          JSON.stringify(
            {
              providerId: 'leetcode',
              cleared,
              localOnly: true,
              message,
            },
            null,
            2,
          ),
        );
        return;
      }

      console.log(cleared ? chalk.green(message) : chalk.yellow(message));
    });
}
