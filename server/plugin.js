import { getSchedule, getVenueList, isKnownVenue } from './dongxin.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method !== 'GET') {
    return sendJson(res, 405, { error: '只支持 GET 请求' });
  }

  try {
    if (pathname === '/venues') {
      return sendJson(res, 200, { venues: await getVenueList() });
    }

    const match = pathname.match(/^\/venues\/(\d+)\/schedule$/);
    if (match) {
      const stId = Number(match[1]);
      if (!isKnownVenue(stId)) return sendJson(res, 404, { error: '未知场馆' });

      const date = url.searchParams.get('date') || '';
      if (!DATE_RE.test(date)) return sendJson(res, 400, { error: 'date 参数需为 YYYY-MM-DD' });

      return sendJson(res, 200, await getSchedule(stId, date));
    }

    return sendJson(res, 404, { error: '接口不存在' });
  } catch (err) {
    return sendJson(res, 502, { error: err.message || '上游接口请求失败' });
  }
}

export function venueApiPlugin() {
  return {
    name: 'venue-api',
    configureServer(server) {
      server.middlewares.use('/api', handle);
    },
    configurePreviewServer(server) {
      server.middlewares.use('/api', handle);
    },
  };
}
