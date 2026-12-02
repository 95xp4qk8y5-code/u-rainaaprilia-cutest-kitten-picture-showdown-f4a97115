import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

interface ImageGeometry {
  readonly codec: 'jpeg' | 'png';
  readonly w: number;
  readonly h: number;
  readonly channels: number;
  readonly bitDepth: number;
  readonly byteCount: number;
  readonly sha256: string;
}

const SHOWDOWN_SPEC = {
  bundledAsset: 'entry.jpg',
  targetFile: 'entry.png',
  defaultOutputDir: '/output',
  maxSizeBytes: 1024 * 1024,
  requiredEdgePx: 1024,
  expectedDigest: 'd5d36e736724e798228704c656ad80b86ee26f4968f8fecde4ea0149737908b6',
} as const;

const PNG_HEADER_HEX = '89504e470d0a1a0a';

function computeSha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function parsePngGeometry(raw: Buffer): { w: number; h: number; channels: number; bitDepth: number } {
  if (raw.byteLength < 45) {
    throw new Error(`PNG payload too short (${raw.byteLength} bytes)`);
  }
  let cursor = 8;
  let w = 0;
  let h = 0;
  let bitDepth = 0;
  let channels = 0;
  let sawEnd = false;

  while (cursor + 12 <= raw.byteLength) {
    const chunkBytes = raw.readUInt32BE(cursor);
    const chunkTag = raw.toString('ascii', cursor + 4, cursor + 8);
    const nextCursor = cursor + 12 + chunkBytes;
    if (nextCursor > raw.byteLength) {
      throw new Error(`PNG chunk ${chunkTag} overruns EOF`);
    }
    if (cursor === 8) {
      if (chunkTag !== 'IHDR' || chunkBytes !== 13) {
        throw new Error(`Expected 13-byte IHDR chunk first, found ${chunkTag} (${chunkBytes} bytes)`);
      }
      w = raw.readUInt32BE(cursor + 8);
      h = raw.readUInt32BE(cursor + 12);
      bitDepth = raw[cursor + 16]!;
      const colorType = raw[cursor + 17]!;
      channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
    }
    if (chunkTag === 'IEND') {
      sawEnd = nextCursor === raw.byteLength && chunkBytes === 0;
      break;
    }
    cursor = nextCursor;
  }

  if (!sawEnd || w <= 0 || h <= 0) {
    throw new Error('Incomplete PNG stream or invalid IHDR dimensions');
  }
  return { w, h, channels, bitDepth };
}

