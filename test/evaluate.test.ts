import { describe, expect, it } from 'vitest';

import {
  alarmStatesFromHistory,
  type DeadLetterMessage,
  evaluate,
  formatReport,
  isSettled,
  type ReceiverRecord,
  type SmokeObservations,
} from '../smoke/evaluate.js';

const ids = {
  '/ok': 'ok-id',
  '/flaky': 'flaky-id',
  '/gone': 'gone-id',
};

/** A record of the receiver's table. */
function record(
  deliveryId: string,
  attempt = 1,
): ReceiverRecord {
  return {
    deliveryId,
    attempt,
  };
}

/** A dead-letter message for `deliveryId`, as the dispatcher sends it. */
function deadLetter(
  deliveryId: string,
  reason: string | undefined,
  attempts = 1,
): DeadLetterMessage {
  return {
    body: JSON.stringify({
      delivery_id: deliveryId,
      url: 'https://receiver.example/path',
    }),
    reason,
    attempts,
  };
}

/** What a run that went right sees, with `overrides` on top. */
function observations(overrides: Partial<SmokeObservations> = {}): SmokeObservations {
  return {
    maxAttempts: 2,
    deliveryIds: ids,
    records: [
      record('ok-id'),
      record(
        'flaky-id',
        1,
      ),
      record(
        'flaky-id',
        2,
      ),
      record('gone-id'),
    ],
    deadLetters: [
      deadLetter(
        'flaky-id',
        'gave up after 2 attempts, last: HTTP 503',
        2,
      ),
      deadLetter(
        'gone-id',
        'HTTP 410',
      ),
    ],
    unsignedStatus: 401,
    alarmStates: [
      'OK',
      'ALARM',
    ],
    redrivePolicy: '{"deadLetterTargetArn":"arn:aws:sqs:us-east-1:123456789012:dlq","maxReceiveCount":4}',
    ...overrides,
  };
}

/** The result of the check named `name`. */
function check(
  name: string,
  overrides: Partial<SmokeObservations> = {},
  isFinal = false,
) {
  return evaluate(
    observations(overrides),
    { isFinal },
  ).checks.find(result => result.name === name);
}

