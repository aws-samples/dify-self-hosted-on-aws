// Tests of imagesToCopy (scripts/copy-to-ecr-images.ts): the list of Docker Hub images that scripts/copy-to-ecr.ts
// copies to the customEcrRepositoryName ECR repository, and the ECR tags they get.
// The last test synthesizes the closed VPC stack with AgentServices and checks that every image the task
// definitions take from the custom repository is in the list.
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { IVpc } from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import { imagesToCopy } from '../scripts/copy-to-ecr-images';
import { AgentServices, SQUID_DIGEST, SQUID_ECR_TAG } from '../lib/constructs/dify-services/agent';
import { DifyOnAwsStack } from '../lib/dify-on-aws-stack';
import { Redis } from '../lib/constructs/redis';
import { ApiService } from '../lib/constructs/dify-services/api';
import { WebService } from '../lib/constructs/dify-services/web';

// Each synth of DifyOnAwsStack takes several seconds.
const SYNTH_TIMEOUT = 300_000;
const REGION = 'us-west-2';
const ACCOUNT = '123456789012';
const CUSTOM_REPOSITORY = 'custom';

const SQUID_SOURCE = 'ubuntu/squid@sha256:6a097f68bae708cedbabd6188d68c7e2e7a38cedd05a176e1cc0ba29e3bbe029';

describe('imagesToCopy', () => {
  test('lists the 4 Dify images and the 3 images of AgentServices, in order, with their ECR tags', () => {
    expect(
      imagesToCopy({ difyImageTag: '1.18.0', difySandboxImageTag: '0.2.15', difyPluginDaemonImageTag: '0.6.10-local' }),
    ).toEqual([
      { source: 'langgenius/dify-web:1.18.0', tag: 'dify-web_1.18.0' },
      { source: 'langgenius/dify-api:1.18.0', tag: 'dify-api_1.18.0' },
      { source: 'langgenius/dify-sandbox:0.2.15', tag: 'dify-sandbox_0.2.15' },
      { source: 'langgenius/dify-plugin-daemon:0.6.10-local', tag: 'dify-plugin-daemon_0.6.10-local' },
      { source: 'langgenius/dify-agent-backend:1.18.0', tag: 'dify-agent-backend_1.18.0' },
      { source: 'langgenius/dify-agent-local-sandbox:1.18.0', tag: 'dify-agent-local-sandbox_1.18.0' },
      { source: SQUID_SOURCE, tag: 'ubuntu-squid_6a097f68bae7' },
    ]);
  });

  test('defaults: dify latest, sandbox latest, plugin-daemon main-local, the agent images latest', () => {
    expect(imagesToCopy({})).toEqual([
      { source: 'langgenius/dify-web:latest', tag: 'dify-web_latest' },
      { source: 'langgenius/dify-api:latest', tag: 'dify-api_latest' },
      { source: 'langgenius/dify-sandbox:latest', tag: 'dify-sandbox_latest' },
      { source: 'langgenius/dify-plugin-daemon:main-local', tag: 'dify-plugin-daemon_main-local' },
      { source: 'langgenius/dify-agent-backend:latest', tag: 'dify-agent-backend_latest' },
      { source: 'langgenius/dify-agent-local-sandbox:latest', tag: 'dify-agent-local-sandbox_latest' },
      { source: SQUID_SOURCE, tag: 'ubuntu-squid_6a097f68bae7' },
    ]);
  });

  test('the agent images follow difyImageTag, not the sandbox or plugin-daemon tags', () => {
    const images = imagesToCopy({
      difyImageTag: '1.18.1',
      difySandboxImageTag: '9.9.9',
      difyPluginDaemonImageTag: '8.8.8-local',
    });
    const bySource = (prefix: string) => images.filter((i) => i.source.startsWith(prefix));
    expect(bySource('langgenius/dify-agent-backend:')).toEqual([
      { source: 'langgenius/dify-agent-backend:1.18.1', tag: 'dify-agent-backend_1.18.1' },
    ]);
    expect(bySource('langgenius/dify-agent-local-sandbox:')).toEqual([
      { source: 'langgenius/dify-agent-local-sandbox:1.18.1', tag: 'dify-agent-local-sandbox_1.18.1' },
    ]);
    expect(bySource('langgenius/dify-sandbox:')).toEqual([
      { source: 'langgenius/dify-sandbox:9.9.9', tag: 'dify-sandbox_9.9.9' },
    ]);
    expect(bySource('langgenius/dify-plugin-daemon:')).toEqual([
      { source: 'langgenius/dify-plugin-daemon:8.8.8-local', tag: 'dify-plugin-daemon_8.8.8-local' },
    ]);
  });

  test('versions before 1.18.0 have no agent images, but still get the Squid image', () => {
    const images = imagesToCopy({ difyImageTag: '1.13.3' });
    expect(images.filter((i) => i.source.includes('dify-agent'))).toEqual([]);
    expect(imagesToCopy({ difyImageTag: '1.17.9' }).filter((i) => i.source.includes('dify-agent'))).toEqual([]);
    expect(images.map((i) => i.tag)).toEqual([
      'dify-web_1.13.3',
      'dify-api_1.13.3',
      'dify-sandbox_latest',
      'dify-plugin-daemon_main-local',
      SQUID_ECR_TAG,
    ]);
  });

  test.each(['1.18.0', '1.19.0', '1.100.0', '2.0.0', 'latest', 'main'])('version %s has the agent images', (tag) => {
    const sources = imagesToCopy({ difyImageTag: tag }).map((i) => i.source);
    expect(sources).toContain(`langgenius/dify-agent-backend:${tag}`);
    expect(sources).toContain(`langgenius/dify-agent-local-sandbox:${tag}`);
  });

  test('the squid entry uses SQUID_DIGEST and SQUID_ECR_TAG of agent.ts', () => {
    const squid = imagesToCopy({ difyImageTag: '1.18.0' }).filter((i) => i.source.startsWith('ubuntu/squid'));
    expect(squid).toEqual([{ source: `ubuntu/squid@${SQUID_DIGEST}`, tag: SQUID_ECR_TAG }]);
  });
});

