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
  { started }: StartFailure,
  eventsOutput: string
): string {
  const what = started
    ? 'the new build started but never answered'
    : 'the new build did not start, or exited at once';
  const lines = eventsOutput.split(/\r?\n/).map((line) => line.trim());
  const causes = [...new Set(lines)]
    .filter((line) => /^\d+$/.test(line) && EVENT_MEANING[Number(line)])
    .map((id) => `${EVENT_MEANING[Number(id)]} event ${id})`);

  if (causes.length) return `${what}: ${causes.join(', ')}`;
  return lines.includes(DONE)
    ? `${what}: no Windows block or crash event found`
    : `${what}: the Windows events could not be read`;
}
