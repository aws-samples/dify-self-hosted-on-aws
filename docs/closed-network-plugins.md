# Install the Bedrock plugin in Dify behind an internal ALB

This guide covers Dify 1.18.0 with user access through an internal Application Load Balancer (ALB). If Dify can reach public PyPI, use option A. If it cannot, choose B or C based on where you want to maintain Python dependencies. Keep plugin signature verification enabled in all three cases.

| | A. Internal ALB with NAT | B. Bundle wheels in the image | C. Use an internal PyPI mirror |
|---|---|---|---|
| When to use it | Inbound access must be private, but outbound downloads are allowed | No internet egress and no mirror to operate | No internet egress from Dify; dependencies are managed independently of the image |
| Where the daemon gets dependencies | Public PyPI | Wheels in the plugin-daemon image deployed from Amazon ECR | A PyPI mirror reachable from the private network |
| When a plugin update requires a new wheel | Update the plugin in Dify if the download is allowed | Update the image first if the wheel is missing | Add the wheel to the mirror first if it is missing |

## A. Keep the ALB internal and download dependencies through NAT

1. In `bin/cdk.ts`, set `useCloudFront: false` and `internalAlb: true`. Restrict `allowedIPv4Cidrs` to the networks your users connect from. When CDK creates a new VPC, leave `vpcIsolated: true` unset. For an existing VPC, check that the private subnets hosting the tasks have internet access through NAT. **These settings are for planning a deployment, not for migrating a running isolated VPC by changing a flag.**
2. Follow the [deployment instructions](../README.md#deploy). The plugin daemon needs DNS resolution and HTTPS access to the PyPI index (`pypi.org`) and its file host (`files.pythonhosted.org`). If you also download the plugin itself from Dify Marketplace, allow access to the Marketplace.
3. From a client that can reach the internal ALB, open Dify and install the Bedrock plugin from the Marketplace or from its signed `.difypkg` file. The daemon downloads the dependencies. You do not need to rebuild the ECR image just because a dependency changes.

## B. Bundle dependencies in the image for a network without internet egress

**Distribute the plugin and its dependencies separately.** Before deployment, the operator prepares a plugin-daemon image containing the Python wheels. After deployment, the Dify administrator uploads only the original signed `.difypkg`. No PyPI mirror server is required.

The example uses Bedrock plugin `0.0.99`, plugin-daemon `0.6.10-local`, and CPython 3.12 on Linux x86_64. [This daemon version](https://github.com/langgenius/dify-plugin-daemon/blob/0.6.10/internal/core/local_runtime/environment_python.go) can use `PIP_MIRROR_URL` and the plugin's `requirements.txt` to install dependencies. Check compatibility before applying the example to another version, platform, or plugin.

### 1. Prepare the wheels on a machine with internet access

Follow the [closed-network deployment instructions](../README.md#deploying-to-a-closed-network-aka-閉域要件) for the internal ALB, isolated subnets, VPC endpoints, and ECR repository. If you use an existing VPC, provision the required endpoints. The sandbox's `python-requirements.txt`, which the closed-network instructions tell you to empty, is separate from the **Bedrock plugin's** `requirements.txt`. Leave the latter unchanged.

Set `customEcrRepositoryName`, **keep the standard daemon tag for now**, and run `npm ci` followed by `npx ts-node scripts/copy-to-ecr.ts`. This script copies the upstream images. It does not build the custom image described below.

On a Linux x86_64 build machine with CPython 3.12, place the signed `bedrock-0.0.99.difypkg` in an empty working directory. Use `unzip`, `pip`, and `uv` to download the wheels, verify their hashes, and test installation from the local index:

```bash
set -eu
unzip -p bedrock-0.0.99.difypkg requirements.txt > requirements.txt
unzip -p bedrock-0.0.99.difypkg uv.lock > uv.lock
python3.12 -m pip download --only-binary=:all: -r requirements.txt -d wheels
python3.12 - <<'PY'
import hashlib, re, shutil, tomllib
from pathlib import Path
from urllib.parse import quote

lock = tomllib.loads(Path('uv.lock').read_text())
expected = {w['hash'] for p in lock['package'] for w in p.get('wheels', [])}
root = Path('simple')
root.mkdir()  # Do not overwrite an existing index.
for wheel in sorted(Path('wheels').glob('*.whl')):
    digest = hashlib.sha256(wheel.read_bytes()).hexdigest()
    if 'sha256:' + digest not in expected:
        raise SystemExit(f'Hash not found in uv.lock: {wheel.name}')
    project = root / re.sub(r'[-_.]+', '-', wheel.name.split('-')[0]).lower()
    project.mkdir(exist_ok=True)
    shutil.copyfile(wheel, project / wheel.name)
    with (project / 'index.html').open('a') as page:
        page.write(f'<a href="{quote(wheel.name)}#sha256={digest}">{wheel.name}</a>\n')
(root / 'index.html').write_text(''.join(f'<a href="{p.name}/">{p.name}</a>\n' for p in sorted(root.iterdir()) if p.is_dir()))
PY
uv venv --python "$(command -v python3.12)" .check-venv
uv pip install --python .check-venv/bin/python --offline --no-cache --no-config \
  --only-binary :all: --index-url "file://$PWD/simple" -r requirements.txt
```

If the offline installation fails, stop before deploying. Check that the wheel set is complete, matches the lock file, and targets the correct OS, CPU architecture, and Python version.

### 2. Push the image to ECR under a new tag and deploy it to ECS

Create this Dockerfile in the working directory. For `BASE_IMAGE`, use the architecture-specific digest of the plugin-daemon image copied in step 1.

```dockerfile
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
COPY simple/ /opt/dify-pypi/simple/
ENV PIP_MIRROR_URL=file:///opt/dify-pypi/simple
```

Include only the Dockerfile and `simple/` in the build context. On a build machine authenticated to ECR, replace `REPO` and `BASE_DIGEST` with your own values:

```bash
set -eu
REPO='<account-id>.dkr.ecr.<region>.amazonaws.com/<customEcrRepositoryName>'
BASE_DIGEST='sha256:<digest-of-the-copied-linux-amd64-base-image>'
TAG='0.6.10-local-bedrock-0.0.99-r1'  # Choose an unused tag.
mkdir build-context
cp -R Dockerfile simple build-context/
docker build --platform linux/amd64 --network none --build-arg BASE_IMAGE="$REPO@$BASE_DIGEST" \
  -t "$REPO:dify-plugin-daemon_$TAG" build-context
docker push "$REPO:dify-plugin-daemon_$TAG"
```

In `bin/cdk.ts`, keep `customEcrRepositoryName` unchanged and set `difyPluginDaemonImageTag` to `0.6.10-local-bedrock-0.0.99-r1`. **Include `dify-plugin-daemon_` in the ECR tag, but omit it from the CDK property.** Follow the [deployment instructions](../README.md#deploy). If the initial deployment uses this image, you do not need a second deployment to install the plugin. For an existing environment, review the target and changes with `cdk diff` before deploying. Do not overwrite an existing shared ECR tag.

### 3. Install the signed plugin in Dify

From a client on the private network, upload the original `.difypkg` to Dify as a local file. Leave signature verification enabled. An accepted upload does not mean installation has finished: check that installation succeeds and that Bedrock appears in the installed plugin list. You do not need to copy wheels into a running container.

## C. Use an internal PyPI mirror

Bring the signed `.difypkg` into Dify and serve its Python dependencies from a PyPI mirror reachable from the private network. Add missing wheels to the mirror rather than rebuilding the plugin-daemon image. The operator is responsible for maintaining the mirror and updating its packages.

## Updating a plugin

- **Option A:** Update the plugin in Dify. If the daemon can download the required dependencies from the allowed hosts, no image update is needed.
- **Option B:** Check whether the new version's dependencies install offline from the existing index. If they do, update the plugin in Dify. If wheels are missing, add them to the index without removing wheels required by plugins already in use. Push the image under a new ECR tag, deploy that tag with CDK, and wait for ECS to finish replacing the tasks before updating the plugin.
- **Option C:** If the mirror already contains the wheels the new version needs, update the plugin in Dify. Otherwise, add the missing wheels to the mirror first. Adding dependencies to the mirror does not require an ECS redeployment.
