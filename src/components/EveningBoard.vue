<script setup>
import { computed, onMounted } from 'vue';
import { useVenueStore } from '@/stores/venue';
import { dayLabel } from '@/utils/date';

const store = useVenueStore();

onMounted(() => store.init());

const loaded = computed(() => store.groups.length > 0);

const updatedText = computed(() => {
  const first = store.groups.find((group) => group.schedule && group.schedule.updatedAt);
  if (!first) return '';

  const date = new Date(first.schedule.updatedAt);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
});

const emptyText = computed(() =>
  store.eveningStats.over ? '该日 18:00–22:00 已结束' : '今晚 18:00–22:00 已全部订满'
);

const nextDay = computed(() => store.days[1] || null);

const fullCount = computed(() =>
  Math.max(0, store.eveningStats.totalCourts - store.eveningStats.freeCourts)
);

/* 授权入口只能在微信内完成（跳 open.weixin.qq.com 的 snsapi_userinfo），其他环境直接提示 */
const inWechat = /MicroMessenger/i.test(navigator.userAgent);

function guardBook(event) {
  if (inWechat) return;
  event.preventDefault();
  window.alert('请在微信中打开本页面后再预约');
}
</script>

<template>
  <div class="h5">
    <header class="h5-hero">
      <div class="h5-hero-row">
        <div class="h5-brand">
          <svg class="h5-ball" viewBox="0 0 48 48" aria-hidden="true">
            <defs>
              <radialGradient id="h5BallGrad" cx="32%" cy="28%" r="74%">
                <stop offset="0%" stop-color="#f6ffbc" />
                <stop offset="55%" stop-color="#c9ec56" />
                <stop offset="100%" stop-color="#83b81c" />
              </radialGradient>
            </defs>
            <circle cx="24" cy="24" r="22" fill="url(#h5BallGrad)" />
            <path d="M8 6C16 16 16 32 8 42" fill="none" stroke="#fff" stroke-opacity=".85" stroke-width="2.2" />
            <path d="M40 6C32 16 32 32 40 42" fill="none" stroke="#fff" stroke-opacity=".85" stroke-width="2.2" />
          </svg>
          <div>
            <h1>网球场 · 晚间可订</h1>
            <p>滨江 + 网球中心 · 18:00–22:00</p>
          </div>
        </div>
        <span class="h5-hero-date">{{ dayLabel(store.date) }}</span>
      </div>
    </header>

    <main class="h5-main">
      <div class="h5-dates-wrap">
        <div class="h5-dates" role="tablist" aria-label="选择日期">
          <button
            v-for="day in store.days"
            :key="day.key"
            type="button"
            role="tab"
            class="h5-day"
            :class="{ 'is-active': day.key === store.date }"
            :aria-selected="day.key === store.date"
            @click="store.setDate(day.key)"
          >
            <span>{{ day.week }}</span>
            <strong>{{ day.label }}</strong>
          </button>
        </div>
        <p class="h5-days-tip">每天 12:00 后开放第 4 天排期</p>
      </div>

      <section class="h5-panel">
        <div class="h5-panel-head">
          <div class="h5-panel-title-wrap">
            <p class="h5-panel-title">今晚可订</p>
            <p class="h5-panel-sub">两馆合并 · 只显示仍可预订的场次</p>
          </div>
          <button type="button" class="h5-refresh" :disabled="store.loading" @click="store.refresh()">
            {{ store.loading ? '刷新中' : '刷新' }}
          </button>
        </div>

        <div v-if="loaded" class="h5-overview">
          <div class="h5-big">
            <strong>{{ store.eveningStats.freeCourts }}</strong>
            <span>片场地可订</span>
          </div>
          <div class="h5-overview-meta">
            <p>{{ store.eveningStats.freeSlots }} 个半小时场次</p>
            <p>
              共 {{ store.eveningStats.totalCourts }} 片<template v-if="fullCount > 0"> · 另有 {{ fullCount }} 片已满</template>
              · {{ updatedText }} 更新
            </p>
          </div>
        </div>

        <p v-if="store.error" class="h5-error">{{ store.error }}</p>

        <div v-if="store.eveningStats.freeCourts > 0" class="h5-groups">
          <section v-for="group in store.groups" :key="group.venue.id" class="h5-group">
            <header class="h5-group-head">
              <h2>{{ group.venue.short }}</h2>
              <span v-if="group.courts.length">{{ group.freeSlots }} 个场次</span>
              <span v-else class="is-full">已满</span>
            </header>
            <p class="h5-group-sub">{{ group.venue.address }}</p>

            <div v-if="group.courts.length" class="h5-courts">
              <article v-for="court in group.courts" :key="court.id" class="h5-court">
                <header class="h5-court-head">
                  <h3>{{ court.name }}</h3>
                  <span>{{ court.freeCount }} 个场次</span>
                </header>

                <div class="h5-ranges">
                  <template v-for="range in court.freeRanges" :key="range.start">
                    <a
                      v-if="group.venue.bookUrl"
                      class="h5-range"
                      :href="group.venue.bookUrl"
                      target="_blank"
                      rel="noopener"
                      :aria-label="`前往预约 ${court.name} ${range.start} 至 ${range.end}`"
                      @click="guardBook"
                    >
                      <b>{{ range.start }}–{{ range.end }}</b>
                      <em v-if="range.price">¥{{ range.price }}/30分钟</em>
                      <em v-else>免费</em>
                      <span class="h5-range-arrow" aria-hidden="true">›</span>
                    </a>
                    <span v-else class="h5-range">
                      <b>{{ range.start }}–{{ range.end }}</b>
                      <em v-if="range.price">¥{{ range.price }}/30分钟</em>
                      <em v-else>免费</em>
                    </span>
                  </template>
                </div>
              </article>
            </div>

            <p v-else class="h5-group-empty">18:00–22:00 已全部订满</p>
          </section>
        </div>

        <p v-else-if="store.loading" class="h5-empty">正在加载…</p>

        <div v-else-if="loaded && !store.error" class="h5-empty-block">
          <p class="h5-empty">{{ emptyText }}</p>
          <button v-if="nextDay" type="button" class="h5-next" @click="store.setDate(nextDay.key)">
            看看明天 {{ nextDay.label }}
          </button>
        </div>

        <p class="h5-tip">
          只显示 18:00–22:00 仍可预订的场次 · 点击时段先完成微信授权，再在场馆首页进入「场地预订」<br />
          价格按 30 分钟计 · 数据缓存 60 秒
        </p>
      </section>
    </main>
  </div>
</template>
