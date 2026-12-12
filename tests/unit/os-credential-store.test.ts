import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { EntryOptions } from '@napi-rs/keyring';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockedKeyringState = vi.hoisted(() => {
  const calls: Array<{
    readonly service: string;
    readonly account: string;
    readonly options: EntryOptions | undefined | null;
  }> = [];
  const store = new Map<string, number[]>();
  const recordedPayloads: Uint8Array[] = [];
  let constructorError: Error | null = null;
  let getError: Error | null = null;
  let setError: Error | null = null;
  let deleteError: Error | null = null;

  class MockAsyncEntry {
    private readonly key: string;

    constructor(service: string, account: string, options?: EntryOptions | null) {
      calls.push({ service, account, options });
      if (constructorError) {
        throw constructorError;
      }
      this.key = `${service}::${account}`;
    }

    async getSecret(): Promise<number[] | null> {
      if (getError) {
        throw getError;
      }
      const stored = store.get(this.key);
      return stored ? [...stored] : null;
    }

    async setSecret(secret: Uint8Array): Promise<void> {
      if (setError) {
        throw setError;
      }
      recordedPayloads.push(secret);
      store.set(this.key, Array.from(secret));
    }

    async deleteCredential(): Promise<boolean> {
      if (deleteError) {
        throw deleteError;
      }
      return store.delete(this.key);
    }
  }

  return {
    calls,
    store,
    recordedPayloads,
    moduleExports: { AsyncEntry: MockAsyncEntry },
    setConstructorError(err: Error | null) {
      constructorError = err;
    },
    setOperationErrors(errs: {
      get?: Error | null;
      set?: Error | null;
      del?: Error | null;
    }) {
      if ('get' in errs) getError = errs.get ?? null;
      if ('set' in errs) setError = errs.set ?? null;
      if ('del' in errs) deleteError = errs.del ?? null;
    },
    getConstructorError: () => constructorError,
    getGetError: () => getError,
    getSetError: () => setError,
    getDeleteError: () => deleteError,
    reset() {
      calls.length = 0;
      store.clear();
      recordedPayloads.length = 0;
      constructorError = null;
      getError = null;
      setError = null;
      deleteError = null;
    },
  };
});

vi.mock('@napi-rs/keyring', () => mockedKeyringState.moduleExports);

