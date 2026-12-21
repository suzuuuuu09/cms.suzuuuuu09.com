# ADR-110: 公開コピーの掃除を Cron Trigger ではなく Durable Object のアラームで実行する

## Status

Accepted（Cron Trigger は外した。アラームは未実装で、それまで掃除は動かない）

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
- アラームは失敗が続くと再試行が止まる。止まったままにしない方法は、アラームの実装時に決めてこの ADR に書き足す。

## Alternatives Considered

- **Cron を残し、トークンにドメイン設定の権限を足す**：CI のトークンの権限が広がる。ドメインと Access の設定を CI から変えられるようにしない方針（ADR-062）に反する。
- **Cron だけを別の Worker に置く**：`cms-web` の Durable Object と GitHub の資格情報を別の Worker からも使えるようにする必要があり、デプロイの対象も増える。
- **GitHub Actions の定期実行から呼ぶ**：掃除を起動する HTTP の API と、その認証が新しく要る。

## Consequences

- 自動デプロイで変更を本番に届けられるようになる見込みである。CI の `deploy` が通ることは、マージ後に確かめる。
- アラームを実装するまで、使われなくなった公開コピーは自動では消えない。追跡と公開処理の保護は動くので、その間のコピーも、実装後に掃除の対象になる。
- その間に急いで取り下げるときは、手動で消す（[デプロイ手順](../deployment.md#使われなくなった公開コピーの掃除)）。
