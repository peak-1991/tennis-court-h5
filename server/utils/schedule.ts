/**
 * 场馆排期抓取与解密（Workers 原生 Web Crypto，无第三方加密依赖）。
 * RSA 部分是纯 BigInt 实现；AES-256-ECB 用 AES-CBC 构造合法 padding 块等价实现。
 */
import type { CloudflareEnv, Court, Slot, Venue } from '../../shared/types';

const API_BASE = 'https://api3.dongxinwl.cn';

/* PKCS#1 私钥（由站点前端 bundle 中的片段拼出并转换），可用环境变量覆盖 */
const FALLBACK_PKCS1 =
  'MIICXQIBAAKBgQDYM45HOibWgNg8YmprFihh+2BAk6PuxSN5Ab1nuOoc0wkbAyy1aYn+jD7WctfRJH7mxHqjuRkO0BLX3R28D40DX7o68G7R6JnLlak5puK3a+chPcAEbF9Ne5ym74npXXRoKsiYX1WFMk51tjKQFiLsdX2ondYHhjY3N6GVS7Oc0wIDAQABAoGBALblPlpxDkPt8X97vgzjTLw+3FkkzMyDxxNp7mHdY2eI+633TI4XPx6wY8QkmQAbQKNV2W3Bezo1uYsVSj86ZI3E3MSV0Mcc6BcN520nCdLNv/A+lBZka6Skz6tPm2zEYXyAPzCIzZlPp66P/OA+EYlAxhW8iCS4TM/xFnFE4nCxAkEA8z4aaFTE9v1+nWn0auZn06YNCh3nFBOnJEwjGdvTlCq7let3BoL91uPEKOrZtRqL3gnsMweP53OFSlwMBTqXqwJBAOOKYkhPHF9UxoMbjusn7vFYimJ/48MW4WR36A+zTRm4HwX8OcThiP/waCAlyVMx7cxw8wQ88eY5M91GVolUx3kCQFZ01nIK309i3qQYyvVMG89QkAXuhvnN2nS+UyOXzOY3IiGxZcb8vDirEEfy4ZrLardrE3c30uBTYScC/IrHPq0CQQCTwV/y7pRQ/17s8i9LWqIZzNIIBl4jaC8yq35g+6C8a8iRfWkSBRaOhFFJVuA2Cv0NPedAwEagplKchLla8leZAkBgGR0MFbCVTKyuOmeyipBk9xDOiDxR4thoYtrxVaUs6GVLFsRZUSt/06qodFERG1c2Vmh1XTlvjikcnUHncm0g';

/*
 * 订场页 /book 需要 Bearer token，只能由站点的微信授权入口写入。
 * topId 必须用场馆组 spId，不能用场馆 stId。
 */
const AUTH_ENTRY = 'https://api3.dongxinwl.cn/api-uaa/social/weixin/login';

function authEntryUrl(spId: number): string {
  return `${AUTH_ENTRY}?clientId=h5Athlete&topId=${spId}&redirectCode=0`;
}

interface VenueInfo extends Venue {
  spId: number;
}

const VENUES: VenueInfo[] = [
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

/* ---------- 纯 BigInt RSA（PKCS#1 v1.5）解密 ---------- */

interface Tlv {
  start: number;
  len: number;
  next: number;
}

interface RsaKey {
  n: bigint;
  d: bigint;
}

const keyCache = new Map<string, RsaKey>();

function parsePkcs1(base64: string): RsaKey {
  const binary = atob(base64);
  const der = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) der[i] = binary.charCodeAt(i);

  function readTlv(offset: number): Tlv {
    let pos = offset + 1; // 跳过 tag
    let len = der[pos] ?? 0;
    pos += 1;

    if (len & 0x80) {
      const count = len & 0x7f;
      len = 0;
      for (let i = 0; i < count; i += 1) {
        len = (len << 8) | (der[pos] ?? 0);
        pos += 1;
      }
    }

    return { start: pos, len, next: pos + len };
  }

  const outer = readTlv(0);
  let offset = outer.start;

  const version = readTlv(offset);
  offset = version.next;

  const nTlv = readTlv(offset);
  offset = nTlv.next;

  const eTlv = readTlv(offset);
  offset = eTlv.next;

  const dTlv = readTlv(offset);

  const toBigInt = (tlv: Tlv): bigint => {
    let hex = '';
    for (let i = 0; i < tlv.len; i += 1) {
      hex += (der[tlv.start + i] ?? 0).toString(16).padStart(2, '0');
    }
    return BigInt(`0x${hex || '0'}`);
  };

  return { n: toBigInt(nTlv), d: toBigInt(dTlv) };
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  /* 用 BigInt() 而非 1n 字面量，兼容 Nitro 的 es2019 打包目标 */
  const ONE = BigInt(1);
  let result: bigint = ONE;
  let value: bigint = base % modulus;
  let exp: bigint = exponent;

  while (exp > BigInt(0)) {
    if ((exp & ONE) === ONE) result = (result * value) % modulus;
    value = (value * value) % modulus;
    exp >>= ONE;
  }

  return result;
}

function getRsaKey(base64: string): RsaKey {
  const cached = keyCache.get(base64);
  if (cached) return cached;

  const key = parsePkcs1(base64);
  keyCache.set(base64, key);
  return key;
}

