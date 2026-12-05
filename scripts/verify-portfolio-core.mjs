import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const tarballArg = process.argv[2];
if (!tarballArg) {
  console.error("Usage: node scripts/verify-portfolio-core.mjs <path-to-tgz>");
  process.exit(1);
}

const tarballPath = resolve(process.cwd(), tarballArg);
assert.ok(existsSync(tarballPath), `Tarball not found: ${tarballPath}`);

function listFilesRecursive(dir) {
  const results = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    if (statSync(fullPath).isDirectory()) {
      results.push(...listFilesRecursive(fullPath));
    } else {
      results.push(fullPath);
    }
  }
  return results;
}

const tarList = execFileSync("tar", ["-tzf", tarballPath], {
  encoding: "utf8",
})
  .split(/\r?\n/)
  .filter(Boolean);

assert.ok(tarList.length > 0, "Tarball must contain files");
for (const entry of tarList) {
  const allowed =
    entry === "package/package.json" ||
    entry === "package/LICENSE" ||
    entry === "package/README.md" ||
    entry.startsWith("package/dist/");
  assert.ok(allowed, `Unexpected file inside tarball: ${entry}`);
  assert.ok(
    !entry.includes(".env") &&
      !entry.includes(".obsidian") &&
      !entry.startsWith("package/src/") &&
      !entry.startsWith("package/tests/"),
    `Forbidden path inside tarball: ${entry}`,
  );
}

const workspaceDir = mkdtempSync(join(tmpdir(), "cms-portfolio-core-verify-"));

