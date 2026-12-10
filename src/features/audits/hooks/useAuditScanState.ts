import { STORAGE_KEYS } from "@/constants/storage";
import {
  AssetWarehouseStagingItem,
  AuditComparisonAsset,
  AuditComparisonResponse,
  AuditPhase,
  AuditReportAsset,
  AuditReportTone,
  AuditSummary,
  WarehouseTagLocationItem,
  WarehouseTagBaselineItem,
} from "@/features/audits/types/audit";
import { useAuthSession } from "@/features/auth/hooks/useAuthSession";
import { saveAuditReportSession } from "@/features/reports/state/auditReportSessionStore";
import {
  LatestAuditReport,
  LatestAuditReportWarehouseSection,
  setLatestAuditReport,
} from "@/features/reports/state/latestAuditReportStore";
import { apiService } from "@/network/ApiService";
import mqttService, { MqttConnectionStatus } from "@/network/mqttService";
import { storage } from "@/storage/storage";
import { appLogger, useState } from "@/utils/appLogger";
import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  AuditExtraProductDetails,
  AuditReportFields,
  AuditScanItem,
} from "../data/auditScanData";
import { InventoryBarcodeScanDetail } from "../types/inventory";

type StagedAssetLookup = Omit<AssetWarehouseStagingItem, "WareHouseId" | "UserId">;
type WarehouseAuditSelection = {
  id: string;
  name?: string | null;
};

type PausedAuditSnapshot = {
  warehouseId: string;
  sessionId: string;
  machineId?: string | null;
  tagIds: string[];
  stagingList: AssetWarehouseStagingItem[];
  items: AuditScanItem[];
  expectedAssetCount: number;
  updatedAt: string;
  yetToScanItems?: AuditScanItem[];
};

type PendingMissingAuditItem = AuditScanItem & {
  expectedWarehouseId: string;
  expectedWarehouseName?: string;
};

type ResolvedMisplacedAuditItem = AuditScanItem & {
  expectedWarehouseId: string;
  expectedWarehouseName?: string;
  foundWarehouseId: string;
  foundWarehouseName?: string;
};

const INVENTORY_LOOKUP_RETRY_DELAYS_MS = [300, 900, 1800] as const;
const INVENTORY_LOOKUP_CONCURRENCY = 3;

type InventoryLookupQueueJob = {
  tagId: string;
  resolve: (value: InventoryBarcodeScanDetail[]) => void;
  reject: (reason?: unknown) => void;
};

function createAuditSessionId() {
  const randomUuid = globalThis.crypto?.randomUUID?.();

  if (randomUuid) {
    return randomUuid.replace(/-/g, "").slice(0, 8);
  }

  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    .slice(-8);
}

// Extracts a tag id from either plain strings or the nested payloads returned by the scanner stream.
function getTagId(entry: unknown): string | null {
  if (typeof entry === "string") {
    const value = entry.trim();
    return value || null;
  }

  if (!entry || typeof entry !== "object") {
    return null;
  }

  const record = entry as Record<string, unknown>;
  const directTagId = record.TAG_ID;

  if (typeof directTagId === "string" && directTagId.trim()) {
    return directTagId.trim();
  }

  const nestedData = record.DATA;

  if (!nestedData || typeof nestedData !== "object") {
    return null;
  }

  const nestedTagId = (nestedData as Record<string, unknown>).TAG_ID;
  return typeof nestedTagId === "string" && nestedTagId.trim()
    ? nestedTagId.trim()
    : null;
}

function getTagIdsFromPayloadArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((entry) => getTagId(entry))
    .filter((tagId): tagId is string => Boolean(tagId));
}

type MqttTagSnapshot = {
  tagIds: string[];
  replacesCurrentList: boolean;
};

function uniqueTagIds(tagIds: string[]): string[] {
  return Array.from(new Set(tagIds));
}

// Supports both the legacy scanner stream and the newer multi-machine ESP32 payload.
// For ESP32 snapshots, current_tags is authoritative; last_added/last_removed are event metadata.
function getMqttTagSnapshot(payload: unknown): MqttTagSnapshot {
  if (Array.isArray(payload)) {
    return {
      tagIds: uniqueTagIds(getTagIdsFromPayloadArray(payload)),
      replacesCurrentList: true,
    };
  }

  const directTagId = getTagId(payload);

  if (!payload || typeof payload !== "object") {
    return {
      tagIds: directTagId ? [directTagId] : [],
      replacesCurrentList: false,
    };
  }

  const record = payload as Record<string, unknown>;
  const currentTagIds = [
    ...getTagIdsFromPayloadArray(record.current_tags),
    ...getTagIdsFromPayloadArray(record.currentTags),
  ];
  const hasCurrentTagsSnapshot =
    Array.isArray(record.current_tags) || Array.isArray(record.currentTags);

  if (hasCurrentTagsSnapshot) {
    return {
      tagIds: uniqueTagIds(currentTagIds),
      replacesCurrentList: true,
    };
  }

  const tagIds = [
    directTagId,
    ...getTagIdsFromPayloadArray(record.tags),
    ...getTagIdsFromPayloadArray(record.tag_ids),
    ...getTagIdsFromPayloadArray(record.tagIds),
    ...getTagIdsFromPayloadArray(record.last_added),
    ...getTagIdsFromPayloadArray(record.lastAdded),
    ...getTagIdsFromPayloadArray(record.added_tags),
    ...getTagIdsFromPayloadArray(record.addedTags),
  ].filter((tagId): tagId is string => Boolean(tagId));

  return {
    tagIds: uniqueTagIds(tagIds),
    replacesCurrentList: false,
  };
}

// Normalizes mixed API ids into numbers because the staging endpoint expects numeric ids.
function parseNumericId(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

function getTagKey(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  return null;
}

function delay(ms: number) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function searchInventoryBarcodeWithRetry(tagId: string) {
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= INVENTORY_LOOKUP_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      return await apiService.searchInventoryBarcodeScanMode(tagId);
    } catch (error) {
      lastError = error;
      const retryDelay = INVENTORY_LOOKUP_RETRY_DELAYS_MS[attempt];

      if (retryDelay === undefined) {
        break;
      }

      appLogger.warn("AuditScan", "Retrying inventory lookup after failed request.", {
        tagId,
        attempt: attempt + 1,
        retryDelay,
        error,
      });
      await delay(retryDelay);
    }
  }

  throw lastError;
}

// Converts inventory lookup data into the reusable UI item shape shown in the audit results list.
function mapInventoryToAuditItem(
  tagId: string,
  asset: InventoryBarcodeScanDetail | null
): AuditScanItem {
  if (!asset) {
    return {
      id: tagId,
      title: "Unmatched RFID Asset",
      subtitle: `${tagId} - No product association found`,
      tone: "extra",
      icon: "plus-circle",
    };
  }

  const resolvedTagId = getTagKey(asset?.ID ?? asset?.TagId ?? tagId);
  const productId = parseNumericId(asset?.ProductId);
  const isStagingReady = resolvedTagId !== null && productId !== null;

  const productCode = asset.ProductCode?.trim();
  const manufacturer = asset.ManufecturName?.trim();
  const modelNo = asset.ModelNo?.trim();
  const subtitleParts = [
    asset.TagId?.trim() || tagId,
    productCode,
    manufacturer,
    modelNo,
  ].filter(Boolean);
  const baseSubtitle = subtitleParts.join(" - ");

  if (!isStagingReady) {
    return {
      id: asset.TagId?.trim() || tagId,
      title: asset.ProductName?.trim() || "Unmatched RFID Asset",
      subtitle: baseSubtitle
        ? `${baseSubtitle} - No product match for submission`
        : `${asset.TagId?.trim() || tagId} - No product match for submission`,
      tone: "extra",
      icon: "plus-circle",
    };
  }

  return {
    id: asset.TagId?.trim() || tagId,
    title: asset.ProductName?.trim() || "RFID Asset Detected",
    subtitle: baseSubtitle,
    tone: "found",
    icon: "plus-square",
  };
}

function applyWarehouseExpectationToItem(
  item: AuditScanItem,
  expectedTagIds: Set<string>
): AuditScanItem {
  if (item.tone !== "found") {
    return item;
  }

  const itemTagId = getTagKey(item.id);

  if (itemTagId && expectedTagIds.has(itemTagId)) {
    return item;
  }

  return {
    ...item,
    tone: "extra",
    icon: "plus-circle",
    subtitle: item.subtitle
      ? `${item.subtitle} - Found during audit but not expected in this warehouse`
      : `${item.id} - Found during audit but not expected in this warehouse`,
  };
}

// Extracts the scanned RFID tag and product id needed by the warehouse staging API.
// For unmatched tags (no product), includes them with ProductId: 0 so they're tracked as "Extra" in reports.
function mapInventoryToStagedLookup(
  tagId: string,
  asset: InventoryBarcodeScanDetail | null
): StagedAssetLookup | null {
  const resolvedTagId = getTagKey(asset?.TagId ?? tagId);

  // For unmatched assets (no product association), use ProductId: 0
  const productId = asset ? parseNumericId(asset.ProductId) : null;

  if (resolvedTagId === null) {
    return null;
  }

  return {
    TagId: resolvedTagId,
    ProductId: productId ?? 0,
  };
}

// Stores scan lookup data under all relevant tag keys so submit can rebuild the payload reliably.
function registerStagedLookup(
  lookups: Map<string, StagedAssetLookup>,
  lookup: StagedAssetLookup,
  keys: (string | null | undefined)[]
) {
  keys.forEach((key) => {
    if (!key?.trim()) {
      return;
    }

    lookups.set(key.trim(), lookup);
  });

  lookups.set(String(lookup.TagId), lookup);
}

function buildStagingListFromTagIds(
  tagIds: string[],
  stagedLookups: Map<string, StagedAssetLookup>,
  warehouseId: number
): AssetWarehouseStagingItem[] {
  return tagIds.map((tagId) => {
    const stagedLookup = stagedLookups.get(tagId);

    if (stagedLookup) {
      return {
        ...stagedLookup,
        WareHouseId: warehouseId,
      };
    }

    return {
      TagId: tagId,
      ProductId: 0,
      WareHouseId: warehouseId,
    };
  });
}

function getComparisonAssetTagId(
  asset: AuditComparisonAsset,
  fallbackTagId?: string
): string {
  const tagId =
    getTagKey(asset.TagId) ??
    getTagKey(asset.ID) ??
    pickString(asset as Record<string, unknown>, ["TAG_ID", "TagID", "tagId"]);

  return tagId ?? fallbackTagId ?? "UNKNOWN-TAG";
}

// function getComparisonKey(
//   asset: AuditComparisonAsset | StagedAssetLookup,
//   fallbackKey: string
// ): string {
//   const productId =
//     parseNumericId((asset as AuditComparisonAsset).ProductId) ??
//     parseNumericId((asset as AuditComparisonAsset).ProductID) ??
//     parseNumericId((asset as AuditComparisonAsset).productId);

//   // Include WarehouseId in the comparison key to ensure items are only matched within the same warehouse
//   const warehouseId =
//     parseNumericId((asset as AuditComparisonAsset).WarehouseId) ??
//     parseNumericId((asset as AuditComparisonAsset).WareHouseId) ??
//     parseNumericId((asset as AuditComparisonAsset).warehouseId);

//   if (productId !== null && warehouseId !== null) {
//     return `warehouse:${warehouseId}:product:${productId}`;
//   }

//   if (productId !== null) {
//     return `product:${productId}`;
//   }