// ---- the closed VPC stack ----

/** Turns an intrinsic into a string, e.g. {Ref: X} -> "${X}", Join -> the joined parts. */
const canon = (v: any): string => {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (v != null && typeof v === 'object') {
    if (typeof v.Ref === 'string') return '${' + v.Ref + '}';
    if ('Fn::GetAtt' in v) {
      const g = v['Fn::GetAtt'];
      return '${' + (Array.isArray(g) ? g.join('.') : g) + '}';
    }
    if ('Fn::Join' in v) {
      const [sep, parts] = v['Fn::Join'];
      return parts.map(canon).join(sep);
    }
    if ('Fn::Sub' in v) {
      const s = v['Fn::Sub'];
      return typeof s === 'string' ? s : s[0];
    }
  }
  return JSON.stringify(v);
};

const synthClosedWithAgent = (): any => {
  const app = new cdk.App();
  const stack = new DifyOnAwsStack(app, 'TestStack', {
    env: { region: REGION, account: ACCOUNT },
    crossRegionReferences: true,
    useCloudFront: false,
    internalAlb: true,
    vpcIsolated: true,
    customEcrRepositoryName: CUSTOM_REPOSITORY,
    difyImageTag: '1.18.0',
  });
  new AgentServices(stack, 'Agent', {
    cluster: stack.node.findChild('Cluster') as ecs.Cluster,
    vpc: stack.node.findChild('Vpc') as IVpc,
    redis: stack.node.findChild('Redis') as Redis,
    api: stack.node.findChild('ApiService') as ApiService,
    web: stack.node.findChild('WebService') as WebService,
    storageBucket: stack.node.findChild('StorageBucket') as Bucket,
    imageTag: '1.18.0',
  });
  return Template.fromStack(stack).toJSON();
};

describe('imagesToCopy covers the closed VPC stack', () => {
  let images: string[];

  beforeAll(() => {
    const t = synthClosedWithAgent();
    images = Object.values<any>(t.Resources)
      .filter((r) => r.Type === 'AWS::ECS::TaskDefinition')
      .flatMap((td) => td.Properties.ContainerDefinitions.map((c: any) => canon(c.Image)));
  }, SYNTH_TIMEOUT);

  test('every image the task definitions take from the custom repository is copied by imagesToCopy', () => {
    // e.g. "123456789012.dkr.ecr.us-west-2.${AWS::URLSuffix}/custom:dify-api_1.18.0"; CDK assets are in other repositories
    const marker = `/${CUSTOM_REPOSITORY}:`;
    const customTags = [...new Set(images.filter((i) => i.includes(marker)).map((i) => i.split(marker)[1]))].sort();

    // the stack does take these from the custom repository (so that the check below is not empty)
    expect(customTags).toEqual(
      expect.arrayContaining([
        'dify-web_1.18.0',
        'dify-api_1.18.0',
        'dify-agent-backend_1.18.0',
        'dify-agent-local-sandbox_1.18.0',
        SQUID_ECR_TAG,
      ]),
    );

    const copied = imagesToCopy({ difyImageTag: '1.18.0' }).map((i) => i.tag);
    for (const tag of customTags) expect(copied).toContain(tag);
  });
});
