# Migración a Render (plan gratuito)

Este proyecto ya está preparado para ejecutarse en Render con el mismo servidor
Express que se usa en local. No hay que reescribir la API ni las funciones de
Vercel: Render ejecuta `npm run build` y luego `npm start`.

## Qué se optimizó antes de migrar

- El dashboard ya no se refresca cada 30 segundos: ahora cada **5 minutos** y
  solo cuando la pestaña está visible.
- Las respuestas de la API se comprimen con Brotli/Gzip en el servidor. El
  dashboard pasa de ~3,5 MB a ~277 KB por descarga.
- Las APIs envían `Cache-Control` para que el navegador y el CDN reutilicen las
  respuestas.
- Las imágenes del catálogo se redimensionan a 520 px y se convierten a JPEG en
  el proxy. Una imagen de 2 MB pasa a ~35 KB, así que un PDF de 60 productos ya
  no descarga decenas de MB. La página del catálogo también usa el proxy, no
  los PNG originales.
- El catálogo y el dashboard de datos dejaron de pedirse con `no-store`.

## Pasos para desplegar

1. Entra a <https://dashboard.render.com> e inicia sesión con GitHub.
2. Pulsa **New +** → **Blueprint**.
3. Conecta el repositorio `by10granda/DATOS_PUNTOPAS`.
4. Render detecta `render.yaml` y muestra el servicio `datos-puntopas`.
5. Escribe las credenciales SIAPE cuando Render las pida. Están en tu archivo
   `.env` y `.env.local` (no las pegues en el chat ni las subas al repo):
   - `SIAPE_API_BASE_URL`
   - `SIAPE_API_USER`
   - `SIAPE_API_PASSWORD`
   - `SIAPE_API_USER_SUCURSAL2`
   - `SIAPE_API_PASSWORD_SUCURSAL2`
   - `SIAPE_API_USER_SUCURSAL3`
   - `SIAPE_API_PASSWORD_SUCURSAL3`
6. Pulsa **Apply** / **Deploy**. El primer build tarda unos minutos porque
   instala dependencias y compila Vite.
7. Cuando termine, abre la URL `https://datos-puntopas.onrender.com`
   (o la que Render asigne).

Si más adelante subes un cambio a GitHub y el despliegue no se inicia solo,
entra al servicio en Render y usa **Manual Deploy → Deploy latest commit**. El
plan gratuito no incluye cron jobs ni despliegues programados.

## Estado verificado

- Servicio **Live** en <https://datos-puntopas.onrender.com>.
- `/api/health` responde `{"ok":true}`.
- Dashboard: unos **277 KB** por red con Brotli.
- Catálogo: unos **91 KB** por red con Brotli.
- Imágenes del catálogo: JPEG de 520 px, entre 15 y 45 KB.
- PDF sin precio: 8 páginas, 60 códigos con stock, sin `$`, sin `IVA incl.` y
  sin la columna `PRECIO`.
- Las 7 variables SIAPE quedaron configuradas en Render.
- Ancho de banda consumido en Render al momento de verificar: **~6 MB**.

## Qué verificar después del despliegue

- `https://TU-SERVICIO.onrender.com/api/health` responde `{"ok":true}`.
- El dashboard carga y muestra datos de ALMACEN PAS.
- El catálogo muestra imágenes y el filtro **Solo con stock** sigue activo.
- **Descargar PDF** y **Descargar sin precio** generan el archivo.
- El PDF sin precio no contiene `$`, `IVA incl.` ni la columna `PRECIO`.
- En **Metrics** de Render, el ancho de banda se mantiene bajo.

## Notas del plan gratuito

- La instancia se duerme tras 15 minutos sin tráfico. El primer acceso después
  de dormir tarda ~30-60 segundos.
- Incluye ~100 GB de transferencia al mes y 750 horas de instancia.
- Si quieres evitar el arranque en frío, puedes usar un monitor externo
  (por ejemplo cron-job.org) que llame a `/api/health` cada 10-14 minutos. Eso
  mantiene el servicio despierto y consume horas del plan, pero un solo
  servicio cabe en las 750 horas mensuales.
- No hay que configurar base de datos ni disco: el proyecto no guarda datos.

## Variables opcionales

El código ya tiene valores por defecto para:

- `SIAPE_API_BASE_URL_SUCURSAL2`
- `SIAPE_API_BASE_URL_SUCURSAL3`
- `SIAPE_AUTH_HEADER`
- `SIAPE_AUTH_PREFIX`
- `SIAPE_PAGE_SIZE`

Solo agrégalas en Render si tu instalación usa valores distintos.
