import chalk from 'chalk';
import type { Command } from 'commander';
import { launchEditor, resolveConfiguredEditor } from '../../utils/editor.js';
import { createCliContext } from '../context.js';
import { isInteractiveTerminal } from '../prompts/confirm.js';

export interface EditCommandOptions {
  approach?: string;
  lang?: string;
  create?: boolean;
  printPath?: boolean;
}

export function registerEditCommand(program: Command): void {
  program
    .command('edit [id]')
    .description('Open (or resolve) an isolated approach/language solution file for editing')
    .option('-a, --approach <name>', 'Approach name (defaults to active approach)')
    .option('-l, --lang <language>', 'Language ID (defaults to active/default language)')
    .option('--create', 'Initialize the language file if missing inside an existing approach')
    .option('--print-path', 'Print the resolved solution file path without launching an editor')
    .action(async (id: string | undefined, options: EditCommandOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);

      const resolved = await ctx.approachManager.resolveSolutionFile({
        problemIdentifier: id,
        approachName: options.approach,
        language: options.lang,
        createLanguageIfMissing: Boolean(options.create),
      });

      if (options.printPath) {
        console.log(resolved.filePath);
        return;
      }

      await ctx.approachManager.activateContext(
        resolved.problem.id,
        resolved.approach.name,
        resolved.language.id,
      );

      console.log(
        chalk.green(
          `Resolved #${resolved.problem.id} [${resolved.approach.name} / ${resolved.language.id}]${resolved.created ? ' (created)' : ''}`,
        ),
      );
      console.log(`  File: ${resolved.filePath}`);
      if (resolved.starterNote) {
        console.log(chalk.yellow(`  Note: ${resolved.starterNote}`));
      }

      const config = await ctx.workspaceManager.getConfig();
      const editorCmd = resolveConfiguredEditor(config);
      if (!editorCmd) {
        console.log(
          chalk.dim(
            '  No editor configured. Set one with "leetx config set editor <cmd>" or $EDITOR.',
          ),
        );
        return;
      }

      if (!isInteractiveTerminal()) {
        console.log(chalk.dim(`  Non-interactive terminal; skipping editor launch (${editorCmd}).`));
        return;
      }

      const exitCode = await launchEditor(editorCmd, resolved.filePath);
      if (exitCode !== 0) {
        process.exitCode = exitCode;
      }
    });
}
