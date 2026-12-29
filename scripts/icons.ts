/**
 * Generates the app's icons from the Otti mark (assets/otti-mark.svg and assets/otti-mark-mono.svg):
 * - assets/icons/icon.png (512), icon-1024.png, icon.icns (macOS), icon.ico (Windows) and png/<size>x<size>.png (Linux);
 * - assets/tray/: the tray icon (a template image on macOS), with and without the badge dot, and the
 *   Windows taskbar's badge overlay.
 *
 * The generated files are committed, so building the app doesn't need this script. It needs
 * @napi-rs/canvas (`bun add -d @napi-rs/canvas` if it isn't installed).
 *
 * Usage: bun scripts/icons.ts
 */
import fs from "node:fs";
import path from "node:path";

type Canvas = { getContext(kind: "2d"): Context2D; toBuffer(type: "image/png"): Buffer };
type Context2D = {
  drawImage(image: unknown, x: number, y: number, width: number, height: number): void;
  getImageData(x: number, y: number, width: number, height: number): { data: Uint8ClampedArray };
  putImageData(data: { data: Uint8ClampedArray }, x: number, y: number): void;
  beginPath(): void;
  arc(x: number, y: number, radius: number, start: number, end: number): void;
  roundRect(x: number, y: number, width: number, height: number, radius: number): void;
  fill(): void;
  stroke(): void;
  fillStyle: unknown;
  strokeStyle: unknown;
  lineWidth: number;
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): { addColorStop(offset: number, color: string): void };
  shadowColor: string;
  shadowBlur: number;
  shadowOffsetY: number;
  globalCompositeOperation: string;
};

let canvasModule: { createCanvas(width: number, height: number): Canvas; loadImage(source: Buffer): Promise<{ width: number; height: number }> };
try {
  canvasModule = (await import("@napi-rs/canvas")) as unknown as typeof canvasModule;
} catch {
  console.error("This script needs @napi-rs/canvas: bun add -d @napi-rs/canvas");
  process.exit(1);
}
const { createCanvas, loadImage } = canvasModule;

const root = path.join(import.meta.dir, "..");
const assets = path.join(root, "assets");
const mark = await loadImage(fs.readFileSync(path.join(assets, "otti-mark.svg")));
const mono = await loadImage(fs.readFileSync(path.join(assets, "otti-mark-mono.svg")));

/** Draws `image` centered in a square of `size`, filling `fraction` of it. */
function drawCentered(context: Context2D, image: { width: number; height: number }, size: number, fraction: number, offsetY = 0) {
  const scale = (size * fraction) / Math.max(image.width, image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  context.drawImage(image, (size - width) / 2, (size - height) / 2 + offsetY * size, width, height);
}

/** The app icon: the mark on a light rounded square, with the margin macOS icons use. */
function appIcon(size: number): Buffer {
  const canvas = createCanvas(size, size);
  const context = canvas.getContext("2d");
  const inset = size * 0.1;
  const side = size - inset * 2;
  context.shadowColor = "rgba(15, 23, 42, 0.28)";
  context.shadowBlur = size * 0.03;
  context.shadowOffsetY = size * 0.012;
  const gradient = context.createLinearGradient(0, inset, 0, inset + side);
  gradient.addColorStop(0, "#ffffff");
  gradient.addColorStop(1, "#eef2ff");
  context.fillStyle = gradient;
  context.beginPath();
  context.roundRect(inset, inset, side, side, side * 0.225);
  context.fill();
  context.shadowColor = "transparent";
  context.shadowBlur = 0;
  context.shadowOffsetY = 0;
  drawCentered(context, mark, size, 0.62, 0.01);
  return canvas.toBuffer("image/png");
}

/** A small icon of the mark alone, for the tray: monochrome black (a macOS template) or in color. */
function trayIcon(size: number, template: boolean, badge: boolean): Buffer {
  const canvas = createCanvas(size, size);
  const context = canvas.getContext("2d");
  drawCentered(context, template ? mono : mark, size, 0.94);
  if (template) {
    const image = context.getImageData(0, 0, size, size);
    for (let index = 0; index < image.data.length; index += 4) {
      image.data[index] = 0;
      image.data[index + 1] = 0;
      image.data[index + 2] = 0;
    }
    context.putImageData(image, 0, 0);
  }
  if (badge) {
    const radius = size * 0.2;
    const x = size - radius - size * 0.02;
    const y = radius + size * 0.02;
    // Cut a ring around the dot so it reads on top of the mark.
    context.globalCompositeOperation = "destination-out";
    context.beginPath();
    context.arc(x, y, radius + size * 0.07, 0, Math.PI * 2);
    context.fill();
    context.globalCompositeOperation = "source-over";
    context.fillStyle = template ? "#000000" : "#ef4444";
    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.fill();
  }
  return canvas.toBuffer("image/png");
}

function badgeOverlay(size: number): Buffer {
  const canvas = createCanvas(size, size);
  const context = canvas.getContext("2d");
  context.fillStyle = "#ef4444";
  context.beginPath();
  context.arc(size / 2, size / 2, size / 2 - 0.5, 0, Math.PI * 2);
  context.fill();
  return canvas.toBuffer("image/png");
}

/** An .ico holding PNG images (Windows Vista and later read them). */
function ico(images: Array<{ size: number; png: Buffer }>): Buffer {
  const header = Buffer.alloc(6 + images.length * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, png }, index) => {
    const entry = 6 + index * 16;
    header.writeUInt8(size >= 256 ? 0 : size, entry);
    header.writeUInt8(size >= 256 ? 0 : size, entry + 1);
    header.writeUInt8(0, entry + 2);
    header.writeUInt8(0, entry + 3);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...images.map((image) => image.png)]);
}