describe('evaluate', () => {
  it('passes every check of a run that went right', () => {
    const report = evaluate(
      observations(),
      { isFinal: true },
    );

    expect(report).toEqual({
      outcome: 'passed',
      checks: [
        {
          name: '/ok',
          status: 'passed',
          detail: 'one verified delivery, nothing dead-lettered',
        },
        {
          name: '/flaky',
          status: 'passed',
          detail: 'attempts 1 to 2 verified, then dead-lettered with reason "gave up after 2 attempts, last: HTTP 503" after 2 attempt(s)',
        },
        {
          name: '/gone',
          status: 'passed',
          detail: 'one verified delivery, then dead-lettered with reason "HTTP 410" after 1 attempt(s)',
        },
        {
          name: 'unsigned request',
          status: 'passed',
          detail: 'refused with 401',
        },
        {
          name: 'DeadLettersAlarm',
          status: 'passed',
          detail: 'reached ALARM',
        },
        {
          name: 'redrive policy',
          status: 'passed',
          detail: 'maxReceiveCount is 4 (maxAttempts + 2)',
        },
      ],
    });
  });

  it('fails /ok on a duplicate delivery', () => {
    const result = check(
      '/ok',
      {
        records: [
          record(
            'ok-id',
            1,
          ),
          record(
            'ok-id',
            2,
          ),
        ],
      },
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: '2 deliveries recorded, expected exactly one',
    });
  });

  it('fails /ok when it was dead-lettered', () => {
    const result = check(
      '/ok',
      {
        deadLetters: [deadLetter(
          'ok-id',
          'HTTP 404',
        )],
      },
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: 'dead-lettered with reason "HTTP 404" after 1 attempt(s)',
    });
  });

  it('waits for /ok while nothing is recorded', () => {
    const result = check(
      '/ok',
      { records: [] },
    );

    expect(result).toMatchObject({
      status: 'pending',
      detail: 'no delivery recorded',
    });
  });

  it('fails /flaky when it was not retried', () => {
    const result = check(
      '/flaky',
      {
        records: [record(
          'flaky-id',
          1,
        )],
      },
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: 'dead-lettered after 1 recorded attempt(s), expected 2',
    });
  });

  it('fails /flaky on more attempts than maxAttempts', () => {
    const result = check(
      '/flaky',
      {
        records: [
          record(
            'flaky-id',
            1,
          ),
          record(
            'flaky-id',
            2,
          ),
          record(
            'flaky-id',
            3,
          ),
        ],
      },
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: 'attempts recorded: [1, 2, 3], expected 1 to 2',
    });
  });

  it('fails /flaky when the attempts do not rise one by one', () => {
    const result = check(
      '/flaky',
      {
        records: [
          record(
            'flaky-id',
            1,
          ),
          record(
            'flaky-id',
            3,
          ),
        ],
      },
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: 'attempts recorded: [1, 3], expected 1 to 2',
    });
  });

  it('fails /flaky when the reason is wrong', () => {
    const result = check(
      '/flaky',
      {
        deadLetters: [deadLetter(
          'flaky-id',
          'HTTP 503',
          2,
        )],
      },
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: 'dead-lettered with reason "HTTP 503" after 2 attempt(s), expected a reason starting with "gave up after"',
    });
  });

  it('fails /flaky when the reason is missing', () => {
    const result = check(
      '/flaky',
      {
        deadLetters: [{ body: JSON.stringify({ delivery_id: 'flaky-id' }) }],
      },
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: 'dead-lettered with no reason, expected a reason starting with "gave up after"',
    });
  });

  it('fails /flaky when it was dead-lettered twice', () => {
    const result = check(
      '/flaky',
      {
        deadLetters: [
          deadLetter(
            'flaky-id',
            'gave up after 2 attempts, last: HTTP 503',
            2,
          ),
          deadLetter(
            'flaky-id',
            'gave up after 2 attempts, last: HTTP 503',
            2,
          ),
        ],
      },
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: 'dead-lettered 2 times, expected once',
    });
  });

  it('waits for /flaky while it is not dead-lettered', () => {
    const result = check(
      '/flaky',
      {
        records: [record(
          'flaky-id',
          1,
        )],
        deadLetters: [],
      },
    );

    expect(result).toMatchObject({
      status: 'pending',
      detail: '1 of 2 attempts recorded, not dead-lettered yet',
    });
  });

  it('fails /gone when it was retried', () => {
    const result = check(
      '/gone',
      {
        records: [
          record(
            'gone-id',
            1,
          ),
          record(
            'gone-id',
            2,
          ),
        ],
      },
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: 'retried: 2 deliveries recorded, expected exactly one',
    });
  });

  it('fails /gone when the reason is wrong', () => {
    const result = check(
      '/gone',
      {
        deadLetters: [deadLetter(
          'gone-id',
          'HTTP 404',
        )],
      },
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: 'dead-lettered with reason "HTTP 404" after 1 attempt(s), expected reason "HTTP 410"',
    });
  });

  it('fails /gone when the reason is missing', () => {
    const result = check(
      '/gone',
      {
        deadLetters: [{ body: JSON.stringify({ delivery_id: 'gone-id' }) }],
      },
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: 'dead-lettered with no reason, expected reason "HTTP 410"',
    });
  });

  it('fails /gone when it was dead-lettered twice', () => {
    const result = check(
      '/gone',
      {
        deadLetters: [
          deadLetter(
            'gone-id',
            'HTTP 410',
          ),
          deadLetter(
            'gone-id',
            'HTTP 410',
          ),
        ],
      },
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: 'dead-lettered 2 times, expected once',
    });
  });

  it('fails /gone when it was dead-lettered without a verified delivery', () => {
    const result = check(
      '/gone',
      {
        records: [],
      },
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: 'dead-lettered without a verified delivery',
    });
  });

  it('waits for /gone while it is not dead-lettered', () => {
    const result = check(
      '/gone',
      { deadLetters: [] },
    );

    expect(result).toMatchObject({
      status: 'pending',
      detail: '1 delivery recorded, not dead-lettered yet',
    });
  });

  it('ignores dead-letter messages of other jobs and bodies that are not a job', () => {
    const result = check(
      '/ok',
      {
        deadLetters: [
          deadLetter(
            'another-id',
            'HTTP 404',
          ),
          { body: 'not json' },
          { body: '[1]' },
          { body: 'null' },
        ],
      },
    );

    expect(result).toMatchObject({ status: 'passed' });
  });

  it('fails the unsigned check when the receiver accepts the request', () => {
    const result = check(
      'unsigned request',
      { unsignedStatus: 200 },
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: 'answered 200, expected 401',
    });
  });

  it('fails the unsigned check when the receiver never answered', () => {
    const result = check(
      'unsigned request',
      { unsignedStatus: undefined },
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: 'the request got no answer',
    });
  });

  it('waits for the alarm while it was never in ALARM', () => {
    const result = check(
      'DeadLettersAlarm',
      {
        alarmStates: [
          'OK',
          'OK',
        ],
      },
    );

    expect(result).toMatchObject({
      status: 'pending',
      detail: 'not in ALARM yet, states seen: OK',
    });
  });

  it('fails the alarm when it was never in ALARM at the timeout', () => {
    const result = check(
      'DeadLettersAlarm',
      { alarmStates: [] },
      true,
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: 'timed out: not in ALARM yet, states seen: none',
    });
  });

  it('fails the redrive policy on a wrong maxReceiveCount', () => {
    const result = check(
      'redrive policy',
      { redrivePolicy: '{"maxReceiveCount":10}' },
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: 'maxReceiveCount is 10, expected 4 (maxAttempts + 2)',
    });
  });

  it('accepts a maxReceiveCount written as a string', () => {
    const result = check(
      'redrive policy',
      { redrivePolicy: '{"maxReceiveCount":"4"}' },
    );

    expect(result).toMatchObject({ status: 'passed' });
  });

  it.each([
    undefined,
    'not json',
    '{}',
  ])('fails the redrive policy when it is %s', (redrivePolicy) => {
    const result = check(
      'redrive policy',
      { redrivePolicy },
    );

    expect(result).toMatchObject({
      status: 'failed',
      detail: 'the delivery queue has no readable redrive policy',
    });
  });

  it('is pending while a check waits and none failed', () => {
    const report = evaluate(
      observations({ alarmStates: [] }),
      { isFinal: false },
    );

    expect(report.outcome).toBe('pending');
  });

  it('fails the run when any check failed, even with others pending', () => {
    const report = evaluate(
      observations({
        alarmStates: [],
        unsignedStatus: 200,
      }),
      { isFinal: false },
    );

    expect(report.outcome).toBe('failed');
  });

  it('fails the run at the timeout when a check is still pending', () => {
    const report = evaluate(
      observations({ deadLetters: [] }),
      { isFinal: true },
    );

    expect(report.checks.filter(result => result.status === 'failed').map(result => result.name)).toEqual([
      '/flaky',
      '/gone',
    ]);
  });
});

