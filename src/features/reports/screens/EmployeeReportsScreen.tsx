import { useState } from "@/utils/appLogger";
import {
  AuditReportFields,
  AuditScanItem,
} from "@/features/audits/data/auditScanData";
import {
  AuditReportTone,
  AuditSummary,
  WarehouseTagLocationItem,
} from "@/features/audits/types/audit";
import { useAuthSession } from "@/features/auth/hooks/useAuthSession";
import {
  PersistedAuditReportSession,
  getAuditReportSessionsForUser,
} from "@/features/reports/state/auditReportSessionStore";
import {
  LatestAuditReport,
  LatestAuditReportExcelRow,
  LatestAuditReportWarehouseSection,
} from "@/features/reports/state/latestAuditReportStore";
import { WarehouseSummary } from "@/models/warehouse";
import { EmployeeReportApiItem, apiService } from "@/network/ApiService";
import { adminTheme } from "@/theme/adminTheme";
import { Feather } from "@expo/vector-icons";
import { router } from "expo-router";
import { ReactNode, useEffect, useMemo } from "react";
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from "react-native";
import DatePicker from "react-native-date-picker";

type EmployeeReportSummary = {
  id: string;
  title: string;
  location: string;
  completedAt: string;
  scannedLabel: string;
  referenceId: string;
  status: "Submitted";
  report: LatestAuditReport;
};

type EmployeeReportsScreenProps = {
  onSelectReport: (report: LatestAuditReport) => void;
  onOpenWarehouseReport?: () => void;
  subjectUserId?: string | null;
  title?: string;
  subtitle?: string;
  accentColor?: string;
  showOpenScanButton?: boolean;
  headerControls?: ReactNode;
  loadingMessage?: string;
  emptyMessage?: string;
  missingSubjectMessage?: string;
  retryButtonColor?: string;
};

type AuditReportAsset = Record<string, unknown>;

type AuditComparisonAsset = AuditReportAsset & {
  ProductId?: number | string;
  ProductID?: number | string;
  productId?: number | string;
  TagId?: string | number | null;
  ID?: string | number | null;
};

