import { DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import type { LambdaFunctionURLEvent, LambdaFunctionURLResult } from 'aws-lambda';

import { receive } from './receive.js';

// Composition root of the smoke receiver: the only module of smoke/ that reads `process.env` and
// creates AWS clients. `receive` holds the decision and is tested on its own; `npm run synth -c
// smoke=true` bundles this file.

const MILLISECONDS_PER_SECOND = 1000;

/**
 * Reads a required environment variable at cold start.
 *
 * @throws {@link Error} When the variable is unset or empty, so a misconfigured function fails loudly.
 */
function requiredEnvironment(name: string): string {
  const value = process.env[name];

  if (!value) {
    throw new Error(`missing environment variable ${name}`);
  }

  return value;
}

const signingSecretArn = requiredEnvironment('SIGNING_SECRET_ARN');
const tableName = requiredEnvironment('DELIVERIES_TABLE_NAME');
const secrets = new SecretsManagerClient({});
const dynamo = new DynamoDBClient({});

// Read once per container; a failed read is not cached, so the next request tries again.
let cachedSecret: Promise<string> | undefined;

/** Resolves to the dispatcher's signing secret, reading it on the first call of the container. */
function signingSecret(): Promise<string> {
  cachedSecret ??= secrets
    .send(new GetSecretValueCommand({ SecretId: signingSecretArn }))
    .then(({ SecretString }) => {
      if (!SecretString) {
        throw new Error('signing secret is empty');
      }

      return SecretString;
    })
    .catch((error: unknown) => {
      cachedSecret = undefined;

      throw error;
    });

  return cachedSecret;
}

/**
 * Lambda entry point for the function URL: verifies the request, records it and answers by path.
 *
 * @remarks
 * The body is checked as received, decoded from base64 first when the function URL encoded it, since
 * the signature covers the exact bytes the dispatcher sent.
 */
export async function handler(event: LambdaFunctionURLEvent): Promise<LambdaFunctionURLResult> {
  const rawBody = event.body ?? '';

  const body = event.isBase64Encoded
    ? Buffer.from(
        rawBody,
        'base64',
      ).toString('utf8')
    : rawBody;

  const {
    status,
    record,
  } = receive(
    {
      path: event.rawPath,
      body,
      headers: event.headers,
    },
    {
      secret: await signingSecret(),
      nowSeconds: Math.floor(Date.now() / MILLISECONDS_PER_SECOND),
    },
  );

  if (record !== undefined) {
    await dynamo.send(new PutItemCommand({
      TableName: tableName,
      Item: {
        deliveryId: { S: record.deliveryId },
        attempt: { N: String(record.attempt) },
        path: { S: record.path },
        status: { N: String(record.status) },
        receivedAt: { S: record.receivedAt },
        expiresAt: { N: String(record.expiresAt) },
      },
    }));
  }

  return { statusCode: status };
}
