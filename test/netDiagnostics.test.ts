import { beforeEach, describe, expect, it, type Mocked, vi } from 'vitest';
import logger from '../src/modules/logger';
import {
  collectNetDiagnostics,
  logNetDiagnostics,
  type NetProbes,
  parseDefaultGateway,
} from '../src/modules/netDiagnostics';

vi.mock('../src/modules/logger', () => ({
  __esModule: true,
  default: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

const mockedLogger = logger as Mocked<typeof logger>;

const probes = (overrides: Partial<NetProbes> = {}): NetProbes => ({
  defaultGateway: async () => '192.168.1.1',
  localAddresses: () => ['192.168.1.24'],
  ping: async () => ({ ok: true, ms: 1 }),
  resolve: async () => ({
    ok: true,
    ms: 3,
    addresses: ['104.18.0.1', '104.18.0.2'],
  }),
  tcp: async () => ({ ok: true, ms: 20 }),
  ...overrides,
});

describe('network diagnostics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('probes every resolved backend address on the URL port', async () => {
    const tcp = vi.fn(async (address: string) =>
      address === '104.18.0.2'
        ? { ok: false, ms: 5000, error: 'TIMEOUT' }
        : { ok: true, ms: 20 }
    );

    const result = await collectNetDiagnostics(
      'https://api.quickord.com/print-jobs/poll',
      probes({ tcp })
    );

    expect(result).toEqual({
      host: 'api.quickord.com',
      localAddresses: ['192.168.1.24'],
      gateway: { address: '192.168.1.1', ok: true, ms: 1 },
      dns: { ok: true, ms: 3, addresses: ['104.18.0.1', '104.18.0.2'] },
      apiTcp: [
        { address: '104.18.0.1', ok: true, ms: 20 },
        { address: '104.18.0.2', ok: false, ms: 5000, error: 'TIMEOUT' },
      ],
      internetTcp: { ok: true, ms: 20 },
    });
    expect(tcp).toHaveBeenCalledWith('1.1.1.1', 443);
    expect(tcp).toHaveBeenCalledWith('104.18.0.1', 443);
  });

  it('still reports the uplink when DNS fails and no gateway is known', async () => {
    const tcp = vi.fn(async () => ({ ok: true, ms: 20 }));

    const result = await collectNetDiagnostics(
      'http://localhost:4000/print-jobs/poll',
      probes({
        defaultGateway: async () => null,
        resolve: async () => ({
          ok: false,
          ms: 6,
          addresses: [],
          error: 'ENOTFOUND',
        }),
        tcp,
      })
    );

    expect(result.dns.error).toBe('ENOTFOUND');
    expect(result.apiTcp).toEqual([]);
    expect(result.gateway).toBeNull();
    expect(result.internetTcp.ok).toBe(true);
    expect(tcp).toHaveBeenCalledTimes(1);
  });

  it('logs one warn line and never throws', async () => {
    await logNetDiagnostics('https://api.quickord.com/x', probes());
    expect(mockedLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'api.quickord.com' }),
      'network diagnostics'
    );

    await expect(
      logNetDiagnostics(
        'https://api.quickord.com/x',
        probes({
          tcp: async () => {
            throw new Error('boom');
          },
        })
      )
    ).resolves.toBeUndefined();
    expect(mockedLogger.warn).toHaveBeenCalledTimes(1);
  });

  it('reads the default gateway from a Windows route table', () => {
    const table = [
      'Active Routes:',
      'Network Destination        Netmask          Gateway       Interface  Metric',
      '          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.24     25',
      '        127.0.0.0        255.0.0.0         On-link         127.0.0.1    331',
    ].join('\r\n');

    expect(parseDefaultGateway(table)).toBe('192.168.1.1');
    expect(
      parseDefaultGateway('  0.0.0.0   0.0.0.0   On-link   10.0.0.2   25')
    ).toBeNull();
  });
});
