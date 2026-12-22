# Upgrading from Dify 1.13 to 1.18

[日本語](upgrade-1.13-to-1.18.ja.md)

This page describes how to upgrade an existing deployment of this project from Dify 1.13.x to Dify 1.18.0, and what changes in your AWS resources.

## What changes

- **web calls api inside the VPC.** Since Dify 1.15, the server side of the web container calls the API. The web container now reaches the API directly by an AWS Cloud Map private DNS name (`api.<namespace>.internal`). A Cloud Map namespace and a service for the API are added to the ECS cluster. These calls stay inside the VPC, so you do not need to change `allowedIPv4Cidrs` (unless you set `SERVER_CONSOLE_API_URL` for web by yourself).
- **Separate secrets for the inner API and the plugin daemon.** Two secrets are added to AWS Secrets Manager and used for `INNER_API_KEY_FOR_PLUGIN`, `PLUGIN_DAEMON_KEY`, `DIFY_INNER_API_KEY` and `SERVER_KEY`. They are created automatically. You do not need to do anything, and the credentials of your installed plugins keep working.
- **API server settings.** The api container sets `SERVER_WORKER_CONNECTIONS=100` (the Dify default is 10, which is not enough when the web container calls the API directly). The ECS service of the api waits 300 seconds (`healthCheckGracePeriod`) before it acts on failed health checks of a new task, because a new task takes about two minutes to start, including the database migration.

The Aurora database, Redis, the S3 bucket, the ALB and CloudFront are not replaced.

## Before you upgrade

1. Take a manual snapshot of the Aurora cluster. The database migration of Dify cannot be reverted, so this snapshot is the only way to go back to 1.13.

   ```sh
   aws rds create-db-cluster-snapshot \
     --db-cluster-identifier <your Aurora cluster identifier> \
     --db-cluster-snapshot-identifier dify-before-1-18
   ```

   Wait until the status of the snapshot is `available`.

2. Avoid running workflows during the upgrade. The old api task keeps serving for a short time after the new schema is applied.

3. If you set `customEcrRepositoryName`, copy the new images to the repository with `npx ts-node scripts/copy-to-ecr.ts` after you change the versions in the next step.

4. If you set `SERVER_CONSOLE_API_URL` for web in `additionalEnvironmentVariables` for an earlier version, remove it so that the web container uses the Cloud Map URL.

## Upgrade

1. Change the versions in [`bin/cdk.ts`](../bin/cdk.ts).

   ```ts
   difyImageTag: '1.18.0',
   difyPluginDaemonImageTag: '0.6.10-local',
   ```

2. Run `npx cdk diff` and check that only the ECS resources, the Cloud Map resources, the new secrets, IAM policies and security group rules change.

3. Run `npx cdk deploy --all`. The database migration runs automatically when the new api task starts (see [Upgrading Dify without automatic migration](../README.md#upgrading-dify-without-automatic-migration) if you want to run it by yourself).

## During and after the upgrade

- For the first few minutes, the new api task uses the CPU fully while it runs the migration. The ALB may report the new task as unhealthy for a short time, and a few requests may fail with HTTP 502. It settles in a few minutes. No data is lost.
- After the deployment, sign in and check that your apps, knowledge bases and plugins are listed.

## Going back to 1.13

Do not deploy the 1.13 images on the database that is already migrated to 1.18. To go back, restore the snapshot you took before the upgrade (see [Restoring from a DB cluster snapshot](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-restore-snapshot.html)).

## Optional: enabling Dify Agent

Dify 1.18 adds the Agent (agent_backend and local_sandbox). This project provides the `AgentServices` construct ([`agent.ts`](../lib/constructs/dify-services/agent.ts)). It is not enabled by default.

Prerequisites:

- The VPC is created by this stack. An existing VPC (`vpcId`) is not supported.
- `customEcrRepositoryName` is set, and the images are copied with `npx ts-node scripts/copy-to-ecr.ts`. The script also copies the images of the Agent (`dify-agent-backend`, `dify-agent-local-sandbox`, only when `difyImageTag` is 1.18.0 or later) and the Squid image used on a closed network.

Add the construct after `DifyOnAwsStack` in [`bin/cdk.ts`](../bin/cdk.ts):

```ts
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import { Redis } from '../lib/constructs/redis';
import { ApiService } from '../lib/constructs/dify-services/api';
import { WebService } from '../lib/constructs/dify-services/web';
import { AgentServices } from '../lib/constructs/dify-services/agent';

const stack = new DifyOnAwsStack(app, 'DifyOnAwsStack', { /* ... */ });
new AgentServices(stack, 'Agent', {
  cluster: stack.node.findChild('Cluster') as ecs.Cluster,
  vpc: stack.node.findChild('Vpc') as ec2.Vpc,
  redis: stack.node.findChild('Redis') as Redis,
  storageBucket: stack.node.findChild('StorageBucket') as Bucket,
  api: stack.node.findChild('ApiService') as ApiService,
  web: stack.node.findChild('WebService') as WebService,
  imageTag: '1.18.0',
});
```

Notes:

- The jobs of local_sandbox can reach only the Squid forward proxy, the VPC endpoints and EFS. Squid uses the upstream configuration files of Dify 1.18.0; only the two `dstdomain` lines are replaced with the Cloud Map names when the stack is synthesized (see [`squid/UPSTREAM.md`](../lib/constructs/dify-services/squid/UPSTREAM.md)).
- In the Community edition, the preview (draft run) of an Agent is not available. Publish the Agent and call it through the Service API.
