import { editFrontmatterField, removeFrontmatterItem } from "@cms/api-contract/schemas";
import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { FIELD_CLASS, FIELD_HINT_CLASS, FIELD_LABEL_CLASS } from "@/components/ui/styles";

const ITEM_FIELDS = [
  { key: "start", label: "開始日", type: "date" },
  { key: "end", label: "終了日（任意）", type: "date" },
  { key: "title", label: "題名", type: "text" },
  { key: "description", label: "補足（任意）", type: "text" },
] as const;

type CareerItem = Record<string, unknown>;

function isItem(value: unknown): value is CareerItem {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

interface CareerFieldProps {
  career: unknown;
  frontmatterRaw: string;
  onChange: (frontmatterRaw: string) => void;
}

export function CareerField({ career, frontmatterRaw, onChange }: CareerFieldProps) {
  const id = useId();
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const [knownRaw, setKnownRaw] = useState(frontmatterRaw);

  const changedElsewhere = frontmatterRaw !== knownRaw;
  if (changedElsewhere) {
    setKnownRaw(frontmatterRaw);
    setOpenIndex(null);
  }

  const edit = (raw: string) => {
    setKnownRaw(raw);
    onChange(raw);
  };

  const items: unknown = career ?? [];
  const isEditable = Array.isArray(items) && items.every(isItem);

  const add = (items: CareerItem[]) => {
    const item = { start: null, end: null, title: null, description: null };
    edit(
      items.length === 0
        ? editFrontmatterField(frontmatterRaw, "career", [item])
        : editFrontmatterField(frontmatterRaw, ["career", items.length], item),
    );
    setOpenIndex(items.length);
  };

  const remove = (index: number) => {
    edit(removeFrontmatterItem(frontmatterRaw, ["career", index]));
    setOpenIndex(null);
    addButtonRef.current?.focus();
  };

  return (
    <div role="group" aria-labelledby={`${id}-label`} className="flex flex-col gap-2">
      <span id={`${id}-label`} className={FIELD_LABEL_CLASS}>
        経歴
      </span>
      <p className={FIELD_HINT_CLASS}>
        サイトでは、記事に付けた経歴とあわせて開始日の順に並びます。
      </p>

      {!isEditable && (
        <p className={FIELD_HINT_CLASS}>
          経歴の書き方がフォームに合わないため、YAML で編集してください。
        </p>
      )}

      {isEditable && (
        <>
          {items.map((item, index) => (
            <details
              key={index}
              open={index === openIndex}
              className="rounded-lg border border-border"
            >
              <summary
                className="cursor-pointer rounded-lg px-3 py-2.5 break-words focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={(event) => {
                  event.preventDefault();
                  setOpenIndex(index === openIndex ? null : index);
                }}
              >
                <span className="text-muted-foreground tabular-nums">
                  {textOf(item.start) || "日付なし"}
                </span>{" "}
                {textOf(item.title) || "題名なし"}
              </summary>

              <div className="flex flex-col gap-3 border-t border-border p-3">
                {ITEM_FIELDS.map((field) => (
                  <div key={field.key} className="flex flex-col gap-1">
                    <label htmlFor={`${id}-${index}-${field.key}`} className={FIELD_LABEL_CLASS}>
                      {field.label}
                    </label>
                    <input
                      id={`${id}-${index}-${field.key}`}
                      type={field.type}
                      autoFocus={field.key === "start" && index === openIndex}
                      className={FIELD_CLASS}
                      value={textOf(item[field.key])}
                      onChange={(event) =>
                        edit(
                          editFrontmatterField(
                            frontmatterRaw,
                            ["career", index, field.key],
                            event.target.value || null,
                          ),
                        )
                      }
                    />
                  </div>
                ))}
                <Button
                  variant="ghost"
                  className="self-start text-destructive pointer-coarse:h-11"
                  onClick={() => remove(index)}
                >
                  この経歴を削除
                </Button>
              </div>
            </details>
          ))}
          <Button
            ref={addButtonRef}
            variant="outline"
            className="pointer-coarse:h-11"
            onClick={() => add(items)}
          >
            経歴を追加
          </Button>
        </>
      )}
    </div>
  );
}
