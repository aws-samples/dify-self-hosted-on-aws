// The squid of AgentServices runs the upstream image ubuntu/squid (pinned by digest) with the three upstream
// Dify 1.18.0 files of docker/ssrf_proxy/ given as environment variables. Only the two dstdomain lines of
// squid-agent.conf.template are replaced at synth.
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { IVpc } from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import { DifyOnAwsStack, DifyOnAwsStackProps } from '../lib/dify-on-aws-stack';
import { Redis } from '../lib/constructs/redis';
import { ApiService } from '../lib/constructs/dify-services/api';
import { WebService } from '../lib/constructs/dify-services/web';
import { AgentServices, SQUID_DIGEST, SQUID_ECR_TAG } from '../lib/constructs/dify-services/agent';

const SYNTH_TIMEOUT = 300_000;
const REGION = 'us-west-2';
const ACCOUNT = '123456789012';
const CUSTOM_REPOSITORY = 'dify-images';
const ECR_IMAGE_PREFIX = `${ACCOUNT}.dkr.ecr.${REGION}.` + '${AWS::URLSuffix}' + `/${CUSTOM_REPOSITORY}:`;

// upstream: langgenius/dify, tag 1.18.0, commit 50abea97062110044f15d0e03ccecadd9ccc87ca, docker/ssrf_proxy/
const COPY_DIR = path.join(__dirname, '../lib/constructs/dify-services/squid');
type Copy = { file: string; env: string; containerPath: string; sha256: string };
const COPIES: Copy[] = [
  {
    file: 'squid-agent.conf.template',
    env: 'SQUID_AGENT_CONF_TEMPLATE',
    containerPath: '/etc/squid/squid.conf.template',
    sha256: '20fc899c266ca45cad640df868328c37bf0b5b42a71ab58fb70b9d401194a674',
  },
  {
    file: 'squid-common.conf.template',
    env: 'SQUID_COMMON_CONF_TEMPLATE',
    containerPath: '/etc/squid/dify_common.conf.template',
    sha256: '3f933b4058ea9ea23d3022dfaa97784d5f7b7f9681326cb94ce685bcec6c6e0c',
  },
  {
    file: 'docker-agent-entrypoint.sh',
    env: 'SQUID_AGENT_ENTRYPOINT',
    containerPath: '/docker-entrypoint.sh',
    sha256: 'feec4d09043e222d758c558856adbac89621a3216be4f96b58383b9f9dd88b56',
  },
];
const AGENT_COPY = COPIES[0];
const AGENT_LINE = 'acl dst_agent_backend dstdomain agent_backend';
const API_LINE = 'acl dst_dify_api dstdomain api';
// the lines of the upstream agent config that must stay as they are
const KEPT_LINES = [
  'include /etc/squid/dify_common.conf',
  'acl path_files urlpath_regex -i ^/files/',
  'acl path_agent_stub urlpath_regex -i ^/agent-stub/',
  'http_access allow dst_agent_backend path_agent_stub',
  'http_access allow dst_dify_api path_files',
  'include /etc/squid/dify_allow_private.conf',
  'http_access deny to_private_networks',
  'http_access allow all',
];

const SQUID_DOCKER_HUB_IMAGE = `ubuntu/squid@${SQUID_DIGEST}`;

const CLOSED_PROPS: Partial<DifyOnAwsStackProps> = { vpcIsolated: true, useCloudFront: false, internalAlb: true };

// the real readFileSync, taken before any spy
const realReadFileSync = fs.readFileSync;
const readCopy = (c: Copy): string => realReadFileSync(path.join(COPY_DIR, c.file), 'utf8') as string;
const sorted = (xs: string[]): string[] => [...xs].sort();

// ---- building the stack ----

const newDifyStack = (app: cdk.App, extra: Partial<DifyOnAwsStackProps> = {}): DifyOnAwsStack =>
  new DifyOnAwsStack(app, 'TestStack', {
    env: { region: REGION, account: ACCOUNT },
    crossRegionReferences: true,
    difySandboxImageTag: '0.2.4',
    customEcrRepositoryName: CUSTOM_REPOSITORY,
    ...extra,
  });

const newAgent = (stack: cdk.Stack): AgentServices =>
  new AgentServices(stack, 'Agent', {
    cluster: stack.node.findChild('Cluster') as ecs.Cluster,
    vpc: stack.node.findChild('Vpc') as IVpc,
    redis: stack.node.findChild('Redis') as Redis,
    storageBucket: stack.node.findChild('StorageBucket') as Bucket,
    api: stack.node.findChild('ApiService') as ApiService,
    web: stack.node.findChild('WebService') as WebService,
    imageTag: '1.18.0',
  });

