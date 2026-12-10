import { useState } from "@/utils/appLogger";
import AuditSetupPanel from "@/features/audits/components/AuditSetupPanel";
import { useAuditSetup } from "@/features/audits/hooks/useAuditSetup";
import { AuditPhase } from "@/features/audits/types/audit";
import { WarehouseSummary } from "@/models/warehouse";
import { MqttConnectionStatus } from "@/network/mqttService";
import { adminTheme } from "@/theme/adminTheme";
import { Feather } from "@expo/vector-icons";
import { setAudioModeAsync, useAudioPlayer, useAudioPlayerStatus } from "expo-audio";
import { BarcodeScanningResult, CameraView, useCameraPermissions } from "expo-camera";
import { ComponentProps, useEffect, useMemo, useRef } from "react";
import {
  Pressable,
  Alert,
  ScrollView,
  Modal,
  Text,
  TextInput,
  View,
  Platform,
  useWindowDimensions,
} from "react-native";
import {
  AuditExtraProductDetails,
  AuditItemTone,
  AuditScanItem,
  auditScanOverview,
} from "../data/auditScanData";
import { useAuditScanState } from "../hooks/useAuditScanState";

// Returns the color and icon styling for a scan list row based on its tone.
function getToneStyles(tone: AuditItemTone) {
  switch (tone) {
    case "found":
      return {
        dot: "#78A22F",
        iconBg: "#EAF5DB",
        icon: "#78A22F",
        statusBg: "#EAF5DB",
        statusIcon: "#78A22F",
      };
    case "missing":
      return {
        dot: "#D64545",
        iconBg: "#FCE8E8",
        icon: "#A83D3D",
        statusBg: "#FCE8E8",
        statusIcon: "#D64545",
      };
    case "pending":
      return {
        dot: "#2563EB",
        iconBg: "#DBEAFE",
        icon: "#1D4ED8",
        statusBg: "#DBEAFE",
        statusIcon: "#2563EB",
      };
    default:
      return {
        dot: "#C78A2A",
        iconBg: "#FFF1DB",
        icon: "#B97818",
        statusBg: "#FFF1DB",
        statusIcon: "#C78A2A",
      };
  }
}

// Chooses the small status icon for a scan list row depending on the result tone.
function getStatusIconName(tone: AuditItemTone): "check" | "x" | "plus" | "clock" {
  switch (tone) {
    case "found":
      return "check";
    case "missing":
      return "x";
    case "pending":
      return "clock";
    default:
      return "plus";
  }
}

// Chooses the text shown on the submit button depending on the audit state.
function getSubmitButtonLabel(phase: AuditPhase) {
  if (phase === "submitting") {
    return "Submitting...";
  }

  if (phase === "submitted") {
    return "Report Ready";
  }

  if (phase === "paused") {
    return "Complete & Submit Saved Audit";
  }

  if (phase === "submitError") {
    return "Retry Submit";
  }

  return "Proceed to Submit";
}

// Chooses the heading text for the scan result list based on the current phase.
function getListHeading(phase: AuditPhase) {
  if (phase === "submitted") {
    return "Audit report";
  }

  if (phase === "paused") {
    return "Paused scan snapshot";
  }

  if (phase === "submitting") {
    return "Submitting snapshot";
  }

  if (phase === "submitError") {
    return "Frozen submission snapshot";
  }

  return "Scanned so far";
}

type StatusFilter = "all" | AuditItemTone;

function filterAuditItems(
  items: AuditScanItem[],
  searchTerm: string,
  statusFilter: StatusFilter
): AuditScanItem[] {
  const normalizedQuery = searchTerm.trim().toLowerCase();

  return items.filter((item) => {
    const matchesStatus =
      statusFilter === "all" || item.tone === statusFilter;

    const matchesSearch =
      normalizedQuery.length === 0 ||
      item.id.toLowerCase().includes(normalizedQuery) ||
      item.title.toLowerCase().includes(normalizedQuery) ||
      item.subtitle.toLowerCase().includes(normalizedQuery);

    return matchesStatus && matchesSearch;
  });
}

function getSelectedWarehouseTotalAssets(
  selectedWarehouse: WarehouseSummary | null,
  fallbackCount: number
) {
  if (typeof fallbackCount === "number" && Number.isFinite(fallbackCount) && fallbackCount > 0) {
    return fallbackCount;
  }

  const rawCount = selectedWarehouse?.raw?.totalRowCount;

  if (typeof rawCount === "number" && Number.isFinite(rawCount)) {
    return rawCount;
  }

  if (typeof rawCount === "string" && rawCount.trim()) {
    const parsed = Number(rawCount.trim());
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }

  return fallbackCount;
}

function getWarehouseById(warehouses: WarehouseSummary[], warehouseId?: string | null) {
  return warehouses.find((warehouse) => warehouse.id === warehouseId) ?? null;
}

function getSelectedWarehouseSummary(
  warehouses: WarehouseSummary[],
  selectedWarehouseIds: string[]
) {
  const selectedNames = selectedWarehouseIds
    .map((warehouseId) => getWarehouseById(warehouses, warehouseId)?.name)
    .filter(Boolean);

  if (selectedNames.length === 0) {
    return null;
  }

  if (selectedNames.length === 1) {
    return selectedNames[0];
  }

  return `${selectedNames[0]} +${selectedNames.length - 1} more`;
}

function getWarehouseNamesInScanOrder(
  warehouses: WarehouseSummary[],
  warehouseIds: string[]
) {
  return warehouseIds
    .map((warehouseId) => getWarehouseById(warehouses, warehouseId)?.name)
    .filter((name): name is string => Boolean(name))
    .join(", ");
}

// Returns the empty-state message shown when there are no scan items to display.
function getEmptyStateDescription(phase: AuditPhase) {
  if (phase === "submitted") {
    return "The audit report is ready, but no items were returned for display.";
  }

  if (phase === "submitting" || phase === "submitError") {
    return "The scan snapshot has been frozen, but there are no submitted items to display yet.";
  }

  if (phase === "paused") {
    return "The paused scan snapshot has no items to display yet.";
  }

  return "Start the audit to activate scanning and populate asset results.";
}

