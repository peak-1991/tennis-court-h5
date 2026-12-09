/* Server酱 Turbo 推送（Workers fetch） */

const ENDPOINT = 'https://sctapi.ftqq.com';

export interface PushOptions {
  title: string;
  desp?: string;
}

export interface ServerChanResponse {
  code?: number;
  message?: string;
  [key: string]: unknown;
}

export async function pushToWechat(sendKey: string, { title, desp = '' }: PushOptions): Promise<ServerChanResponse> {
  if (!sendKey) throw new Error('缺少 SendKey');
  if (!title || title.includes('\n')) throw new Error('标题不能为空或含换行');

  const res = await fetch(`${ENDPOINT}/${encodeURIComponent(sendKey)}.send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ title, desp }),
  });

  let json: ServerChanResponse;
  try {
    json = (await res.json()) as ServerChanResponse;
  } catch {
    throw new Error('Server酱返回异常，可能触发频率限制');
  }

  /* HTTP 200 不代表成功，必须判业务码 */
  if (!res.ok || json.code !== 0) {
    throw new Error(json.message || `Server酱 HTTP ${res.status}`);
  }
  return json;
}
