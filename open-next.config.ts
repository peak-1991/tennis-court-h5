import { defineCloudflareConfig } from '@opennextjs/cloudflare';

/* 没有页面缓存 / ISR：使用默认的 dummy 缓存，不需要 R2 / Durable Object 绑定 */
export default defineCloudflareConfig({});
