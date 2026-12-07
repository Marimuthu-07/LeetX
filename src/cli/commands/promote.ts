import chalk from 'chalk';
import type { Command } from 'commander';
import { pathExists } from '../../storage/atomic-fs.js';
import { resolveProblemSubdirs, resolveSubmissionLanguageDir } from '../../utils/paths.js';
import { createCliContext } from '../context.js';
import { confirmExplicitly } from '../prompts/confirm.js';
import path from 'node:path';

export interface PromoteCommandOptions {
  approach?: string;
  lang?: string;
  force?: boolean;
  yes?: boolean;
}

export function registerPromoteCommand(program: Command): void {
  program
    .command('promote <id>')
    .description(
      'Promote an approach solution into submissions/<lang>/ without modifying experimental code',
    )
    .option('-a, --approach <name>', 'Approach name (defaults to active approach)')
    .option('-l, --lang <language>', 'Language ID (defaults to active/default language)')
    .option('-f, --force', 'Overwrite existing submission file after explicit confirmation')
    .option('-y, --yes', 'Confirm overwrite non-interactively when --force is passed')
    .action(async (id: string, options: PromoteCommandOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);

      let allowOverwrite = false;
      if (options.force) {
        const config = await ctx.workspaceManager.getConfig();
        const preview = await ctx.approachManager.resolveSolutionFile({
          problemIdentifier: id,
          approachName: options.approach,
          language: options.lang,
          createLanguageIfMissing: false,
        });
        const subdirs = resolveProblemSubdirs(preview.problemDir, config.directories);
        const targetFile = path.join(
          resolveSubmissionLanguageDir(subdirs.submissionsDir, preview.language.id),
          preview.approach.languages[preview.language.id]?.entryFile ??
            preview.language.defaultEntryFile,
        );

        if (await pathExists(targetFile)) {
          const confirmed = await confirmExplicitly(
            `Overwrite existing submission file "${targetFile}"?`,
            { yes: options.yes },
          );
          if (!confirmed) {
            console.log(chalk.yellow('Promotion cancelled. Existing submission file untouched.'));
            process.exitCode = 1;
            return;
          }
          allowOverwrite = true;
        }
      }

      const result = await ctx.submissionManager.promoteApproach({
        problemIdentifier: id,
        approachName: options.approach,
        language: options.lang,
        overwrite: allowOverwrite,
      });

      console.log(
        chalk.green(
          `Promoted #${result.problemId} [${result.approachName} / ${result.languageId}] to submissions`,
        ),
      );
      console.log(`  Source:     ${result.sourceFilePath}`);
      console.log(`  Submission: ${result.submissionFilePath}`);
    });
}
