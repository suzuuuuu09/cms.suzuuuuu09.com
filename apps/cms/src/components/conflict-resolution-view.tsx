import { Button } from "@/components/ui/button";
import type {
  ConflictField,
  ConflictHunk,
  ConflictReason,
  HunkChoice,
  MergeRegion,
  PendingConflict,
} from "@/lib/article-merge";

interface ConflictResolutionViewProps {
  conflict: PendingConflict;
  error: string | null;
  saving: boolean;
  canResolve: boolean;
  onChoose: (field: ConflictField, hunkIndex: number, choice: HunkChoice) => void;
  onResolve: () => void;
}

const REASON_MESSAGES: Record<ConflictReason, string> = {
  hunks: "同じ箇所がこの端末とリモートの両方で変更されています。",
  "invalid-frontmatter": "自動で統合すると Frontmatter が不正になります。",
  "missing-base": "編集開始時点の内容が端末に残っていないため、自動で統合できません。",
};

const SIDE_CHOICES: Array<{ choice: Exclude<HunkChoice, { manual: string }>; label: string }> = [
  { choice: "local", label: "この端末を採用" },
  { choice: "remote", label: "リモートを採用" },
  { choice: "both", label: "両方残す" },
];

function HunkCard({
  title,
  hunk,
  choice,
  onChoose,
}: {
  title: string;
  hunk: ConflictHunk;
  choice: HunkChoice | undefined;
  onChoose: (choice: HunkChoice) => void;
}) {
  const manual = typeof choice === "object" ? choice : null;

  return (
    <section className="flex flex-col gap-2 rounded border border-border p-3">
      <h3 className="text-sm font-semibold">{title}</h3>
      {/* Side by side on wide screens; stacked on phones so neither side scrolls sideways. */}
      <div className="grid gap-2 md:grid-cols-2">
        <div>
          <p className="text-xs text-muted-foreground">この端末</p>
          <pre className="whitespace-pre-wrap break-words rounded bg-muted p-2 text-xs">
            {hunk.local}
          </pre>
        </div>
        <div>
          <p className="text-xs text-muted-foreground">リモート</p>
          <pre className="whitespace-pre-wrap break-words rounded bg-muted p-2 text-xs">
            {hunk.remote}
          </pre>
        </div>
      </div>
      <div className="flex flex-wrap gap-1">
        {SIDE_CHOICES.map((option) => (
          <Button
            key={option.choice}
            size="sm"
            variant={choice === option.choice ? "secondary" : "outline"}
            aria-pressed={choice === option.choice}
            onClick={() => onChoose(option.choice)}
          >
            {option.label}
          </Button>
        ))}
        <Button
          size="sm"
          variant={manual ? "secondary" : "outline"}
          aria-pressed={manual !== null}
          onClick={() => onChoose(manual ?? { manual: hunk.local })}
        >
          手で編集
        </Button>
      </div>
      {manual && (
        <textarea
          aria-label={`${title}を手で編集`}
          value={manual.manual}
          onChange={(event) => onChoose({ manual: event.target.value })}
          className="min-h-24 rounded border border-input bg-background p-2 font-mono text-xs"
        />
      )}
    </section>
  );
}

function FieldHunks({
  field,
  label,
  regions,
  choices,
  onChoose,
}: {
  field: ConflictField;
  label: string;
  regions: MergeRegion[];
  choices: Array<HunkChoice | undefined>;
  onChoose: ConflictResolutionViewProps["onChoose"];
}) {
  const hunks = regions.filter((region): region is ConflictHunk => region.kind === "conflict");

  return hunks.map((hunk, index) => (
    <HunkCard
      // Hunks never reorder while the view is open.
      key={`${field}-${index}`}
      title={`${label} ${index + 1}/${hunks.length}`}
      hunk={hunk}
      choice={choices[index]}
      onChoose={(choice) => onChoose(field, index, choice)}
    />
  ));
}

export function ConflictResolutionView({
  conflict,
  error,
  saving,
  canResolve,
  onChoose,
  onResolve,
}: ConflictResolutionViewProps) {
  return (
    <div
      role="region"
      aria-label="競合の解決"
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4"
    >
      <p role="alert" className="text-sm text-destructive">
        リモートが更新されています。{REASON_MESSAGES[conflict.reason]}
        採用する内容を選ぶまで、通常の編集と自動保存を停止しています。
      </p>
      <FieldHunks
        field="frontmatter"
        label="Frontmatter"
        regions={conflict.frontmatter}
        choices={conflict.frontmatterChoices}
        onChoose={onChoose}
      />
      <FieldHunks
        field="body"
        label="本文"
        regions={conflict.body}
        choices={conflict.bodyChoices}
        onChoose={onChoose}
      />
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div>
        <Button disabled={!canResolve || saving} onClick={onResolve}>
          解決して保存
        </Button>
      </div>
    </div>
  );
}
