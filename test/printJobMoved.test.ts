import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  connects: [] as string[],
  reachable: new Set<string>(),
}));

vi.mock('../src/modules/logger', () => ({
  __esModule: true,
  default: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

vi.mock('../src/modules/common', () => ({ isUSBPrinterOnline: vi.fn() }));

// A printer that accepts the connection closes it after the write; one that
// doesn't answer errors the way a dead DHCP lease does.
vi.mock('node:net', () => ({
  connect: ({ host }: { host: string }, onConnect: () => void) => {
    state.connects.push(host);
    const socket = Object.assign(new EventEmitter(), {
      destroy: vi.fn(),
      end: () => setImmediate(() => socket.emit('close')),
      setTimeout: vi.fn(),
      write: (_data: Buffer, cb: () => void) => cb(),
    });
    setImmediate(() => {
      if (state.reachable.has(host)) onConnect();
      else
        socket.emit(
          'error',
          Object.assign(new Error('unreachable'), { code: 'EHOSTUNREACH' })
        );
    });
    return socket;
  },
}));

const address = vi.hoisted(() => ({
  confirmPrinterMove: vi.fn(async () => {}),
  findMovedPrinter: vi.fn(
    async (): Promise<{
      mac: string;
      newIp: string;
      printerId: string;
    } | null> => null
  ),
  isMoveCurrent: vi.fn(() => true),
  learnPrinterMac: vi.fn(async () => {}),
  noteMoveRetryFailed: vi.fn(),
  resolvePrinterIp: vi.fn((ip: string) => ip),
}));
vi.mock('../src/modules/printerAddress', () => address);

import { executePrintJob } from '../src/modules/printJob';
import { runOnPrinterQueue } from '../src/modules/printerQueue';

const MOVE = {
  mac: '00:a6:2b:49:1c:36',
  newIp: '192.168.2.29',
  printerId: 'k',
};

function print(printerIp: string) {
  return new Promise<{ error?: string; status: string }>((resolve) => {
    executePrintJob(
      { data: Buffer.from('hi').toString('base64'), jobId: 'j1', printerIp },
      (_jobId, status, error) => resolve({ error, status })
    );
  });
}

describe('print to a printer that moved', () => {
  beforeEach(() => {
    state.connects = [];
    state.reachable = new Set();
    vi.clearAllMocks();
    address.findMovedPrinter.mockResolvedValue(null);
    address.resolvePrinterIp.mockImplementation((ip: string) => ip);
    address.isMoveCurrent.mockReturnValue(true);
  });

  it('retries at the IP the MAC search found and reports the move', async () => {
    state.reachable.add('192.168.2.29');
    address.findMovedPrinter.mockResolvedValue(MOVE);

    expect(await print('192.168.2.201')).toEqual({
      error: undefined,
      status: 'success',
    });
    expect(state.connects).toEqual(['192.168.2.201', '192.168.2.29']);
    expect(address.confirmPrinterMove).toHaveBeenCalledWith(
      '192.168.2.201',
      MOVE
    );
  });

  it('cools the search down when the retry at the found IP fails too', async () => {
    address.findMovedPrinter.mockResolvedValue(MOVE);

    expect((await print('192.168.2.201')).status).toBe('failed');
    expect(state.connects).toEqual(['192.168.2.201', '192.168.2.29']);
    expect(address.noteMoveRetryFailed).toHaveBeenCalledWith('192.168.2.201');
    expect(address.confirmPrinterMove).not.toHaveBeenCalled();
  });

  it('sends nothing to the found IP when settings changed during the search', async () => {
    state.reachable.add('192.168.2.29');
    let release!: (move: typeof MOVE) => void;
    address.findMovedPrinter.mockReturnValue(
      new Promise((resolve) => (release = resolve))
    );

    const printed = print('192.168.2.201');
    await vi.waitFor(() => expect(address.findMovedPrinter).toHaveBeenCalled());
    // The admin re-points the printer while the scan is still running.
    address.isMoveCurrent.mockReturnValue(false);
    release(MOVE);

    expect(await printed).toEqual({
      error: 'PRINTER_OFFLINE',
      status: 'failed',
    });
    expect(state.connects).toEqual(['192.168.2.201']);
    expect(address.confirmPrinterMove).not.toHaveBeenCalled();
    expect(address.noteMoveRetryFailed).not.toHaveBeenCalled();
  });

  it('sends nothing to the found IP when settings changed during the queue wait', async () => {
    state.reachable.add('192.168.2.29');
    address.findMovedPrinter.mockResolvedValue(MOVE);
    // Another job holds the found IP's queue while the retry waits behind it.
    let finish!: () => void;
    const busy = runOnPrinterQueue(
      '192.168.2.29',
      () => new Promise<void>((resolve) => (finish = resolve))
    );

    const printed = print('192.168.2.201');
    await vi.waitFor(() => expect(address.findMovedPrinter).toHaveBeenCalled());
    address.isMoveCurrent.mockReturnValue(false);
    finish();
    await busy;

    expect((await printed).status).toBe('failed');
    expect(state.connects).toEqual(['192.168.2.201']);
    expect(address.confirmPrinterMove).not.toHaveBeenCalled();
  });

  it('queues a redirected job with the jobs already sent to the new IP', async () => {
    state.reachable.add('192.168.3.29');
    address.resolvePrinterIp.mockImplementation((ip: string) =>
      ip === '192.168.3.201' ? '192.168.3.29' : ip
    );
    const { hasPendingPrinterJob } =
      await import('../src/modules/printerQueue');

    const redirected = print('192.168.3.201');
    expect(hasPendingPrinterJob('192.168.3.29')).toBe(true);
    expect(hasPendingPrinterJob('192.168.3.201')).toBe(false);
    expect((await redirected).status).toBe('success');
    expect(state.connects).toEqual(['192.168.3.29']);
  });

  it('fails as offline when no moved printer is found', async () => {
    expect(await print('192.168.2.200')).toEqual({
      error: 'PRINTER_OFFLINE',
      status: 'failed',
    });
    expect(address.confirmPrinterMove).not.toHaveBeenCalled();
  });

  it('learns the MAC after a successful print', async () => {
    state.reachable.add('192.168.2.200');

    expect((await print('192.168.2.200')).status).toBe('success');
    expect(address.learnPrinterMac).toHaveBeenCalledWith('192.168.2.200');
    expect(address.findMovedPrinter).not.toHaveBeenCalled();
  });
});