const synth = (extra: Partial<DifyOnAwsStackProps> = {}): any => {
  const stack = newDifyStack(new cdk.App(), extra);
  newAgent(stack);
  return Template.fromStack(stack).toJSON();
};

// ---- template helpers ----

const canon = (v: any): string => {
  if (typeof v === 'string') return v;
  if (v != null && typeof v === 'object') {
    if (typeof v.Ref === 'string') return '${' + v.Ref + '}';
    if ('Fn::Join' in v) {
      const [sep, parts] = v['Fn::Join'];
      return parts.map(canon).join(sep);
    }
  }
  return JSON.stringify(v);
};

const namespaceOf = (t: any): string => {
  const nss = Object.values<any>(t.Resources).filter((r) => r.Type === 'AWS::ServiceDiscovery::PrivateDnsNamespace');
  expect(nss).toHaveLength(1);
  return nss[0].Properties.Name;
};

const squidContainerOf = (t: any): any => {
  const sd = Object.entries<any>(t.Resources).filter(
    ([, r]) => r.Type === 'AWS::ServiceDiscovery::Service' && r.Properties.Name === 'squid',
  );
  expect(sd).toHaveLength(1);
  const services = Object.values<any>(t.Resources).filter(
    (r) =>
      r.Type === 'AWS::ECS::Service' &&
      (r.Properties.ServiceRegistries ?? []).some((x: any) => x.RegistryArn?.['Fn::GetAtt']?.[0] === sd[0][0]),
  );
  expect(services).toHaveLength(1);
  const td = t.Resources[services[0].Properties.TaskDefinition.Ref];
  expect(td.Properties.ContainerDefinitions).toHaveLength(1);
  return td.Properties.ContainerDefinitions[0];
};

const envOf = (c: any, name: string): any => {
  const e = (c.Environment ?? []).filter((x: any) => x.Name === name);
  expect(e).toHaveLength(1);
  return e[0].Value;
};

/**
 * Spies fs.readFileSync. For the three copies, `edit` gets the real text and returns the text to give
 * (undefined: the real file). Every other path goes to the real readFileSync.
 */
const spyCopies = (edit: (c: Copy, text: string) => string | undefined) =>
  jest.spyOn(fs, 'readFileSync').mockImplementation(((p: any, options?: any) => {
    const copy = COPIES.find((c) => path.basename(String(p)) === c.file);
    const edited = copy ? edit(copy, realReadFileSync(p, 'utf8') as string) : undefined;
    if (edited === undefined) return (realReadFileSync as any)(p, options);
    const encoding = typeof options === 'string' ? options : options?.encoding;
    return encoding ? edited : Buffer.from(edited, 'utf8');
  }) as any);

const readCopiesOf = (spy: jest.SpyInstance): string[] =>
  spy.mock.calls.map(([p]) => path.basename(String(p))).filter((f) => COPIES.some((c) => c.file === f));

// ---- the copies ----

describe('the copies are the upstream 1.18.0 files byte for byte', () => {
  test.each<Copy>(COPIES)('$file has the sha256 of upstream 1.18.0', (c) => {
    expect(
      createHash('sha256')
        .update(realReadFileSync(path.join(COPY_DIR, c.file)))
        .digest('hex'),
    ).toBe(c.sha256);
  });
});

// ---- the squid container ----

