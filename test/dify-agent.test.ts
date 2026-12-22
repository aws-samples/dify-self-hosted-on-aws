// Tests of the AgentServices construct. The construct is called from the app, so the tests build the stack, take
// the parts with findChild, call AgentServices, and look at the template JSON. No deploy, no Docker build.
// The squid config is checked in test/dify-agent-squid.test.ts.
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { IVpc } from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { DifyOnAwsStack, DifyOnAwsStackProps } from '../lib/dify-on-aws-stack';
import { Redis } from '../lib/constructs/redis';
import { ApiService } from '../lib/constructs/dify-services/api';
import { WebService } from '../lib/constructs/dify-services/web';
import { AgentServices } from '../lib/constructs/dify-services/agent';
import { findCycle } from './helpers/find-cycle';

// Each synth of DifyOnAwsStack takes several seconds.
const SYNTH_TIMEOUT = 300_000;
const REGION = 'us-west-2';
const ACCOUNT = '123456789012';

// a made-up secret name passed through additionalEnvironmentVariables (secretName -> partial ARN)
const EXTRA_SECRET_NAME = 'testagentextrasecret';

type Resources = { [logicalId: string]: any };

// ---- building the stack ----

// AgentServices takes local_sandbox, agent_backend (and squid in the closed VPC) from this repository
const CUSTOM_REPOSITORY = 'dify-images';
const ECR_IMAGE_PREFIX = `${ACCOUNT}.dkr.ecr.${REGION}.` + '${AWS::URLSuffix}' + `/${CUSTOM_REPOSITORY}:`;

const BASE_PROPS: DifyOnAwsStackProps = {
  env: { region: REGION, account: ACCOUNT },
  crossRegionReferences: true,
  difySandboxImageTag: '0.2.4',
  customEcrRepositoryName: CUSTOM_REPOSITORY,
  additionalEnvironmentVariables: [
    { key: 'E2E_EXTRA_SECRET', value: { secretName: EXTRA_SECRET_NAME }, targets: ['api'] },
  ],
};

/** The closed VPC: isolated subnets only, with the endpoints of VpcEndpoints. */
const CLOSED_PROPS: Partial<DifyOnAwsStackProps> = { vpcIsolated: true, useCloudFront: false, internalAlb: true };

const newDifyStack = (app: cdk.App, extra: Partial<DifyOnAwsStackProps> = {}): DifyOnAwsStack =>
  new DifyOnAwsStack(app, 'TestStack', { ...BASE_PROPS, ...extra });

const newAgent = (stack: cdk.Stack): AgentServices => {
  const cluster = stack.node.findChild('Cluster') as ecs.Cluster;
  const vpc = stack.node.findChild('Vpc') as IVpc;
  const redis = stack.node.findChild('Redis') as Redis;
  const storageBucket = stack.node.findChild('StorageBucket') as Bucket;
  const api = stack.node.findChild('ApiService') as ApiService;
  const web = stack.node.findChild('WebService') as WebService;
  return new AgentServices(stack, 'Agent', { cluster, vpc, redis, api, web, storageBucket, imageTag: '1.18.0' });
};

/**
 * Builds a new app and stack, calls AgentServices, runs `addAfter` (resources added after the construct),
 * and only then calls Template.fromStack (Lazy.list caches the first resolved value).
 */
const synthWithAgent = (addAfter?: (stack: cdk.Stack) => void, extra: Partial<DifyOnAwsStackProps> = {}): any => {
  const app = new cdk.App();
  const stack = newDifyStack(app, extra);
  newAgent(stack);
  addAfter?.(stack);
  return Template.fromStack(stack).toJSON();
};

// ---- template helpers ----

const resourcesOfType = (template: any, type: string): Resources => {
  const result: Resources = {};
  for (const [id, r] of Object.entries<any>(template.Resources)) {
    if (r.Type === type) result[id] = r;
  }
  return result;
};

