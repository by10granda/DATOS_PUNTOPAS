import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import compression from 'compression';
import morgan from 'morgan';
import path from 'node:path';
import fs from 'node:fs';
import dayjs from 'dayjs';
import { buildDashboard, buildProductOverview, compactCatalog, compactDashboard, compactProductOverview } from './analytics';
import { createSnapshotLoader, loadSiapeProducts, loadWarehouseNames, resolveBranchConfig } from './siape';
import type { SiapeSnapshot } from './siape';
import type { Branch, PeriodMonths } from './types';
import { loadProductImage, normalizeProductImageName } from '../lib/product-image.js';

const app = express();
const port = Number(process.env.PORT ?? 3001);

app.use(cors());
app.use(compression());
app.use(express.json({ limit: '10mb' }));
app.use(morgan('dev'));

const branches: Branch[] = [
  { name: 'ALMACEN PAS', hasImages: true },
  { name: 'VARIEDADES PAS', hasImages: false },
  { name: 'STIHL', hasImages: false }
];

const maxRangeMonths = 12;
const overviewCache = new Map<string, { generatedAt: string; payload: unknown }>();
const snapshotLoaders = new Map<string, () => Promise<SiapeSnapshot>>();

const snapshotLoaderFor = (branch: string) => {
  const cached = snapshotLoaders.get(branch);
  if (cached) return cached;
  const loader = createSnapshotLoader(branch);
  snapshotLoaders.set(branch, loader);
  return loader;
};

/** Loads products and the warehouse column list sharing one cached SIAPE snapshot. */
const loadBranchData = async (
  dateStart: string,
  dateEnd: string,
  bucket: 'hour' | 'week' | 'day',
  branch: string,
) => {
  const loadSnapshot = snapshotLoaderFor(branch);
  const [products, warehouseNames] = await Promise.all([
    loadSiapeProducts(dateStart, dateEnd, bucket, branch, { loadSnapshot }),
    loadWarehouseNames(branch, { loadSnapshot }),
  ]);
  return { products, warehouseNames };
};

const countInclusiveMonths = (dateStart: string, dateEnd: string) => {
  const start = dayjs(dateStart).startOf('month');
  const end = dayjs(dateEnd).startOf('month');
  return Math.max(1, end.diff(start, 'month') + 1);
};

/**
 * Building a dashboard costs several seconds of CPU even when SIAPE is already
 * cached, so identical requests (30s autorefresh, re-applying the same range,
 * switching filters back and forth) reuse the last payload for a short window.
 * Closed date ranges are stable, so they keep a longer TTL than "today".
 */
const dashboardCache = new Map<string, { loadedAt: number; ttlMs: number; payload: unknown }>();
const dashboardInflight = new Map<string, Promise<unknown>>();
const DASHBOARD_TTL_MS = Number(process.env.DASHBOARD_CACHE_TTL_MS ?? 45 * 1000);
const DASHBOARD_HISTORY_TTL_MS = Number(process.env.DASHBOARD_HISTORY_CACHE_TTL_MS ?? 10 * 60 * 1000);
// The public catalog only publishes prices, which do not change every minute.
const CATALOG_TTL_MS = Number(process.env.CATALOG_CACHE_TTL_MS ?? 10 * 60 * 1000);
const DASHBOARD_CACHE_ENTRIES = Number(process.env.DASHBOARD_CACHE_ENTRIES ?? 3);

const dashboardTtl = (dateEnd: string) => dayjs(dateEnd).isBefore(dayjs().format('YYYY-MM-DD'))
  ? DASHBOARD_HISTORY_TTL_MS
  : DASHBOARD_TTL_MS;

// Public data, identical for every visitor: let the browser reuse it briefly and
// the proxy absorb repeated refreshes. This is what keeps bandwidth bounded.
const setDashboardCache = (res: express.Response, catalog: boolean) => {
  res.setHeader('Cache-Control', catalog
    ? 'public, max-age=300, s-maxage=600, stale-while-revalidate=86400'
    : 'public, max-age=60, s-maxage=120, stale-while-revalidate=600');
};

