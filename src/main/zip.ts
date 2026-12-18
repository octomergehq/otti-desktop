import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

/**
 * Extracts a ZIP archive (stored and deflated entries, as release archives use) into `directory`.
 * Entries that would land outside `directory` are refused. Returns the files it wrote.
 */
export function extractZip(archive: Buffer, directory: string): string[] {
  const endSignature = 0x06054b50;
  let end = -1;
  for (let offset = archive.length - 22; offset >= Math.max(0, archive.length - 22 - 0xffff); offset -= 1) {
    if (archive.readUInt32LE(offset) === endSignature) {
      end = offset;
      break;
    }
  }
  if (end < 0) throw new Error("not a ZIP archive");
  const entries = archive.readUInt16LE(end + 10);
  let central = archive.readUInt32LE(end + 16);
  const root = path.resolve(directory);
  const written: string[] = [];
  for (let index = 0; index < entries; index += 1) {
    if (archive.readUInt32LE(central) !== 0x02014b50) throw new Error("damaged ZIP central directory");
    const method = archive.readUInt16LE(central + 10);
    const compressedSize = archive.readUInt32LE(central + 20);
    const nameLength = archive.readUInt16LE(central + 28);
    const extraLength = archive.readUInt16LE(central + 30);
    const commentLength = archive.readUInt16LE(central + 32);
    const externalAttributes = archive.readUInt32LE(central + 38);
    const localOffset = archive.readUInt32LE(central + 42);
    const name = archive.toString("utf8", central + 46, central + 46 + nameLength);
    central += 46 + nameLength + extraLength + commentLength;

    const target = path.resolve(root, name);
    if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`ZIP entry outside the target folder: ${name}`);
    if (name.endsWith("/")) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    if (archive.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("damaged ZIP entry");
    const dataStart = localOffset + 30 + archive.readUInt16LE(localOffset + 26) + archive.readUInt16LE(localOffset + 28);
    const data = archive.subarray(dataStart, dataStart + compressedSize);
    const content = method === 0 ? data : method === 8 ? zlib.inflateRawSync(data) : null;
    if (!content) throw new Error(`unsupported ZIP compression ${method} for ${name}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const mode = (externalAttributes >>> 16) & 0o777;
    fs.writeFileSync(target, content, { mode: mode || 0o644 });
    written.push(target);
  }
  return written;
}