describe('isSettled', () => {
  it('is settled when no check is pending, failed ones included', () => {
    const report = evaluate(
      observations({ unsignedStatus: 200 }),
      { isFinal: false },
    );

    expect(isSettled(report)).toBe(true);
  });

  it('is not settled while a check is pending', () => {
    const report = evaluate(
      observations({ alarmStates: [] }),
      { isFinal: false },
    );

    expect(isSettled(report)).toBe(false);
  });
});

describe('formatReport', () => {
  it('writes one aligned line per check and the outcome last', () => {
    const report = evaluate(
      observations({
        alarmStates: [],
        unsignedStatus: 200,
      }),
      { isFinal: false },
    );

    const text = formatReport(report);

    expect(text.split('\n')).toEqual([
      'PASS  /ok               one verified delivery, nothing dead-lettered',
      'PASS  /flaky            attempts 1 to 2 verified, then dead-lettered with reason "gave up after 2 attempts, last: HTTP 503" after 2 attempt(s)',
      'PASS  /gone             one verified delivery, then dead-lettered with reason "HTTP 410" after 1 attempt(s)',
      'FAIL  unsigned request  answered 200, expected 401',
      'WAIT  DeadLettersAlarm  not in ALARM yet, states seen: none',
      'PASS  redrive policy    maxReceiveCount is 4 (maxAttempts + 2)',
      'Outcome: failed',
    ]);
  });
});

describe('alarmStatesFromHistory', () => {
  it('reads the new state of each history item and skips what is not one', () => {
    const states = alarmStatesFromHistory([
      '{"oldState":{"stateValue":"INSUFFICIENT_DATA"},"newState":{"stateValue":"OK"}}',
      '{"oldState":{"stateValue":"OK"},"newState":{"stateValue":"ALARM"}}',
      '{"newState":null}',
      '{"newState":{"stateValue":3}}',
      'not json',
    ]);

    expect(states).toEqual([
      'OK',
      'ALARM',
    ]);
  });
});
