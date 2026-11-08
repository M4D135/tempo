export interface AvatarFraming {
  zoom: number;
  offsetX: number;
  offsetY: number;
}

export type AvatarImageExtension = '.png' | '.jpg' | '.webp' | '.gif';

export interface AvatarImageMetadata {
  width: number;
  height: number;
  frames: number;
  decodedPixels: number;
}

const MAX_AVATAR_EDGE = 4_096;
const MAX_AVATAR_PIXELS = 16_777_216;
const MAX_AVATAR_FRAMES = 240;
const MAX_AVATAR_DECODED_PIXELS = 120_000_000;

export const DEFAULT_AVATAR_FRAMING: AvatarFraming = {
  zoom: 1,
  offsetX: 0,
  offsetY: 0,
};

export class AvatarFramingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AvatarFramingError';
  }
}

/**
 * Normalise le cadrage sans dépendre de l'UI ni de Prisma.
 * Les offsets représentent un pourcentage de la largeur/hauteur de l'avatar.
 */
export function normalizeAvatarFraming(input: {
  zoom: unknown;
  offsetX: unknown;
  offsetY: unknown;
}): AvatarFraming {
  const zoom = Number(input.zoom);
  const offsetX = Number(input.offsetX);
  const offsetY = Number(input.offsetY);

  if (!Number.isFinite(zoom) || zoom < 0.7 || zoom > 2.5) {
    throw new AvatarFramingError('Le zoom doit être compris entre 70 % et 250 %.');
  }
  if (!Number.isInteger(offsetX) || offsetX < -100 || offsetX > 100) {
    throw new AvatarFramingError('Le déplacement horizontal est invalide.');
  }
  if (!Number.isInteger(offsetY) || offsetY < -100 || offsetY > 100) {
    throw new AvatarFramingError('Le déplacement vertical est invalide.');
  }

  return {
    zoom: Math.round(zoom * 100) / 100,
    offsetX,
    offsetY,
  };
}

export function normalizeAvatarEmoji(value: unknown): string {
  const emoji = String(value ?? '').trim();
  const segments = [
    ...new Intl.Segmenter('fr', { granularity: 'grapheme' }).segment(emoji),
  ];
  const containsEmoji = /[\p{Emoji}\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Presentation}]/u
    .test(emoji);
  if (
    segments.length !== 1
    || emoji.length > 32
    || !containsEmoji
  ) {
    throw new AvatarFramingError('Choisissez ou collez un seul emoji.');
  }
  return emoji;
}

/** Détection par signature : le nom et le type MIME fournis ne sont pas fiables. */
export function sniffAvatarImage(bytes: Uint8Array): AvatarImageExtension | null {
  if (
    bytes.length > 8
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
  ) return '.png';
  if (
    bytes.length > 3
    && bytes[0] === 0xff
    && bytes[1] === 0xd8
    && bytes[2] === 0xff
  ) return '.jpg';
  if (
    bytes.length > 12
    && bytes[0] === 0x52
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x46
    && bytes[8] === 0x57
    && bytes[9] === 0x45
    && bytes[10] === 0x42
    && bytes[11] === 0x50
  ) return '.webp';
  if (
    bytes.length > 6
    && bytes[0] === 0x47
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39)
    && bytes[5] === 0x61
  ) return '.gif';
  return null;
}

function uint16BE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! * 256 + bytes[offset + 1]!;
}

function uint16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! + bytes[offset + 1]! * 256;
}

function uint24LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! + bytes[offset + 1]! * 256 + bytes[offset + 2]! * 65_536;
}

function uint32BE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! * 16_777_216
    + bytes[offset + 1]! * 65_536
    + bytes[offset + 2]! * 256
    + bytes[offset + 3]!
  );
}

function uint32LE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]!
    + bytes[offset + 1]! * 256
    + bytes[offset + 2]! * 65_536
    + bytes[offset + 3]! * 16_777_216
  );
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.slice(offset, offset + length));
}

