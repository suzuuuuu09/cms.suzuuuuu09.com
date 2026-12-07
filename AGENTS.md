# 開発・ドキュメントルール

- `docs/requirements.md` を要件の参照元、`docs/decisions/README.md` の現行ADRを設計判断の参照元とする。未決定事項を確定済みとして実装しない。
- 作業の開始時に [#24](https://github.com/suzuuuuu09/cms.suzuuuuu09.com/issues/24)（ロードマップ）で次の作業を確認し、完了したらチェックを更新する。詳しい内容と完了条件は `docs/implementation-plan.md` を正とする。
- 既存ポートフォリオとコンテンツのコードを確認してから、互換性に関わる判断を行う。既存記事・アセット・公開URLを無断で移行しない。
- 意味のある設計変更にはADRを追加する。既存ADRを削除せず、置き換える場合は新ADRへの参照を残す。Supersededの内容を現行仕様として使用しない。
- 機能・API・仕様の変更と関連ドキュメント、テストを同じ変更で更新する。実行コマンドは実在するものだけ記載する。
- コードの説明は処理内容の言い換えではなく、理由・制約を中心にする。
- Markdownの未知の記法やFrontmatterの未知の項目を勝手に削除しない。
- 非公開記事、資格情報、デプロイフックURL、トークンを公開リポジトリ・ログ・配布パッケージへ含めない。
- 外部依存や実行環境の仕様は公式資料・実コードで確認する。未検証事項と実装済み事項を区別する。
- JavaScript/TypeScriptの依存管理にはpnpmを使用する。
- CMSの追加固定費0円を維持する。新規依存や外部サービスの無料利用条件・ライセンス・無料枠を確認し、有料プランへの移行や従量課金が新たに発生し得る機能の導入は利用者の事前承認を得る。既存サービスの使用量との合算を考慮する。

ドキュメント方針の参照：[documentation-and-adrs](https://github.com/addyosmani/agent-skills/blob/main/skills/documentation-and-adrs/SKILL.md)。
