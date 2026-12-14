/*
 * 读取 Cloudflare 绑定（D1、vars、secrets）。
 *
 * nitropack 2.14 的 cloudflare_module runtime 会：
 *  - 把 env 挂到 globalThis.__env__
 *  - 在 scheduled task 的 context.cloudflare.env 里传同一份 env
 * 定时任务优先用 hook 传进来的 env，缺失时由 bindingsFromTask 兜底。
 */
import type { CloudflareEnv } from '../../shared/types';

interface BindingsCarrier {
  cloudflare?: { env?: CloudflareEnv };
}

function globalEnv(): CloudflareEnv | undefined {
  return (globalThis as unknown as { __env__?: CloudflareEnv }).__env__;
}

function emptyEnv(): CloudflareEnv {
  return {} as unknown as CloudflareEnv;
}

export function bindingsFromTask(context: unknown): CloudflareEnv {
  const carrier = (context ?? {}) as BindingsCarrier;
  return carrier.cloudflare?.env ?? globalEnv() ?? emptyEnv();
}
