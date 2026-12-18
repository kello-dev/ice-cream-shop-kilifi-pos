import { createHash } from 'node:crypto';

const MAX_DECODED_IMAGE_BYTES = 1_500_000; // ~1.5 MB decoded
const DATA_IMAGE_REGEX = /^data:image\/(jpeg|jpg|png|webp|svg\+xml);base64,([A-Za-z0-9+/=]+)$/i;
const VERSIONED_IMAGE_URL_REGEX =
  /^\/api\/public\/products\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/image(?:\?v=([0-9a-f]{12}))?$/i;

const UNSAFE_SVG_PATTERNS = [
  /<script\b/i,
  /<\/script>/i,
  /<foreignObject\b/i,
  /<iframe\b/i,
  /<object\b/i,
  /<embed\b/i,
  /javascript\s*:/i,
  /vbscript\s*:/i,
  /data\s*:\s*text\/html/i,
  /\bon[a-z]+\s*=/i,
];

/**
 * Validates that an image URL is either a safe local /images/... asset path
 * or a base64 data URL whose decoded bytes match the declared image magic bytes
 * (or safe SVG without scripts/event handlers).
 */
export function validateImageUrlValue(raw: string): { valid: boolean; error?: string } {
  const val = raw.trim();
  if (val === '') return { valid: true };

  if (val.startsWith('/images/')) {
    if (val.includes('..') || val.includes('\\') || /[\x00-\x1f]/.test(val)) {
      return { valid: false, error: 'Invalid image path' };
    }
    if (!/\.(png|jpe?g|webp|svg)$/i.test(val)) {
      return { valid: false, error: 'Image path must end with .png, .jpg, .jpeg, .webp, or .svg' };
    }
    return { valid: true };
  }

  const match = /^data:image\/(jpeg|jpg|png|webp|svg\+xml);base64,([A-Za-z0-9+/=]+)$/i.exec(val);
  if (!match) {
    return { valid: false, error: 'Image must be a valid PNG, JPG, WEBP, or SVG image file' };
  }

  const mimeSubtype = match[1].toLowerCase();
  const base64Body = match[2];
  const buf = Buffer.from(base64Body, 'base64');

  if (buf.length === 0 || buf.length > MAX_DECODED_IMAGE_BYTES) {
    return { valid: false, error: 'Image file must be non-empty and under 1.5 MB' };
  }

  if (mimeSubtype === 'png') {
    const isPng =
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a;
    return isPng ? { valid: true } : { valid: false, error: 'File content is not a valid PNG image' };
  }

  if (mimeSubtype === 'jpeg' || mimeSubtype === 'jpg') {
    const isJpeg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    return isJpeg ? { valid: true } : { valid: false, error: 'File content is not a valid JPEG image' };
  }

  if (mimeSubtype === 'webp') {
    const isWebp =
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP';
    return isWebp ? { valid: true } : { valid: false, error: 'File content is not a valid WEBP image' };
  }

  if (mimeSubtype === 'svg+xml') {
    const text = buf.toString('utf8');
    if (!/<svg[\s>]/i.test(text)) {
      return { valid: false, error: 'File content is not a valid SVG document' };
    }
    for (const pattern of UNSAFE_SVG_PATTERNS) {
      if (pattern.test(text)) {
        return { valid: false, error: 'SVG contains disallowed active or unsafe content' };
      }
    }
    return { valid: true };
  }

  return { valid: false, error: 'Unsupported image format' };
}

export function computeImageVersionHash(dataUri: string): string {
  return createHash('sha256').update(dataUri.trim()).digest('hex').slice(0, 12);
}

export function parseSafeDataImage(raw: string): { contentType: string; buffer: Buffer; version: string } | null {
  const trimmed = raw.trim();
  if (!validateImageUrlValue(trimmed).valid) return null;
  const match = DATA_IMAGE_REGEX.exec(trimmed);
  if (!match) return null;
  const subtype = match[1].toLowerCase();
  const contentType = subtype === 'jpg' ? 'image/jpeg' : `image/${subtype}`;
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length === 0) return null;
  return {
    contentType,
    buffer,
    version: computeImageVersionHash(trimmed),
  };
}

export function toVersionedProductImageUrl(
  productId: string,
  rawImageUrl: unknown,
  isActive = true
): string | null {
  if (typeof rawImageUrl !== 'string') return null;
  const trimmed = rawImageUrl.trim();
  if (!trimmed) return null;
  if (!validateImageUrlValue(trimmed).valid) return null;
  if (trimmed.toLowerCase().startsWith('data:image/')) {
    if (!isActive) return trimmed;
    return `/api/public/products/${productId}/image?v=${computeImageVersionHash(trimmed)}`;
  }
  return trimmed;
}

export function parseVersionedProductImageUrl(
  raw: unknown
): { productId: string; version: string | null } | null {
  if (typeof raw !== 'string') return null;
  const match = VERSIONED_IMAGE_URL_REGEX.exec(raw.trim());
  if (!match) return null;
  return { productId: match[1].toLowerCase(), version: match[2] ?? null };
}
