import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mocked,
  type MockedFunction,
  vi,
} from 'vitest';

vi.mock('../src/modules/logger', () => ({
  __esModule: true,
  default: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock('../src/modules/api', () => ({ reportFetchFailure: vi.fn() }));
vi.mock('../src/modules/backendUrl', () => ({
  getBackendBaseUrl: () => 'https://backend.test',
}));
vi.mock('../src/modules/network', () => ({
  __esModule: true,
  default: vi.fn(),
}));
vi.mock('../src/modules/netDiagnostics', () => ({
  logNetDiagnostics: vi.fn(async () => {}),
}));
vi.mock('../src/modules/printer', () => ({ checkPrinters: vi.fn() }));
vi.mock('../src/modules/printJob', () => ({ executePrintJob: vi.fn() }));

const psIdentity = {
  getPrinterVersion: () => 'v-test',
  getVenueId: vi.fn(() => 'venue-1'),
  getWsSecret: vi.fn(() => 'secret'),
  triggerRestart: vi.fn(),
};
vi.mock('../src/modules/psIdentity', () => psIdentity);

vi.mock('../src/modules/http', () => ({
  __esModule: true,
  CURL_CONNECT_TIMEOUT_S: 20,
  curlExecJson: vi.fn(),
  httpStatusError: vi.fn(),
  isCheapRetryableFetchError: () => true,
  tryFetchWithFallback: vi.fn(),
  withTempJsonPayload: vi.fn(),
}));

type Http = typeof import('../src/modules/http');
type Logger = typeof import('../src/modules/logger').default;

const load = async () => {
  vi.resetModules();
  const pullClient: typeof import('../src/modules/pullClient') =
    await import('../src/modules/pullClient');
  const http: Http = await import('../src/modules/http');
  const logger: Logger = (await import('../src/modules/logger')).default;
  const netDiagnostics: typeof import('../src/modules/netDiagnostics') =
    await import('../src/modules/netDiagnostics');
  return {
    logNetDiagnostics: netDiagnostics.logNetDiagnostics as MockedFunction<
      typeof netDiagnostics.logNetDiagnostics
    >,
    logger: logger as Mocked<Logger>,
    pullClient,
    tryFetch: http.tryFetchWithFallback as MockedFunction<
      typeof http.tryFetchWithFallback
    >,
  };
};

// A successful poll re-polls immediately, so an instantly-resolving mock would
// spin the loop forever under fake timers. Mirror the backend's idle hold.
const heldPoll = (value: unknown) => () =>
  new Promise((resolve) => {
    setTimeout(() => resolve(value), 25_000);
  });

// The loop has no stop switch: dropping the creds parks it on its no-creds
// wait instead of leaving a poll in flight after the test.
const parkLoop = async () => {
  psIdentity.getVenueId.mockReturnValue('');
  await vi.advanceTimersByTimeAsync(30_000);
  psIdentity.getVenueId.mockReturnValue('venue-1');
};

describe('pull loop failure logging', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toNotFake: ['nextTick'] });
    vi.setSystemTime(new Date('2026-09-03T10:00:00Z'));
    psIdentity.getVenueId.mockReturnValue('venue-1');
  });

  afterEach(async () => {
    await parkLoop();
    vi.useRealTimers();
  });

  it('logs the first poll failure in full, then one summary per 5 minutes', async () => {
    const { logger, pullClient, tryFetch } = await load();
    tryFetch.mockRejectedValue(new Error('fetch and curl both failed'));

    pullClient.initPullClient();
    await vi.advanceTimersByTimeAsync(6 * 60_000);

    expect(tryFetch.mock.calls.length).toBeGreaterThan(50);
    // Only the first poll of the episode lets the http layer dump the failure.
    expect(
      tryFetch.mock.calls.filter(
        (call) => !(call[0] as any).suppressFailureLogs
      )
    ).toHaveLength(1);
    expect(logger.error).toHaveBeenNthCalledWith(
      1,
      'Print-job poll failed:',
      expect.any(Error)
    );
    expect(logger.error.mock.calls.length).toBeLessThanOrEqual(2);
    expect(logger.error.mock.calls[1]?.[0]).toMatch(
      /^Print-job poll still failing — \d+ consecutive failures over \d+m/
    );
  });

  it('logs one recovery line and re-arms the full dump', async () => {
    const { logger, pullClient, tryFetch } = await load();
    tryFetch.mockRejectedValue(new Error('fetch and curl both failed'));

    pullClient.initPullClient();
    await vi.advanceTimersByTimeAsync(60_000);
    tryFetch.mockImplementation(
      heldPoll({
        data: { jobs: [] },
        fetchAttempts: 1,
        viaFallback: false,
      }) as any
    );
    await vi.advanceTimersByTimeAsync(30_000);

    expect(logger.info).toHaveBeenCalledWith(
      expect.stringMatching(
        /^Print-job poll recovered after \d+ failures over \d+m$/
      )
    );

    const callsBefore = tryFetch.mock.calls.length;
    tryFetch.mockRejectedValue(new Error('fetch and curl both failed'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(
      tryFetch.mock.calls
        .slice(callsBefore)
        .filter((call) => !(call[0] as any).suppressFailureLogs).length
    ).toBeGreaterThan(0);
  });

  it('runs network diagnostics once per transport-failure episode', async () => {
    const { logNetDiagnostics, pullClient, tryFetch } = await load();
    tryFetch.mockRejectedValue(
      Object.assign(new Error('fetch and curl both failed'), {
        fetchFailure: { curlOk: false },
      })
    );

    pullClient.initPullClient();
    await vi.advanceTimersByTimeAsync(6 * 60_000);

    expect(tryFetch.mock.calls.length).toBeGreaterThan(50);
    expect(logNetDiagnostics).toHaveBeenCalledTimes(1);
    expect(logNetDiagnostics).toHaveBeenCalledWith(
      'https://backend.test/print-jobs/poll'
    );
  });

  it('skips network diagnostics when the backend answered with an error', async () => {
    const { logNetDiagnostics, pullClient, tryFetch } = await load();
    tryFetch.mockRejectedValue(
      Object.assign(new Error('fetch and curl both failed'), {
        fetchFailure: { curlOk: false, responseStatus: 502 },
      })
    );

    pullClient.initPullClient();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(logNetDiagnostics).not.toHaveBeenCalled();
  });

  it('does not let an auth rejection inflate the next outage count', async () => {
    const { logger, pullClient, tryFetch } = await load();
    tryFetch.mockResolvedValue({
      data: {
        code: 'printJobs.authRejected',
        error: 'invalid venue credentials',
      },
      fetchAttempts: 1,
      viaFallback: false,
    } as any);

    pullClient.initPullClient();
    await vi.advanceTimersByTimeAsync(3 * 60_000);

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0]?.[0]).toMatch(/^Print-job poll rejected/);

    tryFetch.mockRejectedValue(new Error('fetch and curl both failed'));
    await vi.advanceTimersByTimeAsync(65_000);

    // A fresh episode: full dump again, counted from one.
    expect(logger.error).toHaveBeenNthCalledWith(
      2,
      'Print-job poll failed:',
      expect.any(Error)
    );
  });
});
