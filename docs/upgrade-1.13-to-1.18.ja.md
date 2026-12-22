# Dify 1.13 から 1.18 へのアップグレード

[English](upgrade-1.13-to-1.18.md)

このページでは、このプロジェクトでデプロイ済みの環境を Dify 1.13.x から Dify 1.18.0 に上げる手順と、AWS のリソースで何が変わるかを説明します。

## 変わること

- **web は VPC の中で api を呼びます。** Dify 1.15 から、web コンテナのサーバー側が API を呼ぶようになりました。web コンテナは、AWS Cloud Map のプライベート DNS 名（`api.<namespace>.internal`）で API に直接つなぎます。ECS クラスターには、Cloud Map の名前空間と API 用のサービスが追加されます。この呼び出しは VPC の中で完結するので、`allowedIPv4Cidrs` を変える必要はありません（web に `SERVER_CONSOLE_API_URL` を自分で設定している場合を除きます）。
- **内部 API と plugin daemon 用のシークレットを分けます。** AWS Secrets Manager にシークレットが 2 つ追加され、`INNER_API_KEY_FOR_PLUGIN`、`PLUGIN_DAEMON_KEY`、`DIFY_INNER_API_KEY`、`SERVER_KEY` に使われます。シークレットは自動で作られます。作業は要りません。インストール済みのプラグインの認証情報も、そのまま使えます。
- **API サーバーの設定。** api コンテナに `SERVER_WORKER_CONNECTIONS=100` を設定します（Dify の既定値は 10 で、web コンテナが API を直接呼ぶ構成では足りません）。また、api の ECS サービスは、新しいタスクのヘルスチェックの失敗に対応するまで 300 秒待ちます（`healthCheckGracePeriod`）。新しいタスクは、データベースのマイグレーションを含めて起動に 2 分ほどかかるためです。

Aurora のデータベース、Redis、S3 バケット、ALB、CloudFront は置き換えられません。

## アップグレードの前に

1. Aurora クラスターの手動スナップショットを取ります。Dify のデータベースのマイグレーションは元に戻せないので、1.13 に戻すにはこのスナップショットを使うしかありません。

   ```sh
   aws rds create-db-cluster-snapshot \
     --db-cluster-identifier <Aurora クラスターの識別子> \
     --db-cluster-snapshot-identifier dify-before-1-18
   ```

   スナップショットの状態が `available` になるまで待ちます。

2. アップグレード中は、ワークフローを実行しないでください。新しいスキーマが適用されたあとも、しばらくは古い api のタスクがリクエストを受けます。

3. `customEcrRepositoryName` を設定している場合は、次の手順で版を変えたあとに、`npx ts-node scripts/copy-to-ecr.ts` で新しいイメージをリポジトリに写します。

4. 以前の版のために、`additionalEnvironmentVariables` で web に `SERVER_CONSOLE_API_URL` を設定している場合は、それを外します。web コンテナが Cloud Map の URL を使うようにするためです。

## アップグレード

1. [`bin/cdk.ts`](../bin/cdk.ts) の版を変えます。

   ```ts
   difyImageTag: '1.18.0',
   difyPluginDaemonImageTag: '0.6.10-local',
   ```

2. `npx cdk diff` を実行し、変わるのが ECS のリソース、Cloud Map のリソース、新しいシークレット、IAM ポリシー、セキュリティグループのルールだけであることを確かめます。

3. `npx cdk deploy --all` を実行します。データベースのマイグレーションは、新しい api のタスクが起動するときに自動で実行されます（自分で実行したい場合は、README の [Upgrading Dify without automatic migration](../README.md#upgrading-dify-without-automatic-migration) を見てください）。

## アップグレード中とアップグレード後

- 最初の数分は、新しい api のタスクがマイグレーションで CPU を使い切ります。ALB が新しいタスクを少しのあいだ unhealthy と判定し、いくつかのリクエストが HTTP 502 で失敗することがあります。数分で落ち着きます。データは失われません。
- デプロイが終わったらサインインし、アプリ、ナレッジ、プラグインが一覧に出ることを確かめます。

## 1.13 に戻す

1.18 へのマイグレーションが済んだデータベースに、1.13 のイメージをデプロイしないでください。戻すときは、アップグレードの前に取ったスナップショットから復元します（[DB クラスターのスナップショットからの復元](https://docs.aws.amazon.com/ja_jp/AmazonRDS/latest/AuroraUserGuide/aurora-restore-snapshot.html)）。

## 任意: Dify Agent を有効にする

Dify 1.18 では Agent（agent_backend と local_sandbox）が追加されました。このプロジェクトは `AgentServices` コンストラクト（[`agent.ts`](../lib/constructs/dify-services/agent.ts)）を用意しています。既定では有効になっていません。

前提:

- VPC はこのスタックで作ったものであること。既存の VPC（`vpcId`）には対応していません。
- `customEcrRepositoryName` を設定し、`npx ts-node scripts/copy-to-ecr.ts` でイメージを写してあること。このスクリプトは、Agent のイメージ（`dify-agent-backend`、`dify-agent-local-sandbox`。`difyImageTag` が 1.18.0 以降のときだけ）と、閉域の構成で使う Squid のイメージも写します。

[`bin/cdk.ts`](../bin/cdk.ts) で、`DifyOnAwsStack` のあとにコンストラクトを追加します。

```ts
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import { Redis } from '../lib/constructs/redis';
import { ApiService } from '../lib/constructs/dify-services/api';
import { WebService } from '../lib/constructs/dify-services/web';
import { AgentServices } from '../lib/constructs/dify-services/agent';

const stack = new DifyOnAwsStack(app, 'DifyOnAwsStack', { /* ... */ });
new AgentServices(stack, 'Agent', {
  cluster: stack.node.findChild('Cluster') as ecs.Cluster,
  vpc: stack.node.findChild('Vpc') as ec2.Vpc,
  redis: stack.node.findChild('Redis') as Redis,
  storageBucket: stack.node.findChild('StorageBucket') as Bucket,
  api: stack.node.findChild('ApiService') as ApiService,
  web: stack.node.findChild('WebService') as WebService,
  imageTag: '1.18.0',
});
```

注意:

- local_sandbox のジョブが接続できるのは、Squid のフォワードプロキシ、VPC エンドポイント、EFS だけです。Squid は Dify 1.18.0 の設定ファイルをそのまま使います。スタックの合成時に、2 行の `dstdomain` だけを Cloud Map の名前に置き換えます（[`squid/UPSTREAM.md`](../lib/constructs/dify-services/squid/UPSTREAM.md) を見てください）。
- Community エディションでは、Agent のプレビュー（下書きの実行）は使えません。Agent を公開して、Service API から呼んでください。
