import type { EntryOptions } from '@napi-rs/keyring';
import { InvalidIdentifierError, KeychainUnavailableError } from '../core/errors.js';
import type { CredentialStore } from './credential-store.interface.js';

export const DEFAULT_KEYRING_SERVICE = 'leetx';
export const DEFAULT_LEETCODE_ACCOUNT = 'leetcode:default';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export interface KeyringEntry {
  getSecret(): Promise<readonly number[] | Uint8Array | null>;
  setSecret(secret: Uint8Array): Promise<void>;
  deleteCredential(): Promise<boolean>;
}

export type KeyringEntryFactory = (
  service: string,
  account: string,
  options: EntryOptions,
) => KeyringEntry | Promise<KeyringEntry>;

export interface OsCredentialStoreOptions {
  readonly service?: string | undefined;
  readonly availabilityProbeAccount?: string | undefined;
  readonly createEntry?: KeyringEntryFactory | undefined;
}

const DEFAULT_ENTRY_FACTORY: KeyringEntryFactory = async (service, account, options) => {
  const { AsyncEntry } = await import('@napi-rs/keyring');
  return new AsyncEntry(service, account, options);
};

/**
 * OS-backed credential store using `@napi-rs/keyring` (`AsyncEntry`) secret-byte APIs.
 *
 * Lazily imports `@napi-rs/keyring` only when credential operations are invoked and
 * explicitly pins Linux to D-Bus Secret Service (`{ linux: { store: 'secret-service' } }`)
 * so unavailable/locked keyrings or missing native bindings fail safely rather than
 * falling back to ephemeral kernel `keyutils` or plaintext files.
 */
export class OsCredentialStore implements CredentialStore {
  readonly service: string;
  private readonly availabilityProbeAccount: string;
  private readonly createEntry: KeyringEntryFactory;

  constructor(options: OsCredentialStoreOptions = {}) {
    const service = (options.service ?? DEFAULT_KEYRING_SERVICE).trim();
    if (service.length === 0) {
      throw new InvalidIdentifierError(
        'service',
        options.service ?? '',
        'Keyring service name cannot be empty.',
      );
    }

    const probeAccount = (
      options.availabilityProbeAccount ?? DEFAULT_LEETCODE_ACCOUNT
    ).trim();
    if (probeAccount.length === 0) {
      throw new InvalidIdentifierError(
        'account',
        options.availabilityProbeAccount ?? '',
        'Keyring probe account cannot be empty.',
      );
    }

    this.service = service;
    this.availabilityProbeAccount = probeAccount;
    this.createEntry = options.createEntry ?? DEFAULT_ENTRY_FACTORY;
  }

  private async openEntry(account: string): Promise<KeyringEntry> {
    const trimmedAccount = account.trim();
    if (trimmedAccount.length === 0) {
      throw new InvalidIdentifierError('account', account, 'Account identifier cannot be empty.');
    }

    try {
      return await this.createEntry(this.service, trimmedAccount, {
        linux: { store: 'secret-service' },
      });
    } catch {
      throw new KeychainUnavailableError('initialize');
    }
  }

  async isAvailable(): Promise<boolean> {
    try {
      const entry = await this.openEntry(this.availabilityProbeAccount);
      await entry.getSecret();
      return true;
    } catch {
      return false;
    }
  }

  async get(account: string): Promise<string | null> {
    const entry = await this.openEntry(account);
    try {
      const bytes = await entry.getSecret();
      if (bytes === null) {
        return null;
      }
      const view = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
      return textDecoder.decode(view);
    } catch {
      throw new KeychainUnavailableError('read');
    }
  }

  async set(account: string, secret: string): Promise<void> {
    const entry = await this.openEntry(account);
    try {
      await entry.setSecret(textEncoder.encode(secret));
    } catch {
      throw new KeychainUnavailableError('write');
    }
  }

  async delete(account: string): Promise<boolean> {
    const entry = await this.openEntry(account);
    try {
      return await entry.deleteCredential();
    } catch {
      throw new KeychainUnavailableError('delete');
    }
  }
}
