<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import type { SubscriptionView } from '../shared/types';

interface VenueOption { key: string; label: string; hint: string }
interface FormState { sendKey: string; start: string; end: string; venues: string[]; consent: boolean; enabled: boolean }
interface Creds { id: string; token: string }
interface ConfigBody { sendKey: string; start: string; end: string; venues: string[]; enabled: boolean; consent: boolean }
type StatusType = '' | 'ok' | 'error' | 'neutral';

function errorMessage(err: unknown): string {
  return err instanceof Error ? errorMessage(err) : String(err);
}

/* 推荐链接：只用 noopener，不用 noreferrer，避免丢掉来源信息 */
const REF_URL = 'https://sct.ftqq.com/r/1000060';
const PUSH_ENDPOINT = 'https://sctapi.ftqq.com';
const STORAGE_KEY = 'tennis-subscription-v1';
const API = '/api/subscriptions';

const VENUE_OPTIONS: VenueOption[] = [
  { key: 'binjiang', label: '滨江体育公园', hint: '小球项目（万江）' },
  { key: 'tennis-center', label: '网球中心', hint: '东城区八一路' },
];

const DEFAULTS: { start: string; end: string; venues: string[] } = {
  start: '18:00',
  end: '22:00',
  venues: VENUE_OPTIONS.map((item) => item.key),
};

const form = reactive<FormState>({
  sendKey: '',
  start: DEFAULTS.start,
  end: DEFAULTS.end,
  venues: [...DEFAULTS.venues],
  consent: false,
  enabled: true,
});

const creds = ref<Creds | null>(null);
const sub = ref<SubscriptionView | null>(null);
/* 未订阅时不需要等待网络：SSR 直接渲染表单，避免首屏闪一个 loading */
const loading = ref(false);
const submitting = ref(false);
const testing = ref(false);
const submitted = ref(false);
const confirmDelete = ref(false);
const showKey = ref(false);
const touched = reactive({ sendKey: false, range: false, venues: false, consent: false });
const status = reactive<{ type: StatusType; text: string }>({ type: '', text: '' });
const keyInput = ref<HTMLInputElement | null>(null);
const startInput = ref<HTMLInputElement | null>(null);

/* SSR 期间不能访问 navigator / localStorage，统一在 onMounted 里读取 */
const inWechat = ref(false);
const envName = ref('');
const subscribed = computed(() => Boolean(creds.value && sub.value));
const envLabel = computed(() => {
  const current = sub.value?.env || envName.value;
  return ['dev', 'preview', 'local', 'staging'].includes(current) ? '测试环境' : '生产环境';
});
const isTestEnv = computed(() => envLabel.value === '测试环境');
const lastPushText = computed(() => {
  const value = sub.value?.lastPushAt;
  return value ? new Date(value).toLocaleString('zh-CN') : '暂无';
});

const isTime = (value: string): boolean => typeof value === 'string' && /^\d{2}:\d{2}$/.test(value);

const keyError = computed(() => {
  const key = form.sendKey.trim();
  if (!subscribed.value && !key) return '请先填写 SendKey';
  if (!key) return '';
  if (/^sctp/i.test(key)) return '这是 Server酱³ 的 AppKey，本工具需要 Server酱 Turbo（SCT 开头）的 SendKey';
  if (!/^SCT[A-Za-z0-9]{10,}$/i.test(key)) return '格式不正确，应是以 SCT 开头的 SendKey';
  return '';
});

const rangeError = computed(() => {
  if (!isTime(form.start) || !isTime(form.end)) return '请选择起止时间';
  if (form.start >= form.end) return '结束时间需晚于开始时间';
  return '';
});

const venuesError = computed(() => (form.venues.length ? '' : '至少选择一个场馆'));
const consentError = computed(() => (!subscribed.value && !form.consent ? '请阅读并同意存储与使用条款' : ''));
const hasError = computed(() =>
  Boolean(keyError.value || rangeError.value || venuesError.value || consentError.value)
);

const showKeyError = computed(() => (submitted.value || touched.sendKey) && keyError.value);
const showRangeError = computed(() => (submitted.value || touched.range) && rangeError.value);
const showVenuesError = computed(() => (submitted.value || touched.venues) && venuesError.value);
const showConsentError = computed(() => (submitted.value || touched.consent) && consentError.value);

