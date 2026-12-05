import { AtomicCodeMirrorEditor } from "@atomic-editor/editor";
import "@atomic-editor/editor/styles.css";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import sampleSource from "../../fixtures/editor-poc/special-syntax.md?raw";

// Manual checks that the automated round-trip test cannot cover (ADR-050).
const MANUAL_CHECKS = [
  "Gboardで日本語を入力・変換・確定しても文字が消えない／二重にならない",
  "確定後にカーソルが別の位置へ飛ばない",
  "キーボード表示中に入力行が隠れない",
  "選択・Undo・貼り付けが原文どおりに動く",
  "編集を戻すと「原文と一致」に戻る",
];

export default function EditorPocPage() {
  const [markdown, setMarkdown] = useState(sampleSource);
  const matchesOriginal = markdown === sampleSource;

  return (
    <main className="flex h-dvh flex-col">
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-sm">
        <span className="font-semibold">Editor PoC</span>
        <Badge variant={matchesOriginal ? "default" : "secondary"}>
          {matchesOriginal ? "原文と一致" : `変更あり（${markdown.length}文字）`}
        </Badge>
        <details className="w-full text-xs text-muted-foreground">
          <summary>手動確認項目</summary>
          <ol className="list-decimal pl-5">
            {MANUAL_CHECKS.map((check) => (
              <li key={check}>{check}</li>
            ))}
          </ol>
        </details>
      </header>

      <div className="min-h-0 flex-1">
        <AtomicCodeMirrorEditor markdownSource={sampleSource} onMarkdownChange={setMarkdown} />
      </div>
    </main>
  );
}
