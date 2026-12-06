// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from './errors.mjs';
import { log } from './logging.mjs';

const defaults = { localDesktop: 'auto', agentDownloads: false };
const failClosed = { localDesktop: 'off', agentDownloads: false };
const validators = {
  localDesktop: (value) => value === 'auto' || value === 'off',
  agentDownloads: (value) => typeof value === 'boolean',
  localDesktopNodeId: (value) =>
    typeof value === 'string' && value.length <= 300 && /^node\/[^/\s]*\/[^/\s]+$/.test(value),
};

function validate(value) {
  if (value == null || typeof value !== 'object' || Array.isArray(value))
    throw new HttpError(400, 'invalid_gateway_settings', 'Settings must be an object');
  const entries = Object.entries(value);
  if (
    !entries.length ||
    entries.some(([key, item]) => !Object.hasOwn(validators, key) || !validators[key](item))
  )
    throw new HttpError(400, 'invalid_gateway_settings', 'Unknown or invalid gateway setting');
  return Object.fromEntries(entries);
}

export class GatewaySettings {
  #value = { ...failClosed };
  #pending;

  constructor(file) {
    this.file = file;
    this.#pending = this.#load();
  }

  async #load() {
    try {
      this.#value = this.file
        ? { ...defaults, ...validate(JSON.parse(await fs.readFile(this.file, 'utf8'))) }
        : { ...defaults };
    } catch (error) {
      if (error.code === 'ENOENT') this.#value = { ...defaults };
      else log('gateway_settings_unreadable', { code: error.code || 'invalid_json' });
    }
  }

  get current() {
    return { ...this.#value };
  }

  async read() {
    await this.#pending;
    return this.current;
  }

  update(patch, { beforeWrite, afterWrite } = {}) {
    const changes = validate(patch);
    const operation = this.#pending.then(async () => {
      const next = { ...this.#value, ...changes };
      beforeWrite?.(next, this.current);
      if (this.file) {
        await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
        const temporary = this.file + '.' + randomUUID() + '.next';
        try {
          await fs.writeFile(temporary, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
          await fs.rename(temporary, this.file);
        } finally {
          await fs.rm(temporary, { force: true });
        }
      }
      this.#value = next;
      afterWrite?.(next);
      return this.current;
    });
    this.#pending = operation.catch(() => {});
    return operation;
  }
}