const VALIDATION_TEXT = '还有配置没填好，请检查下面标出的项目';

function setStatus(type: StatusType, text: string): void {
  status.type = type;
  status.text = text;
}

function focusFirstInvalid(): void {
  if (keyError.value) keyInput.value?.focus();
  else if (rangeError.value) startInput.value?.focus();
}

function validate(): boolean {
  submitted.value = true;
  if (!hasError.value) return true;
  setStatus('error', VALIDATION_TEXT);
  focusFirstInvalid();
  return false;
}

watch(hasError, (invalid) => {
  if (!invalid && status.type === 'error' && status.text === VALIDATION_TEXT) setStatus('', '');
});

function readCreds(): Creds | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw);
    return value && value.id && value.token ? value : null;
  } catch {
    return null;
  }
}

function saveCreds(value: Creds): void {
  creds.value = value;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    setStatus('neutral', '浏览器禁止本地存储，请复制并保存下方管理凭证');
  }
}

function clearCreds(): void {
  creds.value = null;
  sub.value = null;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* 存储不可用时仍重置界面状态 */
  }
}

function applySubscription(data: SubscriptionView): void {
  sub.value = data;
  form.start = data.start;
  form.end = data.end;
  form.venues = [...data.venues];
  form.enabled = data.enabled;
  form.sendKey = '';
  form.consent = true;
}

async function loadSubscription(): Promise<void> {
  if (!creds.value) return;
  loading.value = true;
  setStatus('', '正在读取订阅…');
  try {
    const res = await fetch(API, {
      headers: { Authorization: `Bearer ${creds.value!.token}` },
      cache: 'no-store',
    });
    const data = await res.json();
    if (res.status === 401) {
      clearCreds();
      setStatus('neutral', '管理凭证已失效，请用同一个 SendKey 重新订阅即可找回');
      return;
    }
    if (!res.ok) {
      setStatus('error', data.error || `读取失败（HTTP ${res.status}），可点下方重试`);
      return;
    }
    applySubscription(data);
    setStatus('ok', '订阅已生效，服务端会按下面的条件自动盯场并推送');
  } catch (err) {
    setStatus('error', `无法连接服务端：${errorMessage(err)}。可点下方重试`);
  } finally {
    loading.value = false;
  }
}

onMounted(async () => {
  inWechat.value = /MicroMessenger/i.test(navigator.userAgent);
  try {
    const meta = (await fetch('/api/meta', { cache: 'no-store' }).then((res) => res.json())) as { env?: string };
    envName.value = meta.env || '';
  } catch {
    /* 环境探测失败时按生产环境显示 */
  }
  creds.value = readCreds();
  if (creds.value) await loadSubscription();
  else loading.value = false;
});

function configBody(): ConfigBody {
  return {
    sendKey: form.sendKey.trim(),
    start: form.start,
    end: form.end,
    venues: [...form.venues],
    enabled: form.enabled,
    consent: true,
  };
}

async function submit(): Promise<boolean> {
  if (!validate()) return false;
  submitting.value = true;
  setStatus('', subscribed.value ? '正在保存修改…' : '正在创建订阅…');
  try {
    const res = await fetch(API, {
      method: subscribed.value ? 'PUT' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(creds.value ? { Authorization: `Bearer ${creds.value!.token}` } : {}),
      },
      body: JSON.stringify(configBody()),
    });
    const data = await res.json();
    if (res.status === 401) {
      clearCreds();
      setStatus('error', '管理凭证已失效，请用同一个 SendKey 重新订阅');
      return false;
    }
    if (!res.ok) {
      setStatus('error', data.error || `保存失败（HTTP ${res.status}）`);
      return false;
    }

    if (data.token) saveCreds({ id: data.id, token: data.token });
    applySubscription(data);
    confirmDelete.value = false;
    setStatus(
      'ok',
      data.recovered
        ? '已找回原有订阅并更新配置，服务端会自动继续推送'
        : '订阅成功，之后由服务端自动检查空位并推送，无需运行任何脚本'
    );
    return true;
  } catch (err) {
    setStatus('error', `无法连接服务端：${errorMessage(err)}。请稍后重试`);
    return false;
  } finally {
    submitting.value = false;
  }
}

