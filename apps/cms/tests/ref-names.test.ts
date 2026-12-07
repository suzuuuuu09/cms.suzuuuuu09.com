import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  createLifecycleId,
  decodeArticleIdFromRef,
  draftRefName,
  encodeArticleIdForRef,
  historyRefName,
  historyRefPrefix,
  isLifecycleId,
  lifecycleCommitMessage,
  lifecycleIdOf,
  lifecycleStartedAt,
  parseHistoryRefName,
} from "../src/server/github/ref-names";

// Judge names with git itself rather than a re-implementation of its rules.
function isValidRefName(name: string): boolean {
  try {
    execFileSync("git", ["check-ref-format", name], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function expectUsableForBothRefs(articleId: string) {
  const lifecycleId = "20261206T043738Z-k3f9q2";

  expect(isValidRefName(draftRefName(articleId)), draftRefName(articleId)).toBe(true);
  expect(isValidRefName(historyRefName(articleId, lifecycleId))).toBe(true);
  expect(decodeArticleIdFromRef(encodeArticleIdForRef(articleId))).toBe(articleId);
}

// GitHub rejects long ref names below git's own limits, and the exact limit is unknown. 242 bytes is
// the longest name the 2026-12-06 PoC saw accepted, while ASCII names from 262 bytes were rejected
// (docs/research/github-graphql-update-refs.md).
const LONGEST_REF_NAME_SEEN_ACCEPTED = 242;

function expectWithinGitHubLength(articleId: string) {
  const name = historyRefName(articleId, "20261206T043738Z-k3f9q2");

  expect(Buffer.byteLength(name), name).toBeLessThanOrEqual(LONGEST_REF_NAME_SEEN_ACCEPTED);
}

describe("article IDs in ref names", () => {
  it("keeps Japanese readable and escapes only what git rejects", () => {
    expect(draftRefName("blog/日本語 の 記事.md")).toBe(
      "refs/heads/draft/blog/日本語%20の%20記事.md",
    );
    expect(draftRefName("about.md")).toBe("refs/heads/draft/about.md");
  });

  it.each([
    ["spaces and Japanese", "blog/日本語 の 記事.md"],
    ["characters git forbids", "blog/a:b?c*d[e]^f~g\\h.md"],
    ["percent, so decoding stays unambiguous", "blog/100%2E%.md"],
    ["control characters and DEL", "blog/a\tb\u007fc.md"],
    ["a leading dot", "blog/.hidden.md"],
    ["consecutive dots", "blog/a...b.md"],
    ["@{", "blog/x@{1}.md"],
    ["a component ending in .lock", "blog/x.lock"],
    ["a trailing dot", "blog/x."],
  ])("makes valid, reversible names from IDs with %s", (_, articleId) => {
    expectUsableForBothRefs(articleId);
  });

  it("keeps the history ref of a new article with the longest slug within what GitHub accepted", () => {
    // slugSchema allows up to 120 characters, and product/ is the longer collection.
    expectWithinGitHubLength(`product/${"a".repeat(120)}.md`);
  });

  it("lists one article's history without matching an article whose ID extends it", () => {
    const prefix = historyRefPrefix("blog/a.md");

    expect(historyRefName("blog/a.md", "20261206T043738Z-k3f9q2").startsWith(prefix)).toBe(true);
    expect(historyRefName("blog/a.md2", "20261206T043738Z-k3f9q2").startsWith(prefix)).toBe(false);
  });

  // The real article IDs stay out of this public repository, so they are read from a local checkout.
  const contentDir = process.env.CMS_EDITOR_POC_CONTENT_DIR;
  it.runIf(contentDir && existsSync(contentDir))(
    "makes valid, reversible names from every existing article ID",
    () => {
      const dir = contentDir as string;
      const ids = [
        ...["blog", "product"].flatMap((collection) =>
          readdirSync(join(dir, collection))
            .filter((file) => file.endsWith(".md"))
            .map((file) => `${collection}/${file}`),
        ),
        ...["about.md", "profile.md", "privacy-policy.md"].filter((id) =>
          existsSync(join(dir, id)),
        ),
      ];

      expect(ids.length).toBeGreaterThan(0);
      for (const id of ids) {
        expectUsableForBothRefs(id);
        expectWithinGitHubLength(id);
      }
    },
  );
});

describe("lifecycle IDs", () => {
  it("sort in the order the lifecycles started", () => {
    const earlier = createLifecycleId(new Date("2026-12-06T04:37:38.999Z"));
    const later = createLifecycleId(new Date("2026-12-06T04:37:39.000Z"));

    expect(earlier).toMatch(/^20261206T043738Z-[a-z0-9]{6}$/);
    expect(isLifecycleId(later)).toBe(true);
    expect([later, earlier].sort()).toEqual([earlier, later]);
  });

  it("differ when started in the same second", () => {
    const now = new Date();
    const ids = new Set(Array.from({ length: 50 }, () => createLifecycleId(now)));

    expect(ids.size).toBe(50);
  });
});

describe("the commit that opens a lifecycle", () => {
  function parseTrailers(message: string): string {
    return execFileSync("git", ["interpret-trailers", "--parse"], { input: message }).toString();
  }

  it("carries the lifecycle ID as a git trailer", () => {
    const message = lifecycleCommitMessage("blog/a.md", "20261206T043738Z-k3f9q2");

    expect(parseTrailers(message)).toBe("CMS-Lifecycle: 20261206T043738Z-k3f9q2\n");
  });

  it("records the previous article ID after a rename", () => {
    const message = lifecycleCommitMessage(
      "blog/b.md",
      "20261206T043738Z-k3f9q2",
      "blog/旧 名前.md",
    );

    expect(parseTrailers(message)).toBe(
      "CMS-Lifecycle: 20261206T043738Z-k3f9q2\nCMS-Renamed-From: blog/旧 名前.md\n",
    );
  });
});

describe("reading the lifecycle from a commit message", () => {
  it("finds it in the trailer block", () => {
    expect(
      lifecycleIdOf("Update blog/a.md\n\nCMS-Actor: web\nCMS-Lifecycle: 20261206T043738Z-k3f9q2\n"),
    ).toBe("20261206T043738Z-k3f9q2");
    expect(lifecycleIdOf(lifecycleCommitMessage("blog/a.md", "20261206T043738Z-k3f9q2"))).toBe(
      "20261206T043738Z-k3f9q2",
    );
  });

  it("ignores the same line in the body above the trailers", () => {
    const message =
      "Edited by hand\n\nCMS-Lifecycle: 20261206T043738Z-k3f9q2\n\nSigned-off-by: someone\n";

    expect(lifecycleIdOf(message)).toBeNull();
  });

  it("ignores a subject-only message and a malformed ID", () => {
    expect(lifecycleIdOf("CMS-Lifecycle: 20261206T043738Z-k3f9q2")).toBeNull();
    expect(lifecycleIdOf("Update\n\nCMS-Lifecycle: not-an-id\n")).toBeNull();
  });
});

describe("history ref names", () => {
  it("give back the article ID and lifecycle they were built from", () => {
    const articleId = "blog/日本語 [draft].md";
    const lifecycleId = createLifecycleId(new Date("2026-12-07T09:30:15.000Z"));

    expect(parseHistoryRefName(historyRefName(articleId, lifecycleId))).toEqual({
      articleId,
      lifecycleId,
    });
    expect(lifecycleStartedAt(lifecycleId)).toBe("2026-12-07T09:30:15.000Z");
  });

  it("reject names that are not a lifecycle under refs/history/", () => {
    expect(parseHistoryRefName(draftRefName("blog/a.md"))).toBeNull();
    expect(parseHistoryRefName("refs/history/blog/a.md/not-a-lifecycle")).toBeNull();
  });
});
