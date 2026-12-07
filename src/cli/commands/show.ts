import chalk from 'chalk';
import type { Command } from 'commander';
import { createCliContext } from '../context.js';

export function registerShowCommand(program: Command): void {
  program
    .command('show <id>')
    .description('Show detailed metadata, approaches, submissions, and test counts for a problem')
    .option('--json', 'Output raw JSON')
    .action(async (id: string, options: { json?: boolean }, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);
      const details = await ctx.problemManager.getProblemDetails(id);

      if (options.json) {
        console.log(JSON.stringify(details, null, 2));
        return;
      }

      const { metadata } = details;
      const activeBadge = details.isActive ? chalk.green(' [ACTIVE]') : '';
      console.log(chalk.bold(`#${metadata.frontendId}. ${metadata.title}${activeBadge}`));
      console.log(`  Difficulty: ${metadata.difficulty}`);
      console.log(`  Status:     ${metadata.status}`);
      console.log(`  Slug:       ${metadata.slug}`);
      if (metadata.tags.length > 0) {
        console.log(`  Tags:       ${metadata.tags.join(', ')}`);
      }
      console.log(`  Directory:  ${details.problemDir}`);
      console.log(`  README:     ${details.readmePath}`);
      console.log(`  Notes:      ${details.notesPath}`);
      console.log(
        `  Tests:      ${details.exampleTestCount} example(s), ${details.customTestCount} custom`,
      );
      if (metadata.signature) {
        const params = metadata.signature.params.map((p) => `${p.name}:${p.type}`).join(', ');
        console.log(
          `  Signature:  ${metadata.signature.className ?? 'Solution'}.${metadata.signature.methodName}(${params}) -> ${metadata.signature.returnType}`,
        );
      }

      if (metadata.constraints.length > 0) {
        console.log('  Constraints:');
        for (const constraint of metadata.constraints) {
          console.log(`    - ${constraint}`);
        }
      }

      console.log(`  Approaches (${details.approaches.length}):`);
      if (details.approaches.length === 0) {
        console.log('    (none yet)');
      } else {
        for (const approach of details.approaches) {
          const marker = metadata.activeApproach === approach.name ? '*' : '-';
          const langs = Object.keys(approach.languages).join(', ') || 'none';
          const complexity = approach.complexity
            ? ` | ${approach.complexity.time} / ${approach.complexity.space}`
            : '';
          console.log(`    ${marker} ${approach.name} (${approach.displayName}) [${langs}]${complexity}`);
        }
      }

      console.log(`  Promoted Submissions (${details.submissions.length}):`);
      if (details.submissions.length === 0) {
        console.log('    (none yet)');
      } else {
        for (const sub of details.submissions) {
          const staleNote = sub.stale ? chalk.yellow(' [stale]') : '';
          console.log(
            `    - ${sub.languageId}: ${sub.entryFile} (from approach "${sub.approachName}")${staleNote}`,
          );
        }
      }
    });
}
