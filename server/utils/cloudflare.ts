/*
 * 读取 Cloudflare 绑定（D1、vars、secrets）。
 *
 * nitropack 2.14 的 cloudflare_module runtime 会：
 *  - 把 env 挂到 globalThis.__env__（fetch 与 scheduled 都会）
 *  - 在请求上下文里放 event.context.cloudflare.env / event.context._platform.cloudflare.env
 *  - 在 scheduled task 的 context.cloudflare.env 里传同一份 env
 * 多路径兜底，避免 Nitro v2 / v3 升级时绑定读取方式变化导致线上 500。
 */
import type { H3Event } from 'h3';
import type { CloudflareEnv } from '../../shared/types';

interface BindingsCarrier {
  cloudflare?: { env?: CloudflareEnv };
  _platform?: { cloudflare?: { env?: CloudflareEnv } };
  env?: CloudflareEnv;
}

function globalEnv(): CloudflareEnv | undefined {
  return (globalThis as unknown as { __env__?: CloudflareEnv }).__env__;
}

function emptyEnv(): CloudflareEnv {
  return {} as unknown as CloudflareEnv;
}

export function bindingsFromEvent(event: H3Event): CloudflareEnv {
  const context = (event as unknown as { context?: BindingsCarrier }).context ?? {};
  return (
    context.cloudflare?.env ??
    context._platform?.cloudflare?.env ??
    context.env ??
    globalEnv() ??
    emptyEnv()
  );
}

export function bindingsFromTask(context: unknown): CloudflareEnv {
  const carrier = (context ?? {}) as BindingsCarrier;
  return carrier.cloudflare?.env ?? globalEnv() ?? emptyEnv();
}

export function envName(env: CloudflareEnv | string | undefined): string {
  return typeof env === 'string' ? env : env?.ENV_NAME ?? 'local';
}
