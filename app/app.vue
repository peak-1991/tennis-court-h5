<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import type { SubscriptionView } from '../shared/types';

interface VenueOption { key: string; label: string; hint: string }
interface FormState { sendKey: string; start: string; end: string; venues: string[]; consent: boolean; enabled: boolean }
interface Creds { id: string; token: string }
interface ConfigBody { sendKey: string; start: string; end: string; venues: string[]; enabled: boolean; consent: boolean }
interface FieldHandle { focus: () => void }
interface TimePickerConfirm { selectedValues: string[] }
type StatusType = '' | 'ok' | 'error' | 'neutral';
type TimeField = 'start' | 'end';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/* Server酱 官网：用户在这里自行获取 SendKey */
const REF_URL = 'https://sct.ftqq.com/';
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
const showKey = ref(false);
const activeTime = ref<TimeField | null>(null);
const pickerValue = ref<string[]>(['18', '00']);
const activeAbout = ref<Array<string | number>>(['about']);
const touched = reactive({ sendKey: false, range: false, venues: false, consent: false });
const status = reactive<{ type: StatusType; text: string }>({ type: '', text: '' });
const keyInput = ref<FieldHandle | null>(null);
const endInput = ref<FieldHandle | null>(null);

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

const showTimePicker = computed({
  get: () => activeTime.value !== null,
  set: (value: boolean) => {
    if (!value) activeTime.value = null;
  },
});
const pickerTitle = computed(() => (activeTime.value === 'end' ? '选择结束时间' : '选择开始时间'));
const statusIcon = computed(() => {
  if (status.type === 'ok') return 'passed';
  if (status.type === 'error') return 'warning-o';
  return 'info-o';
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
  else if (rangeError.value) endInput.value?.focus();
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

function openTimePicker(field: TimeField): void {
  const [hour = '18', minute = '00'] = (form[field] || '18:00').split(':');
  pickerValue.value = [hour.padStart(2, '0'), minute.padStart(2, '0')];
  activeTime.value = field;
}

function confirmTimePicker({ selectedValues }: TimePickerConfirm): void {
  if (!activeTime.value) return;
  form[activeTime.value] = selectedValues.slice(0, 2).join(':');
  touched.range = true;
  activeTime.value = null;
}

function toggleVenue(key: string): void {
  const index = form.venues.indexOf(key);
  if (index >= 0) form.venues.splice(index, 1);
  else form.venues.push(key);
  touched.venues = true;
}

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

async function setEnabled(value: boolean): Promise<void> {
  if (submitting.value || value === form.enabled) return;
  const previous = form.enabled;
  form.enabled = value;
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
  try {
    await showConfirmDialog({
      title: '删除订阅',
      message: '删除后服务端不再保存你的 SendKey，也不再推送提醒。',
      showCancelButton: true,
      cancelButtonText: '再想想',
      confirmButtonText: '确认删除',
      confirmButtonColor: '#a3302a',
    });
  } catch {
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
      <div class="hero-note">
        <van-tag
          round
          plain
          class="env-tag"
          :class="isTestEnv ? 'is-test' : 'is-prod'"
          :color="isTestEnv ? '#ffd8a8' : '#d7f26a'"
          :text-color="isTestEnv ? '#ffd8a8' : '#d7f26a'"
        >
          <i class="env-dot" aria-hidden="true" />
          <span>{{ envLabel }}</span>
        </van-tag>
        <span>无需安装软件、无需运行脚本 · 每天北京时间 12:00 放新一天排期</span>
      </div>
    </header>

    <main class="main">
      <van-notice-bar
        v-if="status.text"
        class="status-bar"
        :class="`is-${status.type || 'neutral'}`"
        :left-icon="statusIcon"
        :text="status.text"
        :wrapable="true"
        :scrollable="false"
        :role="status.type === 'error' ? 'alert' : 'status'"
        aria-live="polite"
      />

      <section v-if="loading" class="card loading-card" aria-live="polite">
        <van-loading size="1.5rem" vertical>正在读取订阅…</van-loading>
      </section>

      <section v-else-if="status.type === 'error' && creds && !sub" class="card">
        <h2 class="card-title">暂时无法读取订阅</h2>
        <p class="card-desc">服务端连接失败，或管理凭证已失效。可以重试，也可以用同一个 SendKey 重新订阅。</p>
        <van-button type="primary" block round @click="loadSubscription">重试</van-button>
      </section>

      <template v-if="!loading">
        <section v-if="!subscribed" class="card" aria-labelledby="register-title">
          <h2 id="register-title" class="card-title">第一步 · 获取 SendKey</h2>
          <p class="card-desc">
            提醒通过 Server酱 推送到微信，需要你自己的 SendKey（免费，每天 5 条）。
            在它的页面用微信扫码登录，复制 <code>SCT</code> 开头的 SendKey 即可。
          </p>
          <van-button tag="a" :href="REF_URL" target="_blank" rel="noopener" type="primary" block round>
            去获取 SendKey
          </van-button>
          <p v-if="inWechat" class="hint hint-warn">若在微信内无法打开，请点右上角「…」→「在浏览器中打开」。</p>
          <p class="hint">注意：Server酱³ App 的 <code>sctp</code> 开头 AppKey 不适用于本工具。</p>
        </section>

        <section class="section" aria-labelledby="config-title">
          <div class="section-head">
            <h2 id="config-title" class="section-title">{{ subscribed ? '管理订阅' : '第二步 · 配置提醒' }}</h2>
            <van-tag v-if="sub" class="sub-tag" plain round type="primary">
              {{ sub.enabled ? '已启用' : '已暂停' }} · {{ sub.hint }}
            </van-tag>
          </div>

          <van-form @submit="submit">
            <van-cell-group inset>
              <template v-if="sub">
                <van-cell title="订阅编号" :value="sub.id" value-class="cell-value-mono" />
                <van-cell title="今日已推送" :value="`${sub.pushCountToday} 条`" />
                <van-cell title="最近推送" :value="lastPushText" />
                <van-cell
                  v-if="isTestEnv"
                  title="环境"
                  value="测试环境 · 自动推送不会真实发出"
                  value-class="cell-value-wrap"
                />
              </template>

              <van-field
                ref="keyInput"
                v-model="form.sendKey"
                label="SendKey"
                :type="showKey ? 'text' : 'password'"
                :placeholder="subscribed ? '留空则不修改' : 'SCT 开头的 SendKey'"
                :error-message="showKeyError ? keyError : ''"
                :border="false"
                autocomplete="off"
                autocapitalize="off"
                :spellcheck="false"
                @blur="touched.sendKey = true"
                @update:model-value="touched.sendKey = true"
              >
                <template #button>
                  <van-button
                    size="small"
                    plain
                    type="primary"
                    :aria-label="showKey ? '隐藏 SendKey' : '显示 SendKey'"
                    @click="showKey = !showKey"
                  >
                    {{ showKey ? '隐藏' : '显示' }}
                  </van-button>
                </template>
              </van-field>
              <p class="field-help">
                {{ subscribed ? '服务端只保存密文；换设备时用同一个 SendKey 重新提交即可找回订阅' : '提交后加密存入本站数据库，仅用于给你推送提醒' }}
              </p>

              <van-field
                label="开始时间"
                :model-value="form.start"
                readonly
                is-link
                @click="openTimePicker('start')"
              />
              <van-field
                ref="endInput"
                label="结束时间"
                :model-value="form.end"
                readonly
                is-link
                :error-message="showRangeError ? rangeError : ''"
                @click="openTimePicker('end')"
              />

              <van-cell title="监控场馆" />
              <van-checkbox-group v-model="form.venues" @change="touched.venues = true">
                <van-cell
                  v-for="venue in VENUE_OPTIONS"
                  :key="venue.key"
                  clickable
                  @click="toggleVenue(venue.key)"
                >
                  <template #title>
                    <span class="venue-name">{{ venue.label }}</span>
                    <span class="venue-hint">{{ venue.hint }}</span>
                  </template>
                  <template #right-icon>
                    <van-checkbox :name="venue.key" :aria-label="venue.label" @click.stop />
                  </template>
                </van-cell>
              </van-checkbox-group>
              <p v-if="showVenuesError" class="group-error">{{ venuesError }}</p>

              <van-cell v-if="sub" title="自动推送" label="暂停后保留订阅，不再推送提醒" center>
                <template #right-icon>
                  <van-switch
                    :model-value="form.enabled"
                    :loading="submitting"
                    size="1.25rem"
                    aria-label="自动推送"
                    @update:model-value="setEnabled"
                  />
                </template>
              </van-cell>
            </van-cell-group>

            <div v-if="!subscribed" class="consent-block">
              <van-checkbox
                v-model="form.consent"
                class="consent-checkbox"
                shape="square"
                icon-size="1.125rem"
                @change="touched.consent = true"
              >
                <span class="consent-text">
                  我同意本站加密存储我的 SendKey，仅用于定时检查场地空位并向我推送微信提醒；
                  我理解可以随时在下方删除订阅。
                </span>
              </van-checkbox>
              <p v-if="showConsentError" class="consent-error">{{ consentError }}</p>
            </div>

            <div class="actions">
              <van-button type="primary" block round native-type="submit" :loading="submitting" loading-text="处理中…">
                {{ subscribed ? '保存修改' : '开启自动提醒' }}
              </van-button>
              <van-button plain block round type="primary" :loading="testing" loading-text="发送中…" @click="testPush">
                发送测试推送
              </van-button>
              <van-button v-if="subscribed" plain block round type="danger" @click="removeSubscription">
                删除订阅
              </van-button>
            </div>
          </van-form>

          <van-popup v-model:show="showTimePicker" position="bottom" round safe-area-inset-bottom>
            <van-time-picker
              v-model="pickerValue"
              :title="pickerTitle"
              :columns-type="['hour', 'minute']"
              @confirm="confirmTimePicker"
              @cancel="showTimePicker = false"
            />
          </van-popup>
        </section>

        <section class="section" aria-label="工作原理与隐私">
          <van-collapse v-model="activeAbout" :border="false" class="about-collapse">
            <van-collapse-item title="工作原理与隐私" name="about">
              <ul class="about-list">
                <li>本站服务端定时检查场地排期，发现符合你条件的可订场次后推送到你的微信，<strong>你不需要运行任何脚本或安装软件</strong>。</li>
                <li>SendKey 使用 AES-GCM 加密后存入数据库；管理凭证只存哈希，接口不会返回你的 SendKey。</li>
                <li>换设备或清除浏览器数据后，用同一个 SendKey 重新提交即可找回并管理订阅。</li>
                <li>每天最多推送 4 条，避免占满 Server酱 免费版 5 条/天的额度。</li>
                <li>测试环境与生产环境使用完全独立的数据库；测试环境不会真实发出自动推送。</li>
                <li>本页是第三方工具，不是 Server酱 官方网站。</li>
              </ul>
            </van-collapse-item>
          </van-collapse>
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

.env-tag {
  gap: 0.3125rem;
  margin-right: 0.5rem;
  padding: 0.125rem 0.5rem 0.125rem 0.4375rem;
  font-size: 0.6875rem;
  font-weight: 600;
  line-height: 1.5;
  letter-spacing: 0.02em;
  vertical-align: 0.0625rem;
}

.env-tag.is-test {
  background: rgba(255, 216, 168, 0.14);
}

.env-tag.is-prod {
  background: rgba(215, 242, 106, 0.14);
}

.env-dot {
  width: 0.3125rem;
  height: 0.3125rem;
  flex: none;
  border-radius: 50%;
  background: currentColor;
  box-shadow: 0 0 0 0.1875rem rgba(255, 255, 255, 0.14);
}

.main {
  display: grid;
  gap: 1rem;
  padding: 1rem 0 0;
}

.card {
  min-width: 0;
  margin: 0 0.875rem;
  padding: 1.125rem 1rem;
  border: 0.0625rem solid var(--line, #e6ede7);
  border-radius: 1.125rem;
  background: var(--card, #fff);
  box-shadow: 0 0.375rem 1.375rem rgba(12, 55, 39, 0.05);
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

.section {
  min-width: 0;
}

.section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  margin: 0 0.875rem 0.5rem;
}

.section-title {
  margin: 0;
  font-size: 1rem;
  font-weight: 700;
  color: var(--green-900, #083124);
}

.sub-tag {
  max-width: 100%;
  height: auto;
  padding: 0.1875rem 0.5rem;
  line-height: 1.5;
  white-space: normal;
}

.status-bar {
  margin: 0 0.875rem;
  border-radius: 0.625rem;
  font-size: 0.8125rem;
}

.status-bar.is-ok {
  background: #edf6ec;
  color: #145a3c;
}

.status-bar.is-error {
  background: #fdf1f0;
  color: #8f2b25;
}

.status-bar.is-neutral {
  background: #f1f5f2;
  color: var(--muted, #6d8175);
}

.loading-card {
  display: grid;
  place-items: center;
  min-height: 8rem;
}

.van-cell-group--inset {
  box-shadow: 0 0.375rem 1.375rem rgba(12, 55, 39, 0.05);
}

.field-help {
  margin: 0;
  padding: 0 0.875rem 0.75rem;
  border-bottom: 1px solid var(--van-border-color, #e6ede7);
  font-size: 0.75rem;
  line-height: 1.6;
  color: var(--muted, #6d8175);
  overflow-wrap: anywhere;
}

.group-error {
  margin: 0;
  padding: 0.375rem 0.875rem 0.75rem;
  font-size: 0.75rem;
  line-height: 1.6;
  color: var(--van-danger-color, #a3302a);
}

.venue-name {
  display: block;
  font-size: 0.875rem;
  color: var(--text, #12241c);
}

.venue-hint {
  display: block;
  margin-top: 0.125rem;
  font-size: 0.6875rem;
  color: var(--muted, #6d8175);
}

.consent-block {
  margin: 0.75rem 0.875rem 0;
}

.consent-checkbox {
  align-items: flex-start;
}

.consent-checkbox :deep(.van-checkbox__icon) {
  margin-top: 0.1875rem;
}

.consent-text {
  font-size: 0.75rem;
  line-height: 1.7;
  color: var(--muted, #6d8175);
}

.consent-error {
  margin: 0.375rem 0 0;
  font-size: 0.75rem;
  line-height: 1.6;
  color: var(--van-danger-color, #a3302a);
}

.actions {
  display: grid;
  gap: 0.625rem;
  margin: 0.875rem 0.875rem 0;
}

.about-collapse {
  margin: 0 0.875rem;
  border: 0.0625rem solid var(--line, #e6ede7);
  border-radius: 0.875rem;
  overflow: hidden;
  background: #fff;
}

.about-list {
  margin: 0;
  padding-left: 1.125rem;
  list-style: disc;
  font-size: 0.75rem;
  line-height: 1.85;
  color: var(--muted, #6d8175);
}

.about-list li {
  overflow-wrap: anywhere;
}

:deep(.cell-value-wrap) {
  overflow-wrap: anywhere;
}

:deep(.cell-value-mono) {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.75rem;
  overflow-wrap: anywhere;
}

.van-button:focus-visible,
.van-checkbox:focus-visible,
.van-switch:focus-visible,
:deep(.van-field__control:focus-visible) {
  outline: 0.1875rem solid #79b8ff;
  outline-offset: 0.125rem;
}

@media (max-width: 360px) {
  .card {
    padding: 1rem 0.8125rem;
  }

  .hero {
    padding-left: 1rem;
    padding-right: 1rem;
  }
}
</style>