const readDashboardCache = (key: string) => {
  const cached = dashboardCache.get(key);
  if (!cached) return null;
  if (Date.now() - cached.loadedAt >= cached.ttlMs) {
    dashboardCache.delete(key);
    return null;
  }
  return cached.payload;
};

const rememberDashboard = (key: string, payload: unknown, ttlMs: number) => {
  dashboardCache.set(key, { loadedAt: Date.now(), ttlMs, payload });
  while (dashboardCache.size > Math.max(1, DASHBOARD_CACHE_ENTRIES)) {
    const oldest = dashboardCache.keys().next().value;
    if (oldest === undefined) break;
    dashboardCache.delete(oldest);
  }
};

const resolveDateRange = (req: express.Request, periodMonths: PeriodMonths) => {
  const dateStart = typeof req.query.dateStart === 'string' ? req.query.dateStart : null;
  const dateEnd = typeof req.query.dateEnd === 'string' ? req.query.dateEnd : null;

  if (dateStart || dateEnd) {
    if (!dateStart || !dateEnd || !dayjs(dateStart).isValid() || !dayjs(dateEnd).isValid()) {
      throw new Error('Debe enviar fecha inicial y fecha final válidas.');
    }
    if (dayjs(dateEnd).isBefore(dayjs(dateStart))) {
      throw new Error('La fecha final no puede ser menor que la fecha inicial.');
    }
    if (dayjs(dateEnd).isAfter(dayjs(dateStart).add(1, 'year'))) {
      throw new Error('La consulta manual no puede superar 1 año.');
    }
    return { dateStart, dateEnd, effectivePeriodMonths: Math.min(maxRangeMonths, countInclusiveMonths(dateStart, dateEnd)) as PeriodMonths };
  }

  const today = dayjs().format('YYYY-MM-DD');
  return { dateStart: today, dateEnd: today, effectivePeriodMonths: 1 as PeriodMonths };
};

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, name: 'DISTRIBUIDOR PUNTO PAS - ANÁLISIS DE DATOS' });
});

app.get('/api/branches', async (req, res) => {
  const raw = typeof req.query.image === 'string' ? req.query.image : undefined;
  if (raw === undefined) {
    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400');
    res.json(branches);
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
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.status(200).send(image.buffer);
  } catch {
    res.status(502).json({ message: 'No se pudo obtener la imagen' });
  }
});

app.get('/api/dashboard', async (req, res) => {
  const branch = typeof req.query.branch === 'string' && req.query.branch.length > 0 ? req.query.branch : null;
  const periodMonths = Math.min(12, Math.max(1, Number(req.query.periodMonths ?? 3))) as PeriodMonths;
  const search = typeof req.query.search === 'string' ? req.query.search : '';
  const category = typeof req.query.category === 'string' && req.query.category.length > 0 ? req.query.category : 'TODOS';
  const brand = typeof req.query.brand === 'string' && req.query.brand.length > 0 ? req.query.brand : 'TODAS';
  const line = typeof req.query.line === 'string' && req.query.line.length > 0 ? req.query.line : 'TODAS';
  const type = typeof req.query.type === 'string' && req.query.type.length > 0 ? req.query.type : 'TODOS';
  const productCode = typeof req.query.productCode === 'string' && req.query.productCode.length > 0 ? req.query.productCode : 'TODOS';

  try {
    const { dateStart, dateEnd, effectivePeriodMonths } = resolveDateRange(req, periodMonths);
    const catalog = req.query.catalog === '1';
    setDashboardCache(res, catalog);

    if (!branch) {
      const payload = buildDashboard([], branches, { branch, periodMonths: effectivePeriodMonths, search, category, brand, line, type, productCode, dateStart, dateEnd });
      res.json(catalog ? compactCatalog(payload) : req.query.compact === '1' ? compactDashboard(payload) : payload);
      return;
    }

    resolveBranchConfig(branch);
    const compact = req.query.compact === '1';
    const cacheKey = JSON.stringify([branch, effectivePeriodMonths, search, category, brand, line, type, productCode, dateStart, dateEnd, compact, catalog]);
    const cached = readDashboardCache(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }
    const pending = dashboardInflight.get(cacheKey);
    if (pending) {
      res.json(await pending);
      return;
    }

    const request = (async () => {
      const { products, warehouseNames } = await loadBranchData(dateStart, dateEnd, dateStart === dateEnd ? 'hour' : 'week', branch);
      const payload = buildDashboard(products, branches, { branch, periodMonths: effectivePeriodMonths, search, category, brand, line, type, productCode, dateStart, dateEnd, warehouseNames });
      const transported = catalog ? compactCatalog(payload) : compact ? compactDashboard(payload) : payload;
      rememberDashboard(cacheKey, transported, catalog ? CATALOG_TTL_MS : dashboardTtl(dateEnd));
      return transported;
    })().finally(() => {
      dashboardInflight.delete(cacheKey);
    });
    dashboardInflight.set(cacheKey, request);
    res.json(await request);
  } catch (error) {
    res.status(502).json({ message: error instanceof Error ? error.message : 'No se pudo cargar datos desde SIAPE' });
  }
});

