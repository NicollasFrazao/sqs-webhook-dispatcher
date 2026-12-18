# sqs-webhook-dispatcher

[![CI](https://github.com/NicollasFrazao/sqs-webhook-dispatcher/actions/workflows/ci.yml/badge.svg)](https://github.com/NicollasFrazao/sqs-webhook-dispatcher/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

Reliable webhook delivery on **AWS Lambda + SQS**, in TypeScript.

Your application drops a job on a queue and moves on. The dispatcher delivers it to the customer's URL, signs every request, retries with exponential backoff when the receiver is down, and parks what cannot be delivered in a dead-letter queue — with the reason attached and an alarm to tell you about it.

## How it works

```mermaid
flowchart LR
    App[Your application] -- SendMessage --> Q[(Delivery queue)]
    Q -- batch of up to 10 --> L[Dispatcher Lambda]
    L -- signed POST --> R[Receiver URL]
    L -. "retry: ChangeMessageVisibility(backoff)<br/>+ report batch item failure" .-> Q
    L -- "rejected or out of attempts<br/>(with reason)" --> DLQ[(Dead-letter queue)]
    Q -. "safety net: maxReceiveCount" .-> DLQ
    DLQ --> A[CloudWatch alarm]
```

Each SQS record is one delivery attempt, and its outcome decides what happens to the message:

| Receiver answered | Outcome | What happens to the message |
|---|---|---|
| `2xx` | delivered | Deleted from the queue |
| `5xx`, `408`, `425`, `429`, timeout, network error | retry | Visibility timeout set to the backoff delay; reported as a batch item failure, so it comes back later |
| any other `4xx`, `3xx`, invalid job | rejected | Sent to the dead-letter queue with the reason; not retried |
| still failing after `MAX_ATTEMPTS` | given up | Sent to the dead-letter queue with the last reason |

## Design decisions

- **Retries without a scheduler.** A failed message is not re-enqueued: the function sets its visibility timeout to the backoff delay and reports it as a [partial batch failure](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-errorhandling.html). SQS hands it back when the delay ends, and the attempt number comes from `ApproximateReceiveCount`.
- **Exponential backoff with full jitter.** The ceiling doubles per attempt (30 s, 60 s, 120 s… up to an hour) and the delay is random under it, so a receiver coming back from an outage is not hit by the whole backlog at once. A numeric `Retry-After` header wins over the policy.
- **Only retry what can succeed.** A `404` or `410` will not fix itself; retrying it for hours only delays the alert. Those go straight to the dead-letter queue.
- **Never lose a message.** If moving a message to the dead-letter queue fails, it stays on the main queue. The queue's own redrive policy (`maxReceiveCount = MAX_ATTEMPTS + 2`) catches anything that keeps crashing the function.
- **Bounded pressure.** The event source runs at most 10 concurrent invocations, so a large backlog does not turn into a flood against the receivers.
- **Signed and replay-resistant.** Every request carries an HMAC-SHA256 signature over the timestamp and the body. The key lives in Secrets Manager and is read once per container.
- **Rotation without downtime.** While a previous key is configured, every request is signed with both, and `verify` accepts the request when either signature matches.
- **Idempotency is the receiver's job, and made easy.** Retries mean at-least-once delivery, so every attempt of the same job carries the same `X-Webhook-Id`.

## Enqueuing a delivery (the job)

The message body on the delivery queue is the **job**, in snake_case:

| Field | Type | Meaning |
|---|---|---|
| `delivery_id` | string | Stable across retries; sent as `id` and `X-Webhook-Id`, so the receiver can deduplicate |
| `url` | string | The receiver; `https` only |
| `event` | string | Event name, `<resource>.<status>` (for example `order.paid`); sent as `event` and `X-Webhook-Event` |
| `created_at` | string | When the job was enqueued, RFC 3339 in UTC with a `Z` (`2026-12-06T12:00:00Z`); sent as `created_at` |
| `payload` | any JSON | Sent as `data` |

```ts
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { randomUUID } from 'node:crypto';

await new SQSClient({}).send(new SendMessageCommand({
  QueueUrl: process.env.WEBHOOK_QUEUE_URL,
  MessageBody: JSON.stringify({
    delivery_id: randomUUID(),
    url: 'https://customer.example/hooks',
    event: 'order.paid',
    created_at: new Date().toISOString(),
    payload: { order_id: 'A-1001', total: 42 },
  }),
}));
```

A job that is not valid JSON, lacks a field, has a `created_at` that is not RFC 3339 in UTC or a URL that is not `https` goes straight to the dead-letter queue, with the reason in its `reason` attribute. That includes a job in the older camelCase shape (`deliveryId`, `payload`, without `created_at`): its reason names the missing fields, `missing or not a string: delivery_id, created_at`.

## The request your customers receive

```http
POST /hooks HTTP/1.1
Content-Type: application/json
X-Webhook-Id: 0b9c6a3e-6f5d-4b8e-9a43-2a1f0c7d9e11
X-Webhook-Event: order.paid
X-Webhook-Attempt: 2
X-Webhook-Signature: t=1796558400,v1=4a47…c0b5

{"id":"0b9c6a3e-6f5d-4b8e-9a43-2a1f0c7d9e11","event":"order.paid","created_at":"2026-12-06T12:00:00Z","data":{"order_id":"A-1001","total":42}}
```

The body is always `{ id, event, created_at, data }`, the request format of the [api-conventions](.context/docs/api-conventions.md#outgoing-webhooks) that every service of the portfolio sends. `X-Webhook-Signature` is `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`; during a secret rotation it carries one `v1` entry per secret, current first:

```http
X-Webhook-Signature: t=1796558400,v1=4a47…c0b5,v1=13cd…aa4b
```

[`test/fixtures/signed-request.json`](test/fixtures/signed-request.json) is a complete request signed that way, with both secrets, for testing a receiver written in any language.

### Verifying it

On the receiving side (Node.js, using this repository's `verify`):

```ts
import { verify } from './src/domain/signature.js';

app.post('/hooks', express.text({ type: 'application/json' }), (req, res) => {
  const ok = verify(process.env.WEBHOOK_SECRET!, req.body, req.get('X-Webhook-Signature') ?? '');
  if (!ok) return res.sendStatus(401);
  // Deduplicate on X-Webhook-Id before acting on the event.
  res.sendStatus(204);
});
```

The signature is computed over the raw body, so verify before parsing the JSON. A receiver in another language does the same:

1. Split the header on `,`; take the single `t` entry and every `v1` entry.
2. Refuse the request when `t` is more than five minutes away from now.
3. Compute the hex HMAC-SHA256 of `<t>.<raw body>` with your secret.
4. Accept the request when **any** `v1` entry equals it, comparing in constant time. Checking only the first or the last entry breaks during a rotation.

### Rotating the signing key

The key is cached once per container, and an optional previous key (`SIGNING_SECRET_PREVIOUS_ARN`) makes every request carry a second `v1` entry. Receivers switch at their own pace, without a window where requests fail:

1. **Keep the old key.** Copy the current value of the stack's signing secret into a new secret:
   ```bash
   aws secretsmanager create-secret --name webhook-signing-previous \
     --secret-string "$(aws secretsmanager get-secret-value --secret-id <SigningSecretArn> --query SecretString --output text)"
   ```
2. **Sign with both.** Deploy with that secret's complete ARN: `npx cdk deploy -c previousSigningSecretArn=<arn>`. Every request now carries two `v1` entries (identical until the next step).
3. **Change the current key**, then recycle the containers so none keeps the old value cached:
   ```bash
   aws secretsmanager put-secret-value --secret-id <SigningSecretArn> \
     --secret-string "$(aws secretsmanager get-random-password --password-length 48 --exclude-punctuation --query RandomPassword --output text)"
   aws lambda update-function-configuration --function-name <dispatcher function> --description "signing key rotated"
   ```
   Every request is now signed `v1=<new>,v1=<old>`; receivers on either key accept it.
4. **Move the receivers** to the new key, each when it is ready.
5. **Stop sending the old key.** Deploy without the context value (`npx cdk deploy`), so requests carry one entry again, and delete the `webhook-signing-previous` secret.

## Project layout

```
src/
  domain/backoff.ts     exponential backoff with full jitter
  domain/signature.ts   HMAC signing (one v1 entry per secret) and verification
  domain/delivery.ts    job parsing and one delivery attempt → outcome
  dispatcher.ts         SQS batch handling: retry, dead-letter, partial failures
  adapters/aws.ts       the queue port on SQS, the signing secret from Secrets Manager
  adapters/config.ts    settings from the environment
  handler.ts            Lambda entry point: wires the adapters into the dispatcher
infra/
  stack.ts              CDK stack: queues, function, secret, alarm
  receiver-stack.ts     smoke receiver stack (-c smoke=true only): function URL, deliveries table
  context.ts            CDK context values → stack id and props, validated
smoke/
  receiver/receive.ts   smoke receiver: verify the signature, answer by path, the record to store
  receiver/handler.ts   its Lambda entry point: function URL event, signing secret, DynamoDB
  evaluate.ts           smoke verdict: what a run saw → pass or fail per check, and the report
  cdk.ts                smoke stack names, settings and the cdk deploy / destroy command lines
  run.ts                npm run smoke: deploy, send one job per path, poll, report
  destroy.ts            npm run smoke:destroy: destroy both stacks, force-delete the secret
test/                   Vitest unit tests and CDK template assertions
  fixtures/             a signed request, reusable by any receiver's tests
.context/               context base for people and coding agents (start at .context/docs/README.md)
```

The domain code has no AWS dependency; the dispatcher talks to SQS through a two-method port, which is what keeps the tests fast and free of mocks of the AWS SDK. These layer rules are checked in CI by dependency-cruiser.

## Running it

Requirements: Node.js 22 and, to deploy, AWS credentials with a [bootstrapped](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html) CDK environment.

```bash
npm ci
npm test
npm run synth     # builds the bundle and the CloudFormation template
npm run deploy    # creates the stack in your account
```

The quality gate — lint (with `sonarjs` and TSDoc rules, no warnings allowed), typecheck, layer rules, unused code, tests with 80% coverage, synth and the context check — is one CI job per check; [CONTRIBUTING.md](CONTRIBUTING.md) lists the commands.

Configuration (environment variables of the function, set by the stack):

| Variable | Default | Meaning |
|---|---|---|
| `MAX_ATTEMPTS` | `8` | Attempts before giving up |
| `BACKOFF_BASE_SECONDS` | `30` | Ceiling of the first retry delay |
| `BACKOFF_MAX_SECONDS` | `3600` | Largest delay between attempts |
| `REQUEST_TIMEOUT_MS` | `10000` | Timeout of each request to the receiver |
| `SIGNING_SECRET_PREVIOUS_ARN` | unset | Secret holding the key from before a rotation; while set, every request carries a second `v1` entry. Set by `cdk deploy -c previousSigningSecretArn=<arn>` |

The stack takes these CDK context values (`npm run deploy -- -c key=value`), validated by `infra/context.ts`; an invalid one fails the synth with a message naming the key:

| Context value | Default | Effect |
|---|---|---|
| `maxAttempts` | `8` | Sets `MAX_ATTEMPTS`; the queue redrives after two more receives |
| `backoffBaseSeconds` | unset | Sets `BACKOFF_BASE_SECONDS`; a positive whole number, at most `backoffMaxSeconds` |
| `backoffMaxSeconds` | unset | Sets `BACKOFF_MAX_SECONDS`; a positive whole number, at most `43200` (the SQS visibility limit) |
| `smoke` | `false` | `true` deploys a separate `WebhookDispatcherSmoke` stack whose signing secret is deleted with it, and the `WebhookSmokeReceiver` stack: a function URL that verifies every request and records it |
| `previousSigningSecretArn` | unset | Sets `SIGNING_SECRET_PREVIOUS_ARN` during a key rotation |

Without any of them, `npm run deploy` makes the `WebhookDispatcher` stack with the defaults above.

## Verified on AWS

The unit tests run offline; `npm run smoke` checks the real thing in your account. It deploys the smoke environment (`WebhookDispatcherSmoke` and `WebhookSmokeReceiver`, with `maxAttempts=2`, `backoffBaseSeconds=2`, `backoffMaxSeconds=8`), sends one job to each receiver path and watches the receiver's table, the dead-letter queue and the alarm. It never runs in CI and needs no repository secret: it runs with the owner's own credentials ([ADR 0004](.context/docs/adr/0004-owner-run-smoke-environment.md)).

| Check | Passes when |
|---|---|
| `/ok` (answers `200`) | exactly one verified delivery, and nothing in the dead-letter queue |
| `/flaky` (answers `503`) | `maxAttempts` verified deliveries with attempts 1, 2, …, then a dead-letter message whose reason starts with `gave up after` |
| `/gone` (answers `410`) | one verified delivery and a dead-letter message whose reason is `HTTP 410` |
| unsigned request | the receiver answers `401` to a direct POST without a signature |
| `DeadLettersAlarm` | the alarm reaches `ALARM` |
| redrive policy | the deployed `maxReceiveCount` is `maxAttempts + 2`, read from the queue, not by crashing the function |

Prerequisites, all the owner's:

- AWS credentials for the target account and region in the shell (`aws sts get-caller-identity` works);
- the environment bootstrapped once: `npx cdk bootstrap`;
- an [AWS Budgets](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-create.html) alert on the account. A run costs cents, but a forgotten stack or a public URL called in a loop should reach you by email.

```bash
npm run smoke          # deploy, send the jobs, poll for up to about 15 minutes, report
npm run smoke:destroy  # destroy both smoke stacks and delete the signing secret without recovery
```

`npm run smoke` prints one line per check and writes the same report to `smoke-report.json` (git-ignored). It exits non-zero when a check fails or the run times out; the alarm period is 5 minutes, so most of the run is waiting for it. Run `npm run smoke:destroy` after each run, whatever the outcome: the alarm check only counts a move to `ALARM` after the run started, so dead-letter messages left from an earlier run make it fail. `smoke:destroy` also deletes the signing secret at once, since CloudFormation only schedules it for deletion.

Last run, filled in by the owner:

| Date | Region | `/ok` | `/flaky` | `/gone` | `DeadLettersAlarm` |
|---|---|---|---|---|---|
| 2026-12-18 | `us-east-2` | passed | passed | passed | passed |

## Possible next steps

- Per-endpoint circuit breaker, so one dead receiver does not use up the concurrency
- Redrive tooling for the dead-letter queue
- Delivery log (DynamoDB) exposed to customers

## License

[MIT](LICENSE) © Nícollas Frazão
