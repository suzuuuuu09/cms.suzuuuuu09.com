// Settings on the dedicated `cms/settings` branch (ADR-066, ADR-073).
// The branch is an orphan: its tree holds only `settings.json`, never articles.
import {
  type CmsSettings,
  CmsApiHttpError,
  cmsSettingsSchema,
  defaultCmsSettings,
  SETTINGS_BRANCH_REF,
  SETTINGS_FILE_PATH,
  type SettingsDocument,
  type UpdateSettingsInput,
} from "@cms/api-contract/schemas";
import { GitHubError, type GitHubGateway } from "./gateway";
import { ZERO_OID } from "./ref-names";

function invalidSettings(message: string): CmsApiHttpError {
  return new CmsApiHttpError(422, "INVALID_SETTINGS", message, {
    hint: "Fix settings.json on the cms/settings branch, or delete the branch to fall back to defaults.",
  });
}

function revisionConflict(latest?: SettingsDocument): CmsApiHttpError {
  return new CmsApiHttpError(409, "REVISION_CONFLICT", "Settings were changed on another device.", {
    hint: "Reload the latest settings before saving again.",
    ...(latest !== undefined ? { details: { latest } } : {}),
  });
}

export interface GitHubSettingsStore {
  getSettings(): Promise<SettingsDocument>;
  updateSettings(input: UpdateSettingsInput): Promise<SettingsDocument>;
}

export function createGitHubSettingsStore(gateway: GitHubGateway): GitHubSettingsStore {
  async function getSettings(): Promise<SettingsDocument> {
    const oid = await gateway.readRef(SETTINGS_BRANCH_REF);
    if (oid === null) {
      return { revision: null, settings: defaultCmsSettings() };
    }

    const [read] = await gateway.readFiles([{ commitOid: oid, path: SETTINGS_FILE_PATH }]);
    if (!read?.file) {
      throw invalidSettings("settings.json is missing on the cms/settings branch.");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(read.file.text);
    } catch {
      throw invalidSettings("settings.json is not valid JSON.");
    }

    const validated = cmsSettingsSchema.safeParse(parsed);
    if (!validated.success) {
      throw invalidSettings("settings.json does not match the supported settings schema.");
    }

    return { revision: oid, settings: validated.data };
  }

  // ADR-066: surface the latest settings so the UI can show the difference
  // and let the user choose. Even an unreadable latest still conflicts.
  async function conflictWithLatest(): Promise<CmsApiHttpError> {
    let latest: SettingsDocument | undefined;
    try {
      latest = await getSettings();
    } catch {
      latest = undefined;
    }
    return revisionConflict(latest);
  }

  async function updateSettings(input: UpdateSettingsInput): Promise<SettingsDocument> {
    const validated = cmsSettingsSchema.safeParse(input.settings);
    if (!validated.success) {
      throw new CmsApiHttpError(400, "VALIDATION_ERROR", "Settings do not match the schema.", {
        hint: "Check the request parameters and payload schema.",
        details: {
          issues: validated.error.issues.map((issue) => ({
            path: issue.path.map(String).join("."),
            message: issue.message,
          })),
        },
      });
    }
    const settings: CmsSettings = validated.data;

    // Check before creating a commit: a revision that does not exist (or a
    // deleted branch) would make createCommit fail upstream, while the mock
    // store answers 409 for any mismatched revision. Match the mock.
    const currentOid = await gateway.readRef(SETTINGS_BRANCH_REF);
    if (currentOid !== input.revision) {
      throw await conflictWithLatest();
    }

    const beforeOid = input.revision ?? ZERO_OID;

    const afterOid = await gateway.createCommit({
      parentOid: input.revision,
      message: "Update CMS settings\n\nCMS-Actor: web",
      files: [{ path: SETTINGS_FILE_PATH, text: `${JSON.stringify(settings, null, 2)}\n` }],
    });

    try {
      await gateway.updateRefs([{ name: SETTINGS_BRANCH_REF, beforeOid, afterOid }]);
    } catch (error) {
      if (!(error instanceof GitHubError) || error.kind !== "rejected") {
        throw error;
      }

      // `rejected` does not say why (ADR-055): only a moved ref is a conflict.
      // An unchanged ref means a rule or transient refusal, not another
      // device's save, so surface it as unavailable (503) instead of 409.
      const currentOidAfterRejection = await gateway.readRef(SETTINGS_BRANCH_REF);
      if (currentOidAfterRejection !== input.revision) {
        throw await conflictWithLatest();
      }
      throw new GitHubError("unavailable", error.message, error.retryAfterSeconds);
    }

    return { revision: afterOid, settings };
  }

  return { getSettings, updateSettings };
}
