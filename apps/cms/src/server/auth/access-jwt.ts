import { CmsApiHttpError, type CmsActorType } from "@cms/api-contract/schemas";
import type { CmsApiAuthHooks, CmsApiEnv, CmsApiPrincipal } from "@cms/api-contract/server";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { createLocalJWKSet, createRemoteJWKSet, jwtVerify, type JSONWebKeySet } from "jose";

export type AccessJwksConfig =
  | { kind: "remote"; jwksUrl: string }
  | { kind: "local"; jwks: JSONWebKeySet };

export interface AccessAuthConfig {
  issuer: string;
  webAud: string;
  cliAud: string;
  allowedEmail: string;
  webOrigin: string;
  webAllowedHost?: string;
  cliAllowedHost?: string;
  jwks: AccessJwksConfig;
}

export type AccessAuthConfigResolver = (c: Context<CmsApiEnv>) => AccessAuthConfig;

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const ALLOWED_JWT_ALGS = ["RS256", "ES256"];
const remoteJwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function getNonEmptyString(env: Record<string, unknown>, key: string): string | undefined {
  const value = env[key];
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeHttpOrigin(raw: string, keyName: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CmsApiHttpError(
      500,
      "AUTH_CONFIG_INVALID",
      `${keyName} must be a valid HTTP(S) origin.`,
    );
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    throw new CmsApiHttpError(
      500,
      "AUTH_CONFIG_INVALID",
      `${keyName} must be an HTTP(S) origin without path, query, or fragment.`,
    );
  }
  return parsed.origin;
}

function normalizeTeamDomainOrigin(raw: string): string {
  const withScheme =
    raw.startsWith("https://") || raw.startsWith("http://") ? raw : `https://${raw}`;
  return normalizeHttpOrigin(withScheme, "CF_ACCESS_TEAM_DOMAIN");
}

function parseLocalJwks(raw: string): JSONWebKeySet {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CmsApiHttpError(500, "AUTH_CONFIG_INVALID", "CF_ACCESS_JWKS_JSON is not valid JSON.");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("keys" in parsed) ||
    !Array.isArray(parsed.keys) ||
    parsed.keys.length === 0
  ) {
    throw new CmsApiHttpError(
      500,
      "AUTH_CONFIG_INVALID",
      "CF_ACCESS_JWKS_JSON must be a JSON Web Key Set with a non-empty keys array.",
    );
  }
  return parsed as JSONWebKeySet;
}

/**
 * Loads and strictly validates Cloudflare Access auth configuration from Worker env.
 * Fails closed (`500 AUTH_CONFIG_INVALID`) on missing, partial, or ambiguous settings.
 */
