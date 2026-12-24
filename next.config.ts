import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';
import { initOpenNextCloudflareForDev } from '@opennextjs/cloudflare';

/* 固定 Turbopack 的仓库根目录，避免向上找到其它目录的 lockfile */
const projectRoot = path.dirname(fileURLToPath(import.meta.url));

const nextConfig: NextConfig = {
  /* Cloudflare Workers：只有健康检查与定时任务，不提供前端页面 */
  turbopack: { root: projectRoot },
};

export default nextConfig;

/* 让 `next dev` 读取 wrangler.jsonc 里的绑定（D1 本地副本），
   与 `wrangler dev` / `opennextjs-cloudflare preview` 保持一致 */
initOpenNextCloudflareForDev();