//   const tagKey =
//     getTagKey((asset as AuditComparisonAsset).TagId) ??
//     getTagKey((asset as AuditComparisonAsset).ID) ??
//     pickString(asset as Record<string, unknown>, ["TAG_ID", "TagID", "tagId"]);

//   if (tagKey) {
//     return `tag:${tagKey}`;
//   }

//   return fallbackKey;
// }

function getComparisonKey(
  asset: AuditComparisonAsset | StagedAssetLookup,
  fallbackKey: string
): string {
  const record = asset as AuditComparisonAsset;
  const tagKey =
    getTagKey(record.TagId) ??
    getTagKey(record.ID) ??
    pickString(record as Record<string, unknown>, [
      "TAG_ID",
      "TagID",
      "tagId",
      "tagid",
      "RFIDTagId",
      "RFIDTagID",
    ]);

  if (tagKey) {
    return `tag:${tagKey}`;
  }

  return fallbackKey;
}

function filterComparisonAssets(value: unknown): AuditComparisonAsset[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.filter(
    (entry): entry is AuditComparisonAsset => !!entry && typeof entry === "object"
  );
}

function pickComparisonArrayEntry(
  response: AuditComparisonResponse,
  keys: string[]
): { key: string; assets: AuditComparisonAsset[] } | null {
  for (const key of keys) {
    const assets = filterComparisonAssets(response[key]);

    if (assets.length > 0) {
      return { key, assets };
    }
  }

  return null;
}

function scoreArrayRole(key: string, role: "scanned" | "warehouse") {
  const normalizedKey = key.toLowerCase();
  const scannedTokens = ["scan", "staging", "staged", "actual", "audit"];
  const warehouseTokens = ["warehouse", "expected", "baseline", "selected"];
  const matches = role === "scanned" ? scannedTokens : warehouseTokens;

  return matches.reduce(
    (score, token) => (normalizedKey.includes(token) ? score + 1 : score),
    0
  );
}

function pickAuditComparisonArrays(response: AuditComparisonResponse): {
  scannedAssets: AuditComparisonAsset[];
  warehouseAssets: AuditComparisonAsset[];
} {
  const explicitScannedEntry = pickComparisonArrayEntry(response, [
    "ScannedAssets",
    "ScannedItems",
    "Scanned",
    "AuditScanData",
    "ActualData",
    "ActualItems",
    "Actual",
    "AuditData",
    "AuditItems",
    "StagedAssets",
    "StagingData",
  ]);
  const explicitWarehouseEntry = pickComparisonArrayEntry(response, [
    "WarehouseAssets",
    "WarehouseItems",
    "WarehouseData",
    "ExpectedAssets",
    "ExpectedItems",
    "Expected",
    "SelectedWarehouseAssets",
    "BaselineAssets",
  ]);

  const arrayEntries = Object.entries(response)
    .map(([key, value]) => ({
      key,
      assets: filterComparisonAssets(value),
    }))
    .filter((entry) => entry.assets.length > 0);

  if (arrayEntries.length === 0) {
    return { scannedAssets: [], warehouseAssets: [] };
  }

  if (explicitScannedEntry && explicitWarehouseEntry) {
    return {
      scannedAssets: explicitScannedEntry.assets,
      warehouseAssets: explicitWarehouseEntry.assets,
    };
  }

  const scoredEntries = arrayEntries.map((entry) => ({
    ...entry,
    scannedScore: scoreArrayRole(entry.key, "scanned"),
    warehouseScore: scoreArrayRole(entry.key, "warehouse"),
  }));

  const warehouseEntry =
    explicitWarehouseEntry ??
    scoredEntries
      .filter((entry) => entry.warehouseScore > 0)
      .sort((left, right) => right.warehouseScore - left.warehouseScore)[0] ??
    (scoredEntries.length > 1 ? scoredEntries[1] : null);
  const scannedEntry =
    explicitScannedEntry ??
    scoredEntries
      .filter((entry) => entry.scannedScore > 0 && entry.key !== warehouseEntry?.key)
      .sort((left, right) => right.scannedScore - left.scannedScore)[0] ??
    scoredEntries.find((entry) => entry.key !== warehouseEntry?.key) ??
    scoredEntries[0];

  return {
    scannedAssets: scannedEntry?.assets ?? [],
    warehouseAssets: warehouseEntry?.assets ?? [],
  };
}

// Merges live MQTT items and manual entries into one deduplicated list for the screen.
function mergeAuditItems(
  manualItems: AuditScanItem[],
  mqttItems: AuditScanItem[]
): AuditScanItem[] {
  const seen = new Set<string>();

  // New manual/camera/gun scans are prepended by scanAssetCode, so keep them
  // ahead of the RFID stream when presenting the combined list.
  return [...manualItems, ...mqttItems].filter((item) => {
    if (seen.has(item.id)) {
      return false;
    }

    seen.add(item.id);
    return true;
  });
}

// Freezes the current list of scanned tags at submit time so later UI changes cannot affect the report request.
function buildSnapshotItems(
  tagIds: string[],
  liveItems: AuditScanItem[]
): AuditScanItem[] {
  const liveItemMap = new Map(liveItems.map((item) => [item.id, item]));
  const orderedIds = Array.from(
    new Set([...liveItems.map((item) => item.id), ...tagIds])
  );

  return orderedIds.map(
    (tagId) => liveItemMap.get(tagId) ?? mapInventoryToAuditItem(tagId, null)
  );
}

// Builds the count cards shown in the audit progress panel from a list of UI items.
function getSummaryFromItems(
  items: AuditScanItem[],
  scannedOverride?: number
): AuditSummary {
  const found = items.filter((item) => item.tone === "found").length;
  const missing = items.filter((item) => item.tone === "missing").length;
  const extra = items.filter((item) => item.tone === "extra").length;

  return {
    found,
    missing,
    extra,
    scanned: scannedOverride ?? items.length,
  };
}

function getLiveSummaryFromItems(
  items: AuditScanItem[],
  expectedCount: number,
  scannedOverride?: number
): AuditSummary {
  const summary = getSummaryFromItems(items, scannedOverride);
  const pending = Math.max(expectedCount - summary.found, 0);

  return {
    ...summary,
    missing: summary.missing,
    pending,
    scanned: summary.found + summary.extra,
    expected: expectedCount,
  };
}

function getPausedAuditStorageKey(userId?: string | null) {
  return `${STORAGE_KEYS.AUDIT_PAUSED_SESSIONS}:${userId?.trim() || "anonymous"}`;
}

async function loadPausedAuditSnapshots(userId?: string | null) {
  return (
    (await storage.getObject<Record<string, PausedAuditSnapshot>>(
      getPausedAuditStorageKey(userId)
    )) ?? {}
  );
}

async function savePausedAuditSnapshot(
  userId: string | null | undefined,
  snapshot: PausedAuditSnapshot
) {
  const snapshots = await loadPausedAuditSnapshots(userId);
  snapshots[snapshot.warehouseId] = snapshot;
  await storage.setObject(getPausedAuditStorageKey(userId), snapshots);
}

async function removePausedAuditSnapshot(
  userId: string | null | undefined,
  warehouseId?: string | null
) {
  if (!warehouseId) {
    return;
  }

  const snapshots = await loadPausedAuditSnapshots(userId);
  delete snapshots[warehouseId];
  await storage.setObject(getPausedAuditStorageKey(userId), snapshots);
}

// Reads the first useful string from backend report objects because those payloads can vary by key name.
function pickString(
  record: Record<string, unknown>,
  keys: string[]
): string | null {
  for (const key of keys) {
    const value = record[key];

    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }

  return null;
}

function getWarehouseLocationTagId(location: WarehouseTagLocationItem): string | null {
  return (
    getTagKey(location.TagId) ??
    getTagKey(location.TAG_ID) ??
    getTagKey(location.TagID) ??
    getTagKey(location.tagId) ??
    getTagKey(location.tagid) ??
    getTagKey(location.RFIDTagId) ??
    getTagKey(location.RFIDTagID) ??
    null
  );
}

function getWarehouseLocationName(location: WarehouseTagLocationItem): string | null {
  return (
    pickString(location, [
      "WareHouseName",
      "WarehouseName",
      "warehouseName",
      "ExpectedWarehouseName",
      "OriginalWarehouseName",
    ]) ??
    null
  );
}

function getWarehouseLocationId(location: WarehouseTagLocationItem): string | null {
  return (
    getTagKey(location.WareHouseId) ??
    getTagKey(location.WareHouseID) ??
    getTagKey(location.WarehouseId) ??
    getTagKey(location.WarehouseID) ??
    getTagKey(location.warehouseId) ??
    getTagKey(location.warehouseid) ??
    getTagKey(location.ExpectedWarehouseId) ??
    getTagKey(location.OriginalWarehouseId) ??
    null
  );
}

function getWarehouseLabel(warehouseId: string, warehouseName?: string | null) {
  return warehouseName?.trim() || `Warehouse ${warehouseId}`;
}

function getStoredWarehouseLabel(
  warehouseId: string | null | undefined,
  labels: Map<string, string>
) {
  if (!warehouseId) {
    return "Selected warehouse";
  }

  return getWarehouseLabel(warehouseId, labels.get(warehouseId));
}

function appendWarehouseOriginSubtitle(
  item: AuditScanItem,
  sourceLabel: string
): AuditScanItem {
  const originMessage = `Found here, expected in ${sourceLabel}`;
  const baseSubtitle = item.subtitle
    .replace(/\s+-\s+Found during audit but not expected in this warehouse/g, "")
    .replace(/\s+-\s+Found during audit but not expected/g, "");

  if (baseSubtitle.includes(originMessage)) {
    return item;
  }

  return {
    ...item,
    subtitle: baseSubtitle ? `${baseSubtitle} - ${originMessage}` : originMessage,
  };
}

function getWarehouseOriginLabelsForTag(
  locations: WarehouseTagLocationItem[],
  currentWarehouseId: string
) {
  const location = locations.find((entry) => {
    const sourceWarehouseId = getWarehouseLocationId(entry);

    return Boolean(sourceWarehouseId && sourceWarehouseId !== currentWarehouseId);
  });

  if (!location) {
    return "";
  }

  const sourceWarehouseId = getWarehouseLocationId(location);

  if (!sourceWarehouseId) {
    return "";
  }

  return getWarehouseLabel(
    sourceWarehouseId,
    getWarehouseLocationName(location)
  );
}

function getWarehouseLocationReportFields(
  locations: WarehouseTagLocationItem[]
): AuditReportFields {
  const location = locations.find(
    (entry) =>
      pickString(entry, ["HSNCode"]) ||
      pickString(entry, ["ProductCode"]) ||
      pickString(entry, ["modelNo_and_catelog"])
  );

  if (!location) {
    return {};
  }

  return {
    hsnCode: pickString(location, ["HSNCode"]) ?? undefined,
    productCode: pickString(location, ["ProductCode"]) ?? undefined,
    modelNoAndCatelog:
      pickString(location, ["modelNo_and_catelog"]) ?? undefined,
  };
}

function buildExtraProductSubtitle(details: AuditExtraProductDetails) {
  return [
    details.TagIdNumber,
    details.ProductCode,
    details.HSNCode ? `HSN ${details.HSNCode}` : null,
    details.ModelNo,
    details.WareHouseName || details.WareHouseId,
  ]
    .filter(Boolean)
    .join(" - ");
}

