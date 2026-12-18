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

  describe('when the backup folder cannot be renamed', () => {
    const file = (dir: string, ...parts: string[]) =>
      fs.readFileSync(path.join(dir, ...parts), 'utf-8');

    beforeEach(() => {
      build(backup, 'old');
      fs.mkdirSync(path.join(backup, 'node_modules', 'serialport'), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(backup, 'node_modules', 'serialport', 'index.js'),
        'old-module'
      );
      fs.writeFileSync(path.join(backup, 'updater.exe'), 'old-updater');
      fs.mkdirSync(path.join(install, 'node_modules'));
      fs.writeFileSync(path.join(install, 'node_modules', 'new.js'), 'new');
    });

    // Like a folder an editor watches: the folder is stuck, its entries move.
    const lockedRoot = async (from: string, to: string) => {
      if (from === backup) {
        throw Object.assign(new Error('EPERM: operation not permitted'), {
          code: 'EPERM',
        });
      }
      await fs.promises.rename(from, to);
    };

    it('moves its contents instead', async () => {
      await expect(
        restoreInstallWithRetry(
          { moved: true, path: backup },
          install,
          async () => {},
          1,
          lockedRoot
        )
      ).resolves.toBe(true);
      expect(installed()).toBe('old');
      expect(file(install, 'node_modules', 'serialport', 'index.js')).toBe(
        'old-module'
      );
      expect(file(install, 'updater.exe')).toBe('old-updater');
      // Nothing of the failed build is left mixed in.
      expect(fs.existsSync(path.join(install, 'node_modules', 'new.js'))).toBe(
        false
      );
    });

    it('finishes a half-done move without deleting what already moved', async () => {
      let failed = false;
      // builds moves, then node_modules is stuck once.
      const flaky = async (from: string, to: string) => {
        if (!failed && from === path.join(backup, 'node_modules')) {
          failed = true;
          throw Object.assign(new Error('EBUSY: resource busy'), {
            code: 'EBUSY',
          });
        }
        await lockedRoot(from, to);
      };

      await expect(
        restoreInstallWithRetry(
          { moved: true, path: backup },
          install,
          async () => {},
          1,
          flaky
        )
      ).resolves.toBe(true);
      expect(failed).toBe(true);
      expect(installed()).toBe('old');
      expect(file(install, 'node_modules', 'serialport', 'index.js')).toBe(
        'old-module'
      );
      expect(file(install, 'updater.exe')).toBe('old-updater');
    });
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
    await expect(
      waitUntilServing(port, { settleMs: 5, timeoutMs: 1_000 })
    ).resolves.toBe('serving');
    expect(hits).toBe(2);
  });

  it('rejects a build that answers once and then dies', async () => {
    status = (hit) => (hit === 1 ? 200 : 500);
    await expect(
      waitUntilServing(port, { settleMs: 5, timeoutMs: 50 })
    ).resolves.toBe('timeout');
  });

  it('rejects a build that never listens', async () => {
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
    await expect(
      waitUntilServing(port, { settleMs: 5, timeoutMs: 30 })
    ).resolves.toBe('timeout');
  });

  describe('with a build that is gone', () => {
    beforeEach(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => {
        server.close(resolve);
      });
    });

    it('stops waiting once it stayed down for the grace window', async () => {
      const startedAt = Date.now();
      await expect(
        waitUntilServing(port, {
          exitedGraceMs: 20,
          isGone: async () => true,
          settleMs: 5,
          timeoutMs: 10_000,
        })
      ).resolves.toBe('exited');
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    });

    it('does not read a restart in flight as an exit', async () => {
      let checks = 0;
      // Down, then back up (the <onfailure> restart), and so on.
      const isGone = async () => {
        checks += 1;
        return checks % 2 === 1;
      };
      await expect(
        waitUntilServing(port, {
          exitedGraceMs: 50,
          isGone,
          settleMs: 10,
          timeoutMs: 300,
        })
      ).resolves.toBe('timeout');
      expect(checks).toBeGreaterThan(3);
    });
  });

  it('prefers serving over a gone check', async () => {
    const isGone = vi.fn(async () => true);
    await expect(
      waitUntilServing(port, {
        exitedGraceMs: 0,
        isGone,
        settleMs: 5,
        timeoutMs: 1_000,
      })
    ).resolves.toBe('serving');
    expect(isGone).not.toHaveBeenCalled();
  });
});