/**
 * An .icns holding PNG images, each under the type macOS reads for its size. The types for 16 and 32 pixels on a screen
 * that isn't Retina (icp4, icp5) are left out: macOS doesn't read PNG there for an app's icon and draws noise, for example
 * in System Settings. It scales a larger one down instead.
 */
function icns(images: Array<{ type: string; png: Buffer }>): Buffer {
  const chunks = images.map(({ type, png }) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, "ascii");
    head.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([head, png]);
  });
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(8);
  head.write("icns", 0, "ascii");
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

const icons = path.join(assets, "icons");
const tray = path.join(assets, "tray");
fs.mkdirSync(path.join(icons, "png"), { recursive: true });
fs.mkdirSync(tray, { recursive: true });

const sizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
const rendered = new Map(sizes.map((size) => [size, appIcon(size)]));
for (const size of [16, 32, 48, 64, 128, 256, 512]) fs.writeFileSync(path.join(icons, "png", `${size}x${size}.png`), rendered.get(size)!);
fs.writeFileSync(path.join(icons, "icon.png"), rendered.get(512)!);
fs.writeFileSync(path.join(icons, "icon-1024.png"), rendered.get(1024)!);
fs.writeFileSync(path.join(icons, "icon.ico"), ico([16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, png: rendered.get(size)! }))));
fs.writeFileSync(
  path.join(icons, "icon.icns"),
  icns([
    { type: "ic07", png: rendered.get(128)! },
    { type: "ic08", png: rendered.get(256)! },
    { type: "ic09", png: rendered.get(512)! },
    { type: "ic10", png: rendered.get(1024)! },
    { type: "ic11", png: rendered.get(32)! },
    { type: "ic12", png: rendered.get(64)! },
    { type: "ic13", png: rendered.get(256)! },
    { type: "ic14", png: rendered.get(512)! },
  ]),
);

for (const badge of [false, true]) {
  const name = badge ? "trayBadgeTemplate" : "trayTemplate";
  fs.writeFileSync(path.join(tray, `${name}.png`), trayIcon(16, true, badge));
  fs.writeFileSync(path.join(tray, `${name}@2x.png`), trayIcon(32, true, badge));
  fs.writeFileSync(path.join(tray, badge ? "tray-badge.png" : "tray.png"), trayIcon(32, false, badge));
  fs.writeFileSync(path.join(tray, badge ? "tray-badge.ico" : "tray.ico"), ico([16, 24, 32].map((size) => ({ size, png: trayIcon(size, false, badge) }))));
}
fs.writeFileSync(path.join(tray, "badge-overlay.png"), badgeOverlay(16));
console.log(`Icons written to ${path.relative(process.cwd(), icons)} and ${path.relative(process.cwd(), tray)}`);
