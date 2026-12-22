import { exec } from 'child_process';
import { promisify } from 'util';
import { props } from '../bin/cdk';
import { ImageToCopy, imagesToCopy } from './copy-to-ecr-images';

const execAsync = promisify(exec);

const repositoryName = props.customEcrRepositoryName;

interface AWSConfig {
  accountId: string;
  region: string;
}

async function getAWSConfig(): Promise<AWSConfig> {
  try {
    const { stdout: accountId } = await execAsync('aws sts get-caller-identity --query Account --output text');
    const region = props.awsRegion;

    return {
      accountId: accountId.trim(),
      region: region,
    };
  } catch (error) {
    throw new Error(`Failed to get AWS configuration: ${error}`);
  }
}

async function loginToECR(awsConfig: AWSConfig): Promise<void> {
  try {
    const { accountId, region } = awsConfig;
    const loginCommand = `aws ecr get-login-password --region ${region} | docker login --username AWS --password-stdin ${accountId}.dkr.ecr.${region}.amazonaws.com`;
    await execAsync(loginCommand);
    console.log('Successfully logged in to ECR');
  } catch (error) {
    throw new Error(`Failed to login to ECR: ${error}`);
  }
}

async function ensureECRRepository(repositoryName: string, awsConfig: AWSConfig): Promise<void> {
  try {
    await execAsync(
      `aws ecr describe-repositories --repository-names "${repositoryName}" --region ${awsConfig.region}`,
    );
    console.log(`ECR repository already exists: ${repositoryName}`);
  } catch (error) {
    await execAsync(`aws ecr create-repository --repository-name "${repositoryName}" --region ${awsConfig.region}`);
    console.log(`ECR repository created: ${repositoryName}`);
  }
}

async function processImage(image: ImageToCopy, repositoryName: string, awsConfig: AWSConfig): Promise<void> {
  try {
    const { accountId, region } = awsConfig;
    const ecrImageUri = `${accountId}.dkr.ecr.${region}.amazonaws.com/${repositoryName}:${image.tag}`;

    await execAsync(`docker buildx imagetools create --tag "${ecrImageUri}" "${image.source}"`);
    console.log(`Successfully processed image: ${image.source}`);
  } catch (error) {
    throw new Error(`Failed to process image ${image.source}: ${error}`);
  }
}

async function main(): Promise<void> {
  if (repositoryName == null) {
    console.log('Skipping image transfer process as custom repository is not specified');
    return;
  }

  console.log('Starting image transfer process');

  const awsConfig = await getAWSConfig();

  await loginToECR(awsConfig);
  await ensureECRRepository(repositoryName, awsConfig);

  for (const image of imagesToCopy(props)) {
    console.log(`Processing image: ${image.source}`);
    await processImage(image, repositoryName, awsConfig);
  }

  console.log('All images have been processed successfully!');
}

main();
