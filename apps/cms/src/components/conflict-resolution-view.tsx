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
  /**
   * Why resolving is disabled for a reason other than unselected hunks
   * (for example another tab editing the same article). Unselected hunks
   * already produce their own reason, so this may stay null. There is no
   * "resolve later" exit: until the conflict is resolved, editing, autosave
   * and publishing stay stopped (ADR-060 §4).
   */
  resolveDisabledReason?: string | null;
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
  id,
  title,
  hunk,
  choice,
  baseMissing,
  onChoose,
}: {
  id: string;
  title: string;
  hunk: ConflictHunk;
  choice: HunkChoice | undefined;
  baseMissing: boolean;
  onChoose: (choice: HunkChoice) => void;
}) {
  const manual = typeof choice === "object" ? choice : null;

  return (
    <section id={id} className="flex flex-col gap-2 rounded border border-border p-3">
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
      {baseMissing ? (
        <p className="text-xs text-muted-foreground">
          編集開始時点の内容が端末に残っていないため、元の内容を表示できません。
        </p>
      ) : (
        <details>
          <summary className="cursor-pointer text-xs text-muted-foreground">
            元の内容（編集開始時点）
          </summary>
          <pre className="mt-1 whitespace-pre-wrap break-words rounded bg-muted p-2 text-xs">
            {hunk.base || "（元の内容はありません）"}
          </pre>
        </details>
      )}
      <div className="flex flex-wrap gap-1">
        {SIDE_CHOICES.map((option) => (
          <Button
            key={option.choice}
            size="sm"
            variant={choice === option.choice ? "secondary" : "outline"}
            aria-pressed={choice === option.choice}
            // Weight and underline, not the secondary tint alone, mark the pick
            // in light mode where that tint barely differs from the background.
            className={
              choice === option.choice ? "font-bold underline underline-offset-4" : undefined
            }
            onClick={() => onChoose(option.choice)}
          >
            {option.label}
          </Button>
        ))}
        <Button
          size="sm"
          variant={manual ? "secondary" : "outline"}
          aria-pressed={manual !== null}
          className={manual ? "font-bold underline underline-offset-4" : undefined}
          onClick={() => onChoose(manual ?? { manual: hunk.local })}
        >
          手で編集
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        「両方残す」では、この端末の内容の後にリモートの内容が続きます。
      </p>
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

function conflictHunks(regions: MergeRegion[]): ConflictHunk[] {
  return regions.filter((region): region is ConflictHunk => region.kind === "conflict");
}

function FieldHunks({
  field,
  label,
  regions,
  choices,
  baseMissing,
  onChoose,
}: {
  field: ConflictField;
  label: string;
  regions: MergeRegion[];
  choices: Array<HunkChoice | undefined>;
  baseMissing: boolean;
  onChoose: ConflictResolutionViewProps["onChoose"];
}) {
  const hunks = conflictHunks(regions);

  return hunks.map((hunk, index) => (
    <HunkCard
      // Hunks never reorder while the view is open.
      key={`${field}-${index}`}
      id={`conflict-hunk-${field}-${index}`}
      title={`${label} ${index + 1}/${hunks.length}`}
      hunk={hunk}
      choice={choices[index]}
      baseMissing={baseMissing}
      onChoose={(choice) => onChoose(field, index, choice)}
    />
  ));
}

/** Where the first still-unselected hunk is, in the order the view renders them. */
function firstUnselectedHunk(
  conflict: PendingConflict,
): { field: ConflictField; index: number } | null {
  const fields: Array<{
    field: ConflictField;
    regions: MergeRegion[];
    choices: PendingConflict["frontmatterChoices"];
  }> = [
    { field: "frontmatter", regions: conflict.frontmatter, choices: conflict.frontmatterChoices },
    { field: "body", regions: conflict.body, choices: conflict.bodyChoices },
  ];
  for (const { field, regions, choices } of fields) {
    const count = conflictHunks(regions).length;
    for (let index = 0; index < count; index += 1) {
      if (choices[index] === undefined) {
        return { field, index };
      }
    }
  }
  return null;
}

function unselectedCount(conflict: PendingConflict): number {
  const count = (regions: MergeRegion[], choices: Array<HunkChoice | undefined>) => {
    const hunks = conflictHunks(regions).length;
    const selected = choices.filter((choice) => choice !== undefined).length;
    return Math.max(0, hunks - selected);
  };
  return (
    count(conflict.frontmatter, conflict.frontmatterChoices) +
    count(conflict.body, conflict.bodyChoices)
  );
}

const RESOLVE_DISABLED_REASON_ID = "conflict-resolve-disabled-reason";

export function ConflictResolutionView({
  conflict,
  error,
  saving,
  canResolve,
  onChoose,
  onResolve,
  resolveDisabledReason,
}: ConflictResolutionViewProps) {
  const remaining = unselectedCount(conflict);
  const firstUnselected = firstUnselectedHunk(conflict);
  const baseMissing = conflict.reason === "missing-base";
  // Unselected hunks are the reason visible in this view; anything else the
  // caller knows (another tab editing) arrives via resolveDisabledReason.
  const disabledReason =
    remaining > 0
      ? `未選択の箇所があと${remaining}件あるため、解決して保存できません。`
      : (resolveDisabledReason ?? null);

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
      <div className="flex flex-col gap-1">
        <p role="status" className="text-sm">
          {remaining > 0
            ? `未選択の箇所があと${remaining}件あります。`
            : "すべての箇所を選んでいます。"}
        </p>
        <p className="text-sm text-muted-foreground">
          選んだ内容はこの端末に自動で保存されます。閉じても、次にこの記事を開いたときに続きから解決できます。
        </p>
        {firstUnselected && (
          <p className="text-sm">
            <a
              className="underline"
              href={`#conflict-hunk-${firstUnselected.field}-${firstUnselected.index}`}
            >
              最初の未選択箇所へ
            </a>
          </p>
        )}
      </div>
      <FieldHunks
        field="frontmatter"
        label="Frontmatter"
        regions={conflict.frontmatter}
        choices={conflict.frontmatterChoices}
        baseMissing={baseMissing}
        onChoose={onChoose}
      />
      <FieldHunks
        field="body"
        label="本文"
        regions={conflict.body}
        choices={conflict.bodyChoices}
        baseMissing={baseMissing}
        onChoose={onChoose}
      />
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!canResolve && disabledReason && (
        <p id={RESOLVE_DISABLED_REASON_ID} className="text-sm text-destructive">
          {disabledReason}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          disabled={!canResolve || saving}
          aria-describedby={!canResolve && disabledReason ? RESOLVE_DISABLED_REASON_ID : undefined}
          onClick={onResolve}
        >
          解決して保存
        </Button>
      </div>
    </div>
  );
}