const resolveOverviewRange = (months: PeriodMonths) => {
  const end = dayjs().subtract(1, 'month').endOf('month');
  const start = end.subtract(months - 1, 'month').startOf('month');
  return { dateStart: start.format('YYYY-MM-DD'), dateEnd: end.format('YYYY-MM-DD') };
};

app.get('/api/product-overview', async (req, res) => {
  const periodMonths = Math.min(12, Math.max(1, Number(req.query.periodMonths ?? 3))) as PeriodMonths;
  const branch = typeof req.query.branch === 'string' && req.query.branch.length > 0 ? req.query.branch : 'ALMACEN PAS';
  const force = req.query.refresh === '1';
  const { dateStart, dateEnd } = resolveOverviewRange(periodMonths);
  const cacheKey = `${branch}-${periodMonths}-${dateStart}-${dateEnd}-${dayjs().hour() >= 1 ? dayjs().format('YYYY-MM-DD') : dayjs().subtract(1, 'day').format('YYYY-MM-DD')}`;

  try {
    resolveBranchConfig(branch);
    res.setHeader('Cache-Control', force
      ? 'no-store'
      : 'public, max-age=300, s-maxage=900, stale-while-revalidate=86400');
    const cached = overviewCache.get(cacheKey);
    if (cached && !force) {
      res.json(cached.payload);
      return;
    }
    const generatedAt = dayjs().format('YYYY-MM-DD HH:mm:ss');
    const { products, warehouseNames } = await loadBranchData(dateStart, dateEnd, 'week', branch);
    const payload = buildProductOverview(products, { branch, periodMonths, dateStart, dateEnd, cacheKey, generatedAt, warehouseNames });
    overviewCache.clear();
    overviewCache.set(cacheKey, { generatedAt, payload });
    res.json(payload);
  } catch (error) {
    res.status(502).json({ message: error instanceof Error ? error.message : 'No se pudo cargar vista general de productos' });
  }
});

const dataDashboardCache = new Map<string, { generatedAt: string; payload: unknown }>();

