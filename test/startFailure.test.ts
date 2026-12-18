import { describe, expect, it } from 'vitest';

import {
  decodeLog,
  describeStartFailure,
  startFailureEventsCmd,
  winswStartError,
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

// From the venue whose release Smart App Control blocked, 2026-12-16.
const BLOCKED = 'Μια πολιτική ελέγχου εφαρμογής έχει αποκλείσει αυτό το αρχείο';
const WRAPPER_LOG = [
  '2026-12-16 21:40:01,000 ERROR - Failed to start service.',
  'System.ComponentModel.Win32Exception (0x80004005): an older failure',
  '2026-12-16 21:46:58,245 DEBUG - Starting WinSW in service mode',
  '2026-12-16 21:46:58,274 INFO  - Starting printerServer.exe',
  '2026-12-16 21:47:08,425 ERROR - Failed to start service.',
  `System.ComponentModel.Win32Exception (0x80004005): ${BLOCKED}`,
  '   σε System.Diagnostics.Process.StartWithCreateProcess(ProcessStartInfo startInfo)',
  '   σε WinSW.WrapperService.OnStart(String[] args)',
  '',
].join('\r\n');
// Local time, like the log.
const LAUNCHED = new Date('2026-12-16T21:46:57.000').getTime();

describe('WinSW start error', () => {
  it('reads the block from the WinSW log, in the language Windows wrote it', () => {
    expect(winswStartError(WRAPPER_LOG, LAUNCHED)).toBe(
      `Failed to start service: Win32Exception (0x80004005): ${BLOCKED}`
    );
  });

  it('ignores errors from before the launch', () => {
    expect(
      winswStartError(WRAPPER_LOG, new Date('2026-12-16T21:50:00').getTime())
    ).toBeNull();
    expect(
      winswStartError(
        WRAPPER_LOG.split('\r\n').slice(0, 4).join('\r\n'),
        LAUNCHED - 3_600_000
      )
    ).toBe(
      'Failed to start service: Win32Exception (0x80004005): an older failure'
    );
  });

  it('keeps an error without an exception line', () => {
    const log =
      '2026-12-16 21:47:08,425 ERROR - Failed to start service.\r\n2026-12-16 21:47:09,000 INFO  - next\r\n';
    expect(winswStartError(log, LAUNCHED)).toBe('Failed to start service');
  });

  it('drops folders and the word that mutes the Slack alert', () => {
    const log = [
      '2026-12-16 21:47:08,425 ERROR - Failed to start service.',
      'System.IO.FileNotFoundException: C:\\Users\\Admin\\quickord\\builds\\printerServer.exe not found; ask an administrator',
    ].join('\n');
    const error = winswStartError(log, LAUNCHED);
    expect(error).toBe(
      'Failed to start service: FileNotFoundException: printerServer.exe not found; ask an adm-nistrator'
    );
    expect(error).not.toMatch(/admin|Users/i);
  });

  it('caps a long message', () => {
    const log = `2026-12-16 21:47:08,425 ERROR - ${'x'.repeat(1_000)}`;
    expect(winswStartError(log, LAUNCHED)).toHaveLength(301);
  });

  it('goes into the incident next to the events', () => {
    expect(
      describeStartFailure(
        {
          ...failure,
          winsw:
            'Failed to start service: Win32Exception (0x80004005): blocked',
        },
        '3077\nevents-read'
      )
    ).toBe(
      'the new build did not start, or exited at once: Smart App Control or a code policy blocked it (CodeIntegrity event 3077), WinSW said "Failed to start service: Win32Exception (0x80004005): blocked"'
    );
    expect(
      describeStartFailure({ ...failure, winsw: 'Failed to start service' }, '')
    ).toBe(
      'the new build did not start, or exited at once: WinSW said "Failed to start service"'
    );
  });
});

describe('decodeLog', () => {
  it('reads UTF-8 as UTF-8', () => {
    expect(decodeLog(Buffer.from(BLOCKED, 'utf-8'), 1253)).toBe(BLOCKED);
  });

  it('reads anything else in the ANSI code page', () => {
    // "Μια αρχείο" in windows-1253.
    const ansi = Buffer.from([
      0xcc, 0xe9, 0xe1, 0x20, 0xe1, 0xf1, 0xf7, 0xe5, 0xdf, 0xef,
    ]);
    expect(decodeLog(ansi, 1253)).toBe('Μια αρχείο');
  });

  it('never throws on a code page it does not know', () => {
    expect(decodeLog(Buffer.from([0xcc, 0x41]), 99_999)).toBe('ÌA');
    expect(decodeLog(Buffer.from([0xcc, 0x41]))).toBe('ÌA');
  });
});
