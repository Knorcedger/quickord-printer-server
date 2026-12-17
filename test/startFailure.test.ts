import { describe, expect, it } from 'vitest';

import {
  describeStartFailure,
  startFailureEventsCmd,
} from '../src/autoupdate/startFailure';

const failure = { from: 100_000, started: false, to: 160_000 };

describe('start failure cause', () => {
  it('names the block when Windows logged one', () => {
    expect(
      describeStartFailure(failure, '3077\r\n3077\r\n3118\r\nevents-read\r\n')
    ).toBe(
      'the new build did not start, or exited at once: Smart App Control or a code policy blocked it (CodeIntegrity event 3077), Smart App Control blocked it (CodeIntegrity event 3118)'
    );
  });

  it('tells a build that started but never answered', () => {
    expect(
      describeStartFailure({ ...failure, started: true }, '1000\nevents-read')
    ).toBe(
      'the new build started but never answered: it crashed (Application Error event 1000)'
    );
  });

  it('does not read a failed query as no events', () => {
    expect(describeStartFailure(failure, 'events-read')).toContain(
      'no Windows block or crash event found'
    );
    expect(describeStartFailure(failure, '\n')).toContain(
      'the Windows events could not be read'
    );
  });

  it('never uses the word that mutes the Slack alert', () => {
    const all = '1000\n1116\n1117\n3033\n3077\n3118\nevents-read';
    expect(describeStartFailure(failure, all)).not.toMatch(/admin/i);
  });

  it('looks only at the launch window of the new build', () => {
    const cmd = startFailureEventsCmd(failure, 200_000);
    expect(cmd).toContain('$from = $now.AddSeconds(-105)');
    expect(cmd).toContain('$to = $now.AddSeconds(-40)');
    // The script travels inside one pair of double quotes.
    expect(cmd.match(/"/g)).toHaveLength(2);
  });
});
