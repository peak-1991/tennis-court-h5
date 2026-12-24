/* 没有前端页面：根路径只返回服务状态，方便检查部署与定时任务是否正常 */
export const dynamic = 'force-dynamic';

export function GET(): Response {
  return Response.json({ ok: true, service: 'tennis-court-alerts' });
}