function pngMetadata(bytes: Uint8Array): AvatarImageMetadata {
  if (bytes.length < 24 || ascii(bytes, 12, 4) !== 'IHDR') {
    throw new AvatarFramingError('Le fichier PNG est incomplet.');
  }
  const width = uint32BE(bytes, 16);
  const height = uint32BE(bytes, 20);
  let declaredFrames: number | null = null;
  let actualFrames = 0;
  let decodedPixels = 0;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = uint32BE(bytes, offset);
    if (length > bytes.length - offset - 12) break;
    const type = ascii(bytes, offset + 4, 4);
    if (type === 'acTL' && length >= 8) {
      declaredFrames = uint32BE(bytes, offset + 8);
    } else if (type === 'fcTL' && length >= 26) {
      const frameWidth = uint32BE(bytes, offset + 12);
      const frameHeight = uint32BE(bytes, offset + 16);
      const frameX = uint32BE(bytes, offset + 20);
      const frameY = uint32BE(bytes, offset + 24);
      if (
        frameWidth < 1
        || frameHeight < 1
        || frameX + frameWidth > width
        || frameY + frameHeight > height
      ) {
        throw new AvatarFramingError('Une image de l’animation PNG dépasse son canevas.');
      }
      actualFrames++;
      decodedPixels += frameWidth * frameHeight;
    }
    offset += 12 + length;
  }
  if (declaredFrames !== null) {
    if (
      declaredFrames < 1
      || actualFrames !== declaredFrames
    ) {
      throw new AvatarFramingError('Le nombre d’images de l’animation PNG est incohérent.');
    }
    return {
      width,
      height,
      frames: actualFrames,
      decodedPixels,
    };
  }
  return { width, height, frames: 1, decodedPixels: width * height };
}

function jpegMetadata(bytes: Uint8Array): AvatarImageMetadata {
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = bytes[offset + 1]!;
    offset += 2;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > bytes.length) break;
    const length = uint16BE(bytes, offset);
    if (length < 2 || offset + length > bytes.length) break;
    const isStartOfFrame = (
      marker >= 0xc0
      && marker <= 0xcf
      && ![0xc4, 0xc8, 0xcc].includes(marker)
    );
    if (isStartOfFrame && length >= 7) {
      return {
        width: uint16BE(bytes, offset + 5),
        height: uint16BE(bytes, offset + 3),
        frames: 1,
        decodedPixels:
          uint16BE(bytes, offset + 5) * uint16BE(bytes, offset + 3),
      };
    }
    offset += length;
  }
  throw new AvatarFramingError('Les dimensions du fichier JPEG sont illisibles.');
}

function skipGifSubBlocks(bytes: Uint8Array, initialOffset: number): number {
  let offset = initialOffset;
  while (offset < bytes.length) {
    const length = bytes[offset++]!;
    if (length === 0) return offset;
    if (offset + length > bytes.length) {
      throw new AvatarFramingError('Le fichier GIF est incomplet.');
    }
    offset += length;
  }
  throw new AvatarFramingError('Le fichier GIF est incomplet.');
}

function gifMetadata(bytes: Uint8Array): AvatarImageMetadata {
  if (bytes.length < 13) throw new AvatarFramingError('Le fichier GIF est incomplet.');
  const width = uint16LE(bytes, 6);
  const height = uint16LE(bytes, 8);
  const globalTable = (bytes[10]! & 0x80) !== 0
    ? 3 * 2 ** ((bytes[10]! & 0x07) + 1)
    : 0;
  let offset = 13 + globalTable;
  let frames = 0;
  let decodedPixels = 0;
  while (offset < bytes.length) {
    const block = bytes[offset++]!;
    if (block === 0x3b) break;
    if (block === 0x21) {
      if (offset >= bytes.length) throw new AvatarFramingError('Le fichier GIF est incomplet.');
      offset++;
      offset = skipGifSubBlocks(bytes, offset);
      continue;
    }
    if (block !== 0x2c || offset + 9 > bytes.length) {
      throw new AvatarFramingError('La structure du fichier GIF est invalide.');
    }
    const frameX = uint16LE(bytes, offset);
    const frameY = uint16LE(bytes, offset + 2);
    const frameWidth = uint16LE(bytes, offset + 4);
    const frameHeight = uint16LE(bytes, offset + 6);
    if (
      frameWidth < 1
      || frameHeight < 1
      || frameX + frameWidth > width
      || frameY + frameHeight > height
    ) {
      throw new AvatarFramingError('Une image du GIF dépasse son canevas.');
    }
    frames++;
    decodedPixels += frameWidth * frameHeight;
    const descriptorFlags = bytes[offset + 8]!;
    offset += 9;
    if ((descriptorFlags & 0x80) !== 0) {
      offset += 3 * 2 ** ((descriptorFlags & 0x07) + 1);
    }
    if (offset >= bytes.length) throw new AvatarFramingError('Le fichier GIF est incomplet.');
    offset++; // taille minimale du code LZW
    offset = skipGifSubBlocks(bytes, offset);
  }
  if (frames === 0) throw new AvatarFramingError('Le GIF ne contient aucune image.');
  return { width, height, frames, decodedPixels };
}

