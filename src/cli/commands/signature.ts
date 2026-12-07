import chalk from 'chalk';
import type { Command } from 'commander';
import {
  parseSignatureParams,
  validateMethodName,
  validateTypeExpression,
} from '../../core/signature-parser.js';
import { createCliContext } from '../context.js';
import { confirmExplicitly } from '../prompts/confirm.js';

export interface SignatureSetOptions {
  method: string;
  params: string;
  returns: string;
  kind?: 'function' | 'design';
  class?: string;
  yes?: boolean;
}

export function registerSignatureCommand(program: Command): void {
  const signatureCmd = program
    .command('signature')
    .description('Configure structured method signatures for problem test harnesses');

  signatureCmd
    .command('set [id]')
    .description('Set or update the method signature for a problem')
    .requiredOption('-m, --method <name>', 'Method name (e.g. twoSum)')
    .option('-p, --params <list>', 'Comma-separated parameters (e.g. "nums:int[],target:int")', '')
    .requiredOption('-r, --returns <type>', 'Return type (e.g. int[])')
    .option('-k, --kind <kind>', 'Signature kind (function or design)', 'function')
    .option('-c, --class <name>', 'Class name (defaults to Solution)', 'Solution')
    .option('-y, --yes', 'Confirm overwriting an existing signature non-interactively')
    .action(async (id: string | undefined, options: SignatureSetOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);

      // Validate input early before checking overwrite confirmation.
      validateMethodName(options.method);
      parseSignatureParams(options.params);
      validateTypeExpression(options.returns, 'return type');

      const existing = await ctx.problemManager.resolveProblemOrActive(id);
      let allowOverwrite = false;

      if (existing.metadata.signature !== undefined) {
        const confirmed = await confirmExplicitly(
          `Problem #${existing.metadata.id} already has signature "${existing.metadata.signature.methodName}". Overwrite it?`,
          { yes: options.yes },
        );
        if (!confirmed) {
          console.log(chalk.yellow('Signature update cancelled. Existing signature untouched.'));
          process.exitCode = 1;
          return;
        }
        allowOverwrite = true;
      }

      const result = await ctx.testCaseManager.setProblemSignature({
        problemIdentifier: existing.metadata.id,
        kind: options.kind,
        className: options.class,
        methodName: options.method,
        params: options.params,
        returnType: options.returns,
        overwrite: allowOverwrite,
      });

      const paramList = result.signature.params.map((p) => `${p.name}: ${p.type}`).join(', ');
      console.log(
        chalk.green(
          `${result.overwritten ? 'Updated' : 'Set'} signature for #${result.problem.id} ${result.problem.title}`,
        ),
      );
      console.log(
        `  ${result.signature.className ?? 'Solution'}.${result.signature.methodName}(${paramList}) -> ${result.signature.returnType}`,
      );
    });
}
