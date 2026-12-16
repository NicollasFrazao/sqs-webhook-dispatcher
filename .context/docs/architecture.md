---
type: doc
name: architecture
description: Modules and their import rules, delivery guarantees, the retry mechanism and the CDK stack
category: architecture
generated: 2026-11-01
status: filled
scaffoldVersion: "2.0.0"
---

# Architecture

## Modules

```
src/domain/          pure rules, Node built-ins only
  backoff.ts         retryDelaySeconds: exponential backoff with full jitter, clamped to 12 h
  signature.ts       sign / verify: HMAC-SHA256 over `${timestamp}.${body}`, one v1 entry per secret
  delivery.ts        parseJob (snake_case job → WebhookJob) and deliver (one signed POST → DeliveryOutcome)
src/dispatcher.ts    createDispatcher: one SQS batch → partial batch failures
src/adapters/        the outside world behind the dispatcher's interfaces
  aws.ts             createSqsQueue (QueuePort on SQS), cachedSigningSecret(s) (Secrets Manager)
  config.ts          loadSettings: environment → Settings
src/handler.ts       composition root: the only module that reads process.env and creates clients
smoke/receiver/      used only by the smoke test, never by the dispatcher
  receive.ts         receive: verify the signature, answer by path, the record to store
  handler.ts         composition root of the receiver: function URL event, secret, DynamoDB PutItem
smoke/evaluate.ts    evaluate: what a smoke run saw → pass, fail or pending per check, and the report
smoke/cdk.ts         smoke stack names and settings, the cdk deploy / destroy command lines
smoke/run.ts         `npm run smoke`: deploy, send one job per path, poll, report (entry point)
smoke/destroy.ts     `npm run smoke:destroy`: destroy both stacks, force-delete the secret (entry point)
infra/
  stack.ts           WebhookDispatcherStack: queues, function, secret, log group, alarm, outputs
  receiver-stack.ts  WebhookSmokeReceiverStack: function URL, deliveries table, log group, outputs
  context.ts         readDeployment: CDK context → stack id, props and the smoke flag, validated
  app.ts             CDK app entry point (`cdk.json` runs it with tsx)
```

## Layer rules

Enforced by `npm run check:architecture` (`.dependency-cruiser.cjs`):

| Rule | Why |
| --- | --- |
| `src/domain/` imports only `src/domain/` and Node built-ins | The delivery rules are tested without AWS, network or clock |
| `src/dispatcher.ts` imports only `src/domain/` (and the Lambda event **types**) | It talks to SQS through `QueuePort`; tests fake two methods instead of mocking the SDK |
| Nothing imports `src/handler.ts`, `smoke/receiver/handler.ts`, `smoke/run.ts` or `smoke/destroy.ts` | They are composition roots; importing one would read the environment and create clients, or start a deploy |
| `src/` and `infra/` never import each other | The stack points at `src/handler.ts` by path for bundling; runtime and infrastructure code stay separate |
| `smoke/` imports only `src/domain/` of the repository (and npm packages) | The receiver checks signatures with the package's own `verify`, the way a real receiver would, and nothing else of the dispatcher |
| `src/` and `infra/` never import `smoke/` | Smoke-test code stays out of the dispatcher bundle; the receiver stack points at `smoke/receiver/handler.ts` by path |
| `src/` and `infra/` never import `test/`; `src/` uses no devDependency at run time | The bundle must be self-contained |
| No cycles, no orphan modules (entry points excepted), no unresolvable imports | Load order must not matter; dead files are found |

## Guarantees

These hold for every record and every change must keep them (the tests in `test/dispatcher.test.ts`
encode them):

1. A record is **removed** from the queue (not reported as failed) only when it was delivered or
   successfully sent to the dead-letter queue.
2. If sending to the dead-letter queue **fails**, the record is reported as a batch item failure and
   comes back. Never drop a message that could not be parked.
3. If setting the retry delay fails, the record is **still** reported as failed; it comes back after
   the queue's default visibility timeout instead of the backoff delay.
4. A record is handled on its own: one bad record never fails the whole batch.
5. The signing secrets (the current one and, during a rotation, the previous one) are read once per
   container; a failed read is not cached, and fails the batch so every record comes back.

## The job and the request

Both follow the [api-conventions](api-conventions.md); this repository has no HTTP API of its own.

- **The job** is written in snake_case, `{ delivery_id, url, event, created_at, payload }`.
  `parseJob` is the only place that knows those names: it validates them and maps the job to the
  camelCase `WebhookJob`. A job in any other shape, the older camelCase one included, throws, and the
  dispatcher dead-letters it with `invalid job: …` as the reason.
- **The request** body is `{ id, event, created_at, data }`, with `created_at` copied from the job, so
  every attempt of a delivery carries the time it was enqueued, not the time of the attempt.
- **The signature** has one `v1` entry per signing secret, current first. `createDispatcher` gets the
  secrets as `signingSecrets: () => Promise<SigningSecrets>`; `cachedSigningSecrets` adds the previous
  secret only when `SIGNING_SECRET_PREVIOUS_ARN` is set. `verify` accepts a request when any entry
  matches, so a receiver keeps working through a rotation (README, "Rotating the signing key").

## Why retries use the visibility timeout

See [ADR 0001](adr/0001-retry-with-visibility-timeout.md). A failed record is not re-enqueued: the
dispatcher calls `ChangeMessageVisibility` with the backoff delay and reports the record in
`batchItemFailures`. SQS hands it back when the delay ends and increments `ApproximateReceiveCount`,
which is the attempt number. No scheduler, no second queue, no state of our own.