app.get('/api/data-dashboard', async (req, res) => {
  const branch = typeof req.query.branch === 'string' && req.query.branch.length > 0 ? req.query.branch : 'ALMACEN PAS';
  const bucket = req.query.bucket === 'day' ? 'day' as const : 'week' as const;
  const months = Math.min(12, Math.max(1, Number(req.query.months ?? 12))) as PeriodMonths;
  const days = Math.min(31, Math.max(1, Number(req.query.days ?? 7)));
  const force = req.query.refresh === '1';
  const end = dayjs();
  const start = bucket === 'day'
    ? end.subtract(days - 1, 'day')
    : end.subtract(months, 'month').add(1, 'day');
  const dateStart = start.format('YYYY-MM-DD');
  const dateEnd = end.format('YYYY-MM-DD');
  const cacheKey = `${branch}-${bucket}-${bucket === 'day' ? days : months}-${dateStart}-${dateEnd}`;

  try {
    resolveBranchConfig(branch);
    res.setHeader('Cache-Control', force
      ? 'no-store'
      : 'public, max-age=120, s-maxage=300, stale-while-revalidate=600');
    const cached = dataDashboardCache.get(cacheKey);
    if (cached && !force) {
      res.json(cached.payload);
      return;
    }
    const generatedAt = dayjs().format('YYYY-MM-DD HH:mm:ss');
    const { products, warehouseNames } = await loadBranchData(dateStart, dateEnd, bucket, branch);
    const payload = compactProductOverview(buildProductOverview(products, {
      branch,
      periodMonths: bucket === 'day' ? 1 : months,
      dateStart,
      dateEnd,
      cacheKey,
      generatedAt,
      warehouseNames
    }));
    dataDashboardCache.clear();
    dataDashboardCache.set(cacheKey, { generatedAt, payload });
    res.json(payload);
  } catch (error) {
    res.status(502).json({ message: error instanceof Error ? error.message : 'No se pudo cargar el dashboard de datos' });
  }
});

const buildAssistantContext = (payload: ReturnType<typeof buildProductOverview>) => {
  const topRows = payload.rows.slice(0, 30).map((row) => ({
    codigo: row.code,
    descripcion: row.description,
    proveedor: row.provider,
    unidadesVendidas: row.salesXMonths,
    valorVendido: Number(row.valueSold.toFixed(2)),
    utilidad: Number(row.totalProfit.toFixed(2)),
    margen: Number(row.marginPercent.toFixed(2)),
    stockTotal: row.stockTotal,
    rotacion: Number(row.rotation.toFixed(2)),
    coberturaDias: row.coverageDays >= 999 ? '999+' : Number(row.coverageDays.toFixed(0)),
    abc: row.abcClass,
    tendencia: row.trend,
    estado: row.inventoryState,
  }));

  return {
    titulo: payload.title,
    periodo: payload.periodLabel,
    sucursal: payload.branch,
    kpis: payload.kpis,
    productosRelevantes: topRows,
  };
};

