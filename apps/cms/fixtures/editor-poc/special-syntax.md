---
title: エディターPoC用 特殊記法サンプル
slug: editor-poc-sample
isPublish: false
publishDate: 2026-12-05
tags:
  - poc
  - 日本語
unknownField:
  nested: 未知の項目は保持する
---

# 見出し1

本文に **太字**、*斜体*、`inline code`、==ハイライト==、%%コメント%% を含める。  
行末の半角スペース2つ（Shift+Enter相当）も保持する。

[[wiki-link]] と [[blog/other-post|別名付きWikiLink]] と ![[assets/embed.png]]。

> [!note] コールアウトのタイトル
> コールアウト本文。
> - 入れ子のリスト

インライン数式 $E = mc^2$ とブロック数式：

$$
\int_0^1 x^2 \, dx = \frac{1}{3}
$$

```mermaid
graph TD
  A --> B
```

```ts title="example.ts" {2}
const a = 1;
const b = 2;
```

```file-tree
- src/
  - index.ts
```

https://example.com/link-card

![画像](assets/sample.webp)
[!image] 画像のキャプション

| 列A | 列B |
| --- | --- |
| 1 | 2 |

[!table] 表のキャプション

- [ ] 未完了タスク
- [x] 完了タスク
	- タブでインデントした項目

😀 絵文字と全角　スペースと末尾改行なし