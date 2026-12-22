import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { IVpc } from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import { DifyOnAwsStack, DifyOnAwsStackProps } from '../lib/dify-on-aws-stack';
import { Redis } from '../lib/constructs/redis';
import { ApiService } from '../lib/constructs/dify-services/api';
import { WebService } from '../lib/constructs/dify-services/web';
import { AgentServices } from '../lib/constructs/dify-services/agent';

const SYNTH_TIMEOUT = 300_000;
const REGION = 'us-west-2';
const ACCOUNT = '123456789012';
const IMAGE_TAG = '1.18.0';
const LOOKUP_VPC_ID = 'vpc-12345678';
const ENDPOINT_SG_IDS = ['sg-0a1b2c3d4e5f60001', 'sg-0a1b2c3d4e5f60002'];
const AGENT_CLOUD_MAP_NAMES = ['agent-backend', 'local-sandbox', 'squid'];

const BASE_PROPS: DifyOnAwsStackProps = {
  env: { region: REGION, account: ACCOUNT },
  crossRegionReferences: true,
  difyImageTag: IMAGE_TAG,
  difySandboxImageTag: '0.2.4',
  customEcrRepositoryName: 'dify-images',
};

const CLOSED_PROPS = { vpcIsolated: true, useCloudFront: false, internalAlb: true };

const newStack = (app: cdk.App, extra: Record<string, unknown> = {}): DifyOnAwsStack =>
  new DifyOnAwsStack(app, 'TestStack', { ...BASE_PROPS, ...extra } as DifyOnAwsStackProps);

const addAgentByHand = (stack: cdk.Stack): AgentServices =>
  new AgentServices(stack, 'Agent', {
    cluster: stack.node.findChild('Cluster') as ecs.Cluster,
    vpc: stack.node.findChild('Vpc') as IVpc,
    redis: stack.node.findChild('Redis') as Redis,
    api: stack.node.findChild('ApiService') as ApiService,
    web: stack.node.findChild('WebService') as WebService,
    storageBucket: stack.node.findChild('StorageBucket') as Bucket,
    imageTag: IMAGE_TAG,
  });

type Resources = { [logicalId: string]: any };

const resourcesOfType = (template: any, type: string): Resources => {
  const result: Resources = {};
  for (const [id, r] of Object.entries<any>(template.Resources)) {
    if (r.Type === type) result[id] = r;
  }
  return result;
};