import {
  DEFAULT_KEYRING_SERVICE,
  DEFAULT_LEETCODE_ACCOUNT,
  OsCredentialStore,
} from '../../src/auth/os-credential-store.js';
import {
  InvalidIdentifierError,
  KeychainUnavailableError,
  LeetxError,
} from '../../src/core/errors.js';
import { OsCredentialStore as ExportedOsCredentialStore } from '../../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'leetx-keyring-test-'));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  mockedKeyringState.reset();
});

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('OsCredentialStore', () => {
  it('exports OsCredentialStore from package entry point with stable defaults', () => {
    expect(ExportedOsCredentialStore).toBe(OsCredentialStore);
    expect(DEFAULT_KEYRING_SERVICE).toBe('leetx');
    expect(DEFAULT_LEETCODE_ACCOUNT).toBe('leetcode:default');
  });

  it('does not load @napi-rs/keyring on construction until a credential operation runs', async () => {
    const store = new OsCredentialStore();
    expect(mockedKeyringState.calls).toEqual([]);

    await expect(store.isAvailable()).resolves.toBe(true);
    expect(mockedKeyringState.calls).toEqual([
      {
        service: 'leetx',
        account: 'leetcode:default',
        options: { linux: { store: 'secret-service' } },
      },
    ]);
  });

  it('explicitly selects Linux Secret Service on every entry operation', async () => {
    const store = new OsCredentialStore();

    await store.set(DEFAULT_LEETCODE_ACCOUNT, 'secret-payload');
    await store.get(DEFAULT_LEETCODE_ACCOUNT);
    await store.delete(DEFAULT_LEETCODE_ACCOUNT);

    expect(mockedKeyringState.calls).toHaveLength(3);
    for (const call of mockedKeyringState.calls) {
      expect(call.service).toBe('leetx');
      expect(call.account).toBe('leetcode:default');
      expect(call.options).toEqual({ linux: { store: 'secret-service' } });
    }
  });

  it('writes, reads, and deletes credentials using secret-byte APIs', async () => {
    const store = new OsCredentialStore();
    const payload = JSON.stringify({ leetcodeSession: 'sess-123', csrfToken: 'csrf-456' });

    await store.set(DEFAULT_LEETCODE_ACCOUNT, payload);
    expect(mockedKeyringState.recordedPayloads[0]).toBeInstanceOf(Uint8Array);
    await expect(store.get(DEFAULT_LEETCODE_ACCOUNT)).resolves.toBe(payload);

    await expect(store.delete(DEFAULT_LEETCODE_ACCOUNT)).resolves.toBe(true);
    await expect(store.get(DEFAULT_LEETCODE_ACCOUNT)).resolves.toBeNull();
  });

  it('round-trips UTF-8 bytes including Tamil text, accented characters, and emoji', async () => {
    const store = new OsCredentialStore();
    const utf8Secret = 'வணக்கம்-leetx|café-résumé-naïve|🔐🚀✨';

    await store.set(DEFAULT_LEETCODE_ACCOUNT, utf8Secret);

    const writtenBytes = mockedKeyringState.recordedPayloads[0];
    expect(writtenBytes).toBeInstanceOf(Uint8Array);
    expect(writtenBytes).toEqual(new TextEncoder().encode(utf8Secret));

    await expect(store.get(DEFAULT_LEETCODE_ACCOUNT)).resolves.toBe(utf8Secret);
  });

  it('returns null on missing read and false on missing delete without throwing', async () => {
    const store = new OsCredentialStore();

    await expect(store.get(DEFAULT_LEETCODE_ACCOUNT)).resolves.toBeNull();
    await expect(store.delete(DEFAULT_LEETCODE_ACCOUNT)).resolves.toBe(false);
  });

  it('distinguishes a missing entry from an unavailable keyring', async () => {
    const store = new OsCredentialStore();
    await expect(store.get(DEFAULT_LEETCODE_ACCOUNT)).resolves.toBeNull();

    mockedKeyringState.setOperationErrors({
      get: new Error('Platform failure: keyring is locked'),
    });
    await expect(store.get(DEFAULT_LEETCODE_ACCOUNT)).rejects.toBeInstanceOf(
      KeychainUnavailableError,
    );
  });

  it('handles AsyncEntry constructor failures safely across availability and operations', async () => {
    mockedKeyringState.setConstructorError(
      new Error('Platform failure: DBus error: Secret Service unavailable'),
    );
    const store = new OsCredentialStore();

    await expect(store.isAvailable()).resolves.toBe(false);

    for (const op of [
      () => store.get(DEFAULT_LEETCODE_ACCOUNT),
      () => store.set(DEFAULT_LEETCODE_ACCOUNT, 'secret'),
      () => store.delete(DEFAULT_LEETCODE_ACCOUNT),
    ]) {
      let caught: unknown;
      try {
        await op();
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(KeychainUnavailableError);
      expect(caught).toBeInstanceOf(LeetxError);
      expect((caught as KeychainUnavailableError).code).toBe('KEYCHAIN_UNAVAILABLE');
      expect((caught as KeychainUnavailableError).exitCode).toBe(1);
    }
  });

  it('maps keyring read, write, and delete operation failures to KeychainUnavailableError', async () => {
    const store = new OsCredentialStore();

    mockedKeyringState.setOperationErrors({ get: new Error('NoStorageAccess') });
    await expect(store.isAvailable()).resolves.toBe(false);
    await expect(store.get(DEFAULT_LEETCODE_ACCOUNT)).rejects.toMatchObject({
      code: 'KEYCHAIN_UNAVAILABLE',
    });

    mockedKeyringState.setOperationErrors({
      get: null,
      set: new Error('Access denied by Secret Service'),
    });
    await expect(store.set(DEFAULT_LEETCODE_ACCOUNT, 'token')).rejects.toMatchObject({
      code: 'KEYCHAIN_UNAVAILABLE',
    });

    mockedKeyringState.setOperationErrors({
      set: null,
      del: new Error('Keyring locked during deletion'),
    });
    await expect(store.delete(DEFAULT_LEETCODE_ACCOUNT)).rejects.toMatchObject({
      code: 'KEYCHAIN_UNAVAILABLE',
    });
  });

  it('converts dynamic import failures into sanitized KeychainUnavailableError without breaking local CLI', async () => {
    vi.resetModules();
    vi.doMock('@napi-rs/keyring', () => {
      throw new Error('Cannot find native binding /secret/path/keyring.node');
    });

    try {
      const [{ OsCredentialStore: LazyStore }, errorsMod, indexMod, cliMod] = await Promise.all([
        import('../../src/auth/os-credential-store.js'),
        import('../../src/core/errors.js'),
        import('../../src/index.js'),
        import('../../src/cli/index.js'),
      ]);

      expect(indexMod.OsCredentialStore).toBe(LazyStore);
      const program = cliMod.createProgram();
      expect(program.name()).toBe('leetx');

      const store = new LazyStore();
      await expect(store.isAvailable()).resolves.toBe(false);

      const sentinel = 'SENTINEL_RAW_TOKEN_VALUE';
      let caught: unknown;
      try {
        await store.set('leetcode:default', sentinel);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(errorsMod.KeychainUnavailableError);
      const err = caught as KeychainUnavailableError;
      expect(err.code).toBe('KEYCHAIN_UNAVAILABLE');
      expect(err.message).not.toContain('Cannot find native binding');
      expect(err.message).not.toContain('/secret/path');
      expect(err.message).not.toContain(sentinel);
      expect(err.cause).toBeUndefined();
    } finally {
      vi.doMock('@napi-rs/keyring', () => mockedKeyringState.moduleExports);
      vi.resetModules();
    }
  });

  it('never creates plaintext credential fallback files on success or failure', async () => {
    const dir = await makeTempDir();
    const originalCwd = process.cwd();
    process.chdir(dir);

    try {
      const store = new OsCredentialStore();
      await store.set(DEFAULT_LEETCODE_ACCOUNT, 'top-secret-session');
      await expect(readdir(dir)).resolves.toEqual([]);

      mockedKeyringState.setConstructorError(new Error('DBus unavailable'));
      await expect(store.set(DEFAULT_LEETCODE_ACCOUNT, 'top-secret-session')).rejects.toBeInstanceOf(
        KeychainUnavailableError,
      );
      await expect(readdir(dir)).resolves.toEqual([]);
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('never exposes sentinel secret values or raw native error text in thrown errors', async () => {
    const sentinelSecret = 'LEETCODE_SESSION_SENTINEL_SECRET_987654321';
    const sentinelCsrf = 'CSRF_SENTINEL_TOKEN_123456789';
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const store = new OsCredentialStore();

      mockedKeyringState.setOperationErrors({
        set: new Error(`native write failed for ${sentinelSecret} and ${sentinelCsrf}`),
        get: new Error(`native read failed near ${sentinelSecret}`),
        del: new Error(`native delete failed near ${sentinelCsrf}`),
      });

      for (const action of [
        () => store.set(DEFAULT_LEETCODE_ACCOUNT, `${sentinelSecret}:${sentinelCsrf}`),
        () => store.get(DEFAULT_LEETCODE_ACCOUNT),
        () => store.delete(DEFAULT_LEETCODE_ACCOUNT),
      ]) {
        let caught: unknown;
        try {
          await action();
        } catch (error) {
          caught = error;
        }

        const err = caught as KeychainUnavailableError;
        expect(err).toBeInstanceOf(KeychainUnavailableError);
        expect(err.message).not.toContain(sentinelSecret);
        expect(err.message).not.toContain(sentinelCsrf);
        expect(err.stack ?? '').not.toContain(sentinelSecret);
        expect(err.stack ?? '').not.toContain(sentinelCsrf);
        expect(err.cause).toBeUndefined();
      }

      mockedKeyringState.reset();
      mockedKeyringState.setConstructorError(
        new Error(`ctor failure leaking ${sentinelSecret}`),
      );
      let ctorCaught: unknown;
      try {
        await store.set(DEFAULT_LEETCODE_ACCOUNT, sentinelSecret);
      } catch (error) {
        ctorCaught = error;
      }
      const ctorErr = ctorCaught as KeychainUnavailableError;
      expect(ctorErr.message).not.toContain(sentinelSecret);
      expect(ctorErr.cause).toBeUndefined();

      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('rejects empty service or account identifiers', async () => {
    expect(() => new OsCredentialStore({ service: '   ' })).toThrow(InvalidIdentifierError);
    expect(() => new OsCredentialStore({ availabilityProbeAccount: '' })).toThrow(
      InvalidIdentifierError,
    );

    const store = new OsCredentialStore();
    await expect(store.get('   ')).rejects.toBeInstanceOf(InvalidIdentifierError);
    await expect(store.set('', 'secret')).rejects.toBeInstanceOf(InvalidIdentifierError);
    await expect(store.delete('   ')).rejects.toBeInstanceOf(InvalidIdentifierError);
  });
});
