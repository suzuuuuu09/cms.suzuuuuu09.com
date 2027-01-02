import type {
  ArticleSyncState,
  CmsActorType,
  LifecycleSummary,
  VersionSummary,
} from "@cms/api-contract/schemas";
import type { FileAtCommit } from "./github/gateway";

export const MAIN_REF = "refs/heads/main";
export const DRAFT_REVISION_PREFIX = "v1:d:";

export function draftRevision(id: string): string {
  return `${DRAFT_REVISION_PREFIX}${id}`;
}

export interface DraftRecord {
  id: string;
  text: string;
  revision: string;
  lifecycleId: string | null;
  updatedAt: string;
  updatedBy: CmsActorType;
}

export interface DraftEdit {
  subject: string;
  actor: CmsActorType;
  text: string;
  restoredFrom?: string;
  autosave?: boolean;
}

export interface VersionRecord extends VersionSummary {
  text: string;
}

export interface MainRead {
  mainOid: string;
  read: FileAtCommit | undefined;
}

export interface DraftPublishInput {
  id: string;
  mainOid: string;
  draft: DraftRecord | undefined;
  subject: string;
  actor: CmsActorType;
  text: string;
  assertStillProtected: () => void;
}

export interface DraftDeleteInput {
  id: string;
  mainOid: string;
  mainText: string;
  draft: DraftRecord | undefined;
  subject: string;
  actor: CmsActorType;
}

export interface DraftStore {
  assertArticleSize(text: string): void;
  readAll(): Promise<DraftRecord[]>;
  readWithMain(id: string): Promise<{ draft: DraftRecord | null; main: MainRead }>;
  readSyncState(): Promise<ArticleSyncState>;
  /** `base.text` is main's whole file before the draft, if there is one. Returns the new revision. */
  open(
    id: string,
    base: { mainOid: string; text: string | undefined },
    edit: DraftEdit,
  ): Promise<string>;
  undoOpen(id: string, revision: string): Promise<void>;
  save(draft: DraftRecord, edit: DraftEdit): Promise<string>;
  /** Returns the closed lifecycle's ID. */
  discard(draft: DraftRecord): Promise<string>;
  /** The last version of each article on neither main nor a draft, as revision `v1:h:<commit>`. */
  readRemoved(existingIds: ReadonlySet<string>): Promise<DraftRecord[]>;
  listHistory(id: string): Promise<LifecycleSummary[]>;
  listVersions(id: string, lifecycleId: string | undefined): Promise<VersionSummary[]>;
  readVersion(id: string, commit: string): Promise<VersionRecord>;
  publish(input: DraftPublishInput): Promise<string>;
  deleteFromMain(input: DraftDeleteInput): Promise<string>;
  updateMain(id: string, mainOid: string, commitOid: string): Promise<void>;
}
