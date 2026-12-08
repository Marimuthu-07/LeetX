import chalk from 'chalk';
import type { Command } from 'commander';
import type { DoctorSeverity } from '../../core/workspace-manager.js';
import { createCliContext } from '../context.js';

function formatStatusBadge(status: DoctorSeverity): string {
  switch (status) {
    case 'ok':
      return chalk.green('[OK]  ');
    case 'warn':
      return chalk.yellow('[WARN]');
    case 'error':
      return chalk.red('[ERR] ');
  }
}

export function registerDoctorCommand(program: Command): void {
  program
    .command('doctor')
    .description('Verify Node.js, Git, workspace integrity, and language toolchains')
    .option('--no-record', 'Skip updating lastDoctorRunAt in .leetx/state.json')
    .option('--json', 'Output diagnostics as JSON')
    .action(async (options: { json?: boolean; record?: boolean }, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);
      const report = await ctx.workspaceManager.runDoctor({ recordState: options.record });

      if (options.json) {
        console.log(JSON.stringify(report, null, 2));
        if (report.hasErrors) {
          process.exitCode = 1;
        }
        return;
      }

      console.log(chalk.bold(`LeetX Doctor (${report.workspaceRoot})`));
      for (const check of report.checks) {
        if (check.category === 'toolchain') {
          continue;
        }
        const badge = formatStatusBadge(check.status);
        const details = check.details ? chalk.dim(` (${check.details})`) : '';
        console.log(`  ${badge} ${check.name.padEnd(20)} ${check.message}${details}`);
      }

      console.log(chalk.bold('  Languages (catalogued / toolchain / execution):'));
      for (const lang of report.languages) {
        const badge = formatStatusBadge(lang.toolchain.detected ? 'ok' : 'warn');
        const catalogText = lang.catalogued ? 'catalogued' : 'not catalogued';
        const toolText = lang.toolchain.detected
          ? `toolchain detected (${lang.toolchain.tools
              .filter((t) => t.ok && t.version)
              .map((t) => t.version)
              .join(', ') || 'ok'})`
          : `toolchain not detected (missing: ${lang.toolchain.missing.join(', ')})`;
        const execText = lang.executionVerified
          ? lang.toolchain.detected
            ? chalk.green('execution verified')
            : chalk.yellow('runner implemented (toolchain missing)')
          : chalk.dim('local execution: not implemented yet');
        const noteText = lang.toolchain.notes ? chalk.dim(` [${lang.toolchain.notes}]`) : '';
        console.log(
          `  ${badge} ${lang.descriptor.displayName.padEnd(16)} ${catalogText} | ${toolText} | ${execText}${noteText}`,
        );
      }

      if (report.hasErrors) {
        process.exitCode = 1;
      }
    });
}
