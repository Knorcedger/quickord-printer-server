import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/modules/logger', () => ({
  __esModule: true,
  default: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const state = vi.hoisted(() => ({
  queries: [] as string[],
  reply: (_query: string): unknown => ({}),
  secret: 'venue-secret',
}));

vi.mock('../src/modules/psIdentity', () => ({
  getVenueId: () => 'venue-1',
  getWsSecret: () => state.secret,
}));

vi.mock('../src/modules/http', () => ({
  __esModule: true,
  curlExecJson: vi.fn(),
  httpStatusError: vi.fn(),
  tryFetchWithFallback: async ({
    fetchFn,
  }: {
    fetchFn: () => Promise<{ data: unknown }>;
  }) => ({ ...(await fetchFn()), fetchAttempts: 1, viaFallback: false }),
  withTempJsonPayload: vi.fn(),
}));

import {
  registerPrinterServerIp,
  RegistrationRejectedError,
} from '../src/modules/api';

const ok = {
  data: { updatePrinterServerIp: { ip: '192.168.1.50', status: 'ok' } },
};

describe('registerPrinterServerIp secret', () => {
  beforeEach(() => {
    state.queries = [];
    state.secret = 'venue-secret';
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      const { query } = JSON.parse(init.body);
      state.queries.push(query);
      return { json: async () => state.reply(query), ok: true };
    });
  });

  it('sends the wsSecret with the address', async () => {
    state.reply = () => ok;

    expect(
      await registerPrinterServerIp('venue-1', {
        ip: '192.168.1.50',
        quiet: true,
      })
    ).toBe(true);
    expect(state.queries).toHaveLength(1);
    expect(state.queries[0]).toContain('secret: "venue-secret"');
  });

  it('asks again without it when the backend does not know the argument yet', async () => {
    state.reply = (query) =>
      query.includes('secret')
        ? {
            errors: [
              {
                message:
                  'Unknown argument "secret" on field "Mutation.updatePrinterServerIp".',
              },
            ],
          }
        : ok;

    expect(
      await registerPrinterServerIp('venue-1', {
        ip: '192.168.1.50',
        quiet: true,
      })
    ).toBe(true);
    expect(state.queries).toHaveLength(2);
    expect(state.queries[1]).not.toContain('secret');
  });

  it('reports a venue the backend does not have as a rejection, after the legacy retry', async () => {
    state.reply = (query) => ({
      errors: [
        {
          message: query.includes('secret')
            ? 'Unknown argument "secret" on field "Mutation.updatePrinterServerIp".'
            : 'updatePrinterServerIp.venueNotFound',
        },
      ],
    });

    const err = await registerPrinterServerIp('venue-1', {
      ip: '192.168.1.50',
      quiet: true,
    }).catch((e: unknown) => e);

    expect(state.queries).toHaveLength(2);
    expect(err).toBeInstanceOf(RegistrationRejectedError);
    expect((err as RegistrationRejectedError).code).toBe(
      'updatePrinterServerIp.venueNotFound'
    );
    expect((err as Error).message).not.toContain('venue-secret');
  });

  it('omits it before the server has one', async () => {
    state.secret = '';
    state.reply = () => ok;

    await registerPrinterServerIp('venue-1', {
      ip: '192.168.1.50',
      quiet: true,
    });
    expect(state.queries[0]).not.toContain('secret');
  });
});
