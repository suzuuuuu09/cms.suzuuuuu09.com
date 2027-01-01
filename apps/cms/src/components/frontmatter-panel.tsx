import {
  type ArticleType,
  BLOG_CATEGORIES,
  CAREER_PAGE_ID,
  checkDraftFrontmatter,
  editFrontmatterField,
  isBlogCategory,
  readFrontmatter,
} from "@cms/api-contract/schemas";
import { useEffect, useRef, useState } from "react";
import { CareerField } from "@/components/career-field";
import { Button } from "@/components/ui/button";
import {
  ACTION_LINK_CLASS,
  FIELD_CLASS,
  FIELD_HINT_CLASS,
  FIELD_LABEL_CLASS,
  SEGMENT_GROUP_CLASS,
  segmentClass,
} from "@/components/ui/styles";
import { cn } from "@/lib/utils";

type FieldKind = "text" | "longText" | "list" | "category";

interface FieldDef {
  key: string;
  label: string;
  kind: FieldKind;
}

const text = (key: string, label: string): FieldDef => ({ key, label, kind: "text" });

const EDITABLE_FIELDS: Record<ArticleType, FieldDef[]> = {
  blog: [
    text("title", "タイトル"),
    text("slug", "slug"),
    text("author", "著者"),
    text("emoji", "絵文字"),
    { key: "description", label: "説明", kind: "longText" },
    { key: "category", label: "カテゴリー", kind: "category" },
    { key: "tags", label: "タグ（1行に1つ）", kind: "list" },
    text("careerDate", "経歴の日付"),
    text("careerTitle", "経歴の題名"),
  ],
  product: [
    text("title", "タイトル"),
    text("author", "著者"),
    text("slug", "slug"),
    { key: "tags", label: "タグ（1行に1つ）", kind: "list" },
    text("thumbnail", "サムネイル"),
    { key: "carousel", label: "カルーセル（1行に1つ）", kind: "list" },
    { key: "description", label: "説明", kind: "longText" },
  ],
  page: [text("title", "タイトル")],
};

const MANAGED_FIELDS = ["isPublish", "publishDate", "updateDate", "publishedOnce", "modifiedDate"];

// FIELD_CLASS is text-base (16px), which keeps iOS Safari from zooming on focus.
const inputClass = cn(FIELD_CLASS, "read-only:bg-muted read-only:text-muted-foreground");

function displayValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  return typeof value === "string" ? value : JSON.stringify(value);
}

function listToText(value: unknown): string {
  return Array.isArray(value) ? value.map(displayValue).join("\n") : displayValue(value);
}

function textToList(value: string): string[] | null {
  const items = value
    .split("\n")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  return items.length > 0 ? items : null;
}

interface ListFieldProps {
  id: string;
  value: unknown;
  onCommit: (value: string[] | null) => void;
  suggestions?: readonly string[];
}

const MAX_SUGGESTIONS = 8;

