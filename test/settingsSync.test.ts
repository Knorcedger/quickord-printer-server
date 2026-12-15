import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { applyDesiredSettings } from '../src/modules/applySettings';
import logger from '../src/modules/logger';
import { setupPrinters } from '../src/modules/printer';
import {
  getSettings,
  getSyncedHash,
  loadSettings,
  Settings,
  settingsFingerprint,
  updateSettings,
} from '../src/modules/settings';

vi.mock('../src/modules/api', () => ({
  apiCall: vi.fn().mockResolvedValue({ data: {} }),
  registerPrinterServerIp: vi.fn(),
  startPrinterServerIpRegistration: vi.fn(),
}));

vi.mock('../src/modules/printer', () => ({
  setupPrinters: vi.fn(),
}));

vi.mock('../src/modules/logger', () => ({
  __esModule: true,
  default: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock('../src/modules/modem', async () => ({
  getModems: (await vi.importActual<any>('../src/modules/modem')).getModems,
  syncModems: vi.fn(),
}));

const cwd = process.cwd();
let tmpDir: string;

const readSettingsFile = () =>
  JSON.parse(fs.readFileSync(path.join(tmpDir, 'settings.json'), 'utf8'));

const desired = {
  modems: [],
  printers: [{ name: 'kitchen', port: 'COM5' }],
  venueId: 'venue-1',
};

describe('settings hash sync', () => {
  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-sync-'));
    process.chdir(tmpDir);
  });

  afterAll(() => process.chdir(cwd));

  beforeEach(() => {
    vi.clearAllMocks();
    updateSettings(Settings.parse({ printers: [] }));
  });

  it('stores the hash the pull channel sent, verbatim', async () => {
    await applyDesiredSettings(desired, { hash: 'abc123' });

    expect(getSyncedHash()).toBe('abc123');
    expect(readSettingsFile().syncedHash).toBe('abc123');
  });

  it('records a new hash without rebuilding printers when nothing kept changed', async () => {
    await applyDesiredSettings(desired, { hash: 'abc123' });
    await applyDesiredSettings(
      { ...desired, printers: [{ ...desired.printers[0], copies: 2 }] },
      { hash: 'def456' }
    );

    expect(getSyncedHash()).toBe('def456');
    expect(readSettingsFile().syncedHash).toBe('def456');
    expect(setupPrinters).toHaveBeenCalledTimes(1);
  });

  it('clears a local field the payload omits', async () => {
    // Keeping the local value would be drift the acknowledged hash then
    // reports as in sync.
    await applyDesiredSettings(
      { ...desired, printers: [{ ...desired.printers[0], mac: 'aa:bb' }] },
      { hash: 'with-mac' }
    );
    expect(getSettings().printers[0]?.mac).toBe('aa:bb');

    await applyDesiredSettings(desired, { hash: 'abc123' });

    expect(getSettings().printers[0]?.mac).toBeUndefined();
    expect(getSyncedHash()).toBe('abc123');
  });

  it('keeps only the fields that reach a printer', async () => {
    await applyDesiredSettings(
      {
        ...desired,
        printers: [
          {
            characterSet: 'WPC1253_GREEK',
            documentsToPrint: ['ORDER'],
            id: 'p1',
            ip: '192.168.1.50\r',
            mac: 'aa:bb',
            name: 'kitchen',
            textSizes: { products: 9 },
          },
        ],
      },
      { hash: 'abc123' }
    );

    const expected = {
      id: 'p1',
      ip: '192.168.1.50',
      mac: 'aa:bb',
      name: 'kitchen',
      port: '',
    };
    expect(getSettings().printers).toEqual([expected]);
    expect(readSettingsFile().printers).toEqual([expected]);
  });

  it('applies a payload without any formatting field', async () => {
    await applyDesiredSettings(
      { ...desired, printers: [{ id: 'p1', ip: '192.168.1.50' }] },
      { hash: 'abc123' }
    );

    expect(getSyncedHash()).toBe('abc123');
    expect(getSettings().printers[0]?.ip).toBe('192.168.1.50');
  });

  it('loads a settings.json an older build wrote and slims it on the next apply', async () => {
    const old = {
      modems: [],
      printers: [
        {
          characterSet: 'WPC1253_GREEK',
          copies: 2,
          ip: '',
          name: 'kitchen',
          port: 'COM5',
        },
      ],
      syncedHash: 'old-hash',
      venueId: 'venue-1',
    };
    fs.writeFileSync(
      path.join(tmpDir, 'settings.json'),
      JSON.stringify({
        ...old,
        writtenFingerprint: settingsFingerprint(old),
      })
    );

    await loadSettings();
    // The hash survives, so an update does not make the whole fleet resync.
    expect(getSyncedHash()).toBe('old-hash');

    await applyDesiredSettings(desired, { hash: 'abc123' });
    expect(readSettingsFile().printers).toEqual([
      { ip: '', name: 'kitchen', port: 'COM5' },
    ]);
  });

  it('does not acknowledge a hash it failed to write', async () => {
    // A directory where the file belongs: the write throws EISDIR, standing in
    // for the disk-full, permissions and file-lock cases.
    const blocked = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-nowrite-'));
    fs.mkdirSync(path.join(blocked, 'settings.json'));
    process.chdir(blocked);

    try {
      await applyDesiredSettings(desired, {
        hash: 'abc123',
      });

      expect(getSyncedHash()).toBeUndefined();
    } finally {
      process.chdir(tmpDir);
    }

    // Reporting no hash is what makes the backend re-deliver, which is the
    // retry: the same payload now writes and the venue converges.
    await applyDesiredSettings(desired, {
      hash: 'abc123',
    });

    expect(getSyncedHash()).toBe('abc123');
    expect(readSettingsFile().syncedHash).toBe('abc123');
  });

  it('reports a failed write once, then says nothing while it is retried', async () => {
    // The retry runs on every poll and an unwritable settings.json never fixes
    // itself, so the caller's episode reports the first failure and silences
    // the rest — including the write error and the applied/unchanged line.
    const blocked = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-nowrite-'));
    fs.mkdirSync(path.join(blocked, 'settings.json'));
    process.chdir(blocked);

    try {
      await applyDesiredSettings(desired, {
        hash: 'abc123',
      });

      // One line, carrying the real reason the write failed.
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect((logger.warn as Mock).mock.calls[0][0]).toContain('EISDIR');
      expect(logger.error).not.toHaveBeenCalled();

      vi.clearAllMocks();
      await applyDesiredSettings(desired, {
        hash: 'abc123',
        quiet: true,
      });

      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.info).not.toHaveBeenCalled();
    } finally {
      process.chdir(tmpDir);
    }
  });

  it('retries a failed write even when the payload changes nothing', async () => {
    const blocked = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-nowrite-'));
    fs.mkdirSync(path.join(blocked, 'settings.json'));
    process.chdir(blocked);
    const changed = {
      ...desired,
      printers: [{ ...desired.printers[0], name: 'bar' }],
    };

    try {
      await applyDesiredSettings(changed, { hash: 'hash-b' });
      expect(getSyncedHash()).toBeUndefined();
    } finally {
      process.chdir(tmpDir);
    }

    await applyDesiredSettings(changed, { hash: 'hash-b' });

    expect(readSettingsFile().printers[0].name).toBe('bar');
    expect(setupPrinters).toHaveBeenCalledTimes(1);
  });

  it('converges after a failed write when the backend reverts meanwhile', async () => {
    await applyDesiredSettings(desired, {
      hash: 'hash-a',
    });

    const blocked = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-nowrite-'));
    fs.mkdirSync(path.join(blocked, 'settings.json'));
    process.chdir(blocked);
    const changed = {
      ...desired,
      printers: [{ ...desired.printers[0], name: 'bar' }],
    };

    try {
      await applyDesiredSettings(changed, {
        hash: 'hash-b',
      });

      // B is live on the printers now. Reporting 'hash-a' would let a backend
      // reverted to A see a match, stop sending, and leave B running forever.
      expect(getSettings().printers[0]?.name).toBe('bar');
      expect(getSyncedHash()).toBeUndefined();
    } finally {
      process.chdir(tmpDir);
    }

    // The revert: the backend is back on A, and an unset hash is what still
    // gets A delivered once the file is writable again.
    await applyDesiredSettings(desired, {
      hash: 'hash-a',
    });

    expect(getSettings().printers[0]?.name).toBe('kitchen');
    expect(getSyncedHash()).toBe('hash-a');
    expect(readSettingsFile().printers[0].name).toBe('kitchen');
  });

  it('accepts a printer whose fields are explicitly null', async () => {
    // A field cleared in the database arrives as null, which the schema rejects
    // outright — one such printer would fail the parse for the whole venue and
    // leave every printer and modem setting stale until someone re-saved it.
    await applyDesiredSettings(
      {
        ...desired,
        printers: [
          {
            ...desired.printers[0],
            ip: null,
            mac: null,
            name: null,
          },
        ],
      },
      { hash: 'abc123' }
    );

    expect(getSyncedHash()).toBe('abc123');
    expect(getSettings().printers[0]?.name).toBe('');
    expect(getSettings().printers[0]?.ip).toBe('');
    expect(getSettings().printers[0]?.mac).toBeUndefined();
  });

  it('keeps the hash across a reload of the file it wrote', async () => {
    await applyDesiredSettings(desired, { hash: 'abc123' });
    updateSettings(Settings.parse({ printers: [] }));

    await loadSettings();

    expect(getSyncedHash()).toBe('abc123');
  });

  it('drops the hash when settings.json was edited by hand', async () => {
    await applyDesiredSettings(desired, { hash: 'abc123' });

    const onDisk = readSettingsFile();
    onDisk.printers[0].name = 'edited';
    fs.writeFileSync(
      path.join(tmpDir, 'settings.json'),
      JSON.stringify(onDisk, null, 2)
    );

    await loadSettings();

    expect(getSyncedHash()).toBeUndefined();
    expect(getSettings().printers[0]?.name).toBe('edited');
  });

  it('keeps the current settings when settings.json is valid JSON but not an object', async () => {
    fs.writeFileSync(path.join(tmpDir, 'settings.json'), 'null');

    await loadSettings();

    expect(getSettings().printers).toEqual([]);
    await applyDesiredSettings(desired, { hash: 'abc123' });
    expect(getSyncedHash()).toBe('abc123');
  });

  it('defaults a missing printers array and keeps the rest of the file', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'settings.json'),
      JSON.stringify({
        syncedHash: 'abc123',
        venueId: 'venue-1',
        writtenFingerprint: 'stale',
        wsSecret: 'secret-1',
      })
    );

    await loadSettings();

    expect(getSettings().printers).toEqual([]);
    expect(getSettings().wsSecret).toBe('secret-1');
    expect(getSyncedHash()).toBeUndefined();
    await applyDesiredSettings(desired, { hash: 'abc123' });
    expect(getSyncedHash()).toBe('abc123');
    expect(getSettings().printers).toHaveLength(1);
  });
});
