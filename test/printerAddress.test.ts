import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  arp: new Map<string, string>(),
  openPorts: new Set<string>(),
  printers: [] as { id?: string; ip?: string; mac?: string }[],
  probed: [] as string[],
  pending: new Set<string>(),
  scans: 0,
  skipped: [] as string[],
  subnets: ['192.168.2'],
}));

vi.mock('../src/modules/logger', () => ({
  __esModule: true,
  default: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

vi.mock('../src/modules/printerQueue', () => ({
  hasPendingPrinterJob: (ip: string) => state.pending.has(ip),
}));

vi.mock('../src/modules/settings', () => ({
  getSettings: () => ({ printers: state.printers }),
}));

vi.mock('../src/modules/network', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/modules/network')>();
  return {
    ...actual,
    checkPort: async (ip: string, port: number) => {
      state.probed.push(ip);
      return { ip, open: state.openPorts.has(ip), port };
    },
    default: async (
      _subnet: string,
      _ports: number[],
      skip: (ip: string) => boolean
    ) => {
      state.scans++;
      state.skipped = ['192.168.2.200', '192.168.2.201'].filter(skip);
      return [];
    },
    isOnLocalSubnet: (ip: string) =>
      state.subnets.includes(actual.subnetOf(ip)),
    readArpTable: async () => new Map(state.arp),
  };
});

import {
  checkMissingPrinterMacs,
  checkPrinterMacsOnStartup,
  confirmPrinterMove,
  findMovedPrinter,
  isMoveCurrent,
  learnPrinterMac,
  noteMoveRetryFailed,
  resetPrinterAddressForTests,
  resolvePrinterIp,
  setPrinterAddressReporter,
  setPrinterMacReporter,
  withPrinterMacs,
} from '../src/modules/printerAddress';

const KITCHEN_MAC = '00:a6:2b:49:1c:36';
const MOVE = { mac: KITCHEN_MAC, newIp: '192.168.2.29', printerId: 'kitchen' };

describe('printer address recovery', () => {
  beforeEach(() => {
    resetPrinterAddressForTests();
    state.arp = new Map([
      ['192.168.2.1', 'aa:bb:cc:00:00:01'],
      ['192.168.2.201', KITCHEN_MAC],
    ]);
    state.openPorts = new Set();
    state.printers = [
      { id: 'kitchen', ip: '192.168.2.201', mac: KITCHEN_MAC },
      { id: 'cashier', ip: '192.168.2.200' },
    ];
    state.pending = new Set();
    state.probed = [];
    state.subnets = ['192.168.2'];
    state.scans = 0;
    state.skipped = [];
  });

  it('finds a printer by MAC at its new IP after DHCP moved it', async () => {
    state.arp = new Map([
      ['192.168.2.1', 'aa:bb:cc:00:00:01'],
      ['192.168.2.29', KITCHEN_MAC],
    ]);
    state.openPorts.add('192.168.2.29');

    expect(await findMovedPrinter('192.168.2.201')).toEqual(MOVE);
  });

  it('does nothing for a printer the backend has no MAC for', async () => {
    expect(await findMovedPrinter('192.168.2.200')).toBeNull();
    expect(state.scans).toBe(0);
  });

  it('reports the MAC of a printer the backend has none for, once', async () => {
    const report = vi.fn(async () => true);
    setPrinterMacReporter(report);
    state.arp.set('192.168.2.200', 'aa:bb:cc:00:00:02');

    await learnPrinterMac('192.168.2.200');
    await learnPrinterMac('192.168.2.200');
    await learnPrinterMac('192.168.2.201');

    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith({
      ip: '192.168.2.200',
      mac: 'aa:bb:cc:00:00:02',
      printerId: 'cashier',
    });
  });

  it('never reports a MAC that answers for several IPs (extender or router)', async () => {
    const report = vi.fn(async () => true);
    setPrinterMacReporter(report);
    state.arp.set('192.168.2.200', 'aa:bb:cc:00:00:01');

    await learnPrinterMac('192.168.2.200');

    expect(report).not.toHaveBeenCalled();
  });

  it('refuses a match when the MAC is at two other IPs', async () => {
    state.arp = new Map([
      ['192.168.2.29', KITCHEN_MAC],
      ['192.168.2.30', KITCHEN_MAC],
    ]);
    state.openPorts = new Set(['192.168.2.29', '192.168.2.30']);

    expect(await findMovedPrinter('192.168.2.201')).toBeNull();
  });

  it('refuses a match whose port 9100 is closed', async () => {
    state.arp = new Map([['192.168.2.29', KITCHEN_MAC]]);

    expect(await findMovedPrinter('192.168.2.201')).toBeNull();
  });

  it('skips printers on another subnet than the PC', async () => {
    state.subnets = ['10.0.0'];

    expect(await findMovedPrinter('192.168.2.201')).toBeNull();
    expect(state.scans).toBe(0);
  });

  it('scans once for concurrent failures and then cools down', async () => {
    state.arp = new Map();

    const results = await Promise.all([
      findMovedPrinter('192.168.2.201'),
      findMovedPrinter('192.168.2.201'),
    ]);
    expect(results).toEqual([null, null]);
    expect(state.scans).toBe(1);

    expect(await findMovedPrinter('192.168.2.201')).toBeNull();
    expect(state.scans).toBe(1);
  });

  it('does not search for a printer re-pointed by hand (the backend dropped its MAC)', async () => {
    // The admin pointed the kitchen at another device; the old one still runs.
    state.printers[0] = { id: 'kitchen', ip: '192.168.2.202' };
    state.openPorts.add('192.168.2.201');

    expect(await findMovedPrinter('192.168.2.202')).toBeNull();
    expect(state.scans).toBe(0);
  });

  it('refuses a MAC that also answers at another configured printer', async () => {
    // Learned while the bar was out of the ARP table; an extender answers for both.
    state.arp = new Map([['192.168.2.200', KITCHEN_MAC]]);
    state.openPorts.add('192.168.2.200');

    expect(await findMovedPrinter('192.168.2.201')).toBeNull();
  });

  it('shares one scan between printers and skips printers that are printing', async () => {
    state.printers[1]!.mac = 'aa:bb:cc:00:00:02';
    state.pending = new Set(['192.168.2.200']);
    state.arp = new Map();

    await Promise.all([
      findMovedPrinter('192.168.2.201'),
      findMovedPrinter('192.168.2.200'),
    ]);

    expect(state.scans).toBe(1);
    expect(state.skipped).toEqual(['192.168.2.200']);
  });

  it('holds a found move only while the same printer and MAC stay configured', async () => {
    expect(isMoveCurrent('192.168.2.201', MOVE)).toBe(true);

    // Re-pointed by hand: the backend dropped the MAC.
    state.printers[0] = { id: 'kitchen', ip: '192.168.2.202' };
    expect(isMoveCurrent('192.168.2.201', MOVE)).toBe(false);

    // Another printer took the old IP.
    state.printers[0] = { id: 'pass', ip: '192.168.2.201', mac: KITCHEN_MAC };
    expect(isMoveCurrent('192.168.2.201', MOVE)).toBe(false);

    // Same printer, swapped device.
    state.printers[0] = {
      id: 'kitchen',
      ip: '192.168.2.201',
      mac: 'aa:bb:cc:00:00:09',
    };
    expect(isMoveCurrent('192.168.2.201', MOVE)).toBe(false);

    // The found IP now belongs to a configured printer.
    state.printers[0] = {
      id: 'kitchen',
      ip: '192.168.2.201',
      mac: KITCHEN_MAC,
    };
    state.printers[1] = { id: 'bar', ip: '192.168.2.29' };
    expect(isMoveCurrent('192.168.2.201', MOVE)).toBe(false);
  });

  it('reports no move once the printer was re-pointed after the search', async () => {
    const reporter = vi.fn(async () => true);
    setPrinterAddressReporter(reporter);
    state.printers[0] = { id: 'kitchen', ip: '192.168.2.202' };

    await confirmPrinterMove('192.168.2.201', MOVE);

    expect(reporter).not.toHaveBeenCalled();
    expect(resolvePrinterIp('192.168.2.201')).toBe('192.168.2.201');
  });

  it('cools down after a retry at the found IP failed', async () => {
    noteMoveRetryFailed('192.168.2.201');

    expect(await findMovedPrinter('192.168.2.201')).toBeNull();
    expect(state.scans).toBe(0);
  });

  it('drops the redirect once another printer is configured at the old IP', async () => {
    setPrinterAddressReporter(async () => true);
    await confirmPrinterMove('192.168.2.201', MOVE);

    state.printers = [
      { id: 'kitchen', ip: '192.168.2.29' },
      { id: 'bar', ip: '192.168.2.201' },
    ];

    expect(resolvePrinterIp('192.168.2.201')).toBe('192.168.2.201');
  });

  it('redirects later jobs and reports the move to the backend', async () => {
    const reporter = vi.fn(async () => true);
    setPrinterAddressReporter(reporter);

    await confirmPrinterMove('192.168.2.201', MOVE);

    expect(reporter).toHaveBeenCalledWith({
      mac: KITCHEN_MAC,
      newIp: '192.168.2.29',
      oldIp: '192.168.2.201',
      printerId: 'kitchen',
    });
    expect(resolvePrinterIp('192.168.2.201')).toBe('192.168.2.29');
    expect(resolvePrinterIp('192.168.2.200')).toBe('192.168.2.200');
  });

  it('drops the redirect when the backend refuses the move', async () => {
    setPrinterAddressReporter(async () => false);

    await confirmPrinterMove('192.168.2.201', MOVE);

    expect(resolvePrinterIp('192.168.2.201')).toBe('192.168.2.201');
    // Still known at the old IP, so a later failure there searches again.
    state.arp = new Map([['192.168.2.30', KITCHEN_MAC]]);
    state.openPorts.add('192.168.2.30');
    expect(await findMovedPrinter('192.168.2.201')).toEqual({
      ...MOVE,
      newIp: '192.168.2.30',
    });
  });

  it('keeps the redirect when the backend cannot be reached', async () => {
    setPrinterAddressReporter(async () => {
      throw new Error('offline');
    });

    await confirmPrinterMove('192.168.2.201', MOVE);

    expect(resolvePrinterIp('192.168.2.201')).toBe('192.168.2.29');
  });
  it('re-reads every printer at startup and reports only a changed MAC', async () => {
    const report = vi.fn(async () => true);
    setPrinterMacReporter(report);
    // Another printer now answers at the kitchen's IP; the cashier has none stored.
    state.arp = new Map([
      ['192.168.2.201', '00:a6:2b:49:1c:99'],
      ['192.168.2.200', 'aa:bb:cc:00:00:02'],
    ]);

    await checkPrinterMacsOnStartup();
    await checkPrinterMacsOnStartup();

    expect(state.probed.sort()).toEqual(['192.168.2.200', '192.168.2.201']);
    expect(report.mock.calls.map(([r]) => r)).toEqual([
      { ip: '192.168.2.201', mac: '00:a6:2b:49:1c:99', printerId: 'kitchen' },
      { ip: '192.168.2.200', mac: 'aa:bb:cc:00:00:02', printerId: 'cashier' },
    ]);
  });

  it('sends nothing at startup when the MACs match and skips busy printers', async () => {
    const report = vi.fn(async () => true);
    setPrinterMacReporter(report);
    state.pending = new Set(['192.168.2.200']);

    await checkPrinterMacsOnStartup();

    expect(state.probed).toEqual(['192.168.2.201']);
    expect(report).not.toHaveBeenCalled();
  });

  it('after new settings reports only printers without a MAC, without a print', async () => {
    const report = vi.fn(async () => true);
    setPrinterMacReporter(report);
    state.arp.set('192.168.2.200', 'aa:bb:cc:00:00:02');

    await checkMissingPrinterMacs();

    expect(state.probed).toEqual(['192.168.2.200']);
    expect(report).toHaveBeenCalledExactlyOnceWith({
      ip: '192.168.2.200',
      mac: 'aa:bb:cc:00:00:02',
      printerId: 'cashier',
    });
  });

  it('reports the same MAC again once settings come back without it (IP edited)', async () => {
    const report = vi.fn(async () => true);
    setPrinterMacReporter(report);
    state.arp.set('192.168.2.200', 'aa:bb:cc:00:00:02');

    await learnPrinterMac('192.168.2.200');
    await learnPrinterMac('192.168.2.200');
    expect(report).toHaveBeenCalledTimes(1);

    await checkMissingPrinterMacs();
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('runs the startup and settings checks one after the other', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    setPrinterMacReporter(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return true;
    });
    state.arp.set('192.168.2.200', 'aa:bb:cc:00:00:02');

    await Promise.all([checkMissingPrinterMacs(), checkPrinterMacsOnStartup()]);

    expect(maxInFlight).toBe(1);
  });

  it('adds each scanned printer its own MAC, never a shared one', async () => {
    state.arp = new Map([
      ['192.168.2.1', 'aa:bb:cc:00:00:01'],
      ['192.168.2.50', 'aa:bb:cc:00:00:01'],
      ['192.168.2.201', KITCHEN_MAC],
    ]);

    expect(
      await withPrinterMacs([
        { ip: '192.168.2.201', port: 9100 },
        { ip: '192.168.2.50', port: 9100 },
        { ip: '192.168.2.77', port: 9100 },
      ])
    ).toEqual([
      { ip: '192.168.2.201', mac: KITCHEN_MAC, port: 9100 },
      { ip: '192.168.2.50', port: 9100 },
      { ip: '192.168.2.77', port: 9100 },
    ]);
  });
});

describe('parseArpTable', async () => {
  const { parseArpTable } = await vi.importActual<
    typeof import('../src/modules/network')
  >('../src/modules/network');

  it('reads Greek Windows output', () => {
    const table = parseArpTable(
      [
        'Διασύνδεση: 192.168.2.10 --- 0x5',
        '  Διεύθυνση Internet      Φυσική διεύθυνση      Τύπος',
        '  192.168.2.1           10-62-e5-aa-bb-cc     δυναμική',
        '  192.168.2.29          00-a6-2b-49-1c-36     δυναμική',
        '  192.168.2.255         ff-ff-ff-ff-ff-ff     στατική',
        '  224.0.0.22            01-00-5e-00-00-16     στατική',
      ].join('\r\n')
    );

    expect([...table]).toEqual([
      ['192.168.2.1', '10:62:e5:aa:bb:cc'],
      ['192.168.2.29', KITCHEN_MAC],
    ]);
  });

  it('reads macOS output with unpadded octets and skips incomplete entries', () => {
    const table = parseArpTable(
      [
        '? (192.168.2.29) at 0:a6:2b:49:1c:36 on en0 ifscope [ethernet]',
        '? (192.168.2.40) at (incomplete) on en0 ifscope [ethernet]',
      ].join('\n')
    );

    expect([...table]).toEqual([['192.168.2.29', KITCHEN_MAC]]);
  });
});