async function toggleEnabled(): Promise<void> {
  const previous = form.enabled;
  form.enabled = !previous;
  const ok = await submit();
  if (!ok) form.enabled = previous;
}

/* 未订阅时由浏览器直连测试，SendKey 不经过服务端；已订阅时用服务端保存的 key */
async function testPush(): Promise<void> {
  if (!validate()) return;
  testing.value = true;
  setStatus('', '正在发送测试推送…');
  try {
    if (subscribed.value) {
      const res = await fetch(`${API}/test`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${creds.value!.token}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setStatus('ok', data.message || '测试推送已发送，请查看微信「方糖」服务号');
    } else {
      const res = await fetch(`${PUSH_ENDPOINT}/${encodeURIComponent(form.sendKey.trim())}.send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          title: '网球场提醒连通测试',
          desp: 'SendKey 可用。回到页面完成订阅后，将由服务端自动推送。',
        }),
      });
      const data = await res.json();
      if (!res.ok || data.code !== 0) throw new Error(data.message || `HTTP ${res.status}`);
      setStatus('ok', '测试推送已发送，请查看微信「方糖」服务号（会占用 1 条免费额度）');
    }
  } catch (err) {
    setStatus('error', `推送失败：${errorMessage(err)}。可检查 SendKey 后重试`);
  } finally {
    testing.value = false;
  }
}

async function removeSubscription(): Promise<void> {
  if (!confirmDelete.value) {
    confirmDelete.value = true;
    setStatus('', '再次点击「确认删除」才会删除订阅与已保存的 SendKey');
    return;
  }
  submitting.value = true;
  try {
    const res = await fetch(API, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${creds.value!.token}` },
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    clearCreds();
    form.consent = false;
    form.sendKey = '';
    form.enabled = true;
    submitted.value = false;
    confirmDelete.value = false;
    setStatus('ok', '订阅已删除，服务端不再保存你的 SendKey');
  } catch (err) {
    setStatus('error', `删除失败：${errorMessage(err)}。请重试`);
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="page">
    <header class="hero">
      <div class="hero-row">
        <svg class="ball" viewBox="0 0 48 48" aria-hidden="true">
          <defs>
            <radialGradient id="ballGrad" cx="32%" cy="28%" r="74%">
              <stop offset="0%" stop-color="#f6ffbc" />
              <stop offset="55%" stop-color="#c9ec56" />
              <stop offset="100%" stop-color="#83b81c" />
            </radialGradient>
          </defs>
          <circle cx="24" cy="24" r="22" fill="url(#ballGrad)" />
          <path d="M8 6C16 16 16 32 8 42" fill="none" stroke="#fff" stroke-opacity=".85" stroke-width="2.2" />
          <path d="M40 6C32 16 32 32 40 42" fill="none" stroke="#fff" stroke-opacity=".85" stroke-width="2.2" />
        </svg>
        <div class="hero-text">
          <h1>网球场空位提醒</h1>
          <p>配置一次，服务端自动盯场并推送到微信</p>
        </div>
      </div>
      <p class="hero-note">
        <span class="env-badge" :class="{ 'is-test': isTestEnv }">{{ envLabel }}</span>
        无需安装软件、无需运行脚本 · 每天北京时间 12:00 放新一天排期
      </p>
    </header>

    <main class="main">
      <p
        v-if="status.text"
        class="status"
        :class="`is-${status.type || 'neutral'}`"
        :role="status.type === 'error' ? 'alert' : 'status'"
        aria-live="polite"
      >
        {{ status.text }}
      </p>

      <section v-if="loading" class="card" aria-live="polite">
        <h2 class="card-title">正在读取订阅</h2>
        <p class="card-desc">正在连接服务端，请稍候…</p>
      </section>

      <section v-else-if="status.type === 'error' && creds && !sub" class="card">
        <h2 class="card-title">暂时无法读取订阅</h2>
        <p class="card-desc">服务端连接失败，或管理凭证已失效。可以重试，也可以用同一个 SendKey 重新订阅。</p>
        <button class="btn btn-secondary" type="button" @click="loadSubscription">重试</button>
      </section>

      <template v-if="!loading">
        <section v-if="!subscribed" class="card" aria-labelledby="register-title">
          <h2 id="register-title" class="card-title">第一步 · 获取 SendKey</h2>
          <p class="card-desc">
            提醒通过 Server酱 推送到微信，需要你自己的 SendKey（免费，每天 5 条）。
            在它的页面用微信扫码登录，复制 <code>SCT</code> 开头的 SendKey 即可。
          </p>
          <a class="btn btn-primary" :href="REF_URL" target="_blank" rel="noopener">
            去获取 SendKey
            <span aria-hidden="true">↗</span>
          </a>
          <p class="hint">通过此链接注册，站长可获得 Server酱 的推荐奖励，你获得的服务与价格不变。</p>
          <p v-if="inWechat" class="hint hint-warn">若在微信内无法打开，请点右上角「…」→「在浏览器中打开」。</p>
          <p class="hint">注意：Server酱³ App 的 <code>sctp</code> 开头 AppKey 不适用于本工具。</p>
        </section>

        <form class="card" aria-labelledby="config-title" novalidate @submit.prevent="submit">
          <div class="card-head">
            <h2 id="config-title" class="card-title">{{ subscribed ? '管理订阅' : '第二步 · 配置提醒' }}</h2>
            <span v-if="sub" class="badge">{{ sub?.enabled ? '已启用' : '已暂停' }} · {{ sub?.hint }}</span>
          </div>

          <div v-if="sub" class="summary">
            <p><strong>订阅编号</strong><span class="mono">{{ sub?.id }}</span></p>
            <p><strong>今日已推送</strong><span>{{ sub?.pushCountToday }} 条</span></p>
            <p><strong>最近推送</strong><span>{{ lastPushText }}</span></p>
            <p v-if="isTestEnv"><strong>环境</strong><span>测试环境 · 自动推送不会真实发出</span></p>
          </div>

          <div class="field">
            <label for="sendkey">{{ subscribed ? '更换 SendKey（留空则不修改）' : '你的 SendKey' }}</label>
            <div class="key-row">
              <input
                id="sendkey"
                ref="keyInput"
                v-model="form.sendKey"
                class="input"
                :class="{ 'is-invalid': showKeyError }"
                :type="showKey ? 'text' : 'password'"
                autocomplete="off"
                autocapitalize="off"
                spellcheck="false"
                placeholder="SCT 开头的 SendKey"
                :aria-invalid="showKeyError ? 'true' : 'false'"
                aria-describedby="sendkey-help sendkey-error"
                @blur="touched.sendKey = true"
                @input="touched.sendKey = true"
              />
              <button
                class="btn btn-icon"
                type="button"
                :aria-label="showKey ? '隐藏 SendKey' : '显示 SendKey'"
                @click="showKey = !showKey"
              >
                {{ showKey ? '隐藏' : '显示' }}
              </button>
            </div>
            <p id="sendkey-help" class="field-help">
              {{ subscribed ? '服务端只保存密文；换设备时用同一个 SendKey 重新提交即可找回订阅' : '提交后加密存入本站数据库，仅用于给你推送提醒' }}
            </p>
            <p v-if="showKeyError" id="sendkey-error" class="field-error">{{ keyError }}</p>
          </div>

          <fieldset class="field" aria-describedby="range-error">
            <legend>监控时段</legend>
            <div class="time-row">
              <label class="time-item" for="start">
                <span>开始</span>
                <input
                  id="start"
                  ref="startInput"
                  v-model="form.start"
                  class="input"
                  :class="{ 'is-invalid': showRangeError }"
                  type="time"
                  @change="touched.range = true"
                />
              </label>
              <label class="time-item" for="end">
                <span>结束</span>
                <input
                  id="end"
                  v-model="form.end"
                  class="input"
                  :class="{ 'is-invalid': showRangeError }"
                  type="time"
                  @change="touched.range = true"
                />
              </label>
            </div>
            <p v-if="showRangeError" id="range-error" class="field-error">{{ rangeError }}</p>
          </fieldset>

          <fieldset class="field" aria-describedby="venues-error">
            <legend>监控场馆</legend>
            <div class="venue-list">
              <label v-for="venue in VENUE_OPTIONS" :key="venue.key" class="venue">
                <input v-model="form.venues" type="checkbox" :value="venue.key" @change="touched.venues = true" />
                <span class="venue-text">
                  <strong>{{ venue.label }}</strong>
                  <small>{{ venue.hint }}</small>
                </span>
              </label>
            </div>
            <p v-if="showVenuesError" id="venues-error" class="field-error">{{ venuesError }}</p>
          </fieldset>

          <div v-if="!subscribed" class="field">
            <label class="consent">
              <input v-model="form.consent" type="checkbox" @change="touched.consent = true" />
              <span>
                我同意本站加密存储我的 SendKey，仅用于定时检查场地空位并向我推送微信提醒；
                我理解可以随时在下方删除订阅。
              </span>
            </label>
            <p v-if="showConsentError" class="field-error">{{ consentError }}</p>
          </div>

          <div class="actions">
            <button class="btn btn-primary" type="submit" :disabled="submitting">
              {{ submitting ? '处理中…' : subscribed ? '保存修改' : '开启自动提醒' }}
            </button>
            <button class="btn btn-secondary" type="button" :disabled="testing" @click="testPush">
              {{ testing ? '发送中…' : '发送测试推送' }}
            </button>
            <template v-if="subscribed">
              <button class="btn btn-secondary" type="button" :disabled="submitting" @click="toggleEnabled">
                {{ sub?.enabled ? '暂停提醒' : '恢复提醒' }}
              </button>
              <button
                class="btn btn-ghost"
                :class="{ 'is-danger': confirmDelete }"
                type="button"
                :disabled="submitting"
                @click="removeSubscription"
              >
                {{ confirmDelete ? '确认删除' : '删除订阅' }}
              </button>
            </template>
          </div>
        </form>

        <section class="card card-plain" aria-labelledby="about-title">
          <h2 id="about-title" class="card-title">工作原理与隐私</h2>
          <ul class="about-list">
            <li>本站服务端定时检查场地排期，发现符合你条件的可订场次后推送到你的微信，<strong>你不需要运行任何脚本或安装软件</strong>。</li>
            <li>SendKey 使用 AES-GCM 加密后存入数据库；管理凭证只存哈希，接口不会返回你的 SendKey。</li>
            <li>换设备或清除浏览器数据后，用同一个 SendKey 重新提交即可找回并管理订阅。</li>
            <li>每天最多推送 4 条，避免占满 Server酱 免费版 5 条/天的额度。</li>
            <li>测试环境与生产环境使用完全独立的数据库；测试环境不会真实发出自动推送。</li>
            <li>本页是第三方工具，不是 Server酱 官方网站。</li>
          </ul>
        </section>
      </template>
    </main>
  </div>
</template>

<style scoped>
.page {
  min-height: 100vh;
  min-height: 100dvh;
  padding-bottom: 2rem;
  padding-bottom: calc(2rem + env(safe-area-inset-bottom, 0px));
}

.hero {
  padding: calc(1.375rem + env(safe-area-inset-top)) 1.25rem 1.625rem;
  border-radius: 0 0 1.75rem 1.75rem;
  background:
    radial-gradient(20rem 11.25rem at 88% -20%, rgba(215, 242, 106, 0.22), transparent 70%),
    linear-gradient(150deg, #083124 0%, #105540 58%, #0b3d2e 100%);
  color: #fff;
}

.hero-row {
  display: flex;
  align-items: center;
  gap: 0.875rem;
}

.ball {
  width: 2.875rem;
  height: 2.875rem;
  flex: none;
}

.hero-text {
  min-width: 0;
}

.hero h1 {
  margin: 0;
  font-size: 1.3125rem;
  line-height: 1.35;
}

.hero-text p {
  margin: 0.3125rem 0 0;
  font-size: 0.8125rem;
  color: rgba(255, 255, 255, 0.78);
  overflow-wrap: anywhere;
}

.hero-note {
  margin: 1.125rem 0 0;
  padding: 0.5625rem 0.75rem;
  border-radius: 0.625rem;
  background: rgba(255, 255, 255, 0.1);
  font-size: 0.75rem;
  line-height: 1.7;
  color: rgba(255, 255, 255, 0.85);
}

.env-badge {
  display: inline-block;
  margin-right: 0.5rem;
  padding: 0.125rem 0.5rem;
  border-radius: 999px;
  background: #d7f26a;
  color: #173b12;
  font-weight: 700;
}

.env-badge.is-test {
  background: #ffd8a8;
  color: #7a4a08;
}

.main {
  padding: 1rem 0.875rem 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.875rem;
}

.card {
  min-width: 0;
  padding: 1.125rem 1rem;
  border: 0.0625rem solid var(--line, #e6ede7);
  border-radius: 1.125rem;
  background: var(--card, #fff);
  box-shadow: 0 0.375rem 1.375rem rgba(12, 55, 39, 0.05);
}

.card-plain {
  box-shadow: none;
  background: rgba(255, 255, 255, 0.7);
}

.card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.5rem;
}

.card-title {
  margin: 0 0 0.625rem;
  font-size: 1rem;
  font-weight: 700;
  color: var(--green-900, #083124);
}

.card-desc {
  margin: 0 0 0.875rem;
  font-size: 0.8125rem;
  line-height: 1.7;
  color: var(--muted, #6d8175);
  overflow-wrap: anywhere;
}

code {
  padding: 0.0625rem 0.3125rem;
  border-radius: 0.3125rem;
  background: #eef4ef;
  color: var(--green-700, #12654a);
  font-size: 0.75rem;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.375rem;
  min-height: 2.75rem;
  padding: 0.625rem 1rem;
  border: 0.0625rem solid transparent;
  border-radius: 0.75rem;
  font: inherit;
  font-size: 0.875rem;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  touch-action: manipulation;
  transition: transform 0.12s ease, background 0.12s ease;
}

.btn:active {
  transform: translateY(0.0625rem);
}

.btn:focus-visible,
.input:focus-visible,
.venue:focus-within,
.consent:focus-within,
input[type='checkbox']:focus-visible {
  outline: 0.1875rem solid #79b8ff;
  outline-offset: 0.125rem;
}

.btn:disabled {
  opacity: 0.6;
  cursor: wait;
}

.btn-primary {
  width: 100%;
  background: #d7f26a;
  color: #173b12;
}

.btn-primary:hover {
  background: #cced55;
}

.btn-secondary {
  border-color: #cfe0d4;
  background: #fff;
  color: var(--green-700, #12654a);
}

.btn-secondary:hover {
  background: #f2f8f3;
}

.btn-ghost {
  border-color: transparent;
  background: transparent;
  color: var(--muted, #6d8175);
  font-weight: 500;
}

.btn-ghost.is-danger {
  color: #a3302a;
  background: #fdf1f0;
}

.btn-icon {
  flex: none;
  min-height: 2.75rem;
  padding: 0 0.75rem;
  border-color: #d7e3da;
  background: #f7faf7;
  color: var(--green-700, #12654a);
  font-size: 0.8125rem;
}

.hint {
  margin: 0.625rem 0 0;
  font-size: 0.75rem;
  line-height: 1.65;
  color: var(--muted, #6d8175);
  overflow-wrap: anywhere;
}

.hint-warn {
  color: #8a5a15;
}

.badge {
  padding: 0.25rem 0.5625rem;
  border-radius: 999px;
  background: #edf6ec;
  color: var(--green-700, #12654a);
  font-size: 0.6875rem;
  overflow-wrap: anywhere;
}

.summary {
  margin: 0 0 1.125rem;
  padding: 0.75rem;
  border-radius: 0.75rem;
  background: #f4f8f4;
}

.summary p {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 0.5rem;
  margin: 0 0 0.375rem;
  font-size: 0.75rem;
  color: var(--muted, #6d8175);
}

.summary p:last-child {
  margin-bottom: 0;
}

.summary strong {
  color: var(--text, #12241c);
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  overflow-wrap: anywhere;
}

.field {
  min-width: 0;
  min-inline-size: 0;
  margin: 0 0 1.125rem;
  padding: 0;
  border: 0;
}

.field > label:not(.consent),
.field legend {
  display: block;
  margin-bottom: 0.4375rem;
  padding: 0;
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--text, #12241c);
}

.key-row {
  display: flex;
  gap: 0.5rem;
}

.input {
  width: 100%;
  min-height: 2.75rem;
  padding: 0.5625rem 0.75rem;
  border: 0.0625rem solid #d7e3da;
  border-radius: 0.6875rem;
  background: #fbfdfb;
  color: var(--text, #12241c);
  font: inherit;
  /* 1rem 是 iOS Safari 不触发聚焦自动放大的下限 */
  font-size: 1rem;
}

.input.is-invalid {
  border-color: #c0524a;
  background: #fff8f7;
}

.time-row {
  display: flex;
  min-width: 0;
  gap: 0.625rem;
}

.time-item {
  flex: 1 1 0;
  min-width: 0;
  font-size: 0.75rem !important;
  font-weight: 500 !important;
  color: var(--muted, #6d8175) !important;
}

.time-item span {
  display: block;
  margin-bottom: 0.3125rem;
}

.time-item .input {
  min-width: 0;
  font-size: 1rem;
}

.venue-list {
  display: grid;
  gap: 0.5rem;
}

.venue,
.consent {
  display: flex;
  align-items: flex-start;
  gap: 0.625rem;
  min-height: 3rem;
  padding: 0.625rem 0.75rem;
  border: 0.0625rem solid #e2ebe4;
  border-radius: 0.75rem;
  background: #fbfdfb;
  cursor: pointer;
}

.venue {
  align-items: center;
}

.consent {
  padding: 0.875rem 1rem;
  font-size: 0.75rem;
  line-height: 1.7;
  color: var(--muted, #6d8175);
}

.venue input,
.consent input {
  width: 1.125rem;
  height: 1.125rem;
  flex: none;
  margin-top: 0.125rem;
  accent-color: var(--green-600, #1a7a5c);
}

.venue-text {
  min-width: 0;
}

.venue-text strong {
  display: block;
  font-size: 0.875rem;
  overflow-wrap: anywhere;
}

.venue-text small {
  display: block;
  margin-top: 0.125rem;
  font-size: 0.6875rem;
  color: var(--muted, #6d8175);
}

.field-help {
  margin: 0.4375rem 0 0;
  font-size: 0.75rem;
  line-height: 1.6;
  color: var(--muted, #6d8175);
}

.field-error {
  margin: 0.4375rem 0 0;
  font-size: 0.75rem;
  line-height: 1.6;
  color: #a3302a;
}

.status {
  margin: 0;
  padding: 0.625rem 0.75rem;
  border-radius: 0.6875rem;
  font-size: 0.8125rem;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.status.is-ok {
  background: #edf6ec;
  color: #145a3c;
}

.status.is-error {
  background: #fdf1f0;
  color: #8f2b25;
}

.status.is-neutral {
  background: #f1f5f2;
  color: var(--muted, #6d8175);
}

.actions {
  display: grid;
  gap: 0.5625rem;
}

.about-list {
  margin: 0;
  padding-left: 1.125rem;
  font-size: 0.75rem;
  line-height: 1.85;
  color: var(--muted, #6d8175);
}

.about-list li {
  overflow-wrap: anywhere;
}

@media (max-width: 520px) {
  /* iOS 的原生 time 输入有较大的最小宽度，窄屏改为上下排列避免撑破卡片 */
  .time-row {
    flex-direction: column;
    gap: 0.75rem;
  }

  .time-item {
    width: 100%;
  }
}

@media (max-width: 360px) {
  .main {
    padding: 0.875rem 0.625rem 0;
  }

  .card {
    padding: 1rem 0.8125rem;
  }

  .hero {
    padding-left: 1rem;
    padding-right: 1rem;
  }
}

@media (prefers-reduced-motion: reduce) {
  .btn {
    transition: none;
  }
}
</style>
