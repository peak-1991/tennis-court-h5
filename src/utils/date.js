const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function pad(n) {
  return String(n).padStart(2, '0');
}

export function toKey(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function fromKey(key) {
  const parts = key.split('-').map(Number);
  return new Date(parts[0], parts[1] - 1, parts[2]);
}

export function todayKey() {
  return toKey(new Date());
}

export function weekdayName(date) {
  return WEEKDAYS[date.getDay()];
}

export function dayLabel(key) {
  const date = fromKey(key);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${weekdayName(date)}`;
}

/* 只开放近三天；当天 12:00 后再放出第 4 天 */
export function buildScheduleDays(nowMs) {
  const now = new Date(nowMs);
  const count = now.getHours() >= 12 ? 4 : 3;

  const base = new Date(nowMs);
  base.setHours(0, 0, 0, 0);

  return Array.from({ length: count }, (_, index) => {
    const day = new Date(base);
    day.setDate(base.getDate() + index);
    return {
      key: toKey(day),
      week: index === 0 ? '今天' : index === 1 ? '明天' : weekdayName(day),
      label: `${day.getMonth() + 1}/${day.getDate()}`,
    };
  });
}

export function isPastDateTime(dateKey, time) {
  if (!dateKey || !time) return false;
  const [year, month, day] = dateKey.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime() <= Date.now();
}
