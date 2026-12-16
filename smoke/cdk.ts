import { createRequire } from 'node:module';

// What `smoke/run.ts` and `smoke/destroy.ts` share: the smoke stacks, their settings and the CDK
// command lines, kept pure so they are unit-tested apart from AWS.

/** The dispatcher stack of a smoke deploy, as `infra/context.ts` names it for `smoke=true`. */
export const DISPATCHER_STACK = 'WebhookDispatcherSmoke';

/** The receiver stack `infra/app.ts` adds for `smoke=true`. */
export const RECEIVER_STACK = 'WebhookSmokeReceiver';

/**
 * The CDK context of a smoke deploy: short retries, so `/flaky` gives up within seconds.
 *
 * @remarks
 * `maxAttempts` is also what the evaluation expects: that many `/flaky` deliveries, and a redrive
 * `maxReceiveCount` two above it.
 */
export const SMOKE_SETTINGS = {
  maxAttempts: 2,
  backoffBaseSeconds: 2,
  backoffMaxSeconds: 8,
} as const;

/** A program and its arguments, ready for `spawnSync`. */
interface Command {
  readonly file: string;
  readonly args: readonly string[];
}

/**
 * Builds the command that runs the repository's own CDK CLI with `args`.
 *
 * @remarks
 * The CLI is started with the running Node.js binary and the resolved path of `aws-cdk/bin/cdk`,
 * so the command depends neither on `PATH` nor on a globally installed CDK.
 */
function cdk(args: readonly string[]): Command {
  return {
    file: process.execPath,
    args: [
      createRequire(import.meta.url).resolve('aws-cdk/bin/cdk'),
      ...args,
    ],
  };
}

/** Builds the `cdk deploy` of both smoke stacks with {@link SMOKE_SETTINGS}, without approval prompts. */
export function deployCommand(): Command {
  return cdk([
    'deploy',
    DISPATCHER_STACK,
    RECEIVER_STACK,
    '--require-approval',
    'never',
    '-c',
    'smoke=true',
    ...Object.entries(SMOKE_SETTINGS).flatMap(([
      key,
      value,
    ]) => [
      '-c',
      `${key}=${value}`,
    ]),
  ]);
}

/** Builds the `cdk destroy` of both smoke stacks, without the confirmation prompt. */
export function destroyCommand(): Command {
  return cdk([
    'destroy',
    DISPATCHER_STACK,
    RECEIVER_STACK,
    '--force',
    '-c',
    'smoke=true',
  ]);
}

/** One output of a CloudFormation stack, as `DescribeStacks` returns it. */
interface StackOutput {
  readonly OutputKey?: string | undefined;
  readonly OutputValue?: string | undefined;
}

/**
 * Finds the value of one stack output by its key.
 *
 * @throws {@link Error} When the stack has no such output, which means it is not the smoke stack
 * this code expects.
 */
export function outputValue(
  outputs: readonly StackOutput[],
  key: string,
): string {
  const value = outputs.find(output => output.OutputKey === key)?.OutputValue;

  if (value === undefined) {
    throw new Error(`stack output ${key} not found`);
  }

  return value;
}

/** One resource of a CloudFormation stack, as `DescribeStackResources` returns it. */
interface StackResource {
  readonly LogicalResourceId?: string | undefined;
  readonly ResourceType?: string | undefined;
  readonly PhysicalResourceId?: string | undefined;
}

/**
 * Finds the name of the dispatcher stack's `DeadLettersAlarm` among the stack's resources.
 *
 * @remarks
 * CDK gives the alarm a logical id that starts with `DeadLettersAlarm` and ends with a hash, and the
 * physical id of an `AWS::CloudWatch::Alarm` is its name.
 *
 * @throws {@link Error} When the stack has no such alarm.
 */
export function alarmName(resources: readonly StackResource[]): string {
  const name = resources.find(resource => resource.ResourceType === 'AWS::CloudWatch::Alarm'
    && resource.LogicalResourceId?.startsWith('DeadLettersAlarm') === true)?.PhysicalResourceId;

  if (name === undefined) {
    throw new Error(`DeadLettersAlarm not found in stack ${DISPATCHER_STACK}`);
  }

  return name;
}
