const BASE = import.meta.env.VITE_API_BASE || '/api';

async function getJson(path) {
  const res = await fetch(`${BASE}${path}`);
  let payload = null;

  try {
    payload = await res.json();
  } catch (err) {
    payload = null;
  }

  if (!res.ok) {
    throw new Error((payload && payload.error) || `请求失败（${res.status}）`);
  }

  return payload;
}

export function fetchVenues() {
  return getJson('/venues').then((payload) => (payload && payload.venues) || []);
}

export function fetchSchedule(stId, date) {
  return getJson(`/venues/${stId}/schedule?date=${encodeURIComponent(date)}`);
}
