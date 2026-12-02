import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BYTES = 1_048_576;
const MAX_DIM = 1024;
const TARGET_DIM = 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

function readJpegDimensions(buf: Buffer): { width: number; height: number } {
  let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) {
      throw new Error(`Malformed JPEG marker prefix at byte ${i}`);
    }
    const marker = buf[i + 1]!;
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) {
      break;
    }
    const segLen = buf.readUInt16BE(i + 2);
    if (segLen < 2 || i + 2 + segLen > buf.length) {
      throw new Error('Truncated JPEG segment');
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (i + 9 > buf.length) {
        throw new Error('Truncated JPEG SOF header');
      }
      const height = buf.readUInt16BE(i + 5);
      const width = buf.readUInt16BE(i + 7);
      return { width, height };
    }
    i += 2 + segLen;
  }
  throw new Error('Missing SOF dimensions in JPEG stream');
}

function validateImageArtifact(buf: Buffer): { format: 'png' | 'jpeg'; width: number; height: number } {
  if (buf.length === 0 || buf.length > MAX_BYTES) {
    throw new Error(`Artifact byte length ${buf.length} outside allowed 1..${MAX_BYTES}`);
  }
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC)) {
    if (buf.length < 33 || buf.subarray(12, 16).toString('ascii') !== 'IHDR') {
      throw new Error('Invalid PNG IHDR chunk');
    }
    if (!buf.subarray(buf.length - 8).equals(PNG_IEND)) {
      throw new Error('Missing PNG IEND trailer');
    }
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width < 1 || height < 1 || width > MAX_DIM || height > MAX_DIM) {
      throw new Error(`PNG dimensions ${width}x${height} exceed ${MAX_DIM}x${MAX_DIM}`);
    }
    return { format: 'png', width, height };
  }
  if (buf.length >= 16 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    if (buf[buf.length - 2] !== 0xff || buf[buf.length - 1] !== 0xd9) {
      throw new Error('Missing JPEG EOI trailer');
    }
    const { width, height } = readJpegDimensions(buf);
    if (width < 1 || height < 1 || width > MAX_DIM || height > MAX_DIM) {
      throw new Error(`JPEG dimensions ${width}x${height} exceed ${MAX_DIM}x${MAX_DIM}`);
    }
    return { format: 'jpeg', width, height };
  }
  throw new Error('Artifact must be a complete PNG or JPEG image');
}

function run(): void {
  const rootDir = dirname(fileURLToPath(import.meta.url));
  const inputPath = join(rootDir, 'entry.jpg');
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const outPath = join(outDir, 'entry.png');

  if (!existsSync(inputPath)) {
    throw new Error(`Bundled kitten portrait missing at ${inputPath}`);
  }

  const data = readFileSync(inputPath);
  const meta = validateImageArtifact(data);
  if (meta.width !== TARGET_DIM || meta.height !== TARGET_DIM) {
    throw new Error(`Expected exact ${TARGET_DIM}x${TARGET_DIM} image, got ${meta.width}x${meta.height}`);
  }

  mkdirSync(outDir, { recursive: true, mode: 0o755 });
  const tmpPath = join(outDir, `.entry.png.tmp-${process.pid}`);
  writeFileSync(tmpPath, data);
  chmodSync(tmpPath, 0o644);
  renameSync(tmpPath, outPath);

  const verifyBytes = readFileSync(outPath);
  if (!verifyBytes.equals(data)) {
    throw new Error(`Byte-for-byte write verification failed for ${meta.format} at ${outPath}`);
  }
}

run();
