import { branches } from './_core.js';
import { loadProductImage, normalizeProductImageName } from '../lib/product-image.js';

const IMAGE_CACHE = 'public, max-age=31536000, s-maxage=31536000, immutable';

/**
 * Serves the branch list, and also proxies the catalog pictures through
 * `?image=<file>`. The asset host does not send CORS headers, so the browser
 * cannot read the bytes to embed them in a PDF. Keeping the proxy in this
 * existing function avoids exceeding the Hobby plan's 12-function limit.
 * Pictures are resized and re-encoded here so a catalog download does not
 * transfer the multi-megabyte originals.
 */
export default async function handler(req, res) {
  const raw = Array.isArray(req.query.image) ? req.query.image[0] : req.query.image;
  if (raw === undefined) {
    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400');
    res.status(200).json(branches);
    return;
  }

  const file = normalizeProductImageName(raw);
  if (!file) {
    res.status(400).json({ message: 'Imagen no válida' });
    return;
  }

  try {
    const image = await loadProductImage(file);
    if (image.status !== 200 || !image.buffer) {
      res.setHeader('Cache-Control', image.status === 404 ? 'public, max-age=300' : 'no-store');
      res.status(image.status).end();
      return;
    }
    res.setHeader('Content-Type', image.contentType);
    res.setHeader('Content-Length', String(image.buffer.length));
    res.setHeader('Cache-Control', IMAGE_CACHE);
    res.setHeader('Vercel-CDN-Cache-Control', IMAGE_CACHE);
    res.status(200).send(image.buffer);
  } catch {
    res.status(502).json({ message: 'No se pudo obtener la imagen' });
  }
}