export function loadAccessAuthConfigFromEnv(env: Record<string, unknown>): AccessAuthConfig {
  const webAud = getNonEmptyString(env, "WEB_ACCESS_AUD");
  const cliAud = getNonEmptyString(env, "CLI_ACCESS_AUD");
  const allowedEmail = getNonEmptyString(env, "ALLOWED_EMAIL");
  const rawWebOrigin = getNonEmptyString(env, "WEB_ORIGIN");

  if (!webAud || !cliAud || !allowedEmail || !rawWebOrigin) {
    throw new CmsApiHttpError(
      500,
      "AUTH_CONFIG_INVALID",
      "Authentication configuration is incomplete.",
      {
        hint: "Configure WEB_ACCESS_AUD, CLI_ACCESS_AUD, ALLOWED_EMAIL, WEB_ORIGIN, and JWKS settings.",
      },
    );
  }

  if (webAud === cliAud) {
    throw new CmsApiHttpError(
      500,
      "AUTH_CONFIG_INVALID",
      "WEB_ACCESS_AUD and CLI_ACCESS_AUD must be distinct.",
    );
  }

  const webOrigin = normalizeHttpOrigin(rawWebOrigin, "WEB_ORIGIN");

  const rawWebHost = getNonEmptyString(env, "WEB_ALLOWED_HOST");
  const rawCliHost = getNonEmptyString(env, "CLI_ALLOWED_HOST");
  if (!rawWebHost || !rawCliHost) {
    if (rawWebHost || rawCliHost || !import.meta.env.DEV) {
      throw new CmsApiHttpError(
        500,
        "AUTH_CONFIG_INVALID",
        "WEB_ALLOWED_HOST and CLI_ALLOWED_HOST must both be configured. Only local development may omit both.",
      );
    }
  }
  const webAllowedHost = rawWebHost?.toLowerCase();
  const cliAllowedHost = rawCliHost?.toLowerCase();
  if (webAllowedHost && cliAllowedHost && webAllowedHost === cliAllowedHost) {
    throw new CmsApiHttpError(
      500,
      "AUTH_CONFIG_INVALID",
      "WEB_ALLOWED_HOST and CLI_ALLOWED_HOST must be distinct.",
    );
  }

  const teamDomain = getNonEmptyString(env, "CF_ACCESS_TEAM_DOMAIN");
  const localJwksRaw = getNonEmptyString(env, "CF_ACCESS_JWKS_JSON");
  const explicitIssuer = getNonEmptyString(env, "CF_ACCESS_ISSUER");

  if (teamDomain && localJwksRaw) {
    throw new CmsApiHttpError(
      500,
      "AUTH_CONFIG_INVALID",
      "CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_JWKS_JSON cannot be configured simultaneously.",
    );
  }

  if (teamDomain) {
    const teamOrigin = normalizeTeamDomainOrigin(teamDomain);
    return {
      issuer: explicitIssuer ?? teamOrigin,
      webAud,
      cliAud,
      allowedEmail: allowedEmail.toLowerCase(),
      webOrigin,
      webAllowedHost,
      cliAllowedHost,
      jwks: {
        kind: "remote",
        jwksUrl: `${teamOrigin}/cdn-cgi/access/certs`,
      },
    };
  }

  if (localJwksRaw) {
    if (!explicitIssuer) {
      throw new CmsApiHttpError(
        500,
        "AUTH_CONFIG_INVALID",
        "CF_ACCESS_ISSUER is required when using CF_ACCESS_JWKS_JSON.",
      );
    }
    return {
      issuer: explicitIssuer,
      webAud,
      cliAud,
      allowedEmail: allowedEmail.toLowerCase(),
      webOrigin,
      webAllowedHost,
      cliAllowedHost,
      jwks: {
        kind: "local",
        jwks: parseLocalJwks(localJwksRaw),
      },
    };
  }

  throw new CmsApiHttpError(
    500,
    "AUTH_CONFIG_INVALID",
    "No JWKS source configured. Set CF_ACCESS_TEAM_DOMAIN or CF_ACCESS_JWKS_JSON.",
  );
}

function getKeyResolver(jwksConfig: AccessJwksConfig) {
  if (jwksConfig.kind === "local") {
    return createLocalJWKSet(jwksConfig.jwks);
  }
  let cached = remoteJwksCache.get(jwksConfig.jwksUrl);
  if (!cached) {
    cached = createRemoteJWKSet(new URL(jwksConfig.jwksUrl));
    remoteJwksCache.set(jwksConfig.jwksUrl, cached);
  }
  return cached;
}

function extractAccessToken(c: Context<CmsApiEnv>): {
  token: string;
  source: "header" | "cookie";
} | null {
  const headerToken = c.req.header("cf-access-jwt-assertion")?.trim();
  if (headerToken) {
    return { token: headerToken, source: "header" };
  }
  const cookieToken = getCookie(c, "CF_Authorization")?.trim();
  if (cookieToken) {
    return { token: cookieToken, source: "cookie" };
  }
  return null;
}

function resolveRequestHost(c: Context<CmsApiEnv>): string {
  const hostHeader = c.req.header("host")?.trim();
  if (hostHeader) {
    return hostHeader.toLowerCase();
  }
  return new URL(c.req.url).host.toLowerCase();
}

function classifyAudience(
  audClaim: string | string[] | undefined,
  config: AccessAuthConfig,
): { actor: CmsActorType; aud: string } | null {
  const audList = Array.isArray(audClaim)
    ? audClaim
    : typeof audClaim === "string"
      ? [audClaim]
      : [];
  const hasWeb = audList.includes(config.webAud);
  const hasCli = audList.includes(config.cliAud);

  if (hasWeb && !hasCli) {
    return { actor: "web", aud: config.webAud };
  }
  if (hasCli && !hasWeb) {
    return { actor: "cli", aud: config.cliAud };
  }
  return null;
}

