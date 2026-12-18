/**
 * Why a new build did not serve, for the incident. Pure, so it can be tested
 * off Windows. Event ids and file names are matched, never localized text.
 */

export interface StartFailure {
  /** When the new build was launched and when we gave up on it (epoch ms). */
  from: number;
  /** Did the exe stay up at all? */
  started: boolean;
  to: number;
  /** WinSW's own start error, e.g. an application control policy block. */
  winsw?: string;
}

const EVENT_MEANING: Record<number, string> = {
  1000: 'it crashed (Application Error',
  1116: 'Microsoft Defender flagged it (Defender',
  1117: 'Microsoft Defender acted on it (Defender',
  3033: 'Windows blocked an unsigned file (CodeIntegrity',
  3077: 'Smart App Control or a code policy blocked it (CodeIntegrity',
  3118: 'Smart App Control blocked it (CodeIntegrity',
};

// Printed last, so a query that failed is not read as "no events".
const DONE = 'events-read';

/** Ids of the block/crash events that name our exe within the launch window. */
export function startFailureEventsCmd(
  { from, to }: StartFailure,
  now = Date.now()
): string {
  const since = Math.ceil((now - from) / 1000) + 5;
  const until = Math.max(0, Math.floor((now - to) / 1000));
  const script = [
    '$now = Get-Date',
    `$from = $now.AddSeconds(-${since})`,
    `$to = $now.AddSeconds(-${until})`,
    "@(@{LogName='Microsoft-Windows-CodeIntegrity/Operational';Id=3033,3077,3118}," +
      "@{LogName='Microsoft-Windows-Windows Defender/Operational';Id=1116,1117}," +
      "@{LogName='Application';ProviderName='Application Error';Id=1000})" +
      ' | ForEach-Object { $_.StartTime = $from; $_.EndTime = $to; Get-WinEvent -FilterHashtable $_ -ErrorAction SilentlyContinue }' +
      " | Where-Object { $_.ToXml() -match 'printerServer\\.exe' }" +
      ' | ForEach-Object { $_.Id }',
    `'${DONE}'`,
  ].join('; ');
  return `powershell -NoProfile -NonInteractive -Command "${script}"`;
}

export function describeStartFailure(
  { started, winsw }: StartFailure,
  eventsOutput: string
): string {
  const what = started
    ? 'the new build started but never answered'
    : 'the new build did not start, or exited at once';
  const lines = eventsOutput.split(/\r?\n/).map((line) => line.trim());
  const causes = [...new Set(lines)]
    .filter((line) => /^\d+$/.test(line) && EVENT_MEANING[Number(line)])
    .map((id) => `${EVENT_MEANING[Number(id)]} event ${id})`);

  if (winsw) causes.push(`WinSW said "${winsw}"`);

  if (causes.length) return `${what}: ${causes.join(', ')}`;
  return lines.includes(DONE)
    ? `${what}: no Windows block or crash event found`
    : `${what}: the Windows events could not be read`;
}

/**
 * WinSW 2 writes its log in the ANSI code page (1253 on a Greek Windows), so
 * text that is not valid UTF-8 is read in that page.
 */
export function decodeLog(log: Buffer, ansiCodePage?: number): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(log);
  } catch {
    // Not UTF-8.
  }
  try {
    if (ansiCodePage)
      return new TextDecoder(`windows-${ansiCodePage}`).decode(log);
  } catch {
    // A code page this Node build has no table for.
  }
  return log.toString('latin1');
}

// `2026-12-16 21:47:08,425 ERROR - Failed to start service.`, in local time.
const WINSW_ENTRY =
  /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d),(\d{3}) (\w+)\s+- (.*)$/;
const WINSW_ERROR_MAX = 300;

/**
 * The last ERROR WinSW logged since `since` (epoch ms), with the exception on
 * the line after it. The message stays as Windows wrote it, in any language.
 */
export function winswStartError(log: string, since: number): null | string {
  const lines = log.split(/\r?\n/);
  let found = '';
  lines.forEach((line, index) => {
    const [, date, time, ms, level, message = ''] =
      WINSW_ENTRY.exec(line) ?? [];

    if (level !== 'ERROR') return;
    // No zone suffix: parsed as local time, which is what WinSW writes.
    const at = new Date(`${date}T${time}.${ms}`).getTime();

    // Slack for the two clocks rounding differently.
    if (at < since - 2_000) return;
    const next = lines[index + 1]?.trim() ?? '';
    const exception = WINSW_ENTRY.test(next)
      ? ''
      : next.replace(/^System\.(?:\w+\.)*/, '');
    found = [message.trim().replace(/\.$/, ''), exception]
      .filter(Boolean)
      .join(': ');
  });

  if (!found) return null;
  // Paths reveal the user folder, and the Slack alert skips any line with
  // "admin" in it.
  const clean = found
    .replace(/[A-Za-z]:\\[^\s"']*\\([^\s"'\\]+)/g, '$1')
    .replace(/admin/gi, 'adm-n')
    .replace(/\s+/g, ' ');
  return clean.length > WINSW_ERROR_MAX
    ? `${clean.slice(0, WINSW_ERROR_MAX)}…`
    : clean;
}
