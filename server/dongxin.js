import crypto from 'node:crypto';
import https from 'node:https';

/**
 * 东信网络（api3.dongxinwl.cn）场馆数据接入
 *
 * 该站点的匿名接口会返回 RSA + AES 加密的载荷：
 *   - enKey：用站点公钥加密的 32 位随机 AES 密钥
 *   - enData：用该密钥做 AES-256-ECB/PKCS7 加密的业务数据
 * 解密私钥由站点前端 bundle 中的 sys_icon_* 配置片段拼接而来，
 * 仅用于读取公开的场地排期。
 */

const API_BASE = 'https://api3.dongxinwl.cn';

const KEY_PIECES = [
  'TUlJQ2R3SUJBREFOQmdrcWhraUc5dzBCQVFFRkFBU0NBbUV3Z2dKZEFnRUFBb0dCQU5nemprYzZK',
  'dGFBMkR4aWFtc1dLR0g3WUVDVG8rN0ZJM2tCdldlNDZoelRDUnNETExWcGlmNk1QdFp5MTlFa2Z1YkVlcU81R1E3UUV0ZmRIYndQalFOZnVqcndidEhvbWN1VnFUbW00cmQ=',
  'cjV5RTl3QVJzWDAxN25LYnZpZWxkZEdncXlKaGZWWVV5VG5XMk1wQVdJdXgxZmFpZDFnZUdOamMzb1pWTHM1elRBZ01CQUFFQ2dZRUF0',
  'dVUrV25FT1ErM3hmM3UrRE9OTXZEN2NXU1RNeklQSEUybnVZZDFqWjRqN3JmZE1qaGMvSHJCanhDU1pBQnRBbzFYWmJjRjdPalc1aXhWS1B6cGtqY1RjeEo=',
  'WFF4eHpvRnczbmJTY0owczIvOEQ2VUZtUnJwS1RQcTArYmJNUmhmSUEvTUlqTm1VK25yby84NEQ0UmlVREdGYnlJSkxoTXovRVdjVVRpY0xFQ1FRRHpQaHBvVk1UMi9YNmRhZlJxNW1mVHBnMEtIZWNVRTZjaw==',
  'VENNWjI5T1VLcnVWNjNjR2d2M1c0OFFvNnRtMUdvdmVDZXd6QjQvbmM0VktYQXdGT3BlckFrRUE0NHBpU0U4Y1gxVEdneHVPNnlmdTg=',
  'VmlLWW4vand4YmhaSGZvRDdOTkdiZ2ZCZnc1eE9HSS8vQm9JQ1hKVXpIdHpIRHpCRHp4NWprejNVWldpVlRIZVFKQVZuVFdjZ3JmVDJMZXBCaks5VXdieg==',
  'MUNRQmU2RytjM2FkTDVUSTVmTTVqY2lJYkZseHZ5OE9Lc1FSL0xobXN0cXQyc1RkemZTNEZOaEp3TDhpc2MrclFKQkFKUEJYL0x1bEZEL1h1enlMMHRhb2huTTBnZ0dYaU5vTHpL',
  'cmZtRDdvTHhyeUpGOWFSSUZGbzZFVVVsVzREWUsvUTA5NTBEQVJxQ21VcHlFdVZyeVY1a0NRR0FaSFF3VnNKVk1y',
  'SzQ2WjdLS2tHVDNFTTZJUEZIaTJHaGkydkZWcFN6b1pVc1d4RmxSSzMvVHFxaDBVUkViVnpaV2FIVmRPVytPS1J5ZFFlZHliU0E9',
];

