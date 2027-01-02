import { readFrontmatter, validateArticleId } from "@cms/api-contract/schemas";
import { splitArticleFile } from "../articles";
import type { DraftStore } from "../draft-store";
import type { SweepArticle } from "../r2/public-copy-sweep";
import type { GitHubGateway } from "./gateway";

function isMainFilePublic(path: string, text: string): boolean {
  const validated = validateArticleId(path);
  if (validated.ok && validated.type === "page") {
    return true;
  }
  try {
    const { frontmatterRaw } = splitArticleFile(text);
    const read = readFrontmatter(frontmatterRaw);
    if (read.ok && read.fields.isPublish === false) {
      return false;
    }
  } catch {
    return true;
  }
  return true;
}

export async function readSweepArticles(
  gateway: GitHubGateway,
  drafts: Pick<DraftStore, "readAll">,
): Promise<SweepArticle[]> {
  const [main, draftRecords] = await Promise.all([gateway.readMainArticles(), drafts.readAll()]);

  const articles: SweepArticle[] = main.files.map((file) => ({
    isPublic: isMainFilePublic(file.path, file.text),
    text: file.text,
  }));

  for (const draft of draftRecords) {
    articles.push({ isPublic: false, text: draft.text });
  }

  return articles;
}
