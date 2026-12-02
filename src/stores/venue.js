import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import { fetchSchedule, fetchVenues } from '@/api/venue';
import { buildScheduleDays, isPastDateTime, toKey } from '@/utils/date';

export const EVENING_START = '18:00';
export const EVENING_END = '22:00';

function defaultDate() {
  const now = new Date();
  const minutes = now.getHours() * 60 + now.getMinutes();
  if (minutes >= 21 * 60 + 30) {
    now.setDate(now.getDate() + 1);
  }
  return toKey(now);
}

function initialDate() {
  const query = new URLSearchParams(window.location.search);
  const date = query.get('date') || '';
  const allowed = buildScheduleDays(Date.now()).map((day) => day.key);

  if (/^\d{4}-\d{2}-\d{2}$/.test(date) && allowed.includes(date)) return date;
  return defaultDate();
}

function mergeRanges(slots) {
  const ranges = [];
  let current = null;

  slots.forEach((slot) => {
    if (current && current.end === slot.start && current.price === slot.price) {
      current.end = slot.end;
      current.count += 1;
    } else {
      current = { start: slot.start, end: slot.end, price: slot.price, count: 1 };
      ranges.push(current);
    }
  });

  return ranges;
}

export const useVenueStore = defineStore('venue', () => {
  const venues = ref([]);
  const schedules = ref({});
  const date = ref(initialDate());
  const loading = ref(false);
  const error = ref('');
  const initialized = ref(false);

  /* 每分钟刷新一次时间，跨过 12:00 后自动放出第 4 天 */
  const now = ref(Date.now());
  window.setInterval(() => {
    now.value = Date.now();
  }, 60 * 1000);

  const days = computed(() => buildScheduleDays(now.value));

  /* 两个场馆合并成一组，按场馆分组展示 18:00–22:00 的可订场次 */
  const groups = computed(() =>
    venues.value
      .map((venue) => {
        const schedule = schedules.value[venue.id];
        if (!schedule) return null;

        const courts = schedule.courts
          .map((court) => {
            const slots = court.slots.map((slot) => ({
              ...slot,
              state: isPastDateTime(date.value, slot.end) ? 'past' : slot.status,
            }));

            const eveningSlots = slots.filter(
              (slot) => slot.start >= EVENING_START && slot.end <= EVENING_END
            );
            const freeSlots = eveningSlots.filter((slot) => slot.state === 'free');

            return {
              ...court,
              eveningSlots,
              freeCount: freeSlots.length,
              freeRanges: mergeRanges(freeSlots),
            };
          })
          .filter((court) => court.freeCount > 0);

        return {
          venue,
          schedule,
          courts,
          freeSlots: courts.reduce((sum, court) => sum + court.freeCount, 0),
          totalCourts: schedule.courts.length,
        };
      })
      .filter(Boolean)
  );

  const eveningStats = computed(() => {
    let freeCourts = 0;
    let freeSlots = 0;
    let totalCourts = 0;

    groups.value.forEach((group) => {
      freeCourts += group.courts.length;
      freeSlots += group.freeSlots;
      totalCourts += group.totalCourts;
    });

    return {
      freeCourts,
      freeSlots,
      totalCourts,
      over: isPastDateTime(date.value, EVENING_END),
    };
  });

  async function loadAll() {
    if (!venues.value.length) return;

    loading.value = true;
    error.value = '';

    const results = await Promise.allSettled(
      venues.value.map((venue) => fetchSchedule(venue.id, date.value))
    );

    const next = {};
    const failed = [];

    results.forEach((result, index) => {
      const venue = venues.value[index];
      if (result.status === 'fulfilled') {
        next[venue.id] = result.value;
      } else {
        failed.push(venue.short);
      }
    });

    schedules.value = next;
    if (failed.length > 0) {
      error.value = `${failed.join('、')} 排期加载失败，请稍后重试`;
    }
    loading.value = false;
  }

  async function init() {
    if (initialized.value) return;
    initialized.value = true;

    try {
      venues.value = await fetchVenues();
      await loadAll();
    } catch (err) {
      error.value = err.message || '场馆列表加载失败';
    }
  }

  async function setDate(key) {
    if (key === date.value) return;
    date.value = key;
    await loadAll();
  }

  function refresh() {
    return loadAll();
  }

  return {
    venues,
    schedules,
    date,
    loading,
    error,
    days,
    groups,
    eveningStats,
    init,
    setDate,
    refresh,
  };
});