function formatCompactDate(value: string | null) {
  if (!value) {
    return "Unknown date";
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "Unknown date";
  }

  return date.toLocaleString("en-US", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatSummaryDate(value: string | null) {
  if (!value) {
    return "Unknown date";
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "Unknown date";
  }

  return date.toLocaleString("en-US", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function getTodayDate() {
  const today = new Date();
  return new Date(today.getFullYear(), today.getMonth(), today.getDate());
}

function formatDateForApi(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");

  return `${year}-${month}-${day}`;
}

function formatDateInputValue(date: Date) {
  return formatDateForApi(date);
}

function formatDateFilterLabel(date: Date) {
  return date.toLocaleDateString("en-US", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

function normalizeDateOnly(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function getDateKeyFromValue(value: string | null | undefined) {
  if (!value) {
    return null;
  }

  const isoDateMatch = value.match(/^(\d{4}-\d{2}-\d{2})/);

  if (isoDateMatch) {
    return isoDateMatch[1];
  }

  const parsed = new Date(value);

  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  return formatDateForApi(parsed);
}

function filterReportsByDateRange(
  items: EmployeeReportApiItem[],
  startDate: Date,
  endDate: Date
) {
  const startKey = formatDateForApi(normalizeDateOnly(startDate));
  const endKey = formatDateForApi(normalizeDateOnly(endDate));

  return items.filter((item) => {
    const scanningDateKey = getDateKeyFromValue(item.ScanningDate);

    if (!scanningDateKey) {
      return false;
    }

    return scanningDateKey >= startKey && scanningDateKey <= endKey;
  });
}

function resolveReferenceId(item: EmployeeReportApiItem, index: number) {
  const directReference =
    (typeof item.RefrenceId === "string" && item.RefrenceId.trim()) ||
    (typeof item.ReferenceId === "string" && item.ReferenceId.trim());

  if (directReference) {
    return directReference;
  }

  const scannedAt = item.ScanningDate ?? `row-${index}`;
  return `warehouse-${String(item.WareHouseId)}-${scannedAt}`;
}

function resolveSessionId(item: EmployeeReportApiItem) {
  const directSessionId =
    (typeof item.SessionId === "string" && item.SessionId.trim()) ||
    (typeof item.sessionId === "string" && item.sessionId.trim());

  return directSessionId || null;
}

function resolveFallbackBatchId(item: EmployeeReportApiItem) {
  const scannedAt = new Date(item.ScanningDate ?? "");

  if (Number.isNaN(scannedAt.getTime())) {
    return null;
  }

  const batchDate = formatDateForApi(scannedAt);
  const batchHour = String(scannedAt.getHours()).padStart(2, "0");
  const batchMinute = String(Math.floor(scannedAt.getMinutes() / 10) * 10).padStart(2, "0");

  return `batch:${batchDate}T${batchHour}:${batchMinute}`;
}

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

function parseNumericId(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

function getTagKey(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }

  return null;
}

function getComparisonKey(
  asset: AuditComparisonAsset,
  fallbackKey: string
): string {
  const tagKey =
    getTagKey(asset.TagId) ??
    getTagKey(asset.ID) ??
    pickString(asset, ["TAG_ID", "TagID", "tagId"]);

  if (tagKey) {
    return `tag:${tagKey.toUpperCase()}`;
  }

  const rawProductId =
    parseNumericId(asset.ProductId) ??
    parseNumericId(asset.ProductID) ??
    parseNumericId(asset.productId);
  const productId =
    rawProductId !== null && rawProductId !== 0 ? rawProductId : null;

  if (productId !== null) {
    return `product:${productId}`;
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
  response: Record<string, unknown>,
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

function pickAuditComparisonArrays(response: Record<string, unknown>): {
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

function getReportAssetTagId(
  asset: AuditReportAsset,
  fallbackTagId?: string
): string {
  return (
    pickString(asset, ["TagId", "TAG_ID", "TagID", "tagId"]) ??
    fallbackTagId ??
    "UNKNOWN-TAG"
  );
}

function getReportAssetTitle(
  asset: AuditReportAsset,
  tone: AuditReportTone,
  tagId: string
): string {
  return (
    pickString(asset, ["ProductName", "Title", "Name", "ItemName"]) ??
    (tone === "missing"
      ? "Missing Asset"
      : tone === "extra"
        ? "Extra Asset"
        : `RFID Asset ${tagId}`)
  );
}

function getReportAssetSubtitle(
  asset: AuditReportAsset,
  tone: AuditReportTone,
  tagId: string
): string {
  const directSubtitle = pickString(asset, ["Subtitle", "Description", "StatusText"]);

  if (directSubtitle) {
    return directSubtitle;
  }

  const subtitleParts = [
    tagId,
    pickString(asset, ["ProductCode"]),
    pickString(asset, ["ManufecturName"]),
    pickString(asset, ["ModelNo"]),
  ].filter(Boolean);

  if (subtitleParts.length > 1) {
    return subtitleParts.join(" - ");
  }

  if (tone === "missing") {
    return `${tagId} - Expected asset not scanned`;
  }

  if (tone === "pending") {
    return "Yet to scan";
  }

  if (tone === "extra") {
    return `${tagId} - Found during audit but not expected`;
  }

  return `${tagId} - Present in audit`;
}

function getReportAssetFields(asset: AuditReportAsset): AuditReportFields {
  return {
    hsnCode: pickString(asset, ["HSNCode"]) ?? undefined,
    productCode: pickString(asset, ["ProductCode"]) ?? undefined,
    modelNoAndCatelog:
      pickString(asset, ["modelNo_and_catelog"]) ??
      pickString(asset, ["ModelNo", "ModelNoAndCatelog"]) ??
      undefined,
  };
}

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

function getWarehouseLocationName(location: WarehouseTagLocationItem): string | null {
  return (
    pickString(location, [
      "WareHouseName",
      "WarehouseName",
      "warehouseName",
      "ExpectedWarehouseName",
      "OriginalWarehouseName",
    ]) ?? null
  );
}

function getWarehouseOriginLabel(
  locations: WarehouseTagLocationItem[],
  currentWarehouseId?: string | null
) {
  const location = locations.find((entry) => {
    const warehouseId = getWarehouseLocationId(entry);

    return Boolean(warehouseId && warehouseId !== currentWarehouseId);
  });

  if (!location) {
    return "";
  }

  const warehouseId = getWarehouseLocationId(location);

  if (!warehouseId) {
    return "";
  }

  return getWarehouseLocationName(location) ?? `Warehouse ${warehouseId}`;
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

function replaceGenericExtraSubtitle(item: AuditScanItem, sourceLabel: string) {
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

async function enrichReportExtraItemsWithWarehouseOrigin(
  items: AuditScanItem[],
  currentWarehouseId?: string | null
) {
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
      const sourceLabel = getWarehouseOriginLabel(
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

      return sourceLabel
        ? replaceGenericExtraSubtitle(enrichedItem, sourceLabel)
        : enrichedItem;
    });
  } catch (error) {
    console.warn("Failed to enrich report extra assets with warehouse origin:", error);
    return items;
  }
}

function buildExcelRowsFromReportItems(
  items: AuditScanItem[],
  warehouseName: string,
  observedAt: string | null
): LatestAuditReportExcelRow[] {
  return items.map((item, index) => ({
    sno: index + 1,
    newCostCentre: warehouseName,
    costCentreDescription:
      item.reportFields?.hsnCode ?? item.extraProductDetails?.HSNCode ?? "",
    newFunctionalLocation: item.tone === "missing" ? "" : warehouseName,
    assetNo:
      item.reportFields?.productCode ??
      item.extraProductDetails?.ProductCode ??
      "",
    plantNo:
      item.reportFields?.modelNoAndCatelog ??
      item.extraProductDetails?.ModelNo ??
      "",
    plantIdentification: item.title,
    rfidTaggingPosition: item.id,
    quantity: "1",
    auditStart: observedAt ?? "",
    auditEnd: observedAt ?? "",
    auditStatus: item.tone === "pending" ? "Yet to scan" : item.tone === "missing" ? "Missing" : item.tone === "extra" ? "Extra" : "Found",
  }));
}

async function buildDetailedEmployeeReport(
  baseReport: LatestAuditReport,
  comparisonResponse: Record<string, unknown>,
  fallbackLocation?: string | null
): Promise<LatestAuditReport> {
  const responseRecord = comparisonResponse as Record<string, unknown>;
  const explicitFound = filterComparisonAssets(
    responseRecord.FoundAssets ??
      responseRecord.FoundItems ??
      responseRecord.Found
  );
  const explicitMissing = filterComparisonAssets(
    responseRecord.MissingAssets ??
      responseRecord.MissingItems ??
      responseRecord.Missing
  );
  const explicitExtra = filterComparisonAssets(
    responseRecord.ExtraAssets ??
      responseRecord.ExtraItems ??
      responseRecord.Extra
  );

  let foundItems: AuditScanItem[] = [];
  let missingItems: AuditScanItem[] = [];
  let extraItems: AuditScanItem[] = [];
  let summary: AuditSummary;

  if (explicitFound.length || explicitMissing.length || explicitExtra.length) {
    foundItems = explicitFound.map((asset) =>
      mapReportAssetToAuditItem("found", asset)
    );
    missingItems = explicitMissing.map((asset) =>
      mapReportAssetToAuditItem("missing", asset)
    );
    extraItems = explicitExtra.map((asset) =>
      mapReportAssetToAuditItem("extra", asset)
    );

    summary = {
      found: foundItems.length,
      missing: missingItems.length,
      extra: extraItems.length,
      scanned: foundItems.length + extraItems.length,
      expected: foundItems.length + missingItems.length,
    };
  } else {
    const { scannedAssets, warehouseAssets } =
      pickAuditComparisonArrays(responseRecord);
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

    foundItems = warehouseEntries
      .filter((entry) => scannedByKey.has(entry.key))
      .map((entry) =>
        mapReportAssetToAuditItem(
          "found",
          scannedByKey.get(entry.key)?.asset ?? entry.asset,
          getReportAssetTagId(entry.asset)
        )
      );

    missingItems = warehouseEntries
      .filter((entry) => !scannedByKey.has(entry.key))
      .map((entry) =>
        mapReportAssetToAuditItem(
          "missing",
          entry.asset,
          getReportAssetTagId(entry.asset)
        )
      );

    extraItems = scannedEntries
      .filter((entry) => !warehouseByKey.has(entry.key))
      .map((entry) =>
        mapReportAssetToAuditItem(
          "extra",
          entry.asset,
          getReportAssetTagId(entry.asset)
        )
      );

    summary = {
      found: foundItems.length,
      missing: missingItems.length,
      extra: extraItems.length,
      scanned: scannedEntries.length,
      expected: warehouseEntries.length,
    };
  }

  const observedAt =
    pickString(responseRecord, ["ObservedAt", "ScanningDate"]) ??
    baseReport.observedAt;
  const location =
    pickString(responseRecord, ["Location"]) ??
    fallbackLocation?.trim() ??
    baseReport.location;
  const matchingSection = baseReport.warehouseSections?.find(
    (section) =>
      section.referenceId?.trim() === baseReport.referenceId?.trim()
  );
  const detailItems = await enrichReportExtraItemsWithWarehouseOrigin(
    [...foundItems, ...missingItems, ...extraItems],
    matchingSection?.warehouseId
  );
  const excelRows = buildExcelRowsFromReportItems(
    detailItems,
    location,
    observedAt
  );

  return {
    ...baseReport,
    location,
    mobileMeta: observedAt ? `${location} - ${formatCompactDate(observedAt)}` : location,
    desktopMeta: observedAt ? `${location} - ${formatCompactDate(observedAt)}` : location,
    observedAt,
    summary,
    items: detailItems,
    excelRows,
    warehouseSections: [
      {
        warehouseId: matchingSection?.warehouseId ?? null,
        warehouseName: location,
        referenceId: baseReport.referenceId,
        observedAt,
        summary,
        items: detailItems,
        excelRows,
      },
    ],
  };
}

function splitReferenceIds(value: string | null | undefined) {
  return Array.from(
    new Set(
      value
        ?.split(",")
        .map((referenceId) => referenceId.trim())
        .filter(Boolean) ?? []
    )
  );
}

function getWarehouseLabelForReference(
  report: LatestAuditReport,
  referenceId: string,
  index: number
) {
  const referenceLookup = new Map(
    report.warehouseSections
      ?.map((section) => [section.referenceId?.trim(), section.warehouseName] as const)
      .filter((entry): entry is [string, string] =>
        Boolean(entry[0] && entry[1]?.trim())
      ) ?? []
  );
  const sectionLabel = referenceLookup.get(referenceId.trim());

  if (sectionLabel) {
    return sectionLabel;
  }

  const sectionWarehouseName = report.warehouseSections?.[index]?.warehouseName?.trim();

  if (sectionWarehouseName) {
    return sectionWarehouseName;
  }

  const warehouseId = report.warehouseSections?.[index]?.warehouseId?.trim();

  if (warehouseId) {
    return `Warehouse ${warehouseId}`;
  }

  const selectedWarehouseIds = report.location.match(/\d+/g) ?? [];
  const selectedWarehouseId = selectedWarehouseIds[index];

  return selectedWarehouseId ? `Warehouse ${selectedWarehouseId}` : report.location;
}

function buildCombinedDetailedReport(
  baseReport: LatestAuditReport,
  reports: LatestAuditReport[]
): LatestAuditReport {
  if (reports.length === 0) {
    return baseReport;
  }

  const summary = reports.reduce<AuditSummary>(
    (total, report) => ({
      found: total.found + report.summary.found,
      missing: total.missing + report.summary.missing,
      extra: total.extra + report.summary.extra,
      scanned: total.scanned + report.summary.scanned,
      expected: (total.expected ?? 0) + (report.summary.expected ?? 0),
    }),
    { found: 0, missing: 0, extra: 0, scanned: 0, expected: 0 }
  );
  const warehouseSections: LatestAuditReportWarehouseSection[] = reports.map(
    (report, index) => ({
      warehouseId:
        baseReport.warehouseSections?.[index]?.warehouseId ??
        report.location.match(/\d+/)?.[0] ??
        null,
      warehouseName: report.location,
      referenceId: report.referenceId,
      observedAt: report.observedAt,
      summary: report.summary,
      items: report.items,
      excelRows: buildExcelRowsFromReportItems(
        report.items,
        report.location,
        report.observedAt
      ),
    })
  );
  const items = reports.flatMap((report) => report.items);

  return {
    ...baseReport,
    summary,
    items,
    excelRows: buildExcelRowsFromReportItems(
      items,
      baseReport.location,
      baseReport.observedAt
    ),
    warehouseSections,
  };
}

function resolveWarehouseName(
  warehouseId: string | number | null | undefined,
  warehouses: WarehouseSummary[]
) {
  if (warehouseId === null || warehouseId === undefined) {
    return null;
  }

  const normalizedId = String(warehouseId).trim();

  if (!normalizedId) {
    return null;
  }

  return (
    warehouses.find(
      (warehouse) => String(warehouse.id).trim() === normalizedId
    )?.name?.trim() ?? null
  );
}

function getWarehouseLabels(
  warehouseIds: string[],
  warehouses: WarehouseSummary[]
) {
  return warehouseIds.map((warehouseId) => {
    const warehouseName = resolveWarehouseName(warehouseId, warehouses);
    return warehouseName ?? `Warehouse ${warehouseId}`;
  });
}

function getReportItemWarehouseLabel(
  reportItems: EmployeeReportApiItem[],
  warehouses: WarehouseSummary[]
) {
  const warehouseIds = Array.from(
    new Set(reportItems.map((item) => String(item.WareHouseId)).filter(Boolean))
  );
  const warehouseLabels = getWarehouseLabels(warehouseIds, warehouses);

  if (warehouseLabels.length === 1) {
    return {
      warehouseId: warehouseIds[0] ?? null,
      warehouseName: warehouseLabels[0],
    };
  }

  return {
    warehouseId: warehouseIds.length === 1 ? warehouseIds[0] : null,
    warehouseName:
      warehouseLabels.length > 1
        ? `Warehouses ${warehouseLabels.join(", ")}`
        : "Unknown warehouse",
  };
}

function getEmployeeReportFields(item: EmployeeReportApiItem): AuditReportFields {
  const record = item as Record<string, unknown>;

  return {
    hsnCode: pickString(record, ["HSNCode"]) ?? undefined,
    productCode: pickString(record, ["ProductCode"]) ?? undefined,
    modelNoAndCatelog: pickString(record, ["modelNo_and_catelog"]) ?? undefined,
  };
}

function getEmployeeReportProductName(item: EmployeeReportApiItem) {
  const record = item as Record<string, unknown>;

  return (
    pickString(record, ["ProductName", "Title", "Name", "ItemName"]) ??
    `Product ${String(item.ProductId)}`
  );
}

function buildEmployeeReportExcelRows(
  reportItems: EmployeeReportApiItem[],
  warehouseName: string,
  observedAt: string | null
): LatestAuditReportExcelRow[] {
  return reportItems.map((item, index) => {
    const fields = getEmployeeReportFields(item);
    const tagId = String(item.TagId ?? item.ProductId ?? "UNKNOWN-TAG");

    return {
      sno: index + 1,
      newCostCentre: warehouseName,
      costCentreDescription: fields.hsnCode ?? "",
      newFunctionalLocation: warehouseName,
      assetNo: fields.productCode ?? "",
      plantNo: fields.modelNoAndCatelog ?? "",
      plantIdentification: getEmployeeReportProductName(item),
      rfidTaggingPosition: tagId,
      quantity: "1",
      auditStart: observedAt ?? "",
      auditEnd: observedAt ?? "",
    };
  });
}

function buildEmployeeReports(
  items: EmployeeReportApiItem[],
  savedSessions: PersistedAuditReportSession[] = [],
  accessibleWarehouses: WarehouseSummary[] = [],
  forcedSessionId?: string | null
): EmployeeReportSummary[] {
  if (items.length === 0) {
    return [];
  }

  const groupedReports = new Map<string, EmployeeReportApiItem[]>();
  const sessionByReferenceId = new Map<string, PersistedAuditReportSession>();

  savedSessions.forEach((session) => {
    session.referenceIds.forEach((referenceId) => {
      const normalizedReferenceId = referenceId.trim();

      if (normalizedReferenceId && session.sessionId?.trim()) {
        sessionByReferenceId.set(normalizedReferenceId, session);
      }
    });
  });

  items.forEach((item, index) => {
    const referenceId = resolveReferenceId(item, index);
    const savedSession = sessionByReferenceId.get(referenceId);
    const groupId =
      forcedSessionId?.trim() ||
      resolveSessionId(item) ||
      savedSession?.sessionId?.trim() ||
      resolveFallbackBatchId(item) ||
      referenceId;
    const existingItems = groupedReports.get(groupId) ?? [];
    existingItems.push(item);
    groupedReports.set(groupId, existingItems);
  });

  return Array.from(groupedReports.entries())
    .map(([groupId, reportItems]) => {
      const orderedItems = [...reportItems].sort((left, right) => {
        const leftTime = new Date(left.ScanningDate ?? "").getTime() || 0;
        const rightTime = new Date(right.ScanningDate ?? "").getTime() || 0;
        return rightTime - leftTime;
      });
      const seenReportTags = new Set<string>();
      const sortedItems = orderedItems.filter((item, index) => {
        const currentReferenceId = resolveReferenceId(item, index);
        const tagId = String(item.TagId ?? "").trim().toUpperCase();

        if (!tagId) {
          return true;
        }

        const key = `${currentReferenceId}:tag:${tagId}`;

        if (seenReportTags.has(key)) {
          return false;
        }

        seenReportTags.add(key);
        return true;
      });

      const latestItem = sortedItems[0];
      const newestFirstReferenceIds = Array.from(
        new Set(sortedItems.map((item, index) => resolveReferenceId(item, index)))
      );
      const savedSession =
        savedSessions.find((session) => session.sessionId?.trim() === groupId) ??
        newestFirstReferenceIds
        .map((referenceId) => sessionByReferenceId.get(referenceId))
        .find((session): session is PersistedAuditReportSession =>
          Boolean(session?.sessionId?.trim())
        );
      const referenceIndexes = new Map<string, number>();
      const earliestReferenceTimes = new Map<string, number>();
      reportItems.forEach((item, index) => {
        const currentReferenceId = resolveReferenceId(item, index);
        if (!referenceIndexes.has(currentReferenceId)) {
          referenceIndexes.set(currentReferenceId, index);
        }

        const scannedAt = new Date(item.ScanningDate ?? "").getTime();
        if (Number.isFinite(scannedAt)) {
          const previousTime = earliestReferenceTimes.get(currentReferenceId);
          earliestReferenceTimes.set(
            currentReferenceId,
            previousTime === undefined ? scannedAt : Math.min(previousTime, scannedAt)
          );
        }
      });
      const chronologicalReferenceIds = [...newestFirstReferenceIds].sort((left, right) => {
        const leftTime = earliestReferenceTimes.get(left);
        const rightTime = earliestReferenceTimes.get(right);
        if (leftTime !== undefined && rightTime !== undefined && leftTime !== rightTime) {
          return leftTime - rightTime;
        }
        return (referenceIndexes.get(left) ?? 0) - (referenceIndexes.get(right) ?? 0);
      });
      const remainingReferenceIds = new Set(newestFirstReferenceIds);
      const sessionOrderedReferenceIds = (savedSession?.referenceIds ?? [])
        .map((referenceId) => referenceId.trim())
        .filter((referenceId) => remainingReferenceIds.delete(referenceId));
      const referenceIds = [
        ...sessionOrderedReferenceIds,
        ...chronologicalReferenceIds.filter((referenceId) =>
          remainingReferenceIds.delete(referenceId)
        ),
      ];
      const sessionId =
        forcedSessionId?.trim() ||
        (latestItem ? resolveSessionId(latestItem) : null) ||
        savedSession?.sessionId?.trim() ||
        null;
      const referenceId = referenceIds.length > 0 ? referenceIds.join(", ") : groupId;
      const observedAt = latestItem?.ScanningDate ?? null;
      const warehouseIds = Array.from(
        new Set(
          referenceIds
            .map((currentReferenceId) => {
              const warehouseItem = sortedItems.find(
                (item, index) => resolveReferenceId(item, index) === currentReferenceId
              );
              return warehouseItem ? String(warehouseItem.WareHouseId) : "";
            })
            .filter(Boolean)
        )
      );
      const warehouseLabels = getWarehouseLabels(warehouseIds, accessibleWarehouses);
      const location =
        warehouseLabels.length === 1
          ? warehouseLabels[0]
          : warehouseLabels.length > 1
          ? `Warehouses ${warehouseLabels.join(", ")}`
          : "Unknown warehouse";
      const title =
        warehouseLabels.length === 1
          ? `${warehouseLabels[0]} Report`
          : `Warehouses ${warehouseLabels.join(", ")} Report`;
      const warehouseSections: LatestAuditReportWarehouseSection[] =
        referenceIds.map((currentReferenceId) => {
          const referenceItems = sortedItems.filter(
            (item, index) => resolveReferenceId(item, index) === currentReferenceId
          );
          const { warehouseId, warehouseName } = getReportItemWarehouseLabel(
            referenceItems,
            accessibleWarehouses
          );

          return {
            warehouseId,
            warehouseName,
            referenceId: currentReferenceId,
            observedAt: referenceItems[0]?.ScanningDate ?? observedAt,
            summary: {
              found: referenceItems.length,
              missing: 0,
              extra: 0,
              scanned: referenceItems.length,
              expected: referenceItems.length,
            },
            items: [],
            excelRows: buildEmployeeReportExcelRows(
              referenceItems,
              warehouseName,
              referenceItems[0]?.ScanningDate ?? observedAt
            ),
          };
        });
      const excelRows = buildEmployeeReportExcelRows(
        sortedItems,
        location,
        observedAt
      );
      const report: LatestAuditReport = {
        title,
        location,
        mobileMeta: observedAt ? `${location} - ${formatCompactDate(observedAt)}` : location,
        desktopMeta: observedAt ? `${location} - ${formatCompactDate(observedAt)}` : location,
        status: "Submitted",
        sessionId,
        referenceId,
        observedAt,
        summary: {
          found: sortedItems.length,
          missing: 0,
          extra: 0,
          scanned: sortedItems.length,
          expected: sortedItems.length,
        },
        items: sortedItems.map((item) => {
          const tagId = String(item.TagId ?? item.ProductId ?? "UNKNOWN-TAG");
          const fields = getEmployeeReportFields(item);
          const productName = getEmployeeReportProductName(item);

          return {
            id: tagId,
            title: productName,
            subtitle: `${location} - Product ${String(item.ProductId)}`,
            tone: "found" as const,
            icon: "plus-square",
            reportFields: fields,
          };
        }),
        excelRows,
        warehouseSections,
      };

      return {
        id: referenceId,
        title,
        location,
        completedAt: formatSummaryDate(observedAt),
        scannedLabel: `${report.summary.scanned} scanned`,
        referenceId,
        status: "Submitted" as const,
        report,
      };
    })
    .sort((left, right) => {
      const leftTime = new Date(left.report.observedAt ?? "").getTime() || 0;
      const rightTime = new Date(right.report.observedAt ?? "").getTime() || 0;
      return rightTime - leftTime;
    });
}

function ReportStatus() {
  return (
    <View
      className="rounded-full px-3 py-1"
      style={{ backgroundColor: adminTheme.successBg }}
    >
      <Text className="text-xs font-medium" style={{ color: adminTheme.successText }}>
        Submitted
      </Text>
    </View>
  );
}

function EmptyState({
  message,
  onRetry,
  retryButtonColor,
}: {
  message: string;
  onRetry?: () => void;
  retryButtonColor?: string;
}) {
  return (
    <View
      className="rounded-[20px] border px-5 py-5"
      style={{ borderColor: adminTheme.border, backgroundColor: adminTheme.surface }}
    >
      <Text className="text-base" style={{ color: adminTheme.slateSoft }}>
        {message}
      </Text>
      {onRetry ? (
        <Pressable
          onPress={onRetry}
          className="mt-4 self-start rounded-xl px-4 py-2.5"
          style={{ backgroundColor: retryButtonColor ?? adminTheme.employeePrimary }}
        >
          <Text className="text-sm font-semibold text-white">Retry</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function DateRangeControls({
  startDate,
  endDate,
  onChangeStartDate,
  onChangeEndDate,
  onApply,
  accentColor,
  isLoading,
}: {
  startDate: Date;
  endDate: Date;
  onChangeStartDate: (date: Date) => void;
  onChangeEndDate: (date: Date) => void;
  onApply: () => void;
  accentColor: string;
  isLoading: boolean;
}) {
  const [isStartPickerOpen, setIsStartPickerOpen] = useState(false);
  const [isEndPickerOpen, setIsEndPickerOpen] = useState(false);

  return (
    <View
      className="rounded-[20px] border px-4 py-4"
      style={{ borderColor: adminTheme.border, backgroundColor: adminTheme.surface }}
    >
      <Text className="text-sm font-medium" style={{ color: adminTheme.slateSoft }}>
        Date range
      </Text>

      <View className="mt-3 flex-row flex-wrap items-center" style={{ gap: 10 }}>
        {Platform.OS === "web" ? (
          <>
            <input
              type="date"
              value={formatDateInputValue(startDate)}
              onChange={(event) => {
                const nextDate = new Date(event.target.value);

                if (!Number.isNaN(nextDate.getTime())) {
                  onChangeStartDate(nextDate);
                }
              }}
              style={{
                padding: "8px 12px",
                borderRadius: "12px",
                border: `1px solid ${adminTheme.border}`,
                backgroundColor: adminTheme.surfaceAlt,
                color: adminTheme.slate,
              }}
            />
            <input
              type="date"
              value={formatDateInputValue(endDate)}
              onChange={(event) => {
                const nextDate = new Date(event.target.value);

                if (!Number.isNaN(nextDate.getTime())) {
                  onChangeEndDate(nextDate);
                }
              }}
              style={{
                padding: "8px 12px",
                borderRadius: "12px",
                border: `1px solid ${adminTheme.border}`,
                backgroundColor: adminTheme.surfaceAlt,
                color: adminTheme.slate,
              }}
            />
          </>
        ) : (
          <>
            <Pressable
              onPress={() => setIsStartPickerOpen(true)}
              className="rounded-xl border px-3 py-2.5"
              style={{
                borderColor: adminTheme.border,
                backgroundColor: adminTheme.surfaceAlt,
              }}
            >
              <Text style={{ color: adminTheme.slate }}>
                {formatDateFilterLabel(startDate)}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => setIsEndPickerOpen(true)}
              className="rounded-xl border px-3 py-2.5"
              style={{
                borderColor: adminTheme.border,
                backgroundColor: adminTheme.surfaceAlt,
              }}
            >
              <Text style={{ color: adminTheme.slate }}>
                {formatDateFilterLabel(endDate)}
              </Text>
            </Pressable>
          </>
        )}

        <Pressable
          onPress={onApply}
          disabled={isLoading}
          className="rounded-xl px-4 py-2.5"
          style={{
            backgroundColor: accentColor,
            opacity: isLoading ? 0.75 : 1,
          }}
        >
          <Text className="text-sm font-semibold text-white">
            {isLoading ? "Loading..." : "Go"}
          </Text>
        </Pressable>
      </View>

      {Platform.OS !== "web" ? (
        <>
          <DatePicker
            modal
            open={isStartPickerOpen}
            date={startDate}
            mode="date"
            onConfirm={(date) => {
              setIsStartPickerOpen(false);
              onChangeStartDate(date);
            }}
            onCancel={() => setIsStartPickerOpen(false)}
          />
          <DatePicker
            modal
            open={isEndPickerOpen}
            date={endDate}
            mode="date"
            onConfirm={(date) => {
              setIsEndPickerOpen(false);
              onChangeEndDate(date);
            }}
            onCancel={() => setIsEndPickerOpen(false)}
          />
        </>
      ) : null}
    </View>
  );
}

function SearchFilterControls({
  searchQuery,
  onSearchChange,
  selectedWarehouse,
  onWarehouseChange,
  availableWarehouses,
  accentColor,
}: {
  searchQuery: string;
  onSearchChange: (query: string) => void;
  selectedWarehouse: string | null;
  onWarehouseChange: (warehouse: string | null) => void;
  availableWarehouses: string[];
  accentColor: string;
}) {
  return (
    <View
      className="rounded-[20px] border px-4 py-4"
      style={{ borderColor: adminTheme.border, backgroundColor: adminTheme.surface }}
    >
      <Text className="text-sm font-medium" style={{ color: adminTheme.slateSoft }}>
        Search & Filter
      </Text>

      <View className="mt-3 gap-3">
        {/* Search Bar */}
        <View
          className="flex-row items-center rounded-xl border px-3 py-2.5"
          style={{ borderColor: adminTheme.border, backgroundColor: adminTheme.surfaceAlt }}
        >
          <Feather name="search" size={16} color={adminTheme.muted} />
          <TextInput
            placeholder="Search by employee name, location, or product..."
            value={searchQuery}
            onChangeText={onSearchChange}
            placeholderTextColor={adminTheme.muted}
            className="ml-2 flex-1 text-sm"
            style={{ color: adminTheme.slate }}
          />
          {searchQuery ? (
            <Pressable onPress={() => onSearchChange("")}>
              <Feather name="x" size={16} color={adminTheme.muted} />
            </Pressable>
          ) : null}
        </View>

        {/* Warehouse Filter */}
        {availableWarehouses.length > 0 ? (
          <View className="gap-2">
            <Text className="text-xs" style={{ color: adminTheme.muted }}>
              Warehouse
            </Text>
            <View className="flex-row flex-wrap gap-2">
              <Pressable
                onPress={() => onWarehouseChange(null)}
                className="rounded-full px-3 py-2"
                style={{
                  backgroundColor:
                    selectedWarehouse === null ? accentColor : adminTheme.surfaceAlt,
                }}
              >
                <Text
                  className="text-xs font-medium"
                  style={{
                    color:
                      selectedWarehouse === null
                        ? "white"
                        : adminTheme.slate,
                  }}
                >
                  All
                </Text>
              </Pressable>

              {availableWarehouses.map((warehouse) => (
                <Pressable
                  key={warehouse}
                  onPress={() => onWarehouseChange(warehouse)}
                  className="rounded-full px-3 py-2"
                  style={{
                    backgroundColor:
                      selectedWarehouse === warehouse
                        ? accentColor
                        : adminTheme.surfaceAlt,
                  }}
                >
                  <Text
                    className="text-xs font-medium"
                    style={{
                      color:
                        selectedWarehouse === warehouse
                          ? "white"
                          : adminTheme.slate,
                    }}
                  >
                    {warehouse}
                  </Text>
                </Pressable>
              ))}
            </View>
          </View>
        ) : null}
      </View>
    </View>
  );
}

function WarehouseReportSection({
  onOpen,
  accentColor,
}: {
  onOpen?: () => void;
  accentColor: string;
}) {
  if (!onOpen) {
    return null;
  }

  return (
    <View
      className="mb-5 rounded-[18px] border bg-white px-4 py-4"
      style={{ borderColor: adminTheme.border }}
    >
      <Text className="text-sm font-semibold" style={{ color: adminTheme.slate }}>
        Warehouse wise report
      </Text>
      <Text className="mt-2 text-sm" style={{ color: adminTheme.muted }}>
        View assets grouped by warehouse and compare warehouse-level audit totals.
      </Text>
      <Pressable
        onPress={onOpen}
        className="mt-4 rounded-xl px-4 py-2"
        style={{ backgroundColor: accentColor }}
      >
        <Text className="text-sm font-semibold text-white">Open warehouse report</Text>
      </Pressable>
    </View>
  );
}

function DesktopEmployeeReports({
  reports,
  isLoading,
  errorMessage,
  loadingReferenceId,
  onRetry,
  onSelectReport,
  onOpenWarehouseReport,
  title,
  subtitle,
  accentColor,
  showOpenScanButton,
  headerControls,
  loadingMessage,
  emptyMessage,
  missingSubjectMessage,
  hasSubjectUserId,
  retryButtonColor,
  searchQuery,
  onSearchChange,
  selectedWarehouse,
  onWarehouseChange,
  availableWarehouses,
  filteredReports,
}: {
  reports: EmployeeReportSummary[];
  isLoading: boolean;
  errorMessage: string | null;
  loadingReferenceId: string | null;
  onRetry: () => void;
  onSelectReport: (report: LatestAuditReport) => void;
  onOpenWarehouseReport?: () => void;
  title: string;
  subtitle: string;
  accentColor: string;
  showOpenScanButton: boolean;
  headerControls?: ReactNode;
  loadingMessage: string;
  emptyMessage: string;
  missingSubjectMessage: string;
  hasSubjectUserId: boolean;
  retryButtonColor: string;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  selectedWarehouse: string | null;
  onWarehouseChange: (warehouse: string | null) => void;
  availableWarehouses: string[];
  filteredReports: EmployeeReportSummary[];
}) {
  return (
    <ScrollView
      className="flex-1"
      contentContainerStyle={{ paddingHorizontal: 20, paddingVertical: 20 }}
      showsVerticalScrollIndicator={false}
    >
      <View className="mb-5 flex-row items-start justify-between">
        <View>
          <Text className="text-[28px] font-semibold" style={{ color: adminTheme.slate }}>
            {title}
          </Text>
          <Text className="mt-1 text-sm" style={{ color: adminTheme.muted }}>
            {subtitle}
          </Text>
        </View>

        {showOpenScanButton ? (
          <Pressable
            onPress={() => router.push("/audits")}
            className="rounded-xl px-4 py-2.5"
            style={{ backgroundColor: accentColor }}
          >
            <Text className="text-sm font-semibold text-white">Open Scan</Text>
          </Pressable>
        ) : null}
      </View>

      {headerControls ? <View className="mb-5">{headerControls}</View> : null}
      <WarehouseReportSection onOpen={onOpenWarehouseReport} accentColor={accentColor} />

      {!isLoading && !errorMessage && hasSubjectUserId && reports.length > 0 ? (
        <View className="mb-5">
          <SearchFilterControls
            searchQuery={searchQuery}
            onSearchChange={onSearchChange}
            selectedWarehouse={selectedWarehouse}
            onWarehouseChange={onWarehouseChange}
            availableWarehouses={availableWarehouses}
            accentColor={accentColor}
          />
        </View>
      ) : null}

      <View className="mb-5">
        <View
          className="rounded-[18px] border px-4 py-4"
          style={{ borderColor: adminTheme.border, backgroundColor: adminTheme.surfaceAlt }}
        >
          <Text className="text-[28px] font-semibold" style={{ color: accentColor }}>
            {filteredReports.length}
          </Text>
          <Text className="mt-1 text-sm" style={{ color: adminTheme.muted }}>
            Submitted reports {searchQuery || selectedWarehouse ? `(filtered)` : ""}
          </Text>
        </View>
      </View>

      {isLoading ? (
        <View className="items-center justify-center py-12">
          <ActivityIndicator size="large" color={accentColor} />
          <Text className="mt-3 text-sm" style={{ color: adminTheme.muted }}>
            {loadingMessage}
          </Text>
        </View>
      ) : errorMessage ? (
        <EmptyState message={errorMessage} onRetry={onRetry} retryButtonColor={retryButtonColor} />
      ) : !hasSubjectUserId ? (
        <EmptyState message={missingSubjectMessage} />
      ) : filteredReports.length === 0 && reports.length > 0 ? (
        <EmptyState message="No reports match your search or filter criteria." />
      ) : filteredReports.length === 0 ? (
        <EmptyState message={emptyMessage} />
      ) : (
        <View
          className="overflow-hidden rounded-[20px] border bg-white"
          style={{ borderColor: adminTheme.border, backgroundColor: adminTheme.surface }}
        >
          <View className="border-b px-4 py-3" style={{ borderColor: adminTheme.border }}>
            <View className="flex-row">
              <Text className="flex-[2] text-xs font-medium" style={{ color: adminTheme.muted }}>
                Report
              </Text>
              <Text className="flex-[1.8] text-xs font-medium" style={{ color: adminTheme.muted }}>
                Location
              </Text>
              <Text className="flex-[1.4] text-xs font-medium" style={{ color: adminTheme.muted }}>
                Submitted
              </Text>
              <Text className="flex-[1] text-xs font-medium" style={{ color: adminTheme.muted }}>
                Scanned
              </Text>
              <Text className="flex-[1] text-xs font-medium" style={{ color: adminTheme.muted }}>
                Status
              </Text>
            </View>
          </View>

          {filteredReports.map((report, index) => (
            <Pressable
              key={report.id}
              onPress={() => onSelectReport(report.report)}
              disabled={loadingReferenceId === report.referenceId}
              className={`px-4 py-3.5 ${index < filteredReports.length - 1 ? "border-b" : ""}`}
              style={({ pressed }) => ({
                borderColor: index < filteredReports.length - 1 ? adminTheme.border : undefined,
                backgroundColor:
                  pressed || loadingReferenceId === report.referenceId
                    ? adminTheme.infoBg
                    : adminTheme.surface,
                opacity: loadingReferenceId === report.referenceId ? 0.75 : 1,
              })}
            >
              <View className="flex-row items-center">
                <Text className="flex-[2] text-sm font-medium" style={{ color: adminTheme.slate }}>
                  {report.title}
                </Text>
                <Text className="flex-[1.8] text-sm" style={{ color: adminTheme.slate }}>
                  {report.location}
                </Text>
                <Text className="flex-[1.4] text-sm" style={{ color: adminTheme.slate }}>
                  {report.completedAt}
                </Text>
                <Text className="flex-[1] text-sm" style={{ color: adminTheme.slate }}>
                  {report.scannedLabel}
                </Text>
                <View className="flex-[1]">
                  {loadingReferenceId === report.referenceId ? (
                    <ActivityIndicator size="small" color={accentColor} />
                  ) : (
                    <ReportStatus />
                  )}
                </View>
              </View>
            </Pressable>
          ))}
        </View>
      )}
    </ScrollView>
  );
}

function MobileEmployeeReports({
  reports,
  isLoading,
  errorMessage,
  loadingReferenceId,
  onRetry,
  onSelectReport,
  onOpenWarehouseReport,
  title,
  subtitle,
  accentColor,
  headerControls,
  loadingMessage,
  emptyMessage,
  missingSubjectMessage,
  hasSubjectUserId,
  retryButtonColor,
  searchQuery,
  onSearchChange,
  selectedWarehouse,
  onWarehouseChange,
  availableWarehouses,
  filteredReports,
}: {
  reports: EmployeeReportSummary[];
  isLoading: boolean;
  errorMessage: string | null;
  loadingReferenceId: string | null;
  onRetry: () => void;
  onSelectReport: (report: LatestAuditReport) => void;
  onOpenWarehouseReport?: () => void;
  title: string;
  subtitle: string;
  accentColor: string;
  headerControls?: ReactNode;
  loadingMessage: string;
  emptyMessage: string;
  missingSubjectMessage: string;
  hasSubjectUserId: boolean;
  retryButtonColor: string;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  selectedWarehouse: string | null;
  onWarehouseChange: (warehouse: string | null) => void;
  availableWarehouses: string[];
  filteredReports: EmployeeReportSummary[];
}) {
  return (
    <ScrollView
      className="flex-1"
      contentContainerStyle={{ paddingBottom: 24 }}
      showsVerticalScrollIndicator={false}
    >
      <View className="border-b px-4 pb-4 pt-3" style={{ borderColor: adminTheme.border }}>
        <Text className="text-[22px] font-semibold" style={{ color: adminTheme.slate }}>
          {title}
        </Text>
        <Text className="mt-1 text-sm" style={{ color: adminTheme.muted }}>
          {subtitle}
        </Text>
      </View>

      <View className="px-4 pt-4">
        {headerControls ? <View className="mb-4">{headerControls}</View> : null}
        <WarehouseReportSection onOpen={onOpenWarehouseReport} accentColor={accentColor} />

        {!isLoading && !errorMessage && hasSubjectUserId && reports.length > 0 ? (
          <View className="mb-4">
            <SearchFilterControls
              searchQuery={searchQuery}
              onSearchChange={onSearchChange}
              selectedWarehouse={selectedWarehouse}
              onWarehouseChange={onWarehouseChange}
              availableWarehouses={availableWarehouses}
              accentColor={accentColor}
            />
          </View>
        ) : null}

        {isLoading ? (
          <View className="items-center justify-center py-12">
            <ActivityIndicator size="large" color={accentColor} />
            <Text className="mt-3 text-sm" style={{ color: adminTheme.muted }}>
              {loadingMessage}
            </Text>
          </View>
        ) : errorMessage ? (
          <EmptyState message={errorMessage} onRetry={onRetry} retryButtonColor={retryButtonColor} />
        ) : !hasSubjectUserId ? (
          <EmptyState message={missingSubjectMessage} />
        ) : filteredReports.length === 0 && reports.length > 0 ? (
          <EmptyState message="No reports match your search or filter criteria." />
        ) : filteredReports.length === 0 ? (
          <EmptyState message={emptyMessage} />
        ) : (
          filteredReports.map((report, index) => (
            <Pressable
              key={report.id}
              onPress={() => onSelectReport(report.report)}
              disabled={loadingReferenceId === report.referenceId}
              className={`rounded-[18px] border bg-white p-4 ${
                index < filteredReports.length - 1 ? "mb-3" : ""
              }`}
              style={({ pressed }) => ({
                borderColor: adminTheme.border,
                backgroundColor:
                  pressed || loadingReferenceId === report.referenceId
                    ? adminTheme.infoBg
                    : adminTheme.surface,
                opacity: loadingReferenceId === report.referenceId ? 0.75 : 1,
              })}
            >
              <View className="flex-row items-center justify-between">
                <View className="flex-1">
                  <Text className="text-[18px] font-medium" style={{ color: adminTheme.slate }}>
                    {report.title}
                  </Text>
                  <Text className="mt-1 text-sm" style={{ color: adminTheme.muted }}>
                    {report.completedAt}
                  </Text>
                </View>
                {loadingReferenceId === report.referenceId ? (
                  <ActivityIndicator size="small" color={accentColor} />
                ) : (
                  <Feather name="chevron-right" size={16} color={adminTheme.muted} />
                )}
              </View>

              <Text className="mt-4 text-sm" style={{ color: adminTheme.slateSoft }}>
                {report.location}
              </Text>
            </Pressable>
          ))
        )}
      </View>
    </ScrollView>
  );
}

export default function EmployeeReportsScreen({
  onSelectReport,
  onOpenWarehouseReport,
  subjectUserId,
  title = "My Reports",
  subtitle = "Review the audits you have already submitted",
  accentColor = adminTheme.employeePrimary,
  showOpenScanButton = true,
  headerControls,
  loadingMessage = "Loading your reports...",
  emptyMessage = "No submitted reports are available for this employee yet.",
  missingSubjectMessage = "Select an employee to review submitted reports.",
  retryButtonColor,
}: EmployeeReportsScreenProps) {
  const { width } = useWindowDimensions();
  const { user, accessibleWarehouses } = useAuthSession();
  const resolvedSubjectUserId = subjectUserId ?? user?.employeeId ?? null;
  const shouldShowDateRangeFilter = Boolean(user);
  const [reports, setReports] = useState<EmployeeReportSummary[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [loadingReferenceId, setLoadingReferenceId] = useState<string | null>(null);
  const [reloadCount, setReloadCount] = useState(0);
  const [selectedStartDate, setSelectedStartDate] = useState<Date>(() => getTodayDate());
  const [selectedEndDate, setSelectedEndDate] = useState<Date>(() => getTodayDate());
  const [appliedStartDate, setAppliedStartDate] = useState<Date>(() => getTodayDate());
  const [appliedEndDate, setAppliedEndDate] = useState<Date>(() => getTodayDate());
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedWarehouse, setSelectedWarehouse] = useState<string | null>(null);

  // Extract unique warehouses from reports
  const uniqueWarehouses = useMemo(() => {
    const warehouses = new Set<string>();
    reports.forEach((report) => {
      if (report.location) {
        // Handle "Warehouses" prefix and comma-separated values
        const locations = report.location
          .replace(/^Warehouses\s+/, "")
          .split(",")
          .map((loc) => loc.trim());
        locations.forEach((loc) => {
          if (loc) warehouses.add(loc);
        });
      }
    });
    return Array.from(warehouses).sort();
  }, [reports]);

  // Filter reports based on search query and warehouse
  const filteredReports = useMemo(() => {
    return reports.filter((report) => {
      // Warehouse filter
      if (selectedWarehouse && !report.location.includes(selectedWarehouse)) {
        return false;
      }

      // Search filter
      if (searchQuery.trim()) {
        const query = searchQuery.toLowerCase();
        const searchableText = `${report.title} ${report.location} ${report.scannedLabel}`.toLowerCase();
        return searchableText.includes(query);
      }

      return true;
    });
  }, [reports, searchQuery, selectedWarehouse]);

  const handleChangeStartDate = (date: Date) => {
    const normalizedDate = normalizeDateOnly(date);

    setSelectedStartDate(normalizedDate);

    if (normalizedDate.getTime() > selectedEndDate.getTime()) {
      setSelectedEndDate(normalizedDate);
    }
  };

  const handleChangeEndDate = (date: Date) => {
    const normalizedDate = normalizeDateOnly(date);

    setSelectedEndDate(normalizedDate);

    if (normalizedDate.getTime() < selectedStartDate.getTime()) {
      setSelectedStartDate(normalizedDate);
    }
  };

  const handleApplyDateRange = () => {
    setAppliedStartDate(normalizeDateOnly(selectedStartDate));
    setAppliedEndDate(normalizeDateOnly(selectedEndDate));
    setReloadCount((current) => current + 1);
  };

  useEffect(() => {
    let isMounted = true;

    async function loadReports() {
      if (!resolvedSubjectUserId) {
        if (isMounted) {
          setReports([]);
          setErrorMessage(null);
          setIsLoading(false);
        }
        return;
      }

      if (isMounted) {
        setIsLoading(true);
        setErrorMessage(null);
      }

      try {
        const [response, savedSessions] = await Promise.all([
          apiService.getReportByEmployee(resolvedSubjectUserId, {
            fromDate: shouldShowDateRangeFilter
              ? formatDateForApi(appliedStartDate)
              : undefined,
            toDate: shouldShowDateRangeFilter
              ? formatDateForApi(appliedEndDate)
              : undefined,
          }),
          getAuditReportSessionsForUser(resolvedSubjectUserId),
        ]);

        if (!isMounted) {
          return;
        }

        const filteredResponse = shouldShowDateRangeFilter
          ? filterReportsByDateRange(response, appliedStartDate, appliedEndDate)
          : response;

        setReports(
          buildEmployeeReports(filteredResponse, savedSessions, accessibleWarehouses)
        );
      } catch (error) {
        if (!isMounted) {
          return;
        }

        console.warn("Failed to load reports:", error);
        setReports([]);
        setErrorMessage("Unable to load submitted reports right now.");
      } finally {
        if (isMounted) {
          setIsLoading(false);
        }
      }
    }

    void loadReports();

    return () => {
      isMounted = false;
    };
  }, [
    appliedEndDate,
    appliedStartDate,
    reloadCount,
    resolvedSubjectUserId,
    shouldShowDateRangeFilter,
  ]);

  const handleRetry = () => {
    setReloadCount((current) => current + 1);
  };

  const handleSelectReport = async (report: LatestAuditReport) => {
    const sessionId = report.sessionId?.trim();
    const referenceId = report.referenceId?.trim();
    const referenceIds = splitReferenceIds(referenceId);

    if (referenceIds.length > 1) {
      try {
        setLoadingReferenceId(sessionId || referenceId || null);
        const detailedReports = await Promise.all(
          referenceIds.map(async (currentReferenceId, index) => {
            const comparisonResponse = await apiService.getWarehouseAuditData(
              currentReferenceId
            );
            const warehouseLabel = getWarehouseLabelForReference(
              report,
              currentReferenceId,
              index
            );

            return buildDetailedEmployeeReport(
              {
                ...report,
                referenceId: currentReferenceId,
                location: warehouseLabel,
                mobileMeta: warehouseLabel,
                desktopMeta: warehouseLabel,
              },
              comparisonResponse as Record<string, unknown>,
              warehouseLabel
            );
          })
        );
        const detailedReport = buildCombinedDetailedReport(report, detailedReports);

        onSelectReport(detailedReport);
      } catch (error) {
        console.warn("Failed to load multi-reference report details:", error);
        Alert.alert(
          "Unable to open report",
          "We couldn't load the full report details right now. Please try again."
        );
      } finally {
        setLoadingReferenceId(null);
      }
      return;
    }

    if (!referenceId) {
      onSelectReport(report);
      return;
    }

    try {
      setLoadingReferenceId(referenceId);
      const comparisonResponse = await apiService.getWarehouseAuditData(referenceId);
      const warehouseLabel = getWarehouseLabelForReference(report, referenceId, 0);
      const detailedReport = await buildDetailedEmployeeReport(
        {
          ...report,
          referenceId,
          location: warehouseLabel,
          mobileMeta: warehouseLabel,
          desktopMeta: warehouseLabel,
        },
        comparisonResponse as Record<string, unknown>,
        warehouseLabel
      );

      onSelectReport(detailedReport);
    } catch (error) {
      console.warn("Failed to load report details:", error);
      Alert.alert(
        "Unable to open report",
        "We couldn't load the full report details right now. Please try again."
      );
    } finally {
      setLoadingReferenceId(null);
    }
  };

  const resolvedRetryButtonColor = retryButtonColor ?? accentColor;
  const resolvedHeaderControls = shouldShowDateRangeFilter ? (
    <>
      <DateRangeControls
        startDate={selectedStartDate}
        endDate={selectedEndDate}
        onChangeStartDate={handleChangeStartDate}
        onChangeEndDate={handleChangeEndDate}
        onApply={handleApplyDateRange}
        accentColor={accentColor}
        isLoading={isLoading}
      />
      {headerControls ? <View className="mt-4">{headerControls}</View> : null}
    </>
  ) : (
    headerControls
  );
  const resolvedEmptyMessage = shouldShowDateRangeFilter
    ? "No submitted reports are available for the selected date range."
    : emptyMessage;

  return width < 1024 ? (
    <MobileEmployeeReports
      reports={reports}
      isLoading={isLoading}
      errorMessage={errorMessage}
      loadingReferenceId={loadingReferenceId}
      onRetry={handleRetry}
      onSelectReport={handleSelectReport}
      onOpenWarehouseReport={onOpenWarehouseReport}
      title={title}
      subtitle={subtitle}
      accentColor={accentColor}
      headerControls={resolvedHeaderControls}
      loadingMessage={loadingMessage} 
      emptyMessage={resolvedEmptyMessage}
      missingSubjectMessage={missingSubjectMessage}
      hasSubjectUserId={Boolean(resolvedSubjectUserId)}
      retryButtonColor={resolvedRetryButtonColor}
      searchQuery={searchQuery}
      onSearchChange={setSearchQuery}
      selectedWarehouse={selectedWarehouse}
      onWarehouseChange={setSelectedWarehouse}
      availableWarehouses={uniqueWarehouses}
      filteredReports={filteredReports}
    />
  ) : (
    <DesktopEmployeeReports
      reports={reports}
      isLoading={isLoading}
      errorMessage={errorMessage}
      loadingReferenceId={loadingReferenceId}
      onRetry={handleRetry}
      onSelectReport={handleSelectReport}
      onOpenWarehouseReport={onOpenWarehouseReport}
      title={title}
      subtitle={subtitle}
      accentColor={accentColor}
      showOpenScanButton={showOpenScanButton}
      headerControls={resolvedHeaderControls}
      loadingMessage={loadingMessage}
      emptyMessage={resolvedEmptyMessage}
      missingSubjectMessage={missingSubjectMessage}
      hasSubjectUserId={Boolean(resolvedSubjectUserId)}
      retryButtonColor={resolvedRetryButtonColor}
      searchQuery={searchQuery}
      onSearchChange={setSearchQuery}
      selectedWarehouse={selectedWarehouse}
      onWarehouseChange={setSelectedWarehouse}
      availableWarehouses={uniqueWarehouses}
      filteredReports={filteredReports}
    />
  );
}
