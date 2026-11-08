import { describe, expect, it } from 'vitest';
import {
  AvatarFramingError,
  normalizeAvatarFraming,
  normalizeAvatarEmoji,
  sniffAvatarImage,
  validateAvatarImageMetadata,
} from '@/server/domain/avatar-framing';

describe('normalizeAvatarFraming', () => {
  it('normalise un cadrage valide', () => {
    expect(normalizeAvatarFraming({
      zoom: '1.337',
      offsetX: '-18',
      offsetY: 24,
    })).toEqual({
      zoom: 1.34,
      offsetX: -18,
      offsetY: 24,
    });
  });

  it.each([
    { zoom: 0.69, offsetX: 0, offsetY: 0 },
    { zoom: 2.51, offsetX: 0, offsetY: 0 },
    { zoom: 1, offsetX: 101, offsetY: 0 },
    { zoom: 1, offsetX: 0, offsetY: 1.5 },
  ])('refuse un cadrage hors bornes: %o', (input) => {
    expect(() => normalizeAvatarFraming(input)).toThrow(AvatarFramingError);
  });
});

describe('normalizeAvatarEmoji', () => {
  it.each(['🧑🏽‍🚀', '👨‍👩‍👧‍👦', '🇯🇵', '1️⃣'])('accepte un grapheme emoji complet: %s', (emoji) => {
    expect(normalizeAvatarEmoji(emoji)).toBe(emoji);
  });

  it.each(['A', '🙂🙂', '', 'bonjour'])('refuse une valeur non emoji unique: %s', (value) => {
    expect(() => normalizeAvatarEmoji(value)).toThrow(AvatarFramingError);
  });
});

describe('sniffAvatarImage', () => {
  it('reconnaît un GIF animé par sa signature', () => {
    expect(sniffAvatarImage(new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01,
    ]))).toBe('.gif');
  });

  it('refuse un faux fichier image', () => {
    expect(sniffAvatarImage(new TextEncoder().encode('<script>alert(1)</script>'))).toBeNull();
  });
});

describe('validateAvatarImageMetadata', () => {
  it('lit un petit GIF sans décoder ses pixels', () => {
    const gif = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
      0x20, 0x00, 0x20, 0x00, 0x00, 0x00, 0x00,
      0x2c,
      0x00, 0x00, 0x00, 0x00, 0x20, 0x00, 0x20, 0x00, 0x00,
      0x02, 0x01, 0x00, 0x00,
      0x3b,
    ]);
    expect(validateAvatarImageMetadata(gif, '.gif')).toEqual({
      width: 32,
      height: 32,
      frames: 1,
      decodedPixels: 1_024,
    });
  });

  it('refuse une frame GIF plus grande que le canevas annoncé', () => {
    const gif = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
      0x20, 0x00, 0x20, 0x00, 0x00, 0x00, 0x00,
      0x2c,
      0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0x00,
      0x02, 0x01, 0x00, 0x00,
      0x3b,
    ]);
    expect(() => validateAvatarImageMetadata(gif, '.gif'))
      .toThrow('dépasse son canevas');
  });

  it('refuse une surface PNG démesurée', () => {
    const png = new Uint8Array(33);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    png.set([0x00, 0x00, 0x00, 0x0d], 8);
    png.set([0x49, 0x48, 0x44, 0x52], 12);
    png.set([0x00, 0x00, 0x13, 0x88], 16); // 5 000 px
    png.set([0x00, 0x00, 0x00, 0x20], 20);
    expect(() => validateAvatarImageMetadata(png, '.png'))
      .toThrow('4 096 px');
  });
});
