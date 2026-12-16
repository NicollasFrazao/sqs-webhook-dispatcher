import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  CloudFormationClient,
  DescribeStackResourcesCommand,
  DescribeStacksCommand,
} from '@aws-sdk/client-cloudformation';
import { CloudWatchClient, DescribeAlarmHistoryCommand } from '@aws-sdk/client-cloudwatch';
import { DynamoDBClient, QueryCommand } from '@aws-sdk/client-dynamodb';
import {
  GetQueueAttributesCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';

import {
  alarmName,
  deployCommand,
  DISPATCHER_STACK,
  outputValue,
  RECEIVER_STACK,
  SMOKE_SETTINGS,
} from './cdk.js';
import {
  alarmStatesFromHistory,
  type DeadLetterMessage,
  evaluate,
  formatReport,
  isSettled,
  type ReceiverRecord,
  SMOKE_PATHS,
  type SmokeObservations,
  type SmokePath,
} from './evaluate.js';

// `npm run smoke`: deploys the smoke stacks, sends one job per receiver path, watches the table, the
// dead-letter queue and the alarm, and reports. Orchestration only, so it is left out of coverage
// like `src/handler.ts`; the verdict is `evaluate`'s, which is unit-tested.

/** Fifteen minutes: the alarm period is 5 minutes, so it can take two periods to move; this leaves room for both. */
const TIMEOUT_MS = 900_000;
const POLL_INTERVAL_MS = 15_000;
const MAX_MESSAGES_PER_RECEIVE = 10;
const RECEIVE_WAIT_SECONDS = 1;
const REPORT_FILE = 'smoke-report.json';
const JSON_INDENT = 2;

const cloudFormation = new CloudFormationClient({});
const cloudWatch = new CloudWatchClient({});
const dynamo = new DynamoDBClient({});
const sqs = new SQSClient({});

/** The deployed resources a run talks to, read from the stack outputs and resources. */
interface Targets {
  readonly queueUrl: string;
  readonly deadLetterQueueUrl: string;
  readonly receiverUrl: string;
  readonly tableName: string;
  readonly alarmName: string;
}

/** Reads the stack outputs and finds the alarm through CloudFormation. */
async function readTargets(): Promise<Targets> {
  const [
    dispatcher,
    receiver,
    resources,
  ] = await Promise.all([
    cloudFormation.send(new DescribeStacksCommand({ StackName: DISPATCHER_STACK })),
    cloudFormation.send(new DescribeStacksCommand({ StackName: RECEIVER_STACK })),
    cloudFormation.send(new DescribeStackResourcesCommand({ StackName: DISPATCHER_STACK })),
  ]);

  const dispatcherOutputs = dispatcher.Stacks?.[0]?.Outputs ?? [];
  const receiverOutputs = receiver.Stacks?.[0]?.Outputs ?? [];

  return {
    queueUrl: outputValue(
      dispatcherOutputs,
      'QueueUrl',
    ),
    deadLetterQueueUrl: outputValue(
      dispatcherOutputs,
      'DeadLetterQueueUrl',
    ),
    receiverUrl: outputValue(
      receiverOutputs,
      'ReceiverUrl',
    ),
    tableName: outputValue(
      receiverOutputs,
      'DeliveriesTableName',
    ),
    alarmName: alarmName(resources.StackResources ?? []),
  };
}

/** Posts to the receiver without a signature and resolves to its status, `undefined` if it never answered. */
async function unsignedStatus(receiverUrl: string): Promise<number | undefined> {
  try {
    const response = await fetch(
      new URL(
        '/ok',
        receiverUrl,
      ),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      },
    );

    return response.status;
  } catch {
    return undefined;
  }
}

/** Reads the delivery queue's `RedrivePolicy` attribute. */
async function redrivePolicy(queueUrl: string): Promise<string | undefined> {
  const { Attributes } = await sqs.send(new GetQueueAttributesCommand({
    QueueUrl: queueUrl,
    AttributeNames: ['RedrivePolicy'],
  }));

  return Attributes?.RedrivePolicy;
}

/** Enqueues one snake_case job per smoke path and resolves to the delivery id of each. */
async function sendJobs(targets: Targets): Promise<Record<SmokePath, string>> {
  const entries = await Promise.all(SMOKE_PATHS.map(async (path) => {
    const deliveryId = randomUUID();

    await sqs.send(new SendMessageCommand({
      QueueUrl: targets.queueUrl,
      MessageBody: JSON.stringify({
        delivery_id: deliveryId,
        url: new URL(
          path,
          targets.receiverUrl,
        ).toString(),
        event: `smoke.${path.slice(1)}`,
        created_at: new Date().toISOString(),
        payload: { path },
      }),
    }));

    return [
      path,
      deliveryId,
    ] as const;
  }));

  return Object.fromEntries(entries) as Record<SmokePath, string>;
}

