import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  readUpdaterIdentity,
  restoreInstallWithRetry,
  waitUntilServing,
} from '../src/autoupdate/autoupdate';

describe('update rollback', () => {
  const cwd = process.cwd();
  let root: string;
  let install: string;
  let backup: string;

  const build = (dir: string, label: string) => {
    fs.mkdirSync(path.join(dir, 'builds'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'builds', 'printerServer.exe'), label);
  };
  const installed = () =>
    fs.readFileSync(path.join(install, 'builds', 'printerServer.exe'), 'utf-8');

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'update-rollback-'));
    install = path.join(root, 'install');
    backup = `${install}.old`;
    build(install, 'new');
  });

  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(root, { force: true, recursive: true });
  });

  it('puts the previous install back, freeing it first', async () => {
    build(backup, 'old');
    const free = vi.fn(async () => expect(installed()).toBe('new'));

    await expect(
      restoreInstallWithRetry({ moved: true, path: backup }, install, free, 1)
    ).resolves.toBe(true);
    expect(installed()).toBe('old');
    expect(free).toHaveBeenCalledTimes(1);
  });

  it('retries a restore that failed', async () => {
    let calls = 0;
    const free = async () => {
      calls += 1;

      if (calls === 2) build(backup, 'old');
    };

    await expect(
      restoreInstallWithRetry({ moved: true, path: backup }, install, free, 1)
    ).resolves.toBe(true);
    expect(calls).toBe(2);
    expect(installed()).toBe('old');
  });

  it('never deletes the install when the backup is gone', async () => {
    const free = vi.fn(async () => {});

    await expect(
      restoreInstallWithRetry({ moved: true, path: backup }, install, free, 1)
    ).resolves.toBe(false);
    expect(free).toHaveBeenCalledTimes(3);
    expect(installed()).toBe('new');
  });

  it('reads the venue and release the incident is about', () => {
    process.chdir(root);
    expect(readUpdaterIdentity()).toEqual({
      venueId: 'unknown',
      version: 'unknown',
    });

    fs.writeFileSync('settings.json', JSON.stringify({ venueId: 'v1' }));
    fs.writeFileSync('version', 'v2026.12.15-019224\n');
    expect(readUpdaterIdentity()).toEqual({
      venueId: 'v1',
      version: 'v2026.12.15-019224',
    });

    fs.writeFileSync(
      'settings.json',
      JSON.stringify({ modems: [{ venueId: 'legacy' }] })
    );
    expect(readUpdaterIdentity().venueId).toBe('legacy');
  });
});

describe('waitUntilServing', () => {
  let server: http.Server;
  let port: number;
  let hits: number;
  let status: (hit: number) => number;

  beforeEach(async () => {
    hits = 0;
    status = () => 200;
    server = http.createServer((_req, res) => {
      hits += 1;
      res.statusCode = status(hits);
      res.end('{}');
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    ({ port } = server.address() as AddressInfo);
  });

  afterEach(() => {
    server.closeAllConnections();
    server.close();
  });

  it('accepts a build that keeps answering', async () => {
    await expect(waitUntilServing(port, 1_000, 5)).resolves.toBe(true);
    expect(hits).toBe(2);
  });

  it('rejects a build that answers once and then dies', async () => {
    status = (hit) => (hit === 1 ? 200 : 500);
    await expect(waitUntilServing(port, 50, 5)).resolves.toBe(false);
  });

  it('rejects a build that never listens', async () => {
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
    await expect(waitUntilServing(port, 30, 5)).resolves.toBe(false);
  });
});
