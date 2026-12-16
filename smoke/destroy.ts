import { spawnSync } from 'node:child_process';

import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import {
  DeleteSecretCommand,
  DescribeSecretCommand,
  ListSecretsCommand,
  ResourceNotFoundException,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';

import {
  destroyCommand,
  DISPATCHER_STACK,
  outputValue,
} from './cdk.js';

// `npm run smoke:destroy`: destroys both smoke stacks, then deletes the smoke signing secret at
// once. CloudFormation deletes it with a recovery window, during which the secret still exists and
// its name is taken; this leaves nothing behind. Orchestration only, left out of coverage like
// `src/handler.ts`.

/** The tag CloudFormation puts on the resources it creates, naming their stack. */
const STACK_NAME_TAG = 'aws:cloudformation:stack-name';

const cloudFormation = new CloudFormationClient({});
const secrets = new SecretsManagerClient({});

/** Reads the signing secret's ARN from the dispatcher stack's outputs, `undefined` when the stack is gone. */
async function secretArnFromStack(): Promise<string | undefined> {
  try {
    const { Stacks } = await cloudFormation.send(new DescribeStacksCommand({ StackName: DISPATCHER_STACK }));

    return outputValue(
      Stacks?.[0]?.Outputs ?? [],
      'SigningSecretArn',
    );
  } catch {
    return undefined;
  }
}

/**
 * Finds the secrets CloudFormation created for the smoke dispatcher stack, including those already
 * scheduled for deletion, so a second `smoke:destroy` still finds a secret the first one left.
 */
async function secretArnsByTag(): Promise<string[]> {
  const { SecretList } = await secrets.send(new ListSecretsCommand({
    IncludePlannedDeletion: true,
    Filters: [
      {
        Key: 'tag-key',
        Values: [STACK_NAME_TAG],
      },
      {
        Key: 'tag-value',
        Values: [DISPATCHER_STACK],
      },
    ],
  }));

  return (SecretList ?? [])
    .filter(secret => secret.Tags?.some(tag => tag.Key === STACK_NAME_TAG
      && tag.Value === DISPATCHER_STACK) === true)
    .flatMap(secret => secret.ARN ?? []);
}

/** Deletes a secret without a recovery window, whether it exists or is scheduled for deletion. */
async function forceDelete(secretArn: string): Promise<void> {
  try {
    await secrets.send(new DescribeSecretCommand({ SecretId: secretArn }));
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      console.log(`smoke: secret ${secretArn} is already deleted`);

      return;
    }

    throw error;
  }

  await secrets.send(new DeleteSecretCommand({
    SecretId: secretArn,
    ForceDeleteWithoutRecovery: true,
  }));

  console.log(`smoke: secret ${secretArn} deleted without recovery`);
}

/** Destroys the smoke stacks and their signing secret, and resolves to the process exit code. */
async function main(): Promise<number> {
  // Read before the destroy: afterwards the stack and its outputs are gone.
  const fromStack = await secretArnFromStack();
  const destroy = destroyCommand();

  const destroyed = spawnSync(
    destroy.file,
    destroy.args,
    { stdio: 'inherit' },
  );

  if (destroyed.status !== 0) {
    console.error('smoke: cdk destroy failed; the signing secret is left for the next run');

    return 1;
  }

  const secretArns = new Set([
    ...(fromStack === undefined ? [] : [fromStack]),
    ...await secretArnsByTag(),
  ]);

  for (const secretArn of secretArns) {
    await forceDelete(secretArn);
  }

  return 0;
}

process.exitCode = await main();
