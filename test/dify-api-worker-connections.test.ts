import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { DifyOnAwsStack } from '../lib/dify-on-aws-stack';

// Each synth of DifyOnAwsStack takes several seconds.
const SYNTH_TIMEOUT = 300_000;

const synth = (): any => {
  const app = new cdk.App();
  const stack = new DifyOnAwsStack(app, 'TestStack', {
    env: { region: 'us-west-2', account: '123456789012' },
    crossRegionReferences: true,
    difySandboxImageTag: '0.2.4',
  });
  return Template.fromStack(stack).toJSON();
};

const KEY = 'SERVER_WORKER_CONNECTIONS';

describe('api gunicorn worker connections', () => {
  test(
    'the api Main container has SERVER_WORKER_CONNECTIONS=100',
    () => {
      const template = synth();
      // The api task definition is the only one that has both a Main and a Worker container.
      const apiTaskDefs = Object.values<any>(template.Resources).filter((r) => {
        const names = (r.Properties?.ContainerDefinitions ?? []).map((c: any) => c.Name);
        return r.Type === 'AWS::ECS::TaskDefinition' && names.includes('Main') && names.includes('Worker');
      });
      expect(apiTaskDefs).toHaveLength(1);
      const main = apiTaskDefs[0].Properties.ContainerDefinitions.find((c: any) => c.Name === 'Main');
      expect(main.Environment.filter((e: any) => e.Name === KEY)).toEqual([{ Name: KEY, Value: '100' }]);
    },
    SYNTH_TIMEOUT,
  );
});
