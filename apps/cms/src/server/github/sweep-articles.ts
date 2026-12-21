import { readFrontmatter, validateArticleId } from "@cms/api-contract/schemas";
import { splitArticleFile } from "../articles";
import type { SweepArticle } from "../r2/public-copy-sweep";
import type { GitHubGateway } from "./gateway";
import { decodeArticleIdFromRef } from "./ref-names";

const DRAFT_REF_PREFIX = "refs/heads/draft/";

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
    // Treat unreadable frontmatter as public so the sweep never drops its assets.
    return true;
  }
  return true;
}

/**
 * Reads main articles and active CMS drafts for the public-copy sweep
 * (ADR-108). Only main articles whose frontmatter parses cleanly and says
 * `isPublish: false`, plus drafts, count as non-public.
 */
export async function readSweepArticles(gateway: GitHubGateway): Promise<SweepArticle[]> {
  const [main, draftRefs] = await Promise.all([
    gateway.readMainArticles(),
    gateway.listRefs(DRAFT_REF_PREFIX),
  ]);

  const articles: SweepArticle[] = main.files.map((file) => ({
    isPublic: isMainFilePublic(file.path, file.text),
    text: file.text,
  }));

  const drafts = draftRefs
    .map((ref) => ({
      id: decodeArticleIdFromRef(ref.name.slice(DRAFT_REF_PREFIX.length)),
      ...ref,
    }))
    .filter((ref) => validateArticleId(ref.id).ok);

  if (drafts.length === 0) {
    return articles;
  }

  const reads = await gateway.readFiles(
    drafts.map((ref) => ({ commitOid: ref.oid, path: ref.id })),
  );
  for (const read of reads) {
    if (!read?.file) {
      continue;
    }
    articles.push({ isPublic: false, text: read.file.text });
  }

  return articles;
}
