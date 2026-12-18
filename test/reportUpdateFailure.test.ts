import { beforeEach, describe, expect, it, vi } from 'vitest';
import nconf from 'nconf';

const curlExecJson = vi.fn();
const payloads: { query: string }[] = [];
vi.mock('../src/modules/http', () => ({
  CURL_CONNECT_TIMEOUT_S: 1,
  curlExecJson: (cmd: string) => curlExecJson(cmd),
  withTempJsonPayload: (
    payload: { query: string },
    fn: (file: string) => unknown
  ) => {
    payloads.push(payload);
    return fn('payload.json');
  },
}));

import { reportUpdateFailure } from '../src/modules/api';

const FAILURE = { outcome: 'rolled back.', venueId: 'v1', version: 'v2' };

describe('reportUpdateFailure', () => {
  beforeEach(() => {
    nconf.set('QUICKORD_API_URL', 'http://localhost/graphql');
    payloads.length = 0;
    curlExecJson.mockReset();
  });

  it('raises a Problem incident naming the venue and release', async () => {
    curlExecJson.mockResolvedValue({ data: { addError: { _id: '1' } } });

    await reportUpdateFailure(FAILURE, 1);

    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.query).toContain(
      'Problem: printer-server update to v2 failed for venue v1: rolled back.'
    );
    // The Slack alert drops lines with this word.
    expect(payloads[0]?.query).not.toMatch(/admin/i);
  });

  it('retries, also when the backend answers with errors', async () => {
    curlExecJson
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ errors: [{ message: 'nope' }] })
      .mockResolvedValueOnce({ data: {} });

    await reportUpdateFailure(FAILURE, 1);
    expect(curlExecJson).toHaveBeenCalledTimes(3);
  });

  it('gives up after three attempts', async () => {
    curlExecJson.mockRejectedValue(new Error('offline'));

    await expect(reportUpdateFailure(FAILURE, 1)).rejects.toThrow('offline');
    expect(curlExecJson).toHaveBeenCalledTimes(3);
  });
});