const toArr = (v: any): any[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const namedEntries = (list: any[] | undefined, name: string): any[] => (list ?? []).filter((e) => e.Name === name);
const sorted = (xs: string[]): string[] => [...xs].sort();
const uniqSorted = (xs: string[]): string[] => sorted([...new Set(xs)]);

/** Turns an intrinsic into a string with logical IDs, e.g. {Ref: X} -> "${X}", GetAtt [X, Arn] -> "${X.Arn}". */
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

const namespaceName = (template: any): string => {
  const nss = Object.values<any>(resourcesOfType(template, 'AWS::ServiceDiscovery::PrivateDnsNamespace'));
  expect(nss).toHaveLength(1);
  return nss[0].Properties.Name;
};

const cloudMapServiceId = (template: any, name: string): string => {
  const matched = Object.entries<any>(resourcesOfType(template, 'AWS::ServiceDiscovery::Service')).filter(
    ([, r]) => r.Properties.Name === name,
  );
  expect(matched).toHaveLength(1);
  return matched[0][0];
};

/** The ECS service registered to the Cloud Map service `name`. */
const ecsServiceByCloudMapName = (template: any, name: string): [string, any] => {
  const sdId = cloudMapServiceId(template, name);
  const matched = Object.entries<any>(resourcesOfType(template, 'AWS::ECS::Service')).filter(([, r]) =>
    (r.Properties.ServiceRegistries ?? []).some((x: any) => x.RegistryArn?.['Fn::GetAtt']?.[0] === sdId),
  );
  expect(matched).toHaveLength(1);
  return matched[0] as [string, any];
};

const webEcsService = (template: any): [string, any] => {
  const matched = Object.entries<any>(resourcesOfType(template, 'AWS::ECS::Service')).filter(([id]) =>
    id.startsWith('WebServiceFargateService'),
  );
  expect(matched).toHaveLength(1);
  return matched[0] as [string, any];
};

const taskDefOf = (template: any, service: any): any => template.Resources[service.Properties.TaskDefinition.Ref];

const containerByName = (taskDef: any, name: string): any => {
  const matched = taskDef.Properties.ContainerDefinitions.filter((c: any) => c.Name === name);
  expect(matched).toHaveLength(1);
  return matched[0];
};

/** The agent services have one container in their task definition (AuthProbe is an app-only override). */
const onlyContainer = (taskDef: any): any => {
  expect(taskDef.Properties.ContainerDefinitions).toHaveLength(1);
  return taskDef.Properties.ContainerDefinitions[0];
};

const envValue = (container: any, name: string): any => {
  const e = namedEntries(container.Environment, name);
  expect(e).toHaveLength(1);
  return e[0].Value;
};

const secretValueFrom = (container: any, name: string): any => {
  const s = namedEntries(container.Secrets, name);
  expect(s).toHaveLength(1);
  return s[0].ValueFrom;
};

const roleIdOf = (arn: any): string => arn['Fn::GetAtt'][0];

/** SecretTargetAttachment logical ID -> the Secret logical ID it attaches to. */
const attachmentToSecret = (template: any): Map<string, string> => {
  const m = new Map<string, string>();
  for (const [id, r] of Object.entries<any>(resourcesOfType(template, 'AWS::SecretsManager::SecretTargetAttachment'))) {
    m.set(id, r.Properties.SecretId.Ref);
  }
  return m;
};

/** Replaces "${<Attachment>}" with "${<Secret>}" so that the DB secret compares to its Secret. */
const viaSecret = (template: any, c: string): string => {
  let out = c;
  for (const [att, sec] of attachmentToSecret(template)) out = out.split('${' + att + '}').join('${' + sec + '}');
  return out;
};

/**
 * Logical ID of the Secrets Manager Secret a ValueFrom points to ({Ref: X} or Join [{Ref: X}, ":field::"]),
 * following a SecretTargetAttachment back to its Secret. undefined if it does not point to a Secret in the stack.
 */
const secretIdOfValueFrom = (template: any, valueFrom: any): string | undefined => {
  const c = viaSecret(template, canon(valueFrom));
  const m = /^\$\{([A-Za-z0-9]+)\}/.exec(c);
  if (!m) return undefined;
  return template.Resources[m[1]]?.Type === 'AWS::SecretsManager::Secret' ? m[1] : undefined;
};

const secretIdOf = (template: any, container: any, name: string): string => {
  const id = secretIdOfValueFrom(template, secretValueFrom(container, name));
  expect(id).toBeDefined();
  return id!;
};

const logicalIdStartingWith = (template: any, type: string, prefix: string): string => {
  const ids = Object.keys(resourcesOfType(template, type)).filter((id) => id.startsWith(prefix));
  expect(ids).toHaveLength(1);
  return ids[0];
};

const allTaskDefs = (template: any): [string, any][] =>
  Object.entries<any>(resourcesOfType(template, 'AWS::ECS::TaskDefinition'));

const policyStatementsOfRole = (template: any, roleId: string): any[] => {
  const statements: any[] = [];
  for (const p of Object.values<any>(resourcesOfType(template, 'AWS::IAM::Policy'))) {
    if (toArr(p.Properties.Roles).some((r: any) => r.Ref === roleId)) {
      statements.push(...toArr(p.Properties.PolicyDocument.Statement));
    }
  }
  for (const inline of toArr(template.Resources[roleId].Properties.Policies)) {
    statements.push(...toArr(inline.PolicyDocument.Statement));
  }
  return statements;
};

/**
 * What gives the role `roleId` permissions: inline Policies, ManagedPolicyArns, and the logical IDs of
 * AWS::IAM::Policy resources whose Roles include it. [] means the role has no permissions.
 */
const permissionSourcesOfRole = (template: any, roleId: string): string[] => {
  const role = template.Resources[roleId];
  expect(role.Type).toBe('AWS::IAM::Role');
  const found: string[] = [];
  if (role.Properties?.Policies !== undefined) found.push('Policies');
  if (role.Properties?.ManagedPolicyArns !== undefined) found.push('ManagedPolicyArns');
  for (const [id, p] of Object.entries<any>(resourcesOfType(template, 'AWS::IAM::Policy'))) {
    if (toArr(p.Properties.Roles).some((r: any) => r.Ref === roleId)) found.push(id);
  }
  return found;
};

// ---- security group rules ----

type Rule = { dir: 'in' | 'out'; group: string; proto: string; from: any; to: any; peer: string };

const sgIdOf = (v: any): string | undefined =>
  v?.['Fn::GetAtt']?.[1] === 'GroupId' ? (v['Fn::GetAtt'][0] as string) : undefined;

const peerOf = (r: any, dir: 'in' | 'out'): string => {
  const sg = sgIdOf(dir === 'in' ? r.SourceSecurityGroupId : r.DestinationSecurityGroupId);
  if (sg) return 'sg:' + sg;
  if (r.CidrIp) return 'cidr:' + r.CidrIp;
  if (r.CidrIpv6) return 'cidr6:' + r.CidrIpv6;
  if (dir === 'in' ? r.SourcePrefixListId : r.DestinationPrefixListId) return 'pl';
  return 'other:' + JSON.stringify(r);
};

const allRules = (template: any): Rule[] => {
  const rules: Rule[] = [];
  const push = (dir: 'in' | 'out', group: string | undefined, r: any) => {
    if (!group) return;
    rules.push({ dir, group, proto: r.IpProtocol, from: r.FromPort, to: r.ToPort, peer: peerOf(r, dir) });
  };
  for (const [id, sg] of Object.entries<any>(resourcesOfType(template, 'AWS::EC2::SecurityGroup'))) {
    for (const r of toArr(sg.Properties.SecurityGroupIngress)) push('in', id, r);
    for (const r of toArr(sg.Properties.SecurityGroupEgress)) push('out', id, r);
  }
  for (const r of Object.values<any>(resourcesOfType(template, 'AWS::EC2::SecurityGroupIngress'))) {
    push('in', sgIdOf(r.Properties.GroupId), r.Properties);
  }
  for (const r of Object.values<any>(resourcesOfType(template, 'AWS::EC2::SecurityGroupEgress'))) {
    push('out', sgIdOf(r.Properties.GroupId), r.Properties);
  }
  // CDK's "Disallow all traffic" placeholder of allowAllOutbound: false
  return rules.filter((r) => r.peer !== 'cidr:255.255.255.255/32');
};

const key = (r: Rule): string => `${r.proto}/${r.from}-${r.to}/${r.peer}`;
const tcp = (port: number, peer: string): string => `tcp/${port}-${port}/${peer}`;

const serviceSg = (service: any): string => {
  const sgs = service.Properties.NetworkConfiguration.AwsvpcConfiguration.SecurityGroups;
  expect(sgs).toHaveLength(1);
  return sgIdOf(sgs[0])!;
};

// ---- VPC endpoints ----

const endpointByServiceSuffix = (template: any, suffix: string): [string, any] => {
  const matched = Object.entries<any>(resourcesOfType(template, 'AWS::EC2::VPCEndpoint')).filter(([, r]) =>
    canon(r.Properties.ServiceName).endsWith(suffix),
  );
  expect(matched).toHaveLength(1);
  return matched[0] as [string, any];
};

const INTERFACE_SUFFIXES = ['.ecr.api', '.ecr.dkr', '.secretsmanager', '.logs'];

const statementsOf = (endpoint: any): any[] => toArr(endpoint.Properties.PolicyDocument?.Statement);
const actionsOf = (s: any): string[] => sorted(toArr(s.Action));
const resourcesOf = (s: any): string[] => toArr(s.Resource).map(canon);
const awsPrincipalsOf = (s: any): string[] => toArr(s.Principal?.AWS).map(canon);
const isStarPrincipal = (p: any): boolean =>
  p === '*' ||
  (p != null &&
    typeof p === 'object' &&
    Object.keys(p).length === 1 &&
    toArr(p.AWS).length === 1 &&
    toArr(p.AWS)[0] === '*');

const privateSubnetIds = (template: any): string[] =>
  Object.entries<any>(resourcesOfType(template, 'AWS::EC2::Subnet'))
    .filter(([, r]) =>
      (r.Properties.Tags ?? []).some((t: any) => t.Key === 'aws-cdk:subnet-type' && t.Value === 'Private'),
    )
    .map(([id]) => id);

const privateRouteTableIds = (template: any): string[] => {
  const priv = new Set(privateSubnetIds(template));
  return Object.values<any>(resourcesOfType(template, 'AWS::EC2::SubnetRouteTableAssociation'))
    .filter((a) => priv.has(a.Properties.SubnetId.Ref))
    .map((a) => a.Properties.RouteTableId.Ref);
};

/** Execution and task roles of all task definitions, as "${Role.Arn}". */
const expectedPrincipals = (template: any): string[] =>
  uniqSorted(
    allTaskDefs(template).flatMap(([, td]) =>
      [td.Properties.ExecutionRoleArn, td.Properties.TaskRoleArn].filter((x) => x != null).map(canon),
    ),
  );

/** ECR repositories the execution roles pull from (Resource of the ecr:BatchGetImage statements of their policies). */
const expectedEcrRepositories = (template: any): string[] => {
  const execRoles = new Set(
    allTaskDefs(template)
      .map(([, td]) => td.Properties.ExecutionRoleArn)
      .filter((x) => x != null)
      .map(roleIdOf),
  );
  const result: string[] = [];
  for (const p of Object.values<any>(resourcesOfType(template, 'AWS::IAM::Policy'))) {
    if (!toArr(p.Properties.Roles).some((r: any) => execRoles.has(r.Ref))) continue;
    for (const s of toArr(p.Properties.PolicyDocument.Statement)) {
      if (toArr(s.Action).includes('ecr:BatchGetImage')) result.push(...resourcesOf(s));
    }
  }
  return uniqSorted(result);
};

const expectedLogGroups = (template: any): string[] =>
  uniqSorted(Object.keys(resourcesOfType(template, 'AWS::Logs::LogGroup')).map((id) => '${' + id + '.Arn}'));

/**
 * All Secrets in the stack, plus the Secrets Manager secrets the task definitions use.
 * SSM parameters are left out. A secret referenced by name (partial ARN) gets "-??????".
 */
const expectedSecrets = (template: any): { all: string[]; partial: string[] } => {
  const all = Object.keys(resourcesOfType(template, 'AWS::SecretsManager::Secret')).map((id) => '${' + id + '}');
  const partial: string[] = [];
  for (const [, td] of allTaskDefs(template)) {
    for (const c of td.Properties.ContainerDefinitions) {
      for (const s of toArr(c.Secrets)) {
        const id = secretIdOfValueFrom(template, s.ValueFrom);
        if (id) {
          all.push('${' + id + '}');
          continue;
        }
        const v = canon(s.ValueFrom);
        if (v.includes(':ssm:')) continue;
        expect(v).toContain(':secretsmanager:');
        partial.push(v + '-??????');
      }
    }
  }
  return { all: uniqSorted([...all, ...partial]), partial: uniqSorted(partial) };
};

const assertEndpointPolicies = (template: any) => {
  const endpoints = Object.entries<any>(resourcesOfType(template, 'AWS::EC2::VPCEndpoint'));
  expect(endpoints).toHaveLength(5);

  // common: Allow only, no Deny / NotAction / NotResource / NotPrincipal / Condition
  for (const [, ep] of endpoints) {
    const statements = statementsOf(ep);
    expect(statements.length).toBeGreaterThan(0);
    for (const s of statements) {
      expect(s.Effect).toBe('Allow');
      for (const k of Object.keys(s)) expect(['Sid', 'Effect', 'Action', 'Resource', 'Principal']).toContain(k);
    }
  }

  const principals = expectedPrincipals(template);
  expect(principals).not.toContain('*');
  const checkPrincipals = (s: any) => {
    expect(uniqSorted(awsPrincipalsOf(s))).toEqual(principals);
    expect(Object.keys(s.Principal)).toEqual(['AWS']);
  };

  // ECR API and ECR Docker: 1) GetAuthorizationToken on "*", 2) pull on the asset repositories
  const repositories = expectedEcrRepositories(template);
  expect(repositories.length).toBeGreaterThan(0);
  for (const suffix of ['.ecr.api', '.ecr.dkr']) {
    const [, ep] = endpointByServiceSuffix(template, suffix);
    const statements = statementsOf(ep);
    expect(statements).toHaveLength(2);
    const auth = statements.filter((s) => actionsOf(s).includes('ecr:GetAuthorizationToken'));
    expect(auth).toHaveLength(1);
    expect(actionsOf(auth[0])).toEqual(['ecr:GetAuthorizationToken']);
    expect(resourcesOf(auth[0])).toEqual(['*']);
    checkPrincipals(auth[0]);

    const pull = statements.filter((s) => s !== auth[0]);
    expect(actionsOf(pull[0])).toEqual(
      sorted(['ecr:BatchCheckLayerAvailability', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchGetImage']),
    );
    expect(uniqSorted(resourcesOf(pull[0]))).toEqual(repositories);
    for (const r of resourcesOf(pull[0])) expect(r).not.toMatch(/[*?]/);
    checkPrincipals(pull[0]);
  }

  // Logs
  {
    const [, ep] = endpointByServiceSuffix(template, '.logs');
    const statements = statementsOf(ep);
    expect(statements).toHaveLength(1);
    expect(actionsOf(statements[0])).toEqual(sorted(['logs:CreateLogStream', 'logs:PutLogEvents']));
    // the ":*" at the end of a log group's Arn attribute is the attribute itself; no other wildcard is allowed
    expect(uniqSorted(resourcesOf(statements[0]))).toEqual(expectedLogGroups(template));
    checkPrincipals(statements[0]);
  }

  // Secrets Manager
  {
    const [, ep] = endpointByServiceSuffix(template, '.secretsmanager');
    const statements = statementsOf(ep);
    expect(statements).toHaveLength(1);
    expect(actionsOf(statements[0])).toEqual(['secretsmanager:GetSecretValue']);
    const { all, partial } = expectedSecrets(template);
    const actual = resourcesOf(statements[0]).map((r) => viaSecret(template, r));
    expect(uniqSorted(actual)).toEqual(all);
    // "-??????" only on the known partial ARN from additionalEnvironmentVariables.secretName
    expect(partial).toHaveLength(1);
    expect(partial[0]).toContain(`:secret:${EXTRA_SECRET_NAME}-??????`);
    for (const r of actual) {
      if (/[*?]/.test(r)) expect(partial).toContain(r);
    }
    checkPrincipals(statements[0]);
  }

  // S3 gateway: 5) ECR layer bucket, 6) the Dify storage bucket
  {
    const [, ep] = endpointByServiceSuffix(template, '.s3');
    const statements = statementsOf(ep);
    expect(statements).toHaveLength(2);
    for (const s of statements) expect(isStarPrincipal(s.Principal)).toBe(true);

    const layer = statements.filter((s) => actionsOf(s).includes('s3:GetObject'));
    expect(layer).toHaveLength(1);
    expect(actionsOf(layer[0])).toEqual(['s3:GetObject']);
    const layerResources = resourcesOf(layer[0]);
    expect(layerResources).toHaveLength(1);
    expect([
      `arn:aws:s3:::prod-${REGION}-starport-layer-bucket/*`,
      `arn:\${AWS::Partition}:s3:::prod-${REGION}-starport-layer-bucket/*`,
    ]).toContain(layerResources[0]);

    const bucket = statements.filter((s) => s !== layer[0]);
    expect(actionsOf(bucket[0])).toEqual(['s3:*']);
    const bucketId = logicalIdStartingWith(template, 'AWS::S3::Bucket', 'StorageBucket');
    expect(sorted(resourcesOf(bucket[0]))).toEqual(sorted(['${' + bucketId + '.Arn}', '${' + bucketId + '.Arn}/*']));
  }

  // Resource "*" only on the two GetAuthorizationToken statements
  const starStatements = endpoints.flatMap(([, ep]) => statementsOf(ep)).filter((s) => resourcesOf(s).includes('*'));
  expect(starStatements).toHaveLength(2);
  for (const s of starStatements) expect(actionsOf(s)).toEqual(['ecr:GetAuthorizationToken']);
};

// ---- more helpers ----

const urlPort = (v: any): number => Number(new URL(canon(v)).port);

/** The host of the line "acl <aclName> dstdomain <host>" of the squid agent config given to the squid container. */
const squidDstdomainHost = (squidContainer: any, aclName: string): string => {
  const conf = envValue(squidContainer, 'SQUID_AGENT_CONF_TEMPLATE');
  expect(typeof conf).toBe('string');
  const hosts = (conf as string)
    .split('\n')
    .map((l) => new RegExp(`^acl ${aclName} dstdomain (\\S+)$`).exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => m[1]);
  expect(hosts).toHaveLength(1);
  return hosts[0];
};

const isCustomRepositoryArn = (r: string): boolean => r.endsWith(`:repository/${CUSTOM_REPOSITORY}`);
const isAssetRepositoryArn = (r: string): boolean => r.includes('container-assets');

/** The pull statement (ecr:BatchGetImage) of the ECR endpoint with the service name suffix. */
const ecrPullStatement = (template: any, suffix: string): any => {
  const pulls = statementsOf(endpointByServiceSuffix(template, suffix)[1]).filter((s) =>
    actionsOf(s).includes('ecr:BatchGetImage'),
  );
  expect(pulls).toHaveLength(1);
  return pulls[0];
};

/** The repositories the execution role of the task definition pulls from. */
const execRolePullRepositories = (template: any, taskDef: any): string[] =>
  uniqSorted(
    policyStatementsOfRole(template, roleIdOf(taskDef.Properties.ExecutionRoleArn))
      .filter((s) => toArr(s.Action).includes('ecr:BatchGetImage'))
      .flatMap(resourcesOf),
  );

const subnetIdsOfType = (template: any, type: string): string[] =>
  Object.entries<any>(resourcesOfType(template, 'AWS::EC2::Subnet'))
    .filter(([, r]) => (r.Properties.Tags ?? []).some((t: any) => t.Key === 'aws-cdk:subnet-type' && t.Value === type))
    .map(([id]) => id);

const efsMountTargetSgs = (template: any): string[] =>
  uniqSorted(
    Object.values<any>(resourcesOfType(template, 'AWS::EFS::MountTarget')).flatMap((m) =>
      toArr(m.Properties.SecurityGroups).map((x: any) => sgIdOf(x)!),
    ),
  );

const interfaceEndpointSgs = (template: any): string[] =>
  uniqSorted(
    INTERFACE_SUFFIXES.flatMap((s) =>
      toArr(endpointByServiceSuffix(template, s)[1].Properties.SecurityGroupIds).map((x: any) => sgIdOf(x)!),
    ),
  );

// ---- the stack with AgentServices ----

describe('AgentServices (CloudFront configuration)', () => {
  let t: any;
  let ns: string;
  let apiTd: any;
  let webTd: any;
  let agentSvc: any;
  let sandboxSvc: any;
  let squidSvc: any;
  let agentC: any;
  let sandboxC: any;
  let squidC: any;

  beforeAll(() => {
    t = synthWithAgent();
    ns = namespaceName(t);
    apiTd = taskDefOf(t, ecsServiceByCloudMapName(t, 'api')[1]);
    webTd = taskDefOf(t, webEcsService(t)[1]);
    agentSvc = ecsServiceByCloudMapName(t, 'agent-backend')[1];
    sandboxSvc = ecsServiceByCloudMapName(t, 'local-sandbox')[1];
    squidSvc = ecsServiceByCloudMapName(t, 'squid')[1];
    agentC = onlyContainer(taskDefOf(t, agentSvc));
    sandboxC = onlyContainer(taskDefOf(t, sandboxSvc));
    squidC = onlyContainer(taskDefOf(t, squidSvc));
  }, SYNTH_TIMEOUT);

  const encryptionSecretId = () =>
    logicalIdStartingWith(t, 'AWS::SecretsManager::Secret', 'ApiServiceEncryptionSecret');
  const innerApiKeyId = () => logicalIdStartingWith(t, 'AWS::SecretsManager::Secret', 'ApiServiceInnerApiKey');
  const pluginDaemonKeyId = () => logicalIdStartingWith(t, 'AWS::SecretsManager::Secret', 'ApiServicePluginDaemonKey');

  // ---- secrets ----
  describe('secrets', () => {
    test('api Main: SECRET_KEY and CODE_EXECUTION_API_KEY stay EncryptionSecret; INNER_API_KEY_FOR_PLUGIN is InnerApiKey and PLUGIN_DAEMON_KEY is PluginDaemonKey', () => {
      const main = containerByName(apiTd, 'Main');
      expect(secretIdOf(t, main, 'SECRET_KEY')).toBe(encryptionSecretId());
      expect(secretIdOf(t, main, 'CODE_EXECUTION_API_KEY')).toBe(encryptionSecretId());
      expect(secretIdOf(t, main, 'INNER_API_KEY_FOR_PLUGIN')).toBe(innerApiKeyId());
      expect(secretIdOf(t, main, 'PLUGIN_DAEMON_KEY')).toBe(pluginDaemonKeyId());
      expect(innerApiKeyId()).not.toBe(encryptionSecretId());
      expect(pluginDaemonKeyId()).not.toBe(encryptionSecretId());
      expect(innerApiKeyId()).not.toBe(pluginDaemonKeyId());
    });

    test('Worker PLUGIN_DAEMON_KEY is PluginDaemonKey, sandbox API_KEY stays EncryptionSecret, PluginDaemon DIFY_INNER_API_KEY is InnerApiKey and SERVER_KEY is PluginDaemonKey', () => {
      expect(secretIdOf(t, containerByName(apiTd, 'Worker'), 'PLUGIN_DAEMON_KEY')).toBe(pluginDaemonKeyId());
      expect(secretIdOf(t, containerByName(apiTd, 'Sandbox'), 'API_KEY')).toBe(encryptionSecretId());
      const daemon = containerByName(apiTd, 'PluginDaemon');
      expect(secretIdOf(t, daemon, 'DIFY_INNER_API_KEY')).toBe(innerApiKeyId());
      expect(secretIdOf(t, daemon, 'SERVER_KEY')).toBe(pluginDaemonKeyId());
    });

    test('agent_backend uses InnerApiKey and PluginDaemonKey, shares the API token with Main/Worker and the shellctl token with local_sandbox', () => {
      expect(secretIdOf(t, agentC, 'DIFY_AGENT_INNER_API_KEY')).toBe(innerApiKeyId());
      expect(secretIdOf(t, agentC, 'DIFY_AGENT_PLUGIN_DAEMON_API_KEY')).toBe(pluginDaemonKeyId());
      const apiToken = secretIdOf(t, agentC, 'DIFY_AGENT_API_TOKEN');
      expect(secretIdOf(t, containerByName(apiTd, 'Main'), 'AGENT_BACKEND_API_TOKEN')).toBe(apiToken);
      expect(secretIdOf(t, containerByName(apiTd, 'Worker'), 'AGENT_BACKEND_API_TOKEN')).toBe(apiToken);
      expect(secretIdOf(t, agentC, 'DIFY_AGENT_LOCAL_SANDBOX_AUTH_TOKEN')).toBe(
        secretIdOf(t, sandboxC, 'SHELLCTL_AUTH_TOKEN'),
      );
    });

    test('DIFY_AGENT_SERVER_SECRET_KEY is its own secret of 43 chars without punctuation', () => {
      const id = secretIdOf(t, agentC, 'DIFY_AGENT_SERVER_SECRET_KEY');
      const gen = t.Resources[id].Properties.GenerateSecretString;
      expect(gen.PasswordLength).toBe(43);
      expect(gen.ExcludePunctuation).toBe(true);
    });

    test('the five secrets are different Secrets and none is EncryptionSecret; agent_backend and local_sandbox do not use EncryptionSecret', () => {
      const five = [
        innerApiKeyId(),
        pluginDaemonKeyId(),
        secretIdOf(t, agentC, 'DIFY_AGENT_API_TOKEN'),
        secretIdOf(t, sandboxC, 'SHELLCTL_AUTH_TOKEN'),
        secretIdOf(t, agentC, 'DIFY_AGENT_SERVER_SECRET_KEY'),
      ];
      expect(new Set(five).size).toBe(5);
      for (const id of five) {
        expect(t.Resources[id].Type).toBe('AWS::SecretsManager::Secret');
        expect(id).not.toBe(encryptionSecretId());
      }
      for (const c of [agentC, sandboxC]) {
        for (const s of toArr(c.Secrets)) expect(secretIdOfValueFrom(t, s.ValueFrom)).not.toBe(encryptionSecretId());
        expect(JSON.stringify(c)).not.toContain(encryptionSecretId());
      }
    });

    test('no secret value is in Environment (only in Secrets ValueFrom)', () => {
      const secretLike = new Set([
        ...Object.keys(resourcesOfType(t, 'AWS::SecretsManager::Secret')),
        ...Object.keys(resourcesOfType(t, 'AWS::SecretsManager::SecretTargetAttachment')),
      ]);
      for (const [, td] of allTaskDefs(t)) {
        for (const c of td.Properties.ContainerDefinitions) {
          const env = JSON.stringify(c.Environment ?? []);
          expect(env).not.toContain('resolve:secretsmanager');
          for (const id of secretLike) expect(env).not.toContain(`"${id}"`);
        }
      }
      const inSecretsOnly: [any, string[]][] = [
        [
          agentC,
          [
            'DIFY_AGENT_REDIS_URL',
            'DIFY_AGENT_PLUGIN_DAEMON_API_KEY',
            'DIFY_AGENT_INNER_API_KEY',
            'DIFY_AGENT_LOCAL_SANDBOX_AUTH_TOKEN',
            'DIFY_AGENT_SERVER_SECRET_KEY',
            'DIFY_AGENT_API_TOKEN',
          ],
        ],
        [sandboxC, ['SHELLCTL_AUTH_TOKEN']],
        [containerByName(apiTd, 'Main'), ['AGENT_BACKEND_API_TOKEN', 'INNER_API_KEY_FOR_PLUGIN', 'PLUGIN_DAEMON_KEY']],
        [containerByName(apiTd, 'Worker'), ['AGENT_BACKEND_API_TOKEN', 'PLUGIN_DAEMON_KEY']],
      ];
      for (const [c, names] of inSecretsOnly) {
        for (const name of names) {
          expect(namedEntries(c.Secrets, name)).toHaveLength(1);
          expect(namedEntries(c.Environment, name)).toHaveLength(0);
        }
      }
    });
  });

  // ---- security groups ----
  describe('security groups', () => {
    let rules: Rule[];
    let sg: {
      sandbox: string;
      squid: string;
      agent: string;
      api: string;
      web: string;
      efs: string;
      redis: string;
      aurora: string;
      endpoints: string[];
    };

    beforeAll(() => {
      rules = allRules(t);
      const mountTargetSgs = uniqSorted(
        Object.values<any>(resourcesOfType(t, 'AWS::EFS::MountTarget')).flatMap((m) =>
          toArr(m.Properties.SecurityGroups).map((x: any) => sgIdOf(x)!),
        ),
      );
      expect(mountTargetSgs).toHaveLength(1);
      const redisSgs = Object.values<any>(resourcesOfType(t, 'AWS::ElastiCache::ReplicationGroup')).flatMap((r) =>
        toArr(r.Properties.SecurityGroupIds).map((x: any) => sgIdOf(x)!),
      );
      expect(redisSgs).toHaveLength(1);
      const auroraSgs = Object.values<any>(resourcesOfType(t, 'AWS::RDS::DBCluster')).flatMap((r) =>
        toArr(r.Properties.VpcSecurityGroupIds).map((x: any) => sgIdOf(x)!),
      );
      expect(auroraSgs).toHaveLength(1);
      const endpointSgs = uniqSorted(
        INTERFACE_SUFFIXES.flatMap((s) =>
          toArr(endpointByServiceSuffix(t, s)[1].Properties.SecurityGroupIds).map((x: any) => sgIdOf(x)!),
        ),
      );
      expect(endpointSgs).toHaveLength(4);
      sg = {
        sandbox: serviceSg(sandboxSvc),
        squid: serviceSg(squidSvc),
        agent: serviceSg(agentSvc),
        api: serviceSg(ecsServiceByCloudMapName(t, 'api')[1]),
        web: serviceSg(webEcsService(t)[1]),
        efs: mountTargetSgs[0],
        redis: redisSgs[0],
        aurora: auroraSgs[0],
        endpoints: endpointSgs,
      };
    });

    const of = (dir: 'in' | 'out', group: string) => rules.filter((r) => r.dir === dir && r.group === group);

    test('local_sandbox SG: ingress only 5004 from agent_backend; egress only squid 3128, 4 endpoint SGs 443, EFS 2049, S3 prefix list 443', () => {
      expect(sorted(of('in', sg.sandbox).map(key))).toEqual([tcp(5004, 'sg:' + sg.agent)]);
      expect(sorted(of('out', sg.sandbox).map(key))).toEqual(
        sorted([
          tcp(3128, 'sg:' + sg.squid),
          tcp(2049, 'sg:' + sg.efs),
          tcp(443, 'pl'),
          ...sg.endpoints.map((e) => tcp(443, 'sg:' + e)),
        ]),
      );
      expect(of('out', sg.sandbox).filter((r) => r.peer.startsWith('cidr'))).toHaveLength(0);
    });

    test('ingress rules from the local_sandbox SG are only squid 3128, EFS 2049 and the 4 endpoints 443', () => {
      const fromSandbox = rules.filter((r) => r.dir === 'in' && r.peer === 'sg:' + sg.sandbox);
      expect(sorted(fromSandbox.map((r) => `${r.group}/${key(r)}`))).toEqual(
        sorted([
          `${sg.squid}/${tcp(3128, 'sg:' + sg.sandbox)}`,
          `${sg.efs}/${tcp(2049, 'sg:' + sg.sandbox)}`,
          ...sg.endpoints.map((e) => `${e}/${tcp(443, 'sg:' + sg.sandbox)}`),
        ]),
      );
      for (const other of [sg.api, sg.agent, sg.redis, sg.aurora, sg.web]) {
        expect(fromSandbox.filter((r) => r.group === other)).toHaveLength(0);
      }
    });

    test('the api SG and the agent_backend SG have no rule referring to the local_sandbox SG', () => {
      for (const g of [sg.api, sg.agent]) {
        expect(rules.filter((r) => r.group === g && r.peer === 'sg:' + sg.sandbox)).toHaveLength(0);
      }
    });

    test('squid SG ingress is only 3128 from local_sandbox; agent_backend SG ingress is only 5050 from api and squid', () => {
      expect(sorted(of('in', sg.squid).map(key))).toEqual([tcp(3128, 'sg:' + sg.sandbox)]);
      expect(sorted(of('in', sg.agent).map(key))).toEqual(
        sorted([tcp(5050, 'sg:' + sg.api), tcp(5050, 'sg:' + sg.squid)]),
      );
    });

    test('api SG allows 5001 and 5002 from agent_backend and 5001 from squid; Redis allows 6379 from agent_backend only among the new SGs', () => {
      const apiIn = of('in', sg.api).map(key);
      for (const k of [tcp(5001, 'sg:' + sg.agent), tcp(5002, 'sg:' + sg.agent), tcp(5001, 'sg:' + sg.squid)]) {
        expect(apiIn.filter((x) => x === k)).toHaveLength(1);
      }
      const redisIn = of('in', sg.redis);
      expect(redisIn.map(key).filter((x) => x === tcp(6379, 'sg:' + sg.agent))).toHaveLength(1);
      expect(redisIn.filter((r) => r.peer === 'sg:' + sg.sandbox || r.peer === 'sg:' + sg.squid)).toHaveLength(0);
    });

    test('EFS SG ingress is only 2049 from local_sandbox', () => {
      expect(sorted(of('in', sg.efs).map(key))).toEqual([tcp(2049, 'sg:' + sg.sandbox)]);
    });
  });

  // ---- shellctl ----
  test('local_sandbox runs shellctl with auth, keeps the image entrypoint/user and uses the proxy', () => {
    expect(sandboxC.Command).toEqual(['shellctl', 'serve', '--listen', '0.0.0.0:5004', '--require-auth-token']);
    expect(sandboxC.EntryPoint).toBeUndefined();
    expect(sandboxC.User).toBeUndefined();
    expect(envValue(sandboxC, 'HTTP_PROXY')).toBe(`http://squid.${ns}:3128`);
    expect(envValue(sandboxC, 'HTTPS_PROXY')).toBe(`http://squid.${ns}:3128`);
    expect(envValue(sandboxC, 'NO_PROXY')).toBe('localhost,127.0.0.1');
    expect(namedEntries(sandboxC.Environment, 'XDG_DATA_HOME')).toHaveLength(1);
    expect(namedEntries(sandboxC.Secrets, 'SHELLCTL_AUTH_TOKEN')).toHaveLength(1);
  });
  // ---- squid ACL host names ----
  describe('squid ACL host names', () => {
    test('squid has HTTP_PORT 3128, no AGENT_BACKEND_HOST / API_HOST (the hosts are written into the config) and no private allow lists; agent-backend and api are in the namespace', () => {
      const nsId = Object.keys(resourcesOfType(t, 'AWS::ServiceDiscovery::PrivateDnsNamespace'))[0];
      for (const name of ['agent-backend', 'api']) {
        const sd = t.Resources[cloudMapServiceId(t, name)];
        expect(sd.Properties.NamespaceId).toEqual({ 'Fn::GetAtt': [nsId, 'Id'] });
      }
      expect(envValue(squidC, 'HTTP_PORT')).toBe('3128');
      for (const name of [
        'AGENT_BACKEND_HOST',
        'API_HOST',
        'SSRF_PROXY_ALLOW_PRIVATE_IPS',
        'SSRF_PROXY_ALLOW_PRIVATE_DOMAINS',
      ]) {
        expect(namedEntries(squidC.Environment, name)).toHaveLength(0);
        expect(namedEntries(squidC.Secrets, name)).toHaveLength(0);
      }
    });

    test('agent_backend stub and files URLs are http:// and use the dstdomain hosts of the squid agent config', () => {
      const stub = new URL(envValue(agentC, 'DIFY_AGENT_STUB_API_BASE_URL'));
      const files = new URL(envValue(agentC, 'DIFY_AGENT_SANDBOX_FILES_BASE_URL'));
      expect(stub.protocol).toBe('http:');
      expect(files.protocol).toBe('http:');
      expect(stub.hostname).toBe(`agent-backend.${ns}`);
      expect(files.hostname).toBe(`api.${ns}`);
      expect(stub.hostname).toBe(squidDstdomainHost(squidC, 'dst_agent_backend'));
      expect(files.hostname).toBe(squidDstdomainHost(squidC, 'dst_dify_api'));
    });
  });

  // ---- ports of the stub and files URLs ----
  // Upstream 1.18.0 squid has no port ACL, so the ports are limited only by the security groups
  // (agent_backend 5050 from squid, api 5001 from squid). The URLs must stay on those ports.
  describe('ports of the stub and files URLs', () => {
    test('the synthesized stub URL uses port 5050 and the files URL uses port 5001', () => {
      expect(urlPort(envValue(agentC, 'DIFY_AGENT_STUB_API_BASE_URL'))).toBe(5050);
      expect(urlPort(envValue(agentC, 'DIFY_AGENT_SANDBOX_FILES_BASE_URL'))).toBe(5001);
    });
  });

  // ---- service count and deployment ----
  test('desired counts, local_sandbox deployment 0/100, no ECS Exec, no load balancer, Cloud Map names', () => {
    expect(sandboxSvc.Properties.DesiredCount).toBe(1);
    expect(sandboxSvc.Properties.DeploymentConfiguration.MinimumHealthyPercent).toBe(0);
    expect(sandboxSvc.Properties.DeploymentConfiguration.MaximumPercent).toBe(100);
    expect(agentSvc.Properties.DesiredCount).toBe(1);
    expect(squidSvc.Properties.DesiredCount).toBe(1);
    for (const svc of [agentSvc, sandboxSvc, squidSvc]) {
      expect([false, undefined]).toContain(svc.Properties.EnableExecuteCommand);
      expect(toArr(svc.Properties.LoadBalancers)).toHaveLength(0);
    }
    // ecsServiceByCloudMapName already checked one registration per name
    for (const name of ['agent-backend', 'local-sandbox', 'squid']) expect(cloudMapServiceId(t, name)).toBeDefined();
  });

  // ---- task roles without permissions ----
  test('local_sandbox and agent_backend task roles have no permissions, no ssmmessages on agent roles, exec role reads only the shellctl secret', () => {
    const sandboxTd = taskDefOf(t, sandboxSvc);
    const agentTd = taskDefOf(t, agentSvc);
    expect(permissionSourcesOfRole(t, roleIdOf(sandboxTd.Properties.TaskRoleArn))).toEqual([]);
    expect(permissionSourcesOfRole(t, roleIdOf(agentTd.Properties.TaskRoleArn))).toEqual([]);

    for (const td of [sandboxTd, agentTd]) {
      for (const arn of [td.Properties.TaskRoleArn, td.Properties.ExecutionRoleArn]) {
        const statements = policyStatementsOfRole(t, roleIdOf(arn));
        expect(JSON.stringify(statements)).not.toContain('ssmmessages');
      }
    }

    const execStatements = policyStatementsOfRole(t, roleIdOf(sandboxTd.Properties.ExecutionRoleArn)).filter((s) =>
      toArr(s.Action).some((a: string) => a.startsWith('secretsmanager:')),
    );
    expect(uniqSorted(execStatements.flatMap(resourcesOf).map((r) => viaSecret(t, r)))).toEqual([
      '${' + secretIdOf(t, sandboxC, 'SHELLCTL_AUTH_TOKEN') + '}',
    ]);
  });

  // ---- EFS ----
  test('EFS: encrypted, retained, no file system policy, 2 access points, mounted at /home/dify and /workspace with TLS and without IAM', () => {
    const fss = Object.entries<any>(resourcesOfType(t, 'AWS::EFS::FileSystem'));
    expect(fss).toHaveLength(1);
    const [fsId, fs] = fss[0];
    expect(fs.Properties.Encrypted).toBe(true);
    expect(fs.DeletionPolicy).toBe('Retain');
    expect(fs.Properties.FileSystemPolicy).toBeUndefined();

    const aps = Object.entries<any>(resourcesOfType(t, 'AWS::EFS::AccessPoint'));
    expect(aps).toHaveLength(2);
    for (const [, ap] of aps) expect(ap.Properties.FileSystemId).toEqual({ Ref: fsId });
    const apIds = aps.map(([id]) => id);

    const volumes = new Map<string, any>(
      toArr(taskDefOf(t, sandboxSvc).Properties.Volumes).map((v: any) => [v.Name, v]),
    );
    const mounts = toArr(sandboxC.MountPoints);
    expect(sorted(mounts.map((m: any) => m.ContainerPath))).toEqual(['/home/dify', '/workspace']);
    const usedAps: string[] = [];
    for (const m of mounts) {
      const efs = volumes.get(m.SourceVolume)?.EFSVolumeConfiguration;
      expect(efs).toBeDefined();
      expect(efs.FilesystemId).toEqual({ Ref: fsId });
      expect(efs.TransitEncryption).toBe('ENABLED');
      expect([undefined, 'DISABLED']).toContain(efs.AuthorizationConfig?.IAM);
      usedAps.push(efs.AuthorizationConfig?.AccessPointId?.Ref);
    }
    expect(sorted(usedAps)).toEqual(sorted(apIds));
  });

  // ---- VPC endpoints ----
  describe('VPC endpoints', () => {
    test('4 interface endpoints with private DNS in the private subnets, and 1 S3 gateway on the private route tables only', () => {
      const privSubnets = sorted(privateSubnetIds(t));
      expect(privSubnets).toHaveLength(2);
      for (const suffix of INTERFACE_SUFFIXES) {
        const [, ep] = endpointByServiceSuffix(t, suffix);
        expect(ep.Properties.VpcEndpointType).toBe('Interface');
        expect(ep.Properties.PrivateDnsEnabled).toBe(true);
        expect(sorted(toArr(ep.Properties.SubnetIds).map((s: any) => s.Ref))).toEqual(privSubnets);
      }
      const [, s3] = endpointByServiceSuffix(t, '.s3');
      expect(s3.Properties.VpcEndpointType).toBe('Gateway');
      const privTables = uniqSorted(privateRouteTableIds(t));
      expect(privTables).toHaveLength(2);
      expect(sorted(toArr(s3.Properties.RouteTableIds).map((r: any) => r.Ref))).toEqual(privTables);
    });

    test('policies match exactly, and the ECR pull statements include repository/dify-images (customEcrRepositoryName)', () => {
      assertEndpointPolicies(t);
      for (const suffix of ['.ecr.api', '.ecr.dkr']) {
        expect(resourcesOf(ecrPullStatement(t, suffix)).filter(isCustomRepositoryArn)).toHaveLength(1);
      }
    });

    test('the principals include api, web, agent_backend, local_sandbox and squid roles', () => {
      const principals = expectedPrincipals(t);
      for (const td of [apiTd, webTd, taskDefOf(t, agentSvc), taskDefOf(t, sandboxSvc), taskDefOf(t, squidSvc)]) {
        expect(principals).toContain(canon(td.Properties.ExecutionRoleArn));
        expect(principals).toContain(canon(td.Properties.TaskRoleArn));
      }
    });
  });

  // ---- Main / Worker / web ----
  test('AGENT_BACKEND_BASE_URL only on api Main/Worker, NEXT_PUBLIC_ENABLE_AGENT_V2* only on web Main', () => {
    const url = `http://agent-backend.${ns}:5050`;
    expect(envValue(containerByName(apiTd, 'Main'), 'AGENT_BACKEND_BASE_URL')).toBe(url);
    expect(envValue(containerByName(apiTd, 'Worker'), 'AGENT_BACKEND_BASE_URL')).toBe(url);
    const webMain = containerByName(webTd, 'Main');
    expect(envValue(webMain, 'NEXT_PUBLIC_ENABLE_AGENT_V2')).toBe('true');
    expect(envValue(webMain, 'NEXT_PUBLIC_ENABLE_AGENT_V2_IN_CHATFLOW')).toBe('true');

    const holders = (name: string): string[] =>
      allTaskDefs(t).flatMap(([id, td]) =>
        td.Properties.ContainerDefinitions.filter(
          (c: any) => namedEntries(c.Environment, name).length > 0 || namedEntries(c.Secrets, name).length > 0,
        ).map((c: any) => `${id}/${c.Name}`),
      );
    const apiTdId = ecsServiceByCloudMapName(t, 'api')[1].Properties.TaskDefinition.Ref;
    const webTdId = webEcsService(t)[1].Properties.TaskDefinition.Ref;
    expect(sorted(holders('AGENT_BACKEND_BASE_URL'))).toEqual(sorted([`${apiTdId}/Main`, `${apiTdId}/Worker`]));
    expect(holders('NEXT_PUBLIC_ENABLE_AGENT_V2')).toEqual([`${webTdId}/Main`]);
    expect(holders('NEXT_PUBLIC_ENABLE_AGENT_V2_IN_CHATFLOW')).toEqual([`${webTdId}/Main`]);
  });

  // ---- agent_backend values ----
  test('agent_backend environment, port 5050 and the /openapi.json health check', () => {
    expect(envValue(agentC, 'DIFY_AGENT_PLUGIN_DAEMON_URL')).toBe(`http://api.${ns}:5002`);
    expect(envValue(agentC, 'DIFY_AGENT_INNER_API_URL')).toBe(`http://api.${ns}:5001`);
    expect(envValue(agentC, 'DIFY_AGENT_RUNTIME_BACKEND')).toBe('local');
    expect(envValue(agentC, 'DIFY_AGENT_LOCAL_SANDBOX_ENDPOINT')).toBe(`http://local-sandbox.${ns}:5004`);
    expect(envValue(agentC, 'DIFY_AGENT_STUB_API_BASE_URL')).toBe(`http://agent-backend.${ns}:5050/agent-stub`);
    expect(envValue(agentC, 'DIFY_AGENT_SANDBOX_FILES_BASE_URL')).toBe(`http://api.${ns}:5001`);

    // DIFY_AGENT_REDIS_URL is an SSM parameter: rediss://...:6379/2?...
    const redisUrl = canon(secretValueFrom(agentC, 'DIFY_AGENT_REDIS_URL'));
    expect(redisUrl).toContain(':ssm:');
    const m = /\$\{([A-Za-z0-9]+)\}$/.exec(redisUrl);
    expect(m).not.toBeNull();
    const param = t.Resources[m![1]];
    expect(param.Type).toBe('AWS::SSM::Parameter');
    const value = canon(param.Properties.Value);
    expect(value.startsWith('rediss://')).toBe(true);
    expect(value).toMatch(/\/2(\?|$)/);

    expect(toArr(agentC.PortMappings).map((p: any) => p.ContainerPort)).toEqual([5050]);
    expect(JSON.stringify(agentC.HealthCheck?.Command ?? [])).toContain('/openapi.json');
  });

  // ---- images from customEcrRepositoryName ----
  test('local_sandbox and agent_backend images are the dify-images ECR repository with the dify-agent-*_<imageTag> tags', () => {
    expect(canon(sandboxC.Image)).toBe(ECR_IMAGE_PREFIX + 'dify-agent-local-sandbox_1.18.0');
    expect(canon(agentC.Image)).toBe(ECR_IMAGE_PREFIX + 'dify-agent-backend_1.18.0');
  });

  test('the ECR endpoints allow repository/dify-images, and the local_sandbox and agent_backend execution roles pull from it', () => {
    for (const suffix of ['.ecr.api', '.ecr.dkr']) {
      expect(resourcesOf(ecrPullStatement(t, suffix)).filter(isCustomRepositoryArn)).toHaveLength(1);
    }
    for (const svc of [sandboxSvc, agentSvc]) {
      const repos = execRolePullRepositories(t, taskDefOf(t, svc));
      expect(repos).toHaveLength(1);
      expect(isCustomRepositoryArn(repos[0])).toBe(true);
    }
  });

  // ---- no cycle ----
  test('has no circular dependency among resources', () => {
    const cycle = findCycle(t.Resources);
    expect(cycle === undefined ? 'no cycle' : cycle.join(' -> ')).toBe('no cycle');
  });
});

// ---- resources added after the construct ----

describe('VPC endpoint policies pick up resources added after AgentServices', () => {
  let t: any;

  beforeAll(() => {
    // a new app and stack; Template.fromStack is called only after the additions (Lazy.list caches)
    t = synthWithAgent((stack) => {
      const td = new ecs.FargateTaskDefinition(stack, 'LateTask', { cpu: 256, memoryLimitMiB: 512 });
      const lateSecret = new Secret(stack, 'LateSecret');
      td.addContainer('FakeLlm', {
        image: ecs.ContainerImage.fromRegistry('example.invalid/fake-llm:1'),
        logging: ecs.LogDriver.awsLogs({ streamPrefix: 'log' }),
        secrets: { FAKE_TOKEN: ecs.Secret.fromSecretsManager(lateSecret) },
      });
    });
  }, SYNTH_TIMEOUT);

  test('policies still match exactly with the late task definition, log group and secret', () => {
    assertEndpointPolicies(t);
  });

  test('the late log group, secret and roles are in the Logs, Secrets Manager and principal sets', () => {
    const logGroupId = logicalIdStartingWith(t, 'AWS::Logs::LogGroup', 'LateTaskFakeLlmLogGroup');
    const secretId = logicalIdStartingWith(t, 'AWS::SecretsManager::Secret', 'LateSecret');
    const tdId = logicalIdStartingWith(t, 'AWS::ECS::TaskDefinition', 'LateTask');
    const td = t.Resources[tdId];

    const logs = statementsOf(endpointByServiceSuffix(t, '.logs')[1])[0];
    expect(resourcesOf(logs)).toContain('${' + logGroupId + '.Arn}');
    const secrets = statementsOf(endpointByServiceSuffix(t, '.secretsmanager')[1])[0];
    expect(resourcesOf(secrets)).toContain('${' + secretId + '}');
    expect(awsPrincipalsOf(secrets)).toContain(canon(td.Properties.ExecutionRoleArn));
    expect(awsPrincipalsOf(secrets)).toContain(canon(td.Properties.TaskRoleArn));
  });
});

// ---- existing users ----

describe('without AgentServices', () => {
  test(
    'the non-closed (CloudFront) stack has no EFS file system and no VPC endpoint',
    () => {
      const t = Template.fromStack(newDifyStack(new cdk.App())).toJSON();
      expect(Object.keys(resourcesOfType(t, 'AWS::EFS::FileSystem'))).toHaveLength(0);
      expect(Object.keys(resourcesOfType(t, 'AWS::EC2::VPCEndpoint'))).toHaveLength(0);
    },
    SYNTH_TIMEOUT,
  );
});

// ---- the asset repositories stay ----

describe('the ECR endpoint policies keep the CDK asset repositories next to customEcrRepositoryName', () => {
  let t: any;

  beforeAll(() => {
    t = synthWithAgent((stack) => {
      const td = new ecs.FargateTaskDefinition(stack, 'LateAssetTask', { cpu: 256, memoryLimitMiB: 512 });
      td.addContainer('LateAsset', {
        // a DockerImageAsset (synth does not build it) from an existing directory
        image: ecs.ContainerImage.fromAsset(path.join(__dirname, '../lib/constructs/dify-services/docker/sandbox')),
        logging: ecs.LogDriver.awsLogs({ streamPrefix: 'log' }),
      });
    });
  }, SYNTH_TIMEOUT);

  test('ecr.api and ecr.dkr pull statements contain both repository/dify-images and the repository of the late asset', () => {
    const lateTd = t.Resources[logicalIdStartingWith(t, 'AWS::ECS::TaskDefinition', 'LateAssetTask')];
    const lateRepos = execRolePullRepositories(t, lateTd);
    expect(lateRepos).toHaveLength(1);
    expect(isAssetRepositoryArn(lateRepos[0])).toBe(true);
    for (const suffix of ['.ecr.api', '.ecr.dkr']) {
      const resources = resourcesOf(ecrPullStatement(t, suffix));
      expect(resources.filter(isCustomRepositoryArn)).toHaveLength(1);
      expect(resources).toContain(lateRepos[0]);
      expect(uniqSorted(resources)).toEqual(expectedEcrRepositories(t));
    }
  });
});

// ---- the closed VPC ----

describe('the closed VPC with AgentServices', () => {
  let t: any;
  let sandboxSvc: any;
  let squidSvc: any;

  beforeAll(() => {
    t = synthWithAgent(undefined, CLOSED_PROPS);
    sandboxSvc = ecsServiceByCloudMapName(t, 'local-sandbox')[1];
    squidSvc = ecsServiceByCloudMapName(t, 'squid')[1];
  }, SYNTH_TIMEOUT);

  test('one endpoint each for .ecr.api, .ecr.dkr, .secretsmanager, .logs and .s3, and they are the ones of VpcEndpoints', () => {
    for (const suffix of [...INTERFACE_SUFFIXES, '.s3']) {
      const [id] = endpointByServiceSuffix(t, suffix);
      expect(id.startsWith('VpcEndpoints')).toBe(true);
    }
  });

  test('the EFS mount targets are in the Isolated subnets', () => {
    const isolated = new Set(subnetIdsOfType(t, 'Isolated'));
    expect(isolated.size).toBe(2);
    const mts = Object.values<any>(resourcesOfType(t, 'AWS::EFS::MountTarget'));
    expect(mts).toHaveLength(2);
    for (const m of mts) expect(isolated.has(m.Properties.SubnetId.Ref)).toBe(true);
  });

  test('local_sandbox SG egress is only squid 3128, the 4 existing endpoint SGs 443, EFS 2049 and the S3 prefix list 443; the 4 endpoint SGs allow 443 from local_sandbox', () => {
    const rules = allRules(t);
    const sandbox = serviceSg(sandboxSvc);
    const squid = serviceSg(squidSvc);
    const efs = efsMountTargetSgs(t);
    expect(efs).toHaveLength(1);
    const endpoints = interfaceEndpointSgs(t);
    expect(endpoints).toHaveLength(4);
    const out = rules.filter((r) => r.dir === 'out' && r.group === sandbox);
    expect(sorted(out.map(key))).toEqual(
      sorted([
        tcp(3128, 'sg:' + squid),
        tcp(2049, 'sg:' + efs[0]),
        tcp(443, 'pl'),
        ...endpoints.map((e) => tcp(443, 'sg:' + e)),
      ]),
    );
    expect(out.filter((r) => r.peer.startsWith('cidr'))).toHaveLength(0);
    for (const e of endpoints) {
      expect(rules.filter((r) => r.dir === 'in' && r.group === e && key(r) === tcp(443, 'sg:' + sandbox))).toHaveLength(
        1,
      );
    }
  });
});

describe('the closed VPC needs exactly one existing endpoint of each service', () => {
  test(
    'without the existing .ecr.api endpoint, AgentServices throws (found 0)',
    () => {
      const stack = newDifyStack(new cdk.App(), CLOSED_PROPS);
      expect(stack.node.findChild('VpcEndpoints').node.tryRemoveChild('ecr.api')).toBe(true);
      expect(() => newAgent(stack)).toThrow(/exactly one existing "\.ecr\.api" VPC endpoint.*found 0/);
    },
    SYNTH_TIMEOUT,
  );

  test(
    'with a second .ecr.api endpoint, AgentServices throws (found 2)',
    () => {
      const stack = newDifyStack(new cdk.App(), CLOSED_PROPS);
      new ec2.InterfaceVpcEndpoint(stack, 'SecondEcrApiEndpoint', {
        vpc: stack.node.findChild('Vpc') as IVpc,
        service: ec2.InterfaceVpcEndpointAwsService.ECR,
      });
      expect(() => newAgent(stack)).toThrow(/exactly one existing "\.ecr\.api" VPC endpoint.*found 2/);
    },
    SYNTH_TIMEOUT,
  );
});

// ---- an existing VPC (vpcId) ----

describe('AgentServices with an existing VPC (vpcId)', () => {
  const LOOKUP_VPC_ID = 'vpc-12345678';
  const subnet = (n: number, az: string) => ({
    subnetId: `subnet-0000000${n}`,
    cidr: `10.0.${n}.0/24`,
    availabilityZone: az,
    routeTableId: `rtb-0000000${n}`,
  });
  const lookupResponse = {
    vpcId: LOOKUP_VPC_ID,
    vpcCidrBlock: '10.0.0.0/16',
    availabilityZones: [`${REGION}a`, `${REGION}b`],
    subnetGroups: [
      { name: 'Public', type: 'Public', subnets: [subnet(1, `${REGION}a`), subnet(2, `${REGION}b`)] },
      { name: 'Private', type: 'Private', subnets: [subnet(3, `${REGION}a`), subnet(4, `${REGION}b`)] },
    ],
  };

  test(
    'the stack builds with the looked-up VPC, and new AgentServices with vpcEndpointSecurityGroupIds synthesizes',
    () => {
      // the context key of the lookup is the one a first synth reports as missing
      const first = new cdk.App();
      newDifyStack(first, { vpcId: LOOKUP_VPC_ID });
      const missing = (first.synth().manifest.missing ?? []).filter((m) => String(m.provider) === 'vpc-provider');
      expect(missing).toHaveLength(1);

      const app = new cdk.App({ context: { [missing[0].key]: lookupResponse } });
      let stack!: DifyOnAwsStack;
      let vpc!: IVpc;
      expect(() => {
        stack = newDifyStack(app, { vpcId: LOOKUP_VPC_ID });
        vpc = stack.node.findChild('Vpc') as IVpc;
      }).not.toThrow();
      expect(vpc.vpcId).toBe(LOOKUP_VPC_ID);
      expect(vpc instanceof ec2.Vpc).toBe(false);
      expect(() => {
        new AgentServices(stack, 'Agent', {
          cluster: stack.node.findChild('Cluster') as ecs.Cluster,
          vpc,
          redis: stack.node.findChild('Redis') as Redis,
          api: stack.node.findChild('ApiService') as ApiService,
          web: stack.node.findChild('WebService') as WebService,
          storageBucket: stack.node.findChild('StorageBucket') as Bucket,
          imageTag: '1.18.0',
          vpcEndpointSecurityGroupIds: ['sg-0a1b2c3d4e5f60001'],
        } as any);
        Template.fromStack(stack);
      }).not.toThrow();
    },
    SYNTH_TIMEOUT,
  );
});

// ---- customEcrRepositoryName is required ----

describe('AgentServices requires customEcrRepositoryName', () => {
  test(
    'the stack builds without customEcrRepositoryName, and new AgentServices throws the requires message',
    () => {
      let stack!: DifyOnAwsStack;
      expect(() => {
        stack = newDifyStack(new cdk.App(), { customEcrRepositoryName: undefined });
      }).not.toThrow();
      expect(() => newAgent(stack)).toThrow(/AgentServices requires customEcrRepositoryName/);
    },
    SYNTH_TIMEOUT,
  );
});
