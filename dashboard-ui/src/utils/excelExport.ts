/**
 * Zero-dependency native OOXML (.xlsx) generator for Perf-Delta Transaction Breakdown.
 *
 * Produces a standards-compliant ECMA-376 Excel workbook (ZIP method 0 / STORE + CRC32)
 * with zero external dependencies so it works identically in both the live dashboard and
 * the single-file Offline HTML export without bloating the bundle.
 */
import type { EndpointMetric, PerformanceTestRun } from '../types/performance';

export interface ExcelBaselineLookup {
  run: PerformanceTestRun;
  tag: string;
  epMap: Map<string, EndpointMetric>;
}

export interface TransactionExcelExportOptions {
  run: PerformanceTestRun;
  endpoints: EndpointMetric[];
  totalEndpointsCount: number;
  baseLookups: ExcelBaselineLookup[];
  rtEnabled: boolean;
  errEnabled: boolean;
  errorRateSlaPct: number;
}

// ============================================================
// Minimal Standards-Compliant ZIP Packager (STORE + CRC32)
// ============================================================

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
  name: string;
  data: Uint8Array;
}

function createZipBytes(entries: ZipEntry[]): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  // DOS timestamp (fixed valid date: 2026-01-01 00:00:00)
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const data = entry.data;
    const crc = crc32(data);
    const size = data.length;

    // Local file header (30 bytes + name)
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true); // signature
    lv.setUint16(4, 20, true);         // version needed (2.0)
    lv.setUint16(6, 0x0800, true);     // UTF-8 flag
    lv.setUint16(8, 0, true);          // method 0 = STORE
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);         // extra len
    lh.set(nameBytes, 30);

    localParts.push(lh, data);

    // Central directory header (46 bytes + name)
    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true); // signature
    cv.setUint16(4, 20, true);         // version made by
    cv.setUint16(6, 20, true);         // version needed
    cv.setUint16(8, 0x0800, true);     // UTF-8 flag
    cv.setUint16(10, 0, true);         // method 0 = STORE
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);         // extra len
    cv.setUint16(32, 0, true);         // comment len
    cv.setUint16(34, 0, true);         // disk number
    cv.setUint16(36, 0, true);         // internal attrs
    cv.setUint32(38, 0, true);         // external attrs
    cv.setUint32(42, offset, true);    // local header offset
    ch.set(nameBytes, 46);

    centralParts.push(ch);
    offset += lh.length + data.length;
  }

  const centralSize = centralParts.reduce((acc, p) => acc + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);        // EOCD signature
  ev.setUint16(4, 0, true);                 // disk number
  ev.setUint16(6, 0, true);                 // central dir start disk
  ev.setUint16(8, entries.length, true);    // entries on this disk
  ev.setUint16(10, entries.length, true);   // total entries
  ev.setUint32(12, centralSize, true);      // central dir size
  ev.setUint32(16, offset, true);           // central dir offset
  ev.setUint16(20, 0, true);                // comment len

  const totalLen = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of centralParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(eocd, pos);
  return out;
}

// ============================================================
// XML Helpers & Style Palette
// ============================================================

