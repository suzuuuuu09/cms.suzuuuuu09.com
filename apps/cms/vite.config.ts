import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { voidReact } from "@void/react/plugin";
import { defineConfig, type Plugin } from "vite-plus";
import { voidPlugin } from "void";

const DEV_KEY_FILE = resolve(import.meta.dirname, "../../.dev-keys/dev-auth.jwk.json");

interface LocalDevKeyFile {
  issuer: string;
  webAud: string;
  allowedEmail: string;
  privateJwk: Record<string, unknown>;
}

function localDevAuthSessionPlugin(): Plugin {
  return {
    name: "cms:local-dev-auth-session",
    apply(_config, env) {
      return env.command === "serve" && !env.isPreview;
    },
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const urlPath = req.url?.split("?")[0];
        if (urlPath === "/__dev/login" && req.method === "GET") {
          if (!existsSync(DEV_KEY_FILE)) {
            res.statusCode = 500;
            res.setHeader("Content-Type", "text/plain; charset=utf-8");
            res.end("Local dev keys are missing. Run `pnpm dev:setup-auth` from the repo root.");
            return;
          }
          try {
            const { importJWK, SignJWT } = await import("jose");
            const keyData = JSON.parse(readFileSync(DEV_KEY_FILE, "utf8")) as LocalDevKeyFile;
            const signingKey = await importJWK(keyData.privateJwk, "ES256");
            const jwt = await new SignJWT({
              email: keyData.allowedEmail,
            })
              .setProtectedHeader({
                alg: "ES256",
                kid: String(keyData.privateJwk.kid ?? "local-dev-1"),
                typ: "JWT",
              })
              .setIssuer(keyData.issuer)
              .setAudience(keyData.webAud)
              .setSubject(keyData.allowedEmail)
              .setIssuedAt()
              .setExpirationTime("1h")
              .sign(signingKey);

            res.statusCode = 302;
            res.setHeader("Set-Cookie", `CF_Authorization=${jwt}; Path=/; HttpOnly; SameSite=Lax`);
            res.setHeader("Location", "/");
            res.end();
          } catch (error) {
            res.statusCode = 500;
            res.setHeader("Content-Type", "text/plain; charset=utf-8");
            res.end(
              `Failed to mint local dev JWT: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          return;
        }

        if (urlPath === "/__dev/logout" && req.method === "POST") {
          res.statusCode = 204;
          res.setHeader(
            "Set-Cookie",
            "CF_Authorization=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax",
          );
          res.end();
          return;
        }

        next();
      });
    },
  };
}

export default defineConfig({
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          // CodeMirror and its Markdown/HTML/CSS/JS grammars push the editor page
          // past the 500 kB warning. Splitting them out keeps the default warning
          // limit meaningful for every other chunk instead of raising it app-wide.
          // Split by package, not by `maxSize`: splitting by size puts modules that need
          // each other at load time into chunks that import each other, and the page
          // then crashes. @lezer never imports @codemirror, so this split has no cycle.
          groups: [
            { name: "lezer", test: /node_modules[\\/]@lezer[\\/]/, priority: 1 },
            { name: "codemirror", test: /node_modules[\\/]@codemirror[\\/]/ },
          ],
        },
      },
    },
  },
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "src"),
    },
  },
  plugins: [tailwindcss(), voidPlugin(), voidReact(), localDevAuthSessionPlugin()],
});
