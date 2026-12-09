import { closeSync, openSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import tty from 'node:tty';
import { confirm, select } from '@inquirer/prompts';
import chalk from 'chalk';
import type { Command } from 'commander';
import type { ComparisonMode } from '../../config/schema.js';
import { ConfigValidationError } from '../../core/errors.js';
import { inspectJavaStarterStub } from '../../providers/paste-parser.js';
import { createCliContext } from '../context.js';
import { isInteractiveTerminal } from '../prompts/confirm.js';

export interface SetupCommandOptions {
  fromFile?: string;
  title?: string;
  difficulty?: string;
  tags?: string;
  mutates?: string;
  mode?: string;
  replaceExamples?: boolean;
  yes?: boolean;
}

interface PromptIoContext {
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
}

async function readAllFromStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });
    process.stdin.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    process.stdin.on('error', (err) => {
      reject(err);
    });
    process.stdin.resume();
  });
}

async function withPromptIo<T>(
  usedStdin: boolean,
  fn: (context: PromptIoContext | undefined) => Promise<T>,
): Promise<T> {
  if (!usedStdin || !isInteractiveTerminal()) {
    return fn(undefined);
  }

  // After reading stdin to EOF (Ctrl+D), reopen /dev/tty so interactive prompts can read user choices.
  let fd: number | undefined;
  let ttyStream: tty.ReadStream | undefined;
  try {
    fd = openSync('/dev/tty', 'r');
    ttyStream = new tty.ReadStream(fd);
    return await fn({ input: ttyStream, output: process.stdout });
  } catch {
    return fn(undefined);
  } finally {
    if (ttyStream) {
      ttyStream.destroy();
    } else if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error on cleanup.
      }
    }
  }
}

async function askConfirmation(
  message: string,
  options: { readonly yes?: boolean | undefined; readonly promptContext?: PromptIoContext | undefined },
): Promise<boolean> {
  if (options.yes) {
    return true;
  }
  if (!isInteractiveTerminal()) {
    return false;
  }
  if (options.promptContext === undefined && process.stdin.readableEnded) {
    return false;
  }
  return confirm({ message, default: false }, options.promptContext);
}

