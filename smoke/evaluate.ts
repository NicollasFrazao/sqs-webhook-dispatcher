// The verdict of a smoke run, apart from AWS so it is unit-tested: `smoke/run.ts` collects what it
// sees on the deployed stacks, and the functions here decide whether each check passed.

const HTTP_UNAUTHORIZED = 401;
const ALARM_STATE = 'ALARM';
const GAVE_UP_PREFIX = 'gave up after';
const GONE_REASON = 'HTTP 410';
/** The redrive policy fires this many receives after the function's own retry budget (`infra/stack.ts`). */
const REDRIVE_MARGIN = 2;
const STATUS_LABEL_WIDTH = 6;

/** The receiver paths a smoke run sends one job to, each leading to a different outcome. */
export const SMOKE_PATHS = [
  '/ok',
  '/flaky',
  '/gone',
] as const;

/** One of {@link SMOKE_PATHS}. */
export type SmokePath = (typeof SMOKE_PATHS)[number];

/** One item of the receiver's deliveries table: a delivery attempt whose signature verified. */
export interface ReceiverRecord {
  /** Value of `X-Webhook-Id`, the job's `delivery_id`. */
  readonly deliveryId: string;
  /** Value of `X-Webhook-Attempt`, starting at 1. */
  readonly attempt: number;
}

/** A message read from the dead-letter queue, with the attributes the dispatcher sets. */
export interface DeadLetterMessage {
  /** The job as it was enqueued, from which the delivery id is read. */
  readonly body: string;
  /** The `reason` attribute; absent on a message the redrive policy moved. */
  readonly reason?: string | undefined;
  /** The `attempts` attribute, the attempt that gave up. */
  readonly attempts?: number | undefined;
}

/** Everything a smoke run has seen so far on the deployed stacks. */
export interface SmokeObservations {
  /** The `maxAttempts` the smoke stack was deployed with. */
  readonly maxAttempts: number;
  /** The `delivery_id` of the job sent to each path. */
  readonly deliveryIds: Readonly<Record<SmokePath, string>>;
  /** Every item of the deliveries table for those delivery ids. */
  readonly records: readonly ReceiverRecord[];
  /** Every distinct message seen on the dead-letter queue. */
  readonly deadLetters: readonly DeadLetterMessage[];
  /** The status the receiver answered to a direct unsigned POST; absent when the request failed. */
  readonly unsignedStatus?: number | undefined;
  /** Every state `DeadLettersAlarm` has been in since the run started. */
  readonly alarmStates: readonly string[];
  /** The delivery queue's `RedrivePolicy` attribute, a JSON string; absent when it is not set. */
  readonly redrivePolicy?: string | undefined;
}

/** Whether a check passed, failed, or is still waiting for something to happen. */
type CheckStatus = 'passed' | 'failed' | 'pending';

/** The verdict of one check, with what was seen. */
interface CheckResult {
  readonly name: string;
  readonly status: CheckStatus;
  /** One sentence fragment saying what was seen, such as `one verified delivery, nothing dead-lettered`. */
  readonly detail: string;
}

/** The verdict of a smoke run: one result per check and the overall outcome. */
export interface SmokeReport {
  /** `failed` when any check failed, else `pending` when any is still waiting, else `passed`. */
  readonly outcome: CheckStatus;
  readonly checks: readonly CheckResult[];
}

/** Options of {@link evaluate}. */
interface EvaluateOptions {
  /** Whether the run has timed out, which turns every pending check into a failed one. */
  readonly isFinal: boolean;
}