const toArr = (v: any): any[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const sorted = (xs: string[]): string[] => [...xs].sort();

const cloudMapNames = (template: any): string[] =>
  Object.values<any>(resourcesOfType(template, 'AWS::ServiceDiscovery::Service')).map((r) => r.Properties.Name);

const ecsServiceByCloudMapName = (template: any, name: string): any => {
  const sdIds = Object.entries<any>(resourcesOfType(template, 'AWS::ServiceDiscovery::Service'))
    .filter(([, r]) => r.Properties.Name === name)
    .map(([id]) => id);
  expect(sdIds).toHaveLength(1);
  const matched = Object.values<any>(resourcesOfType(template, 'AWS::ECS::Service')).filter((r) =>
    (r.Properties.ServiceRegistries ?? []).some((x: any) => x.RegistryArn?.['Fn::GetAtt']?.[0] === sdIds[0]),
  );
  expect(matched).toHaveLength(1);
  return matched[0];
};

const webMain = (template: any): any => {
  const services = Object.entries<any>(resourcesOfType(template, 'AWS::ECS::Service')).filter(([id]) =>
    id.startsWith('WebServiceFargateService'),
  );
  expect(services).toHaveLength(1);
  const taskDef = template.Resources[services[0][1].Properties.TaskDefinition.Ref];
  const mains = taskDef.Properties.ContainerDefinitions.filter((c: any) => c.Name === 'Main');
  expect(mains).toHaveLength(1);
  return mains[0];
};

const envValues = (container: any, name: string): any[] =>
  toArr(container.Environment)
    .filter((e: any) => e.Name === name)
    .map((e: any) => e.Value);

type Rule = { group: string; proto: string; from: any; to: any; peer: string };

const sgRef = (v: any): string | undefined => {
  if (typeof v === 'string') return v;
  if (v?.['Fn::GetAtt']?.[1] === 'GroupId') return v['Fn::GetAtt'][0] as string;
  return undefined;
};

const peerOf = (r: any, dir: 'in' | 'out'): string => {
  const sg = sgRef(dir === 'in' ? r.SourceSecurityGroupId : r.DestinationSecurityGroupId);
  if (sg) return 'sg:' + sg;
  if (r.CidrIp) return 'cidr:' + r.CidrIp;
  if (r.CidrIpv6) return 'cidr6:' + r.CidrIpv6;
  if (dir === 'in' ? r.SourcePrefixListId : r.DestinationPrefixListId) return 'pl';
  return 'other:' + JSON.stringify(r);
};

const rulesOf = (template: any, dir: 'in' | 'out'): Rule[] => {
  const inline = dir === 'in' ? 'SecurityGroupIngress' : 'SecurityGroupEgress';
  const type = dir === 'in' ? 'AWS::EC2::SecurityGroupIngress' : 'AWS::EC2::SecurityGroupEgress';
  const rules: Rule[] = [];
  const push = (group: string | undefined, r: any) => {
    if (!group) return;
    rules.push({ group, proto: r.IpProtocol, from: r.FromPort, to: r.ToPort, peer: peerOf(r, dir) });
  };
  for (const [id, sg] of Object.entries<any>(resourcesOfType(template, 'AWS::EC2::SecurityGroup'))) {
    for (const r of toArr(sg.Properties[inline])) push(id, r);
  }
  for (const r of Object.values<any>(resourcesOfType(template, type))) push(sgRef(r.Properties.GroupId), r.Properties);
  return rules.filter((r) => r.peer !== 'cidr:255.255.255.255/32');
};

const key = (r: Rule): string => `${r.proto}/${r.from}-${r.to}/${r.peer}`;
const tcp = (port: number, peer: string): string => `tcp/${port}-${port}/${peer}`;

const serviceSg = (service: any): string => {
  const sgs = service.Properties.NetworkConfiguration.AwsvpcConfiguration.SecurityGroups;
  expect(sgs).toHaveLength(1);
  const id = sgRef(sgs[0]);
  expect(id).toBeDefined();
  return id!;
};

const efsMountTargetSgs = (template: any): string[] => [
  ...new Set(
    Object.values<any>(resourcesOfType(template, 'AWS::EFS::MountTarget')).flatMap((m) =>
      toArr(m.Properties.SecurityGroups).map((x: any) => sgRef(x)!),
    ),
  ),
];

const subnet = (n: number, az: string) => ({
  subnetId: `subnet-0000000${n}`,
  cidr: `10.0.${n}.0/24`,
  availabilityZone: az,
  routeTableId: `rtb-0000000${n}`,
});

const PRIVATE_LOOKUP = {
  vpcId: LOOKUP_VPC_ID,
  vpcCidrBlock: '10.0.0.0/16',
  availabilityZones: [`${REGION}a`, `${REGION}b`],
  subnetGroups: [
    { name: 'Public', type: 'Public', subnets: [subnet(1, `${REGION}a`), subnet(2, `${REGION}b`)] },
    { name: 'Private', type: 'Private', subnets: [subnet(3, `${REGION}a`), subnet(4, `${REGION}b`)] },
  ],
};

const ISOLATED_LOOKUP = {
  vpcId: LOOKUP_VPC_ID,
  vpcCidrBlock: '10.0.0.0/16',
  availabilityZones: [`${REGION}a`, `${REGION}b`],
  subnetGroups: [{ name: 'Isolated', type: 'Isolated', subnets: [subnet(5, `${REGION}a`), subnet(6, `${REGION}b`)] }],
};

const vpcLookupKey = (): string => {
  const first = new cdk.App();
  newStack(first, { vpcId: LOOKUP_VPC_ID });
  const missing = (first.synth().manifest.missing ?? []).filter((m) => String(m.provider) === 'vpc-provider');
  expect(missing).toHaveLength(1);
  return missing[0].key;
};

const existingVpcStack = (lookup: any, extra: Record<string, unknown>): DifyOnAwsStack => {
  const app = new cdk.App({ context: { [vpcLookupKey()]: lookup } });
  return newStack(app, { vpcId: LOOKUP_VPC_ID, ...extra });
};

const expectAgentWithGivenEndpointSgs = (t: any) => {
  expect(Object.keys(resourcesOfType(t, 'AWS::EC2::VPCEndpoint'))).toEqual([]);
  const sandbox = serviceSg(ecsServiceByCloudMapName(t, 'local-sandbox'));
  const agentBackend = serviceSg(ecsServiceByCloudMapName(t, 'agent-backend'));
  const squid = serviceSg(ecsServiceByCloudMapName(t, 'squid'));

  const ingress = rulesOf(t, 'in');
  for (const id of ENDPOINT_SG_IDS) {
    expect(sorted(ingress.filter((r) => r.group === id).map(key))).toEqual(
      sorted([sandbox, agentBackend, squid].map((sg) => tcp(443, 'sg:' + sg))),
    );
  }

  const efs = efsMountTargetSgs(t);
  expect(efs).toHaveLength(1);
  const out = rulesOf(t, 'out').filter((r) => r.group === sandbox);
  expect(sorted(out.map(key))).toEqual(
    sorted([
      tcp(3128, 'sg:' + squid),
      tcp(2049, 'sg:' + efs[0]),
      tcp(443, 'pl'),
      ...ENDPOINT_SG_IDS.map((id) => tcp(443, 'sg:' + id)),
    ]),
  );
  expect(out.filter((r) => r.peer.startsWith('cidr'))).toHaveLength(0);
};

describe('enableAgent: true gives the same template as new AgentServices after the stack', () => {
  test.each<[string, Record<string, unknown>]>([
    ['CloudFront', {}],
    ['closed', CLOSED_PROPS],
  ])(
    '%s configuration',
    (_name, extra) => {
      const withFlag = Template.fromStack(newStack(new cdk.App(), { ...extra, enableAgent: true })).toJSON();
      expect(sorted(cloudMapNames(withFlag).filter((n) => AGENT_CLOUD_MAP_NAMES.includes(n)))).toEqual(
        AGENT_CLOUD_MAP_NAMES,
      );

      const byHandStack = newStack(new cdk.App(), extra);
      addAgentByHand(byHandStack);
      const byHand = Template.fromStack(byHandStack).toJSON();
      expect(withFlag).toEqual(byHand);
    },
    SYNTH_TIMEOUT,
  );
});

describe('without enableAgent', () => {
  test(
    'no Agent resources, and NEXT_PUBLIC_ENABLE_AGENT_V2 and NEXT_PUBLIC_ENABLE_AGENT_V2_IN_CHATFLOW of web Main are "false"',
    () => {
      const stack = newStack(new cdk.App());
      expect(stack.node.tryFindChild('Agent')).toBeUndefined();
      const t = Template.fromStack(stack).toJSON();
      expect(cloudMapNames(t).filter((n) => AGENT_CLOUD_MAP_NAMES.includes(n))).toEqual([]);
      expect(Object.keys(t.Resources).filter((id) => id.startsWith('Agent'))).toEqual([]);
      const main = webMain(t);
      expect(envValues(main, 'NEXT_PUBLIC_ENABLE_AGENT_V2')).toEqual(['false']);
      expect(envValues(main, 'NEXT_PUBLIC_ENABLE_AGENT_V2_IN_CHATFLOW')).toEqual(['false']);
    },
    SYNTH_TIMEOUT,
  );
});

describe('enableAgent: true requires customEcrRepositoryName', () => {
  test(
    'without customEcrRepositoryName the synth throws',
    () => {
      expect(() =>
        Template.fromStack(newStack(new cdk.App(), { enableAgent: true, customEcrRepositoryName: undefined })),
      ).toThrow(/customEcrRepositoryName/);
    },
    SYNTH_TIMEOUT,
  );
});

describe('enableAgent: true with an existing VPC (vpcId)', () => {
  test(
    'with private subnets and without agentVpcEndpointSecurityGroupIds the synth throws',
    () => {
      expect(() => Template.fromStack(existingVpcStack(PRIVATE_LOOKUP, { enableAgent: true }))).toThrow(
        /[vV]pcEndpointSecurityGroupIds/,
      );
    },
    SYNTH_TIMEOUT,
  );

  test(
    'with private subnets and two agentVpcEndpointSecurityGroupIds: no VPC endpoint, 443 from the 3 services to each SG, local_sandbox egress only squid, EFS, the SGs and the S3 prefix list',
    () => {
      const stack = existingVpcStack(PRIVATE_LOOKUP, {
        enableAgent: true,
        agentVpcEndpointSecurityGroupIds: ENDPOINT_SG_IDS,
      });
      expectAgentWithGivenEndpointSgs(Template.fromStack(stack).toJSON());
    },
    SYNTH_TIMEOUT,
  );

  test(
    'with isolated subnets only and two agentVpcEndpointSecurityGroupIds: the same rules and no VPC endpoint',
    () => {
      const stack = existingVpcStack(ISOLATED_LOOKUP, {
        useCloudFront: false,
        internalAlb: true,
        enableAgent: true,
        agentVpcEndpointSecurityGroupIds: ENDPOINT_SG_IDS,
      });
      expectAgentWithGivenEndpointSgs(Template.fromStack(stack).toJSON());
    },
    SYNTH_TIMEOUT,
  );
});