// Renders the small legend explaining the audit item tones shown in the list.
function LegendRow() {
  const items = [
    { label: "Found", tone: "found" as const },
    { label: "Missing", tone: "missing" as const },
    { label: "Yet to scan", tone: "pending" as const },
    { label: "Extra", tone: "extra" as const },
  ];

  return (
    <View className="flex-row items-center" style={{ gap: 18 }}>
      {items.map((item) => {
        const styles = getToneStyles(item.tone);

        return (
          <View key={item.label} className="flex-row items-center">
            <View
              className="mr-2 h-3 w-3 rounded-full border"
              style={{ borderColor: styles.dot }}
            />
            <Text className="text-sm" style={{ color: adminTheme.slateSoft }}>
              {item.label}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

type ScanSource = "manual" | "camera" | "gun";
type ScanPanelMode = "rfid" | "camera" | "gun";
type FeatherIconName = ComponentProps<typeof Feather>["name"];

function SourceStatusCard({
  icon,
  title,
  subtitle,
  active,
  onPress,
  compact = false,
}: {
  icon: FeatherIconName;
  title: string;
  subtitle: string;
  active: boolean;
  onPress?: () => void;
  compact?: boolean;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      className="rounded-[8px] border"
      style={{
        width: "100%",
        paddingHorizontal: compact ? 6 : 12,
        paddingVertical: compact ? 9 : 12,
        borderColor: active ? adminTheme.primary : adminTheme.border,
        backgroundColor: active ? "#E8F2FF" : adminTheme.surface,
      }}
    >
      <View className="flex-row items-center" style={{ minWidth: 0 }}>
        <Feather
          name={icon}
          size={compact ? 12 : 15}
          color={active ? adminTheme.primary : adminTheme.slateSoft}
        />
        <Text
          numberOfLines={1}
          className="ml-1.5 font-semibold"
          style={{
            color: active ? adminTheme.primary : adminTheme.slate,
            flexShrink: 1,
            fontSize: compact ? 11 : 14,
          }}
        >
          {title}
        </Text>
      </View>
      <Text
        numberOfLines={1}
        className="mt-1.5 font-medium"
        style={{
          color: active ? adminTheme.primary : adminTheme.slateSoft,
          fontSize: compact ? 10 : 12,
        }}
      >
        {subtitle}
      </Text>
    </Pressable>
  );
}

function CameraBarcodeFeed({
  isScanning,
  enabled,
  onToggle,
  onScanCode,
}: {
  isScanning: boolean;
  enabled: boolean;
  onToggle: () => void;
  onScanCode: (value: string, source: ScanSource) => void;
}) {
  const [permission, requestPermission] = useCameraPermissions();
  const scanBeepPlayer = useAudioPlayer(require("../../../../assets/sounds/scan-beep.wav"));
  const scanBeepStatus = useAudioPlayerStatus(scanBeepPlayer);
  const scanArmedRef = useRef(true);
  const [audioModeReady, setAudioModeReady] = useState(false);
  const [candidateValue, setCandidateValue] = useState<string | null>(null);
  const [recentScan, setRecentScan] = useState<string | null>(null);
  const [scanPaused, setScanPaused] = useState(false);
  const canShowCamera = isScanning && enabled && permission?.granted;

  useEffect(() => {
    let isMounted = true;

    void setAudioModeAsync({ playsInSilentMode: true })
      .then(() => {
        if (isMounted) {
          setAudioModeReady(true);
        }
      })
      .catch((error) => {
        console.warn("Unable to configure camera scan audio:", error);
      });

    return () => {
      isMounted = false;
    };
  }, []);

  useEffect(() => {
    if (!isScanning) {
      scanArmedRef.current = true;
      setCandidateValue(null);
      setRecentScan(null);
      setScanPaused(false);
    }
  }, [isScanning]);

  useEffect(() => {
    if (isScanning && enabled && permission?.granted === undefined) {
      void requestPermission();
    }
  }, [enabled, isScanning, permission?.granted, requestPermission]);

  const handleToggleCamera = () => {
    if (!isScanning) {
      return;
    }

    if (!permission?.granted) {
      void requestPermission();
    }

    onToggle();
  };

  const handleBarcodeScanned = (result: BarcodeScanningResult) => {
    const value = result.data?.trim();

    if (!value) {
      return;
    }

    if (!scanArmedRef.current) {
      return;
    }

    // Camera callbacks can arrive before the bundled sound and audio session are ready.
    // Ignore those callbacks so the first accepted scan can always play its beep.
    if (!scanBeepStatus.isLoaded || !audioModeReady) {
      return;
    }

    scanArmedRef.current = false;
    void scanBeepPlayer.seekTo(0).then(() => scanBeepPlayer.play()).catch((error) => {
      console.warn("Unable to play camera scan beep:", error);
    });
    setCandidateValue(value);
    setScanPaused(true);
  };

  const confirmCameraScan = () => {
    if (!candidateValue) return;
    onScanCode(candidateValue, "camera");
    setRecentScan(candidateValue);
    setCandidateValue(null);
  };

  const armNextCameraScan = () => {
    setCandidateValue(null);
    setRecentScan(null);
    scanArmedRef.current = true;
    setScanPaused(false);
  };

  return (
    <View
      className="rounded-[8px] border p-4"
      style={{ borderColor: adminTheme.border, backgroundColor: adminTheme.surface }}
    >
      <View className="mb-3 flex-row items-center justify-between">
        <Text className="text-xs font-semibold uppercase" style={{ color: adminTheme.slate }}>
          Live camera feed
        </Text>
        <Pressable
          onPress={handleToggleCamera}
          disabled={!isScanning}
          className="rounded-[8px] border px-3 py-2"
          style={{
            borderColor: enabled ? adminTheme.primary : adminTheme.border,
            backgroundColor: enabled ? "#E8F2FF" : adminTheme.surfaceAlt,
            opacity: isScanning ? 1 : 0.7,
          }}
        >
          <Text
            className="text-xs font-semibold"
            style={{ color: enabled ? adminTheme.primary : adminTheme.slate }}
          >
            {enabled ? "Camera on" : "Open camera"}
          </Text>
        </Pressable>
      </View>

      <View
        className="h-[150px] overflow-hidden rounded-[8px] border border-dashed"
        style={{ borderColor: "#CBD5E1", backgroundColor: "#050505" }}
      >
        {canShowCamera ? (
          <CameraView
            style={{ flex: 1 }}
            facing="back"
            onBarcodeScanned={scanPaused ? undefined : handleBarcodeScanned}
            barcodeScannerSettings={{
              barcodeTypes: [
                "aztec",
                "ean13",
                "ean8",
                "pdf417",
                "upc_e",
                "datamatrix",
                "code39",
                "code93",
                "itf14",
                "codabar",
                "code128",
                "upc_a",
              ],
            }}
          />
        ) : (
          <View className="flex-1 items-center justify-center">
            <Feather
              name={permission?.granted === false ? "camera-off" : "crosshair"}
              size={30}
              color="#CBD5E1"
            />
            <Text className="mt-2 text-xs font-semibold" style={{ color: "#E2E8F0" }}>
              {permission?.granted === false
                ? "Camera permission needed"
                : enabled
                  ? "Starting camera..."
                  : "Point at a barcode to auto-capture"}
            </Text>
          </View>
        )}
      </View>

      {candidateValue ? (
        <View className="mt-2 rounded-md p-3" style={{ backgroundColor: "#FFF1DB" }}>
          <View className="flex-row items-center">
            <Feather name="crosshair" size={16} color="#B97818" />
            <Text numberOfLines={1} className="ml-2 flex-1 text-xs font-semibold" style={{ color: "#81500E" }}>
              Detected: {candidateValue}
            </Text>
          </View>
          <View className="mt-2 flex-row" style={{ gap: 8 }}>
            <Pressable onPress={confirmCameraScan} className="rounded-md px-3 py-2" style={{ backgroundColor: adminTheme.primary }}>
              <Text className="text-xs font-semibold text-white">Add to audit</Text>
            </Pressable>
            <Pressable onPress={armNextCameraScan} className="rounded-md border px-3 py-2" style={{ borderColor: adminTheme.border }}>
              <Text className="text-xs font-semibold" style={{ color: adminTheme.slate }}>Discard / scan again</Text>
            </Pressable>
          </View>
        </View>
      ) : recentScan ? (
        <View className="mt-2 flex-row items-center rounded-md px-3 py-2" style={{ backgroundColor: "#EAF5DB" }}>
          <Feather name="check-circle" size={16} color="#4F7F1F" />
          <Text numberOfLines={1} className="ml-2 flex-1 text-xs font-semibold" style={{ color: "#3F6419" }}>
            Added to audit: {recentScan}
          </Text>
          <Pressable onPress={armNextCameraScan} className="ml-2 rounded-md px-2 py-1" style={{ backgroundColor: "#D8EBC0" }}>
            <Text className="text-xs font-semibold" style={{ color: "#3F6419" }}>Scan next</Text>
          </Pressable>
        </View>
      ) : null}

      <Text className="mt-2 text-xs font-semibold" style={{ color: adminTheme.slate }}>
        Point at a barcode, review the detected value, then add it to the audit.
      </Text>
    </View>
  );
}

function GunScannerCapture({
  isScanning,
  onScanCode,
}: {
  isScanning: boolean;
  onScanCode: (value: string, source: ScanSource) => void;
}) {
  const [value, setValue] = useState("");
  const inputRef = useRef<TextInput>(null);

  useEffect(() => {
    if (!isScanning) {
      return;
    }

    const focusTimer = setTimeout(() => {
      inputRef.current?.focus();
    }, 120);

    return () => {
      clearTimeout(focusTimer);
    };
  }, [isScanning]);

  const submitValue = () => {
    const normalizedValue = value.trim();

    if (!normalizedValue || !isScanning) {
      return;
    }

    onScanCode(normalizedValue, "gun");
    setValue("");
  };

  return (
    <View
      className="rounded-[8px] border p-4"
      style={{ borderColor: adminTheme.border, backgroundColor: adminTheme.surface }}
    >
      <Text className="text-xs font-semibold uppercase" style={{ color: adminTheme.slate }}>
        Gun scanner input
      </Text>
      <View
        className="mt-3 flex-row items-center rounded-[8px] border px-3"
        style={{
          borderColor: adminTheme.border,
          backgroundColor: isScanning ? "#FFFFFF" : adminTheme.surfaceAlt,
          opacity: isScanning ? 1 : 0.7,
        }}
      >
        <Feather name="maximize" size={16} color={adminTheme.slateSoft} />
        <TextInput
          ref={inputRef}
          value={value}
          editable={isScanning}
          autoFocus={isScanning}
          focusable={isScanning}
          onChangeText={setValue}
          onSubmitEditing={submitValue}
          blurOnSubmit={false}
          placeholder="Focus here, scan barcode, press Enter"
          placeholderTextColor="#94A3B8"
          className="flex-1 py-3 pl-3 text-sm"
          style={{ color: adminTheme.slate }}
        />
        <Pressable
          onPress={submitValue}
          disabled={!isScanning || !value.trim()}
          className="rounded-[8px] px-3 py-2"
          style={{
            backgroundColor:
              isScanning && value.trim() ? adminTheme.primary : adminTheme.mutedBg,
          }}
        >
          <Feather
            name="plus"
            size={16}
            color={isScanning && value.trim() ? "#FFFFFF" : adminTheme.mutedText}
          />
        </Pressable>
      </View>
    </View>
  );
}

function MultiSourceScanWorkspace({
  phase,
  connectionStatus,
  onStartAudit,
  submitError,
  scanned,
  found = 0,
  missing = 0,
  extra = 0,
  totalAssets = 0,
  onScanCode,
  mobile = false,
}: {
  phase: AuditPhase;
  connectionStatus: MqttConnectionStatus;
  onStartAudit: () => void;
  submitError: string | null;
  scanned: number;
  found?: number;
  missing?: number;
  extra?: number;
  totalAssets?: number;
  onScanCode: (value: string, source: ScanSource) => void;
  mobile?: boolean;
}) {
  const [cameraEnabled, setCameraEnabled] = useState(false);
  const [selectedMode, setSelectedMode] = useState<ScanPanelMode>("rfid");
  const isLive = phase === "scanning";
  const showStartButton =
    phase === "idle" || phase === "paused" || phase === "submitted" || phase === "submitError";
  const selectMode = (mode: ScanPanelMode) => {
    setSelectedMode(mode);

    if (mode === "camera" && isLive) {
      setCameraEnabled(true);
    }
  };

  return (
    <View
      className="rounded-[8px] border p-4"
      style={{ borderColor: adminTheme.border, backgroundColor: adminTheme.surfaceAlt }}
    >
      <View className="flex-row" style={{ gap: mobile ? 6 : 10 }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <SourceStatusCard
            icon="wifi"
            title={mobile ? "RFID" : "RFID reader"}
            subtitle={
              connectionStatus === "connected"
                ? mobile
                  ? `${scanned} found`
                  : `Listening - ${scanned} found`
                : connectionStatus === "error"
                  ? mobile
                    ? "Failed"
                    : "Connection failed"
                  : isLive
                    ? "Connecting..."
                    : mobile
                      ? "Ready"
                      : "Ready with audit"
            }
            active={selectedMode === "rfid"}
            onPress={() => selectMode("rfid")}
            compact={mobile}
          />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <SourceStatusCard
            icon="camera"
            title={mobile ? "Camera" : "Camera barcode"}
            subtitle={
              selectedMode === "camera" && cameraEnabled && isLive
                ? mobile
                  ? "Live"
                  : "Live view on"
                : isLive
                  ? mobile
                    ? "Open"
                    : "Tap to open"
                  : mobile
                    ? "Starts"
                    : "Starts with audit"
            }
            active={selectedMode === "camera"}
            onPress={() => selectMode("camera")}
            compact={mobile}
          />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <SourceStatusCard
            icon="maximize"
            title={mobile ? "Gun" : "Gun scanner"}
            subtitle={isLive ? (mobile ? "Input" : "Ready for input") : mobile ? "Focus" : "Focus after start"}
            active={selectedMode === "gun"}
            onPress={() => selectMode("gun")}
            compact={mobile}
          />
        </View>
      </View>

      {selectedMode === "camera" ? (
        <View className="mt-4">
          <CameraBarcodeFeed
            isScanning={isLive}
            enabled={cameraEnabled}
            onToggle={() => setCameraEnabled((current) => !current)}
            onScanCode={onScanCode}
          />
        </View>
      ) : null}

      {selectedMode === "gun" ? (
        <View className="mt-4">
          <GunScannerCapture isScanning={isLive} onScanCode={onScanCode} />
        </View>
      ) : null}

      {showStartButton ? (
        <View className="mt-4 items-start">
          <Pressable
            onPress={onStartAudit}
            className="rounded-[8px] px-5 py-3"
            style={{ backgroundColor: adminTheme.primary }}
          >
            <Text className="text-sm font-semibold text-white">
              {phase === "idle"
                ? "Start multi-source scan"
                : phase === "paused"
                  ? "Resume Audit"
                  : "Start new scan"}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {submitError ? (
        <Text className="mt-3 text-sm" style={{ color: "#D64545" }}>
          {submitError}
        </Text>
      ) : (
        <Text className="mt-3 text-sm" style={{ color: adminTheme.slateSoft }}>
          RFID, mobile camera barcode, and gun scanner input can run together in one audit.
        </Text>
      )}
    </View>
  );
}

// Renders the manual asset entry row so users can type in a tag or ID when scanning is active.
function ManualEntryRow({
  value,
  onChange,
  onAdd,
  isScanning,
  mobile = false,
}: {
  value: string;
  onChange: (value: string) => void;
  onAdd: () => void;
  isScanning: boolean;
  mobile?: boolean;
}) {
  return (
    <View className="flex-row items-center" style={{ gap: 10 }}>
      <View
        className="flex-1 flex-row items-center rounded-[14px] border px-4"
        style={{
          borderColor: adminTheme.border,
          backgroundColor: isScanning
            ? adminTheme.surface
            : adminTheme.surfaceAlt,
          opacity: isScanning ? 1 : 0.72,
        }}
      >
        <Feather name="search" size={18} color={adminTheme.muted} />
        <TextInput
          value={value}
          editable={isScanning}
          onChangeText={onChange}
          placeholder={
            mobile
              ? "Enter asset ID manually"
              : "Enter asset ID manually (e.g. AST-00312)"
          }
          placeholderTextColor="#94A3B8"
          className="flex-1 py-3 pl-3 text-base"
          style={{ color: adminTheme.slate }}
        />
      </View>
      <Pressable
        onPress={onAdd}
        disabled={!isScanning}
        className={`items-center justify-center rounded-[14px] ${
          mobile ? "px-5 py-3" : "px-6 py-3.5"
        }`}
        style={{
          backgroundColor: isScanning
            ? adminTheme.primary
            : adminTheme.mutedBg,
        }}
      >
        {/* <Text
          className="text-base font-semibold"
          style={{ color: isScanning ? "#FFFFFF" : adminTheme.mutedText }}
        >
          {mobile ? "Add" : "Add Asset"}
        </Text> */}
      </Pressable>
    </View>
  );
}

// Displays the list of scanned audit items, including found, missing, and extra rows.
type ExtraDetailsLoader = (tagId: string) => Promise<AuditExtraProductDetails>;
type ExtraDetailsSaver = (
  details: AuditExtraProductDetails
) => Promise<AuditExtraProductDetails>;

function getExtraProductNameFromItem(item: AuditScanItem) {
  const title = item.title.trim();

  if (
    !title ||
    title === "Unmatched RFID Asset" ||
    title === "Manual Asset Entry" ||
    title === "Extra Asset"
  ) {
    return "";
  }

  return title;
}

function createEmptyExtraProductDetails(
  item: AuditScanItem
): AuditExtraProductDetails {
  return {
    TagIdNumber: item.id,
    ProductName:
      item.extraProductDetails?.ProductName ?? getExtraProductNameFromItem(item),
    WareHouseId: item.extraProductDetails?.WareHouseId ?? "",
    WareHouseName: item.extraProductDetails?.WareHouseName ?? "",
    HSNCode: item.extraProductDetails?.HSNCode ?? item.reportFields?.hsnCode ?? "",
    ProductCode:
      item.extraProductDetails?.ProductCode ?? item.reportFields?.productCode ?? "",
    ModelNo:
      item.extraProductDetails?.ModelNo ??
      item.reportFields?.modelNoAndCatelog ??
      "",
  };
}

function ExtraTagProductForm({
  item,
  onLoadDetails,
  onSaveDetails,
  onSaved,
}: {
  item: AuditScanItem;
  onLoadDetails: ExtraDetailsLoader;
  onSaveDetails: ExtraDetailsSaver;
  onSaved: () => void;
}) {
  const [details, setDetails] = useState<AuditExtraProductDetails>(() =>
    item.extraProductDetails ?? createEmptyExtraProductDetails(item)
  );
  const [isLoading, setIsLoading] = useState(!item.extraProductDetails);
  const [isSaving, setIsSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let isMounted = true;

    if (item.extraProductDetails) {
      return;
    }

    setIsLoading(true);
    onLoadDetails(item.id)
      .then((loadedDetails) => {
        if (isMounted) {
          setDetails((current) => ({
            ...current,
            ...loadedDetails,
            ProductName:
              current.ProductName ||
              loadedDetails.ProductName ||
              getExtraProductNameFromItem(item),
            HSNCode: current.HSNCode || loadedDetails.HSNCode,
            ProductCode: current.ProductCode || loadedDetails.ProductCode,
            ModelNo: current.ModelNo || loadedDetails.ModelNo,
          }));
          setMessage(null);
        }
      })
      .catch(() => {
        if (isMounted) {
          setMessage("Warehouse details could not be loaded for this tag.");
        }
      })
      .finally(() => {
        if (isMounted) {
          setIsLoading(false);
        }
      });

    return () => {
      isMounted = false;
    };
  }, [item.extraProductDetails, item.id, onLoadDetails]);

  const updateField = (field: keyof AuditExtraProductDetails, value: string) => {
    setDetails((current) => ({ ...current, [field]: value }));
  };
  const canSave = details.ProductName.trim().length > 0 && !isLoading && !isSaving;

  const handleSave = () => {
    if (!canSave) {
      setMessage("Product name is required.");
      return;
    }

    setIsSaving(true);
    setMessage(null);
    onSaveDetails(details)
      .then((savedDetails) => {
        setDetails(savedDetails);
        setMessage("Product details added.");
        onSaved();
      })
      .catch((error) => {
        setMessage(
          error instanceof Error
            ? error.message
            : "Product details could not be saved."
        );
      })
      .finally(() => {
        setIsSaving(false);
      });
  };

  const fields = [
    { key: "ProductName", label: "Product name", editable: true },
    { key: "TagIdNumber", label: "Tag ID number", editable: false },
    { key: "WareHouseName", label: "Warehouse name", editable: false },
    { key: "WareHouseId", label: "Warehouse ID", editable: false },
    { key: "HSNCode", label: "HSN code", editable: true },
    { key: "ProductCode", label: "Product code", editable: true },
    { key: "ModelNo", label: "Model no", editable: true },
  ] as const;

  return (
    <View
      className="mt-4 rounded-[14px] border p-3"
      style={{ borderColor: adminTheme.border, backgroundColor: adminTheme.surface }}
    >
      <View className="flex-row flex-wrap" style={{ gap: 10 }}>
        {fields.map((field) => (
          <View
            key={field.key}
            style={{
              minWidth: field.key === "ProductName" ? 220 : 160,
              flexGrow: field.key === "ProductName" ? 1.4 : 1,
              flexBasis: field.key === "ProductName" ? 220 : 160,
            }}
          >
            <Text className="mb-1 text-xs font-semibold" style={{ color: adminTheme.slateSoft }}>
              {field.label}
            </Text>
            <TextInput
              value={details[field.key]}
              editable={field.editable && !isSaving}
              onChangeText={(value) => updateField(field.key, value)}
              placeholder={field.label}
              placeholderTextColor="#94A3B8"
              className="rounded-[12px] border px-3 py-2 text-sm"
              style={{
                borderColor: adminTheme.border,
                backgroundColor: field.editable ? "#FFFFFF" : adminTheme.surfaceAlt,
                color: adminTheme.slate,
              }}
            />
          </View>
        ))}
      </View>

      <View className="mt-3 flex-row items-center justify-between" style={{ gap: 10 }}>
        <Text className="flex-1 text-xs" style={{ color: adminTheme.slateSoft }}>
          {isLoading ? "Loading warehouse details..." : message ?? ""}
        </Text>
        <Pressable
          onPress={handleSave}
          disabled={!canSave}
          className="flex-row items-center rounded-[12px] px-4 py-2.5"
          style={{
            gap: 8,
            backgroundColor: canSave ? adminTheme.primary : adminTheme.mutedBg,
          }}
        >
          <Feather
            name="save"
            size={16}
            color={canSave ? "#FFFFFF" : adminTheme.mutedText}
          />
          <Text
            className="text-sm font-semibold"
            style={{ color: canSave ? "#FFFFFF" : adminTheme.mutedText }}
          >
            {isSaving ? "Saving..." : "Save"}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

function AuditScanRow({
  item,
  index,
  isLast,
  onLoadExtraDetails,
  onSaveExtraDetails,
}: {
  item: AuditScanItem;
  index: number;
  isLast: boolean;
  onLoadExtraDetails: ExtraDetailsLoader;
  onSaveExtraDetails: ExtraDetailsSaver;
}) {
  const styles = getToneStyles(item.tone);
  const [isFormOpen, setIsFormOpen] = useState(false);
  const canAddExtraDetails = item.tone === "extra";

  return (
    <View
      key={`${item.id}-${index}`}
      className={`rounded-[18px] border px-4 py-4 ${!isLast ? "mb-3" : ""}`}
      style={{
        borderColor: styles.dot,
        backgroundColor: styles.iconBg,
      }}
    >
      <View className="flex-row items-center">
        <View
          className="mr-3 h-10 w-10 items-center justify-center rounded-[12px]"
          style={{ backgroundColor: adminTheme.surface }}
        >
          <Feather name={item.icon} size={18} color={styles.icon} />
        </View>

        <View className="flex-1">
          <Text
            className="text-[16px] font-semibold"
            style={{ color: adminTheme.slate }}
          >
            {item.title}
          </Text>
          <Text
            className="mt-1 text-sm"
            style={{ color: adminTheme.slateSoft }}
          >
            {item.subtitle}
          </Text>
        </View>

        {canAddExtraDetails ? (
          <Pressable
            onPress={() => setIsFormOpen((current) => !current)}
            className="ml-3 h-8 w-8 items-center justify-center rounded-full"
            style={{ backgroundColor: adminTheme.surface }}
          >
            <Feather
              name={isFormOpen ? "minus" : "plus"}
              size={16}
              color={styles.statusIcon}
            />
          </Pressable>
        ) : (
          <View
            className="ml-3 h-8 w-8 items-center justify-center rounded-full"
            style={{ backgroundColor: styles.statusBg }}
          >
            <Feather
              name={getStatusIconName(item.tone)}
              size={16}
              color={styles.statusIcon}
            />
          </View>
        )}
      </View>

      {isFormOpen && canAddExtraDetails ? (
        <ExtraTagProductForm
          item={item}
          onLoadDetails={onLoadExtraDetails}
          onSaveDetails={onSaveExtraDetails}
          onSaved={() => setIsFormOpen(false)}
        />
      ) : null}
    </View>
  );
}

function AuditScanList({
  items,
  onLoadExtraDetails,
  onSaveExtraDetails,
}: {
  items: AuditScanItem[];
  onLoadExtraDetails: ExtraDetailsLoader;
  onSaveExtraDetails: ExtraDetailsSaver;
}) {
  return (
    <View>
      {items.map((item, index) => (
        <AuditScanRow
          key={`${item.id}-${index}`}
          item={item}
          index={index}
          isLast={index >= items.length - 1}
          onLoadExtraDetails={onLoadExtraDetails}
          onSaveExtraDetails={onSaveExtraDetails}
        />
      ))}
    </View>
  );
}

// Renders the submit action button and disables it when submission is not allowed.
function SubmitActionButton({
  phase,
  canSubmit,
  onSubmitAudit,
  mobile = false,
}: {
  phase: AuditPhase;
  canSubmit: boolean;
  onSubmitAudit: () => void;
  mobile?: boolean;
}) {
  const disabled =
    phase === "submitting" || phase === "submitted" || !canSubmit;

  return (
    <Pressable
      onPress={() => {
        if (phase === "paused") {
          const confirmationMessage =
            "Unscanned expected assets will be finalized as Missing in the report.";
          if (Platform.OS === "web") {
            if (typeof window !== "undefined" && window.confirm(confirmationMessage)) {
              onSubmitAudit();
            }
            return;
          }
          Alert.alert(
            "Complete this warehouse audit?",
            confirmationMessage,
            [
              { text: "Keep paused", style: "cancel" },
              { text: "Complete audit", style: "destructive", onPress: onSubmitAudit },
            ]
          );
          return;
        }
        onSubmitAudit();
      }}
      disabled={disabled}
      className={`items-center rounded-[14px] ${
        mobile ? "px-5 py-4" : "px-4 py-4"
      }`}
      style={{
        backgroundColor: disabled ? adminTheme.mutedBg : adminTheme.primary,
      }}
    >
      <Text
        className={`${mobile ? "text-base" : "text-[18px]"} font-semibold`}
        style={{ color: disabled ? adminTheme.mutedText : "#FFFFFF" }}
      >
        {getSubmitButtonLabel(phase)}
      </Text>
    </Pressable>
  );
}

function PauseActionButton({
  phase,
  canPause,
  isPausing,
  onPauseAudit,
  onResumeAudit,
  mobile = false,
}: {
  phase: AuditPhase;
  canPause: boolean;
  isPausing: boolean;
  onPauseAudit: () => void;
  onResumeAudit: () => void;
  mobile?: boolean;
}) {
  const isPaused = phase === "paused";
  const disabled = (!isPaused && !canPause) || isPausing;

  return (
    <Pressable
      onPress={isPaused ? onResumeAudit : onPauseAudit}
      disabled={disabled}
      className={`items-center rounded-[14px] border ${
        mobile ? "px-5 py-4" : "px-4 py-4"
      }`}
      style={{
        borderColor: disabled ? adminTheme.border : adminTheme.primary,
        backgroundColor: adminTheme.surface,
      }}
    >
      <Text
        className={`${mobile ? "text-base" : "text-[16px]"} font-semibold`}
        style={{ color: disabled ? adminTheme.mutedText : adminTheme.primary }}
      >
        {isPausing ? "Pausing..." : isPaused ? "Resume Audit" : "Pause Audit"}
      </Text>
    </Pressable>
  );
}

function RestartAuditActionButton({
  phase,
  isRestarting,
  isPausing,
  onRestartAudit,
  mobile = false,
}: {
  phase: AuditPhase;
  isRestarting: boolean;
  isPausing: boolean;
  onRestartAudit: () => Promise<boolean>;
  mobile?: boolean;
}) {
  const [confirmationOpen, setConfirmationOpen] = useState(false);

  if (phase !== "paused" && phase !== "scanning") {
    return null;
  }

  const confirmRestart = async () => {
    await onRestartAudit();
    setConfirmationOpen(false);
  };

  return (
    <>
      <Pressable
        onPress={() => setConfirmationOpen(true)}
        disabled={isRestarting || isPausing}
        className={`items-center rounded-[14px] border ${mobile ? "px-5 py-4" : "px-4 py-4"}`}
        style={{
          borderColor: adminTheme.border,
          backgroundColor: adminTheme.surface,
          opacity: isRestarting || isPausing ? 0.6 : 1,
        }}
      >
        <Text className={`${mobile ? "text-base" : "text-[16px]"} font-semibold`} style={{ color: adminTheme.slate }}>
          Restart scan
        </Text>
      </Pressable>

      <Modal
        visible={confirmationOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setConfirmationOpen(false)}
      >
        <View
          className="flex-1 items-center justify-center px-6"
          style={{ backgroundColor: "rgba(15, 23, 42, 0.48)" }}
        >
          <View
            className="w-full rounded-[16px] p-5"
            style={{ maxWidth: 420, backgroundColor: adminTheme.surface }}
          >
            <Text className="text-lg font-semibold" style={{ color: adminTheme.slate }}>
              Restart this scan?
            </Text>
            <Text className="mt-2 text-sm" style={{ color: adminTheme.slateSoft }}>
              The saved scan progress for this warehouse will be cleared and a new scan session will start.
            </Text>
            <View className="mt-5 flex-row justify-end" style={{ gap: 10 }}>
              <Pressable
                onPress={() => setConfirmationOpen(false)}
                disabled={isRestarting || isPausing}
                className="rounded-[8px] border px-4 py-3"
                style={{ borderColor: adminTheme.border, backgroundColor: adminTheme.surface }}
              >
                <Text className="text-sm font-semibold" style={{ color: adminTheme.slate }}>
                  Keep paused
                </Text>
              </Pressable>
              <Pressable
                onPress={() => void confirmRestart()}
                disabled={isRestarting || isPausing}
                className="rounded-[8px] px-4 py-3"
                style={{
                  backgroundColor: adminTheme.primary,
                  opacity: isRestarting || isPausing ? 0.6 : 1,
                }}
              >
                <Text className="text-sm font-semibold text-white">
                  {isRestarting ? "Restarting..." : "Restart scan"}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}

function ProceedNextWarehouseButton({
  show,
  onProceed,
  mobile = false,
}: {
  show: boolean;
  onProceed: () => void;
  mobile?: boolean;
}) {
  if (!show) {
    return null;
  }

  return (
    <Pressable
      onPress={onProceed}
      className={`mt-3 items-center rounded-[14px] border ${
        mobile ? "px-5 py-4" : "px-4 py-4"
      }`}
      style={{
        borderColor: adminTheme.primary,
        backgroundColor: adminTheme.surface,
      }}
    >
      <Text
        className={`${mobile ? "text-base" : "text-[16px]"} font-semibold`}
        style={{ color: adminTheme.primary }}
      >
        Proceed to next warehouse
      </Text>
    </Pressable>
  );
}

// Renders the desktop-only progress summary card with scan counts and a submit button.
function DesktopProgressCard({
  phase,
  scanned,
  found,
  missing,
  pending,
  extra,
  canSubmit,
  canPause,
  isPausingAudit,
  isRestartingAudit,
  totalAssets,
  onPauseAudit,
  onResumeAudit,
  onRestartAudit,
  onSubmitAudit,
  hasNextWarehouse,
  onProceedNextWarehouse,
}: {
  phase: AuditPhase;
  scanned: number;
  found: number;
  missing: number;
  pending: number;
  extra: number;
  canSubmit: boolean;
  canPause: boolean;
  isPausingAudit: boolean;
  isRestartingAudit: boolean;
  totalAssets: number;
  onPauseAudit: () => void;
  onResumeAudit: () => void;
  onRestartAudit: () => Promise<boolean>;
  onSubmitAudit: () => void;
  hasNextWarehouse: boolean;
  onProceedNextWarehouse: () => void;
}) {
  const progress = totalAssets > 0 ? Math.min(scanned / totalAssets, 1) : 0;

  const cards = [
    { label: "Found", value: found, bg: "#EAF5DB", text: "#5D8B1F" },
    { label: phase === "submitted" ? "Missing" : "Yet to scan", value: phase === "submitted" ? missing : pending, bg: phase === "submitted" ? "#FCE8E8" : "#DBEAFE", text: phase === "submitted" ? "#C0392B" : "#1D4ED8" },
    { label: "Extra", value: extra, bg: "#FFF1DB", text: "#B7791F" },
  ] as const;

  return (
    <View
      className="rounded-[20px] border p-5"
      style={{ borderColor: adminTheme.border, backgroundColor: adminTheme.surface }}
    >
      <Text
        className="text-[18px] font-semibold"
        style={{ color: adminTheme.slate }}
      >
        Scan progress
      </Text>

      <View className="mt-5 flex-row items-center justify-between">
        <Text className="text-base" style={{ color: adminTheme.slateSoft }}>
          Scanned
        </Text>
        <Text
          className="text-[18px] font-semibold"
          style={{ color: adminTheme.slate }}
        >
          {scanned} / {totalAssets}
        </Text>
      </View>

      <View
        className="mt-3 h-[4px] rounded-full"
        style={{ backgroundColor: adminTheme.border }}
      >
        <View
          className="h-[4px] rounded-full"
          style={{
            width: `${progress * 100}%`,
            backgroundColor: adminTheme.primary,
          }}
        />
      </View>

      <View className="mt-4 flex-row" style={{ gap: 10 }}>
        {cards.map((card) => (
          <View
            key={card.label}
            className="flex-1 items-center rounded-[16px] py-4"
            style={{ backgroundColor: card.bg }}
          >
            <Text
              className="text-[18px] font-semibold"
              style={{ color: card.text }}
            >
              {card.value}
            </Text>
            <Text className="mt-1 text-xs" style={{ color: card.text }}>
              {card.label}
            </Text>
          </View>
        ))}
      </View>

      <View className="mt-4">
        <PauseActionButton
          phase={phase}
          canPause={canPause}
          isPausing={isPausingAudit}
          onPauseAudit={onPauseAudit}
          onResumeAudit={onResumeAudit}
        />
        {phase === "paused" || phase === "scanning" ? (
          <View className="mt-3">
            <RestartAuditActionButton
              phase={phase}
              isRestarting={isRestartingAudit}
              isPausing={isPausingAudit}
              onRestartAudit={onRestartAudit}
            />
          </View>
        ) : null}
        <View className="mt-3" />
        <SubmitActionButton
          phase={phase}
          canSubmit={canSubmit}
          onSubmitAudit={onSubmitAudit}
        />
        <ProceedNextWarehouseButton
          show={phase === "submitted" && hasNextWarehouse}
          onProceed={onProceedNextWarehouse}
        />
      </View>
    </View>
  );
}

// Shows a boxed notice describing current warehouse selection status and back navigation.
function WarehouseSelectionNotice({
  warehouseName,
  isReportReady = false,
  onBack,
}: {
  warehouseName?: string | null;
  isReportReady?: boolean;
  onBack?: () => void;
}) {
  return (
    <View
      className="rounded-[20px] border px-5 py-5"
      style={{
        borderColor: adminTheme.border,
        backgroundColor: adminTheme.surface,
      }}
    >
      <View className="flex-row items-center justify-between" style={{ gap: 16 }}>
        <View className="flex-1 flex-row items-center">
          <View
            className="mr-3 h-10 w-10 items-center justify-center rounded-[12px]"
            style={{ backgroundColor: adminTheme.infoBg }}
          >
            <Feather name="package" size={18} color={adminTheme.primary} />
          </View>
          <View className="flex-1">
            <Text className="text-[16px] font-semibold" style={{ color: adminTheme.slate }}>
              {isReportReady && warehouseName
                ? `Combined report: ${warehouseName}`
                : warehouseName
                ? `${warehouseName} selected`
                : "Select a warehouse to continue"}
            </Text>
            <Text className="mt-1 text-sm leading-5" style={{ color: adminTheme.slateSoft }}>
              {isReportReady
                ? "The audit report includes assets from all scanned warehouses."
                : warehouseName
                ? "The warehouse-specific scan screen is active now. Use back to return to the warehouse list."
                : "Choose a warehouse first. After that, only the scanning screen will be shown."}
            </Text>
          </View>
        </View>

        {warehouseName && onBack ? (
          <Pressable
            onPress={onBack}
            className="rounded-[14px] border px-4 py-3"
            style={{ borderColor: adminTheme.border, backgroundColor: adminTheme.surfaceAlt }}
          >
            <Text className="text-sm font-semibold" style={{ color: adminTheme.slate }}>
              Back
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function MobileAuditProgressSummary({
  found,
  missing,
  pending,
  phase,
  extra,
}: {
  found: number;
  missing: number;
  pending: number;
  phase: AuditPhase;
  extra: number;
}) {
  const cards = [
    { label: "Found", value: found, bg: "#EAF5DB", text: "#5D8B1F" },
    { label: phase === "submitted" ? "Missing" : "Yet to scan", value: phase === "submitted" ? missing : pending, bg: phase === "submitted" ? "#FCE8E8" : "#DBEAFE", text: phase === "submitted" ? "#C0392B" : "#1D4ED8" },
    { label: "Extra", value: extra, bg: "#FFF1DB", text: "#B7791F" },
  ] as const;

  return (
    <View className="flex-row" style={{ gap: 10 }}>
      {cards.map((card) => (
        <View
          key={card.label}
          className="flex-1 items-center rounded-[14px] py-3"
          style={{ backgroundColor: card.bg }}
        >
          <Text className="text-[18px] font-semibold" style={{ color: card.text }}>
            {card.value}
          </Text>
          <Text className="mt-1 text-xs" style={{ color: card.text }}>
            {card.label}
          </Text>
        </View>
      ))}
    </View>
  );
}

// Mobile-specific audit screen layout that uses the scan hook and setup hook together.
function MobileAuditScan() {
  const {
    items,
    auditPhase,
    canSubmit,
    canPause,
    isPausingAudit,
    isRestartingAudit,
    submitError,
    connectionStatus,
    prepareMultiWarehouseAudit,
    startAudit,
    restartAudit,
    auditMqttMachineId,
    scanAssetCode,
    loadExtraTagProductDetails,
    saveExtraTagProductDetails,
    pauseAudit,
    submitAudit,
    proceedToNextWarehouse,
    resetAudit,
    summary,
    auditWarehouseId,
    auditWarehouseIds,
    hasNextWarehouse,
    expectedAssetCount,
    isPreparingWarehouse,
  } = useAuditScanState();
  const {
    organization,
    warehouses,
    rfidMachines,
    selectedWarehouse,
    selectedWarehouseIds,
    selectedMachine,
    selectedMachineId,
    setSelectedWarehouseId,
    setSelectedMachineId,
    toggleSelectedWarehouseId,
    isLoading,
    error,
    refreshSetup,
  } = useAuditSetup();
  useEffect(() => {
    if (
      auditPhase === "paused" &&
      auditMqttMachineId &&
      rfidMachines.some((machine) => machine.id === auditMqttMachineId) &&
      selectedMachineId !== auditMqttMachineId
    ) {
      setSelectedMachineId(auditMqttMachineId);
    }
  }, [auditMqttMachineId, auditPhase, rfidMachines, selectedMachineId, setSelectedMachineId]);
  const selectionLocked =
    auditPhase === "scanning" ||
    auditPhase === "paused" ||
    auditPhase === "submitting" ||
    isPreparingWarehouse;
  const activeWarehouseId = auditWarehouseId;
  const activeWarehouse = getWarehouseById(warehouses, activeWarehouseId) ?? selectedWarehouse;
  const isFinalCombinedReport =
    auditPhase === "submitted" && auditWarehouseIds.length > 1 && !hasNextWarehouse;
  const auditHeaderWarehouseName = isFinalCombinedReport
    ? getWarehouseNamesInScanOrder(warehouses, auditWarehouseIds) || activeWarehouse?.name
    : activeWarehouse?.name;
  const hasSelectedWarehouse = Boolean(activeWarehouseId);
  const totalAssets = hasSelectedWarehouse
    ? getSelectedWarehouseTotalAssets(activeWarehouse, expectedAssetCount)
    : auditScanOverview.totalAssets;
  const selectedWarehouseSummary = getSelectedWarehouseSummary(
    warehouses,
    selectedWarehouseIds
  );
  const canPrepareAudit =
    selectedWarehouseIds.length > 0 && Boolean(selectedMachine) && !isPreparingWarehouse;
  const restartAuditWithSelectedMachine = () => {
    const targetMachineId = auditMqttMachineId ?? selectedMachine?.id ?? null;
    const targetMachine = rfidMachines.find((machine) => machine.id === targetMachineId);
    return restartAudit(targetMachineId, targetMachine?.topic ?? null);
  };
  const resumeAuditWithSelectedMachine = () => {
    if (!activeWarehouseId) return;
    const targetMachineId = auditMqttMachineId ?? selectedMachine?.id ?? null;
    const targetMachine = rfidMachines.find((machine) => machine.id === targetMachineId);
    void startAudit(activeWarehouseId, targetMachine?.topic, targetMachineId);
  };
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [statusMenuOpen, setStatusMenuOpen] = useState(false);

  const filteredItems = useMemo(
    () => filterAuditItems(items, searchTerm, statusFilter),
    [items, searchTerm, statusFilter]
  );

  const handleSelectWarehouse = (warehouseId: string) => {
    toggleSelectedWarehouseId(warehouseId);
  };

  const startSelectedWarehouseSession = () => {
    void prepareMultiWarehouseAudit(
      selectedWarehouseIds,
      selectedWarehouseIds.map((warehouseId) => ({
        id: warehouseId,
        name: getWarehouseById(warehouses, warehouseId)?.name,
      }))
    );
  };

  const goBackToWarehouseSelection = () => {
    resetAudit();
    setSelectedWarehouseId(null);
  };

  return (
    <ScrollView
      className="flex-1"
      contentContainerStyle={{ paddingBottom: 20 }}
      showsVerticalScrollIndicator={false}
    >
      {!hasSelectedWarehouse ? (
        <>
          <View className="px-4 pt-4">
            <AuditSetupPanel
              organization={organization}
              warehouses={warehouses}
              machines={rfidMachines}
              selectedWarehouseIds={selectedWarehouseIds}
              selectedMachineId={selectedMachineId}
              onSelectWarehouse={handleSelectWarehouse}
              onToggleWarehouse={handleSelectWarehouse}
              onSelectMachine={setSelectedMachineId}
              isLoading={isLoading}
              error={error}
              onRetry={refreshSetup}
              selectionLocked={selectionLocked}
            />
          </View>

          <View className="px-4 pt-4">
            <Pressable
              onPress={startSelectedWarehouseSession}
              disabled={!canPrepareAudit}
              className="items-center rounded-[18px] px-5 py-4"
              style={{
                backgroundColor:
                  canPrepareAudit
                    ? adminTheme.primary
                    : adminTheme.mutedBg,
              }}
            >
              <Text
                className="text-base font-semibold"
                style={{
                  color:
                    canPrepareAudit
                      ? "#FFFFFF"
                      : adminTheme.mutedText,
                }}
              >
                {isPreparingWarehouse
                  ? "Preparing warehouses..."
                  : selectedWarehouseSummary && selectedMachine
                    ? `Start audit for ${selectedWarehouseSummary}`
                    : "Select warehouses and machine to start"}
              </Text>
            </Pressable>
          </View>
 
          <View className="px-4 pt-4">
            <WarehouseSelectionNotice />
          </View>
        </>
      ) : (
        <>
          <View className="px-4 pt-4">
            <WarehouseSelectionNotice
              warehouseName={auditHeaderWarehouseName}
              isReportReady={isFinalCombinedReport}
              onBack={goBackToWarehouseSelection}
            />
          </View>

          <View className="px-4 pt-4">
            <MobileAuditProgressSummary
              found={summary.found}
              missing={summary.missing}
              pending={summary.pending ?? 0}
              extra={summary.extra}
              phase={auditPhase}
            />
          </View>

          <View className="px-4 pt-4">
            <MultiSourceScanWorkspace
              phase={auditPhase}
              connectionStatus={connectionStatus}
              onStartAudit={() => {
                if (activeWarehouseId) {
                  startAudit(activeWarehouseId, selectedMachine?.topic, selectedMachine?.id);
                }
              }}
              submitError={submitError}
              scanned={summary.scanned}
              found={summary.found}
              missing={summary.missing}
              extra={summary.extra}
              totalAssets={totalAssets}
              onScanCode={scanAssetCode}
              mobile
            />
          </View>

          <View className="px-4 pt-3">
            <View className="mb-3">
              <Text
                className="text-[18px] font-semibold"
                style={{ color: adminTheme.slate }}
              >
                {getListHeading(auditPhase)}
              </Text>
            </View>

            <View className="mb-4">
              <View className="flex-col" style={{ gap: 10 }}>
                <View
                  className="flex-1 rounded-[14px] border px-3 py-2"
                  style={{
                    borderColor: adminTheme.border,
                    backgroundColor: adminTheme.surface,
                  }}
                >
                  <TextInput
                    value={searchTerm}
                    onChangeText={setSearchTerm}
                    placeholder="Search products, tags, or details"
                    placeholderTextColor="#94A3B8"
                    className="text-base"
                    style={{ color: adminTheme.slate }}
                  />
                </View>

                <View style={{ width: "100%" }}>
                  <Pressable
                    onPress={() => setStatusMenuOpen((current) => !current)}
                    className="flex-row items-center justify-between rounded-[14px] border px-3 py-2"
                    style={{
                      borderColor: adminTheme.border,
                      backgroundColor: adminTheme.surface,
                    }}
                  >
                    <Text className="text-base" style={{ color: adminTheme.slate }}>
                      {statusFilter === "all"
                        ? "All statuses"
                        : statusFilter.charAt(0).toUpperCase() + statusFilter.slice(1)}
                    </Text>
                    <Feather
                      name="chevron-down"
                      size={18}
                      color={adminTheme.slateSoft}
                      style={{ marginLeft: 8 }}
                    />
                  </Pressable>

                  {statusMenuOpen ? (
                    <View
                      className="mt-2 w-full rounded-[16px] border bg-white"
                      style={{ borderColor: adminTheme.border }}
                    >
                      {(["all", "found", "missing", "pending", "extra"] as StatusFilter[]).map(
                        (option) => (
                          <Pressable
                            key={option}
                            onPress={() => {
                              setStatusFilter(option);
                              setStatusMenuOpen(false);
                            }}
                            className="px-4 py-3"
                          >
                            <Text
                              style={{
                                color:
                                  statusFilter === option
                                    ? adminTheme.primary
                                    : adminTheme.slate,
                              }}
                            >
                              {option === "all"
                                ? "All"
                                : option.charAt(0).toUpperCase() + option.slice(1)}
                            </Text>
                          </Pressable>
                        )
                      )}
                    </View>
                  ) : null}
                </View>
              </View>
              <Text className="mt-2 text-sm" style={{ color: adminTheme.slateSoft }}>
                Showing {filteredItems.length} of {items.length} results
              </Text>
            </View>

            {auditPhase !== "idle" && items.length > 0 ? (
              filteredItems.length > 0 ? (
                <AuditScanList
                  items={filteredItems}
                  onLoadExtraDetails={loadExtraTagProductDetails}
                  onSaveExtraDetails={saveExtraTagProductDetails}
                />
              ) : (
                <View
                  className="rounded-[18px] border px-4 py-5"
                  style={{
                    borderColor: adminTheme.border,
                    backgroundColor: adminTheme.surface,
                  }}
                >
                  <Text className="text-sm" style={{ color: adminTheme.slateSoft }}>
                    No audit items match the current search or status filter.
                  </Text>
                </View>
              )
            ) : (
              <View
                className="rounded-[18px] border px-4 py-5"
                style={{
                  borderColor: adminTheme.border,
                  backgroundColor: adminTheme.surface,
                }}
              >
                <Text className="text-sm" style={{ color: adminTheme.slateSoft }}>
                  {getEmptyStateDescription(auditPhase)}
                </Text>
              </View>
            )}
          </View>

          <View className="px-4 pt-4">
            <SubmitActionButton
              phase={auditPhase}
              canSubmit={canSubmit}
              onSubmitAudit={submitAudit}
              mobile
            />
            <View className="mt-3" />
            <PauseActionButton
              phase={auditPhase}
              canPause={canPause}
              isPausing={isPausingAudit}
              onPauseAudit={pauseAudit}
              onResumeAudit={resumeAuditWithSelectedMachine}
              mobile
            />
            {auditPhase === "paused" || auditPhase === "scanning" ? (
              <View className="mt-3">
                <RestartAuditActionButton
                  phase={auditPhase}
                  isRestarting={isRestartingAudit}
                  isPausing={isPausingAudit}
                  onRestartAudit={restartAuditWithSelectedMachine}
                  mobile
                />
              </View>
            ) : null}
            <ProceedNextWarehouseButton
              show={auditPhase === "submitted" && hasNextWarehouse}
              onProceed={proceedToNextWarehouse}
              mobile
            />
          </View>

          <View className="px-4 pt-4">
            <View
              className="flex-row items-center justify-center rounded-[16px] px-4 py-3"
              style={{ backgroundColor: adminTheme.surface }}
            >
              <LegendRow />
            </View>
          </View>
        </>
      )}
    </ScrollView>
  );
}

// Desktop-specific audit screen layout that uses wider page space for progress and scan panels.
function DesktopAuditScan({ width }: { width: number }) {
  const {
    items,
    auditPhase,
    canSubmit,
    canPause,
    isPausingAudit,
    isRestartingAudit,
    submitError,
    connectionStatus,
    prepareMultiWarehouseAudit,
    startAudit,
    restartAudit,
    auditMqttMachineId,
    scanAssetCode,
    loadExtraTagProductDetails,
    saveExtraTagProductDetails,
    pauseAudit,
    submitAudit,
    proceedToNextWarehouse,
    resetAudit,
    summary,
    auditWarehouseId,
    auditWarehouseIds,
    hasNextWarehouse,
    expectedAssetCount,
    isPreparingWarehouse,
  } = useAuditScanState();
  const {
    organization,
    warehouses,
    rfidMachines,
    selectedWarehouse,
    selectedWarehouseIds,
    selectedMachine,
    selectedMachineId,
    setSelectedWarehouseId,
    setSelectedMachineId,
    toggleSelectedWarehouseId,
    isLoading,
    error,
    refreshSetup,
  } = useAuditSetup();
  useEffect(() => {
    if (
      auditPhase === "paused" &&
      auditMqttMachineId &&
      rfidMachines.some((machine) => machine.id === auditMqttMachineId) &&
      selectedMachineId !== auditMqttMachineId
    ) {
      setSelectedMachineId(auditMqttMachineId);
    }
  }, [auditMqttMachineId, auditPhase, rfidMachines, selectedMachineId, setSelectedMachineId]);
  const twoColumn = width >= 1340;
  const selectionLocked =
    auditPhase === "scanning" ||
    auditPhase === "paused" ||
    auditPhase === "submitting" ||
    isPreparingWarehouse;
  const activeWarehouseId = auditWarehouseId;
  const activeWarehouse = getWarehouseById(warehouses, activeWarehouseId) ?? selectedWarehouse;
  const isFinalCombinedReport =
    auditPhase === "submitted" && auditWarehouseIds.length > 1 && !hasNextWarehouse;
  const auditHeaderWarehouseName = isFinalCombinedReport
    ? getWarehouseNamesInScanOrder(warehouses, auditWarehouseIds) || activeWarehouse?.name
    : activeWarehouse?.name;
  const hasSelectedWarehouse = Boolean(activeWarehouseId);
  const totalAssets = hasSelectedWarehouse
    ? getSelectedWarehouseTotalAssets(activeWarehouse, expectedAssetCount)
    : auditScanOverview.totalAssets;
  const selectedWarehouseSummary = getSelectedWarehouseSummary(
    warehouses,
    selectedWarehouseIds
  );
  const canPrepareAudit =
    selectedWarehouseIds.length > 0 && Boolean(selectedMachine) && !isPreparingWarehouse;
  const restartAuditWithSelectedMachine = () => {
    const targetMachineId = auditMqttMachineId ?? selectedMachine?.id ?? null;
    const targetMachine = rfidMachines.find((machine) => machine.id === targetMachineId);
    return restartAudit(targetMachineId, targetMachine?.topic ?? null);
  };
  const resumeAuditWithSelectedMachine = () => {
    if (!activeWarehouseId) return;
    const targetMachineId = auditMqttMachineId ?? selectedMachine?.id ?? null;
    const targetMachine = rfidMachines.find((machine) => machine.id === targetMachineId);
    void startAudit(activeWarehouseId, targetMachine?.topic, targetMachineId);
  };
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [statusMenuOpen, setStatusMenuOpen] = useState(false);

  const filteredItems = useMemo(
    () => filterAuditItems(items, searchTerm, statusFilter),
    [items, searchTerm, statusFilter]
  );

  const handleSelectWarehouse = (warehouseId: string) => {
    toggleSelectedWarehouseId(warehouseId);
  };

  const startSelectedWarehouseSession = () => {
    void prepareMultiWarehouseAudit(
      selectedWarehouseIds,
      selectedWarehouseIds.map((warehouseId) => ({
        id: warehouseId,
        name: getWarehouseById(warehouses, warehouseId)?.name,
      }))
    );
  };

  const goBackToWarehouseSelection = () => {
    resetAudit();
    setSelectedWarehouseId(null);
  };

  return (
    <ScrollView
      className="flex-1"
      contentContainerStyle={{ paddingHorizontal: 20, paddingVertical: 20 }}
      showsVerticalScrollIndicator={false}
    >
      <View className="mb-5 flex-row items-start justify-between">
        <View>
          <Text
            className="text-[28px] font-semibold"
            style={{ color: adminTheme.slate }}
          >
            {hasSelectedWarehouse
              ? auditHeaderWarehouseName ?? auditScanOverview.title
              : auditScanOverview.title}
          </Text>
          <Text className="mt-1 text-base" style={{ color: adminTheme.slateSoft }}>
            {hasSelectedWarehouse
              ? isFinalCombinedReport
                ? "Combined warehouse report"
                : "Warehouse scan"
              : auditScanOverview.desktopMeta}
          </Text>
        </View>
      </View>

      {!hasSelectedWarehouse ? (
        <>
          <View className="mb-5">
            <AuditSetupPanel
              organization={organization}
              warehouses={warehouses}
              machines={rfidMachines}
              selectedWarehouseIds={selectedWarehouseIds}
              selectedMachineId={selectedMachineId}
              onSelectWarehouse={handleSelectWarehouse}
              onToggleWarehouse={handleSelectWarehouse}
              onSelectMachine={setSelectedMachineId}
              isLoading={isLoading}
              error={error}
              onRetry={refreshSetup}
              selectionLocked={selectionLocked}
            />
          </View>

          <View className="mb-5">
            <Pressable
              onPress={startSelectedWarehouseSession}
              disabled={!canPrepareAudit}
              className="items-center rounded-[18px] px-5 py-4"
              style={{
                backgroundColor:
                  canPrepareAudit
                    ? adminTheme.primary
                    : adminTheme.mutedBg,
              }}
            >
              <Text
                className="text-base font-semibold"
                style={{
                  color:
                    canPrepareAudit
                      ? "#FFFFFF"
                      : adminTheme.mutedText,
                }}
              >
                {isPreparingWarehouse
                  ? "Preparing warehouses..."
                  : selectedWarehouseSummary && selectedMachine
                    ? `Start audit for ${selectedWarehouseSummary}`
                    : "Select warehouses and machine to start"}
              </Text>
            </Pressable>
          </View>

          <WarehouseSelectionNotice />
        </>
      ) : (
        <>
          <View className="mb-5">
            <WarehouseSelectionNotice
              warehouseName={auditHeaderWarehouseName}
              isReportReady={isFinalCombinedReport}
              onBack={goBackToWarehouseSelection}
            />
          </View>

          <View
            className="mb-4 flex-row"
            style={{ gap: 18, alignItems: "flex-start" }}
          >
            <View style={{ flex: 1.25 }}>
              <MultiSourceScanWorkspace
                phase={auditPhase}
                connectionStatus={connectionStatus}
                onStartAudit={() => {
                  if (activeWarehouseId) {
                    startAudit(activeWarehouseId, selectedMachine?.topic, selectedMachine?.id);
                  }
                }}
                submitError={submitError}
                scanned={summary.scanned}
                found={summary.found}
                missing={summary.missing}
                extra={summary.extra}
                totalAssets={totalAssets}
                onScanCode={scanAssetCode}
              />
            </View>
            <View style={{ width: twoColumn ? 300 : 260 }}>
              <DesktopProgressCard
                phase={auditPhase}
                scanned={summary.scanned}
                found={summary.found}
                missing={summary.missing}
                pending={summary.pending ?? 0}
                extra={summary.extra}
                canSubmit={canSubmit}
                canPause={canPause}
                isPausingAudit={isPausingAudit}
                isRestartingAudit={isRestartingAudit}
                totalAssets={totalAssets}
                onPauseAudit={pauseAudit}
                onResumeAudit={resumeAuditWithSelectedMachine}
                onRestartAudit={restartAuditWithSelectedMachine}
                onSubmitAudit={submitAudit}
                hasNextWarehouse={hasNextWarehouse}
                onProceedNextWarehouse={proceedToNextWarehouse}
              />
            </View>
          </View>

          <View className="mb-3">
            <LegendRow />
          </View>

          {auditPhase !== "idle" && items.length > 0 ? (
            <>
              <View className="mb-3">
                <View className="mb-3 flex-row items-center justify-between">
                  <Text
                    className="text-[18px] font-semibold"
                    style={{ color: adminTheme.slate }}
                  >
                    {getListHeading(auditPhase)}
                  </Text>
                </View>

                <View className="mb-4">
                  <View className="flex-row items-center" style={{ gap: 10 }}>
                    <View
                      className="flex-1 rounded-[14px] border px-3 py-2"
                      style={{
                        borderColor: adminTheme.border,
                        backgroundColor: adminTheme.surface,
                      }}
                    >
                      <TextInput
                        value={searchTerm}
                        onChangeText={setSearchTerm}
                        placeholder="Search products, tags, or details"
                        placeholderTextColor="#94A3B8"
                        className="text-base"
                        style={{ color: adminTheme.slate }}
                      />
                    </View>

                    <View className="relative">
                      <Pressable
                        onPress={() => setStatusMenuOpen((current) => !current)}
                        className="flex-row items-center rounded-[14px] border px-3 py-2"
                        style={{
                          borderColor: adminTheme.border,
                          backgroundColor: adminTheme.surface,
                        }}
                      >
                        <Text className="text-base" style={{ color: adminTheme.slate }}>
                          {statusFilter === "all"
                            ? "All statuses"
                            : statusFilter.charAt(0).toUpperCase() + statusFilter.slice(1)}
                        </Text>
                        <Feather
                          name="chevron-down"
                          size={18}
                          color={adminTheme.slateSoft}
                          style={{ marginLeft: 8 }}
                        />
                      </Pressable>

                      {statusMenuOpen ? (
                        <View
                          className="absolute right-0 mt-2 w-44 rounded-[16px] border bg-white shadow"
                          style={{ borderColor: adminTheme.border }}
                        >
                          {(["all", "found", "missing", "pending", "extra"] as StatusFilter[]).map(
                            (option) => (
                              <Pressable
                                key={option}
                                onPress={() => {
                                  setStatusFilter(option);
                                  setStatusMenuOpen(false);
                                }}
                                className="px-4 py-3"
                              >
                                <Text
                                  style={{
                                    color:
                                      statusFilter === option
                                        ? adminTheme.primary
                                        : adminTheme.slate,
                                  }}
                                >
                                  {option === "all"
                                    ? "All"
                                    : option.charAt(0).toUpperCase() + option.slice(1)}
                                </Text>
                              </Pressable>
                            )
                          )}
                        </View>
                      ) : null}
                    </View>
                  </View>
                  <Text className="mt-2 text-sm" style={{ color: adminTheme.slateSoft }}>
                    Showing {filteredItems.length} of {items.length} results
                  </Text>
                </View>
              </View>

              {filteredItems.length > 0 ? (
                <AuditScanList
                  items={filteredItems}
                  onLoadExtraDetails={loadExtraTagProductDetails}
                  onSaveExtraDetails={saveExtraTagProductDetails}
                />
              ) : (
                <View
                  className="rounded-[20px] border px-5 py-5"
                  style={{
                    borderColor: adminTheme.border,
                    backgroundColor: adminTheme.surface,
                  }}
                >
                  <Text className="text-base" style={{ color: adminTheme.slateSoft }}>
                    No audit items match the current search or status filter.
                  </Text>
                </View>
              )}
            </>
          ) : (
            <View
              className="rounded-[20px] border px-5 py-5"
              style={{
                borderColor: adminTheme.border,
                backgroundColor: adminTheme.surface,
              }}
            >
              <Text className="text-base" style={{ color: adminTheme.slateSoft }}>
                {getEmptyStateDescription(auditPhase)}
              </Text>
            </View>
          )}
        </>
      )}
    </ScrollView>
  );
}

// Main audit screen entry component that chooses between mobile, desktop, or employee audit views.
export default function AuditScanScreen() {
  const { width } = useWindowDimensions();
  const isMobile = width < 1024;

  return isMobile ? <MobileAuditScan /> : <DesktopAuditScan width={width} />;
}






