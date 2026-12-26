import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet } from "jose";
import { beforeAll } from "vite-plus/test";
import type { AccessAuthConfig } from "../src/server/auth/access-jwt";

export const TEST_ISSUER = "https://example-team.cloudflareaccess.com";
export const TEST_WEB_AUD = "web-aud-123";
export const TEST_CLI_AUD = "cli-aud-456";
export const TEST_EMAIL = "owner@example.com";
export const TEST_WEB_HOST = "cms.suzuuuuu09.com";
export const TEST_CLI_HOST = "cms-cli.suzuuuuu09.com";
export const TEST_WEB_ORIGIN = `https://${TEST_WEB_HOST}`;

const TEST_KID = "test-key-1";

export interface SignAccessJwtOptions {
  privateKey?: CryptoKey;
  alg?: "ES256" | "RS256";
  issuer?: string;
  aud?: string | string[];
  email?: string;
  expiresIn?: string;
}

export interface TestAuthOptions {
  issuer?: string;
  webAud?: string;
  cliAud?: string;
  email?: string;
  webOrigin?: string;
  webHost?: string;
  cliHost?: string;
}

export interface TestAuth {
  readonly authConfig: AccessAuthConfig;
  readonly otherPrivateKey: CryptoKey;
  signAccessJwt(aud: string): Promise<string>;
  signAccessJwt(options: SignAccessJwtOptions): Promise<string>;
}

// Registers its own beforeAll (mirroring editor-harness's afterEach) so a
// test file only declares the constants it overrides; the returned context
// is populated once that hook runs.
export function useTestAuth(overrides: TestAuthOptions = {}): TestAuth {
  const issuer = overrides.issuer ?? TEST_ISSUER;
  const webAud = overrides.webAud ?? TEST_WEB_AUD;
  const cliAud = overrides.cliAud ?? TEST_CLI_AUD;
  const email = overrides.email ?? TEST_EMAIL;
  const webHost = overrides.webHost ?? TEST_WEB_HOST;
  const cliHost = overrides.cliHost ?? TEST_CLI_HOST;
  const webOrigin = overrides.webOrigin ?? `https://${webHost}`;

  let signingPrivateKey: CryptoKey | undefined;
  let otherPrivateKey: CryptoKey | undefined;
  let authConfig: AccessAuthConfig | undefined;

  beforeAll(async () => {
    const primary = await generateKeyPair("ES256", { extractable: true });
    const secondary = await generateKeyPair("ES256", { extractable: true });
    signingPrivateKey = primary.privateKey;
    otherPrivateKey = secondary.privateKey;

    const publicJwk = await exportJWK(primary.publicKey);
    publicJwk.kid = TEST_KID;
    publicJwk.alg = "ES256";
    publicJwk.use = "sig";

    const jwks: JSONWebKeySet = { keys: [publicJwk] };
    authConfig = {
      issuer,
      webAud,
      cliAud,
      allowedEmail: email,
      webOrigin,
      webAllowedHost: webHost,
      cliAllowedHost: cliHost,
      jwks: { kind: "local", jwks },
    };
  });

  async function signAccessJwt(audOrOptions: string | SignAccessJwtOptions): Promise<string> {
    if (!signingPrivateKey) {
      throw new Error("signAccessJwt called before the useTestAuth beforeAll hook ran");
    }

    const options = typeof audOrOptions === "string" ? { aud: audOrOptions, email } : audOrOptions;
    const builder = new SignJWT(options.email !== undefined ? { email: options.email } : {})
      .setProtectedHeader({ alg: options.alg ?? "ES256", kid: TEST_KID, typ: "JWT" })
      .setIssuer(options.issuer ?? issuer)
      .setIssuedAt()
      .setExpirationTime(options.expiresIn ?? "1h");

    if (options.aud !== undefined) {
      builder.setAudience(options.aud);
    }

    return builder.sign(options.privateKey ?? signingPrivateKey);
  }

  return {
    get authConfig() {
      if (!authConfig) {
        throw new Error("authConfig accessed before the useTestAuth beforeAll hook ran");
      }
      return authConfig;
    },
    get otherPrivateKey() {
      if (!otherPrivateKey) {
        throw new Error("otherPrivateKey accessed before the useTestAuth beforeAll hook ran");
      }
      return otherPrivateKey;
    },
    signAccessJwt,
  };
}
