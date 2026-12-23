import { createHash } from 'crypto';
import * as cdk from 'aws-cdk-lib';
import { Cluster, ContainerInsights } from 'aws-cdk-lib/aws-ecs';
import { Construct } from 'constructs';
import { Postgres } from './constructs/postgres';
import { Redis } from './constructs/redis';
import { BlockPublicAccess, Bucket, ObjectOwnership } from 'aws-cdk-lib/aws-s3';
import { WebService } from './constructs/dify-services/web';
import { ApiService } from './constructs/dify-services/api';
import { Alb } from './constructs/alb';
import { HostedZone } from 'aws-cdk-lib/aws-route53';
import { AlbWithCloudFront } from './constructs/alb-with-cloudfront';
import { ICertificate } from 'aws-cdk-lib/aws-certificatemanager';
import { Repository } from 'aws-cdk-lib/aws-ecr';
import { createVpc } from './constructs/vpc';
import { EnvironmentProps } from './environment-props';
import { EmailService } from './constructs/email';
import { AgentServices } from './constructs/dify-services/agent';

/**
 * Mostly inherited from EnvironmentProps
 */
export interface DifyOnAwsStackProps extends cdk.StackProps, Omit<EnvironmentProps, 'awsRegion' | 'awsAccount'> {
  readonly cloudFrontWebAclArn?: string;
  readonly cloudFrontCertificate?: ICertificate;
}

export class DifyOnAwsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: DifyOnAwsStackProps) {
    super(scope, id, { ...props, description: 'Dify on AWS (uksb-zea0rh9k0v)' });

    const {
      difyImageTag: imageTag = 'latest',
      difySandboxImageTag: sandboxImageTag = 'latest',
      difyPluginDaemonImageTag: pluginDaemonImageTag = 'main-local',
      allowAnySyscalls = false,
      useCloudFront = true,
      internalAlb = false,
      useFargateSpot = false,
      subDomain = 'dify',
      apiServiceCpu = 1024,
      apiServiceMemoryLimitMiB = 4096,
    } = props;

    if (props.vpcId && (props.vpcIsolated != null || props.useNatInstance != null)) {
      throw new Error(
        `When you import an existing VPC (${props.vpcId}), you cannot set useNatInstance or vpcIsolated properties!`,
      );
    }

    if (useCloudFront && props.internalAlb != null) {
      throw new Error(`You cannot set internalAlb property when useCloudFront is true!`);
    }

    if (props.enableAgent && props.customEcrRepositoryName == null) {
      throw new Error(
        'enableAgent requires customEcrRepositoryName. Copy the images of agent_backend and local_sandbox to the ' +
          'repository like the other images (see the README).',
      );
    }

    if (props.domainName == null && props.subDomain != null) {
      throw new Error('You cannot set subDomain property without domainName!');
    }

    if (props.setupEmail && props.domainName == null) {
      throw new Error('You cannot enable setupEmailServer without domainName!');
    }

    {
      const filtered = (props.additionalEnvironmentVariables ?? [])
        .map((v) => v.value)
        .filter((v) => typeof v != 'string' && 'secretName' in v)
        .filter((v) => /-......$/.test(v.secretName))
        .map((v) => v.secretName);
      if (filtered.length > 0) {
        // https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_secretsmanager.Secret.html#static-fromwbrsecretwbrnamewbrv2scope-id-secretname
        throw new Error(`secretName cannot ends with a hyphen and 6 characters! ${filtered.join(', ')}`);
      }
    }

    if (!props.useCloudFront && props.domainName == null && !internalAlb) {
      cdk.Annotations.of(this).addWarningV2(
        'Dify:albWithoutEncryption',
        'You are exposing ALB to the Internet without TLS encryption. It is recommended to set useCloudFront: true or domainName property.',
      );
    }

    const hostedZone = props.domainName
      ? HostedZone.fromLookup(this, 'HostedZone', {
          domainName: props.domainName,
        })
      : undefined;

    const vpc = createVpc(this, {
      vpcId: props.vpcId,
      useNatInstance: props.useNatInstance,
      isolated: props.vpcIsolated,
    });