function rsaDecrypt(enKey: string, base64: string): string {
  const { n, d } = getRsaKey(base64);
  const nBytes = Math.ceil(n.toString(16).length / 2);

  const binary = atob(enKey);
  let hex = '';
  for (let i = 0; i < binary.length; i += 1) {
    hex += binary.charCodeAt(i).toString(16).padStart(2, '0');
  }

  const message = modPow(BigInt(`0x${hex}`), d, n).toString(16).padStart(nBytes * 2, '0');
  const bytes: number[] = [];
  for (let i = 0; i < message.length; i += 2) {
    bytes.push(parseInt(message.slice(i, i + 2), 16));
  }

  if (bytes[0] !== 0 || bytes[1] !== 2) throw new Error('RSA 填充校验失败');

  let index = 2;
  while (index < bytes.length && bytes[index] !== 0) index += 1;

  return String.fromCharCode(...bytes.slice(index + 1));
}

/*
 * Web Crypto 没有 ECB，AES-CBC 还会自动做 PKCS#7 padding。
 * 做法：先用 CBC 加密造出一个「合法 padding 块」追加到密文末尾，
 * 再整段 CBC 解密（此时末尾块被当作 padding 去掉），
 * 最后逐块异或回前一个密文块，还原 ECB 明文；末尾的原始 padding 手动去除。
 */
async function aesEcbDecrypt(cipherBytes: Uint8Array, keyText: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(keyText),
    'AES-CBC',
    false,
    ['encrypt', 'decrypt']
  );

  const zeroIv = new Uint8Array(16);
  const lastBlock = cipherBytes.slice(cipherBytes.length - 16);
  const paddingBlock = new Uint8Array(16).fill(16);
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-CBC', iv: lastBlock }, key, paddingBlock)
  );

  const combined = new Uint8Array(cipherBytes.length + 16);
  combined.set(cipherBytes, 0);
  combined.set(encrypted.slice(0, 16), cipherBytes.length);

  const q = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: zeroIv }, key, combined));
  if (q.length !== cipherBytes.length) throw new Error('排期数据解密失败（长度异常）');

  const plain = new Uint8Array(cipherBytes.length);
  plain.set(q.subarray(0, 16), 0);
  for (let offset = 16; offset < cipherBytes.length; offset += 16) {
    for (let i = 0; i < 16; i += 1) {
      plain[offset + i] = (q[offset + i] ?? 0) ^ (cipherBytes[offset + i - 16] ?? 0);
    }
  }

  const padding = plain[plain.length - 1] ?? 0;
  if (padding < 1 || padding > 16) throw new Error('排期数据解密失败（padding 校验不通过）');
  return new TextDecoder().decode(plain.slice(0, plain.length - padding));
}

interface RawSlot {
  startTime: string;
  endTime: string;
  price?: number | string;
  fieldStatus?: number | string;
}

interface RawField {
  fieldId: number | string;
  fieldName: string;
  step?: number;
  timeList?: RawSlot[];
}

export interface ScheduleRaw {
  fieldList?: RawField[];
  step?: number;
  scheduleDate?: string;
  startTime?: string;
  endTime?: string;
  serverTime?: string;
  enData?: string;
  enKey?: string;
}

async function decryptPayload(enData: string, enKey: string, env?: CloudflareEnv): Promise<ScheduleRaw> {
  const base64 = (env?.DONGXIN_PRIVATE_KEY || FALLBACK_PKCS1).replace(/\s+/g, '');
  const aesKey = rsaDecrypt(enKey, base64);
  const cipherBytes = Uint8Array.from(atob(enData), (char) => char.charCodeAt(0));
  return JSON.parse(await aesEcbDecrypt(cipherBytes, aesKey)) as ScheduleRaw;
}

/* 以北京时间生成未来 count 天 */
function buildDates(count: number): string[] {
  const shanghai = new Date(Date.now() + 8 * 60 * 60 * 1000);
  const base = Date.UTC(shanghai.getUTCFullYear(), shanghai.getUTCMonth(), shanghai.getUTCDate());

  return Array.from({ length: count }, (_, index) =>
    new Date(base + index * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  );
}

interface ScheduleResponse extends ScheduleRaw {
  code: number;
  msg?: string;
}

async function fetchSchedule(stId: number, date: string, env?: CloudflareEnv): Promise<ScheduleRaw> {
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
  const json = (await res.json()) as ScheduleResponse;
  if (json.code !== 0) throw new Error(json.msg || '排期获取失败');
  if (!json.enData || !json.enKey) throw new Error('接口未返回排期数据');

  return decryptPayload(json.enData, json.enKey, env);
}

function normalizeCourts(raw: ScheduleRaw): Court[] {
  return (raw.fieldList || []).map((field) => ({
    id: field.fieldId,
    name: field.fieldName,
    step: field.step || raw.step || 30,
    slots: (field.timeList || []).map((slot): Slot => {
      const status = Number(slot.fieldStatus);
      const state: Slot['status'] = status === 1 ? 'free' : status === 2 ? 'booked' : 'closed';
      return {
        start: slot.startTime,
        end: slot.endTime,
        price: Number(slot.price) || 0,
        status: state,
      };
    }),
  }));
}

/* 供 server/utils/scheduler.ts 复用同一套排期抓取与解密逻辑 */
export { VENUES, buildDates, fetchSchedule, normalizeCourts };
