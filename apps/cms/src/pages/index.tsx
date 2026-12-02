import { createCmsRpcClient } from "@cms/api-contract/client";
import type { ArticleSummary, HealthData, SessionData } from "@cms/api-contract/schemas";
import { Moon, Plus, RefreshCw, ShieldCheck, Sun, Upload } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

type AuthViewState =
  | { status: "loading" }
  | { status: "unauthenticated"; code: string; message: string }
  | { status: "authenticated"; session: SessionData };

export default function HomePage() {
  const [dark, setDark] = useState(false);
  const [health, setHealth] = useState<HealthData | null>(null);
  const [auth, setAuth] = useState<AuthViewState>({ status: "loading" });
  const [articles, setArticles] = useState<ArticleSummary[]>([]);
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  const client = useMemo(
    () => (typeof window !== "undefined" ? createCmsRpcClient(window.location.origin) : null),
    [],
  );

  const loadState = useCallback(async () => {
    if (!client) {
      return;
    }
    try {
      const healthRes = await client.api.health.$get();
      if (healthRes.ok) {
        const payload = await healthRes.json();
        setHealth(payload.data);
      }
    } catch {
      setHealth(null);
    }

    try {
      const sessionRes = await client.api.session.$get();
      if (!sessionRes.ok) {
        const errorJson = (await sessionRes.json().catch(() => null)) as {
          error?: { code?: string; message?: string };
        } | null;
        setAuth({
          status: "unauthenticated",
          code: errorJson?.error?.code ?? "UNAUTHORIZED",
          message: errorJson?.error?.message ?? "Authentication is required.",
        });
        setArticles([]);
        return;
      }
      const sessionJson = await sessionRes.json();
      setAuth({ status: "authenticated", session: sessionJson.data });

      const listRes = await client.api.articles.$get({ query: {} });
      if (listRes.ok) {
        const listJson = await listRes.json();
        setArticles(listJson.data);
      }
    } catch {
      setAuth({
        status: "unauthenticated",
        code: "NETWORK_ERROR",
        message: "Failed to reach CMS API.",
      });
    }
  }, [client]);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const toggleTheme = () => {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
  };

  const handleCreateDraft = async () => {
    if (!client) {
      return;
    }
    const slug = `sandbox-${Date.now().toString(36)}`;
    const res = await client.api.articles.$post({
      json: {
        type: "blog",
        slug,
        title: `Sandbox ${slug}`,
        tags: ["phase0", "sandbox"],
        body: "# Sandbox Draft\n\nCreated via same-origin Hono RPC.",
      },
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      setActionMessage(err?.error?.message ?? "Failed to create draft.");
      return;
    }
    const created = await res.json();
    setActionMessage(`Created draft: ${created.data.id}`);
    await loadState();
  };

  const handlePublish = async (article: ArticleSummary) => {
    if (!client) {
      return;
    }
    const res = await client.api.articles.publish.$post({
      json: {
        id: article.id,
        revision: article.revision,
      },
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      setActionMessage(err?.error?.message ?? "Publish failed.");
      return;
    }
    const result = await res.json();
    setActionMessage(`Published ${result.data.id} (${result.data.commitSha})`);
    await loadState();
  };

  const handleLogout = async () => {
    await fetch("/__dev/logout", { method: "POST" });
    setActionMessage("Cleared local session cookie.");
    await loadState();
  };

  return (
    <main className="mx-auto flex max-w-4xl flex-col gap-6 px-4 py-8">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-border pb-4">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight">cms.suzuuuuu09.com</h1>
            <Badge variant="secondary">Phase 0 PoC</Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            Void + React + Vite+ + Tailwind CSS v4 + shadcn/ui + Same-Origin Hono RPC
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void loadState()}>
            <RefreshCw className="h-4 w-4" />
            Refresh
          </Button>
          <Button variant="outline" size="icon" onClick={toggleTheme} aria-label="Toggle theme">
            {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </Button>
        </div>
      </header>

      <section className="grid gap-4 sm:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>API Health</CardTitle>
            <CardDescription>Unauthenticated liveness probe at /api/health</CardDescription>
          </CardHeader>
          <CardContent>
            {health ? (
              <div className="flex items-center gap-2 text-sm">
                <Badge>OK</Badge>
                <span>API v{health.apiVersion}</span>
              </div>
            ) : (
              <span className="text-sm text-muted-foreground">Checking...</span>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4" />
              Access Auth Boundary
            </CardTitle>
            <CardDescription>
              Real JWT verification via jose + JWKS (no auth bypass)
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {auth.status === "loading" && (
              <span className="text-sm text-muted-foreground">Verifying session...</span>
            )}
            {auth.status === "unauthenticated" && (
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <Badge variant="destructive">{auth.code}</Badge>
                  <span className="text-sm text-muted-foreground">{auth.message}</span>
                </div>
                {import.meta.env.DEV && (
                  <div>
                    <a
                      href="/__dev/login"
                      className="inline-flex h-8 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90"
                    >
                      Local Dev Login (ES256 Cookie)
                    </a>
                  </div>
                )}
              </div>
            )}
            {auth.status === "authenticated" && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm">
                  <Badge>{auth.session.actor}</Badge>
                  <span>{auth.session.email}</span>
                </div>
                {import.meta.env.DEV && (
                  <Button variant="ghost" size="sm" onClick={() => void handleLogout()}>
                    Logout
                  </Button>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      </section>

      {actionMessage && (
        <div className="rounded-md border border-border bg-muted px-4 py-2 text-sm">
          {actionMessage}
        </div>
      )}

      {auth.status === "authenticated" && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-4">
            <div>
              <CardTitle>Mock Articles (Phase 0 Store)</CardTitle>
              <CardDescription>
                Synthetic fixture entries exercising Hono RPC and Web-only publish checks
              </CardDescription>
            </div>
            <Button size="sm" onClick={() => void handleCreateDraft()}>
              <Plus className="h-4 w-4" />
              New Sandbox Draft
            </Button>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {articles.map((article) => (
              <div
                key={article.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border p-3"
              >
                <div className="flex flex-col gap-1">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{article.title}</span>
                    <Badge variant="outline">{article.type}</Badge>
                    <Badge variant={article.status === "published" ? "default" : "secondary"}>
                      {article.status}
                    </Badge>
                  </div>
                  <div className="text-xs text-muted-foreground">
                    ID: <code>{article.id}</code> · Updated by {article.updatedBy}
                  </div>
                </div>
                <Button variant="outline" size="sm" onClick={() => void handlePublish(article)}>
                  <Upload className="h-3.5 w-3.5" />
                  Publish (Web Only)
                </Button>
              </div>
            ))}
          </CardContent>
        </Card>
      )}
    </main>
  );
}
