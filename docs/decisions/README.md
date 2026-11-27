# Architecture Decision Records

重要な設計判断を、理由・比較した代替案・影響とともに記録する。番号は3桁の連番とし、採用した判断にはAcceptedを付ける。

| ADR | 内容 | 状態 |
| --- | --- | --- |
| [001](001-personal-web-cms.md) | 自分専用Web CMSへの移行 | Accepted |
| [002](002-git-content-workflow.md) | GitHubを正本にする記事単位の編集・公開 | Accepted |
| [003](003-markdown-editing-preview.md) | Markdownライブプレビューと公開前プレビューの分離 | Accepted |
| [004](004-r2-media.md) | 新規メディアのR2単独保存とブラウザ動画変換 | Accepted |
| [005](005-shared-package.md) | 独立CMSとポートフォリオ側共通パッケージ | Accepted |
| [006](006-access-authentication.md) | Cloudflare Accessによる認証 | Accepted |
| [007](007-private-repository.md) | CMSの独立Privateリポジトリ | Accepted |
| [008](008-cloudflare-workers.md) | Cloudflare WorkersによるCMSのホスティング | Accepted |
| [009](009-void-react-vite-plus.md) | Void・React・Vite+の採用 | Accepted |
| [010](010-zero-additional-cost.md) | 追加固定費0円と課金の事前承認 | Accepted |
| [011](011-codemirror.md) | CodeMirror 6をMarkdown編集の基盤に採用 | Accepted |
| [012](012-atomic-editor.md) | Atomic Editorをライブプレビュー拡張の第一候補に採用 | Accepted |
| [013](013-shadcn-tailwind.md) | shadcn/ui + Tailwind CSSの採用 | Accepted |
| [014](014-browser-preview.md) | ブラウザでの公開前プレビュー | Accepted |
| [015](015-asset-key.md) | スラッグとUnixミリ秒によるR2キー | Accepted |
| [016](016-private-draft-assets.md) | 下書きアセットの非公開R2管理 | Accepted |
| [017](017-github-app.md) | GitHub AppによるAPI認証 | Accepted |
| [018](018-draft-branch-naming.md) | 下書きブランチの命名規則 | Accepted |
| [019](019-autosave.md) | IndexedDBとGitHubによる自動保存 | Accepted |
| [020](020-direct-publication.md) | PRを経由しない記事公開 | Accepted |
| [021](021-squash-publication.md) | 公開時のSquash相当コミット | Accepted |
| [022](022-draft-cleanup.md) | 公開後の下書きブランチ削除 | Accepted |
| [023](023-public-shared-package.md) | 共通パッケージの公開配布 | Accepted |
| [024](024-shared-package-exports.md) | 共通パッケージの複数エントリーポイント | Accepted |
| [025](025-browser-textlint.md) | Web Workerでのtextlint実行 | Accepted |
| [026](026-desktop-layout.md) | PC版の3ペイン画面構成 | Accepted |
| [027](027-mobile-layout.md) | スマートフォン版の1ペイン画面構成 | Accepted |
| [028](028-conflict-resolution.md) | 端末間・GitHubとの競合解決 | Accepted |
| [029](029-publication-lifecycle.md) | 公開・更新・非公開化・削除の規則 | Accepted |
| [030](030-image-conversion.md) | 既存WebP画像変換プリセットの継承 | Accepted |
| [031](031-video-conversion.md) | 既存動画変換設定の継承 | Accepted |
| [032](032-editable-media-settings.md) | 画像・動画変換設定の変更機能 | Accepted |
| [033](033-formatting-and-link-title.md) | Markdown整形とリンクタイトル取得の継承 | Accepted |
| [034](034-editor-migration-scope.md) | その他のObsidian編集支援の移行範囲 | Accepted |
| [035](035-additional-editor-features.md) | 追加編集支援と内部リンク更新 | Accepted |
| [036](036-cms-usability-and-recovery.md) | CMS独自の編集・復元・設定機能 | Accepted |

## 運用

`Proposed`（提案）、`Accepted`（採用）、`Superseded by ADR-XXX`（置換）、`Deprecated`（廃止）を使う。判断が変わった場合は新ADRを作成し、旧ADRを削除せず関連付ける。Acceptedは設計の合意であり実装済みを意味しない。

テンプレートは [template.md](template.md)。
