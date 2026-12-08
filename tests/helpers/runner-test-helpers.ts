import { mkdtemp, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

export async function createToolchainGate(
  label: string,
  detect: () => Promise<{ readonly available: boolean; readonly skipReason?: string | undefined }>,
): Promise<{ readonly available: boolean; readonly itWithToolchain: typeof it | typeof it.skip }> {
  const res = await detect();
  if (!res.available) {
    console.info(
      `[leetx] Skipping ${label}: ${res.skipReason ?? 'required toolchain not available on PATH.'}`,
    );
  }
  return {
    available: res.available,
    itWithToolchain: res.available ? it : it.skip,
  };
}

export async function withIsolatedTmpDir(
  tempDirs: string[],
  prefix: string,
  fn: (helpers: { readonly assertNoLeetxRunDirs: () => Promise<void> }) => Promise<void>,
): Promise<void> {
  const isolatedTmp = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(isolatedTmp);
  const prevTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = isolatedTmp;

  const assertNoLeetxRunDirs = async () => {
    const entries = await readdir(os.tmpdir());
    expect(entries.filter((name) => name.startsWith('leetx-run-'))).toEqual([]);
  };

  try {
    await fn({ assertNoLeetxRunDirs });
  } finally {
    if (prevTmpdir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = prevTmpdir;
    }
  }
}
