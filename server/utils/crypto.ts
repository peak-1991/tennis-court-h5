/* 加密与哈希工具（只用 Workers 原生 Web Crypto） */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface EncryptedSecret {
  ciphertext: string;
  iv: string;
}

function bytesToBase64(bytes: Uint8Array<ArrayBuffer>): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/* TS 6 要求传给 Web Crypto 的 TypedArray 明确基于 ArrayBuffer */
function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function base64Url(bytes: Uint8Array<ArrayBuffer>): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomToken(byteLength = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function maskKey(key: string): string {
  if (!key) return '';
  return key.length <= 12 ? '••••••••' : `${key.slice(0, 6)}••••••••${key.slice(-4)}`;
}

async function importAesKey(secretBase64: string): Promise<CryptoKey> {
  const raw = base64ToBytes((secretBase64 || '').trim());
  if (raw.length !== 32) throw new Error('SENDKEY_ENC_KEY 必须是 32 字节的 base64');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptSecret(plaintext: string, secretBase64: string): Promise<EncryptedSecret> {
  const key = await importAesKey(secretBase64);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plaintext));
  return { ciphertext: bytesToBase64(new Uint8Array(cipher)), iv: bytesToBase64(iv) };
}

export async function decryptSecret(ciphertext: string, iv: string, secretBase64: string): Promise<string> {
  const key = await importAesKey(secretBase64);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(iv) },
    key,
    base64ToBytes(ciphertext)
  );
  return decoder.decode(plain);
}
