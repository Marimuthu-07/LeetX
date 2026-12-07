import { confirm } from '@inquirer/prompts';

export function isInteractiveTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export async function confirmExplicitly(
  message: string,
  options: { readonly yes?: boolean | undefined } = {},
): Promise<boolean> {
  if (options.yes) {
    return true;
  }
  if (!isInteractiveTerminal()) {
    return false;
  }
  return confirm({ message, default: false });
}
