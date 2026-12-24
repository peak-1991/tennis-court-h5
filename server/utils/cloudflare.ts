/*
 * 读取 Cloudflare 绑定（D1、vars、secrets）。
 *
 * Next.js 侧的定时任务入口（worker.ts 的 scheduled）会把 Cloudflare 传入的 env
 * 直接交给 runScheduler；env 缺失时由 bindingsFromTask 兜底，
 * 兼容 context.cloudflare.env 或全局 __env__ 两种载体。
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
