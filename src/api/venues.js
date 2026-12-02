export async function fetchVenueData() {
  const base = import.meta.env.BASE_URL || '/';
  const res = await fetch(`${base}data/venues.json?t=${Date.now()}`, { cache: 'no-store' });

  if (!res.ok) {
    throw new Error(`排期数据加载失败（${res.status}）`);
  }

  return res.json();
}
