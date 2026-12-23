import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { DifyOnAwsStack, DifyOnAwsStackProps } from '../lib/dify-on-aws-stack';
import { findCycle } from './helpers/find-cycle';

// Each synth of DifyOnAwsStack takes several seconds.
const SYNTH_TIMEOUT = 300_000;

type Resources = { [logicalId: string]: any };

const synth = (stackName: string, props: Partial<DifyOnAwsStackProps> = {}): any => {
  const app = new cdk.App();
  const stack = new DifyOnAwsStack(app, stackName, {
    env: { region: 'us-west-2', account: '123456789012' },
    crossRegionReferences: true,
    difySandboxImageTag: '0.2.4',
    ...props,
  });
  return Template.fromStack(stack).toJSON();
};

const resourcesOfType = (template: any, type: string): Resources => {
  const result: Resources = {};
  for (const [id, r] of Object.entries<any>(template.Resources)) {
    if (r.Type === type) result[id] = r;
  }
  return result;
};

const onlyOne = (resources: Resources): [string, any] => {
  const entries = Object.entries(resources);
  expect(entries).toHaveLength(1);
  return entries[0];
};

const ecsService = (template: any, prefix: 'ApiServiceFargateService' | 'WebServiceFargateService'): [string, any] => {
  const services = resourcesOfType(template, 'AWS::ECS::Service');
  const matched: Resources = {};
  for (const [id, r] of Object.entries(services)) {
    if (id.startsWith(prefix)) matched[id] = r;
  }
  return onlyOne(matched);
};

// logical ID of the single security group attached to the ECS service
const serviceSecurityGroupId = (service: any): string => {
  const sgs = service.Properties.NetworkConfiguration.AwsvpcConfiguration.SecurityGroups;
  expect(sgs).toHaveLength(1);
  return sgs[0]['Fn::GetAtt'][0];
};

const webMainContainer = (template: any): any => {
  const [, web] = ecsService(template, 'WebServiceFargateService');
  const taskDefId = web.Properties.TaskDefinition.Ref;
  const containers = template.Resources[taskDefId].Properties.ContainerDefinitions;
  const main = containers.filter((c: any) => c.Name === 'Main');
  expect(main).toHaveLength(1);
  return main[0];
};

const namedEntries = (list: any[] | undefined, name: string): any[] => (list ?? []).filter((e) => e.Name === name);

const namespaceName = (template: any): string => {
  const [, ns] = onlyOne(resourcesOfType(template, 'AWS::ServiceDiscovery::PrivateDnsNamespace'));
  return ns.Properties.Name;
};

const DNS_LABEL = /^[a-z0-9-]+$/;
const labelOf = (name: string): string => name.replace(/\.internal$/, '');

// ---- per configuration ----

const configs: [string, Partial<DifyOnAwsStackProps>][] = [
  ['CloudFront (default)', {}],
  ['closed network', { useCloudFront: false, internalAlb: true, vpcIsolated: true, customEcrRepositoryName: 'custom' }],
];

