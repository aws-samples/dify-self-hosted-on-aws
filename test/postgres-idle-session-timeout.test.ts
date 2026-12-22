import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Template } from 'aws-cdk-lib/assertions';
import { Postgres } from '../lib/constructs/postgres';

const synth = (scalesToZero: boolean) => {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'TestStack', { env: { region: 'us-west-2', account: '123456789012' } });
  const vpc = new ec2.Vpc(stack, 'Vpc');
  new Postgres(stack, 'Postgres', { vpc, scalesToZero });
  return Template.fromStack(stack);
};

describe('Aurora idle_session_timeout', () => {
  test('idle sessions are terminated when the cluster scales to zero', () => {
    synth(true).hasResourceProperties('AWS::RDS::DBClusterParameterGroup', {
      Parameters: { idle_session_timeout: '60000' },
    });
  });

  test('idle sessions are kept when the cluster does not scale to zero', () => {
    synth(false).hasResourceProperties('AWS::RDS::DBClusterParameterGroup', {
      Parameters: { idle_session_timeout: '0' },
    });
  });
});
