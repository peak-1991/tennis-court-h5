const BASE = import.meta.env.BASE_URL || '/';

async function getJson(url, timeout = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchVenueData(date) {
  /* Cloudflare Pages 部署在根路径，有 /api/venues Function；GitHub Pages 只有静态数据 */
  if (BASE === '/') {
    try {
      return await getJson(`/api/venues?date=${encodeURIComponent(date)}`);
    } catch (err) {
      /* 本地开发或 Functions 不可用时回退到构建产物 */
    }
  }

  return getJson(`${BASE}data/venues.json?t=${Date.now()}`);
}