function parseJpegGeometry(raw: Buffer): { w: number; h: number; channels: number; bitDepth: number } {
  if (raw.byteLength < 20 || raw[0] !== 0xff || raw[1] !== 0xd8) {
    throw new Error('Missing JPEG start-of-image marker');
  }
  if (raw[raw.byteLength - 2] !== 0xff || raw[raw.byteLength - 1] !== 0xd9) {
    throw new Error('Missing JPEG end-of-image marker');
  }

  let offset = 2;
  let frameInfo: { w: number; h: number; channels: number; bitDepth: number } | null = null;
  let sawScanStart = false;

  while (offset + 2 <= raw.byteLength) {
    if (raw[offset] !== 0xff) {
      throw new Error(`Expected JPEG marker prefix 0xff at byte ${offset}`);
    }
    while (offset < raw.byteLength && raw[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= raw.byteLength) {
      break;
    }
    const tag = raw[offset]!;
    offset += 1;

    if (tag === 0x00 || tag === 0x01 || (tag >= 0xd0 && tag <= 0xd8)) {
      continue;
    }
    if (tag === 0xda) {
      sawScanStart = true;
      break;
    }
    if (tag === 0xd9) {
      break;
    }
    if (offset + 2 > raw.byteLength) {
      throw new Error(`Truncated length field for JPEG marker 0x${tag.toString(16)}`);
    }
    const payloadLen = raw.readUInt16BE(offset);
    if (payloadLen < 2 || offset + payloadLen > raw.byteLength) {
      throw new Error(`Out-of-bounds JPEG marker 0x${tag.toString(16)} length ${payloadLen}`);
    }

    const isStartOfFrame =
      tag >= 0xc0 && tag <= 0xcf && tag !== 0xc4 && tag !== 0xc8 && tag !== 0xcc;
    if (isStartOfFrame && frameInfo === null) {
      if (payloadLen < 8) {
        throw new Error(`Short SOF segment (0x${tag.toString(16)})`);
      }
      const bitDepth = raw[offset + 2]!;
      const h = raw.readUInt16BE(offset + 3);
      const w = raw.readUInt16BE(offset + 5);
      const channels = raw[offset + 7]!;
      if (bitDepth !== 8 || (channels !== 1 && channels !== 3)) {
        throw new Error(`Unsupported JPEG frame format (${bitDepth}-bit, ${channels} channels)`);
      }
      frameInfo = { w, h, channels, bitDepth };
    }
    offset += payloadLen;
  }

  if (frameInfo === null) {
    throw new Error('No JPEG Start-Of-Frame segment discovered');
  }
  if (!sawScanStart) {
    throw new Error('JPEG frame missing Start-Of-Scan (0xFFDA) entropy segment');
  }
  return frameInfo;
}

function inspectKittenAsset(raw: Buffer): ImageGeometry {
  if (raw.byteLength === 0 || raw.byteLength > SHOWDOWN_SPEC.maxSizeBytes) {
    throw new Error(
      `Image size ${raw.byteLength} bytes exceeds allowed budget (1..${SHOWDOWN_SPEC.maxSizeBytes})`,
    );
  }

  const sha256 = computeSha256(raw);
  if (sha256 !== SHOWDOWN_SPEC.expectedDigest) {
    throw new Error(
      `Bundled asset SHA-256 mismatch: expected ${SHOWDOWN_SPEC.expectedDigest}, got ${sha256}`,
    );
  }

  let codec: 'jpeg' | 'png';
  let dims: { w: number; h: number; channels: number; bitDepth: number };
  if (raw.byteLength >= 8 && raw.subarray(0, 8).toString('hex') === PNG_HEADER_HEX) {
    codec = 'png';
    dims = parsePngGeometry(raw);
  } else if (raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff) {
    codec = 'jpeg';
    dims = parseJpegGeometry(raw);
  } else {
    throw new Error('Unsupported image header: expected whole PNG or JPEG payload');
  }

  if (dims.w !== SHOWDOWN_SPEC.requiredEdgePx || dims.h !== SHOWDOWN_SPEC.requiredEdgePx) {
    throw new Error(
      `Expected ${SHOWDOWN_SPEC.requiredEdgePx}x${SHOWDOWN_SPEC.requiredEdgePx} portrait, got ${dims.w}x${dims.h}`,
    );
  }

  return {
    codec,
    w: dims.w,
    h: dims.h,
    channels: dims.channels,
    bitDepth: dims.bitDepth,
    byteCount: raw.byteLength,
    sha256,
  };
}

function writeArtifactAtomically(outputDir: string, payload: Buffer, expectedHash: string): string {
  fs.mkdirSync(outputDir, { recursive: true, mode: 0o755 });
  const finalPath = path.join(outputDir, SHOWDOWN_SPEC.targetFile);
  const stagingPath = path.join(outputDir, `.stage-${process.pid}-${Date.now()}.tmp`);

  let renamed = false;
  try {
    fs.writeFileSync(stagingPath, payload, { mode: 0o644 });
    fs.chmodSync(stagingPath, 0o644);
    fs.renameSync(stagingPath, finalPath);
    renamed = true;
  } finally {
    if (!renamed && fs.existsSync(stagingPath)) {
      fs.unlinkSync(stagingPath);
    }
  }

  const written = fs.readFileSync(finalPath);
  if (written.byteLength !== payload.byteLength || computeSha256(written) !== expectedHash) {
    throw new Error(`Readback integrity check failed for ${finalPath}`);
  }
  return finalPath;
}

function publishKittenPortrait(argv: readonly string[]): void {
  const entryDir = path.dirname(fileURLToPath(import.meta.url));
  const sourceFile = path.join(entryDir, SHOWDOWN_SPEC.bundledAsset);
  if (!fs.existsSync(sourceFile)) {
    throw new Error(`Missing bundled kitten image at ${sourceFile}`);
  }

  const rawBytes = fs.readFileSync(sourceFile);
  const meta = inspectKittenAsset(rawBytes);

  if (argv.includes('--verify')) {
    process.stdout.write(`${JSON.stringify(meta)}\n`);
    return;
  }

  const outputDir = process.env.MAKEFUN_OUTPUT_DIR?.trim() || SHOWDOWN_SPEC.defaultOutputDir;
  writeArtifactAtomically(outputDir, rawBytes, meta.sha256);
}

publishKittenPortrait(process.argv.slice(2));
