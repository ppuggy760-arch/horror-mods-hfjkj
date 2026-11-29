// Renders the PNG icon set from assets/icon.svg with Playwright (Chromium's SVG rasteriser).
// usage: node tools/dev/make-icons.cjs        (no server needed)
//   assets/icon-32.png            favicon (simplified: no stars or tiny orbs)
//   assets/icon-192.png, icon-512.png   web app icons (rounded square, transparent corners)
//   assets/icon-maskable-512.png  full-bleed background, mark inside the 80% safe zone
//   assets/apple-touch-icon.png   180 px, full-bleed (iOS rounds the corners itself)
// Also writes test-output/icons-preview.png (every icon on dark + light, plus a circle-mask check).
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const src = fs.readFileSync(path.join(root, 'assets', 'icon.svg'), 'utf8');

const fullBleed = (s) => s.replace('rx="112"', 'rx="0"');
const scaleMark = (s, k) => s
  .replace('<g class="stars"', `<g transform="translate(256 256) scale(${k}) translate(-256 -256)"><g class="stars"`)
  .replace(/(<\/g>\s*<\/g>\s*<\/svg>)/, '</g></g></g>\n</svg>');
const small = (s) => s
  .replace(/<g class="stars"[\s\S]*?<\/g>/, '')
  .replace(/<circle cx="(176|446|330)"[^>]*\/>/g, '');

const VARIANTS = [
  { file: 'icon-32.png', size: 32, svg: small(src) },
  { file: 'icon-192.png', size: 192, svg: src },
  { file: 'icon-512.png', size: 512, svg: src },
  { file: 'icon-maskable-512.png', size: 512, svg: scaleMark(fullBleed(src), 0.8) },
  { file: 'apple-touch-icon.png', size: 180, svg: fullBleed(src) },
];

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const shots = [];
  for (const v of VARIANTS) {
    await page.setViewportSize({ width: v.size, height: v.size });
    const svg = v.svg.replace('width="512" height="512"', `width="${v.size}" height="${v.size}"`);
    await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">${svg}</body></html>`);
    const buf = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: v.size, height: v.size } });
    fs.writeFileSync(path.join(root, 'assets', v.file), buf);
    shots.push({ file: v.file, size: v.size, b64: buf.toString('base64') });
    console.log('wrote assets/' + v.file, buf.length, 'bytes');
  }
  // preview sheet
  const cells = shots.map((s) => `<figure><img src="data:image/png;base64,${s.b64}" width="${Math.max(s.size, 64)}" style="image-rendering:${s.size < 64 ? 'pixelated' : 'auto'}"><figcaption>${s.file}</figcaption></figure>`).join('');
  const real = shots.map((s) => `<img src="data:image/png;base64,${s.b64}" width="${s.size}">`).join('');
  const mask = shots.find((s) => s.file.includes('maskable'));
  await page.setViewportSize({ width: 1500, height: 900 });
  await page.setContent(`<!doctype html><html><body style="margin:0;font:12px monospace;color:#9ab">
    <div style="display:flex;gap:16px;align-items:end;padding:16px;background:#05060f">${cells}</div>
    <div style="display:flex;gap:16px;align-items:end;padding:16px;background:#f2f4f8">${real}
      <img src="data:image/png;base64,${mask.b64}" width="180" style="border-radius:50%">
      <img src="data:image/png;base64,${mask.b64}" width="180" style="border-radius:36px"></div>
    <div style="display:flex;gap:10px;padding:16px;background:#202124;align-items:center">
      <img src="data:image/png;base64,${shots[0].b64}" width="16"><span style="color:#ddd">ORBHOLE — tab at 16 px</span>
      <img src="data:image/png;base64,${shots[0].b64}" width="32"><span style="color:#ddd">32 px</span></div>
    </body></html>`);
  fs.mkdirSync(path.join(root, 'test-output'), { recursive: true });
  await page.screenshot({ path: path.join(root, 'test-output', 'icons-preview.png'), fullPage: true });
  console.log('wrote test-output/icons-preview.png');
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