function ListField({ id, value, onCommit, suggestions = [] }: ListFieldProps) {
  const [typing, setTyping] = useState<string | null>(null);
  const [activeLine, setActiveLine] = useState<number | null>(null);
  const text = typing ?? listToText(value);
  const lines = text.split("\n");

  // Without a caret in the box every line is a finished item, so a pick is
  // added after them instead of overwriting one.
  const active = typing === null ? null : activeLine;
  const partial = active === null ? "" : (lines[active] ?? "").trim().toLowerCase();
  const chosen = new Set(lines.filter((_, index) => index !== active).map((line) => line.trim()));
  const offered = suggestions
    .filter((item) => !chosen.has(item) && item.toLowerCase().includes(partial))
    .slice(0, MAX_SUGGESTIONS);

  const change = (next: string, caret: number) => {
    setTyping(next);
    setActiveLine(next.slice(0, caret).split("\n").length - 1);
    onCommit(textToList(next));
  };

  const pick = (item: string) => {
    if (active === null) {
      onCommit(textToList([...lines.filter((line) => line.trim() !== ""), item].join("\n")));
      return;
    }

    const next = lines.map((line, index) => (index === active ? item : line));
    const isLast = active === lines.length - 1;
    const joined = isLast ? `${next.join("\n")}\n` : next.join("\n");
    change(joined, isLast ? joined.length : next.slice(0, active + 1).join("\n").length);
  };

  return (
    <div
      className="flex flex-col gap-1"
      // Focus moving to a suggestion button is still inside the field, and
      // dropping the typed text then would lose the half-written item.
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setTyping(null);
        }
      }}
    >
      <textarea
        id={id}
        rows={3}
        className={inputClass}
        value={text}
        onChange={(event) => change(event.target.value, event.target.selectionStart)}
        onSelect={(event) => {
          if (typing !== null) {
            const caret = event.currentTarget.selectionStart;
            setActiveLine(text.slice(0, caret).split("\n").length - 1);
          }
        }}
      />
      {offered.length > 0 && (
        <div role="group" aria-label="候補" className="flex flex-wrap gap-1">
          {offered.map((item) => (
            <Button
              key={item}
              size="sm"
              variant="outline"
              className="px-2 text-sm"
              // Keeps focus in the box, which would otherwise re-render from the YAML mid-edit.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => pick(item)}
            >
              {item}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

interface FrontmatterPanelProps {
  articleId: string;
  articleType: ArticleType;
  frontmatterRaw: string;
  remoteFrontmatterRaw: string;
  isPublishedOnMain: boolean;
  tagSuggestions?: readonly string[];
  onChange: (frontmatterRaw: string) => void;
}

export function FrontmatterPanel({
  articleId,
  articleType,
  frontmatterRaw,
  remoteFrontmatterRaw,
  isPublishedOnMain,
  tagSuggestions,
  onChange,
}: FrontmatterPanelProps) {
  const read = readFrontmatter(frontmatterRaw);
  const [mode, setMode] = useState<"form" | "yaml">(read.ok ? "form" : "yaml");
  const issues = checkDraftFrontmatter(
    articleType,
    frontmatterRaw,
    remoteFrontmatterRaw,
    isPublishedOnMain,
  );

  const remote = readFrontmatter(remoteFrontmatterRaw);
  const slugLocked = isPublishedOnMain || (remote.ok && remote.fields.publishedOnce === true);

  const showForm = mode === "form" && read.ok;
  const setField = (key: string, value: unknown) =>
    onChange(editFrontmatterField(frontmatterRaw, key, value));

  const editable = EDITABLE_FIELDS[articleType];
  const editableKeys = new Set(editable.map((field) => field.key));
  const fields = read.ok ? read.fields : {};
  const hasCareer = articleId === CAREER_PAGE_ID;
  const otherKeys = Object.keys(fields).filter(
    (key) => !editableKeys.has(key) && !(hasCareer && key === "career"),
  );

  const yamlRef = useRef<HTMLTextAreaElement>(null);
  const pendingYamlFocusRef = useRef(false);

  useEffect(() => {
    if (pendingYamlFocusRef.current && !showForm) {
      pendingYamlFocusRef.current = false;
      yamlRef.current?.focus();
    }
  }, [showForm]);

  const focusIssue = (field: string | null) => {
    if (field && showForm && editableKeys.has(field)) {
      document.getElementById(`frontmatter-${field}`)?.focus();
      return;
    }
    if (!showForm) {
      yamlRef.current?.focus();
      return;
    }
    pendingYamlFocusRef.current = true;
    setMode("yaml");
  };

  return (
    <section aria-label="Frontmatter" className="flex flex-col gap-4 p-4 text-sm">
      <div className={SEGMENT_GROUP_CLASS} role="group" aria-label="編集方法">
        <button
          type="button"
          aria-pressed={showForm}
          className={cn(segmentClass(showForm), "h-8")}
          onClick={() => {
            if (read.ok) {
              setMode("form");
            }
          }}
        >
          フォーム
        </button>
        <button
          type="button"
          aria-pressed={!showForm}
          className={cn(segmentClass(!showForm), "h-8")}
          onClick={() => setMode("yaml")}
        >
          YAML
        </button>
      </div>

      {issues.length > 0 && (
        <ul role="alert" className="flex flex-col gap-1 text-destructive">
          {issues.map((issue) => (
            <li key={`${issue.field}:${issue.message}`}>
              <button
                type="button"
                className={ACTION_LINK_CLASS}
                title="修正する項目へ移動"
                onClick={() => focusIssue(issue.field)}
              >
                {issue.field ? <code>{issue.field}</code> : "YAML"}：{issue.message}
                （修正する項目へ移動）
              </button>
            </li>
          ))}
        </ul>
      )}

      {!showForm && (
        <textarea
          ref={yamlRef}
          id="frontmatter-yaml"
          aria-label="Frontmatter（YAML）"
          spellCheck={false}
          rows={14}
          className={`${inputClass} font-mono`}
          value={frontmatterRaw}
          onChange={(event) => onChange(event.target.value)}
        />
      )}

      {showForm && (
        <>
          {editable.map((field) => {
            const id = `frontmatter-${field.key}`;
            const value = fields[field.key];

            return (
              <div key={field.key} className="flex flex-col gap-1">
                <label htmlFor={id} className={FIELD_LABEL_CLASS}>
                  {field.label}
                </label>
                {field.kind === "text" && (
                  <input
                    id={id}
                    className={inputClass}
                    readOnly={field.key === "slug" && slugLocked}
                    aria-describedby={
                      field.key === "slug" && slugLocked ? `${id}-description` : undefined
                    }
                    value={displayValue(value)}
                    onChange={(event) => setField(field.key, event.target.value || null)}
                  />
                )}
                {field.kind === "longText" && (
                  <textarea
                    id={id}
                    rows={3}
                    className={cn(inputClass, "resize-y")}
                    value={displayValue(value)}
                    onChange={(event) =>
                      setField(field.key, event.target.value.replace(/\r?\n/g, " ") || null)
                    }
                  />
                )}
                {field.key === "slug" && slugLocked && (
                  <p id={`${id}-description`} className={FIELD_HINT_CLASS}>
                    公開されたことがある記事のため、変更できません。slug
                    を変えると公開URLへの参照が切れます。
                  </p>
                )}
                {field.kind === "category" && (
                  <select
                    id={id}
                    className={inputClass}
                    value={displayValue(value)}
                    onChange={(event) => setField(field.key, event.target.value || null)}
                  >
                    <option value="">（未選択）</option>
                    {BLOG_CATEGORIES.map((category) => (
                      <option key={category} value={category}>
                        {category}
                      </option>
                    ))}
                    {typeof value === "string" && value !== "" && !isBlogCategory(value) && (
                      <option value={value}>{value}</option>
                    )}
                  </select>
                )}
                {field.kind === "list" && (
                  <ListField
                    id={id}
                    value={value}
                    onCommit={(list) => setField(field.key, list)}
                    suggestions={field.key === "tags" ? tagSuggestions : undefined}
                  />
                )}
              </div>
            );
          })}

          {hasCareer && (
            <CareerField
              career={fields.career}
              frontmatterRaw={frontmatterRaw}
              onChange={onChange}
            />
          )}

          {otherKeys.length > 0 && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t border-border pt-3">
              {otherKeys.map((key) => (
                <div key={key} className="contents">
                  <dt className="text-sm font-medium">
                    {key}
                    {MANAGED_FIELDS.includes(key) ? "（公開操作で設定）" : ""}
                  </dt>
                  <dd className="text-sm text-muted-foreground break-all">
                    {displayValue(fields[key])}
                  </dd>
                </div>
              ))}
              <p className={cn("col-span-2", FIELD_HINT_CLASS)}>
                これらの項目は YAML で編集します。
              </p>
            </dl>
          )}
        </>
      )}
    </section>
  );
}