try {
  writeFileSync(
    join(workspaceDir, "pnpm-workspace.yaml"),
    `allowBuilds:
  esbuild: true
  workerd: true

overrides:
  vite: npm:@voidzero-dev/vite-plus-core@8.3.8001
  zod: 4.6.7
`,
  );

  writeFileSync(
    join(workspaceDir, "package.json"),
    JSON.stringify(
      {
        name: "cms-portfolio-core-consumer-check",
        private: true,
        type: "module",
        dependencies: {
          "@suzuuuuu09/portfolio-core": `file:${tarballPath}`,
          "@tailwindcss/vite": "4.3.5",
          tailwindcss: "4.3.5",
          zod: "4.6.7",
        },
        devDependencies: {
          "@types/node": "24.19.4",
          // Pinned to the miniflare/workerd pair already in the CMS lockfile via @cloudflare/vite-plugin,
          // so this check exercises the same local runtime without adding a new dependency.
          miniflare: "5.20261123.1-beta",
          typescript: "5.9.3",
          "vite-plus": "1.8.0",
        },
      },
      null,
      2,
    ),
  );

  writeFileSync(
    join(workspaceDir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2023",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          lib: ["ES2023", "DOM"],
          types: ["node"],
        },
        include: ["src/**/*.ts", "src/**/*.d.ts"],
      },
      null,
      2,
    ),
  );

  mkdirSync(join(workspaceDir, "src"), { recursive: true });

  writeFileSync(
    join(workspaceDir, "src", "env.d.ts"),
    '/// <reference types="vite-plus/client" />\n',
  );

  writeFileSync(
    join(workspaceDir, "src", "browser.css"),
    '@import "tailwindcss";\n@import "@suzuuuuu09/portfolio-core/styles";\n',
  );

  writeFileSync(
    join(workspaceDir, "src", "entry-browser.ts"),
    `import "./browser.css";
import { buildThumbnailUrl, resolveMediaUrl } from "@suzuuuuu09/portfolio-core/assets";
import { renderPreviewHtml } from "@suzuuuuu09/portfolio-core/browser";
import { createUnifiedExternalLinks, remarkObsidian } from "@suzuuuuu09/portfolio-core/markdown";
import { computePublicationTransition } from "@suzuuuuu09/portfolio-core/publication";
import {
	blogDraftFrontmatterSchema,
	blogPublicationFrontmatterSchema,
	fixedPageFrontmatterSchema,
} from "@suzuuuuu09/portfolio-core/schema";

export async function verifyConsumer(markdown: string) {
	const draft = blogDraftFrontmatterSchema.parse({ title: "", custom: 1 });
	const pub = blogPublicationFrontmatterSchema.safeParse({ title: "A", slug: "a" });
	const page = fixedPageFrontmatterSchema.parse({ title: "About" });
	const thumb = buildThumbnailUrl("![[thumb.webp]]", {
		resolveAssetUrl: (key) => \`/api/assets/draft?key=\${encodeURIComponent(key)}\`,
	});
	const video = resolveMediaUrl("clip.mp4");
	const transition = computePublicationTransition("publish", draft, {
		now: new Date("2026-12-02T00:00:00Z"),
	});
	const preview = await renderPreviewHtml(markdown, {
		resolveAssetUrl: (key) => \`/api/assets/draft?key=\${encodeURIComponent(key)}\`,
	});
	return { draft, pub, page, thumb, video, transition, preview, remarkObsidian, createUnifiedExternalLinks };
}

(globalThis as { __verifyConsumer?: typeof verifyConsumer }).__verifyConsumer = verifyConsumer;
`,
  );

  writeFileSync(
    join(workspaceDir, "src", "entry-node.ts"),
    `import {
	assertSafePublicUrl,
	createNodeUnifiedEmbedLinks,
	createSafeDispatcher,
	fetchOembedHtml,
	fetchOGP,
	hasOembedBlockquote,
	isPrivateOrReservedIp,
	normalizeFaviconUrl,
	sanitizeOembedHtml,
} from "@suzuuuuu09/portfolio-core/node";

export function verifyNodeConsumerTypes() {
	const url = assertSafePublicUrl("https://example.com/post");
	const dispatcher = createSafeDispatcher();
	const favicon = normalizeFaviconUrl(url.href, "/favicon.ico");
	const blockedIp = isPrivateOrReservedIp("127.0.0.1");
	const plugin = createNodeUnifiedEmbedLinks();
	const iframe = sanitizeOembedHtml(
		'<iframe src="https://www.youtube.com/embed/abc"></iframe>',
		["www.youtube.com"],
	);
	const hasQuote = hasOembedBlockquote("<blockquote>quote</blockquote>");
	return {
		url,
		dispatcher,
		favicon,
		blockedIp,
		plugin,
		iframe,
		hasQuote,
		fetchOembedHtml,
		fetchOGP,
	};
}
`,
  );

  writeFileSync(
    join(workspaceDir, "src", "entry-worker.ts"),
    `import { buildThumbnailUrl } from "@suzuuuuu09/portfolio-core/assets";
import {
	computePublicationTransition,
	inspectContentReferences,
} from "@suzuuuuu09/portfolio-core/publication";
import {
	blogDraftFrontmatterSchema,
	fixedPageFrontmatterSchema,
	productPublicationFrontmatterSchema,
} from "@suzuuuuu09/portfolio-core/schema";

export default {
	async fetch(): Promise<Response> {
		const draft = blogDraftFrontmatterSchema.parse({ customTag: "keep" });
		const productOk = productPublicationFrontmatterSchema.safeParse({
			title: "Item",
			slug: "item",
			publishDate: "2026-12-02",
			thumbnail: "cover.webp",
		}).success;
		const fixedOk = fixedPageFrontmatterSchema.safeParse({}).success;
		const transition = computePublicationTransition("publish", draft);
		const url = buildThumbnailUrl("cover.webp", {
			resolveAssetUrl: (key) => \`/api/assets/draft?key=\${encodeURIComponent(key)}\`,
		});
		const refs = inspectContentReferences({
			collection: "blog",
			filePath: "blog/a.md",
			body: "[[unknown]]",
			entries: [],
		});
		return Response.json({ productOk, fixedOk, transition, url, refs });
	},
};
`,
  );

  writeFileSync(
    join(workspaceDir, "index.html"),
    `<!doctype html>
<html>
  <body>
    <article class="markdown-content"></article>
    <script type="module" src="/src/entry-browser.ts"></script>
  </body>
</html>
`,
  );

  writeFileSync(
    join(workspaceDir, "vite.browser.config.ts"),
    `import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [tailwindcss()],
	build: {
		outDir: "dist-browser",
	},
});
`,
  );

  writeFileSync(
    join(workspaceDir, "vite.worker.config.ts"),
    `import { defineConfig } from "vite-plus";

export default defineConfig({
	resolve: {
		conditions: ["workerd", "worker", "browser", "module", "default"],
	},
	ssr: {
		noExternal: true,
		target: "webworker",
		resolve: {
			conditions: ["workerd", "worker", "browser", "module", "default"],
		},
	},
	build: {
		outDir: "dist-worker",
		ssr: "src/entry-worker.ts",
	},
});
`,
  );

  writeFileSync(
    join(workspaceDir, "verify-runtime.mjs"),
    `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { buildThumbnailUrl } from "@suzuuuuu09/portfolio-core/assets";
import { renderPreviewHtml } from "@suzuuuuu09/portfolio-core/browser";
import {
	assertSafePublicUrl,
	normalizeFaviconUrl,
} from "@suzuuuuu09/portfolio-core/node";
import {
	computePublicationTransition,
	inspectContentReferences,
	parseMediaReferences,
} from "@suzuuuuu09/portfolio-core/publication";
import {
	blogDraftFrontmatterSchema,
	blogPublicationFrontmatterSchema,
	fixedPageFrontmatterSchema,
} from "@suzuuuuu09/portfolio-core/schema";

const pkgJson = JSON.parse(
	readFileSync("./node_modules/@suzuuuuu09/portfolio-core/package.json", "utf8"),
);
assert.equal(pkgJson.license, "Apache-2.0");
const licenseText = readFileSync(
	"./node_modules/@suzuuuuu09/portfolio-core/LICENSE",
	"utf8",
);
assert.match(licenseText, /Apache License/);

const draft = blogDraftFrontmatterSchema.parse({ title: "", customField: "preserve" });
assert.equal(draft.customField, "preserve");
assert.equal(
	blogPublicationFrontmatterSchema.safeParse({ title: "NoDate", slug: "nodate" }).success,
	false,
);
assert.equal(fixedPageFrontmatterSchema.safeParse({}).success, true);

const transitioned = computePublicationTransition(
	"publish",
	{ isPublish: false, customNote: "keep" },
	{ now: new Date("2026-12-02T00:05:00Z") },
);
assert.equal(transitioned.ok, true);
assert.equal(transitioned.frontmatter.isPublish, true);
assert.equal(transitioned.frontmatter.publishedOnce, true);
assert.equal(transitioned.frontmatter.publishDate, "2026-12-02T09:05+09:00");
assert.equal(transitioned.frontmatter.customNote, "keep");

const unpublished = computePublicationTransition(
	"unpublish",
	transitioned.frontmatter,
	{ now: new Date("2026-12-03T00:00:00Z") },
);
assert.equal(unpublished.ok, true);
assert.equal(unpublished.frontmatter.isPublish, false);
assert.equal(unpublished.frontmatter.publishedOnce, true);
assert.equal(unpublished.frontmatter.publishDate, "2026-12-02T09:05+09:00");

const republished = computePublicationTransition(
	"publish",
	unpublished.frontmatter,
	{ now: new Date("2026-12-04T00:00:00Z") },
);
assert.equal(republished.ok, true);
assert.equal(republished.frontmatter.isPublish, true);
assert.equal(republished.frontmatter.publishedOnce, true);
assert.equal(republished.frontmatter.publishDate, "2026-12-02T09:05+09:00");

assert.deepEqual(parseMediaReferences("![[draft.webp|320]]"), ["draft.webp"]);
assert.equal(
	buildThumbnailUrl("![[draft.webp]]", {
		resolveAssetUrl: (key) => \`/api/assets/draft?key=\${encodeURIComponent(key)}\`,
	}),
	"/api/assets/draft?key=assets%2Fdraft.webp",
);
assert.equal(
	inspectContentReferences({
		collection: "blog",
		filePath: "blog/a.md",
		body: "[[missing]]",
		entries: [],
	})[0]?.code,
	"reference.unresolved",
);

const require = createRequire(import.meta.url);
const cjsPublication = require("@suzuuuuu09/portfolio-core/publication");
assert.equal(typeof cjsPublication.getCollectionFrontmatterIssues, "function");

assert.equal(
	normalizeFaviconUrl("https://example.com/post", "/favicon.ico"),
	"https://example.com/favicon.ico",
);
assert.throws(() => assertSafePublicUrl("http://127.0.0.1/secret"));

const originalFetch = globalThis.fetch;
globalThis.fetch = async () => {
	throw new Error("Unexpected network fetch in browser preview");
};
try {
	await assert.rejects(
		async () => renderPreviewHtml("# x"),
		/requires options\\.resolveAssetUrl or a non-empty options\\.assetBaseUrl/,
	);
	await assert.rejects(
		async () => renderPreviewHtml("![[draft.webp]]", { assetBaseUrl: "   " }),
		/requires options\\.resolveAssetUrl or a non-empty options\\.assetBaseUrl/,
	);
	const { html, hasMath } = await renderPreviewHtml(
		"# Hi\\n\\n==Mark== %%hide%% $E=mc^2$\\n\\n![[img.webp]]\\n\\n[YT](https://www.youtube.com/watch?v=abc)\\n\\n<script>alert(1)</script><iframe src=\\"https://evil.example\\"></iframe><object data=\\"https://evil.example\\"></object><embed src=\\"https://evil.example\\" /><img src=x onerror=alert(2)><a href=\\"javascript:alert(1)\\">bad</a><noscript><p title=\\"</noscript><img src=x onerror=alert(3)>\\"></noscript><template><img src=x onerror=alert(6)></template><base href=\\"https://attacker.example/\\"><style>@import url(\\"https://attacker.example/leak.css\\");</style><textarea><p title=\\"</textarea><img src=x onerror=alert(4)>\\"></textarea><link rel=\\"stylesheet\\" href=\\"https://attacker.example/leak.css\\"><meta http-equiv=\\"refresh\\" content=\\"0;url=javascript:alert(1)\\"><svg><a href=\\"https://example.com\\"><set attributeName=\\"href\\" to=\\"javascript:alert(5)\\" /></a></svg>![Remote](https://attacker.example/tracker.png)",
		{
			resolveAssetUrl: (key) => \`/api/assets/draft?key=\${encodeURIComponent(key)}\`,
		},
	);
	assert.equal(hasMath, true);
	assert.match(html, /src="\\/api\\/assets\\/draft\\?key=assets%2Fimg\\.webp"/);
	assert.doesNotMatch(html, /<script/i);
	assert.doesNotMatch(html, /<iframe/i);
	assert.doesNotMatch(html, /<object/i);
	assert.doesNotMatch(html, /<embed/i);
	assert.doesNotMatch(html, /<noscript/i);
	assert.doesNotMatch(html, /<\\/noscript/i);
	assert.doesNotMatch(html, /<template\\b/i);
	assert.doesNotMatch(html, /<base\\b/i);
	assert.doesNotMatch(html, /<style\\b/i);
	assert.doesNotMatch(html, /<textarea\\b/i);
	assert.doesNotMatch(html, /<link\\b/i);
	assert.doesNotMatch(html, /<meta\\b/i);
	assert.doesNotMatch(html, /<set\\b/i);
	assert.doesNotMatch(html, /attacker\\.example/i);
	assert.doesNotMatch(html, /onerror=/i);
	assert.doesNotMatch(html, /javascript:/i);
} finally {
	globalThis.fetch = originalFetch;
}
console.log("Runtime verification passed.");
`,
  );

  execFileSync("pnpm", ["install", "--prefer-offline"], {
    cwd: workspaceDir,
    stdio: "inherit",
    shell: process.platform === "win32",
  });

  execFileSync("pnpm", ["exec", "tsc", "-p", "tsconfig.json"], {
    cwd: workspaceDir,
    stdio: "inherit",
    shell: process.platform === "win32",
  });

  execFileSync(process.execPath, ["verify-runtime.mjs"], {
    cwd: workspaceDir,
    stdio: "inherit",
  });

  execFileSync("pnpm", ["exec", "vp", "build", "--config", "vite.browser.config.ts"], {
    cwd: workspaceDir,
    stdio: "inherit",
    shell: process.platform === "win32",
  });

  const browserFiles = listFilesRecursive(join(workspaceDir, "dist-browser"));
  const browserJsFiles = browserFiles.filter((f) => f.endsWith(".js"));
  const browserCssFiles = browserFiles.filter((f) => f.endsWith(".css"));
  assert.ok(browserJsFiles.length > 0, "Expected browser JS bundle");
  assert.ok(browserCssFiles.length > 0, "Expected browser CSS bundle");

  const assertCleanBundle = (files, label) => {
    const forbiddenPatterns = [
      /["'`]node:[a-z0-9/_-]+["'`]/,
      /\bprocess\.env\b/,
      /open-graph-scraper/,
      /\bundici\b/,
      /@mixmark-io\/domino/,
      /satteri-autolink-headings|satteri-external-links|satteri-katex|satteri-slug|@bruits\/satteri/,
    ];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      for (const forbidden of forbiddenPatterns) {
        assert.doesNotMatch(content, forbidden, `${label} ${file} leaked ${forbidden}`);
      }
    }
  };

  assertCleanBundle(browserJsFiles, "Browser bundle");

  const combinedBrowserCss = browserCssFiles.map((f) => readFileSync(f, "utf8")).join("\n");
  assert.match(combinedBrowserCss, /\.markdown-content\b/);
  assert.match(combinedBrowserCss, /\[data-theme=(["']?)dark\1\]/);
  assert.match(combinedBrowserCss, /\.dark\b/);
  assert.match(combinedBrowserCss, /\[data-callout\]/);
  assert.match(combinedBrowserCss, /\.link-card\b/);

  execFileSync("pnpm", ["exec", "vp", "build", "--config", "vite.worker.config.ts"], {
    cwd: workspaceDir,
    stdio: "inherit",
    shell: process.platform === "win32",
  });

  const workerJsFiles = listFilesRecursive(join(workspaceDir, "dist-worker")).filter(
    (f) => f.endsWith(".js") || f.endsWith(".mjs"),
  );
  assert.ok(workerJsFiles.length > 0, "Expected Worker JS bundle");
  assertCleanBundle(workerJsFiles, "Worker bundle");

  // No nodejs_compat flag: the Workers-facing subpaths must run on plain workerd.
  // Run from a child process so Miniflare is resolved from the temporary consumer workspace.
  writeFileSync(
    join(workspaceDir, "verify-workerd.mjs"),
    `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";

const mf = new Miniflare({
	workers: [
		{
			config: {
				name: "portfolio-core-smoke",
				compatibilityDate: "2026-02-24",
				manifest: {
					mainModule: "entry-worker.js",
					modules: {
						"entry-worker.js": {
							type: "esm",
							contents: readFileSync("dist-worker/entry-worker.js", "utf8"),
						},
					},
				},
			},
		},
	],
});
try {
	const res = await mf.dispatchFetch("http://localhost/");
	assert.equal(res.status, 200);
	const body = await res.json();
	assert.equal(body.productOk, true);
	assert.equal(body.fixedOk, true);
	assert.equal(body.transition?.ok, true);
	assert.equal(body.url, "/api/assets/draft?key=assets%2Fcover.webp");
	assert.equal(body.refs?.[0]?.code, "reference.unresolved");
} finally {
	await mf.dispose();
}
console.log("workerd runtime smoke passed.");
`,
  );

  execFileSync(process.execPath, ["verify-workerd.mjs"], {
    cwd: workspaceDir,
    stdio: "inherit",
  });

  console.log(
    `verify-portfolio-core passed: ${tarList.length} tarball files, tsc strict, runtime, Vite+ browser + Tailwind v4 CSS, and Workers-targeted bundle + local workerd (Miniflare) smoke verified.`,
  );
} finally {
  rmSync(workspaceDir, { recursive: true, force: true });
}
