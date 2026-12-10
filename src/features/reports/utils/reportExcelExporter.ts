import {
  LatestAuditReport,
  LatestAuditReportExcelRow,
  LatestAuditReportWarehouseSection,
} from "@/features/reports/state/latestAuditReportStore";
import { File as ExpoFile, Paths } from "expo-file-system";
import { shareAsync } from "expo-sharing";
import { Platform } from "react-native";

const EXCEL_HEADERS = [
  "Sno",
  "New Cost Centre",
  "Cost Centre Description",
  "New Functional Location",
  "Asset No",
  "Plant No",
  "Plant Identification",
  "Rfid Tagging Position",
  "Quantity",
  "Audit Start",
  "Audit End",
  "Audit Status",
] as const;

function escapeCell(value: string | number | null | undefined) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getReportSections(
  report: LatestAuditReport
): LatestAuditReportWarehouseSection[] {
  if (report.warehouseSections?.length) {
    return report.warehouseSections;
  }

  return [
    {
      warehouseId: null,
      warehouseName: report.location,
      referenceId: report.referenceId,
      observedAt: report.observedAt,
      summary: report.summary,
      items: report.items,
      excelRows: report.excelRows,
    },
  ];
}

function parseProductCodeFromSubtitle(subtitle: string) {
  const parts = subtitle
    .split(" - ")
    .map((part) => part.trim())
    .filter(Boolean);

  return parts.length > 1 ? parts[1] : "";
}

function getItemHsnCode(item: LatestAuditReport["items"][number]) {
  return item.reportFields?.hsnCode ?? item.extraProductDetails?.HSNCode ?? "";
}

function getItemProductCode(item: LatestAuditReport["items"][number]) {
  return (
    item.reportFields?.productCode ??
    item.extraProductDetails?.ProductCode ??
    parseProductCodeFromSubtitle(item.subtitle)
  );
}

function getItemModelNoAndCatelog(item: LatestAuditReport["items"][number]) {
  return (
    item.reportFields?.modelNoAndCatelog ??
    item.extraProductDetails?.ModelNo ??
    ""
  );
}

function buildFallbackRows(report: LatestAuditReport): LatestAuditReportExcelRow[] {
  return getReportSections(report).flatMap((section) =>
    section.items.map((item, index) => ({
      sno: index + 1,
      newCostCentre: section.warehouseName || report.location,
      costCentreDescription: getItemHsnCode(item),
      newFunctionalLocation:
        item.tone === "missing" ? "" : section.warehouseName || report.location,
      assetNo: getItemProductCode(item),
      plantNo: getItemModelNoAndCatelog(item),
      plantIdentification: item.title,
      rfidTaggingPosition: item.id,
      quantity: "1",
      auditStart: section.observedAt ?? report.observedAt ?? "",
      auditEnd: section.observedAt ?? report.observedAt ?? "",
      auditStatus: item.tone === "pending" ? "Yet to scan" : item.tone === "missing" ? "Missing" : item.tone === "extra" ? "Extra" : "Found",
    }))
  );
}

function getExcelRows(report: LatestAuditReport): LatestAuditReportExcelRow[] {
  const sectionRows = getReportSections(report).flatMap(
    (section) => section.excelRows ?? []
  );
  const rows = sectionRows.length > 0 ? sectionRows : report.excelRows ?? [];

  if (rows.length > 0) {
    return rows.map((row, index) => ({
      ...row,
      sno: index + 1,
    }));
  }

  return buildFallbackRows(report).map((row, index) => ({
    ...row,
    sno: index + 1,
  }));
}

function buildExcelHtml(report: LatestAuditReport) {
  const rows = getExcelRows(report);
  const includeAuditStatus = report.status !== "Completed";
  const headers = includeAuditStatus ? EXCEL_HEADERS : EXCEL_HEADERS.slice(0, -1);
  const headerHtml = headers.map(
    (header) => `<th>${escapeCell(header)}</th>`
  ).join("");
  const rowHtml = rows
    .map(
      (row) => `
        <tr>
          <td>${escapeCell(row.sno)}</td>
          <td>${escapeCell(row.newCostCentre)}</td>
          <td>${escapeCell(row.costCentreDescription)}</td>
          <td>${escapeCell(row.newFunctionalLocation)}</td>
          <td>${escapeCell(row.assetNo)}</td>
          <td>${escapeCell(row.plantNo)}</td>
          <td>${escapeCell(row.plantIdentification)}</td>
          <td>${escapeCell(row.rfidTaggingPosition)}</td>
          <td>${escapeCell(row.quantity)}</td>
          <td>${escapeCell(row.auditStart)}</td>
          <td>${escapeCell(row.auditEnd)}</td>
          ${includeAuditStatus ? `<td>${escapeCell(row.auditStatus ?? report.status)}</td>` : ""}
        </tr>
      `
    )
    .join("");

  return `
    <html xmlns:o="urn:schemas-microsoft-com:office:office"
      xmlns:x="urn:schemas-microsoft-com:office:excel"
      xmlns="http://www.w3.org/TR/REC-html40">
      <head>
        <meta charset="UTF-8" />
        <style>
          table { border-collapse: collapse; }
          th, td { border: 1px solid #999; padding: 8px; mso-number-format:"\\@"; }
          th { font-weight: 700; background: #e8eef8; }
        </style>
      </head>
      <body>
        <table>
          <thead><tr>${headerHtml}</tr></thead>
          <tbody>${rowHtml}</tbody>
        </table>
      </body>
    </html>
  `;
}

function downloadExcelWeb(html: string, fileName: string) {
  if (typeof window === "undefined") {
    return;
  }

  const blob = new Blob([html], {
    type: "application/vnd.ms-excel;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${fileName}.xls`;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  // Browsers may start reading the blob after click() returns. Revoking here
  // can cancel the download before it begins, especially on mobile browsers.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function generateAuditReportExcelFile(report: LatestAuditReport) {
  const html = buildExcelHtml(report);
  const fileName = `Audit-Report-${Date.now()}.xls`;

  if (Platform.OS === "web") {
    return new globalThis.File(
      [new Blob([html], { type: "application/vnd.ms-excel;charset=utf-8" })],
      fileName,
      {
        type: "application/vnd.ms-excel",
      }
    );
  }

  const file = new ExpoFile(Paths.document, fileName);
  file.write(html);

  return {
    uri: file.uri,
    name: file.name,
    type: "application/vnd.ms-excel",
  };
}

export async function exportAuditReportAsExcel(report: LatestAuditReport) {
  if (Platform.OS === "web") {
    downloadExcelWeb(buildExcelHtml(report), `Audit-Report-${Date.now()}`);
    return;
  }

  const attachment = await generateAuditReportExcelFile(report);
  const uri =
    typeof attachment === "object" && attachment && "uri" in attachment && typeof attachment.uri === "string"
      ? attachment.uri
      : undefined;

  if (!uri) {
    return;
  }

  await shareAsync(uri, {
    mimeType: "application/vnd.ms-excel",
    dialogTitle: "Audit Excel Report",
    UTI: "com.microsoft.excel.xls",
  });
}