    const accessLogBucket = new Bucket(this, 'AccessLogBucket', {
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      objectOwnership: ObjectOwnership.OBJECT_WRITER,
      autoDeleteObjects: true,
    });

    // DNS label: at most 63 chars = 54 (truncated lower-case stack name) + '-' + 8 (hash of the original stack name).
    // The hash is computed from the original (case-sensitive) name, so names that differ only in case stay distinct.
    const nameHash = createHash('sha256').update(this.stackName).digest('hex').slice(0, 8);
    const namespaceName = `${this.stackName.toLowerCase().slice(0, 54)}-${nameHash}.internal`;

    const cluster = new Cluster(this, 'Cluster', {
      vpc,
      containerInsightsV2: ContainerInsights.ENABLED,
      // web calls api through this private DNS namespace (see ApiService.internalUrl)
      defaultCloudMapNamespace: { name: namespaceName },
    });

    const postgres = new Postgres(this, 'Postgres', {
      vpc,
      scalesToZero: props.enableAuroraScalesToZero ?? false,
    });

    const redis = new Redis(this, 'Redis', { vpc, multiAz: props.isRedisMultiAz ?? true });

    const storageBucket = new Bucket(this, 'StorageBucket', {
      autoDeleteObjects: true,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
    });

    const alb = useCloudFront
      ? new AlbWithCloudFront(this, 'Alb', {
          vpc,
          hostedZone,
          accessLogBucket,
          cloudFrontCertificate: props.cloudFrontCertificate,
          cloudFrontWebAclArn: props.cloudFrontWebAclArn,
          subDomain,
        })
      : new Alb(this, 'Alb', {
          vpc,
          allowedIPv4Cidrs: props.allowedIPv4Cidrs,
          allowedIPv6Cidrs: props.allowedIPv6Cidrs,
          hostedZone,
          accessLogBucket,
          internal: internalAlb,
          subDomain,
        });

    const email =
      hostedZone && props.setupEmail
        ? new EmailService(this, 'Email', {
            hostedZone,
          })
        : undefined;

    let customRepository = props.customEcrRepositoryName
      ? Repository.fromRepositoryName(this, 'CustomRepository', props.customEcrRepositoryName)
      : undefined;

    const api = new ApiService(this, 'ApiService', {
      cluster,
      alb,
      postgres,
      redis,
      storageBucket,
      email,
      imageTag,
      sandboxImageTag,
      pluginDaemonImageTag,
      allowAnySyscalls,
      customRepository,
      additionalEnvironmentVariables: props.additionalEnvironmentVariables,
      autoMigration: true,
      useFargateSpot,
      cpu: apiServiceCpu,
      memoryLimitMiB: apiServiceMemoryLimitMiB,
    });

    const web = new WebService(this, 'WebService', {
      cluster,
      alb,
      imageTag,
      customRepository,
      additionalEnvironmentVariables: props.additionalEnvironmentVariables,
      useFargateSpot,
      serverConsoleApiUrl: api.internalUrl,
    });
    api.allowFrom(web.service);
    // update the web ECS service only after the api registration and the security group rule exist
    // (depend from the CfnService only; depending from web.service would add DependsOn to the web security group and make a cycle)
    (web.service.node.defaultChild as cdk.CfnResource).node.addDependency(api.service);

    if (props.enableAgent) {
      new AgentServices(this, 'Agent', {
        cluster,
        vpc,
        redis,
        api,
        web,
        storageBucket,
        imageTag,
        vpcEndpointSecurityGroupIds: props.agentVpcEndpointSecurityGroupIds,
      });
    } else {
      const webMain = web.service.taskDefinition.findContainer('Main')!;
      webMain.addEnvironment('NEXT_PUBLIC_ENABLE_AGENT_V2', 'false');
      webMain.addEnvironment('NEXT_PUBLIC_ENABLE_AGENT_V2_IN_CHATFLOW', 'false');
    }

    new cdk.CfnOutput(this, 'DifyUrl', {
      value: alb.url,
    });
  }
}
