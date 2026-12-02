import forge from 'node-forge';

/**
 * Cloudflare Pages Function: GET /api/venues
 * 实时抓取两个场馆未来 4 天的排期，解密后聚合返回。
 */

const API_BASE = 'https://api3.dongxinwl.cn';

/* PKCS#1 私钥（由站点前端 bundle 中的片段拼出并转换），可用环境变量覆盖 */
const FALLBACK_PKCS1 =
  'MIICXQIBAAKBgQDYM45HOibWgNg8YmprFihh+2BAk6PuxSN5Ab1nuOoc0wkbAyy1aYn+jD7WctfRJH7mxHqjuRkO0BLX3R28D40DX7o68G7R6JnLlak5puK3a+chPcAEbF9Ne5ym74npXXRoKsiYX1WFMk51tjKQFiLsdX2ondYHhjY3N6GVS7Oc0wIDAQABAoGBALblPlpxDkPt8X97vgzjTLw+3FkkzMyDxxNp7mHdY2eI+633TI4XPx6wY8QkmQAbQKNV2W3Bezo1uYsVSj86ZI3E3MSV0Mcc6BcN520nCdLNv/A+lBZka6Skz6tPm2zEYXyAPzCIzZlPp66P/OA+EYlAxhW8iCS4TM/xFnFE4nCxAkEA8z4aaFTE9v1+nWn0auZn06YNCh3nFBOnJEwjGdvTlCq7let3BoL91uPEKOrZtRqL3gnsMweP53OFSlwMBTqXqwJBAOOKYkhPHF9UxoMbjusn7vFYimJ/48MW4WR36A+zTRm4HwX8OcThiP/waCAlyVMx7cxw8wQ88eY5M91GVolUx3kCQFZ01nIK309i3qQYyvVMG89QkAXuhvnN2nS+UyOXzOY3IiGxZcb8vDirEEfy4ZrLardrE3c30uBTYScC/IrHPq0CQQCTwV/y7pRQ/17s8i9LWqIZzNIIBl4jaC8yq35g+6C8a8iRfWkSBRaOhFFJVuA2Cv0NPedAwEagplKchLla8leZAkBgGR0MFbCVTKyuOmeyipBk9xDOiDxR4thoYtrxVaUs6GVLFsRZUSt/06qodFERG1c2Vmh1XTlvjikcnUHncm0g';

const VENUES = [
  {
    id: 100026001001,
    key: 'binjiang',
    name: '滨江体育公园小球项目（万江）',
    short: '滨江体育公园',
    bookUrl: 'https://mp-sport.dongxinwl.cn/book?projectId=1&stId=100026001001',
  },
  {
    id: 100026001004,
    key: 'tennis-center',
    name: '网球中心（东城区八一路）',
    short: '网球中心',
    bookUrl: 'https://mp-sport.dongxinwl.cn/book?projectId=1&stId=100026001004',
  },
];

let privateKey = null;

function getPrivateKey(env) {
  if (privateKey) return privateKey;

  const base64 = ((env && env.DONGXIN_PRIVATE_KEY) || FALLBACK_PKCS1).replace(/\s+/g, '');
  const pem = `-----BEGIN RSA PRIVATE KEY-----\n${base64.match(/.{1,64}/g).join('\n')}\n-----END RSA PRIVATE KEY-----`;
  privateKey = forge.pki.privateKeyFromPem(pem);
  return privateKey;
}

function decryptPayload(enData, enKey, env) {
  const key = getPrivateKey(env);
  const aesKey = key.decrypt(forge.util.decode64(enKey), 'RSAES-PKCS1-V1_5');

  const decipher = forge.cipher.createDecipher('AES-ECB', aesKey);
  decipher.start();
  decipher.update(forge.util.createBuffer(forge.util.decode64(enData)));

  if (!decipher.finish()) throw new Error('排期数据解密失败');
  return JSON.parse(decipher.output.toString());
}

