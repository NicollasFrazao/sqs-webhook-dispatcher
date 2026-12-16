---
type: doc
name: testing-strategy
description: Test files, fakes instead of AWS mocks, CDK template assertions and the coverage gate
category: testing
generated: 2026-11-01
status: filled
scaffoldVersion: "2.0.0"
---

# Testing strategy

Vitest, two projects (`vitest.config.ts`):

| Project | Files | What it covers |
| --- | --- | --- |
| `unit` | `test/**/*.test.ts` | domain, dispatcher, adapters, smoke receiver and verdict, CDK stacks and context |
| `tooling` | `eslint-rules/**/*.test.mjs`, `scripts/**/*.test.mjs` | local ESLint rules (RuleTester), the context surfaces script |

Everything runs offline in a few seconds: no AWS account, no LocalStack, no network.

## By layer

- **Domain** (`backoff`, `signature`, `delivery`): pure functions with injected randomness and
  clock. `deliver` gets a `vi.fn<typeof fetch>()` that resolves to a `Response`; assert on the
  outcome and on the request (headers, body, a signature `verify` accepts).
- **Dispatcher** (`test/dispatcher.test.ts`): `setup(status, overrides)` builds a dispatcher with a
  fake `QueuePort`, a fake `fetch`, `random: () => 0.5` and a silent log. Each guarantee in
  [architecture.md](architecture.md) has a test, including the failure paths (`delay` and
  `deadLetter` rejecting).
- **Adapters** (`test/aws.test.ts`, `test/config.test.ts`): a fake client whose `send` records the
  command; assert on the command class and its `input`. No `aws-sdk-client-mock`: the adapters only
  build commands.
- **Fixtures** (`test/fixtures/`): `signed-request.json` is a request signed with a current and a
  previous secret. `test/signature.test.ts` proves `sign` produces it byte for byte and `verify`
  accepts it with either secret; other services copy it to test their receivers, so it changes only
  with the request contract.
- **Stack** (`test/stack.test.ts`): `Template.fromStack` with bundling disabled through the
  `aws:cdk:bundling-stacks` context, asserting on the CloudFormation that matters (event source
  mapping, redrive, environment, alarm, IAM, encryption). `templateFromContext` builds the stack
  the way `infra/app.ts` does, through `readDeployment`, to assert on the default and the smoke
  deploy.
- **Smoke receiver** (`test/receive.test.ts`): `receive` with the request of
  `test/fixtures/signed-request.json`, its headers lowercased as a function URL delivers them, and
  the fixture's timestamp as the clock: accepted with the current or the previous secret, refused
  with 401 and no record with the unrelated secret, without a signature or past the tolerance; the
  status of each path; the record a verified request yields.
- **Receiver stack** (`test/receiver-stack.test.ts`): the stack built with a real
  `WebhookDispatcherStack`'s `signingSecret`, asserting on the function URL's auth `NONE`, the
  table's key, TTL and `DeletionPolicy: Delete`, and that the role's only statements are read on the
  secret and `dynamodb:PutItem` on the table.
- **Smoke verdict** (`test/evaluate.test.ts`): `evaluate` with the observations of a run that went
  right, built by `observations(overrides)` with `record` and `deadLetter`, then one override per
  failure: a duplicate or dead-lettered `/ok`, `/flaky` not retried, retried too often or with
  attempts out of order, a missing or wrong reason, `/gone` retried, the unsigned request accepted,
  the alarm never in `ALARM`, a wrong or unreadable `maxReceiveCount`; pending checks turning into
  failures with `isFinal`; `formatReport` and `alarmStatesFromHistory`.
- **Smoke commands** (`test/cdk.test.ts`): the exact `cdk deploy` and `cdk destroy` arguments, and
  finding a stack output and the alarm among the stack's resources.
- **AWS smoke run** (`npm run smoke`, owner only): deploys the smoke environment and checks the
  three paths, the unsigned refusal, the alarm and the redrive policy against a real account. It is
  not a test of the suite and never runs in CI ([ADR 0004](adr/0004-owner-run-smoke-environment.md));
  the README's "Verified on AWS" table records the last run.
- **CDK context** (`test/context.test.ts`): `readDeployment` with a plain object as the context,
  covering the empty context, valid values, `smoke` and each invalid value.

## Coverage

`npm run test:coverage` enforces **80%** on statements, branches, functions and lines over `src/`
, `infra/` and `smoke/`. Excluded, with the reason in `vitest.config.ts`: the entry points
(`src/handler.ts`, `smoke/receiver/handler.ts`, `infra/app.ts`), which only wire tested parts; the
`synth` job is their check (`synth -c smoke=true` for the receiver). `smoke/run.ts` and
`smoke/destroy.ts` are excluded too: they only call AWS and the CDK CLI, and the owner's smoke run is
their check.

Measured on 2026-11-01: statements 99.3%, branches 91.8%, functions 96.3%, lines 99.3%.

## Conventions

- **Files mirror the code**: one test file per source module, named after it with `.test.ts`, in the
  flat `test/` folder (`src/domain/backoff.ts` → `test/backoff.test.ts`, `src/adapters/aws.ts` →
  `test/aws.test.ts`, `infra/stack.ts` → `test/stack.test.ts`, `smoke/receiver/receive.ts` → `test/receive.test.ts`). The
  tooling tests sit next to their code instead (`eslint-rules/*.test.mjs`,
  `scripts/context-surfaces.test.mjs`). The entry points have no test file, for the reason in "Coverage".
- A test names the behaviour, not the method: "dead-letters after the last attempt", not "deliver
  returns retry".
- **Arrange, act, assert**: three blocks separated by a blank line, one act per test, and one reason
  to fail.
- **Fakes over mocks.** A port is replaced by a fake built in the test file, never by an AWS SDK mock:
  a `QueuePort` whose `delay` and `deadLetter` are `vi.fn()` resolving to `undefined`
  (`setup()` in `test/dispatcher.test.ts`), a client whose `send` records the command
  (`fakeClient()` in `test/aws.test.ts`), a `fetch` that resolves to a real `Response`
  (`respond()` in `test/delivery.test.ts`). Assert on a `vi.fn()` only when the interaction is what
  the test is about (a message dead-lettered, a visibility not changed), not to supply data.
- **Builders with valid defaults.** Test data comes from the small builders at the top of each test
  file, so a test states only what it is about: `record(body, attempt, id)` builds an `SQSRecord`
  with its `ApproximateReceiveCount`, `setup(status, overrides)` a dispatcher wired with fakes,
  `deps(fetch)` the dependencies of `deliver`, and the `job` constant a valid `WebhookJob`. A helper
  used by a second file moves to a shared module under `test/` instead of being copied.
- **Time and randomness are injected**, never read from the system in the domain: `deliver` takes
  `nowSeconds` (tests pass `() => 1_800_000_000`), `verify` takes a `nowSeconds` option,
  `retryDelaySeconds` and the dispatcher take `random` (tests pass `() => 0.5` or a fixed bound). No
  real timers, no sleeps.
- **Limits that keep the suite fast and deterministic**: a unit test has no network, disk, AWS
  account or random source it does not control; the stack test disables esbuild bundling; a test that
  needs more than Vitest's default 5 s timeout sets it explicitly and says why. The suite has no
  property-based tests; one that is added sets its number of runs and seed, so a failure reproduces.
- A test for a bug fails without the fix (try it before committing).
- Magic numbers and repeated strings are allowed in tests; they are the readable form of a case.