describe('the squid container (not closed)', () => {
  let squidC: any;
  let ns: string;

  beforeAll(() => {
    const t = synth();
    squidC = squidContainerOf(t);
    ns = namespaceOf(t);
  }, SYNTH_TIMEOUT);

  test('Environment is exactly HTTP_PORT, COREDUMP_DIR and the three copies, as plain strings (no Fn::Sub)', () => {
    expect(sorted((squidC.Environment ?? []).map((e: any) => e.Name))).toEqual(
      sorted(['HTTP_PORT', 'COREDUMP_DIR', ...COPIES.map((c) => c.env)]),
    );
    expect(envOf(squidC, 'HTTP_PORT')).toBe('3128');
    expect(envOf(squidC, 'COREDUMP_DIR')).toBe('/var/spool/squid');
    for (const c of COPIES) expect(typeof envOf(squidC, c.env)).toBe('string');
    // ${HTTP_PORT} is expanded by the upstream entrypoint, not by CDK or ECS
    expect(envOf(squidC, AGENT_COPY.env)).toContain('http_port ${HTTP_PORT}');
  });

  test('the common config and the entrypoint are the copies unchanged', () => {
    for (const c of COPIES.slice(1)) expect(envOf(squidC, c.env)).toBe(readCopy(c));
  });

  test('the agent config differs from the copy only in the two dstdomain lines, which name the Cloud Map hosts', () => {
    const upstream = readCopy(AGENT_COPY).split('\n');
    const conf: string = envOf(squidC, AGENT_COPY.env);
    const actual = conf.split('\n');
    expect(actual).toHaveLength(upstream.length);
    const diffs = upstream.map((u, i) => [u, actual[i]]).filter(([u, a]) => u !== a);
    expect(diffs).toEqual([
      [AGENT_LINE, `acl dst_agent_backend dstdomain agent-backend.${ns}`],
      [API_LINE, `acl dst_dify_api dstdomain api.${ns}`],
    ]);
    expect(conf).not.toMatch(/dstdomain\s+agent_backend[ \t]*$/m);
    expect(conf).not.toMatch(/dstdomain\s+api[ \t]*$/m);
    for (const line of KEPT_LINES) expect(actual).toContain(line);
  });

  test('EntryPoint is sh -c: set -eu, no sed, printf %s of the three variables to the upstream paths, chmod +x, then /docker-entrypoint.sh', () => {
    expect(squidC.EntryPoint).toHaveLength(3);
    expect(squidC.EntryPoint.slice(0, 2)).toEqual(['sh', '-c']);
    const script: string = squidC.EntryPoint[2];
    expect(script).not.toMatch(/\bsed\b/);
    const lines = script
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '');
    expect(lines[0]).toBe('set -eu');
    for (const c of COPIES) expect(lines).toContain(`printf '%s' "$${c.env}" > ${c.containerPath}`);
    expect(lines).toContain('chmod +x /docker-entrypoint.sh');
    expect(lines[lines.length - 1]).toMatch(/^(exec )?\/docker-entrypoint\.sh$/);
  });

  test('(not closed) the squid image is ubuntu/squid pinned by digest on Docker Hub (not langgenius/, not ECR, not an asset)', () => {
    expect(squidC.Image).toBe(SQUID_DOCKER_HUB_IMAGE);
    expect(JSON.stringify(squidC.Image)).not.toContain('langgenius/');
    expect(JSON.stringify(squidC.Image)).not.toContain('container-assets');
    expect(JSON.stringify(squidC.Image)).not.toContain('.dkr.ecr.');
  });
});

describe('the squid image in the closed VPC', () => {
  test(
    '(closed) the squid image is the dify-images ECR repository with the tag ubuntu-squid_6a097f68bae7, not Docker Hub',
    () => {
      const squidC = squidContainerOf(synth(CLOSED_PROPS));
      expect(canon(squidC.Image)).toBe(ECR_IMAGE_PREFIX + SQUID_ECR_TAG);
      expect(JSON.stringify(squidC.Image)).not.toContain('ubuntu/squid');
    },
    SYNTH_TIMEOUT,
  );
});

// ---- the dstdomain lines ----

describe('the synth fails unless each dstdomain line is found exactly once', () => {
  afterEach(() => jest.restoreAllMocks());

  const removeLine = (line: string) => (text: string) =>
    text
      .split('\n')
      .filter((l) => l !== line)
      .join('\n');
  const doubleLine = (line: string) => (text: string) =>
    text
      .split('\n')
      .flatMap((l) => (l === line ? [l, l] : [l]))
      .join('\n');

  const cases: [string, (text: string) => string, RegExp][] = [
    [
      '(a) the agent_backend line removed',
      removeLine(AGENT_LINE),
      /expected exactly 1 line matching "dstdomain agent_backend".*found 0/,
    ],
    [
      '(b) the agent_backend line doubled',
      doubleLine(AGENT_LINE),
      /expected exactly 1 line matching "dstdomain agent_backend".*found 2/,
    ],
    ['(c) the api line removed', removeLine(API_LINE), /expected exactly 1 line matching "dstdomain api".*found 0/],
    ['(d) the api line doubled', doubleLine(API_LINE), /expected exactly 1 line matching "dstdomain api".*found 2/],
  ];

  test.each(cases)(
    '%s: AgentServices throws the Squid ACL error',
    (_name, edit, message) => {
      const stack = newDifyStack(new cdk.App());
      const spy = spyCopies((c, text) => (c === AGENT_COPY ? edit(text) : undefined));
      expect(() => newAgent(stack)).toThrow(message);
      expect(readCopiesOf(spy)).toContain(AGENT_COPY.file);
    },
    SYNTH_TIMEOUT,
  );

  test(
    '(control) the same steps without an edit do not throw and read the agent copy',
    () => {
      const stack = newDifyStack(new cdk.App());
      const spy = spyCopies(() => undefined);
      expect(() => newAgent(stack)).not.toThrow();
      expect(readCopiesOf(spy)).toContain(AGENT_COPY.file);
    },
    SYNTH_TIMEOUT,
  );
});
