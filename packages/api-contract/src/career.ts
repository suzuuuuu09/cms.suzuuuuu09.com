import { z } from "zod";
import type { FrontmatterIssue } from "./frontmatter";

/** The only page whose Frontmatter carries the career list shown on the top page. */
export const CAREER_PAGE_ID = "profile.md";

const EARLIEST_DATE = "1900-01-01";
const YAML_TIMESTAMP_RE = /^\d{4}-\d{1,2}-\d{1,2}(?:(?:t|\s+)\d{1,2}:\d{2}:\d{2}.*)?$/i;

const dateSchema = (label: string) => {
  const message = `${label}は「2027-01-01」のように、${EARLIEST_DATE}以降の日付で書いてください。`;
  return z.iso.date(message).refine((date) => date >= EARLIEST_DATE, message);
};

const textSchema = (label: string) =>
  z
    .string(`${label}を文字で入力してください。`)
    .refine((text) => !YAML_TIMESTAMP_RE.test(text.trim()), `${label}を日付だけにはできません。`);

const careerItemSchema = z
  .looseObject({
    start: dateSchema("開始日"),
    end: dateSchema("終了日").nullish(),
    title: textSchema("題名").refine((title) => title.trim() !== "", "題名を入力してください。"),
    description: textSchema("補足").nullish(),
  })
  .refine((item) => !item.end || item.start <= item.end, {
    message: "終了日は開始日以降にしてください。",
  });

export function isCalendarDate(text: string): boolean {
  return z.iso.date().safeParse(text).success;
}

export function checkCareer(career: unknown): FrontmatterIssue[] {
  if (!Array.isArray(career)) {
    return [{ field: "career", message: "経歴は一覧（- で始まる項目）で書いてください。" }];
  }

  return career.flatMap((item, index) => {
    const parsed = careerItemSchema.safeParse(item);
    return parsed.success
      ? []
      : parsed.error.issues.map((issue) => ({
          field: "career",
          message: `${index + 1}件目の経歴：${issue.message}`,
        }));
  });
}