function escXml(val: unknown): string {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colLetter(colIdx1Based: number): string {
  let n = colIdx1Based;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/**
 * Style indices (cellXfs) defined in buildStylesXml():
 *  0: Default
 *  1: Title Banner (Dark Slate #0F172A, Bold White 13pt)
 *  2: Subtitle Banner (Slate #1E293B, Light Slate #CBD5E1 9.5pt)
 *  3: Table Header Left (Dark Slate #0F172A, Bold White 10pt, Cyan bottom border)
 *  4: Table Header Right (Dark Slate #0F172A, Bold White 10pt, Cyan bottom border, right)
 *  5: Endpoint Normal Even (#FFFFFF, Bold #0F172A, left)
 *  6: Endpoint Normal Odd (#F8FAFC, Bold #0F172A, left)
 *  7: Endpoint Breach (#FEF2F2, Bold #991B1B, Red left accent border)
 *  8: Text Muted Even (#FFFFFF, #475569, left)
 *  9: Text Muted Odd (#F8FAFC, #475569, left)
 * 10: Text Muted Breach (#FEF2F2, #7F1D1D, left)
 * 11: Int Even (#FFFFFF, #334155, #,##0)
 * 12: Int Odd (#F8FAFC, #334155, #,##0)
 * 13: Int Breach (#FEF2F2, #7F1D1D, #,##0)
 * 14: P95 Amber Even (#FFFFFF, Bold #B45309, #,##0)
 * 15: P95 Amber Odd (#F8FAFC, Bold #B45309, #,##0)
 * 16: P95 Breach (#FEF2F2, Bold #DC2626, #,##0)
 * 17: RPS Cyan Even (#FFFFFF, SemiBold #0E7490, 0.0)
 * 18: RPS Cyan Odd (#F8FAFC, SemiBold #0E7490, 0.0)
 * 19: RPS Breach (#FEF2F2, SemiBold #0E7490, 0.0)
 * 20: Err Green Even (#FFFFFF, Bold #059669, 0.00%)
 * 21: Err Green Odd (#F8FAFC, Bold #059669, 0.00%)
 * 22: Err Amber Even (#FFFFFF, Bold #D97706, 0.00%)
 * 23: Err Amber Odd (#F8FAFC, Bold #D97706, 0.00%)
 * 24: Err Breach (#FEF2F2, Bold #DC2626, 0.00%)
 * 25: Delta Faster (#ECFDF5, Bold #059669, right)
 * 26: Delta Slower (#FEF2F2, Bold #DC2626, right)
 * 27: Delta Neutral Even (#FFFFFF, #64748B, right)
 * 28: Delta Neutral Odd (#F8FAFC, #64748B, right)
 * 29: Delta Neutral Breach (#FEF2F2, #64748B, right)
 */
const S = {
  TITLE: 1,
  SUBTITLE: 2,
  HDR_L: 3,
  HDR_R: 4,
  EP_EVEN: 5,
  EP_ODD: 6,
  EP_BREACH: 7,
  TXT_EVEN: 8,
  TXT_ODD: 9,
  TXT_BREACH: 10,
  INT_EVEN: 11,
  INT_ODD: 12,
  INT_BREACH: 13,
  P95_EVEN: 14,
  P95_ODD: 15,
  P95_BREACH: 16,
  RPS_EVEN: 17,
  RPS_ODD: 18,
  RPS_BREACH: 19,
  ERR_OK_EVEN: 20,
  ERR_OK_ODD: 21,
  ERR_WARN_EVEN: 22,
  ERR_WARN_ODD: 23,
  ERR_BREACH: 24,
  DELTA_GOOD: 25,
  DELTA_BAD: 26,
  DELTA_NEU_EVEN: 27,
  DELTA_NEU_ODD: 28,
  DELTA_NEU_BREACH: 29,
} as const;

function buildStylesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="3">
    <numFmt numFmtId="164" formatCode="#,##0"/>
    <numFmt numFmtId="165" formatCode="0.0"/>
    <numFmt numFmtId="166" formatCode="0.00%"/>
  </numFmts>
  <fonts count="11">
    <font><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>
    <font><b/><sz val="13"/><color rgb="FFF8FAFC"/><name val="Calibri"/></font>
    <font><sz val="9.5"/><color rgb="FFCBD5E1"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FFF8FAFC"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF991B1B"/><name val="Calibri"/></font>
    <font><sz val="10"/><color rgb="FF475569"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FFB45309"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FFDC2626"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF0E7490"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF059669"/><name val="Calibri"/></font>
  </fonts>
  <fills count="7">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF0F172A"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1E293B"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEF2F2"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFECFDF5"/></patternFill></fill>
  </fills>
  <borders count="4">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left/><right/><top/>
      <bottom style="medium"><color rgb="FF06B6D4"/></bottom>
      <diagonal/>
    </border>
    <border>
      <left style="thin"><color rgb="FFE2E8F0"/></left>
      <right style="thin"><color rgb="FFE2E8F0"/></right>
      <top style="thin"><color rgb="FFE2E8F0"/></top>
      <bottom style="thin"><color rgb="FFE2E8F0"/></bottom>
      <diagonal/>
    </border>
    <border>
      <left style="medium"><color rgb="FFEF4444"/></left>
      <right style="thin"><color rgb="FFFECACA"/></right>
      <top style="thin"><color rgb="FFFECACA"/></top>
      <bottom style="thin"><color rgb="FFFECACA"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="30">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="3" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="3" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="0" fontId="4" fillId="0" borderId="2" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="4" fillId="4" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="5" fillId="5" borderId="3" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="6" fillId="0" borderId="2" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="6" fillId="4" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="5" fillId="5" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="164" fontId="0" fillId="4" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="164" fontId="5" fillId="5" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="164" fontId="7" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="164" fontId="7" fillId="4" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="164" fontId="8" fillId="5" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="165" fontId="9" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="165" fontId="9" fillId="4" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="165" fontId="9" fillId="5" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="166" fontId="10" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="166" fontId="10" fillId="4" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="166" fontId="7" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="166" fontId="7" fillId="4" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="166" fontId="8" fillId="5" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="0" fontId="10" fillId="6" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="0" fontId="8" fillId="5" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="0" fontId="6" fillId="0" borderId="2" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="0" fontId="6" fillId="4" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="0" fontId="6" fillId="5" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
  </cellXfs>
</styleSheet>`;
}

function strCell(ref: string, text: string, styleIdx: number): string {
  return `<c r="${ref}" t="inlineStr" s="${styleIdx}"><is><t xml:space="preserve">${escXml(text)}</t></is></c>`;
}

function numCell(ref: string, val: number, styleIdx: number): string {
  const safe = Number.isFinite(val) ? val : 0;
  return `<c r="${ref}" t="n" s="${styleIdx}"><v>${safe}</v></c>`;
}

export function buildTransactionBreakdownXlsxBytes(opts: TransactionExcelExportOptions): Uint8Array {
  const { run, endpoints, totalEndpointsCount, baseLookups, rtEnabled, errEnabled, errorRateSlaPct } = opts;

  const hasScenario = endpoints.some((ep) => Boolean(ep.scenario && ep.scenario.trim()));
  const headers: { label: string; align: 'left' | 'right'; minWidth: number }[] = [
    { label: 'Endpoint / Transaction', align: 'left', minWidth: 34 },
    ...(hasScenario ? [{ label: 'Scenario', align: 'left' as const, minWidth: 22 }] : []),
    { label: 'Samples', align: 'right', minWidth: 11 },
    { label: 'Avg (ms)', align: 'right', minWidth: 11 },
    { label: 'P90 (ms)', align: 'right', minWidth: 11 },
    { label: 'P95 (ms)', align: 'right', minWidth: 12 },
    { label: 'P99 (ms)', align: 'right', minWidth: 11 },
    { label: 'Max (ms)', align: 'right', minWidth: 11 },
    { label: 'RPS', align: 'right', minWidth: 9 },
    { label: 'Error %', align: 'right', minWidth: 11 },
    ...baseLookups.map((bl) => ({
      label: baseLookups.length === 1 ? 'P95 Δ' : `vs ${bl.tag}`,
      align: 'right' as const,
      minWidth: 14,
    })),
  ];

  const colCount = headers.length;
  const lastCol = colLetter(colCount);
  const colWidths = headers.map((h) => Math.max(h.minWidth, h.label.length + 3));
  const bumpWidth = (colIdx0: number, text: string) => {
    const len = Math.min(58, String(text || '').length + 3);
    if (len > colWidths[colIdx0]) colWidths[colIdx0] = len;
  };

  const baselineDesc =
    baseLookups.length > 0 ? `Baselines: ${baseLookups.map((b) => b.tag).join(', ')}` : 'Baseline: None';
  const slaDesc = `SLA: P95 ≤ ${run.sla.p95Ms.toLocaleString()} ms${rtEnabled ? '' : ' (Info)'} · Error ≤ ${errorRateSlaPct.toFixed(2)}%${errEnabled ? '' : ' (Info)'}`;
  const subtitle = `${run.environment || 'Perf-Delta'} · ${run.startedAt || ''} · ${baselineDesc} · ${slaDesc} · Showing ${endpoints.length} of ${totalEndpointsCount} endpoints`;

  const rowXmls: string[] = [];

  // Row 1: Title Banner
  {
    const cells: string[] = [strCell('A1', `Perf-Delta — Transaction Breakdown · ${run.name}`, S.TITLE)];
    for (let c = 2; c <= colCount; c++) {
      cells.push(`<c r="${colLetter(c)}1" s="${S.TITLE}"/>`);
    }
    rowXmls.push(`<row r="1" ht="28" customHeight="1">${cells.join('')}</row>`);
  }

  // Row 2: Metadata Subtitle Banner
  {
    const cells: string[] = [strCell('A2', subtitle, S.SUBTITLE)];
    for (let c = 2; c <= colCount; c++) {
      cells.push(`<c r="${colLetter(c)}2" s="${S.SUBTITLE}"/>`);
    }
    rowXmls.push(`<row r="2" ht="20" customHeight="1">${cells.join('')}</row>`);
  }

  // Row 3: Compact spacer row
  rowXmls.push(`<row r="3" ht="8" customHeight="1"/>`);

  // Row 4: Styled Header Row
  {
    const cells = headers.map((h, i) =>
      strCell(`${colLetter(i + 1)}4`, h.label, h.align === 'left' ? S.HDR_L : S.HDR_R)
    );
    rowXmls.push(`<row r="4" ht="24" customHeight="1">${cells.join('')}</row>`);
  }

  // Data Rows (starting at Row 5)
  endpoints.forEach((ep, idx) => {
    const r = 5 + idx;
    const isOdd = idx % 2 === 1;
    const p95Breach =
      ep.rtBreached !== undefined ? ep.rtBreached : rtEnabled && ep.p95 > ep.slaP95Ms;
    const errBreach =
      ep.errorBreached !== undefined ? ep.errorBreached : errEnabled && ep.errorPct > errorRateSlaPct;
    const rowBreach = p95Breach || errBreach;

    const intStyle = rowBreach ? S.INT_BREACH : isOdd ? S.INT_ODD : S.INT_EVEN;
    const p95Style = p95Breach ? S.P95_BREACH : isOdd ? S.P95_ODD : S.P95_EVEN;
    const rpsStyle = rowBreach ? S.RPS_BREACH : isOdd ? S.RPS_ODD : S.RPS_EVEN;
    const errStyle = errBreach
      ? S.ERR_BREACH
      : ep.errorPct > 0
      ? isOdd
        ? S.ERR_WARN_ODD
        : S.ERR_WARN_EVEN
      : isOdd
      ? S.ERR_OK_ODD
      : S.ERR_OK_EVEN;
    const epStyle = rowBreach ? S.EP_BREACH : isOdd ? S.EP_ODD : S.EP_EVEN;
    const txtStyle = rowBreach ? S.TXT_BREACH : isOdd ? S.TXT_ODD : S.TXT_EVEN;

    const cells: string[] = [];
    let c = 1;

    bumpWidth(c - 1, ep.endpoint);
    cells.push(strCell(`${colLetter(c++)}${r}`, ep.endpoint, epStyle));

    if (hasScenario) {
      const scen = ep.scenario || '';
      bumpWidth(c - 1, scen);
      cells.push(strCell(`${colLetter(c++)}${r}`, scen, txtStyle));
    }

    cells.push(numCell(`${colLetter(c++)}${r}`, Math.round(ep.samples), intStyle));
    cells.push(numCell(`${colLetter(c++)}${r}`, Math.round(ep.avg), intStyle));
    cells.push(numCell(`${colLetter(c++)}${r}`, Math.round(ep.p90), intStyle));
    cells.push(numCell(`${colLetter(c++)}${r}`, Math.round(ep.p95), p95Style));
    cells.push(numCell(`${colLetter(c++)}${r}`, Math.round(ep.p99), intStyle));
    cells.push(numCell(`${colLetter(c++)}${r}`, Math.round(ep.max), intStyle));
    cells.push(numCell(`${colLetter(c++)}${r}`, Number(ep.throughput.toFixed(1)), rpsStyle));
    cells.push(numCell(`${colLetter(c++)}${r}`, Number((ep.errorPct / 100).toFixed(6)), errStyle));

    for (const bl of baseLookups) {
      const bEp = bl.epMap.get(ep.endpoint);
      let deltaText = '—';
      let deltaStyle: number = rowBreach
        ? S.DELTA_NEU_BREACH
        : isOdd
        ? S.DELTA_NEU_ODD
        : S.DELTA_NEU_EVEN;

      if (bEp && Number.isFinite(bEp.p95) && bEp.p95 > 0) {
        const pct = ((ep.p95 - bEp.p95) / Math.abs(bEp.p95)) * 100;
        if (Math.abs(pct) < 0.05) {
          deltaText = '0.0%';
        } else if (pct < 0) {
          deltaText = `▼ ${pct.toFixed(1)}%`;
          if (pct <= -1) deltaStyle = S.DELTA_GOOD;
        } else {
          deltaText = `▲ +${pct.toFixed(1)}%`;
          if (pct >= 1) deltaStyle = S.DELTA_BAD;
        }
      }
      bumpWidth(c - 1, deltaText);
      cells.push(strCell(`${colLetter(c++)}${r}`, deltaText, deltaStyle));
    }

    rowXmls.push(`<row r="${r}" ht="20" customHeight="1">${cells.join('')}</row>`);
  });

  const lastRow = Math.max(4, 4 + endpoints.length);
  const colsXml = colWidths
    .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
    .join('');

  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews>
    <sheetView workbookViewId="0">
      <pane ySplit="4" topLeftCell="A5" activePane="bottomLeft" state="frozen"/>
    </sheetView>
  </sheetViews>
  <sheetFormatPr defaultRowHeight="20"/>
  <cols>${colsXml}</cols>
  <sheetData>${rowXmls.join('')}</sheetData>
  <autoFilter ref="A4:${lastCol}${lastRow}"/>
  <mergeCells count="2">
    <mergeCell ref="A1:${lastCol}1"/>
    <mergeCell ref="A2:${lastCol}2"/>
  </mergeCells>
</worksheet>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Transaction Breakdown" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;

  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const enc = new TextEncoder();
  return createZipBytes([
    { name: '[Content_Types].xml', data: enc.encode(contentTypesXml) },
    { name: '_rels/.rels', data: enc.encode(relsXml) },
    { name: 'xl/workbook.xml', data: enc.encode(workbookXml) },
    { name: 'xl/_rels/workbook.xml.rels', data: enc.encode(workbookRelsXml) },
    { name: 'xl/styles.xml', data: enc.encode(buildStylesXml()) },
    { name: 'xl/worksheets/sheet1.xml', data: enc.encode(sheetXml) },
  ]);
}

export function exportTransactionBreakdownToExcel(opts: TransactionExcelExportOptions): string {
  const bytes = buildTransactionBreakdownXlsxBytes(opts);
  const ts = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const cleanId = opts.run.id.replace(/^vault-[a-z0-9_]+-/i, '').replace(/[^a-z0-9_-]+/gi, '_');
  const filename = `Perf-Delta_Transactions_${cleanId}_${ts}.xlsx`;

  const blob = new Blob([bytes.buffer as ArrayBuffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
  return filename;
}