function webpMetadata(bytes: Uint8Array): AvatarImageMetadata {
  if (bytes.length < 30) throw new AvatarFramingError('Le fichier WebP est incomplet.');
  let width = 0;
  let height = 0;
  let frames = 0;
  let decodedPixels = 0;
  const frameRects: Array<{ x: number; y: number; width: number; height: number }> = [];
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = ascii(bytes, offset, 4);
    const length = uint32LE(bytes, offset + 4);
    const dataOffset = offset + 8;
    if (length > bytes.length - dataOffset) break;
    if (type === 'VP8X' && length >= 10) {
      width = uint24LE(bytes, dataOffset + 4) + 1;
      height = uint24LE(bytes, dataOffset + 7) + 1;
    } else if (type === 'VP8 ' && !width && length >= 10) {
      width = uint16LE(bytes, dataOffset + 6) & 0x3fff;
      height = uint16LE(bytes, dataOffset + 8) & 0x3fff;
    } else if (type === 'VP8L' && !width && length >= 5 && bytes[dataOffset] === 0x2f) {
      const b1 = bytes[dataOffset + 1]!;
      const b2 = bytes[dataOffset + 2]!;
      const b3 = bytes[dataOffset + 3]!;
      const b4 = bytes[dataOffset + 4]!;
      width = 1 + b1 + ((b2 & 0x3f) << 8);
      height = 1 + (b2 >> 6) + (b3 << 2) + ((b4 & 0x0f) << 10);
    } else if (type === 'ANMF') {
      if (length < 16) {
        throw new AvatarFramingError('Une image de l’animation WebP est incomplète.');
      }
      frameRects.push({
        x: uint24LE(bytes, dataOffset) * 2,
        y: uint24LE(bytes, dataOffset + 3) * 2,
        width: uint24LE(bytes, dataOffset + 6) + 1,
        height: uint24LE(bytes, dataOffset + 9) + 1,
      });
      frames++;
    }
    offset = dataOffset + length + (length % 2);
  }
  if (!width || !height) {
    throw new AvatarFramingError('Les dimensions du fichier WebP sont illisibles.');
  }
  for (const frame of frameRects) {
    if (
      frame.width < 1
      || frame.height < 1
      || frame.x + frame.width > width
      || frame.y + frame.height > height
    ) {
      throw new AvatarFramingError('Une image de l’animation WebP dépasse son canevas.');
    }
    decodedPixels += frame.width * frame.height;
  }
  return {
    width,
    height,
    frames: Math.max(1, frames),
    decodedPixels: frames > 0 ? decodedPixels : width * height,
  };
}

/**
 * Refuse les fichiers qui feraient décoder une surface ou trop d'images
 * déraisonnables dans le navigateur. Le fichier original reste intact afin de
 * préserver GIF, APNG et WebP animés.
 */
export function validateAvatarImageMetadata(
  bytes: Uint8Array,
  extension: AvatarImageExtension,
): AvatarImageMetadata {
  const metadata = extension === '.png'
    ? pngMetadata(bytes)
    : extension === '.jpg'
      ? jpegMetadata(bytes)
      : extension === '.gif'
        ? gifMetadata(bytes)
        : webpMetadata(bytes);
  const pixels = metadata.width * metadata.height;
  if (
    metadata.width < 1
    || metadata.height < 1
    || metadata.width > MAX_AVATAR_EDGE
    || metadata.height > MAX_AVATAR_EDGE
    || pixels > MAX_AVATAR_PIXELS
  ) {
    throw new AvatarFramingError(
      'L’image est trop grande (4 096 px par côté et 16 mégapixels maximum).',
    );
  }
  if (
    metadata.frames < 1
    || metadata.frames > MAX_AVATAR_FRAMES
    || metadata.decodedPixels > MAX_AVATAR_DECODED_PIXELS
  ) {
    throw new AvatarFramingError(
      'L’animation est trop longue ou trop lourde à afficher.',
    );
  }
  return metadata;
}
