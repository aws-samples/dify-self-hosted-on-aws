import { readFileSync } from 'fs';
import { Aws, Duration, Lazy, Stack } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import { IBucket } from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { join } from 'path';
import { Redis } from '../redis';
import { ApiService } from './api';
import { WebService } from './web';

export interface AgentServicesProps {
  cluster: ecs.ICluster;
  vpc: ec2.IVpc;
  redis: Redis;
  api: ApiService;
  web: WebService;
  storageBucket: IBucket;

  /**
   * The image tag of langgenius/dify-agent-backend. Use the same version as the api and web.
   */
  imageTag: string;

  /**
   * The security group IDs of the existing interface VPC endpoints (ECR api, ECR dkr, Secrets Manager and
   * CloudWatch Logs, with private DNS enabled). Required with an existing VPC, and ignored with a VPC created by
   * this stack.
   */
  vpcEndpointSecurityGroupIds?: string[];
}

/**
 * Dify Agent (agent_backend, local_sandbox and the Squid forward proxy for local_sandbox) in the cluster of the
 * api service. The services call each other through the Cloud Map private DNS namespace of the cluster.
 *
 * local_sandbox can reach only Squid, the VPC endpoints and EFS. Squid can reach only
 * agent_backend /agent-stub/ and api /files/ among the private addresses.
 *
 * This construct is created by DifyOnAwsStack (`enableAgent: true`) after the api and web are created.
 * It changes the task definitions of the api and web (the AGENT_BACKEND_* and NEXT_PUBLIC_ENABLE_AGENT_V2* variables).
 *
 * All images are the upstream images, not modified. Squid gets the upstream config files of `squid/` as
 * environment variables.
 *
 * Prerequisites:
 * - `customEcrRepositoryName` is set, and the repository has the images `dify-agent-backend_<imageTag>` and
 *   `dify-agent-local-sandbox_<imageTag>` (copy them like the other images). In a closed VPC (`vpcIsolated: true`,
 *   or an existing VPC with only isolated subnets) it also has `ubuntu-squid_<first 12 characters of the digest>`.
 * - With an existing VPC (`vpcId`), `vpcEndpointSecurityGroupIds` is set. The VPC already has the interface
 *   endpoints of ECR api, ECR dkr, Secrets Manager and CloudWatch Logs (private DNS), and the S3 gateway endpoint
 *   associated with the route tables of the private (or isolated) subnets. No endpoint is created.
 */