## Dead-lettering from code

See [ADR 0002](adr/0002-dead-letter-from-code.md). The function sends given-up messages to the
dead-letter queue itself, with a `reason` and `attempts` message attribute. The queue's redrive
policy (`maxReceiveCount = maxAttempts + 2`) remains as a safety net for messages that crash the
function before it can decide.

## The stack (`infra/stack.ts`)

- Delivery queue: visibility timeout six times the function timeout (AWS guidance for SQS event
  sources), 4 days retention, SSE-SQS, redrive to the dead-letter queue as a safety net.
- Dead-letter queue: 14 days retention, SSE-SQS, a CloudWatch alarm at one visible message.
- Function: Node.js 22, arm64, 256 MB, 30 s timeout, ESM bundle with source maps; event source with
  batches of 10, 1 s batching window, `reportBatchItemFailures` and maximum concurrency 10.
- Signing secret: generated 48-character key, retained when the stack is deleted (the
  `signingSecretRemovalPolicy` prop, `RETAIN` by default; the smoke stack passes `DESTROY`).
- Backoff: the optional `backoffBaseSeconds` and `backoffMaxSeconds` props set
  `BACKOFF_BASE_SECONDS` and `BACKOFF_MAX_SECONDS` only when given, so the default template has
  neither and the function's defaults (30 / 3600) apply.
- CDK context (`infra/context.ts`): `readDeployment` turns the context values `maxAttempts`,
  `backoffBaseSeconds`, `backoffMaxSeconds`, `smoke` and `previousSigningSecretArn` into the stack id
  and props, and fails the synth on an invalid value, naming the key: numbers are positive whole
  numbers, the base is at most the maximum, and each delay is at most 43200 seconds (the SQS
  visibility limit, a local constant because `infra/` does not import `src/`). `smoke=true` names
  the stack `WebhookDispatcherSmoke`. `infra/app.ts` only wires it to the stack.
- Previous signing secret, during a rotation only: the `previousSigningSecretArn` prop (CDK context
  `previousSigningSecretArn`) imports an existing secret by its complete ARN, sets
  `SIGNING_SECRET_PREVIOUS_ARN` and grants read on it. The stack does not create it.
- IAM by grants only: consume the delivery queue, send to the dead-letter queue, read the secret(s).
- `signingSecret`: the stack exposes its signing secret, so the smoke receiver stack can be granted
  read on it.

## The smoke receiver stack (`infra/receiver-stack.ts`)

`WebhookSmokeReceiverStack` is created by `infra/app.ts` as `WebhookSmokeReceiver` only with
`-c smoke=true`, next to `WebhookDispatcherSmoke`; without it, `synth` makes only
`WebhookDispatcher`. It is a receiver for the smoke test to send webhooks to:

- Function: `smoke/receiver/handler.ts` bundled by path, Node.js 22, arm64, 256 MB, 10 s timeout,
  with a function URL (HTTPS, auth `NONE`). It reads the dispatcher's signing secret, passed as an
  `ISecret` prop, once per container, refuses any request whose `X-Webhook-Signature` does not verify
  with 401, and answers by path: `/ok` 200, `/flaky` 503, `/gone` 410, anything else 404.
- Deliveries table: DynamoDB, pay per request, key `deliveryId` + `attempt`, TTL on `expiresAt`
  (about a day after the request), `DESTROY` on stack deletion. Each verified request is one item:
  delivery id, attempt, path, status answered and time received.
- Log group: one week, `DESTROY`.
- IAM by grants only: read the signing secret, `dynamodb:PutItem` on the table.
- Outputs: `ReceiverUrl` and `DeliveriesTableName`.

## The smoke environment

The owner verifies the deployed stacks with `npm run smoke`, never CI
([ADR 0004](adr/0004-owner-run-smoke-environment.md)):

1. `smoke/run.ts` runs `cdk deploy WebhookDispatcherSmoke WebhookSmokeReceiver --require-approval
   never -c smoke=true -c maxAttempts=2 -c backoffBaseSeconds=2 -c backoffMaxSeconds=8`
   (`deployCommand` in `smoke/cdk.ts`, the repository's own CDK CLI started with Node.js).
2. It reads the stack outputs (`QueueUrl`, `DeadLetterQueueUrl`, `ReceiverUrl`,
   `DeliveriesTableName`) and finds `DeadLettersAlarm` among the dispatcher stack's resources.
3. It posts once to the receiver without a signature, reads the delivery queue's `RedrivePolicy`,
   and enqueues one snake_case job for each of `/ok`, `/flaky` and `/gone`.
4. Every 15 seconds it reads the table (a consistent `Query` per delivery id), samples the
   dead-letter queue with `VisibilityTimeout: 0`, so the messages stay visible to the alarm, and reads
   the alarm's state history since the start. `evaluate` decides each check; the run stops when none
   is pending, or after 15 minutes, when the pending ones fail.
5. It prints the report, writes `smoke-report.json` and exits non-zero unless every check passed.

`smoke/destroy.ts` reads the signing secret's ARN from the outputs, runs `cdk destroy` of both stacks
with `--force -c smoke=true`, and deletes the secret with `ForceDeleteWithoutRecovery` if it still
exists or is scheduled for deletion; it also finds it by its `aws:cloudformation:stack-name` tag, so
a second run cleans up after a first that stopped halfway.
