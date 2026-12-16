/**
 * Chart PNG Export Utility (`dashboard-ui/src/utils/chartExport.ts`)
 *
 * Clones one or multiple Recharts `<svg.recharts-surface>` elements inside the given container,
 * composites them onto a 2× Retina `<canvas>` with a theme-aware background and title header
 * (plus per-panel subtitles when `data-panel-title` is set on multi-chart rows), copies the PNG
 * to the system clipboard, and falls back to downloading a `.png` file if unavailable.
 */

function loadSvgImage(svg: SVGSVGElement, w: number, h: number): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const cloned = svg.cloneNode(true) as SVGSVGElement;
    cloned.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    cloned.setAttribute('width', String(w));
    cloned.setAttribute('height', String(h));

    const svgData = new XMLSerializer().serializeToString(cloned);
    const svgBlob = new Blob([svgData], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);

    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

export async function renderChartContainerToPngBlob(
  container: HTMLElement | null,
  title: string,
  theme: 'dark' | 'light' = 'dark'
): Promise<Blob | null> {
  if (!container) return null;
  const surfaces = Array.from(container.querySelectorAll('svg.recharts-surface')) as SVGSVGElement[];
  const svgs =
    surfaces.length > 0
      ? surfaces
      : ([container.querySelector('svg')].filter(Boolean) as SVGSVGElement[]);
  if (svgs.length === 0) return null;

  interface ChartLegendItem {
    label: string;
    color: string;
    dashed?: boolean;
  }
  let legendItems: ChartLegendItem[] = [];
  const rawLegend = container.getAttribute('data-chart-legend');
  if (rawLegend) {
    try {
      const parsed = JSON.parse(rawLegend);
      if (Array.isArray(parsed)) legendItems = parsed.filter((x) => x && x.label && x.color);
    } catch {
      legendItems = [];
    }
  }

  const legendH = legendItems.length > 0 ? 20 : 0;
  const padTop = 36 + legendH;
  const padX = 14;
  const padBottom = 14;
  const scale = 2;
  const colGap = 6;
  const rowGap = 14;

  // Measure each SVG's actual on-screen 2D position so the PNG mirrors the exact layout
  const measured = svgs.map((svg) => {
    const rect = svg.getBoundingClientRect();
    const w = Math.max(Math.round(rect.width), 240);
    const h = Math.max(Math.round(rect.height), 180);
    const panelEl = svg.closest('[data-panel-title]') as HTMLElement | null;
    const bandEl = svg.closest('[data-band-title]') as HTMLElement | null;
    const panelTitle = panelEl?.getAttribute('data-panel-title') || '';
    const bandTitle = bandEl?.getAttribute('data-band-title') || '';
    return { svg, w, h, top: rect.top, left: rect.left, panelTitle, bandTitle };
  });

  // Sort top-to-bottom, then left-to-right, and cluster into visual rows (within 40px vertically)
  measured.sort((a, b) => (Math.abs(a.top - b.top) <= 40 ? a.left - b.left : a.top - b.top));

  interface VisualRow {
    anchorTop: number;
    bandTitle: string;
    items: (typeof measured)[number][];
  }
  const visualRows: VisualRow[] = [];
  for (const item of measured) {
    const last = visualRows[visualRows.length - 1];
    if (last && Math.abs(item.top - last.anchorTop) <= 40) {
      last.items.push(item);
      if (!last.bandTitle && item.bandTitle) last.bandTitle = item.bandTitle;
    } else {
      visualRows.push({ anchorTop: item.top, bandTitle: item.bandTitle, items: [item] });
    }
  }
  for (const r of visualRows) {
    r.items.sort((a, b) => a.left - b.left);
  }

  // Load all SVG bitmaps in parallel
  const allFlat = visualRows.flatMap((r) => r.items);
  const loadedImages = await Promise.all(allFlat.map((it) => loadSvgImage(it.svg, it.w, it.h)));
  if (loadedImages.every((im) => !im)) return null;
  const imgMap = new Map<SVGSVGElement, HTMLImageElement | null>();
  allFlat.forEach((it, i) => imgMap.set(it.svg, loadedImages[i]));

  // Compute exact 2D canvas dimensions
  const rowMetrics = visualRows.map((r) => {
    const isMultiCol = r.items.length > 1;
    const hasBandHeader = Boolean(r.bandTitle && (visualRows.length > 1 || r.bandTitle));
    const hasPanelHeader = isMultiCol && r.items.some((it) => Boolean(it.panelTitle));
    const bandHeaderH = hasBandHeader ? 20 : 0;
    const panelHeaderH = hasPanelHeader ? 18 : 0;
    const rowW =
      r.items.reduce((acc, it) => acc + it.w, 0) + colGap * Math.max(r.items.length - 1, 0);
    const maxH = Math.max(...r.items.map((it) => it.h), 180);
    return { r, isMultiCol, bandHeaderH, panelHeaderH, rowW, maxH, totalH: bandHeaderH + panelHeaderH + maxH };
  });

  const maxRowW = Math.max(...rowMetrics.map((m) => m.rowW), 520);
  const totalBodyH =
    rowMetrics.reduce((acc, m) => acc + m.totalH, 0) +
    rowGap * Math.max(rowMetrics.length - 1, 0);
  const canvasW = maxRowW + padX * 2;
  const canvasH = padTop + totalBodyH + padBottom;

  const canvas = document.createElement('canvas');
  canvas.width = canvasW * scale;
  canvas.height = canvasH * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.scale(scale, scale);
  ctx.fillStyle = theme === 'light' ? '#FFFFFF' : '#0B0F19';
  ctx.fillRect(0, 0, canvasW, canvasH);

  ctx.fillStyle = theme === 'light' ? '#0F172A' : '#F9FAFB';
  ctx.font = 'bold 12px Inter, system-ui, sans-serif';
  ctx.fillText(title, padX, 22);

  if (legendItems.length > 0) {
    let lx = padX;
    const ly = 37;
    ctx.font = '10.5px Inter, system-ui, sans-serif';
    for (const item of legendItems) {
      ctx.save();
      ctx.strokeStyle = item.color;
      ctx.fillStyle = item.color;
      if (item.dashed) {
        ctx.setLineDash([4, 3]);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(lx, ly - 3);
        ctx.lineTo(lx + 14, ly - 3);
        ctx.stroke();
        lx += 18;
      } else {
        ctx.beginPath();
        ctx.arc(lx + 4, ly - 3, 3.5, 0, Math.PI * 2);
        ctx.fill();
        lx += 12;
      }
      ctx.restore();
      ctx.fillStyle = theme === 'light' ? '#334155' : '#D1D5DB';
      ctx.fillText(item.label, lx, ly);
      lx += ctx.measureText(item.label).width + 14;
    }
  }

  let cursorY = padTop;
  rowMetrics.forEach((rm, rowIdx) => {
    if (rowIdx > 0) {
      ctx.strokeStyle = theme === 'light' ? '#E2E8F0' : '#1F2937';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padX, cursorY - rowGap / 2);
      ctx.lineTo(canvasW - padX, cursorY - rowGap / 2);
      ctx.stroke();
    }

    if (rm.bandHeaderH > 0) {
      ctx.fillStyle = theme === 'light' ? '#0284C7' : '#22D3EE';
      ctx.font = 'bold 11px Inter, system-ui, sans-serif';
      ctx.fillText(rm.r.bandTitle, padX, cursorY + 13);
    }

    const panelTopY = cursorY + rm.bandHeaderH;
    const svgTopY = panelTopY + rm.panelHeaderH;
    let cursorX = padX;

    rm.r.items.forEach((it, colIdx) => {
      if (rm.panelHeaderH > 0 && it.panelTitle) {
        ctx.fillStyle = theme === 'light' ? '#334155' : '#D1D5DB';
        ctx.font = 'bold 11px Inter, system-ui, sans-serif';
        ctx.fillText(it.panelTitle, cursorX + (colIdx === 0 ? 52 : 6), panelTopY + 12);
      }
      const img = imgMap.get(it.svg);
      if (img) {
        ctx.drawImage(img, cursorX, svgTopY, it.w, it.h);
      }
      if (rm.isMultiCol && colIdx < rm.r.items.length - 1) {
        ctx.strokeStyle = theme === 'light' ? '#E2E8F0' : '#1F2937';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(cursorX + it.w + colGap / 2, panelTopY);
        ctx.lineTo(cursorX + it.w + colGap / 2, svgTopY + rm.maxH);
        ctx.stroke();
      }
      cursorX += it.w + colGap;
    });

    cursorY += rm.totalH + rowGap;
  });

  return new Promise((resolve) => {
    canvas.toBlob((pngBlob) => {
      resolve(pngBlob || null);
    }, 'image/png');
  });
}

export async function copyChartContainerAsPng(
  container: HTMLElement | null,
  title: string,
  theme: 'dark' | 'light' = 'dark'
): Promise<'copied' | 'downloaded' | 'failed'> {
  const pngBlob = await renderChartContainerToPngBlob(container, title, theme);
  if (!pngBlob) return 'failed';

  if (navigator.clipboard && 'ClipboardItem' in window) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      return 'copied';
    } catch {
      // Fall back to download
    }
  }

  const dlUrl = URL.createObjectURL(pngBlob);
  const a = document.createElement('a');
  a.href = dlUrl;
  a.download = `${title.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '').toLowerCase()}.png`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(dlUrl), 1000);
  return 'downloaded';
}
