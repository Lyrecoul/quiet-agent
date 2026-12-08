import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(__dirname, '..');
const buildDir = resolve(desktopRoot, 'build');
const iconsDir = resolve(buildDir, 'icons');
const svgPath = resolve(buildDir, 'icon.svg');

if (!existsSync(svgPath)) {
  console.error(`[icons] Missing source SVG: ${svgPath}`);
  process.exit(1);
}

mkdirSync(iconsDir, { recursive: true });

function renderPng(size, outputPath) {
  execFileSync('rsvg-convert', ['-w', String(size), '-h', String(size), svgPath, '-o', outputPath], {
    stdio: 'inherit',
  });
}

// 1. Render standard Linux freedesktop icon sizes + base icon.png (512x512)
const pngSizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
const pngBySize = new Map();

for (const size of pngSizes) {
  const out = resolve(iconsDir, `${size}x${size}.png`);
  renderPng(size, out);
  pngBySize.set(size, out);
}

// electron-builder default PNG icon
writeFileSync(resolve(buildDir, 'icon.png'), readFileSync(pngBySize.get(512)));

// 2. Generate Windows multi-resolution .ico via ImageMagick
const icoSizes = [16, 24, 32, 48, 64, 128, 256];
const icoInputs = icoSizes.map((s) => pngBySize.get(s));
const icoPath = resolve(buildDir, 'icon.ico');
execFileSync('magick', [...icoInputs, icoPath], { stdio: 'inherit' });

// 3. Generate macOS modern PNG-backed .icns directly (no macOS iconutil required)
// Standard macOS ICNS PNG chunk types:
//   icp4 (16x16), icp5 (32x32), icp6 (64x64), ic07 (128x128),
//   ic08 (256x256), ic09 (512x512), ic10 (1024x1024 / 512x512@2x),
//   ic11 (16x16@2x = 32), ic12 (32x32@2x = 64), ic13 (128x128@2x = 256), ic14 (256x256@2x = 512)
const icnsEntries = [
  ['icp4', 16],
  ['icp5', 32],
  ['icp6', 64],
  ['ic07', 128],
  ['ic08', 256],
  ['ic09', 512],
  ['ic10', 1024],
  ['ic11', 32],
  ['ic12', 64],
  ['ic13', 256],
  ['ic14', 512],
];

const chunks = [];
let totalLength = 8; // 'icns' magic (4 bytes) + total file length (4 bytes)

for (const [type, size] of icnsEntries) {
  const pngData = readFileSync(pngBySize.get(size));
  const chunkLen = 8 + pngData.length;
  const header = Buffer.alloc(8);
  header.write(type, 0, 4, 'ascii');
  header.writeUInt32BE(chunkLen, 4);
  chunks.push(header, pngData);
  totalLength += chunkLen;
}

const fileHeader = Buffer.alloc(8);
fileHeader.write('icns', 0, 4, 'ascii');
fileHeader.writeUInt32BE(totalLength, 4);

const icnsPath = resolve(buildDir, 'icon.icns');
writeFileSync(icnsPath, Buffer.concat([fileHeader, ...chunks]));

console.log(`[icons] Generated icon.png, icon.ico, icon.icns, and ${pngSizes.length} PNG sizes in build/icons/`);