export class AgentServices extends Construct {
  constructor(scope: Construct, id: string, props: AgentServicesProps) {
    super(scope, id);

    const { cluster, vpc, redis, api, web, storageBucket } = props;
    const existingVpc = !(vpc instanceof ec2.Vpc);
    if (existingVpc && props.vpcEndpointSecurityGroupIds == null) {
      throw new Error(
        'AgentServices with an existing VPC (vpcId) requires vpcEndpointSecurityGroupIds (agentVpcEndpointSecurityGroupIds ' +
          'of the stack): the security groups of the existing VPC endpoints of ECR api, ECR dkr, Secrets Manager and ' +
          'CloudWatch Logs.',
      );
    }
    const stack = Stack.of(this);
    const customRepository = stack.node.tryFindChild('CustomRepository') as ecr.IRepository | undefined;
    if (customRepository == null) {
      throw new Error(
        'AgentServices requires customEcrRepositoryName. Copy the images of agent_backend and local_sandbox to the ' +
          'repository like the other images (see the README).',
      );
    }
    const ns = cluster.defaultCloudMapNamespace!.namespaceName;
    const agentBackendHost = `agent-backend.${ns}`;
    const apiHost = `api.${ns}`;
    const sandboxHost = `local-sandbox.${ns}`;
    const squidHost = `squid.${ns}`;
    const agentBackendPort = 5050;
    const sandboxPort = 5004;
    const squidPort = 3128;
    const closed = vpc.privateSubnets.length === 0 && vpc.isolatedSubnets.length > 0;
    const privateSubnets: ec2.SubnetSelection = {
      subnetType: closed ? ec2.SubnetType.PRIVATE_ISOLATED : ec2.SubnetType.PRIVATE_WITH_EGRESS,
    };
    const x86 = { cpuArchitecture: ecs.CpuArchitecture.X86_64 };

    // ---- secrets ----
    const secret = (name: string, passwordLength: number) =>
      new secretsmanager.Secret(this, name, { generateSecretString: { passwordLength, excludePunctuation: true } });
    // Bearer token of the control API of agent_backend (DIFY_AGENT_API_TOKEN = AGENT_BACKEND_API_TOKEN of api and worker)
    const agentApiToken = secret('AgentApiToken', 42);
    // Bearer token of shellctl in local_sandbox
    const shellctlToken = secret('ShellctlToken', 42);
    // The root secret of the Agent Stub tokens: unpadded base64url text that decodes to 32 bytes (43 characters)
    const serverSecretKey = secret('ServerSecretKey', 43);
    // db 2 of the same ElastiCache as api (db 0) and celery (db 1)
    const redisUrl = new ssm.StringParameter(this, 'RedisUrl', {
      stringValue: `rediss://:${redis.secret.secretValue.unsafeUnwrap()}@${redis.endpoint}:${redis.port}/2?ssl_cert_reqs=required`,
    });

    // ---- EFS: Home and Workspace of local_sandbox ----
    const fileSystem = new efs.FileSystem(this, 'FileSystem', {
      vpc,
      vpcSubnets: privateSubnets,
      encrypted: true,
      // The mount is not authorized by IAM (the task role of local_sandbox has no permissions). The SG allows only local_sandbox.
      allowAnonymousAccess: true,
    });
    const posixUser = { uid: '1000', gid: '1000' };
    const accessPoint = (name: string, path: string) =>
      fileSystem.addAccessPoint(name, {
        path,
        posixUser,
        createAcl: { ownerUid: posixUser.uid, ownerGid: posixUser.gid, permissions: '755' },
      });
    const homeAccessPoint = accessPoint('Home', '/home');
    const workspaceAccessPoint = accessPoint('Workspace', '/workspace');

    // ---- agent_backend ----
    const agentTask = new ecs.FargateTaskDefinition(this, 'AgentBackendTask', {
      cpu: 512,
      memoryLimitMiB: 1024,
      runtimePlatform: x86,
    });
    agentTask.addContainer('AgentBackend', {
      image: ecs.ContainerImage.fromEcrRepository(customRepository, `dify-agent-backend_${props.imageTag}`),
      environment: {
        DIFY_AGENT_PLUGIN_DAEMON_URL: `http://${apiHost}:5002`,
        DIFY_AGENT_INNER_API_URL: api.internalUrl,
        DIFY_AGENT_RUNTIME_BACKEND: 'local',
        DIFY_AGENT_LOCAL_SANDBOX_ENDPOINT: `http://${sandboxHost}:${sandboxPort}`,
        // http:// (not https://) so that Squid sees the path and applies the ACL of the paths
        DIFY_AGENT_STUB_API_BASE_URL: `http://${agentBackendHost}:${agentBackendPort}/agent-stub`,
        DIFY_AGENT_SANDBOX_FILES_BASE_URL: api.internalUrl,
      },
      secrets: {
        DIFY_AGENT_REDIS_URL: ecs.Secret.fromSsmParameter(redisUrl),
        DIFY_AGENT_PLUGIN_DAEMON_API_KEY: ecs.Secret.fromSecretsManager(api.pluginDaemonKey),
        DIFY_AGENT_INNER_API_KEY: ecs.Secret.fromSecretsManager(api.innerApiKey),
        DIFY_AGENT_LOCAL_SANDBOX_AUTH_TOKEN: ecs.Secret.fromSecretsManager(shellctlToken),
        DIFY_AGENT_SERVER_SECRET_KEY: ecs.Secret.fromSecretsManager(serverSecretKey),
        DIFY_AGENT_API_TOKEN: ecs.Secret.fromSecretsManager(agentApiToken),
      },
      logging: ecs.LogDriver.awsLogs({ streamPrefix: 'log' }),
      portMappings: [{ containerPort: agentBackendPort }],
      healthCheck: {
        // the image has no curl
        command: [
          'CMD',
          'python',
          '-c',
          `import urllib.request; urllib.request.urlopen('http://127.0.0.1:${agentBackendPort}/openapi.json', timeout=3)`,
        ],
        interval: Duration.seconds(15),
        startPeriod: Duration.seconds(30),
        timeout: Duration.seconds(5),
        retries: 3,
      },
    });
    const agentBackend = new ecs.FargateService(this, 'AgentBackendService', {
      cluster,
      taskDefinition: agentTask,
      desiredCount: 1,
      enableExecuteCommand: false,
      cloudMapOptions: { name: 'agent-backend', dnsTtl: Duration.seconds(10) },
    });

    // ---- Squid (forward proxy of local_sandbox) ----
    const squidTask = new ecs.FargateTaskDefinition(this, 'SquidTask', {
      cpu: 512,
      memoryLimitMiB: 1024,
      runtimePlatform: x86,
    });
    squidTask.addContainer('Squid', {
      image: closed
        ? ecs.ContainerImage.fromEcrRepository(customRepository, SQUID_ECR_TAG)
        : ecs.ContainerImage.fromRegistry(`ubuntu/squid@${SQUID_DIGEST}`),
      entryPoint: [
        'sh',
        '-c',
        [
          'set -eu',
          ...SQUID_FILES.map(({ env, path }) => `printf '%s' "$${env}" > ${path}`),
          'chmod +x /docker-entrypoint.sh',
          'exec /docker-entrypoint.sh',
        ].join('\n'),
      ],
      environment: {
        HTTP_PORT: squidPort.toString(),
        COREDUMP_DIR: '/var/spool/squid',
        ...Object.fromEntries(
          SQUID_FILES.map(({ env, file }) => {
            const text = readFileSync(join(__dirname, 'squid', file), 'utf8');
            return [env, file === SQUID_AGENT_CONF ? replaceDstdomains(text, agentBackendHost, apiHost) : text];
          }),
        ),
      },
      logging: ecs.LogDriver.awsLogs({ streamPrefix: 'log' }),
      portMappings: [{ containerPort: squidPort }],
    });
    const squid = new ecs.FargateService(this, 'SquidService', {
      cluster,
      taskDefinition: squidTask,
      desiredCount: 1,
      enableExecuteCommand: false,
      cloudMapOptions: { name: 'squid', dnsTtl: Duration.seconds(10) },
    });

    // ---- local_sandbox ----
    // The egress is limited to Squid, the VPC endpoints, EFS and S3 (image layers); the rules are added below.
    const sandboxSecurityGroup = new ec2.SecurityGroup(this, 'LocalSandboxSecurityGroup', {
      vpc,
      allowAllOutbound: false,
    });
    const sandboxTask = new ecs.FargateTaskDefinition(this, 'LocalSandboxTask', {
      cpu: 1024,
      memoryLimitMiB: 2048,
      runtimePlatform: x86,
    });
    sandboxTask.addVolume({
      name: 'home',
      efsVolumeConfiguration: {
        fileSystemId: fileSystem.fileSystemId,
        transitEncryption: 'ENABLED',
        authorizationConfig: { accessPointId: homeAccessPoint.accessPointId },
      },
    });
    sandboxTask.addVolume({
      name: 'workspace',
      efsVolumeConfiguration: {
        fileSystemId: fileSystem.fileSystemId,
        transitEncryption: 'ENABLED',
        authorizationConfig: { accessPointId: workspaceAccessPoint.accessPointId },
      },
    });
    const sandboxContainer = sandboxTask.addContainer('LocalSandbox', {
      image: ecs.ContainerImage.fromEcrRepository(customRepository, `dify-agent-local-sandbox_${props.imageTag}`),
      command: ['shellctl', 'serve', '--listen', `0.0.0.0:${sandboxPort}`, '--require-auth-token'],
      environment: {
        HTTP_PROXY: `http://${squidHost}:${squidPort}`,
        HTTPS_PROXY: `http://${squidHost}:${squidPort}`,
        NO_PROXY: 'localhost,127.0.0.1',
        // keep the SQLite database and the tmux socket of shellctl out of EFS
        XDG_DATA_HOME: '/tmp/shellctl',
      },
      secrets: { SHELLCTL_AUTH_TOKEN: ecs.Secret.fromSecretsManager(shellctlToken) },
      logging: ecs.LogDriver.awsLogs({ streamPrefix: 'log' }),
      portMappings: [{ containerPort: sandboxPort }],
      healthCheck: {
        command: ['CMD-SHELL', `curl -f http://localhost:${sandboxPort}/healthz || exit 1`],
        interval: Duration.seconds(30),
        startPeriod: Duration.seconds(10),
        timeout: Duration.seconds(5),
        retries: 3,
      },
    });
    sandboxContainer.addMountPoints(
      { containerPath: '/home/dify', sourceVolume: 'home', readOnly: false },
      { containerPath: '/workspace', sourceVolume: 'workspace', readOnly: false },
    );
    const localSandbox = new ecs.FargateService(this, 'LocalSandboxService', {
      cluster,
      taskDefinition: sandboxTask,
      desiredCount: 1,
      // never two tasks at once: the state of the jobs is in the task
      minHealthyPercent: 0,
      maxHealthyPercent: 100,
      securityGroups: [sandboxSecurityGroup],
      enableExecuteCommand: false,
      cloudMapOptions: { name: 'local-sandbox', dnsTtl: Duration.seconds(10) },
    });

    // ---- security groups ----
    localSandbox.connections.allowFrom(agentBackend, ec2.Port.tcp(sandboxPort));
    squid.connections.allowFrom(localSandbox, ec2.Port.tcp(squidPort));
    fileSystem.connections.allowDefaultPortFrom(localSandbox);
    agentBackend.connections.allowFrom(api.service, ec2.Port.tcp(agentBackendPort));
    agentBackend.connections.allowFrom(squid, ec2.Port.tcp(agentBackendPort));
    api.allowFrom(agentBackend);
    api.allowFrom(squid);
    api.service.connections.allowFrom(agentBackend, ec2.Port.tcp(5002));
    redis.connections.allowDefaultPortFrom(agentBackend);
    // S3 (the layers of the images in ECR) is reached through the gateway endpoint
    const s3PrefixList = ec2.PrefixList.fromLookup(this, 'S3PrefixList', {
      prefixListName: `com.amazonaws.${stack.region}.s3`,
    });
    sandboxSecurityGroup.addEgressRule(ec2.Peer.prefixList(s3PrefixList.prefixListId), ec2.Port.tcp(443));

    // ---- Main, Worker and web ----
    const apiTask = api.service.taskDefinition;
    for (const name of ['Main', 'Worker']) {
      const container = apiTask.findContainer(name)!;
      container.addEnvironment('AGENT_BACKEND_BASE_URL', `http://${agentBackendHost}:${agentBackendPort}`);
      container.addSecret('AGENT_BACKEND_API_TOKEN', ecs.Secret.fromSecretsManager(agentApiToken));
    }
    const webMain = web.service.taskDefinition.findContainer('Main')!;
    webMain.addEnvironment('NEXT_PUBLIC_ENABLE_AGENT_V2', 'true');
    webMain.addEnvironment('NEXT_PUBLIC_ENABLE_AGENT_V2_IN_CHATFLOW', 'true');

    // ---- VPC endpoints ----
    if (existingVpc) {
      props.vpcEndpointSecurityGroupIds!.forEach((id, i) => {
        const endpointSecurityGroup = ec2.SecurityGroup.fromSecurityGroupId(this, `VpcEndpointSecurityGroup${i}`, id);
        for (const service of [localSandbox, agentBackend, squid]) {
          endpointSecurityGroup.connections.allowFrom(service, ec2.Port.tcp(443));
        }
      });
      localSandbox.node.addDependency(fileSystem.mountTargetsAvailable);
      return;
    }

    // The closed VPC already has the endpoints (private DNS) and the S3 gateway of VpcEndpoints, and a second
    // endpoint of the same service cannot be created. local_sandbox is only allowed to use the existing ones.
    if (closed) {
      const existingEndpoints = ['.ecr.api', '.ecr.dkr', '.secretsmanager', '.logs'].map((suffix) => {
        const found = stack.node
          .findAll()
          .filter(
            (c): c is ec2.InterfaceVpcEndpoint =>
              c instanceof ec2.InterfaceVpcEndpoint &&
              JSON.stringify(stack.resolve((c.node.defaultChild as ec2.CfnVPCEndpoint).serviceName)).includes(
                `${suffix}"`,
              ),
          );
        if (found.length !== 1) {
          throw new Error(
            `AgentServices needs exactly one existing "${suffix}" VPC endpoint in the closed VPC, found ${found.length}`,
          );
        }
        found[0].connections.allowFrom(localSandbox, ec2.Port.tcp(443));
        return found[0];
      });
      localSandbox.node.addDependency(...existingEndpoints);
      localSandbox.node.addDependency(fileSystem.mountTargetsAvailable);
      return;
    }

    // The endpoints (private DNS and the route tables) are used by all tasks in the VPC, so the policies allow the
    // execution roles and the task roles of all task definitions in the stack. The sets are collected when the
    // template is synthesized, so that task definitions, log groups and secrets added later are included.
    const all = () => stack.node.findAll();
    const roleArns = Lazy.list({
      produce: () => {
        const arns = new Set<string>();
        for (const c of all()) {
          if (!(c instanceof ecs.TaskDefinition)) continue;
          if (c.executionRole) arns.add(c.executionRole.roleArn);
          arns.add(c.taskRole.roleArn);
        }
        return [...arns];
      },
    });
    const repositoryArns = Lazy.list({
      produce: () => [...new Set(all().flatMap((c) => (c instanceof ecr.RepositoryBase ? [c.repositoryArn] : [])))],
    });
    const logGroupArns = Lazy.list({
      produce: () => all().flatMap((c) => (c instanceof logs.CfnLogGroup ? [c.attrArn] : [])),
    });
    const secretArns = Lazy.list({
      produce: () =>
        all().flatMap((c) => {
          if (c instanceof secretsmanager.CfnSecret) return [c.ref];
          // a secret referred by its name (a partial ARN has no random suffix)
          if (c instanceof Construct && !isSecretOrAttachment(c) && 'secretArn' in c && 'secretName' in c) {
            const { secretArn, secretFullArn } = c as unknown as secretsmanager.ISecret;
            return [secretFullArn ?? `${secretArn}-??????`];
          }
          return [];
        }),
    });
    // The statements of the roles. Resource and Principal of a statement are one list token each.
    const forRoles = (actions: string[], resources: string | string[]) =>
      iam.PolicyStatement.fromJson({
        Effect: 'Allow',
        Action: actions,
        Resource: resources,
        Principal: { AWS: roleArns },
      });

    const interfaceEndpoint = (name: string, service: ec2.InterfaceVpcEndpointAwsService) => {
      const endpoint = new ec2.InterfaceVpcEndpoint(this, name, { vpc, service, subnets: privateSubnets });
      endpoint.connections.allowFrom(localSandbox, ec2.Port.tcp(443));
      return endpoint;
    };
    const ecrApi = interfaceEndpoint('EcrApiEndpoint', ec2.InterfaceVpcEndpointAwsService.ECR);
    const ecrDocker = interfaceEndpoint('EcrDockerEndpoint', ec2.InterfaceVpcEndpointAwsService.ECR_DOCKER);
    for (const endpoint of [ecrApi, ecrDocker]) {
      endpoint.addToPolicy(forRoles(['ecr:GetAuthorizationToken'], '*'));
      endpoint.addToPolicy(
        forRoles(
          ['ecr:BatchCheckLayerAvailability', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchGetImage'],
          repositoryArns,
        ),
      );
    }
    const logsEndpoint = interfaceEndpoint('LogsEndpoint', ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS);
    logsEndpoint.addToPolicy(forRoles(['logs:CreateLogStream', 'logs:PutLogEvents'], logGroupArns));
    const secretsEndpoint = interfaceEndpoint(
      'SecretsManagerEndpoint',
      ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
    );
    secretsEndpoint.addToPolicy(forRoles(['secretsmanager:GetSecretValue'], secretArns));

    // Only the private route tables: the public subnets have only the ALB and the NAT.
    // From these subnets, S3 of the same region is allowed only for the buckets below.
    const s3Gateway = new ec2.GatewayVpcEndpoint(this, 'S3Endpoint', {
      vpc,
      service: ec2.GatewayVpcEndpointAwsService.S3,
      subnets: [privateSubnets],
    });
    // The layers of the images in ECR (the same statement as the example of the ECR documentation)
    s3Gateway.addToPolicy(
      new iam.PolicyStatement({
        principals: [new iam.AnyPrincipal()],
        actions: ['s3:GetObject'],
        resources: [`arn:${Aws.PARTITION}:s3:::prod-${stack.region}-starport-layer-bucket/*`],
      }),
    );
    // The bucket of Dify (storage of the api, plugins)
    s3Gateway.addToPolicy(
      new iam.PolicyStatement({
        principals: [new iam.AnyPrincipal()],
        actions: ['s3:*'],
        resources: [storageBucket.bucketArn, storageBucket.arnForObjects('*')],
      }),
    );

    // local_sandbox cannot pull its image or read its secret before the endpoints and the EFS mount targets exist
    localSandbox.node.addDependency(ecrApi, ecrDocker, logsEndpoint, secretsEndpoint, s3Gateway);
    localSandbox.node.addDependency(fileSystem.mountTargetsAvailable);
  }
}

const isSecretOrAttachment = (c: Construct): boolean =>
  c instanceof secretsmanager.Secret || c instanceof secretsmanager.SecretTargetAttachment;

export const SQUID_DIGEST = 'sha256:6a097f68bae708cedbabd6188d68c7e2e7a38cedd05a176e1cc0ba29e3bbe029';
export const SQUID_ECR_TAG = `ubuntu-squid_${SQUID_DIGEST.slice('sha256:'.length, 'sha256:'.length + 12)}`;

const SQUID_AGENT_CONF = 'squid-agent.conf.template';
const SQUID_FILES = [
  { file: SQUID_AGENT_CONF, env: 'SQUID_AGENT_CONF_TEMPLATE', path: '/etc/squid/squid.conf.template' },
  {
    file: 'squid-common.conf.template',
    env: 'SQUID_COMMON_CONF_TEMPLATE',
    path: '/etc/squid/dify_common.conf.template',
  },
  { file: 'docker-agent-entrypoint.sh', env: 'SQUID_AGENT_ENTRYPOINT', path: '/docker-entrypoint.sh' },
];

/**
 * Replaces the destination of the two `acl <name> dstdomain <host>` lines of the upstream agent config
 * (agent_backend and api) with the Cloud Map host names. Each line must be found exactly once.
 */
const replaceDstdomains = (conf: string, agentBackendHost: string, apiHost: string): string => {
  const replaceOne = (text: string, name: string, host: string) => {
    const line = new RegExp(`^(acl[ \\t]+\\S+[ \\t]+dstdomain[ \\t]+)${name}[ \\t]*$`, 'gm');
    const found = text.match(line)?.length ?? 0;
    if (found !== 1) {
      throw new Error(
        `Squid ACL: expected exactly 1 line matching "dstdomain ${name}" in ${SQUID_AGENT_CONF}, found ${found}`,
      );
    }
    return text.replace(line, (_, head: string) => head + host);
  };
  return replaceOne(replaceOne(conf, 'agent_backend', agentBackendHost), 'api', apiHost);
};
