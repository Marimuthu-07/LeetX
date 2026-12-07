import chalk from 'chalk';
import type { Command } from 'commander';
import { launchEditor, resolveConfiguredEditor } from '../../utils/editor.js';
import { createCliContext } from '../context.js';
import { isInteractiveTerminal } from '../prompts/confirm.js';

export interface NoteCommandOptions {
  append?: string;
  show?: boolean;
  edit?: boolean;
}

export function registerNoteCommand(program: Command): void {
  program
    .command('note [id]')
    .description('View, append to, or edit problem revision notes (notes.md)')
    .option('-a, --append <text>', 'Append a timestamped note entry without overwriting existing notes')
    .option('-s, --show', 'Print notes.md path and content')
    .option('-e, --edit', 'Open notes.md in the configured editor')
    .action(async (id: string | undefined, options: NoteCommandOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);

      if (options.append !== undefined) {
        const result = await ctx.problemManager.appendNote(id, options.append);
        console.log(
          chalk.green(`Appended note to #${result.problem.id} ${result.problem.title}`),
        );
        console.log(`  File: ${result.notesPath}`);
        return;
      }

      const config = await ctx.workspaceManager.getConfig();
      const editorCmd = resolveConfiguredEditor(config);
      const shouldOpenEditor =
        Boolean(options.edit) || (!options.show && Boolean(editorCmd) && isInteractiveTerminal());

      if (shouldOpenEditor) {
        if (!editorCmd) {
          const { notesPath } = await ctx.problemManager.getNotesPath(id);
          console.log(
            chalk.yellow(
              `No editor configured (set via "leetx config set editor <cmd>" or $EDITOR). Notes file: ${notesPath}`,
            ),
          );
          return;
        }
        const { problem, notesPath } = await ctx.problemManager.getNotesPath(id);
        console.log(chalk.cyan(`Opening notes for #${problem.id} ${problem.title}: ${notesPath}`));
        const exitCode = await launchEditor(editorCmd, notesPath);
        if (exitCode !== 0) {
          process.exitCode = exitCode;
        }
        return;
      }

      const { problem, notesPath, content } = await ctx.problemManager.readNotes(id);
      console.log(chalk.bold(`Notes for #${problem.id} ${problem.title}`));
      console.log(chalk.dim(`File: ${notesPath}`));
      console.log('');
      console.log(content.trimEnd());
    });
}