/* 以北京时间生成未来 count 天 */
function buildDates(count) {
  const shanghai = new Date(Date.now() + 8 * 60 * 60 * 1000);
  const base = Date.UTC(shanghai.getUTCFullYear(), shanghai.getUTCMonth(), shanghai.getUTCDate());

  return Array.from({ length: count }, (_, index) =>
    new Date(base + index * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  );
}

async function fetchVenueInfo(stId) {
  const res = await fetch(`${API_BASE}/api-app/anon/h5Index/athlete?topId=${stId}`, {
    headers: {
      Accept: 'application/json, text/plain, */*',
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    },
  });
  const json = await res.json();
  if (json.code !== 0) throw new Error(json.msg || '场馆信息获取失败');

  const stadium = (json.data && json.data.stadiumList && json.data.stadiumList[0]) || {};
  return {
    name: stadium.stName || '',
    address: stadium.address || '',
    openTime: stadium.startTime || '',
    closeTime: stadium.endTime || '',
  };
}

async function fetchSchedule(stId, date, env) {
  const res = await fetch(`${API_BASE}/api-app/anon/book/field/list`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      Origin: 'https://mp-sport.dongxinwl.cn',
      Referer: 'https://mp-sport.dongxinwl.cn/',
    },
    body: JSON.stringify({ stId, projectId: 1, scheduleDate: date }),
  });
  const json = await res.json();
  if (json.code !== 0) throw new Error(json.msg || '排期获取失败');
  if (!json.enData || !json.enKey) throw new Error('接口未返回排期数据');

  return decryptPayload(json.enData, json.enKey, env);
}

function normalizeCourts(raw) {
  return (raw.fieldList || []).map((field) => ({
    id: field.fieldId,
    name: field.fieldName,
    step: field.step || raw.step || 30,
    slots: (field.timeList || []).map((slot) => {
      const status = Number(slot.fieldStatus);
      return {
        start: slot.startTime,
        end: slot.endTime,
        price: Number(slot.price) || 0,
        status: status === 1 ? 'free' : status === 2 ? 'booked' : 'closed',
      };
    }),
  }));
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      ...extraHeaders,
    },
  });
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const dateParam = url.searchParams.get('date') || '';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(dateParam) ? dateParam : buildDates(1)[0];

  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(`${url.origin}/api/venues?date=${date}`, { method: 'GET' });

  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  try {
    const venues = await Promise.all(
      VENUES.map(async (venue) => {
        const [info, raw] = await Promise.all([
          fetchVenueInfo(venue.id).catch((err) => {
            console.error('[venues] info failed', venue.id, err && err.message);
            return null;
          }),
          fetchSchedule(venue.id, date, env).catch((err) => {
            console.error('[venues] schedule failed', venue.id, date, err && err.message);
            return null;
          }),
        ]);

        const schedules = {};
        if (raw) {
          schedules[date] = {
            date: raw.scheduleDate || date,
            openTime: raw.startTime || (info && info.openTime) || '',
            closeTime: raw.endTime || (info && info.closeTime) || '',
            step: raw.step || 30,
            courts: normalizeCourts(raw),
          };
        }

        return {
          id: venue.id,
          key: venue.key,
          name: venue.name,
          short: venue.short,
          address: info ? info.address : '',
          openTime: info ? info.openTime : '',
          closeTime: info ? info.closeTime : '',
          bookUrl: venue.bookUrl,
          schedules,
        };
      })
    );

    if (venues.every((venue) => Object.keys(venue.schedules).length === 0)) {
      throw new Error('上游排期暂不可用');
    }

    const payload = { generatedAt: new Date().toISOString(), dates: [date], venues };
    const response = jsonResponse(payload, 200, { 'Cache-Control': 'public, max-age=120' });

    if (cache) context.waitUntil(cache.put(cacheKey, response.clone()));
    return response;
  } catch (err) {
    return jsonResponse({ error: err.message || '排期数据获取失败' }, 502);
  }
}
