import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { DifyOnAwsStack } from '../lib/dify-on-aws-stack';

const SYNTH_TIMEOUT = 300_000;

const toArr = (v: any): any[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

describe('Bedrock short-term API keys', () => {
  let apiStatements: any[];
  let otherStatements: any[];

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new DifyOnAwsStack(app, 'TestStack', {
      env: { region: 'us-west-2', account: '123456789012' },
      crossRegionReferences: true,
      difySandboxImageTag: '0.2.4',
    });
    const template = Template.fromStack(stack).toJSON();
    const taskDefs = Object.entries<any>(template.Resources).filter(
      ([id, r]) => r.Type === 'AWS::ECS::TaskDefinition' && id.startsWith('ApiServiceTask'),
    );
    expect(taskDefs).toHaveLength(1);
    const roleId = taskDefs[0][1].Properties.TaskRoleArn['Fn::GetAtt'][0];
    const policies = Object.values<any>(template.Resources).filter((r) => r.Type === 'AWS::IAM::Policy');
    const isApi = (r: any) => toArr(r.Properties.Roles).some((x: any) => x.Ref === roleId);
    const statementsOf = (rs: any[]) => rs.flatMap((r) => toArr(r.Properties.PolicyDocument.Statement));
    apiStatements = statementsOf(policies.filter(isApi));
    otherStatements = statementsOf(policies.filter((r) => !isApi(r)));
  }, SYNTH_TIMEOUT);

  const withAction = (statements: any[], action: string) => statements.filter((s) => toArr(s.Action).includes(action));

  test.each([
    ['bedrock:CallWithBearerToken', 'bedrock:bearerTokenType'],
    ['bedrock-mantle:CallWithBearerToken', 'bedrock-mantle:bearerTokenType'],
  ])('the api task role allows %s only for short-term keys', (action, conditionKey) => {
    const found = withAction(apiStatements, action);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      Effect: 'Allow',
      Action: action,
      Resource: '*',
      Condition: { StringEquals: { [conditionKey]: 'SHORT_TERM' } },
    });
    expect(withAction(otherStatements, action)).toHaveLength(0);
  });

  test('the api task role allows bedrock-mantle:CreateInference', () => {
    const found = withAction(apiStatements, 'bedrock-mantle:CreateInference');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ Effect: 'Allow', Resource: '*' });
    expect(withAction(otherStatements, 'bedrock-mantle:CreateInference')).toHaveLength(0);
  });
});