const askAI = async (question: string, context: unknown) => {
  const openRouterKey = process.env.OPENROUTER_API_KEY;
  if (!openRouterKey) throw new Error('Configure OPENROUTER_API_KEY en Vercel para usar el asistente.');
  const model = process.env.OPENROUTER_MODEL ?? 'meta-llama/llama-3.1-8b-instruct:free';
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${openRouterKey}`,
      'HTTP-Referer': process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:5173',
      'X-Title': 'Datos Punto PAS'
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages: [
        { role: 'system', content: `Eres un analista ejecutivo BI de ${(context as { sucursal?: string }).sucursal ?? 'ALMACEN PAS'}. Responde en español, claro, directo y basado únicamente en los datos enviados. Si falta un dato, dilo.` },
        { role: 'user', content: `Datos disponibles:\n${JSON.stringify(context)}\n\nPregunta: ${question}` }
      ]
    })
  });
  if (!response.ok) throw new Error(`OpenRouter respondió HTTP ${response.status}: ${await response.text()}`);
  const body = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
  return body.choices?.[0]?.message?.content?.trim() ?? 'No se pudo generar una respuesta.';
};

const formatMoney = (value: number) => value.toLocaleString('es-EC', { style: 'currency', currency: 'USD' });
const answerDirectly = async (question: string, periodMonths: PeriodMonths, branch: string) => {
  const normalized = question.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '');

  if (['hola', 'buenos dias', 'buenas tardes', 'buenas noches'].includes(normalized.trim())) {
    return `Hola. Soy el asistente IA de ${branch}. Puedes preguntarme por ventas de hoy, inventario, proveedores, rotación, margen o productos con sobrestock.`;
  }

  if (normalized.includes('hoy') && (normalized.includes('vend') || normalized.includes('venta'))) {
    const today = dayjs().format('YYYY-MM-DD');
    const products = await loadSiapeProducts(today, today, 'hour', branch);
    const rows = products
      .map((product) => ({
        code: product.code,
        description: product.description,
        provider: product.provider,
        quantity: product.monthlySales.reduce((sum, sale) => sum + sale.quantity, 0),
        revenue: product.salesRevenueWithIva ?? 0,
      }))
      .filter((row) => row.quantity > 0)
      .sort((a, b) => b.quantity - a.quantity || b.revenue - a.revenue);
    const totalUnits = rows.reduce((sum, row) => sum + row.quantity, 0);
    const totalRevenue = rows.reduce((sum, row) => sum + row.revenue, 0);
    if (rows.length === 0) return `Hoy ${today} no hay productos vendidos registrados en SIAPE para ${branch}.`;
    const detail = rows.slice(0, 15).map((row, index) => `${index + 1}. ${row.code} - ${row.description}: ${row.quantity} unidades, ${formatMoney(row.revenue)}, proveedor ${row.provider || 'N/D'}`).join('\n');
    return `Hoy ${today} se vendieron ${rows.length} productos distintos, con ${totalUnits} unidades y un total vendido de ${formatMoney(totalRevenue)}.\n\nProductos principales:\n${detail}`;
  }

  if (normalized.includes('sobrestock') || normalized.includes('sobre stock')) {
    const { dateStart, dateEnd } = resolveOverviewRange(periodMonths);
    const products = await loadSiapeProducts(dateStart, dateEnd, 'week', branch);
    const payload = buildProductOverview(products, { branch, periodMonths, dateStart, dateEnd, cacheKey: `${branch}-assistant-direct`, generatedAt: dayjs().format('YYYY-MM-DD HH:mm:ss') });
    const rows = payload.rows.filter((row) => row.inventoryState.toLowerCase().includes('sobrestock'));
    return `En el periodo ${payload.periodLabel} hay ${rows.length} productos con sobrestock.\n\nPrincipales por capital inmovilizado:\n${rows.slice(0, 10).map((row, index) => `${index + 1}. ${row.code} - ${row.description}: stock ${row.stockTotal}, cobertura ${row.coverageDays >= 999 ? '999+' : row.coverageDays.toFixed(0)} días, capital ${formatMoney(row.immobilizedCapital)}`).join('\n')}`;
  }

  return null;
};

app.post('/api/assistant', async (req, res) => {
  const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
  const periodMonths = Math.min(12, Math.max(1, Number(req.body?.periodMonths ?? 3))) as PeriodMonths;
  const branch = typeof req.body?.branch === 'string' && req.body.branch.trim() ? req.body.branch.trim() : 'ALMACEN PAS';
  if (!question) {
    res.status(400).json({ message: 'Debe enviar una pregunta.' });
    return;
  }

  try {
    resolveBranchConfig(branch);
    const directAnswer = await answerDirectly(question, periodMonths, branch);
    if (directAnswer) {
      res.json({ answer: directAnswer, periodLabel: 'Respuesta directa con datos reales' });
      return;
    }
    const { dateStart, dateEnd } = resolveOverviewRange(periodMonths);
    const products = await loadSiapeProducts(dateStart, dateEnd, 'week', branch);
    const payload = buildProductOverview(products, { branch, periodMonths, dateStart, dateEnd, cacheKey: `${branch}-assistant`, generatedAt: dayjs().format('YYYY-MM-DD HH:mm:ss') });
    const answer = await askAI(question, buildAssistantContext(payload));
    res.json({ answer, periodLabel: payload.periodLabel });
  } catch (error) {
    res.status(502).json({ message: error instanceof Error ? error.message : 'No se pudo consultar el asistente.' });
  }
});

app.get('/api/product/:id', (_req, res) => {
  res.status(410).json({ message: 'El detalle de producto ahora se obtiene desde la tabla cargada por SIAPE.' });
});

if (fs.existsSync(path.resolve(process.cwd(), 'dist'))) {
  const distPath = path.resolve(process.cwd(), 'dist');
  app.use(express.static(distPath));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(distPath, 'index.html'));
  });
}

app.listen(port, () => {
  console.log(`API listening on http://localhost:${port}`);
});
