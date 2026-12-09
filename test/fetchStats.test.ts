import { describe, expect, it, type Mocked, vi } from 'vitest';

// No top-level import/export of its own, so TS would treat this as a global
// script and collide `load` with the other suites.
export {};

vi.mock('../src/modules/logger', () => ({
  __esModule: true,
  default: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

type Http = typeof import('../src/modules/http');
type Logger = typeof import('../src/modules/logger').default;

const load = async () => {
  vi.resetModules();
  const http: Http = await import('../src/modules/http');
  const logger: Logger = (await import('../src/modules/logger')).default;
  return { http, logger: logger as Mocked<Logger> };
};

const URL_A = 'https://backend.test/print-jobs/result';

const connectFail = (code: string) => {
  const err: any = new TypeError('fetch failed');
  err.cause = { code };
  return err;
};

// The endpoints object of the stats line logged at `level`.
const statsLine = (logger: Mocked<Logger>, level: 'info' | 'warn') => {
  const call = logger[level].mock.calls.find((c) => c[1] === 'fetch stats');
  return (call?.[0] as any)?.endpoints;
};

describe('fetch retry policy', () => {
  it('goes straight to curl on a connect timeout instead of retrying fetch', async () => {
    const { http } = await load();
    expect(http.isCheapRetryableFetchError(connectFail('ETIMEDOUT'))).toBe(
      false
    );
    expect(
      http.isCheapRetryableFetchError(connectFail('UND_ERR_CONNECT_TIMEOUT'))
    ).toBe(false);
    expect(http.isCheapRetryableFetchError(connectFail('ECONNRESET'))).toBe(
      true
    );
  });

  it('does not retry an ETIMEDOUT fetch before falling back', async () => {
    const { http } = await load();
    const fetchFn = vi.fn(async () => {
      throw connectFail('ETIMEDOUT');
    });
    const result = await http.tryFetchWithFallback({
      curlFn: async () => 'curl',
      fetchFn,
      fetchRetries: 2,
      method: 'POST',
      shouldRetry: http.isCheapRetryableFetchError,
      url: URL_A,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(result.data).toBe('curl');
  });
});

describe('fetch stats line', () => {
  it('counts each outcome per endpoint and logs a failing window as warn', async () => {
    const { http, logger } = await load();
    const ok = async () => ({ data: 'fetch' });

    await http.tryFetchWithFallback({
      curlFn: async () => 'curl',
      fetchFn: ok,
      method: 'POST',
      url: URL_A,
    });
    let attempts = 0;
    await http.tryFetchWithFallback({
      curlFn: async () => 'curl',
      fetchFn: async () => {
        attempts += 1;

        if (attempts === 1) throw connectFail('ECONNRESET');
        return { data: 'fetch' };
      },
      fetchRetries: 1,
      method: 'POST',
      retryDelayMs: 0,
      url: URL_A,
    });
    await http.tryFetchWithFallback({
      curlFn: async () => 'curl',
      fetchFn: async () => {
        throw connectFail('UND_ERR_CONNECT_TIMEOUT');
      },
      method: 'POST',
      url: URL_A,
    });
    await expect(
      http.tryFetchWithFallback({
        curlFn: async () => {
          throw new Error('curl down');
        },
        fetchFn: async () => {
          throw Object.assign(new Error('HTTP 503'), { responseStatus: 503 });
        },
        method: 'POST',
        url: URL_A,
      })
    ).rejects.toThrow();
    await http.tryFetchWithFallback({
      curlFirst: true,
      curlFn: async () => 'curl',
      fetchFn: ok,
      method: 'POST',
      url: URL_A,
    });

    http.flushFetchStats();

    expect(statsLine(logger, 'info')).toBeUndefined();
    expect(statsLine(logger, 'warn')).toEqual({
      'POST backend.test/print-jobs/result': {
        curlOnly: 1,
        curlRecovered: 1,
        failed: 1,
        fetchErrors: {
          ECONNRESET: 1,
          HTTP_503: 1,
          UND_ERR_CONNECT_TIMEOUT: 1,
        },
        fetchOk: 1,
        fetchOkAfterRetry: 1,
      },
    });
    http.resetFetchStatsForTests();
  });

  it('logs a clean window as info, and nothing when there was no traffic', async () => {
    const { http, logger } = await load();
    await http.tryFetchWithFallback({
      curlFn: async () => 'curl',
      fetchFn: async () => ({ data: 'fetch' }),
      method: 'GET',
      url: 'https://api.github.com/repos/x/releases/latest?q=1',
    });

    http.flushFetchStats();
    expect(statsLine(logger, 'warn')).toBeUndefined();
    expect(statsLine(logger, 'info')).toEqual({
      'GET api.github.com/repos/x/releases/latest': expect.objectContaining({
        fetchErrors: {},
        fetchOk: 1,
      }),
    });

    logger.info.mockClear();
    http.flushFetchStats();
    expect(logger.info).not.toHaveBeenCalled();
    http.resetFetchStatsForTests();
  });

  it('flushes on its own every window', async () => {
    vi.useFakeTimers();
    try {
      const { http, logger } = await load();
      await http.tryFetchWithFallback({
        curlFn: async () => 'curl',
        fetchFn: async () => ({ data: 'fetch' }),
        method: 'POST',
        url: URL_A,
      });
      vi.advanceTimersByTime(http.FETCH_STATS_INTERVAL_MS);
      expect(statsLine(logger, 'info')).toBeDefined();
      http.resetFetchStatsForTests();
    } finally {
      vi.useRealTimers();
    }
  });

  it('folds open-ended paths into their host past the endpoint cap', async () => {
    const { http, logger } = await load();
    for (let i = 0; i < 30; i++) {
      await http.tryFetchWithFallback({
        curlFn: async () => Buffer.alloc(0),
        fetchFn: async () => ({ data: Buffer.alloc(0) }),
        method: 'GET',
        url: `https://cdn.test/img-${i}.png`,
      });
    }
    http.flushFetchStats();
    const endpoints = statsLine(logger, 'info');
    expect(Object.keys(endpoints)).toHaveLength(26);
    expect(endpoints['GET cdn.test/*'].fetchOk).toBe(5);
    http.resetFetchStatsForTests();
  });
});

describe('networkDown on a failure curl could not rescue', () => {
  const abortError = () =>
    Object.assign(new Error('This operation was aborted'), {
      name: 'AbortError',
    });

  const failBoth = async (fetchErr: unknown, curlErr: unknown) => {
    const { http } = await load();
    const err: any = await http
      .tryFetchWithFallback({
        curlFn: async () => {
          throw curlErr;
        },
        fetchFn: async () => {
          throw fetchErr;
        },
        method: 'POST',
        suppressFailureLogs: true,
        url: URL_A,
      })
      .catch((e) => e);
    http.resetFetchStatsForTests();
    return err.fetchFailure;
  };

  it('reads curl exit 6/7 when the aborted fetch carries no code', async () => {
    for (const code of [6, 7]) {
      const failure = await failBoth(
        abortError(),
        Object.assign(new Error('Command failed: curl'), { code })
      );
      expect(failure.networkDown).toBe(true);
    }
  });

  it('stays false on a curl timeout or an HTTP answer', async () => {
    const timedOut = await failBoth(
      abortError(),
      Object.assign(new Error('Command failed: curl'), { code: 28 })
    );
    expect(timedOut.networkDown).toBe(false);

    const answered = await failBoth(
      Object.assign(new Error('HTTP 502 Bad Gateway'), { responseStatus: 502 }),
      Object.assign(new Error('Command failed: curl'), { code: 6 })
    );
    expect(answered.networkDown).toBe(false);
  });
});
