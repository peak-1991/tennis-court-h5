import { envName } from '../utils/cloudflare';
import { getEnv } from '../utils/subscription';

/* GET /api/meta —— 返回当前部署环境名，供界面区分测试/生产，不含任何敏感信息 */
export default defineEventHandler((event) => ({ env: envName(getEnv(event)) }));
