# ADR-110: 公開コピーの掃除を Cron Trigger ではなく Durable Object のアラームで実行する

## Status

Accepted

## Date

2026-12-22

## Context

[ADR-108](108-sweep-unused-public-copies.md) は、掃除を Cron Trigger で毎日実行するとした。しかし、Cron を足した版から、CI の `deploy` が次のエラーで止まった。

> the existing Worker has dashboard-managed routes or visibility that Void cannot safely republish

自動デプロイのトークンはドメイン設定を書き直せないので、稼働中の版の設定を引き継いでいる（[ADR-062](062-early-access-and-deploy.md)）。Void 1.12.2 は、Cron・Queue・Workflow のどれかがあると引き継ぎを認めない（`@void/deploy-cloudflare` の `continuesOpaqueTriggerPreservation`）。そのため、Cron を1件足すだけで、以後の変更がすべて本番に届かなくなる。

## Decision

- `cms-web` に Cron Trigger を置かない。同じ理由で、Queue の受信と Workflow も置かない。
- 掃除は、書き込み調整役（Durable Object）のアラームで実行する。ADR-108 の「実行」のうち、起動の方法だけを置き換える。追跡、使用中の判定、消すまでの流れ、公開処理の保護、配信キャッシュの期限は変えない。
- 本番のデプロイを先に戻すため、Cron の削除とアラームの実装を分ける。掃除の本体（`runPublicCopySweep`）とそのテストは残す。
- 時刻は ADR-108 と同じ、毎日 19:00 UTC（日本時間 4:00）とする。
- アラームは、失敗すると最大6回の再試行で止まる（[公式ドキュメント](https://developers.cloudflare.com/durable-objects/api/alarms/)）。止まったままにしないため、次の2つを行う。
  - 掃除を始める前に翌日のアラームを入れる。掃除の失敗はログに出すだけで、その日は再試行しない。
  - Durable Object の起動時に、アラームがなければ入れる。入れられなくても、アップロードと公開は止めない。

## Alternatives Considered

- **Cron を残し、トークンにドメイン設定の権限を足す**：CI のトークンの権限が広がる。ドメインと Access の設定を CI から変えられるようにしない方針（ADR-062）に反する。
- **Cron だけを別の Worker に置く**：`cms-web` の Durable Object と GitHub の資格情報を別の Worker からも使えるようにする必要があり、デプロイの対象も増える。
- **GitHub Actions の定期実行から呼ぶ**：掃除を起動する HTTP の API と、その認証が新しく要る。

## Consequences

- Cron を外した版で CI の `deploy` が通り、止まっていた変更も本番に反映された（2026-12-22）。
- 最初のアラームは、デプロイの後で Durable Object が初めて使われたときに入る。画像の一覧を開く、アップロードする、画像のある記事を公開する、のどれかをするまで掃除は始まらない。
- 1日あたり、Durable Object の呼び出し1回と、アラームの設定1行の書き込みが増える。無料枠はどちらも1日10万である（[料金](https://developers.cloudflare.com/durable-objects/platform/pricing/)）。
- ローカルの workerd で、アラームからの削除、停止中に時刻を過ぎた後の実行、失敗後の再設定を確かめた（`apps/cms/tests/r2-write-coordinator.test.ts`）。本番での実行と CPU 時間は未確認。