/** Reads a JSON object, or `undefined` when the text is not one. */
function parseObject(text: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const value: unknown = JSON.parse(text);

    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

/** Builds a check result. */
function result(
  name: string,
  status: CheckStatus,
  detail: string,
): CheckResult {
  return {
    name,
    status,
    detail,
  };
}

/** Lists the recorded attempts of the job sent to `path`, in rising order. */
function attemptsOf(
  observations: SmokeObservations,
  path: SmokePath,
): number[] {
  const deliveryId = observations.deliveryIds[path];

  return observations.records
    .filter(record => record.deliveryId === deliveryId)
    .map(record => record.attempt)
    .sort((
      left,
      right,
    ) => left - right);
}

/** Lists the dead-letter messages of the job sent to `path`, matched on the body's `delivery_id`. */
function deadLettersOf(
  observations: SmokeObservations,
  path: SmokePath,
): DeadLetterMessage[] {
  const deliveryId = observations.deliveryIds[path];

  return observations.deadLetters.filter(message => parseObject(message.body)?.delivery_id === deliveryId);
}

/** Describes a dead-letter message for a report, such as `reason "HTTP 410" after 1 attempt(s)`. */
function describeDeadLetter(message: DeadLetterMessage): string {
  const reason = message.reason === undefined ? 'no reason' : `reason "${message.reason}"`;
  const attempts = message.attempts === undefined ? '' : ` after ${message.attempts} attempt(s)`;

  return `${reason}${attempts}`;
}

/** Tells whether the attempts are exactly 1, 2, … with none missing or repeated. */
function isRising(attempts: readonly number[]): boolean {
  return attempts.every((
    attempt,
    index,
  ) => attempt === index + 1);
}

/** Checks `/ok`: exactly one verified delivery and nothing dead-lettered. */
function checkOk(observations: SmokeObservations): CheckResult {
  const name = '/ok';

  const attempts = attemptsOf(
    observations,
    name,
  );

  const [deadLetter] = deadLettersOf(
    observations,
    name,
  );

  if (deadLetter !== undefined) {
    return result(
      name,
      'failed',
      `dead-lettered with ${describeDeadLetter(deadLetter)}`,
    );
  }

  if (attempts.length > 1) {
    return result(
      name,
      'failed',
      `${attempts.length} deliveries recorded, expected exactly one`,
    );
  }

  return attempts.length === 1
    ? result(
        name,
        'passed',
        'one verified delivery, nothing dead-lettered',
      )
    : result(
        name,
        'pending',
        'no delivery recorded',
      );
}

/** Checks `/flaky`: `maxAttempts` verified deliveries, attempts 1 to `maxAttempts`, then given up. */
function checkFlaky(observations: SmokeObservations): CheckResult {
  const name = '/flaky';
  const expected = observations.maxAttempts;

  const attempts = attemptsOf(
    observations,
    name,
  );

  const deadLetters = deadLettersOf(
    observations,
    name,
  );

  const [deadLetter] = deadLetters;

  if (
    attempts.length > expected
    || !isRising(attempts)
  ) {
    return result(
      name,
      'failed',
      `attempts recorded: [${attempts.join(', ')}], expected 1 to ${expected}`,
    );
  }

  if (deadLetter === undefined) {
    return result(
      name,
      'pending',
      `${attempts.length} of ${expected} attempts recorded, not dead-lettered yet`,
    );
  }

  if (deadLetters.length > 1) {
    return result(
      name,
      'failed',
      `dead-lettered ${deadLetters.length} times, expected once`,
    );
  }

  if (!deadLetter.reason?.startsWith(GAVE_UP_PREFIX)) {
    return result(
      name,
      'failed',
      `dead-lettered with ${describeDeadLetter(deadLetter)}, expected a reason starting with "${GAVE_UP_PREFIX}"`,
    );
  }

  return attempts.length === expected
    ? result(
        name,
        'passed',
        `attempts 1 to ${expected} verified, then dead-lettered with ${describeDeadLetter(deadLetter)}`,
      )
    : result(
        name,
        'failed',
        `dead-lettered after ${attempts.length} recorded attempt(s), expected ${expected}`,
      );
}

/** Checks `/gone`: one verified delivery, not retried, dead-lettered with `HTTP 410`. */
function checkGone(observations: SmokeObservations): CheckResult {
  const name = '/gone';

  const attempts = attemptsOf(
    observations,
    name,
  );

  const deadLetters = deadLettersOf(
    observations,
    name,
  );

  const [deadLetter] = deadLetters;

  if (attempts.length > 1) {
    return result(
      name,
      'failed',
      `retried: ${attempts.length} deliveries recorded, expected exactly one`,
    );
  }

  if (deadLetter === undefined) {
    return result(
      name,
      'pending',
      `${attempts.length} delivery recorded, not dead-lettered yet`,
    );
  }

  if (deadLetters.length > 1) {
    return result(
      name,
      'failed',
      `dead-lettered ${deadLetters.length} times, expected once`,
    );
  }

  if (deadLetter.reason !== GONE_REASON) {
    return result(
      name,
      'failed',
      `dead-lettered with ${describeDeadLetter(deadLetter)}, expected reason "${GONE_REASON}"`,
    );
  }

  return attempts.length === 1
    ? result(
        name,
        'passed',
        `one verified delivery, then dead-lettered with ${describeDeadLetter(deadLetter)}`,
      )
    : result(
        name,
        'failed',
        'dead-lettered without a verified delivery',
      );
}

/** Checks that the receiver refused a direct unsigned POST with 401. */
function checkUnsigned(observations: SmokeObservations): CheckResult {
  const name = 'unsigned request';
  const status = observations.unsignedStatus;

  if (status === undefined) {
    return result(
      name,
      'failed',
      'the request got no answer',
    );
  }

  return status === HTTP_UNAUTHORIZED
    ? result(
        name,
        'passed',
        `refused with ${status}`,
      )
    : result(
        name,
        'failed',
        `answered ${status}, expected ${HTTP_UNAUTHORIZED}`,
      );
}

/** Checks that `DeadLettersAlarm` reached `ALARM`. */
function checkAlarm(observations: SmokeObservations): CheckResult {
  const name = 'DeadLettersAlarm';
  const seen = observations.alarmStates.length === 0 ? 'none' : [...new Set(observations.alarmStates)].join(', ');

  return observations.alarmStates.includes(ALARM_STATE)
    ? result(
        name,
        'passed',
        `reached ${ALARM_STATE}`,
      )
    : result(
        name,
        'pending',
        `not in ${ALARM_STATE} yet, states seen: ${seen}`,
      );
}

/** Checks that the deployed redrive policy's `maxReceiveCount` is `maxAttempts + 2`. */
function checkRedrivePolicy(observations: SmokeObservations): CheckResult {
  const name = 'redrive policy';
  const expected = observations.maxAttempts + REDRIVE_MARGIN;

  const policy = observations.redrivePolicy === undefined
    ? undefined
    : parseObject(observations.redrivePolicy);

  const maxReceiveCount = Number(policy?.maxReceiveCount);

  if (Number.isNaN(maxReceiveCount)) {
    return result(
      name,
      'failed',
      'the delivery queue has no readable redrive policy',
    );
  }

  return maxReceiveCount === expected
    ? result(
        name,
        'passed',
        `maxReceiveCount is ${expected} (maxAttempts + ${REDRIVE_MARGIN})`,
      )
    : result(
        name,
        'failed',
        `maxReceiveCount is ${maxReceiveCount}, expected ${expected} (maxAttempts + ${REDRIVE_MARGIN})`,
      );
}

/**
 * Decides each check of a smoke run from what the run has seen.
 *
 * @remarks
 * A check that is waiting for something that may still happen, such as the dead-letter message of
 * `/flaky` or the alarm, is `pending`; the run keeps polling while any check is. With
 * `isFinal: true`, after the timeout, a pending check is reported as failed, its detail prefixed with
 * `timed out: `. A check that already failed stays failed: polling longer cannot undo a duplicate
 * delivery.
 *
 * @param observations - What the run has collected from the table, the queues and the alarm.
 * @param options - Whether the run has timed out.
 *
 * @returns One result per check, in a fixed order, and the overall outcome.
 */
export function evaluate(
  observations: SmokeObservations,
  options: EvaluateOptions,
): SmokeReport {
  const checks = [
    checkOk(observations),
    checkFlaky(observations),
    checkGone(observations),
    checkUnsigned(observations),
    checkAlarm(observations),
    checkRedrivePolicy(observations),
  ].map(check => options.isFinal && check.status === 'pending'
    ? result(
        check.name,
        'failed',
        `timed out: ${check.detail}`,
      )
    : check);

  const statuses = checks.map(check => check.status);

  if (statuses.includes('failed')) {
    return {
      outcome: 'failed',
      checks,
    };
  }

  return {
    outcome: statuses.includes('pending') ? 'pending' : 'passed',
    checks,
  };
}

/** Tells whether no check of the report is still pending, so polling longer would change nothing. */
export function isSettled(report: SmokeReport): boolean {
  return report.checks.every(check => check.status !== 'pending');
}

/**
 * Writes a report as plain text for the terminal, one line per check and the outcome last.
 *
 * @example
 * ```text
 * PASS  /ok                one verified delivery, nothing dead-lettered
 * ...
 * Outcome: passed
 * ```
 */
export function formatReport(report: SmokeReport): string {
  const nameWidth = Math.max(...report.checks.map(check => check.name.length));

  const lines = report.checks.map(check => [
    {
      passed: 'PASS',
      failed: 'FAIL',
      pending: 'WAIT',
    }[check.status].padEnd(STATUS_LABEL_WIDTH),
    check.name.padEnd(nameWidth + 2),
    check.detail,
  ].join(''));

  return [
    ...lines,
    `Outcome: ${report.outcome}`,
  ].join('\n');
}

/**
 * Lists the states an alarm moved to, from the `HistoryData` of its `StateUpdate` history items.
 *
 * @remarks
 * Each item is the JSON CloudWatch writes, `{"oldState":{"stateValue":"OK",...},"newState":{"stateValue":"ALARM",...}}`.
 * An item that is not such JSON is skipped.
 *
 * @param historyData - The `HistoryData` of each history item, in any order.
 */
export function alarmStatesFromHistory(historyData: readonly string[]): string[] {
  return historyData.flatMap((data) => {
    const newState = parseObject(data)?.newState;

    const stateValue = typeof newState === 'object' && newState !== null
      ? (newState as Readonly<Record<string, unknown>>).stateValue
      : undefined;

    return typeof stateValue === 'string' ? [stateValue] : [];
  });
}
