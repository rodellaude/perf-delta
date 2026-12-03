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

export async function copyChartContainerAsPng(
  container: HTMLElement | null,
  title: string,
  theme: 'dark' | 'light' = 'dark'
): Promise<'copied' | 'downloaded' | 'failed'> {
  if (!container) return 'failed';
  const surfaces = Array.from(container.querySelectorAll('svg.recharts-surface')) as SVGSVGElement[];
  const svgs =
    surfaces.length > 0
      ? surfaces
      : ([container.querySelector('svg')].filter(Boolean) as SVGSVGElement[]);
  if (svgs.length === 0) return 'failed';

  const padTop = 36;
  const padX = 14;
  const padBottom = 14;
  const scale = 2;
  const isMulti = svgs.length > 1;
  const panelHeaderH = isMulti ? 20 : 0;

  // Measure each SVG; for multi-panel horizontal rows lay them out side by side cleanly
  const items = svgs.map((svg) => {
    const rect = svg.getBoundingClientRect();
    const w = Math.max(Math.round(rect.width), isMulti ? 240 : 520);
    const h = Math.max(Math.round(rect.height), 240);
    const panelEl = svg.closest('[data-panel-title]') as HTMLElement | null;
    const panelTitle = panelEl?.getAttribute('data-panel-title') || '';
    return { svg, w, h, panelTitle };
  });

  const images = await Promise.all(items.map((it) => loadSvgImage(it.svg, it.w, it.h)));
  if (images.every((im) => !im)) return 'failed';

  const gap = isMulti ? 4 : 0;
  const totalW = items.reduce((acc, it) => acc + it.w, 0) + gap * Math.max(items.length - 1, 0);
  const maxH = Math.max(...items.map((it) => it.h), 240);
  const canvasW = totalW + padX * 2;
  const canvasH = padTop + panelHeaderH + maxH + padBottom;

  const canvas = document.createElement('canvas');
  canvas.width = canvasW * scale;
  canvas.height = canvasH * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) return 'failed';

  ctx.scale(scale, scale);
  ctx.fillStyle = theme === 'light' ? '#FFFFFF' : '#0B0F19';
  ctx.fillRect(0, 0, canvasW, canvasH);

  ctx.fillStyle = theme === 'light' ? '#0F172A' : '#F9FAFB';
  ctx.font = 'bold 12px Inter, system-ui, sans-serif';
  ctx.fillText(title, padX, 22);

  let cursorX = padX;
  items.forEach((it, idx) => {
    if (isMulti && it.panelTitle) {
      ctx.fillStyle = theme === 'light' ? '#334155' : '#D1D5DB';
      ctx.font = 'bold 11px Inter, system-ui, sans-serif';
      ctx.fillText(it.panelTitle, cursorX + (idx === 0 ? 52 : 6), padTop + 12);
    }
    const img = images[idx];
    if (img) {
      ctx.drawImage(img, cursorX, padTop + panelHeaderH, it.w, it.h);
    }
    if (isMulti && idx < items.length - 1) {
      ctx.strokeStyle = theme === 'light' ? '#E2E8F0' : '#1F2937';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cursorX + it.w + gap / 2, padTop);
      ctx.lineTo(cursorX + it.w + gap / 2, padTop + panelHeaderH + maxH);
      ctx.stroke();
    }
    cursorX += it.w + gap;
  });

  return new Promise((resolve) => {
    canvas.toBlob(async (pngBlob) => {
      if (!pngBlob) {
        resolve('failed');
        return;
      }
      if (navigator.clipboard && 'ClipboardItem' in window) {
        try {
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
          resolve('copied');
          return;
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
      resolve('downloaded');
    }, 'image/png');
  });
}
