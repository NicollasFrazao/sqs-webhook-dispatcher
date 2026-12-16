import { App, type Environment } from 'aws-cdk-lib';

import { readDeployment } from './context.js';
import { WebhookDispatcherStack } from './stack.js';

const app = new App();

// Deploys to the account and region of the current AWS credentials.
const env: Environment = {
  ...(process.env.CDK_DEFAULT_ACCOUNT && { account: process.env.CDK_DEFAULT_ACCOUNT }),
  ...(process.env.CDK_DEFAULT_REGION && { region: process.env.CDK_DEFAULT_REGION }),
};

// Context values (`cdk deploy -c key=value`) are parsed and validated in context.ts.
const {
  stackId,
  props,
} = readDeployment(key => app.node.tryGetContext(key) as unknown);

new WebhookDispatcherStack(
  app,
  stackId,
  {
    env,
    ...props,
  },
);