describe.each(configs)('service discovery: %s', (configName, props) => {
  let template: any;

  beforeAll(() => {
    template = synth('TestStack', props);
  }, SYNTH_TIMEOUT);

  test('has exactly one private DNS namespace with a valid *.internal name', () => {
    const name = namespaceName(template);
    expect(name).toMatch(/^[a-z0-9-]+\.internal$/);
    expect(labelOf(name).length).toBeLessThanOrEqual(63);
  });

  test('has exactly one Cloud Map service "api" in that namespace (A, TTL 10, MULTIVALUE)', () => {
    const [nsId] = onlyOne(resourcesOfType(template, 'AWS::ServiceDiscovery::PrivateDnsNamespace'));
    const [, svc] = onlyOne(resourcesOfType(template, 'AWS::ServiceDiscovery::Service'));
    expect(svc.Properties.Name).toBe('api');
    expect(svc.Properties.NamespaceId).toEqual({ 'Fn::GetAtt': [nsId, 'Id'] });
    expect(svc.Properties.DnsConfig.DnsRecords).toEqual([{ Type: 'A', TTL: 10 }]);
    expect(svc.Properties.DnsConfig.RoutingPolicy).toBe('MULTIVALUE');
  });

  test('registers only the api ECS service to the Cloud Map service', () => {
    const [svcId] = onlyOne(resourcesOfType(template, 'AWS::ServiceDiscovery::Service'));
    const [, api] = ecsService(template, 'ApiServiceFargateService');
    const [, web] = ecsService(template, 'WebServiceFargateService');
    expect(api.Properties.ServiceRegistries).toHaveLength(1);
    expect(api.Properties.ServiceRegistries[0].RegistryArn).toEqual({ 'Fn::GetAtt': [svcId, 'Arn'] });
    expect(web.Properties.ServiceRegistries).toBeUndefined();
  });

  test('passes SERVER_CONSOLE_API_URL=http://api.<namespace>:5001 to web and keeps CONSOLE_API_URL', () => {
    const main = webMainContainer(template);
    const server = namedEntries(main.Environment, 'SERVER_CONSOLE_API_URL');
    expect(server).toHaveLength(1);
    expect(server[0].Value).toBe(`http://api.${namespaceName(template)}:5001`);

    const consoleApi = namedEntries(main.Environment, 'CONSOLE_API_URL');
    expect(consoleApi).toHaveLength(1);
    expect(consoleApi[0].Value).toEqual(template.Outputs.DifyUrl.Value); // alb.url
  });

  test('allows tcp/5001 from the web SG to the api SG with exactly one ingress', () => {
    const [, api] = ecsService(template, 'ApiServiceFargateService');
    const [, web] = ecsService(template, 'WebServiceFargateService');
    const apiSg = serviceSecurityGroupId(api);
    const webSg = serviceSecurityGroupId(web);
    const matched = Object.values(resourcesOfType(template, 'AWS::EC2::SecurityGroupIngress')).filter(
      (r: any) =>
        JSON.stringify(r.Properties.GroupId) === JSON.stringify({ 'Fn::GetAtt': [apiSg, 'GroupId'] }) &&
        JSON.stringify(r.Properties.SourceSecurityGroupId) === JSON.stringify({ 'Fn::GetAtt': [webSg, 'GroupId'] }),
    );
    expect(matched).toHaveLength(1);
    expect(matched[0].Properties).toMatchObject({ IpProtocol: 'tcp', FromPort: 5001, ToPort: 5001 });
  });

  test('updates the web ECS service after the api ECS service, Cloud Map service and the ingress', () => {
    const [apiId, api] = ecsService(template, 'ApiServiceFargateService');
    const [, web] = ecsService(template, 'WebServiceFargateService');
    const [svcId] = onlyOne(resourcesOfType(template, 'AWS::ServiceDiscovery::Service'));
    const apiSg = serviceSecurityGroupId(api);
    const webSg = serviceSecurityGroupId(web);
    const ingressIds = Object.entries(resourcesOfType(template, 'AWS::EC2::SecurityGroupIngress'))
      .filter(
        ([, r]) =>
          JSON.stringify(r.Properties.GroupId) === JSON.stringify({ 'Fn::GetAtt': [apiSg, 'GroupId'] }) &&
          JSON.stringify(r.Properties.SourceSecurityGroupId) === JSON.stringify({ 'Fn::GetAtt': [webSg, 'GroupId'] }),
      )
      .map(([id]) => id);
    expect(ingressIds).toHaveLength(1);

    const dependsOn: string[] = web.DependsOn ?? [];
    expect(dependsOn).toEqual(expect.arrayContaining([apiId, svcId, ingressIds[0]]));
  });

  // `cdk synth` does not check cycles inside one stack; this is the only guard.
  test('has no circular dependency among resources', () => {
    const cycle = findCycle(template.Resources);
    expect(cycle === undefined ? 'no cycle' : cycle.join(' -> ')).toBe('no cycle');
  });

  if (configName === 'closed network') {
    test('keeps 9 VPC endpoints (no endpoint added for Cloud Map)', () => {
      expect(Object.keys(resourcesOfType(template, 'AWS::EC2::VPCEndpoint'))).toHaveLength(9);
    });

    test('does not allow the web SG on the internal ALB SG (web does not go through the ALB)', () => {
      const [, alb] = onlyOne(resourcesOfType(template, 'AWS::ElasticLoadBalancingV2::LoadBalancer'));
      expect(alb.Properties.Scheme).toBe('internal');
      const albSg = alb.Properties.SecurityGroups[0]['Fn::GetAtt'][0];
      const webSg = serviceSecurityGroupId(ecsService(template, 'WebServiceFargateService')[1]);
      const webSource = JSON.stringify({ 'Fn::GetAtt': [webSg, 'GroupId'] });
      const inline = template.Resources[albSg].Properties.SecurityGroupIngress ?? [];
      const standalone = Object.values<any>(resourcesOfType(template, 'AWS::EC2::SecurityGroupIngress'))
        .map((r) => r.Properties)
        .filter((p) => JSON.stringify(p.GroupId) === JSON.stringify({ 'Fn::GetAtt': [albSg, 'GroupId'] }));
      const fromWeb = [...inline, ...standalone].filter((p) => JSON.stringify(p.SourceSecurityGroupId) === webSource);
      expect(fromWeb).toHaveLength(0);
    });
  }
});

