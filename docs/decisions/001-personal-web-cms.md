# ADR-001: 自分専用Web CMSへの移行

## Status

Accepted

## Date

2026-11-27

## Context

Obsidianで個人ポートフォリオのコンテンツを管理している。PCだけでなくスマートフォンから編集・公開できるようにしたい。

## Decision

自分専用のWeb CMSを構築し、Obsidianから編集環境を移行する。既存Markdownとの互換性は保つ。

## Alternatives Considered

PC専用アプリはスマートフォン利用を満たさない。汎用CMS化は権限・設定・抽象化を増やす。Obsidian併用は同期とアセット互換性の負担を増やす。

## Consequences

独自環境に最適化できる一方、モバイルUIと日本語入力の検証が必要。既存編集環境との完全な互換性は保証しない。
