import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { DifyOnAwsStack } from '../lib/dify-on-aws-stack';

// Each synth of DifyOnAwsStack takes several seconds.
const SYNTH_TIMEOUT = 300_000;

describe('ECS health check grace period', () => {
  // The api task runs DB migrations on start (about 2 min at 100% CPU), longer than
  // the ALB unhealthy window (20 s x 6). Give the api service 300 s of grace.
  test(
    'the api ECS service has HealthCheckGracePeriodSeconds 300',
    () => {
      const app = new cdk.App();
      const stack = new DifyOnAwsStack(app, 'TestStack', {
        env: { region: 'us-west-2', account: '123456789012' },
        crossRegionReferences: true,
        difySandboxImageTag: '0.2.4',
      });
      const template = Template.fromStack(stack).toJSON();
      const apis = Object.entries<any>(template.Resources).filter(
        ([id, r]) => r.Type === 'AWS::ECS::Service' && id.startsWith('ApiServiceFargateService'),
      );
      expect(apis).toHaveLength(1);
      expect(apis[0][1].Properties.HealthCheckGracePeriodSeconds).toBe(300);
    },
    SYNTH_TIMEOUT,
  );
});