const FALLBACK_KEY_B64 = KEY_PIECES.map((piece) => Buffer.from(piece, 'base64').toString('utf8')).join('');
/* 可用 DONGXIN_PRIVATE_KEY 环境变量覆盖（GitHub Actions 中配置为 Secret） */
export const PRIVATE_KEY_B64 = (process.env.DONGXIN_PRIVATE_KEY || FALLBACK_KEY_B64).replace(/\s+/g, '');
const PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----\n${PRIVATE_KEY_B64.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----\n`;

/**
 * 订场页 /book 的路由带 meta.permission，加载时会调用需要 Bearer token 的
 * api-app/book/field/list；token 存在站点自己的 localStorage 里，只能由它的
 * 微信授权入口写入。直接深链 /book 会因无 token 或 token 过期一直弹
 * 「授权已过期」，且 /logout 缺少 topId 时不会重新授权。
 * 因此统一跳授权入口：微信内完成授权后落到站点首页，由用户进入「场地预订」。
 * 注意：授权入口的 redirectCode 只映射 order/ticket/appo/card 等页面，不支持 book，
 * 所以无法在授权后自动回到带日期的订场页。
 *
 * topId 必须用场馆组 spId（如 100026001000），不能用场馆 stId：
 * 微信授权配置挂在 spId 这一层，用 stId 会在回调时返回「配置错误，请联系管理员！」。
 */
const AUTH_ENTRY = 'https://api3.dongxinwl.cn/api-uaa/social/weixin/login';

function authEntryUrl(spId) {
  return `${AUTH_ENTRY}?clientId=h5Athlete&topId=${spId}&redirectCode=0`;
}

export const VENUES = [
  {
    id: 100026001001,
    spId: 100026001000,
    key: 'binjiang',
    name: '滨江体育公园小球项目（万江）',
    short: '滨江体育公园',
    bookUrl: authEntryUrl(100026001000),
  },
  {
    id: 100026001004,
    spId: 100026001000,
    key: 'tennis-center',
    name: '网球中心（东城区八一路）',
    short: '网球中心',
    bookUrl: authEntryUrl(100026001000),
  },
];

export function isKnownVenue(id) {
  return VENUES.some((venue) => venue.id === Number(id));
}

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: options.method || 'GET',
        timeout: 20000,
        // 站点证书链在部分环境下不完整，这里仅信任该固定域名的公开数据
        rejectUnauthorized: false,
        headers: {
          'Content-Type': 'application/json;charset=utf-8',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
          ...(options.headers || {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve(JSON.parse(text));
          } catch (err) {
            reject(new Error(`接口返回非 JSON：${text.slice(0, 120)}`));
          }
        });
      }
    );

    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function decryptPayload(enData, enKey) {
  const keyBuffer = crypto.privateDecrypt(
    { key: PRIVATE_KEY, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(enKey, 'base64')
  );
  const aesKey = keyBuffer.toString('utf8');

  const decipher = crypto.createDecipheriv('aes-256-ecb', Buffer.from(aesKey, 'utf8'), null);
  const plain = Buffer.concat([decipher.update(Buffer.from(enData, 'base64')), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

const cache = new Map();
const INFO_TTL = 10 * 60 * 1000;
const SCHEDULE_TTL = 60 * 1000;

function cached(key, ttl, loader) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.time < ttl) return Promise.resolve(hit.value);

  return loader().then((value) => {
    cache.set(key, { time: Date.now(), value });
    return value;
  });
}

async function fetchVenueInfo(stId) {
  const json = await request(`${API_BASE}/api-app/anon/h5Index/athlete?topId=${stId}`);
  if (json.code !== 0) throw new Error(json.msg || '场馆信息获取失败');

  const stadium = (json.data && json.data.stadiumList && json.data.stadiumList[0]) || {};
  return {
    id: Number(stId),
    name: stadium.stName || '',
    address: stadium.address || '',
    openTime: stadium.startTime || '',
    closeTime: stadium.endTime || '',
    facilities: stadium.facilitiesNames || '',
  };
}

async function fetchFieldList(stId, date) {
  const body = JSON.stringify({ stId: Number(stId), projectId: 1, scheduleDate: date });
  const json = await request(`${API_BASE}/api-app/anon/book/field/list`, { method: 'POST', body });

  if (json.code !== 0) throw new Error(json.msg || '排期获取失败');
  if (!json.enData || !json.enKey) throw new Error('接口未返回排期数据');
  return decryptPayload(json.enData, json.enKey);
}

function normalizeSlotStatus(fieldStatus) {
  if (Number(fieldStatus) === 1) return 'free';
  if (Number(fieldStatus) === 2) return 'booked';
  return 'closed';
}

export function getVenueInfo(stId) {
  return cached(`info:${stId}`, INFO_TTL, () => fetchVenueInfo(stId));
}

export function getSchedule(stId, date) {
  return cached(`schedule:${stId}:${date}`, SCHEDULE_TTL, async () => {
    const info = await getVenueInfo(stId);
    const raw = await fetchFieldList(stId, date);

    const courts = (raw.fieldList || []).map((field) => ({
      id: field.fieldId,
      name: field.fieldName,
      step: field.step || raw.step || 30,
      slots: (field.timeList || []).map((slot) => ({
        start: slot.startTime,
        end: slot.endTime,
        price: Number(slot.price) || 0,
        status: normalizeSlotStatus(slot.fieldStatus),
      })),
    }));

    return {
      venue: info,
      date: raw.scheduleDate || date,
      serverTime: raw.serverTime || '',
      openTime: raw.startTime || info.openTime,
      closeTime: raw.endTime || info.closeTime,
      step: raw.step || 30,
      courts,
      updatedAt: new Date().toISOString(),
    };
  });
}

export function getVenueList() {
  return Promise.all(
    VENUES.map(async (venue) => {
      try {
        const info = await getVenueInfo(venue.id);
        return { ...venue, ...info, name: venue.name, courtCountHint: null };
      } catch (err) {
        return { ...venue, address: '', openTime: '', closeTime: '' };
      }
    })
  );
}
