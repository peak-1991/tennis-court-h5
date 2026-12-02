import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSchedule, getVenueList } from '../server/dongxin.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(rootDir, 'public', 'data');
const outFile = path.join(outDir, 'venues.json');

function buildDates(count) {
  const base = new Date();
  base.setHours(0, 0, 0, 0);

  return Array.from({ length: count }, (_, index) => {
    const day = new Date(base);
    day.setDate(base.getDate() + index);
    const month = String(day.getMonth() + 1).padStart(2, '0');
    const date = String(day.getDate()).padStart(2, '0');
    return `${day.getFullYear()}-${month}-${date}`;
  });
}

const dates = buildDates(4);
const venueList = await getVenueList();

const venues = [];

for (const venue of venueList) {
  const schedules = {};

  for (const date of dates) {
    try {
      const schedule = await getSchedule(venue.id, date);
      schedules[date] = {
        date: schedule.date,
        openTime: schedule.openTime,
        closeTime: schedule.closeTime,
        step: schedule.step,
        courts: schedule.courts,
      };
    } catch (err) {
      console.warn(`[fetch-data] ${venue.short} ${date} 获取失败: ${err.message}`);
    }
  }

  venues.push({
    id: venue.id,
    short: venue.short,
    name: venue.name,
    address: venue.address,
    openTime: venue.openTime,
    closeTime: venue.closeTime,
    bookUrl: venue.bookUrl,
    schedules,
  });
}

const payload = {
  generatedAt: new Date().toISOString(),
  dates,
  venues,
};

await fs.mkdir(outDir, { recursive: true });
await fs.writeFile(outFile, JSON.stringify(payload), 'utf8');

const courtCount = venues.reduce(
  (sum, venue) => sum + Object.values(venue.schedules).reduce((c, s) => c + s.courts.length, 0),
  0
);

console.log(`[fetch-data] 已生成 ${outFile}`);
console.log(`[fetch-data] 场馆 ${venues.length} 个，日期 ${dates.join(', ')}，场地记录 ${courtCount} 条`);