function applyExtraProductDetails(
  items: AuditScanItem[],
  details: AuditExtraProductDetails
): AuditScanItem[] {
  const tagKey = details.TagIdNumber.trim();

  return items.map((item) => {
    if (item.id !== tagKey) {
      return item;
    }

    return {
      ...item,
      title: details.ProductName.trim() || item.title,
      subtitle: buildExtraProductSubtitle(details) || item.subtitle,
      tone: "extra",
      icon: "plus-circle",
      extraProductDetails: details,
    };
  });
}

function replaceAuditItemByTagId(
  items: AuditScanItem[],
  tagId: string,
  replacement: AuditScanItem
): AuditScanItem[] {
  return items.map((item) => (item.id === tagId ? replacement : item));
}

async function enrichExtraItemsWithWarehouseOrigin(
  items: AuditScanItem[],
  currentWarehouseId: string
): Promise<AuditScanItem[]> {
  const extraItems = items.filter((item) => item.tone === "extra");

  if (extraItems.length === 0) {
    return items;
  }

  try {
    const locations = await apiService.getWarehouseIdAccessByTagId(
      extraItems.map((item) => item.id)
    );
    const locationsByTag = locations.reduce<
      Map<string, WarehouseTagLocationItem[]>
    >((lookup, location) => {
      const tagId = getWarehouseLocationTagId(location);

      if (!tagId) {
        return lookup;
      }

      const existingLocations = lookup.get(tagId) ?? [];
      lookup.set(tagId, [...existingLocations, location]);
      return lookup;
    }, new Map());

    return items.map((item) => {
      if (item.tone !== "extra") {
        return item;
      }

      const matchingLocations =
        locationsByTag.get(item.id) ??
        locationsByTag.get(String(item.id).trim()) ??
        [];
      const sourceLabel = getWarehouseOriginLabelsForTag(
        matchingLocations,
        currentWarehouseId
      );
      const reportFields = getWarehouseLocationReportFields(matchingLocations);
      const enrichedItem = {
        ...item,
        reportFields: {
          ...item.reportFields,
          ...reportFields,
        },
      };

      if (!sourceLabel) {
        return enrichedItem;
      }

      return appendWarehouseOriginSubtitle(enrichedItem, sourceLabel);
    });
  } catch (error) {
    appLogger.warn("AuditScan", "Failed to enrich extra assets with warehouse origin.", {
      currentWarehouseId,
      error,
    });
    return items;
  }
}

// Chooses the most reliable tag id field from a backend report asset and falls back when necessary.
function getReportAssetTagId(
  asset: AuditReportAsset,
  fallbackTagId?: string
): string {
  const assetRecord = asset as Record<string, unknown>;

  return (
    pickString(assetRecord, ["TagId", "TAG_ID", "TagID", "tagId"]) ??
    fallbackTagId ??
    "UNKNOWN-TAG"
  );
}

// Generates a display title for report rows while supporting partial backend payloads.
function getReportAssetTitle(
  asset: AuditReportAsset,
  tone: AuditReportTone,
  tagId: string
): string {
  const assetRecord = asset as Record<string, unknown>;

  return (
    pickString(assetRecord, ["ProductName", "Title", "Name", "ItemName"]) ??
    (tone === "missing"
      ? "Missing Asset"
      : tone === "pending"
        ? "Expected Asset"
      : tone === "extra"
        ? "Extra Asset"
        : `RFID Asset ${tagId}`)
  );
}

// Generates a readable subtitle so missing and extra rows still make sense even with incomplete report data.
function getReportAssetSubtitle(
  asset: AuditReportAsset,
  tone: AuditReportTone,
  tagId: string
): string {
  const assetRecord = asset as Record<string, unknown>;
  const directSubtitle = pickString(assetRecord, [
    "Subtitle",
    "Description",
    "StatusText",
  ]);

  if (directSubtitle) {
    return directSubtitle;
  }

  const subtitleParts = [
    tagId,
    pickString(assetRecord, ["ProductCode"]),
    pickString(assetRecord, ["ManufecturName"]),
    pickString(assetRecord, ["ModelNo"]),
  ].filter(Boolean);

  if (subtitleParts.length > 1) {
    return subtitleParts.join(" - ");
  }

  if (tone === "missing") {
    return `${tagId} - Expected asset not scanned`;
  }

  if (tone === "extra") {
    return `${tagId} - Found during audit but not expected`;
  }

  return `${tagId} - Present in audit`;
}

function getReportAssetFields(asset: AuditReportAsset): AuditReportFields {
  const assetRecord = asset as Record<string, unknown>;

  return {
    hsnCode: pickString(assetRecord, ["HSNCode"]) ?? undefined,
    productCode: pickString(assetRecord, ["ProductCode"]) ?? undefined,
    modelNoAndCatelog:
      pickString(assetRecord, ["modelNo_and_catelog"]) ??
      pickString(assetRecord, ["ModelNo", "ModelNoAndCatelog"]) ??
      undefined,
  };
}

function applyReportFieldsToItem(
  item: AuditScanItem,
  asset: AuditReportAsset
): AuditScanItem {
  return {
    ...item,
    reportFields: {
      ...item.reportFields,
      ...getReportAssetFields(asset),
    },
  };
}

// Converts a backend report asset into the same UI row shape used during live scanning.
function mapReportAssetToAuditItem(
  tone: AuditReportTone,
  asset: AuditReportAsset,
  fallbackTagId?: string
): AuditScanItem {
  const tagId = getReportAssetTagId(asset, fallbackTagId);

  return {
    id: tagId,
    title: getReportAssetTitle(asset, tone, tagId),
    subtitle: getReportAssetSubtitle(asset, tone, tagId),
    tone,
    icon:
      tone === "missing"
        ? "briefcase"
        : tone === "pending"
          ? "briefcase"
        : tone === "extra"
          ? "plus-circle"
          : "plus-square",
    reportFields: getReportAssetFields(asset),
  };
}

