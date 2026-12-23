import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { DifyOnAwsStack } from '../lib/dify-on-aws-stack';

const SYNTH_TIMEOUT = 300_000;

const env = (container: any, name: string) =>
  (container.Environment ?? []).filter((e: any) => e.Name === name).map((e: any) => e.Value);
const secretNames = (container: any) => (container.Secrets ?? []).map((s: any) => s.Name).sort();

describe('api Celery containers', () => {
  let containers: any[];

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new DifyOnAwsStack(app, 'TestStack', {
      env: { region: 'us-west-2', account: '123456789012' },
      crossRegionReferences: true,
      difySandboxImageTag: '0.2.4',
      additionalEnvironmentVariables: [{ key: 'BEAT_ONLY', value: 'x', targets: ['worker_beat'] }],
    });
    const template = Template.fromStack(stack).toJSON();
    const apiTaskDefs = Object.values<any>(template.Resources).filter((r) => {
      const names = (r.Properties?.ContainerDefinitions ?? []).map((c: any) => c.Name);
      return r.Type === 'AWS::ECS::TaskDefinition' && names.includes('Main') && names.includes('Worker');
    });
    expect(apiTaskDefs).toHaveLength(1);
    containers = apiTaskDefs[0].Properties.ContainerDefinitions;
  }, SYNTH_TIMEOUT);

  const byName = (name: string) => containers.find((c) => c.Name === name);

  test('the Worker container runs four Celery workers', () => {
    expect(env(byName('Worker'), 'CELERY_WORKER_AMOUNT')).toEqual(['4']);
  });

  test('a WorkerBeat container runs Celery beat with the Worker image and the broker', () => {
    const beat = byName('WorkerBeat');
    expect(beat).toBeDefined();
    expect(env(beat, 'MODE')).toEqual(['beat']);
    expect(env(beat, 'MIGRATION_ENABLED')).toEqual([]);
    expect(beat.Image).toEqual(byName('Worker').Image);
    expect(secretNames(beat)).toEqual(
      ['CELERY_BROKER_URL', 'DB_HOST', 'DB_PASSWORD', 'DB_PORT', 'DB_USERNAME', 'REDIS_PASSWORD', 'SECRET_KEY'].sort(),
    );
  });

  test('additional environment variables can target only the WorkerBeat container', () => {
    expect(env(byName('WorkerBeat'), 'BEAT_ONLY')).toEqual(['x']);
    expect(env(byName('Worker'), 'BEAT_ONLY')).toEqual([]);
  });
});
