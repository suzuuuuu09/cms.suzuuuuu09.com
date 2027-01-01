import { createAssetDownloader } from "./asset-download";
import {
  createAssetManager,
  createInMemoryAssetIndex,
  type AssetIndexStore,
  type AssetManagerDeps,
} from "./asset-manager";
import { createAssetUploader, type AssetUploadDeps } from "./asset-upload";
import {
  copyPublicationAssets,
  planPublicationAssets,
  type PublicStorage,
} from "./publication-assets";

export interface AssetStackDeps {
  bucket?: AssetUploadDeps["bucket"];
  publicStorage?: PublicStorage;
  reserveR2Write?: AssetUploadDeps["reserveR2Write"];
  releaseReservedBytes?: AssetUploadDeps["releaseReservedBytes"];
  recordAsset?: AssetUploadDeps["recordAsset"];
  assetIndex?: AssetIndexStore;
  loadArticleFrontmatterRaw: AssetUploadDeps["loadArticleFrontmatterRaw"];
  loadAllArticles: AssetManagerDeps["loadAllArticles"];
  now?: () => number;
  randomSuffix?: AssetUploadDeps["randomSuffix"];
}

export function createAssetStack(deps: AssetStackDeps) {
  const reserveR2Write =
    deps.reserveR2Write ??
    // Fail closed: without a reservation function a configured bucket still stores nothing.
    (async () => {
      throw new Error("No R2 write reservation is configured.");
    });
  const assetIndex = deps.assetIndex ?? createInMemoryAssetIndex();

  const uploadAsset = createAssetUploader({
    bucket: deps.bucket,
    reserveR2Write,
    releaseReservedBytes: deps.releaseReservedBytes,
    recordAsset: deps.recordAsset ?? (async (entry) => assetIndex.record(entry)),
    now: deps.now,
    randomSuffix: deps.randomSuffix,
    loadArticleFrontmatterRaw: deps.loadArticleFrontmatterRaw,
  });

  const getAsset = createAssetDownloader({ bucket: deps.bucket });

  const assetManager = createAssetManager({
    bucket: deps.bucket,
    reserveR2Write,
    assetIndex,
    loadAllArticles: deps.loadAllArticles,
  });

  const recordCopiedAsset = deps.recordAsset ?? (async (entry) => assetIndex.record(entry));
  const planPublication = (keys: readonly string[]) =>
    planPublicationAssets(keys, { draftBucket: deps.bucket, publicStorage: deps.publicStorage });
  const copyPublication = (keys: readonly string[]) =>
    copyPublicationAssets(keys, {
      draftBucket: deps.bucket,
      publicStorage: deps.publicStorage,
      reserveR2Write,
      recordAsset: recordCopiedAsset,
      now: deps.now,
    });

  return {
    uploadAsset,
    getAsset,
    assetManager,
    planPublicationAssets: planPublication,
    copyPublicationAssets: copyPublication,
  };
}