function formatAuditObservedAt(date: Date) {
  return date.toLocaleString("en-US", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function mergeAuditSummaries(reports: LatestAuditReport[]): AuditSummary {
  return reports.reduce<AuditSummary>(
    (summary, report) => ({
      found: summary.found + report.summary.found,
      missing: summary.missing + report.summary.missing,
      pending: (summary.pending ?? 0) + (report.summary.pending ?? 0),
      extra: summary.extra + report.summary.extra,
      scanned: summary.scanned + report.summary.scanned,
      expected: (summary.expected ?? 0) + (report.summary.expected ?? 0),
    }),
    { found: 0, missing: 0, pending: 0, extra: 0, scanned: 0, expected: 0 }
  );
}

function buildCombinedWarehouseReport(
  reports: LatestAuditReport[],
  warehouseIds: string[],
  warehouseLabels: Map<string, string>,
  observedAt: string,
  sessionId?: string | null
): LatestAuditReport {
  const locationLabel =
    warehouseIds.length > 1
      ? warehouseIds
          .map((warehouseId) => getStoredWarehouseLabel(warehouseId, warehouseLabels))
          .join(", ")
      : reports[0]?.location ?? "Selected warehouse";
  const referenceIds = reports
    .map((report) => report.referenceId)
    .filter((referenceId): referenceId is string => Boolean(referenceId));
  const warehouseSections: LatestAuditReportWarehouseSection[] = reports.map(
    (report, index) => ({
      warehouseId: warehouseIds[index] ?? null,
      warehouseName: getStoredWarehouseLabel(warehouseIds[index], warehouseLabels),
      referenceId: report.referenceId,
      observedAt: report.observedAt,
      summary: report.summary,
      items: report.items,
    })
  );

  return {
    title:
      warehouseIds.length > 1
        ? "Multi-Warehouse Audit Report"
        : reports[0]?.title ?? "Audit Report",
    location: locationLabel,
    mobileMeta: `${locationLabel} - ${observedAt}`,
    desktopMeta: `${locationLabel} - ${observedAt}`,
    status: "Completed",
    sessionId: sessionId ?? null,
    referenceId: referenceIds.length > 0 ? referenceIds.join(", ") : null,
    observedAt,
    summary: mergeAuditSummaries(reports),
    items: reports.flatMap((report) => report.items),
    warehouseSections,
  };
}

function buildAuditComparisonReport(
  comparisonResponse: AuditComparisonResponse,
  snapshotItems: AuditScanItem[],
  submittedTagIds: string[],
  matchedTagIds: string[],
  stagingList: AssetWarehouseStagingItem[],
  unmatchedTagIds: string[]
): {
  items: AuditScanItem[];
  summary: AuditSummary;
  warehouseCount: number;
} {
  const { scannedAssets, warehouseAssets } = pickAuditComparisonArrays(
    comparisonResponse
  );
  const snapshotMap = new Map(snapshotItems.map((item) => [item.id, item]));
  const comparisonSnapshotMap = new Map<string, AuditScanItem>();

  matchedTagIds.forEach((tagId, index) => {
    const stagingItem = stagingList[index];

    if (!stagingItem) {
      return;
    }

    const snapshotItem =
      snapshotMap.get(tagId) ?? snapshotMap.get(String(stagingItem.TagId));

    if (!snapshotItem) {
      return;
    }

    comparisonSnapshotMap.set(
      getComparisonKey(stagingItem, `submitted-${index}`),
      snapshotItem
    );
  });

  const scannedEntries = scannedAssets.reduce<
    { key: string; asset: AuditComparisonAsset }[]
  >((entries, asset, index) => {
    const key = getComparisonKey(asset, `scanned-${index}`);

    if (entries.some((entry) => entry.key === key)) {
      return entries;
    }

    entries.push({ key, asset });
    return entries;
  }, []);
  const warehouseEntries = warehouseAssets.reduce<
    { key: string; asset: AuditComparisonAsset }[]
  >((entries, asset, index) => {
    const key = getComparisonKey(asset, `warehouse-${index}`);

    if (entries.some((entry) => entry.key === key)) {
      return entries;
    }

    entries.push({ key, asset });
    return entries;
  }, []);
  const scannedByKey = new Map(scannedEntries.map((entry) => [entry.key, entry]));
  const warehouseByKey = new Map(
    warehouseEntries.map((entry) => [entry.key, entry])
  );

  const foundItems = warehouseEntries
    .filter((entry) => scannedByKey.has(entry.key))
    .map((entry) => {
      const snapshotItem = comparisonSnapshotMap.get(entry.key);

      if (snapshotItem) {
        return applyReportFieldsToItem({
          ...snapshotItem,
          tone: "found" as const,
          icon: "plus-square" as const,
        }, scannedByKey.get(entry.key)?.asset ?? entry.asset);
      }

      const scannedAsset = scannedByKey.get(entry.key)?.asset ?? entry.asset;
      return mapReportAssetToAuditItem(
        "found",
        scannedAsset,
        getComparisonAssetTagId(scannedAsset)
      );
    });

  const missingItems = warehouseEntries
    .filter((entry) => !scannedByKey.has(entry.key))
    .map((entry) =>
      mapReportAssetToAuditItem(
        "missing",
        entry.asset,
        getComparisonAssetTagId(entry.asset)
      )
  );

  const extraItems = scannedEntries
    .filter((entry) => !warehouseByKey.has(entry.key))
    .map((entry) => {
      const snapshotItem = comparisonSnapshotMap.get(entry.key);

      if (snapshotItem) {
        return applyReportFieldsToItem({
          ...snapshotItem,
          tone: "extra" as const,
          icon: "plus-circle" as const,
        }, entry.asset);
      }

      return mapReportAssetToAuditItem(
        "extra",
        entry.asset,
        getComparisonAssetTagId(entry.asset)
      );
    });

  const reportItemIds = new Set(
    [...foundItems, ...missingItems, ...extraItems].map((item) => item.id)
  );
  const unmatchedItems = snapshotItems
    .filter((item) => unmatchedTagIds.includes(item.id))
    .filter((item) => !reportItemIds.has(item.id))
    .map((item) => ({
      ...item,
      tone: "extra" as const,
      icon: "plus-circle" as const,
    }));
  const allItems = [
    ...foundItems,
    ...missingItems,
    // ...omittedMissingItems,
    ...extraItems,
    ...unmatchedItems,
  ];

  return {
    items: allItems,
    summary: {
      found: foundItems.length,
      missing: missingItems.length,
      extra: extraItems.length + unmatchedItems.length,
      scanned: submittedTagIds.length,
      expected: warehouseAssets.length,
    },
    warehouseCount: warehouseAssets.length,
  };
}

// Central audit hook that manages the full client-side scan lifecycle from start, to submit, to report view.
export function useAuditScanState() {
  const { user, refreshWarehouseAccess } = useAuthSession();
  const [manualAssetId, setManualAssetId] = useState("");
  const [auditPhase, setAuditPhase] = useState<AuditPhase>("idle");
  const [mqttItems, setMqttItems] = useState<AuditScanItem[]>([]);
  const [manualItems, setManualItems] = useState<AuditScanItem[]>([]);
  const [frozenItems, setFrozenItems] = useState<AuditScanItem[]>([]);
  const [reportItems, setReportItems] = useState<AuditScanItem[]>([]);
  const [submittedTagIds, setSubmittedTagIds] = useState<string[]>([]);
  const [submittedMatchedTagIds, setSubmittedMatchedTagIds] = useState<string[]>(
    []
  );
  const [submittedStagingList, setSubmittedStagingList] = useState<
    AssetWarehouseStagingItem[]
  >([]);
  const [submittedReferenceId, setSubmittedReferenceId] = useState<string | null>(
    null
  );
  const [reportSummary, setReportSummary] = useState<AuditSummary>({
    found: 0,
    missing: 0,
    extra: 0,
    scanned: 0,
  });
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [connectionStatus, setConnectionStatus] =
    useState<MqttConnectionStatus>("idle");
  const [auditWarehouseId, setAuditWarehouseId] = useState<string | null>(null);
  const [auditWarehouseIds, setAuditWarehouseIds] = useState<string[]>([]);
  const [auditMqttTopic, setAuditMqttTopic] = useState<string | null>(null);
  const [auditMqttMachineId, setAuditMqttMachineId] = useState<string | null>(null);
  const [auditApiSessionId, setAuditApiSessionId] = useState<string | null>(null);
  const [activeWarehouseIndex, setActiveWarehouseIndex] = useState(0);
  const [pendingMissingItems, setPendingMissingItems] = useState<
    PendingMissingAuditItem[]
  >([]);
  const [resolvedMisplacedItems, setResolvedMisplacedItems] = useState<
    ResolvedMisplacedAuditItem[]
  >([]);
  const [expectedAssetCount, setExpectedAssetCount] = useState(0);
  const [isPreparingWarehouse, setIsPreparingWarehouse] = useState(false);
  const [isPausingAudit, setIsPausingAudit] = useState(false);
  const [isRestartingAudit, setIsRestartingAudit] = useState(false);
  const itemCacheRef = useRef(new Map<string, AuditScanItem>());
  const pendingLookupsRef = useRef(new Map<string, Promise<AuditScanItem>>());
  const scannedValueTypesRef = useRef(new Map<string, "barcode" | "tag">());
  const lookupQueueRef = useRef<InventoryLookupQueueJob[]>([]);
  const activeLookupCountRef = useRef(0);
  const stagedLookupsRef = useRef(new Map<string, StagedAssetLookup>());
  const scannedTagIdsRef = useRef(new Set<string>());
  const expectedTagIdsRef = useRef(new Set<string>());
  const expectedAssetsRef = useRef<WarehouseTagBaselineItem[]>([]);
  const [yetToScanItems, setYetToScanItems] = useState<AuditScanItem[]>([]);
  const auditPhaseRef = useRef<AuditPhase>("idle");
  const auditWarehouseIdRef = useRef<string | null>(null);
  const auditWarehouseLabelsRef = useRef(new Map<string, string>());
  const scanSessionRef = useRef(0);
  const warehouseLoadRequestRef = useRef(0);
  const completedWarehouseReportsRef = useRef<LatestAuditReport[]>([]);
  const latestReportRef = useRef<LatestAuditReport | null>(null);

  // Keeps async callbacks synced with the latest phase without forcing every subscription to re-register.
  useEffect(() => {
    auditPhaseRef.current = auditPhase;
  }, [auditPhase]);

  useEffect(() => {
    auditWarehouseIdRef.current = auditWarehouseId;
  }, [auditWarehouseId]);

  const processInventoryLookupQueue = useCallback(() => {
    while (
      activeLookupCountRef.current < INVENTORY_LOOKUP_CONCURRENCY &&
      lookupQueueRef.current.length > 0
    ) {
      const job = lookupQueueRef.current.shift();

      if (!job) {
        return;
      }

      activeLookupCountRef.current += 1;

      void searchInventoryBarcodeWithRetry(job.tagId)
        .then(job.resolve)
        .catch(job.reject)
        .finally(() => {
          activeLookupCountRef.current = Math.max(
            activeLookupCountRef.current - 1,
            0
          );
          processInventoryLookupQueue();
        });
    }
  }, []);

  const enqueueInventoryLookup = useCallback((tagId: string) => {
    const lookupPromise = new Promise<InventoryBarcodeScanDetail[]>(
      (resolve, reject) => {
        lookupQueueRef.current.push({ tagId, resolve, reject });
      }
    );

    processInventoryLookupQueue();
    return lookupPromise;
  }, [processInventoryLookupQueue]);

  // Resolves one scanned tag into a UI item and caches the result to avoid duplicate lookup calls.
  const resolveAuditItem = useCallback(async (tagId: string) => {
    const lookupSessionId = scanSessionRef.current;
    const cachedItem = itemCacheRef.current.get(tagId);

    if (cachedItem) {
      return cachedItem;
    }

    const pendingLookup = pendingLookupsRef.current.get(tagId);

    if (pendingLookup) {
      return pendingLookup;
    }

    if (!scannedValueTypesRef.current.has(tagId)) {
      void apiService.classifyBarcodeOrTagNumbers([tagId])
        .then(({ barcodeNumbers }) => {
          const scannedValueType = barcodeNumbers.includes(tagId)
            ? "barcode"
            : "tag";

          scannedValueTypesRef.current.set(tagId, scannedValueType);
          appLogger.info("AuditScan", "Scanned value classified.", {
            tagId,
            scannedValueType,
          });
        })
        .catch((error) => {
          appLogger.warn("AuditScan", "Unable to classify scanned value.", {
            tagId,
            error,
          });
        });
    }

    const lookupPromise = enqueueInventoryLookup(tagId)
      .then((results) => {
        if (lookupSessionId !== scanSessionRef.current) {
          return mapInventoryToAuditItem(tagId, null);
        }

        const asset = results[0] ?? null;
        const item = applyWarehouseExpectationToItem(
          mapInventoryToAuditItem(tagId, asset),
          expectedTagIdsRef.current
        );
        const stagedLookup = mapInventoryToStagedLookup(tagId, asset);

        if (stagedLookup) {
          registerStagedLookup(stagedLookupsRef.current, stagedLookup, [
            tagId,
            asset?.TagId,
            item.id,
          ]);
        }

        return item;
      })
      .then((item) => {
        if (lookupSessionId === scanSessionRef.current) {
          itemCacheRef.current.set(tagId, item);
          pendingLookupsRef.current.delete(tagId);
        }

        return item;
      })
      .catch((error) => {
        const fallbackItem = mapInventoryToAuditItem(tagId, null);

        if (lookupSessionId === scanSessionRef.current) {
          itemCacheRef.current.set(tagId, fallbackItem);
          pendingLookupsRef.current.delete(tagId);

          appLogger.warn("AuditScan", "Inventory lookup failed after retries.", {
            tagId,
            error,
          });
        }

        return fallbackItem;
      });

    pendingLookupsRef.current.set(tagId, lookupPromise);
    return lookupPromise;
  }, [enqueueInventoryLookup]);

  // Handles live MQTT payloads, extracts unique tags, and updates the on-screen scan list.
  const handleMqttMessage = useCallback(
    (payload: unknown) => {
      if (auditPhaseRef.current !== "scanning") {
        return;
      }

      const sessionId = scanSessionRef.current;
      const { tagIds, replacesCurrentList } = getMqttTagSnapshot(payload);

      // Empty scanner events do not change the UI. During an audit, every scanned
      // tag is retained even after it moves out of RFID range.
      if (tagIds.length === 0) {
        return;
      }

      scannedTagIdsRef.current = new Set([
        ...scannedTagIdsRef.current,
        ...tagIds,
      ]);

      const optimisticItemsByTagId = new Map(
        tagIds.map((tagId) => [
          tagId,
          itemCacheRef.current.get(tagId) ?? mapInventoryToAuditItem(tagId, null),
        ])
      );

      if (replacesCurrentList) {
        setMqttItems((current) => {
          const currentIds = new Set(current.map((item) => item.id));
          const newlyScannedItems = tagIds
            .filter((tagId) => !currentIds.has(tagId))
            .map((tagId) => optimisticItemsByTagId.get(tagId)!)
            .reverse();
          const retainedItems = current.map(
            (item) => optimisticItemsByTagId.get(item.id) ?? item
          );

          return [...newlyScannedItems, ...retainedItems];
        });
      } else {
        setMqttItems((current) => {
          const nextItems = [...current];

          tagIds.forEach((tagId) => {
            const optimisticItem = optimisticItemsByTagId.get(tagId);

            if (!optimisticItem) {
              return;
            }

            const existingIndex = nextItems.findIndex(
              (existingItem) => existingItem.id === optimisticItem.id
            );

            if (existingIndex >= 0) {
              nextItems[existingIndex] = optimisticItem;
              return;
            }

            nextItems.unshift(optimisticItem);
          });

          return nextItems;
        });
      }

      tagIds.forEach((tagId) => {
        void resolveAuditItem(tagId)
          .then((resolvedItem) => {
            const currentWarehouseId = auditWarehouseIdRef.current;

            if (!currentWarehouseId) {
              return resolvedItem;
            }

            return enrichExtraItemsWithWarehouseOrigin(
              [resolvedItem],
              currentWarehouseId
            ).then((items) => items[0] ?? resolvedItem);
          })
          .then((resolvedItem) => {
            if (
              auditPhaseRef.current !== "scanning" ||
              sessionId !== scanSessionRef.current ||
              !scannedTagIdsRef.current.has(tagId)
            ) {
              return;
            }

            setMqttItems((current) => {
              const nextItems = [...current];
              const existingIndex = nextItems.findIndex(
                (existingItem) =>
                  existingItem.id === tagId ||
                  existingItem.id === resolvedItem.id
              );

              if (existingIndex >= 0) {
                nextItems[existingIndex] = resolvedItem;
                return nextItems;
              }

              nextItems.unshift(resolvedItem);
              return nextItems;
            });
          });
        });
    },
    [resolveAuditItem]
  );

  // Starts and stops the MQTT subscription with the scanning phase so idle screens do not keep listening.
  useEffect(() => {
    if (auditPhase !== "scanning") {
      return;
    }

    if (!auditMqttTopic) {
      setSubmitError("Select an RFID machine before starting the audit.");
      setConnectionStatus("error");
      setAuditPhase("idle");
      return;
    }

    mqttService.onMessage(handleMqttMessage);
    mqttService.onStatus(setConnectionStatus);
    mqttService.connectMqtt(auditMqttTopic);

    return () => {
      mqttService.offMessage(handleMqttMessage);
      mqttService.offStatus(setConnectionStatus);
      mqttService.disconnectMqtt();
      setConnectionStatus("idle");
      // setMqttItems([]);
    };
  }, [auditMqttTopic, auditPhase, handleMqttMessage]);

  // Combines manual and live scanner entries into the list used while the audit is still active.
  const liveItems = useMemo(
    () => mergeAuditItems(manualItems, mqttItems),
    [manualItems, mqttItems]
  );

  // Chooses which item list the UI should render based on whether we are scanning, submitting, or showing the report.
  const items = useMemo(() => {
    if (auditPhase === "submitted") {
      return reportItems.length > 0 ? reportItems : frozenItems;
    }

    if (auditPhase === "paused" || auditPhase === "submitting" || auditPhase === "submitError") {
      return auditPhase === "paused" ? [...frozenItems, ...yetToScanItems] : frozenItems;
    }

    return liveItems;
  }, [auditPhase, frozenItems, liveItems, reportItems, yetToScanItems]);

  // Chooses the correct summary source so progress cards stay stable after submit or retry states.
  const summary = useMemo(() => {
    if (auditPhase === "idle") {
      return { found: 0, missing: 0, extra: 0, scanned: 0 };
    }

    if (auditPhase === "submitted") {
      return reportSummary;
    }

    if (auditPhase === "paused" || auditPhase === "submitting" || auditPhase === "submitError") {
      const liveSummary = getLiveSummaryFromItems(
        frozenItems,
        expectedAssetCount,
        submittedTagIds.length || frozenItems.length
      );
      return auditPhase === "paused"
        ? { ...liveSummary, missing: 0, pending: yetToScanItems.length }
        : liveSummary;
    }

    return getLiveSummaryFromItems(liveItems, expectedAssetCount);
  }, [
    auditPhase,
    expectedAssetCount,
    frozenItems,
    liveItems,
    reportSummary,
    submittedTagIds,
    yetToScanItems,
  ]);

  const clearScanSession = useCallback((nextPhase: AuditPhase = "idle") => {
    scanSessionRef.current += 1;
    mqttService.disconnectMqtt();
    lookupQueueRef.current.forEach((job) => {
      job.reject(new Error("Inventory lookup queue cleared."));
    });
    lookupQueueRef.current = [];
    activeLookupCountRef.current = 0;
    itemCacheRef.current.clear();
    pendingLookupsRef.current.clear();
    scannedValueTypesRef.current.clear();
    apiService.clearWarehouseIdAccessByTagCache();
    stagedLookupsRef.current.clear();
    latestReportRef.current = null;
    scannedTagIdsRef.current = new Set<string>();
    setManualAssetId("");
    setMqttItems([]);
    setManualItems([]);
    setFrozenItems([]);
    setReportItems([]);
    setSubmittedTagIds([]);
    setSubmittedMatchedTagIds([]);
    setSubmittedStagingList([]);
    setSubmittedReferenceId(null);
    setReportSummary({ found: 0, missing: 0, extra: 0, scanned: 0 });
    setExpectedAssetCount(0);
    setAuditMqttMachineId(null);
    expectedTagIdsRef.current = new Set<string>();
    expectedAssetsRef.current = [];
    setYetToScanItems([]);
    setSubmitError(null);
    setConnectionStatus("idle");
    setAuditPhase(nextPhase);
  }, []);

  const restorePausedSnapshot = useCallback((snapshot: PausedAuditSnapshot) => {
    const restoredLookups = new Map<string, StagedAssetLookup>();
    const restoredTagIds = new Set<string>(snapshot.tagIds);

    snapshot.stagingList.forEach((entry) => {
      const tagKey = getTagKey(entry.TagId);

      if (!tagKey) {
        return;
      }

      restoredLookups.set(tagKey, {
        TagId: entry.TagId,
        ProductId: entry.ProductId,
      });
    });

    stagedLookupsRef.current = restoredLookups;
    scannedTagIdsRef.current = restoredTagIds;
    itemCacheRef.current = new Map(snapshot.items.map((item) => [item.id, item]));
    setManualItems(snapshot.items);
    setMqttItems([]);
    setFrozenItems(snapshot.items);
    setSubmittedTagIds(snapshot.tagIds);
    setSubmittedMatchedTagIds(snapshot.tagIds);
    setSubmittedStagingList(snapshot.stagingList);
    setAuditApiSessionId(snapshot.sessionId);
    setAuditMqttMachineId(snapshot.machineId ?? null);
    setExpectedAssetCount(snapshot.expectedAssetCount);
    const scannedKeys = new Set(snapshot.tagIds.map((id) => getTagKey(id)));
    const pendingItems = snapshot.yetToScanItems ?? expectedAssetsRef.current
      .filter((asset) => !scannedKeys.has(getTagKey(asset.TagId)))
      .map((asset): AuditScanItem => ({
        id: String(asset.TagId),
        title: asset.ProductName?.trim() || "Expected asset",
        subtitle: `${asset.TagId} - Yet to scan`,
        tone: "pending",
        icon: "briefcase",
      }));
    setYetToScanItems(pendingItems);
    setSubmitError(null);
    setConnectionStatus("idle");
    setAuditPhase("paused");
  }, []);

  // Stores the selected warehouse for the audit flow and clears any previous scan session state.
  const prepareWarehouseAudit = useCallback(async (
    warehouseId?: string | null,
    options?: { preserveMultiWarehouseSession?: boolean }
  ) => {
    warehouseLoadRequestRef.current += 1;
    const requestId = warehouseLoadRequestRef.current;

    clearScanSession("idle");

    if (!options?.preserveMultiWarehouseSession) {
      setAuditWarehouseIds(warehouseId ? [warehouseId] : []);
      setAuditApiSessionId(warehouseId ? createAuditSessionId() : null);
      setActiveWarehouseIndex(0);
      setPendingMissingItems([]);
      setResolvedMisplacedItems([]);
      completedWarehouseReportsRef.current = [];
      auditWarehouseLabelsRef.current = new Map<string, string>();
    }

    if (!warehouseId) {
      setAuditWarehouseId(null);
      setExpectedAssetCount(0);
      setIsPreparingWarehouse(false);
      return;
    }

    const normalizedWarehouseId = warehouseId.trim();
    const numericWarehouseId = parseNumericId(normalizedWarehouseId);

    setAuditWarehouseId(normalizedWarehouseId);
    setExpectedAssetCount(0);
    setIsPreparingWarehouse(true);

    if (numericWarehouseId === null) {
      setIsPreparingWarehouse(false);
      setSubmitError("The selected warehouse id is invalid.");
      return;
    }

    try {
      const warehouseAssets = await apiService.getWarehouseTagBaseline(
        numericWarehouseId
      );

      if (requestId !== warehouseLoadRequestRef.current) {
        return;
      }

      const seen = new Set<string>();

      warehouseAssets.forEach((asset) => {
        const tagKey = getTagKey(asset.TagId);

        if (tagKey) {
          seen.add(tagKey);
        }
      });

      expectedTagIdsRef.current = seen;
      expectedAssetsRef.current = warehouseAssets;
      setExpectedAssetCount(warehouseAssets.length);
      setSubmitError(null);
      const pausedSnapshots = await loadPausedAuditSnapshots(user?.employeeId);
      const pausedSnapshot = pausedSnapshots[normalizedWarehouseId];

      if (pausedSnapshot && requestId === warehouseLoadRequestRef.current) {
        restorePausedSnapshot({
          ...pausedSnapshot,
          expectedAssetCount:
            pausedSnapshot.expectedAssetCount || warehouseAssets.length,
        });
      }

      appLogger.info("AuditScan", "Loaded warehouse asset count for audit progress.", {
        warehouseId: numericWarehouseId,
        expectedCount: warehouseAssets.length,
        expectedTaggedAssetCount: seen.size,
      });
    } catch (error) {
      if (requestId !== warehouseLoadRequestRef.current) {
        return;
      }

      setExpectedAssetCount(0);
      setSubmitError(
        "Unable to load the selected warehouse asset count."
      );
      appLogger.warn("AuditScan", "Failed to load warehouse asset count for audit progress.", {
        warehouseId: numericWarehouseId,
        error,
      });
    } finally {
      if (requestId === warehouseLoadRequestRef.current) {
        setIsPreparingWarehouse(false);
      }
    }
  }, [clearScanSession, restorePausedSnapshot, user?.employeeId]);

  // Returns the hook to a clean pre-scan state when the user changes warehouse or leaves the audit screen.
  const resetAudit = useCallback(() => {
    warehouseLoadRequestRef.current += 1;
    clearScanSession("idle");
    setAuditWarehouseId(null);
    setAuditWarehouseIds([]);
    setAuditMqttTopic(null);
    setAuditApiSessionId(null);
    setActiveWarehouseIndex(0);
    setPendingMissingItems([]);
    setResolvedMisplacedItems([]);
    completedWarehouseReportsRef.current = [];
    auditWarehouseLabelsRef.current = new Map<string, string>();
    setExpectedAssetCount(0);
    setIsPreparingWarehouse(false);
  }, [clearScanSession]);

  const prepareMultiWarehouseAudit = useCallback(async (
    warehouseIds: string[],
    warehouses: WarehouseAuditSelection[] = warehouseIds.map((id) => ({ id }))
  ) => {
    const normalizedWarehouseIds = Array.from(
      new Set(warehouseIds.map((warehouseId) => warehouseId.trim()).filter(Boolean))
    );
    auditWarehouseLabelsRef.current = new Map(
      warehouses
        .map((warehouse) => [warehouse.id.trim(), warehouse.name?.trim()] as const)
        .filter((entry): entry is [string, string] =>
          Boolean(entry[0] && entry[1])
        )
    );

    setAuditApiSessionId(createAuditSessionId());
    setAuditWarehouseIds(normalizedWarehouseIds);
    setActiveWarehouseIndex(0);
    setPendingMissingItems([]);
    setResolvedMisplacedItems([]);
    completedWarehouseReportsRef.current = [];

    await prepareWarehouseAudit(normalizedWarehouseIds[0] ?? null, {
      preserveMultiWarehouseSession: true,
    });
  }, [prepareWarehouseAudit]);

  // Begins a new audit session only after a warehouse is chosen so scanning is always tied to a location.
  // We snapshot the current expectedAssetCount before clearScanSession wipes it to zero, then restore it
  // immediately so the progress card denominator stays correct once MQTT scanning begins.
  const startAudit = useCallback(async (
    warehouseId?: string,
    mqttTopic?: string | null,
    machineId?: string | null
  ) => {
    if (!warehouseId || isPreparingWarehouse) {
      return;
    }

    const normalizedMqttTopic = mqttTopic?.trim();

    if (!normalizedMqttTopic) {
      setSubmitError("Select an RFID machine before starting the audit.");
      setConnectionStatus("error");
      return;
    }

    const currentExpectedCount = expectedAssetCount;
    const currentExpectedTagIds = new Set(expectedTagIdsRef.current);
    const currentExpectedAssets = [...expectedAssetsRef.current];
    const isResumingPausedAudit = auditPhase === "paused";
    const warehouseNumericId = parseNumericId(warehouseId);
    const nextAuditSessionId = auditApiSessionId ?? createAuditSessionId();

    if (!isResumingPausedAudit) {
      clearScanSession("scanning");
      expectedTagIdsRef.current = currentExpectedTagIds;
      expectedAssetsRef.current = currentExpectedAssets;
    } else {
      const resumeStagingList =
        submittedStagingList.length > 0
          ? submittedStagingList
          : frozenItems
              .map((item) => {
                if (warehouseNumericId === null) {
                  return null;
                }

                const stagedLookup = stagedLookupsRef.current.get(item.id);

                return {
                  TagId: stagedLookup?.TagId ?? item.id,
                  ProductId: stagedLookup?.ProductId ?? 0,
                  WareHouseId: warehouseNumericId,
                };
              })
              .filter((item): item is AssetWarehouseStagingItem => item !== null);
      const resumeSessionId = nextAuditSessionId;

      if (resumeStagingList.length > 0) {
        try {
          const referenceId = await apiService.submitScannedAuditTags(
            resumeSessionId,
            resumeStagingList,
            0
          );
          appLogger.info("AuditScan", "Resumed paused staging without finalizing its report.", {
            warehouseId,
            referenceId,
          });
        } catch (error) {
          appLogger.warn("AuditScan", "Resume status update failed; continuing local scan session.", {
            warehouseId,
            sessionId: resumeSessionId,
            error,
          });
        }
      }

      if (!auditApiSessionId) {
        setAuditApiSessionId(resumeSessionId);
      }

      scanSessionRef.current += 1;
      setAuditPhase("scanning");
      setSubmitError(null);
    }

    setAuditWarehouseId(warehouseId);
    setAuditMqttTopic(normalizedMqttTopic);
    setAuditMqttMachineId(machineId?.trim() || auditMqttMachineId || null);
    setAuditWarehouseIds((current) => (current.length > 0 ? current : [warehouseId]));
    setAuditApiSessionId((current) =>
      current && auditPhase !== "submitted" ? current : nextAuditSessionId
    );

    if (currentExpectedCount > 0) {
      setExpectedAssetCount(currentExpectedCount);
    }
  }, [
    auditApiSessionId,
    auditPhase,
    auditMqttMachineId,
    clearScanSession,
    expectedAssetCount,
    frozenItems,
    isPreparingWarehouse,
    submittedStagingList,
  ]);

  const restartAudit = useCallback(async (
    machineId?: string | null,
    mqttTopic?: string | null
  ) => {
    if (
      (auditPhase !== "paused" && auditPhase !== "scanning") ||
      isRestartingAudit ||
      isPausingAudit ||
      !auditWarehouseId
    ) {
      return false;
    }

    const normalizedMachineId = machineId?.trim() || auditMqttMachineId || null;
    const normalizedMqttTopic = mqttTopic?.trim();

    if (auditMqttMachineId && normalizedMachineId !== auditMqttMachineId) {
      setSubmitError("This audit belongs to a different RFID machine. Select the original machine to restart it.");
      return false;
    }

    if (!normalizedMqttTopic) {
      setSubmitError(
        auditMqttMachineId
          ? "The RFID machine used for this audit is unavailable. Select that machine to restart the scan."
          : "Select an RFID machine before restarting the audit."
      );
      return false;
    }

    const currentExpectedCount = expectedAssetCount;
    const currentExpectedTagIds = new Set(expectedTagIdsRef.current);
    const currentExpectedAssets = [...expectedAssetsRef.current];
    const nextAuditSessionId = createAuditSessionId();
    const wasScanning = auditPhase === "scanning";

    setIsRestartingAudit(true);
    setSubmitError(null);

    try {
      await removePausedAuditSnapshot(user?.employeeId, auditWarehouseId);
      clearScanSession(wasScanning ? "idle" : "scanning");
      expectedTagIdsRef.current = currentExpectedTagIds;
      expectedAssetsRef.current = currentExpectedAssets;
      setAuditApiSessionId(nextAuditSessionId);
      setAuditWarehouseId(auditWarehouseId);
      setAuditMqttMachineId(normalizedMachineId);
      setAuditMqttTopic(normalizedMqttTopic);
      setExpectedAssetCount(currentExpectedCount);

      if (wasScanning) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        setAuditPhase("scanning");
      }

      appLogger.info("AuditScan", "Restarted paused audit with a fresh scan session.", {
        warehouseId: auditWarehouseId,
        sessionId: nextAuditSessionId,
      });
      return true;
    } catch (error) {
      setSubmitError("Unable to restart this audit right now. Please try again.");
      appLogger.error("AuditScan", "Restarting paused audit failed.", {
        warehouseId: auditWarehouseId,
        error,
      });
      return false;
    } finally {
      setIsRestartingAudit(false);
    }
  }, [
    auditMqttMachineId,
    auditPhase,
    auditWarehouseId,
    clearScanSession,
    expectedAssetCount,
    isPausingAudit,
    isRestartingAudit,
    user?.employeeId,
  ]);

  const scanAssetCode = useCallback((
    rawValue: string,
    source: "manual" | "camera" | "gun" = "manual"
  ) => {
    const value = rawValue.trim();

    if (!value || auditPhase !== "scanning") {
      return;
    }

    const sessionId = scanSessionRef.current;
    const sourceLabel =
      source === "camera"
        ? "Camera barcode"
        : source === "gun"
          ? "Gun scanner"
          : "Manual entry";

    scannedTagIdsRef.current.add(value);

    setManualItems((current) => {
      if (
        current.some((item) => item.id === value) ||
        mqttItems.some((item) => item.id === value)
      ) {
        return current;
      }

      return [
        {
          id: value,
          title: sourceLabel,
          subtitle: `${value} - Added from ${sourceLabel.toLowerCase()}`,
          tone: "extra",
          icon: "plus-circle",
        },
        ...current,
      ];
    });

    void resolveAuditItem(value)
      .then((resolvedItem) => {
        const currentWarehouseId = auditWarehouseIdRef.current;

        if (!currentWarehouseId) {
          return resolvedItem;
        }

        return enrichExtraItemsWithWarehouseOrigin(
          [resolvedItem],
          currentWarehouseId
        ).then((items) => items[0] ?? resolvedItem);
      })
      .then((resolvedItem) => {
        if (
          auditPhaseRef.current !== "scanning" ||
          sessionId !== scanSessionRef.current ||
          !scannedTagIdsRef.current.has(value)
        ) {
          return;
        }

        setManualItems((current) => {
          const nextItems = [...current];
          const existingIndex = nextItems.findIndex(
            (existingItem) =>
              existingItem.id === value ||
              existingItem.id === resolvedItem.id
          );

          if (existingIndex >= 0) {
            nextItems[existingIndex] = resolvedItem;
            return nextItems;
          }

          nextItems.unshift(resolvedItem);
          return nextItems;
        });
      });
  }, [auditPhase, mqttItems, resolveAuditItem]);

  // Adds a manually typed asset id into the same scan dataset used by MQTT so both flows submit together.
  const addManualAsset = useCallback(() => {
    scanAssetCode(manualAssetId, "manual");
    setManualAssetId("");
  }, [manualAssetId, scanAssetCode]);

  const loadExtraTagProductDetails = useCallback(async (
    tagId: string
  ): Promise<AuditExtraProductDetails> => {
    const normalizedTagId = tagId.trim();
    const resolvedWarehouseId = auditWarehouseIdRef.current ?? "";
    const resolvedWarehouseName =
      auditWarehouseLabelsRef.current.get(resolvedWarehouseId) ??
      (resolvedWarehouseId ? `Warehouse ${resolvedWarehouseId}` : "");

    return {
      TagIdNumber: normalizedTagId,
      ProductName: "",
      WareHouseId: resolvedWarehouseId,
      WareHouseName: resolvedWarehouseName,
      HSNCode: "",
      ProductCode: "",
      ModelNo: "",
    };
  }, []);

  const saveExtraTagProductDetails = useCallback(async (
    details: AuditExtraProductDetails
  ): Promise<AuditExtraProductDetails> => {
    const currentWarehouseId = auditWarehouseIdRef.current?.trim() ?? "";
    const currentWarehouseName =
      auditWarehouseLabelsRef.current.get(currentWarehouseId) ||
      details.WareHouseName.trim() ||
      (currentWarehouseId ? `Warehouse ${currentWarehouseId}` : "");
    const normalizedDetails: AuditExtraProductDetails = {
      TagIdNumber: details.TagIdNumber.trim(),
      ProductName: details.ProductName.trim(),
      WareHouseId: currentWarehouseId || details.WareHouseId.trim(),
      WareHouseName: currentWarehouseName,
      HSNCode: details.HSNCode.trim(),
      ProductCode: details.ProductCode.trim(),
      ModelNo: details.ModelNo.trim(),
    };

    if (!normalizedDetails.TagIdNumber || !normalizedDetails.ProductName) {
      throw new Error("Enter a tag id and product name.");
    }

    if (parseNumericId(normalizedDetails.WareHouseId) === null) {
      throw new Error("Select a valid warehouse before saving this product.");
    }

    const savedDetails = await apiService.saveExtraAuditProductDetails(
      normalizedDetails
    );
    const nextDetails: AuditExtraProductDetails = {
      TagIdNumber: savedDetails.TagIdNumber,
      ProductName: savedDetails.ProductName,
      WareHouseId: savedDetails.WareHouseId,
      WareHouseName: savedDetails.WareHouseName,
      HSNCode: savedDetails.HSNCode,
      ProductCode: savedDetails.ProductCode,
      ModelNo: savedDetails.ModelNo,
    };
    const stagedLookup: StagedAssetLookup = {
      TagId: nextDetails.TagIdNumber,
      ProductId: parseNumericId(savedDetails.ProductId) ?? 0,
    };
    const numericWarehouseId = parseNumericId(nextDetails.WareHouseId);

    registerStagedLookup(stagedLookupsRef.current, stagedLookup, [
      nextDetails.TagIdNumber,
    ]);
    setManualItems((current) => applyExtraProductDetails(current, nextDetails));
    setMqttItems((current) => applyExtraProductDetails(current, nextDetails));
    setFrozenItems((current) => applyExtraProductDetails(current, nextDetails));
    setReportItems((current) => applyExtraProductDetails(current, nextDetails));
    latestReportRef.current = latestReportRef.current
      ? {
          ...latestReportRef.current,
          items: applyExtraProductDetails(
            latestReportRef.current.items,
            nextDetails
          ),
          warehouseSections: latestReportRef.current.warehouseSections?.map(
            (section) => ({
              ...section,
              items: applyExtraProductDetails(section.items, nextDetails),
            })
          ),
        }
      : null;

    if (latestReportRef.current) {
      setLatestAuditReport(latestReportRef.current);
    }

    if (numericWarehouseId !== null) {
      void apiService.getWarehouseTagBaseline(numericWarehouseId)
        .then(async (warehouseAssets) => {
          const expectedTagIds = new Set<string>();

          warehouseAssets.forEach((asset) => {
            const tagKey = getTagKey(asset.TagId);

            if (tagKey) {
              expectedTagIds.add(tagKey);
            }
          });

          expectedTagIdsRef.current = expectedTagIds;
          setExpectedAssetCount(warehouseAssets.length);

          const inventoryResults = await searchInventoryBarcodeWithRetry(
            nextDetails.TagIdNumber
          );
          const baselineAsset = warehouseAssets.find(
            (asset) => getTagKey(asset.TagId) === nextDetails.TagIdNumber
          );
          const refreshedAsset: InventoryBarcodeScanDetail | null =
            inventoryResults[0] ??
            (expectedTagIds.has(nextDetails.TagIdNumber)
              ? {
                  ProductId:
                    parseNumericId(baselineAsset?.ProductId) ??
                    parseNumericId(savedDetails.ProductId) ??
                    0,
                  ProductCode:
                    baselineAsset?.ProductCode ?? nextDetails.ProductCode,
                  ID: 0,
                  ProductName:
                    baselineAsset?.ProductName ?? nextDetails.ProductName,
                  ModelNo: nextDetails.ModelNo,
                  TagId: nextDetails.TagIdNumber,
                  WarehouseId: numericWarehouseId,
                }
              : null);

          if (refreshedAsset === null) {
            return;
          }

          const refreshedItem = applyWarehouseExpectationToItem(
            mapInventoryToAuditItem(nextDetails.TagIdNumber, refreshedAsset),
            expectedTagIds
          );
          const refreshedLookup = mapInventoryToStagedLookup(
            nextDetails.TagIdNumber,
            refreshedAsset
          );

          if (refreshedLookup) {
            registerStagedLookup(stagedLookupsRef.current, refreshedLookup, [
              nextDetails.TagIdNumber,
              refreshedAsset.TagId,
              refreshedItem.id,
            ]);
          }

          itemCacheRef.current.set(nextDetails.TagIdNumber, refreshedItem);
          scannedTagIdsRef.current.add(nextDetails.TagIdNumber);
          setManualItems((current) =>
            replaceAuditItemByTagId(
              current,
              nextDetails.TagIdNumber,
              refreshedItem
            )
          );
          setMqttItems((current) =>
            replaceAuditItemByTagId(
              current,
              nextDetails.TagIdNumber,
              refreshedItem
            )
          );
          setFrozenItems((current) =>
            replaceAuditItemByTagId(
              current,
              nextDetails.TagIdNumber,
              refreshedItem
            )
          );
          setReportItems((current) =>
            replaceAuditItemByTagId(
              current,
              nextDetails.TagIdNumber,
              refreshedItem
            )
          );
        })
        .catch((error) => {
          appLogger.warn(
            "AuditScan",
            "Saved extra product, but failed to refresh warehouse match state.",
            {
              tagId: nextDetails.TagIdNumber,
              warehouseId: numericWarehouseId,
              error,
            }
          );
        });
    }

    return nextDetails;
  }, []);

  const reconcileReportWithSession = useCallback((
    normalizedItems: AuditScanItem[],
    warehouseId: string
  ) => {
    const currentWarehouseLabel = getWarehouseLabel(warehouseId);
    const foundOrExtraItems = normalizedItems.filter((item) => item.tone !== "missing");
    const foundById = new Map(foundOrExtraItems.map((item) => [item.id, item]));
    const newlyResolved = pendingMissingItems
      .filter((missingItem) => foundById.has(missingItem.id))
      .map((missingItem): ResolvedMisplacedAuditItem => {
        const scannedItem = foundById.get(missingItem.id);
        const expectedLabel = getWarehouseLabel(
          missingItem.expectedWarehouseId,
          missingItem.expectedWarehouseName
        );

        return {
          ...(scannedItem ?? missingItem),
          tone: "extra",
          icon: "plus-circle",
          subtitle: `${missingItem.id} - Expected in ${expectedLabel}, found in ${currentWarehouseLabel}`,
          expectedWarehouseId: missingItem.expectedWarehouseId,
          expectedWarehouseName: missingItem.expectedWarehouseName,
          foundWarehouseId: warehouseId,
          foundWarehouseName: currentWarehouseLabel,
        };
      });
    const resolvedIds = new Set(newlyResolved.map((item) => item.id));
    const nextPending = pendingMissingItems.filter(
      (item) => !resolvedIds.has(item.id)
    );
    const currentMissingItems = normalizedItems
      .filter((item) => item.tone === "missing")
      .filter((item) => !nextPending.some((pendingItem) => pendingItem.id === item.id))
      .map((item): PendingMissingAuditItem => ({
        ...item,
        subtitle: `${item.subtitle} - Pending search in selected warehouses`,
        expectedWarehouseId: warehouseId,
        expectedWarehouseName: currentWarehouseLabel,
      }));

    setPendingMissingItems([...nextPending, ...currentMissingItems]);
    setResolvedMisplacedItems((current) => {
      const existingIds = new Set(current.map((item) => item.id));
      return [
        ...current,
        ...newlyResolved.filter((item) => !existingIds.has(item.id)),
      ];
    });

    if (newlyResolved.length === 0) {
      return normalizedItems;
    }

    const resolvedById = new Map(newlyResolved.map((item) => [item.id, item]));

    return normalizedItems.map((item) => resolvedById.get(item.id) ?? item);
  }, [pendingMissingItems]);

  const pauseAudit = useCallback(async () => {
    if (auditPhase !== "scanning" || liveItems.length === 0 || isPausingAudit) {
      return;
    }

    const scannedValues = Array.from(new Set(liveItems.map((item) => item.id)));
    const warehouseId = parseNumericId(auditWarehouseId);
    const sessionId = auditApiSessionId ?? createAuditSessionId();

    if (warehouseId === null || !auditWarehouseId) {
      setSubmitError("Select a warehouse before pausing the audit.");
      return;
    }

    const pendingLookups = scannedValues.flatMap((value) => {
      const pendingLookup = pendingLookupsRef.current.get(value);
      return pendingLookup ? [pendingLookup] : [];
    });

    if (pendingLookups.length > 0) {
      await Promise.all(pendingLookups);
    }

    setIsPausingAudit(true);
    setSubmitError(null);

    try {
      const { tagIds, barcodeNumbers } =
        await apiService.classifyBarcodeOrTagNumbers(scannedValues);

      if (tagIds.length === 0) {
        setSubmitError(
          barcodeNumbers.length > 0
            ? "Barcode submit API is not available yet. No tag ids were found to pause."
            : "No tag ids were found to pause."
        );
        return;
      }

      if (barcodeNumbers.length > 0) {
        appLogger.info("AuditScan", "Barcode values were classified separately during pause.", {
          barcodeNumbers,
          tagIds,
        });
      }

      const stagingList = buildStagingListFromTagIds(
        tagIds,
        stagedLookupsRef.current,
        warehouseId
      );
      const snapshotItems = buildSnapshotItems(tagIds, liveItems);
      const scannedKeys = new Set(tagIds.map((tagId) => getTagKey(tagId)).filter(Boolean));
      const pendingItems = expectedAssetsRef.current
        .filter((asset) => !scannedKeys.has(getTagKey(asset.TagId)))
        .map((asset): AuditScanItem => ({
          id: String(asset.TagId),
          title: asset.ProductName?.trim() || "Expected asset",
          subtitle: `${asset.TagId} - Yet to scan`,
          tone: "pending",
          icon: "briefcase",
        }));

      if (!auditApiSessionId) {
        setAuditApiSessionId(sessionId);
      }

      await apiService.submitScannedAuditTags(sessionId, stagingList, 0);
      await savePausedAuditSnapshot(user?.employeeId, {
        warehouseId: auditWarehouseId,
        sessionId,
        machineId: auditMqttMachineId,
        tagIds,
        stagingList,
        items: snapshotItems,
        expectedAssetCount,
        yetToScanItems: pendingItems,
        updatedAt: new Date().toISOString(),
      });

      setSubmittedTagIds(tagIds);
      setSubmittedMatchedTagIds(tagIds);
      setSubmittedStagingList(stagingList);
      setFrozenItems(snapshotItems);
      setYetToScanItems(pendingItems);
      const pausedReport: LatestAuditReport = {
        title: "Audit Progress",
        location: getStoredWarehouseLabel(auditWarehouseId, auditWarehouseLabelsRef.current),
        mobileMeta: `Paused - ${formatAuditObservedAt(new Date())}`,
        desktopMeta: `Paused - ${formatAuditObservedAt(new Date())}`,
        status: "Paused",
        sessionId,
        referenceId: null,
        observedAt: formatAuditObservedAt(new Date()),
        summary: {
          found: snapshotItems.filter((item) => item.tone === "found").length,
          missing: 0,
          pending: pendingItems.length,
          extra: snapshotItems.filter((item) => item.tone === "extra").length,
          scanned: tagIds.length,
          expected: expectedAssetCount,
        },
        items: [...snapshotItems, ...pendingItems],
      };
      const previousWarehouseReports = completedWarehouseReportsRef.current
        .slice(0, activeWarehouseIndex)
        .filter((report): report is LatestAuditReport => Boolean(report));
      const displayPausedReport = auditWarehouseIds.length > 1
        ? {
            ...buildCombinedWarehouseReport(
              [...previousWarehouseReports, pausedReport],
              auditWarehouseIds,
              auditWarehouseLabelsRef.current,
              pausedReport.observedAt ?? formatAuditObservedAt(new Date()),
              sessionId
            ),
            title: "Multi-Warehouse Audit Progress",
            status: "Paused",
          }
        : pausedReport;
      latestReportRef.current = displayPausedReport;
      setLatestAuditReport(displayPausedReport);
      setConnectionStatus("idle");
      setAuditPhase("paused");
      mqttService.disconnectMqtt();
      void refreshWarehouseAccess().catch((error) => {
        appLogger.warn("AuditScan", "Paused audit, but warehouse status refresh failed.", {
          warehouseId,
          error,
        });
      });
    } catch (error) {
      setSubmitError("Unable to pause this audit right now. Please try again.");
      appLogger.error("AuditScan", "Pause audit failed.", {
        warehouseId,
        sessionId,
        scannedValues,
        error,
      });
    } finally {
      setIsPausingAudit(false);
    }
  }, [
    activeWarehouseIndex,
    auditApiSessionId,
    auditPhase,
    auditMqttMachineId,
    auditWarehouseId,
    auditWarehouseIds,
    expectedAssetCount,
    isPausingAudit,
    liveItems,
    refreshWarehouseAccess,
    user?.employeeId,
  ]);

  // Freezes the current scan set, disconnects MQTT, and submits the final staging payload for the selected warehouse.
  const submitAudit = useCallback(async () => {
    const canRetry =
      auditPhase === "submitError" &&
      (submittedReferenceId !== null || submittedTagIds.length > 0);
    const canSubmitLive =
      (auditPhase === "scanning" && liveItems.length > 0) ||
      (auditPhase === "paused" && (submittedTagIds.length > 0 || frozenItems.length > 0));

    if (!canRetry && !canSubmitLive) {
      appLogger.warn("AuditScan", "Submit ignored because the audit is not in a submittable state.", {
        auditPhase,
        liveItemCount: liveItems.length,
        submittedTagCount: submittedTagIds.length,
        submittedReferenceId,
      });
      return;
    }

    const scannedValues = canRetry || auditPhase === "paused"
      ? submittedTagIds.length > 0
        ? submittedTagIds
        : Array.from(new Set(frozenItems.map((item) => item.id)))
      : Array.from(new Set(liveItems.map((item) => item.id)));

    if (scannedValues.length === 0) {
      setSubmitError("No scanned tags are available to submit yet.");
      appLogger.warn("AuditScan", "Submit blocked because no scanned tags were captured for the staging payload.");
      return;
    }

    const warehouseId = parseNumericId(auditWarehouseId);
    const sessionId = auditApiSessionId ?? createAuditSessionId();

    if (!auditApiSessionId) {
      setAuditApiSessionId(sessionId);
    }

    if (warehouseId === null) {
      setSubmitError("Select a warehouse before submitting the scanned assets.");
      appLogger.warn("AuditScan", "Submit blocked because the selected warehouse id is not numeric.", {
        auditWarehouseId,
      });
      return;
    }

    const pendingLookups = canRetry && submittedReferenceId
      ? []
      : canRetry
        ? []
        : scannedValues.flatMap((value) => {
            const pendingLookup = pendingLookupsRef.current.get(value);
            return pendingLookup ? [pendingLookup] : [];
          });

    if (pendingLookups.length > 0) {
      await Promise.all(pendingLookups);
    }

    let tagIds = scannedValues;
    let barcodeNumbers: string[] = [];
    const shouldClassifyScannedValues =
      !canRetry && !(auditPhase === "paused" && submittedStagingList.length > 0);

    if (shouldClassifyScannedValues) {
      try {
        const classification =
          await apiService.classifyBarcodeOrTagNumbers(scannedValues);

        tagIds = classification.tagIds;
        barcodeNumbers = classification.barcodeNumbers;
      } catch (error) {
        setSubmitError("Unable to classify scanned values as tag ids or barcodes.");
        appLogger.error("AuditScan", "Barcode/tag classification failed before submit.", {
          warehouseId,
          scannedValues,
          error,
        });
        return;
      }
    }

    if (tagIds.length === 0) {
      setSubmitError(
        barcodeNumbers.length > 0
          ? "Barcode submit API is not available yet. No tag ids were found to submit."
          : "No tag ids are available to submit."
      );
      appLogger.warn("AuditScan", "Submit blocked because no classified tag ids were available.", {
        warehouseId,
        scannedValues,
        barcodeNumbers,
      });
      return;
    }

    if (barcodeNumbers.length > 0) {
      appLogger.info("AuditScan", "Barcode values were classified separately during submit.", {
        barcodeNumbers,
        tagIds,
      });
    }

    const matchedTagIds =
      canRetry && submittedMatchedTagIds.length > 0
        ? submittedMatchedTagIds
        : tagIds.filter((tagId) => stagedLookupsRef.current.has(tagId));
    const unmatchedTagIds =
      canRetry && submittedMatchedTagIds.length > 0
        ? tagIds.filter((tagId) => !submittedMatchedTagIds.includes(tagId))
        : tagIds.filter((tagId) => !stagedLookupsRef.current.has(tagId));

    // Build staging list from all scanned tags (matched + unmatched)
    // Unmatched tags are included with ProductId: 0 to be tracked as "Extra" in reports
    const stagingList = canRetry
      ? submittedStagingList
      : auditPhase === "paused" && submittedStagingList.length > 0
        ? submittedStagingList
        : buildStagingListFromTagIds(
          tagIds,
          stagedLookupsRef.current,
          warehouseId
        );

    if (stagingList.length === 0) {
      const message = "No scanned tags are available to submit.";

      setSubmitError(message);
      appLogger.warn(
        "AuditScan",
        "Submit blocked because no scanned tags were available.",
        {
          warehouseId,
          tagIds,
          barcodeNumbers,
          stagedLookupKeys: Array.from(
            stagedLookupsRef.current.keys()
          ),
        }
      );
      return;
    }

    const snapshotItems = canRetry
      ? frozenItems
      : buildSnapshotItems(tagIds, liveItems);

    scanSessionRef.current += 1;
    setSubmitError(null);
    setSubmittedTagIds(tagIds);
    setSubmittedMatchedTagIds(tagIds); // All tags are now submitted, including unmatched
    setSubmittedStagingList(stagingList);
    setFrozenItems(snapshotItems);
    setReportItems([]);
    setReportSummary({
      found: 0,
      missing: 0,
      extra: 0,
      scanned: tagIds.length,
    });
    setConnectionStatus("idle");
    setAuditPhase("submitting");
    mqttService.disconnectMqtt();

    appLogger.info("AuditScan", "Submitting warehouse staging payload.", {
      warehouseId,
      sessionId,
      tagIds,
      stagingList,
      submittedReferenceId,
    });

    let resolvedReferenceId = submittedReferenceId;

    try {
      const referenceId =
        resolvedReferenceId ??
        (await apiService.submitScannedAuditTags(sessionId, stagingList, 1));

      resolvedReferenceId = referenceId || null;
      setSubmittedReferenceId(resolvedReferenceId);

      const currentWarehouseId = String(auditWarehouseId ?? warehouseId);
      const observedAt = formatAuditObservedAt(new Date());
      let normalizedReport: {
        items: AuditScanItem[];
        summary: AuditSummary;
        warehouseCount: number;
      };
      let currentReport: LatestAuditReport;

      if (referenceId) {
        const comparisonResponse = await apiService.getWarehouseAuditData(referenceId);
        const currentWarehouseLabel = getStoredWarehouseLabel(
          currentWarehouseId,
          auditWarehouseLabelsRef.current
        );
        normalizedReport = buildAuditComparisonReport(
          comparisonResponse,
          snapshotItems,
          tagIds,
          matchedTagIds,
          stagingList,
          unmatchedTagIds
        );
        const enrichedItems = await enrichExtraItemsWithWarehouseOrigin(
          normalizedReport.items,
          currentWarehouseId
        );
        const reconciledItems = reconcileReportWithSession(
          enrichedItems,
          currentWarehouseId
        );
        const reconciledSummary = {
          ...normalizedReport.summary,
          missing: reconciledItems.filter((item) => item.tone === "missing").length,
          extra: reconciledItems.filter((item) => item.tone === "extra").length,
          found: reconciledItems.filter((item) => item.tone === "found").length,
        };
        const locationLabel = currentWarehouseLabel;

        currentReport = {
          title: "Audit Report",
          location: locationLabel,
          mobileMeta: `${locationLabel} - ${observedAt}`,
          desktopMeta: `${locationLabel} - ${observedAt}`,
          status: "Completed",
          sessionId,
          referenceId,
          observedAt,
          summary: reconciledSummary,
          items: reconciledItems,
        };
      } else {
        throw new Error(
          "The warehouse staging API did not return a reference id for audit comparison."
        );
      }
      const isMultiWarehouseSession = auditWarehouseIds.length > 1;
      const isFinalWarehouse =
        activeWarehouseIndex >= auditWarehouseIds.length - 1;
      let displayReport = currentReport;

      if (!isMultiWarehouseSession) {
        void saveAuditReportSession({
          id: `audit-session-${Date.now()}`,
          sessionId,
          userId: user?.employeeId || "",
          referenceIds: referenceId ? [referenceId] : [],
          warehouseIds: [currentWarehouseId],
          observedAt,
          report: currentReport,
        });
      }

      if (isMultiWarehouseSession) {
        const nextCompletedReports = [...completedWarehouseReportsRef.current];
        nextCompletedReports[activeWarehouseIndex] = currentReport;
        completedWarehouseReportsRef.current = nextCompletedReports;

        if (isFinalWarehouse) {
          displayReport = buildCombinedWarehouseReport(
            nextCompletedReports.filter(Boolean),
            auditWarehouseIds,
            auditWarehouseLabelsRef.current,
            observedAt,
            sessionId
          );

          void saveAuditReportSession({
            id: `audit-session-${Date.now()}`,
            sessionId,
            userId: user?.employeeId || "",
            referenceIds: nextCompletedReports
              .map((report) => report?.referenceId)
              .filter((referenceId): referenceId is string =>
                Boolean(referenceId)
              ),
            warehouseIds: auditWarehouseIds,
            observedAt,
            report: displayReport,
          });
        }
      }

      setReportItems(displayReport.items);
      setReportSummary(displayReport.summary);
      setExpectedAssetCount((currentExpectedCount) =>
        Math.max(
          currentExpectedCount,
          displayReport.summary.expected ?? 0,
          normalizedReport.summary.expected ?? 0,
          normalizedReport.warehouseCount
        )
      );
      latestReportRef.current = displayReport;
      setLatestAuditReport(displayReport);
      await removePausedAuditSnapshot(user?.employeeId, currentWarehouseId);
      void refreshWarehouseAccess().catch((error) => {
        appLogger.warn("AuditScan", "Submitted audit, but warehouse status refresh failed.", {
          warehouseId,
          error,
        });
      });
      setAuditPhase("submitted");
    } catch (error) {
      appLogger.error("AuditScan", "Warehouse audit submission flow failed.", {
        warehouseId,
        sessionId,
        tagIds,
        stagingList,
        submittedReferenceId: resolvedReferenceId,
        error,
      });
      setAuditPhase("submitError");
      setSubmitError(
        resolvedReferenceId
          ? "The scan snapshot is frozen and staging already succeeded, but loading the warehouse audit comparison failed. Retry to fetch the report again."
          : "MQTT has been disconnected and the scan snapshot is frozen, but the warehouse staging request failed before a reference id was returned. Retry submit once the backend endpoint is ready."
      );
    }
  }, [
    auditPhase,
    auditApiSessionId,
    auditWarehouseId,
    auditWarehouseIds,
    activeWarehouseIndex,
    frozenItems,
    liveItems,
    submittedMatchedTagIds,
    submittedReferenceId,
    submittedStagingList,
    submittedTagIds,
    reconcileReportWithSession,
    refreshWarehouseAccess,
    user?.employeeId,
  ]);

  const isScanning = auditPhase === "scanning";
  const hasNextWarehouse = activeWarehouseIndex < auditWarehouseIds.length - 1;
  const activeAuditWarehouseId =
    auditWarehouseIds[activeWarehouseIndex] ?? auditWarehouseId;
  const proceedToNextWarehouse = useCallback(async () => {
    if (!hasNextWarehouse || auditPhase === "submitting") {
      return;
    }

    const nextIndex = activeWarehouseIndex + 1;
    const nextWarehouseId = auditWarehouseIds[nextIndex];

    if (!nextWarehouseId) {
      return;
    }

    setActiveWarehouseIndex(nextIndex);
    await prepareWarehouseAudit(nextWarehouseId, {
      preserveMultiWarehouseSession: true,
    });
  }, [
    activeWarehouseIndex,
    auditPhase,
    auditWarehouseIds,
    hasNextWarehouse,
    prepareWarehouseAudit,
  ]);
  const canSubmit =
    (auditPhase === "scanning" && liveItems.length > 0) ||
    (auditPhase === "paused" && (submittedTagIds.length > 0 || frozenItems.length > 0)) ||
    (auditPhase === "submitError" && submittedTagIds.length > 0);
  const canPause = auditPhase === "scanning" && liveItems.length > 0 && !isPausingAudit;

  return {
    items,
    isScanning,
    auditPhase,
    canSubmit,
    canPause,
    isPausingAudit,
    isRestartingAudit,
    submitError,
    connectionStatus,
    manualAssetId,
    setManualAssetId,
    prepareWarehouseAudit,
    prepareMultiWarehouseAudit,
    startAudit,
    restartAudit,
    scanAssetCode,
    addManualAsset,
    loadExtraTagProductDetails,
    saveExtraTagProductDetails,
    pauseAudit,
    submitAudit,
    proceedToNextWarehouse,
    resetAudit,
    summary,
    auditWarehouseId: activeAuditWarehouseId,
    auditMqttMachineId,
    activeWarehouseIndex,
    auditWarehouseIds,
    hasNextWarehouse,
    pendingMissingItems,
    resolvedMisplacedItems,
    expectedAssetCount,
    isPreparingWarehouse,
  };
}










