import sharp from 'sharp';

const ASSET_BASE = 'https://assets.distribuidor-puntopas.com/PRODUCTOS_ESMERALDAS2';
const FILE_PATTERN = /^(\d{1,8})_E\.png$/i;
// The PDF draws each picture inside a 36 mm box, so 520 px is already retina.
const MAX_EDGE = 520;
const JPEG_QUALITY = 78;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 600;
const UPSTREAM_TIMEOUT_MS = 20000;

/** @type {Map<string, { status: number, buffer: Buffer | null, contentType: string, loadedAt: number }>} */
const cache = new Map();

/** Returns the canonical asset file name for a user supplied `?image=` value. */
export const normalizeProductImageName = (raw) => {
  const match = typeof raw === 'string' ? raw.match(FILE_PATTERN) : null;
  return match ? `${match[1].padStart(8, '0')}_E.png` : null;
};

const readCache = (file) => {
  const entry = cache.get(file);
  if (!entry) return null;
  if (Date.now() - entry.loadedAt >= CACHE_TTL_MS) {
    cache.delete(file);
    return null;
  }
  return entry;
};

const remember = (file, value) => {
  cache.set(file, { ...value, loadedAt: Date.now() });
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
};

/**
 * Downloads a product picture and shrinks it to the size the PDF actually
 * draws. Original PNGs are often 0.4-2 MB each, which made a 60-picture
 * catalog transfer tens of megabytes. The JPEG returned here is usually
 * 15-40 KB, so the same catalog only moves a couple of megabytes.
 */
export const loadProductImage = async (file) => {
  const cached = readCache(file);
  if (cached) return cached;

  let upstream;
  try {
    upstream = await fetch(`${ASSET_BASE}/${file}`, { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  } catch {
    return { status: 502, buffer: null, contentType: 'image/png' };
  }

  if (!upstream.ok) {
    const value = { status: upstream.status, buffer: null, contentType: 'image/png' };
    // Missing pictures are permanent, so remember them and stop asking upstream.
    if (upstream.status === 404) remember(file, value);
    return value;
  }

  const original = Buffer.from(await upstream.arrayBuffer());
  let buffer = original;
  let contentType = upstream.headers.get('content-type') ?? 'image/png';
  try {
    buffer = await sharp(original)
      .rotate()
      .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: JPEG_QUALITY, mozjpeg: true })
      .toBuffer();
    contentType = 'image/jpeg';
  } catch {
    // If sharp cannot decode a picture, serve the original bytes instead.
  }

  const value = { status: 200, buffer, contentType };
  remember(file, value);
  return value;
};
