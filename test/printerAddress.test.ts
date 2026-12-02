import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  arp: new Map<string, string>(),
  openPorts: new Set<string>(),
  printers: [] as { id?: string; ip?: string }[],
  pending: new Set<string>(),
  scans: 0,
  skipped: [] as string[],
  subnets: ['192.168.2'],
}));

vi.mock('../src/modules/logger', () => ({
  __esModule: true,
  default: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

vi.mock('node:fs', () => ({
  readFileSync: () => {
    throw new Error('no cache file');
  },
  writeFileSync: vi.fn(),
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
    checkPort: async (ip: string, port: number) => ({
      ip,
      open: state.openPorts.has(ip),
      port,
    }),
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
  confirmPrinterMove,
  findMovedPrinter,
  learnPrinterMac,
  noteMoveRetryFailed,
  resetPrinterAddressForTests,
  resolvePrinterIp,
  setPrinterAddressReporter,
} from '../src/modules/printerAddress';

const KITCHEN_MAC = '00:a6:2b:49:1c:36';

describe('printer address recovery', () => {
  beforeEach(() => {
    resetPrinterAddressForTests();
    state.arp = new Map([
      ['192.168.2.1', 'aa:bb:cc:00:00:01'],
      ['192.168.2.201', KITCHEN_MAC],
    ]);
    state.openPorts = new Set();
    state.printers = [
      { id: 'kitchen', ip: '192.168.2.201' },
      { id: 'cashier', ip: '192.168.2.200' },
    ];
    state.pending = new Set();
    state.scans = 0;
    state.skipped = [];
  });

  it('finds a printer by MAC at its new IP after DHCP moved it', async () => {
    await learnPrinterMac('192.168.2.201');
    state.arp = new Map([
      ['192.168.2.1', 'aa:bb:cc:00:00:01'],
      ['192.168.2.29', KITCHEN_MAC],
    ]);
    state.openPorts.add('192.168.2.29');

    expect(await findMovedPrinter('192.168.2.201')).toBe('192.168.2.29');
  });

  it('does nothing for a printer whose MAC it never learned', async () => {
    expect(await findMovedPrinter('192.168.2.200')).toBeNull();
    expect(state.scans).toBe(0);
  });

  it('refuses a MAC that answers for several IPs (extender or router)', async () => {
    state.arp.set('192.168.2.50', KITCHEN_MAC);
    await learnPrinterMac('192.168.2.201');

    expect(await findMovedPrinter('192.168.2.201')).toBeNull();
    expect(state.scans).toBe(0);
  });

  it('refuses a match when the MAC is at two other IPs', async () => {
    await learnPrinterMac('192.168.2.201');
    state.arp = new Map([
      ['192.168.2.29', KITCHEN_MAC],
      ['192.168.2.30', KITCHEN_MAC],
    ]);
    state.openPorts = new Set(['192.168.2.29', '192.168.2.30']);

    expect(await findMovedPrinter('192.168.2.201')).toBeNull();
  });

  it('refuses a match whose port 9100 is closed', async () => {
    await learnPrinterMac('192.168.2.201');
    state.arp = new Map([['192.168.2.29', KITCHEN_MAC]]);

    expect(await findMovedPrinter('192.168.2.201')).toBeNull();
  });

  it('skips printers on another subnet than the PC', async () => {
    state.subnets = ['10.0.0'];
    await learnPrinterMac('192.168.2.201');
    state.subnets = ['192.168.2'];

    expect(await findMovedPrinter('192.168.2.201')).toBeNull();
    expect(state.scans).toBe(0);
  });

  it('scans once for concurrent failures and then cools down', async () => {
    await learnPrinterMac('192.168.2.201');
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

  it('does not search for a printer re-pointed since its MAC was learned', async () => {
    await learnPrinterMac('192.168.2.201');
    // The admin pointed the kitchen at another device; the old one still runs.
    state.printers[0]!.ip = '192.168.2.202';
    state.openPorts.add('192.168.2.201');

    expect(await findMovedPrinter('192.168.2.202')).toBeNull();
    expect(state.scans).toBe(0);
  });

  it('refuses a MAC that also answers at another configured printer', async () => {
    await learnPrinterMac('192.168.2.201');
    // Learned while the bar was out of the ARP table; an extender answers for both.
    state.arp = new Map([['192.168.2.200', KITCHEN_MAC]]);
    state.openPorts.add('192.168.2.200');

    expect(await findMovedPrinter('192.168.2.201')).toBeNull();
  });

  it('shares one scan between printers and skips printers that are printing', async () => {
    state.arp.set('192.168.2.200', 'aa:bb:cc:00:00:02');
    await learnPrinterMac('192.168.2.201');
    await learnPrinterMac('192.168.2.200');
    state.pending = new Set(['192.168.2.200']);
    state.arp = new Map();

    await Promise.all([
      findMovedPrinter('192.168.2.201'),
      findMovedPrinter('192.168.2.200'),
    ]);

    expect(state.scans).toBe(1);
    expect(state.skipped).toEqual(['192.168.2.200']);
  });

  it('cools down after a retry at the found IP failed', async () => {
    await learnPrinterMac('192.168.2.201');
    noteMoveRetryFailed('192.168.2.201');

    expect(await findMovedPrinter('192.168.2.201')).toBeNull();
    expect(state.scans).toBe(0);
  });

  it('drops the redirect once another printer is configured at the old IP', async () => {
    await learnPrinterMac('192.168.2.201');
    setPrinterAddressReporter(async () => true);
    await confirmPrinterMove('192.168.2.201', '192.168.2.29');

    state.printers = [
      { id: 'kitchen', ip: '192.168.2.29' },
      { id: 'bar', ip: '192.168.2.201' },
    ];

    expect(resolvePrinterIp('192.168.2.201')).toBe('192.168.2.201');
  });

  it('redirects later jobs and reports the move to the backend', async () => {
    await learnPrinterMac('192.168.2.201');
    const reporter = vi.fn(async () => true);
    setPrinterAddressReporter(reporter);

    await confirmPrinterMove('192.168.2.201', '192.168.2.29');

    expect(reporter).toHaveBeenCalledWith({
      mac: KITCHEN_MAC,
      newIp: '192.168.2.29',
      oldIp: '192.168.2.201',
      printerId: 'kitchen',
    });
    expect(resolvePrinterIp('192.168.2.201')).toBe('192.168.2.29');
    expect(resolvePrinterIp('192.168.2.200')).toBe('192.168.2.200');
  });

  it('drops the redirect and the moved MAC when the backend refuses the move', async () => {
    await learnPrinterMac('192.168.2.201');
    setPrinterAddressReporter(async () => false);

    await confirmPrinterMove('192.168.2.201', '192.168.2.29');

    expect(resolvePrinterIp('192.168.2.201')).toBe('192.168.2.201');
    // Still known at the old IP, so a later failure there searches again.
    state.arp = new Map([['192.168.2.30', KITCHEN_MAC]]);
    state.openPorts.add('192.168.2.30');
    expect(await findMovedPrinter('192.168.2.201')).toBe('192.168.2.30');
  });

  it('keeps the redirect when the backend cannot be reached', async () => {
    await learnPrinterMac('192.168.2.201');
    setPrinterAddressReporter(async () => {
      throw new Error('offline');
    });

    await confirmPrinterMove('192.168.2.201', '192.168.2.29');

    expect(resolvePrinterIp('192.168.2.201')).toBe('192.168.2.29');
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
