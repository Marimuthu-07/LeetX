import chalk from 'chalk';
import type { Command } from 'commander';
import { ConfigValidationError } from '../../core/errors.js';
import { createCliContext } from '../context.js';

function getNestedValue(obj: Record<string, unknown>, keyPath: string): unknown {
  const parts = keyPath.split('.');
  let current: unknown = obj;
  for (const part of parts) {
    if (current === null || typeof current !== 'object' || !(part in current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export function registerConfigCommand(program: Command): void {
  const configCmd = program
    .command('config')
    .description('Inspect or update LeetX workspace configuration');

  configCmd
    .command('list', { isDefault: true })
    .description('Display current workspace configuration')
    .option('--json', 'Output raw JSON')
    .action(async (options: { json?: boolean }, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);
      const config = await ctx.workspaceManager.getConfig();

      if (options.json) {
        console.log(JSON.stringify(config, null, 2));
        return;
      }

      console.log(chalk.bold('LeetX Workspace Configuration'));
      console.log(`  workspaceName:             ${config.workspaceName}`);
      console.log(`  defaultLanguage:           ${config.defaultLanguage}`);
      console.log(`  defaultProvider:           ${config.defaultProvider}`);
      console.log(`  editor:                    ${config.editor ?? '(unset)'}`);
      console.log(`  problemIdPadWidth:         ${config.problemIdPadWidth}`);
      console.log(`  testTimeoutMs:             ${config.testTimeoutMs}`);
      console.log(`  directories.problemsDir:   ${config.directories.problemsDir}`);
      console.log(`  directories.approachesDir: ${config.directories.approachesDir}`);
      console.log(`  directories.submissionsDir:${config.directories.submissionsDir}`);
      console.log(`  directories.testsDir:      ${config.directories.testsDir}`);
    });

  configCmd
    .command('get <key>')
    .description('Get a configuration value by key (e.g. defaultLanguage or directories.problemsDir)')
    .action(async (key: string, _opts: unknown, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);
      const config = await ctx.workspaceManager.getConfig();
      const value = getNestedValue(config as unknown as Record<string, unknown>, key);

      if (value === undefined) {
        throw new ConfigValidationError(`Configuration key "${key}" is not set or does not exist.`);
      }

      console.log(typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value));
    });

  configCmd
    .command('set <key> <value>')
    .description('Set a configuration value and validate against the workspace schema')
    .action(async (key: string, value: string, _opts: unknown, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);
      await ctx.workspaceManager.setConfigValue(key, value);
      console.log(chalk.green(`Updated ${key} = ${value}`));
    });
}
