import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { Resvg } from '@resvg/resvg-js';

const styleRoot = fileURLToPath(new URL('../', import.meta.url));
const layout = JSON.parse(await fs.readFile(path.join(styleRoot, 'templates/layout.json'), 'utf8'));
const { width, height } = layout.canvas;
const svgWrap = body => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`;
const xml = text => String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

function alphaBounds(data, w, h, channels) {
  let left = w, top = h, right = -1, bottom = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (data[(y * w + x) * channels + channels - 1] > 0) {
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
    }
  }
  if (right < 0) throw new Error('字体未能渲染出可见文字。');
  return { left, top, width: right - left + 1, height: bottom - top + 1 };
}

async function main() {
  if (!process.argv[2]) throw new Error('用法：node scripts/render.mjs /绝对路径/job.json');
  const jobPath = path.resolve(process.argv[2]);
  const jobDir = path.dirname(jobPath);
  const job = JSON.parse(await fs.readFile(jobPath, 'utf8'));
  const out = path.resolve(jobDir, job.outputDir || 'rendered');
  // A revision gets its own directory; older deliverables are never replaced.
  try { await fs.access(out); throw new Error(`输出目录已存在，请换一个 outputDir：${out}`); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!Array.isArray(job.pages)) throw new Error('pages 应为原始图片路径数组；只做封面时填写 []。');
  const report = { layoutVersion: layout.version, canvas: layout.canvas, mode: 'fixed-template', cover: [], pages: [] };
  const files = [];

  if (job.cover) {
    await fs.access(layout.cover.fontFile);
    const options = { font: { loadSystemFonts: false, fontFiles: [layout.cover.fontFile], defaultFontFamily: layout.cover.fontFamily } };
    const parts = ['<rect width="100%" height="100%" fill="white"/>'];
    for (const line of layout.cover.lines) {
      const value = job.cover[line.key] ?? '';
      if (!value) {
        if (['grade', 'title'].includes(line.key)) throw new Error(`封面必填字段缺失：${line.key}`);
        continue;
      }
      if (typeof value !== 'string' || /\{\{|[\r\n]/.test(value)) throw new Error(`请填写单行真实文案：${line.key}`);
      const text = `<text x="0" y="500" font-family="${xml(layout.cover.fontFamily)}" font-weight="${layout.cover.fontWeight}" font-size="${line.fontSize}" fill="${line.color}">${xml(value)}</text>`;
      const probe = await sharp(new Resvg(svgWrap(text), options).render().asPng()).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const box = alphaBounds(probe.data, probe.info.width, probe.info.height, probe.info.channels);
      if (box.width > line.maxWidth || box.width >= width - 1) throw new Error(`文案过长：${line.key} 实际宽${box.width}px，上限${line.maxWidth}px；请缩短文案或明确修改 layout.json，不自动放大缩小字号。`);
      const x = Math.round(line.centerX - box.left - box.width / 2);
      const y = Math.round(line.centerY - box.top - box.height / 2);
      parts.push(`<g transform="translate(${x} ${y})">${text}</g>`);
      report.cover.push({ key: line.key, text: value, fontSize: line.fontSize, centerX: line.centerX, centerY: line.centerY, actualWidth: box.width, actualHeight: box.height });
    }
    const u = layout.cover.underline;
    parts.push(`<path d="${u.path}" fill="none" stroke="${u.color}" stroke-width="${u.width}" stroke-linecap="round" stroke-linejoin="round"/>`);
    const svg = svgWrap(parts.join('\n'));
    files.push(['00-封面.svg', svg], ['00-封面.png', new Resvg(svg, options).render().asPng()]);
    report.font = { family: layout.cover.fontFamily, file: layout.cover.fontFile, weight: layout.cover.fontWeight };
  }

  const sourcePages = await Promise.all(job.pages.map(async p => {
    if (typeof p !== 'string' || /\{\{/.test(p)) throw new Error('请将 pages 中的占位符替换为实际原图路径。');
    const source = path.resolve(jobDir, p);
    const metadata = await sharp(source).metadata();
    if (!metadata.width || !metadata.height) throw new Error(`无法读取图片尺寸：${source}`);
    return { source, width: metadata.width, height: metadata.height };
  }));
  const box = layout.inner.contentBox;
  const scale = Math.min(1, ...sourcePages.map(p => Math.min(box.width / p.width, box.height / p.height)));
  const frameSvg = await fs.readFile(path.join(styleRoot, 'templates', layout.inner.frame), 'utf8');
  const framePng = new Resvg(frameSvg).render().asPng();
  files.push(['内页空白底框.svg', frameSvg], ['内页空白底框.png', framePng]);
  for (const [index, p] of sourcePages.entries()) {
    const pageWidth = Math.round(p.width * scale), pageHeight = Math.round(p.height * scale);
    const x = box.x + Math.floor((box.width - pageWidth) / 2), y = box.y;
    const pipeline = sharp(p.source).flatten({ background: '#FFFFFF' }).removeAlpha().toColourspace('srgb');
    if (scale !== 1) pipeline.resize(pageWidth, pageHeight, { fit: 'fill', kernel: 'lanczos3' });
    const content = await pipeline.png().toBuffer();
    const png = await sharp(framePng).composite([{ input: content, left: x, top: y }]).png().toBuffer();
    const originalPixels = await sharp(content).removeAlpha().raw().toBuffer();
    const outputPixels = await sharp(png).extract({ left: x, top: y, width: pageWidth, height: pageHeight }).removeAlpha().raw().toBuffer();
    if (!originalPixels.equals(outputPixels)) throw new Error(`正文像素验收失败：${p.source}`);
    const name = `${String(index + 1).padStart(2, '0')}-内页`;
    const svg = frameSvg.replace('</svg>', `<image x="${x}" y="${y}" width="${pageWidth}" height="${pageHeight}" href="data:image/png;base64,${content.toString('base64')}"/></svg>`);
    files.push([`${name}.png`, png], [`${name}.svg`, svg]);
    report.pages.push({ file: `${name}.png`, source: p.source, originalSize: [p.width, p.height], placedSize: [pageWidth, pageHeight], x, y, sharedScale: scale, pixelsMatchPlacedSource: true, sourceResampled: scale !== 1 });
  }
  // Validate all inputs and render in memory before creating the output directory.
  await fs.mkdir(out, { recursive: true });
  for (const [name, content] of files) await fs.writeFile(path.join(out, name), content);
  await fs.writeFile(path.join(out, '验收报告.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ outputDir: out, pages: report.pages.length, sharedScale: scale, bodyPixelsVerified: report.pages.every(p => p.pixelsMatchPlacedSource), cover: report.cover }, null, 2));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