export function registerSetupCommand(program: Command): void {
  program
    .command('setup <id>')
    .description('Set up problem metadata, Java signature, and example tests from pasted problem details')
    .option('-f, --from-file <path>', 'Read pasted problem details from a file instead of stdin')
    .option('-t, --title <title>', 'Override or supply problem title')
    .option('-d, --difficulty <level>', 'Override or supply difficulty (easy, medium, or hard)')
    .option('--tags <tags>', 'Comma-separated topic tags')
    .option('--mutates <paramName>', 'Parameter modified in-place when return type is void')
    .option(
      '-m, --mode <mode>',
      'Comparison mode for example tests (exact, unordered_array, float_tolerance, custom_json)',
    )
    .option('--replace-examples', 'Replace existing example test cases (requires confirmation)')
    .option('-y, --yes', 'Confirm setup and permitted updates non-interactively')
    .action(async (rawId: string, options: SetupCommandOptions, cmd: Command) => {
      const id = Number(rawId);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ConfigValidationError(
          `Invalid problem ID "${rawId}". Provide a positive integer.`,
        );
      }

      const globalOpts = cmd.optsWithGlobals<{ workspace?: string }>();
      const ctx = createCliContext(globalOpts.workspace);
      await ctx.storage.readConfig();

      let rawText: string;
      let usedStdin = false;

      if (options.fromFile !== undefined) {
        try {
          rawText = await readFile(options.fromFile, 'utf8');
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new ConfigValidationError(
            `Failed to read --from-file "${options.fromFile}": ${detail}`,
            error,
          );
        }
      } else {
        usedStdin = true;
        if (process.stdin.isTTY) {
          const eofKey = process.platform === 'win32' ? 'Ctrl+Z then Enter' : 'Ctrl+D';
          console.log(
            chalk.cyan(
              `Paste problem details (title, difficulty, Java stub, and examples), then press ${eofKey}:`,
            ),
          );
        }
        rawText = await readAllFromStdin();
      }

      const tagsOverride = options.tags
        ? options.tags
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean)
        : undefined;

      const outcome = await withPromptIo(usedStdin, async (promptContext) => {
        let mutates = options.mutates;
        if (
          !mutates &&
          isInteractiveTerminal() &&
          (promptContext !== undefined || !process.stdin.readableEnded)
        ) {
          try {
            const stub = inspectJavaStarterStub(rawText);
            if (stub.returnType === 'void' && stub.mutableParamCandidates.length > 1) {
              mutates = await select<string>(
                {
                  message: `Method "${stub.methodName}" returns void. Which parameter is modified in-place?`,
                  choices: stub.mutableParamCandidates.map((name) => ({ name, value: name })),
                },
                promptContext,
              );
            }
          } catch {
            // Let previewSetup surface any stub parsing error with full context.
          }
        }

        const plan = await ctx.setupManager.previewSetup({
          problemId: id,
          rawText,
          titleOverride: options.title,
          difficultyOverride: options.difficulty,
          tagsOverride,
          mutates,
          mode: options.mode,
        });

        let chosenMode: ComparisonMode = plan.parsed.comparisonMode;
        if (plan.parsed.suggestsUnorderedArray && options.mode === undefined) {
          if (
            isInteractiveTerminal() &&
            (promptContext !== undefined || !process.stdin.readableEnded)
          ) {
            const useUnordered = await confirm(
              {
                message:
                  'Problem mentions "any order". Use unordered_array comparison mode for example tests?',
                default: true,
              },
              promptContext,
            );
            chosenMode = useUnordered ? 'unordered_array' : 'exact';
          } else {
            console.log(
              chalk.yellow(
                'Note: Problem text mentions "any order"; keeping mode "exact" (pass --mode unordered_array to use unordered_array).',
              ),
            );
          }
        }

        const { parsed, existingProblem } = plan;
        const paramSig = parsed.signature.params.map((p) => `${p.name}: ${p.type}`).join(', ');
        const mutatesNote = parsed.signature.mutates
          ? ` (mutates: ${parsed.signature.mutates})`
          : '';

        console.log(chalk.bold(`Parsed setup for #${parsed.problemId} ${parsed.title} (${parsed.difficulty}):`));
        console.log(
          `  Signature: ${parsed.signature.className ?? 'Solution'}.${parsed.signature.methodName}(${paramSig}) -> ${parsed.signature.returnType}${mutatesNote}`,
        );
        if (parsed.tags.length > 0) {
          console.log(`  Tags:      ${parsed.tags.join(', ')}`);
        }
        if (parsed.constraints.length > 0) {
          console.log(`  Constraints: ${parsed.constraints.length} item(s)`);
        }

        if (existingProblem && existingProblem.existingExampleCount > 0 && !options.replaceExamples) {
          console.log(
            chalk.yellow(
              `  Examples:  keeping ${existingProblem.existingExampleCount} existing example(s) (pass --replace-examples to replace)`,
            ),
          );
        } else {
          console.log(`  Examples (${parsed.examples.length}, mode=${chosenMode}):`);
          for (const ex of parsed.examples) {
            console.log(
              `    - #${ex.index}: args=${JSON.stringify(ex.args)} -> expected=${JSON.stringify(ex.expected)}`,
            );
          }
        }

        if (existingProblem) {
          console.log(
            chalk.yellow(
              `  Existing problem directory found: ${existingProblem.problemDir} (approaches, notes, README, submissions, and custom tests will not be modified).`,
            ),
          );
        }

        const confirmMain = await askConfirmation(
          existingProblem
            ? `Update existing problem #${parsed.problemId} metadata/signature?`
            : `Create problem #${parsed.problemId} with this metadata, signature, and ${parsed.examples.length} example(s)?`,
          { yes: options.yes, promptContext },
        );
        if (!confirmMain) {
          return { cancelled: true as const };
        }

        let confirmReplaceExamples = false;
        if (
          existingProblem &&
          options.replaceExamples &&
          existingProblem.existingExampleCount > 0
        ) {
          confirmReplaceExamples = await askConfirmation(
            `Replace ${existingProblem.existingExampleCount} existing example test case(s) with ${parsed.examples.length} parsed example(s)?`,
            { yes: options.yes, promptContext },
          );
          if (!confirmReplaceExamples) {
            return { cancelled: true as const };
          }
        }

        const result = await ctx.setupManager.applySetup(plan, {
          comparisonMode: chosenMode,
          confirmExistingProblem: Boolean(existingProblem),
          confirmSignatureOverwrite: Boolean(existingProblem?.metadata.signature !== undefined),
          replaceExamples: Boolean(options.replaceExamples),
          confirmReplaceExamples,
        });

        return { cancelled: false as const, result };
      });

      if (outcome.cancelled) {
        console.log(chalk.yellow('Setup cancelled. No files were written.'));
        process.exitCode = 1;
        return;
      }

      const { result } = outcome;
      console.log(
        chalk.green(
          `${result.created ? 'Created' : 'Updated'} problem #${result.metadata.id}: ${result.metadata.title}`,
        ),
      );
      console.log(`  Directory: ${result.problemDir}`);
      if (result.examplesAction === 'kept') {
        console.log(`  Examples:  kept ${result.keptExistingExamplesCount} existing example(s)`);
      } else if (result.examplesAction === 'replaced') {
        console.log(
          `  Examples:  replaced with ${result.addedExamplesCount} example(s) (${result.comparisonMode})`,
        );
      } else {
        console.log(
          `  Examples:  added ${result.addedExamplesCount} example(s) (${result.comparisonMode})`,
        );
      }
    });
}