// ---- namespace name ----

describe('namespace name', () => {
  test(
    'stays a valid DNS label of at most 63 chars for a 128-char stack name',
    () => {
      const longName = 'A' + 'b'.repeat(127);
      expect(longName).toHaveLength(128);
      const name = namespaceName(synth(longName));
      expect(name).toMatch(/\.internal$/);
      const label = labelOf(name);
      expect(label).toMatch(DNS_LABEL);
      expect(label.length).toBeLessThanOrEqual(63);
    },
    SYNTH_TIMEOUT,
  );

  test(
    'differs between stack names that differ only in case',
    () => {
      const upper = namespaceName(synth('MyStack'));
      const lower = namespaceName(synth('mystack'));
      for (const name of [upper, lower]) {
        expect(name).toMatch(/^[a-z0-9-]+\.internal$/);
        expect(labelOf(name).length).toBeLessThanOrEqual(63);
      }
      expect(upper).not.toBe(lower);
    },
    SYNTH_TIMEOUT,
  );
});

// ---- user-provided SERVER_CONSOLE_API_URL (additionalEnvironmentVariables) ----

describe('user-provided SERVER_CONSOLE_API_URL', () => {
  const USER_URL = 'http://custom.example.test:1';

  test(
    'a string value without targets is kept as the only value for web',
    () => {
      const main = webMainContainer(
        synth('TestStack', {
          additionalEnvironmentVariables: [{ key: 'SERVER_CONSOLE_API_URL', value: USER_URL }],
        }),
      );
      expect(namedEntries(main.Environment, 'SERVER_CONSOLE_API_URL')).toEqual([
        { Name: 'SERVER_CONSOLE_API_URL', Value: USER_URL },
      ]);
      expect(namedEntries(main.Secrets, 'SERVER_CONSOLE_API_URL')).toHaveLength(0);
    },
    SYNTH_TIMEOUT,
  );

  test(
    'an SSM parameter value goes only to Secrets, not to Environment',
    () => {
      const main = webMainContainer(
        synth('TestStack', {
          additionalEnvironmentVariables: [
            { key: 'SERVER_CONSOLE_API_URL', value: { parameterName: 'example-server-console-api-url' } },
          ],
        }),
      );
      expect(namedEntries(main.Secrets, 'SERVER_CONSOLE_API_URL')).toHaveLength(1);
      expect(namedEntries(main.Environment, 'SERVER_CONSOLE_API_URL')).toHaveLength(0);
    },
    SYNTH_TIMEOUT,
  );

  test(
    "a string value with targets: ['web'] is kept as the only value for web",
    () => {
      const main = webMainContainer(
        synth('TestStack', {
          additionalEnvironmentVariables: [{ key: 'SERVER_CONSOLE_API_URL', value: USER_URL, targets: ['web'] }],
        }),
      );
      expect(namedEntries(main.Environment, 'SERVER_CONSOLE_API_URL')).toEqual([
        { Name: 'SERVER_CONSOLE_API_URL', Value: USER_URL },
      ]);
      expect(namedEntries(main.Secrets, 'SERVER_CONSOLE_API_URL')).toHaveLength(0);
    },
    SYNTH_TIMEOUT,
  );

  test(
    "a value with targets: ['api'] only does not suppress the automatic value for web",
    () => {
      const template = synth('TestStack', {
        additionalEnvironmentVariables: [{ key: 'SERVER_CONSOLE_API_URL', value: USER_URL, targets: ['api'] }],
      });
      const main = webMainContainer(template);
      expect(namedEntries(main.Environment, 'SERVER_CONSOLE_API_URL')).toEqual([
        { Name: 'SERVER_CONSOLE_API_URL', Value: `http://api.${namespaceName(template)}:5001` },
      ]);
    },
    SYNTH_TIMEOUT,
  );
});
