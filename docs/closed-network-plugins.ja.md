# 内部 ALB の Dify で Bedrock プラグインを使う

Dify 1.18.0 で利用者からの接続を内部 ALB に限定し、Bedrock プラグインを導入する手順です。Dify から公開 PyPI に接続できる場合は A、接続できない場合は依存の配布先に応じて B または C を選びます。いずれもプラグイン署名検証は有効のままです。

| | A. 内部 ALB ＋ NAT | B. インターネット出口なし ＋ wheel 同梱 | C. PyPI のミラーサーバーを用意する |
|---|---|---|---|
| 向いている要件 | 入口は社内だけ。依存のダウンロードは許可できる | 外に出さず、ミラーも運用しない | 外に出さず、依存をイメージと別に管理する |
| 依存の取得先 | 公開 PyPI | ECR で配備したイメージ内の wheel | 閉域から到達できる社内の PyPI ミラー |
| プラグイン更新時 | 必要な依存を取得できれば Dify 側の操作だけ | wheel が不足する場合はイメージ更新が先 | wheel が不足する場合はミラーへの追加が先 |

## A. 内部 ALB のまま、NAT 経由で依存を取得する

1. `bin/cdk.ts` で `useCloudFront: false`、`internalAlb: true` を指定し、`allowedIPv4Cidrs` を利用者が接続するネットワークに限定します。CDK で新規 VPC を作る場合は `vpcIsolated: true` を指定しません。既存 VPC なら、タスク用のプライベートサブネットから NAT 経由でインターネットに出られることを確認します。**すでに稼働中の閉域 VPC のフラグを切り替える移行手順ではありません。**
2. [通常のデプロイ手順](../README.md#deploy)に従います。plugin-daemon から PyPI の索引と配布先（`pypi.org`、`files.pythonhosted.org`）への名前解決・HTTPS 接続が必要です。Marketplace からプラグイン本体も取得する場合は、その接続も許可します。
3. 内部 ALB に到達できる端末から Dify に入り、Bedrock プラグインを Marketplace または署名済み `.difypkg` からインストールします。依存は plugin-daemon が取得します。依存の更新のためだけに ECR イメージを作り直す必要はありません。

## B. インターネット出口を作らず、依存をイメージに同梱する

**プラグイン本体と依存は別々に配ります。** 配備担当者がデプロイ前に用意するのは Python パッケージ（wheel）を含む plugin-daemon イメージです。デプロイ後、Dify 管理者が渡すのは元の署名済み `.difypkg` だけです。PyPI ミラーサーバーは使いません。

以下は Bedrock `0.0.99`、plugin-daemon `0.6.10-local`、Linux x86_64・CPython 3.12 の例です。[この版の daemon](https://github.com/langgenius/dify-plugin-daemon/blob/0.6.10/internal/core/local_runtime/environment_python.go) は `PIP_MIRROR_URL` とプラグイン内の `requirements.txt` を使って依存をインストールできます。別の版・プラットフォーム・プラグインでは、同じ方法が使えるかを個別に確認してください。

### 1. インターネットに接続できる環境で資材を準備する

[既存の閉域デプロイ手順](../README.md#deploying-to-a-closed-network-aka-閉域要件)に従い、内部 ALB、閉域サブネット、VPC エンドポイント、ECR を用意します。既存 VPC なら必要なエンドポイントは配備担当者が用意します。sandbox 用の `python-requirements.txt` を空にする手順と、ここで扱う **Bedrock プラグイン内**の `requirements.txt` は別物です。後者は書き換えません。

`customEcrRepositoryName` を設定し、**まだ標準の daemon タグのまま** `npm ci` と `npx ts-node scripts/copy-to-ecr.ts` を実行します。このスクリプトは上流のイメージを複製するもので、次に作る独自イメージは生成しません。

Linux x86_64・CPython 3.12 のビルド環境で、空の作業ディレクトリに署名済み `bedrock-0.0.99.difypkg` を置きます。次は wheel とローカル索引を用意する例です（`unzip`、`pip`、`uv` が必要）。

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
root.mkdir()  # 既存の索引には上書きしない
for wheel in sorted(Path('wheels').glob('*.whl')):
    digest = hashlib.sha256(wheel.read_bytes()).hexdigest()
    if 'sha256:' + digest not in expected:
        raise SystemExit(f'uv.lock と一致しません: {wheel.name}')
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

オフラインでの導入に失敗した場合は配備を止め、対象 OS・CPU・Python の組み合わせ、wheel の不足、ロックファイルとの一致を確認します。

### 2. ECR に新しいタグで登録し、閉域の ECS に配備する

作業ディレクトリに次の Dockerfile を作ります。`BASE_IMAGE` には手順 1 で複製した plugin-daemon の対象アーキテクチャの digest を指定します。

```dockerfile
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
COPY simple/ /opt/dify-pypi/simple/
ENV PIP_MIRROR_URL=file:///opt/dify-pypi/simple
```

Docker のビルドコンテキストには Dockerfile と `simple/` だけを含めます。以下は ECR にログイン済みのビルド端末での例です。`REPO` と `BASE_DIGEST` を自分の環境の値に置き換えてください。

```bash
set -eu
REPO='<アカウントID>.dkr.ecr.<リージョン>.amazonaws.com/<customEcrRepositoryName>'
BASE_DIGEST='sha256:<複製した linux/amd64 ベースイメージの digest>'
TAG='0.6.10-local-bedrock-0.0.99-r1'  # 未使用のタグにする
mkdir build-context
cp -R Dockerfile simple build-context/
docker build --platform linux/amd64 --network none --build-arg BASE_IMAGE="$REPO@$BASE_DIGEST" \
  -t "$REPO:dify-plugin-daemon_$TAG" build-context
docker push "$REPO:dify-plugin-daemon_$TAG"
```

`bin/cdk.ts` で `customEcrRepositoryName` はそのまま、`difyPluginDaemonImageTag` に `0.6.10-local-bedrock-0.0.99-r1` を指定します。**ECR のタグには `dify-plugin-daemon_` を付け、CDK の設定値には付けません。** この状態で [Deploy](../README.md#deploy) の手順を実行します。初回からこのイメージを指定すれば、プラグイン導入のための二度目のデプロイは不要です。既存環境なら `cdk diff` で対象と差分を確認してから更新します。共有している従来の ECR タグは上書きしません。

### 3. Dify に署名済みプラグインを導入する

閉域にアクセスできる端末から元の `.difypkg` をローカルファイルとして Dify に渡します。署名検証は有効のままにします。アップロードの受付だけでなく、インストールが成功し、Bedrock がインストール済み一覧に出るまで確認してください。稼働中のコンテナへの wheel の手動コピーは不要です。

## C. PyPI のミラーサーバーを用意する

署名済みの `.difypkg` は Dify に持ち込み、Python の依存パッケージは閉域から到達できる PyPI ミラーで配ります。不足する wheel はミラーに追加するため、そのたびに plugin-daemon のイメージを作り直す必要はありません。代わりに、ミラーの維持とパッケージの更新を運用側が担います。

## 更新するとき

- **方式 A：** Dify でプラグインを更新します。依存が変わった場合も、許可した配布先から取得できればイメージの更新は不要です。
- **方式 B：** 新しいプラグインの依存を、既存の索引だけでオフライン導入できるか確認します。すべてそろっていれば Dify 側の更新だけです。不足する場合は、利用中のプラグインが必要とする wheel も残して索引を作り、新しいタグで ECR に登録します。CDK で新タグを指定し、ECS タスクの切り替えが完了してからプラグインを更新します。
- **方式 C：** 新版に必要な wheel がミラーにそろっていれば、Dify でプラグインを更新するだけです。不足していれば、先にミラーに追加します。依存の追加に伴う ECS の再デプロイは不要です。
