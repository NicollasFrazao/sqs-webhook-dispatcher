import { App, type Environment } from 'aws-cdk-lib';

import { WebhookDispatcherStack } from './stack.js';

const app = new App();

// Deploys to the account and region of the current AWS credentials.
const env: Environment = {
  ...(process.env.CDK_DEFAULT_ACCOUNT && { account: process.env.CDK_DEFAULT_ACCOUNT }),
  ...(process.env.CDK_DEFAULT_REGION && { region: process.env.CDK_DEFAULT_REGION }),
};

// Set only during a signing key rotation: `cdk deploy -c previousSigningSecretArn=<arn>`.
const previousSigningSecretArn: unknown = app.node.tryGetContext('previousSigningSecretArn');

new WebhookDispatcherStack(
  app,
  'WebhookDispatcher',
  {
    env,
    ...(typeof previousSigningSecretArn === 'string' && previousSigningSecretArn !== '' && { previousSigningSecretArn }),
  },
);