export function createAccessAuthHooks(resolveConfig: AccessAuthConfigResolver): CmsApiAuthHooks {
  return {
    authenticate: async (c, next) => {
      const config = resolveConfig(c);
      const extracted = extractAccessToken(c);
      if (!extracted) {
        throw new CmsApiHttpError(401, "UNAUTHORIZED", "Authentication credentials are required.", {
          hint: "Authenticate via Cloudflare Access (or run local dev login).",
        });
      }

      const keyResolver = getKeyResolver(config.jwks);
      let payload: Record<string, unknown> & { aud?: string | string[]; email?: unknown };
      try {
        const verified = await jwtVerify(extracted.token, keyResolver, {
          issuer: config.issuer,
          audience: [config.webAud, config.cliAud],
          algorithms: ALLOWED_JWT_ALGS,
        });
        payload = verified.payload;
      } catch {
        throw new CmsApiHttpError(
          401,
          "UNAUTHORIZED",
          "Authentication token is invalid or expired.",
          { hint: "Re-authenticate to obtain a fresh Cloudflare Access token." },
        );
      }

      const classified = classifyAudience(payload.aud, config);
      if (!classified) {
        throw new CmsApiHttpError(
          401,
          "UNAUTHORIZED",
          "Authentication token audience is not valid for this application.",
        );
      }

      const tokenEmail =
        typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
      if (!tokenEmail || tokenEmail !== config.allowedEmail.toLowerCase()) {
        throw new CmsApiHttpError(
          403,
          "FORBIDDEN",
          "Authenticated principal is not authorized for this CMS.",
        );
      }

      // Prevent ambient browser cookies from acting as CLI credentials.
      if (classified.actor === "cli" && extracted.source !== "header") {
        throw new CmsApiHttpError(
          401,
          "UNAUTHORIZED",
          "CLI authentication requires the CF-Access-Jwt-Assertion header.",
          { hint: "Pass the CLI token in CF-Access-Jwt-Assertion rather than a cookie." },
        );
      }

      if (config.webAllowedHost && config.cliAllowedHost) {
        const expectedHost =
          classified.actor === "web" ? config.webAllowedHost : config.cliAllowedHost;
        const requestHost = resolveRequestHost(c);
        if (requestHost !== expectedHost) {
          throw new CmsApiHttpError(
            403,
            "HOST_AUD_MISMATCH",
            "Token audience does not match the target host boundary.",
            {
              hint: "Send Web tokens only to the Web origin and CLI tokens only to the CLI endpoint.",
            },
          );
        }
      }

      const principal: CmsApiPrincipal = {
        actor: classified.actor,
        email: tokenEmail,
        aud: classified.aud,
      };
      c.set("principal", principal);
      await next();
    },

    enforceOrigin: async (c, next) => {
      const principal = c.get("principal") as CmsApiPrincipal | undefined;
      const secFetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();

      if (!MUTATING_METHODS.has(c.req.method.toUpperCase())) {
        // Safe methods can still spend server resources (e.g. fetching an
        // arbitrary URL for link-title) on the strength of the ambient Web
        // cookie, and same-origin GETs carry no Origin header to check.
        // Reject only an explicit cross-site/same-site browser read here;
        // header-less and CLI requests are left to authenticate.
        if (
          principal?.actor === "web" &&
          secFetchSite !== undefined &&
          secFetchSite !== "same-origin" &&
          secFetchSite !== "none"
        ) {
          throw new CmsApiHttpError(
            403,
            "ORIGIN_MISMATCH",
            "Cross-site browser reads are rejected.",
          );
        }

        await next();
        return;
      }

      const config = resolveConfig(c);
      if (!principal) {
        throw new CmsApiHttpError(401, "UNAUTHORIZED", "Authentication principal is missing.");
      }

      const origin = c.req.header("origin")?.trim();

      if (principal.actor === "web") {
        if (!origin || origin !== config.webOrigin) {
          throw new CmsApiHttpError(
            403,
            "ORIGIN_MISMATCH",
            "Request Origin does not match the allowed CMS Web origin.",
          );
        }
        if (secFetchSite !== undefined && secFetchSite !== "same-origin") {
          throw new CmsApiHttpError(
            403,
            "ORIGIN_MISMATCH",
            "Cross-site browser mutations are rejected.",
          );
        }
      } else if (origin) {
        throw new CmsApiHttpError(
          403,
          "ORIGIN_MISMATCH",
          "Browser Origin header is not permitted for CLI mutations.",
        );
      }

      await next();
    },

    requireActor: (allowed) => async (c, next) => {
      const principal = c.get("principal") as CmsApiPrincipal | undefined;
      if (!principal) {
        throw new CmsApiHttpError(401, "UNAUTHORIZED", "Authentication principal is missing.");
      }
      if (!allowed.includes(principal.actor)) {
        if (principal.actor === "cli") {
          throw new CmsApiHttpError(
            403,
            "FORBIDDEN_FOR_CLI",
            "CLI credentials are not permitted to perform this operation.",
            {
              hint: "Use the Web UI to publish, unpublish, delete, rename, discard or restore articles, or to edit the whole frontmatter.",
            },
          );
        }
        throw new CmsApiHttpError(403, "FORBIDDEN", "Actor is not permitted for this operation.");
      }
      await next();
    },
  };
}
