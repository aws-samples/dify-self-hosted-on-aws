import { SQUID_DIGEST, SQUID_ECR_TAG } from '../lib/constructs/dify-services/agent';

export interface ImageToCopy {
  source: string;
  tag: string;
}

const dockerHubImage = (name: string, tag: string): ImageToCopy => ({
  source: `langgenius/${name}:${tag}`,
  tag: `${name}_${tag}`,
});

// The agent images exist from Dify 1.18.0. A tag that is not three numbers (latest, main) is assumed to be new.
const hasAgentImages = (tag: string): boolean => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  if (m === null) return true;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > 1 || (major === 1 && minor >= 18);
};

export function imagesToCopy(props: {
  difyImageTag?: string;
  difySandboxImageTag?: string;
  difyPluginDaemonImageTag?: string;
}): ImageToCopy[] {
  const difyImageTag = props.difyImageTag ?? 'latest';
  const difySandboxImageTag = props.difySandboxImageTag ?? 'latest';
  const difyPluginDaemonImageTag = props.difyPluginDaemonImageTag ?? 'main-local';

  return [
    dockerHubImage('dify-web', difyImageTag),
    dockerHubImage('dify-api', difyImageTag),
    dockerHubImage('dify-sandbox', difySandboxImageTag),
    dockerHubImage('dify-plugin-daemon', difyPluginDaemonImageTag),
    ...(hasAgentImages(difyImageTag)
      ? [dockerHubImage('dify-agent-backend', difyImageTag), dockerHubImage('dify-agent-local-sandbox', difyImageTag)]
      : []),
    { source: `ubuntu/squid@${SQUID_DIGEST}`, tag: SQUID_ECR_TAG },
  ];
}
