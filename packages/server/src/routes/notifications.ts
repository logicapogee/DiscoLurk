import type { NotificationChannel, NotificationTestRequest } from '../contract';
import { HttpError } from '../hub';
import { listNotificationProviders, normalizeChannelPayload } from '../notifications';
import { notificationChannelSaveSchema, notificationTestSchema, parseBody } from '../schemas';
import type { Route } from '../server';
import { ok, type AppContext } from './context';

export function notificationRoutes(ctx: AppContext): Route[] {
  const publish = () => {
    const channels = ctx.notifications.listViews();
    ctx.hub.publish({ type: 'notifications', channels });
    return channels;
  };

  return [
    {
      method: 'GET',
      path: '/notifications/providers',
      handle: async () => ok(listNotificationProviders()),
    },
    {
      method: 'GET',
      path: '/notifications/channels',
      handle: async () => ok(ctx.notifications.listViews()),
    },
    {
      method: 'PUT',
      path: '/notifications/channels/:id',
      handle: async ({ params, body }) => {
        const parsed = parseBody(notificationChannelSaveSchema, body);
        if (parsed.id !== params.id) throw new HttpError(422, 'id-mismatch', `路径 id (${params.id}) 与渠道 id (${parsed.id}) 不一致`);
        if (ctx.notifications.isEnvOnly(parsed.id)) throw new HttpError(409, 'env-channel-readonly', `渠道 ${parsed.id} 来自环境变量，无法在界面中修改`);
        const normalized = normalizeChannelPayload(parsed.type, parsed.config, parsed.option);
        const channel: NotificationChannel = {
          id: parsed.id,
          name: parsed.name.trim(),
          type: parsed.type,
          enabled: parsed.enabled,
          triggers: parsed.triggers,
          config: normalized.config,
          ...(normalized.option ? { option: normalized.option } : {}),
        };
        await ctx.notificationStore.put(channel);
        return ok(publish());
      },
    },
    {
      method: 'DELETE',
      path: '/notifications/channels/:id',
      handle: async ({ params }) => {
        const id = params.id!;
        if (ctx.notifications.isEnvOnly(id)) throw new HttpError(409, 'env-channel-readonly', `渠道 ${id} 来自环境变量，无法在界面中删除`);
        if (!(await ctx.notificationStore.remove(id))) throw new HttpError(404, 'unknown-channel', `未找到通知渠道 ${id}`);
        return ok(publish());
      },
    },
    {
      method: 'POST',
      path: '/notifications/test',
      handle: async ({ body }) => {
        const req = parseBody(notificationTestSchema, body) as NotificationTestRequest;
        return ok(await ctx.notifications.test(req));
      },
    },
  ];
}
