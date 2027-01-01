import { z } from "zod";
import type { FrontmatterIssue } from "./frontmatter";

/** The only page whose Frontmatter carries the career list shown on the top page. */
export const CAREER_PAGE_ID = "profile.md";

const INVALID_DATE_MESSAGE = "日付は「2027-01-01」のように書いてください。";

const blankToUndefined = (value: unknown) => (value === null || value === "" ? undefined : value);

const careerItemSchema = z
  .looseObject({
    start: z.iso.date(INVALID_DATE_MESSAGE),
    end: z.preprocess(blankToUndefined, z.iso.date(INVALID_DATE_MESSAGE).optional()),
    title: z.string("題名を入力してください。").trim().min(1, "題名を入力してください。"),
    description: z.string("補足は文字列で書いてください。").nullable().optional(),
  })
  .refine((item) => item.end === undefined || item.start <= item.end, {
    message: "終了日は開始日以降にしてください。",
  });

export function checkCareer(career: unknown): FrontmatterIssue[] {
  if (career === undefined) {
    return [];
  }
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