/** Reads every receiver record of the given delivery ids. */
async function readRecords(
  tableName: string,
  deliveryIds: readonly string[],
): Promise<ReceiverRecord[]> {
  const pages = await Promise.all(deliveryIds.map(deliveryId => dynamo.send(new QueryCommand({
    TableName: tableName,
    KeyConditionExpression: 'deliveryId = :deliveryId',
    ExpressionAttributeValues: { ':deliveryId': { S: deliveryId } },
    ConsistentRead: true,
  }))));

  return pages.flatMap(page => (page.Items ?? []).map(item => ({
    deliveryId: item.deliveryId?.S ?? '',
    attempt: Number(item.attempt?.N),
  })));
}

/**
 * Reads a sample of the dead-letter queue without hiding it.
 *
 * @remarks
 * `VisibilityTimeout: 0` leaves every message visible, so the alarm, which counts visible messages,
 * still sees them. A short receive returns only some messages; the caller keeps them by id across
 * polls.
 */
async function sampleDeadLetters(deadLetterQueueUrl: string): Promise<Message[]> {
  const { Messages } = await sqs.send(new ReceiveMessageCommand({
    QueueUrl: deadLetterQueueUrl,
    MaxNumberOfMessages: MAX_MESSAGES_PER_RECEIVE,
    VisibilityTimeout: 0,
    WaitTimeSeconds: RECEIVE_WAIT_SECONDS,
    MessageAttributeNames: ['All'],
  }));

  return Messages ?? [];
}

/** Turns an SQS message into what the evaluation reads. */
function toDeadLetter(message: Message): DeadLetterMessage {
  const attempts = message.MessageAttributes?.attempts?.StringValue;

  return {
    body: message.Body ?? '',
    reason: message.MessageAttributes?.reason?.StringValue,
    attempts: attempts === undefined ? undefined : Number(attempts),
  };
}

/** Reads the states the alarm moved to since `startDate`. */
async function readAlarmStates(
  name: string,
  startDate: Date,
): Promise<string[]> {
  const { AlarmHistoryItems } = await cloudWatch.send(new DescribeAlarmHistoryCommand({
    AlarmName: name,
    HistoryItemType: 'StateUpdate',
    StartDate: startDate,
  }));

  return alarmStatesFromHistory((AlarmHistoryItems ?? []).flatMap(item => item.HistoryData ?? []));
}

/** Runs the smoke test and resolves to the process exit code. */
async function main(): Promise<number> {
  const deploy = deployCommand();

  const deployed = spawnSync(
    deploy.file,
    deploy.args,
    { stdio: 'inherit' },
  );

  if (deployed.status !== 0) {
    console.error('smoke: cdk deploy failed');

    return 1;
  }

  const targets = await readTargets();
  const startedAt = new Date();

  const fixed = {
    maxAttempts: SMOKE_SETTINGS.maxAttempts,
    unsignedStatus: await unsignedStatus(targets.receiverUrl),
    redrivePolicy: await redrivePolicy(targets.queueUrl),
    deliveryIds: await sendJobs(targets),
  };

  const deadLetters = new Map<string, DeadLetterMessage>();
  const deadline = startedAt.getTime() + TIMEOUT_MS;
  let observations: SmokeObservations;

  for (;;) {
    const [
      records,
      sample,
      alarmStates,
    ] = await Promise.all([
      readRecords(
        targets.tableName,
        Object.values(fixed.deliveryIds),
      ),
      sampleDeadLetters(targets.deadLetterQueueUrl),
      readAlarmStates(
        targets.alarmName,
        startedAt,
      ),
    ]);

    for (const message of sample) {
      deadLetters.set(
        message.MessageId ?? randomUUID(),
        toDeadLetter(message),
      );
    }

    observations = {
      ...fixed,
      records,
      deadLetters: [...deadLetters.values()],
      alarmStates,
    };

    if (
      isSettled(evaluate(
        observations,
        { isFinal: false },
      ))
      || Date.now() >= deadline
    ) {
      break;
    }

    await sleep(POLL_INTERVAL_MS);
  }

  const report = evaluate(
    observations,
    { isFinal: true },
  );

  console.log(formatReport(report));

  writeFileSync(
    REPORT_FILE,
    `${JSON.stringify(
      {
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        region: await sqs.config.region(),
        stacks: [
          DISPATCHER_STACK,
          RECEIVER_STACK,
        ],
        settings: SMOKE_SETTINGS,
        deliveryIds: fixed.deliveryIds,
        ...report,
      },
      null,
      JSON_INDENT,
    )}\n`,
  );

  console.log(`Report written to ${REPORT_FILE}; run \`npm run smoke:destroy\` to remove the stacks.`);

  return report.outcome === 'passed' ? 0 : 1;
}

process.exitCode = await main();
