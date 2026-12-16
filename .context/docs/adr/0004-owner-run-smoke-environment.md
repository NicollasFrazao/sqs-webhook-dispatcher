# 0004. Verify on AWS with an owner-run smoke environment, never in CI

- Status: accepted
- Date: 2026-12-16
- Issue: [#46](https://github.com/NicollasFrazao/sqs-webhook-dispatcher/issues/46)

## Context

The unit tests run offline with fakes, and the CDK tests assert on the template. Neither shows that
the deployed pieces agree with each other: that SQS hands a retried message back after the delay,
that the attempt number really comes from `ApproximateReceiveCount`, that the dead-letter queue gets
the reason, that the alarm fires, and that the deployed redrive policy is what the template says.
Only a real account answers that.

A real deploy needs AWS credentials that can create IAM roles, queues, functions, a secret and a
public function URL. Every credential in CI is one more secret to guard, and a pull request from a
fork or a compromised dependency would run with it. A run also takes about 15 minutes (the alarm
period is 5 minutes) and costs money.

## Options

1. **An owner-run smoke environment.** `npm run smoke` deploys separate smoke stacks with short
   retries, sends one job per receiver path, decides each check from what it reads back, and
   `npm run smoke:destroy` removes everything; the owner runs it with their own credentials.
2. **A CI job with OIDC to an AWS role**, on `master` or on a schedule.
3. **LocalStack** or another emulator, in CI.

## Decision

Option 1.

- CI holds no AWS credential and runs no smoke: `.github/workflows/` is unchanged, and no job
  needs a secret. Option 2 would put a role able to create IAM resources behind every merge, for a
  check that only matters when the infrastructure or the retry loop changes.
- An emulator (option 3) would test the emulator's SQS redrive, visibility and alarm behaviour,
  which is exactly what is in doubt.
- The verdict is pure and tested in CI: `smoke/evaluate.ts` turns the observations (receiver records,
  dead-letter messages with `reason` / `attempts`, alarm state history, `RedrivePolicy`) into pass or
  fail per check, and `smoke/cdk.ts` holds the stack names, the settings and the CDK command lines.
  `smoke/run.ts` and `smoke/destroy.ts` only orchestrate, and are left out of coverage like
  `src/handler.ts`.
- The smoke stacks never touch the real deploy: `-c smoke=true` names them `WebhookDispatcherSmoke`
  and `WebhookSmokeReceiver`, and their signing secret is deleted with them, then force-deleted by
  `smoke:destroy` so no key or name is left behind.
- The safety net is checked by reading the deployed `RedrivePolicy`, not by crashing the function:
  a crash would need a code path that exists only for the test.

## Consequences

- A change to the stack or the retry loop is verified on AWS only when the owner runs the smoke; the
  README's "Verified on AWS" table records the last run, and a pull request that needs one says so.
- The owner needs credentials, a bootstrapped environment and a budget alert; the README lists them.
- A run against an account that still has dead-letter messages from an earlier run fails the alarm
  check, since only a move to `ALARM` after the run started counts; `smoke:destroy` after each run
  avoids it.
- A new outcome or check means a new case in `smoke/evaluate.ts` with its test, and a new path in
  the receiver.
