import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyStats, type RunResult } from '@disco-lurk/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NotificationChannel } from './contract';
import {
  DEFAULT_TRIGGERS,
  defaultNotificationSender,
  diagnosticsSummary,
  formatRunResultMessage,
  inspectSendResponse,
  listNotificationProviders,
  maskChannelSecrets,
  normalizeChannelPayload,
  NotificationChannelStore,
  NotificationDispatcher,
  resolveBarkEndpoint,
} from './notifications';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('notifications providers & validation', () => {
  it('lists Bark, FeishuWebhook and all push-all-in-one providers with featured ones first', () => {
    const providers = listNotificationProviders();
    const types = providers.map((p) => p.type);
    expect(types[0]).toBe('Bark');
    expect(types).toContain('Telegram');
    expect(types).toContain('FeishuWebhook');
    expect(types).toContain('Dingtalk');
    expect(types).toContain('WechatRobot');
    expect(types).toContain('Discord');
    expect(types).toContain('PushPlus');
    expect(types).toContain('ServerChanTurbo');
    expect(types).toContain('ServerChanV3');
    expect(types).toContain('Ntfy');
    expect(types).toContain('CustomEmail');
    expect(types).toContain('WxPusher');
    expect(types).toContain('WPush');

    const telegram = providers.find((p) => p.type === 'Telegram')!;
    expect(telegram.configFields.find((f) => f.key === 'TELEGRAM_BOT_TOKEN')?.secret).toBe(true);
    expect(telegram.configFields.find((f) => f.key === 'TELEGRAM_CHAT_ID')?.secret).toBeUndefined();
  });

  it('resolves Bark endpoints from both raw device key and full push URLs', () => {
    expect(resolveBarkEndpoint('myKey123')).toEqual({ pushUrl: 'https://api.day.app/push', deviceKey: 'myKey123' });
    expect(resolveBarkEndpoint('myKey123', 'https://bark.example.com/')).toEqual({
      pushUrl: 'https://bark.example.com/push',
      deviceKey: 'myKey123',
    });
    expect(resolveBarkEndpoint('https://bark.example.com/sub/myKey123')).toEqual({
      pushUrl: 'https://bark.example.com/sub/push',
      deviceKey: 'myKey123',
    });
    expect(() => resolveBarkEndpoint('https://api.day.app/')).toThrow();
  });

  it('coerces schema types and validates required fields', () => {
    const tg = normalizeChannelPayload('Telegram', { TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_CHAT_ID: '-100123456' });
    expect(tg.config).toEqual({ TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_CHAT_ID: -100123456 });

    expect(() => normalizeChannelPayload('Telegram', { TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_CHAT_ID: 'not-a-number' })).toThrow();
    expect(() => normalizeChannelPayload('Bark', {})).toThrow();
    expect(() => normalizeChannelPayload('UnknownProvider', {})).toThrow();
    // Feishu app requires option fields
    expect(() => normalizeChannelPayload('Feishu', { FEISHU_APP_ID: 'id', FEISHU_APP_SECRET: 'sec' })).toThrow();
  });

  it('detects HTTP and provider-level JSON errors from send responses', () => {
    expect(inspectSendResponse('Telegram', { status: 401, statusText: 'Unauthorized', data: { ok: false, description: 'Unauthorized' } })).toContain('HTTP 401');
    expect(inspectSendResponse('Telegram', { status: 200, statusText: 'OK', data: { ok: false, description: 'chat not found' } })).toBe('chat not found');
    expect(inspectSendResponse('Telegram', { status: 200, statusText: 'OK', data: { ok: true } })).toBeNull();
    expect(inspectSendResponse('Bark', { status: 200, statusText: 'OK', data: { code: 400, message: 'failed to get device token' } })).toBe('failed to get device token');
    expect(inspectSendResponse('Bark', { status: 200, statusText: 'OK', data: { code: 200, message: 'success' } })).toBeNull();
    expect(inspectSendResponse('Dingtalk', { status: 200, statusText: 'OK', data: { errcode: 310000, errmsg: 'sign not match' } })).toBe('sign not match');
    expect(inspectSendResponse('PushPlus', { status: 200, statusText: 'OK', data: { code: 900, msg: 'invalid token' } })).toBe('invalid token');
    expect(inspectSendResponse('FeishuWebhook', { status: 200, statusText: 'OK', data: { code: 19021, msg: 'sign match fail' } })).toBe('sign match fail');
  });

  it('sends Bark and FeishuWebhook payloads over fetch', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ code: url.includes('feishu') ? 0 : 200, message: 'success' }), { status: 200 });
      }),
    );

    await defaultNotificationSender(
      {
        type: 'Bark',
        config: { BARK_KEY: 'secretKey', BARK_SERVER: 'https://bark.local' },
        option: { group: 'MyGroup', level: 'timeSensitive', isArchive: true },
      },
      '标题',
      '正文',
    );
    expect(calls[0]!.url).toBe('https://bark.local/push');
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({
      device_key: 'secretKey',
      title: '标题',
      body: '正文',
      group: 'MyGroup',
      level: 'timeSensitive',
      isArchive: 1,
    });

    await defaultNotificationSender(
      {
        type: 'FeishuWebhook',
        config: { FEISHU_WEBHOOK_URL: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc', FEISHU_WEBHOOK_SECRET: 'sec123' },
      },
      '成功',
      '完成 3 帖',
    );
    const feishuBody = JSON.parse(String(calls[1]!.init.body)) as Record<string, unknown>;
    expect(feishuBody.msg_type).toBe('text');
    expect(feishuBody.timestamp).toBeTypeOf('string');
    expect(feishuBody.sign).toBeTypeOf('string');
  });
});

describe('NotificationChannelStore & NotificationDispatcher', () => {
  it('persists channels, routes events per trigger, isolates errors and masks env secrets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lurk-notify-'));
    const store = new NotificationChannelStore(join(dir, 'notifications.json'));
    const chSuccess: NotificationChannel = {
      id: 'ch-ok',
      name: '成功通道',
      type: 'Bark',
      enabled: true,
      triggers: { success: true, error: false, needsLogin: false, skipped: false },
      config: { BARK_KEY: 'k1' },
    };
    const chError: NotificationChannel = {
      id: 'ch-err',
      name: '报错通道',
      type: 'Telegram',
      enabled: true,
      triggers: { success: false, error: true, needsLogin: true, skipped: false },
      config: { TELEGRAM_BOT_TOKEN: 'bot-secret', TELEGRAM_CHAT_ID: 42 },
    };
    const chOff: NotificationChannel = {
      id: 'ch-off',
      name: '停用通道',
      type: 'Bark',
      enabled: false,
      triggers: { ...DEFAULT_TRIGGERS },
      config: { BARK_KEY: 'k2' },
    };
    await store.put(chSuccess);
    await store.put(chError);
    await store.put(chOff);

    const reloaded = new NotificationChannelStore(join(dir, 'notifications.json'));
    await reloaded.load();
    expect(reloaded.list()).toHaveLength(3);

    const envCh: NotificationChannel = {
      id: 'env-bark',
      name: '环境 Bark',
      type: 'Bark',
      enabled: true,
      triggers: { success: true, error: true, needsLogin: true, skipped: false },
      config: { BARK_KEY: 'super-secret-env-key', BARK_SERVER: 'https://api.day.app' },
    };

    const sent: Array<{ type: string; key: unknown; title: string }> = [];
    const logs: string[] = [];
    const dispatcher = new NotificationDispatcher({
      store: reloaded,
      envChannels: [envCh],
      log: (m) => logs.push(m),
      sender: async (ch, title) => {
        if (ch.config.BARK_KEY === 'k1') throw new Error('network boom');
        sent.push({ type: ch.type, key: ch.config.BARK_KEY ?? ch.config.TELEGRAM_BOT_TOKEN, title });
      },
    });

    const views = dispatcher.listViews();
    const envView = views.find((v) => v.id === 'env-bark')!;
    expect(envView.source).toBe('env');
    expect(envView.config.BARK_KEY).toBe('••••••');
    expect(envView.config.BARK_SERVER).toBe('https://api.day.app');
    expect(maskChannelSecrets(chError).config.TELEGRAM_BOT_TOKEN).toBe('••••••');

    const diag = diagnosticsSummary(views);
    expect(JSON.stringify(diag)).not.toContain('super-secret-env-key');
    expect(JSON.stringify(diag)).not.toContain('bot-secret');
    expect(JSON.stringify(diag)).not.toContain('k1');

    // ch-ok throws, env-bark still succeeds with its real secret, ch-err and ch-off are skipped.
    dispatcher.dispatch('success', '完成', 'ok');
    await dispatcher.settle();
    expect(sent).toEqual([{ type: 'Bark', key: 'super-secret-env-key', title: '完成' }]);
    expect(logs.some((l) => l.includes('network boom'))).toBe(true);

    sent.length = 0;
    dispatcher.dispatch('error', '失败', 'err');
    await dispatcher.settle();
    expect(sent.map((s) => s.key).sort()).toEqual(['bot-secret', 'super-secret-env-key']);

    const envTest = await dispatcher.test({ id: 'env-bark' });
    expect(envTest.ok).toBe(true);
    const failTest = await dispatcher.test({ id: 'ch-ok' });
    expect(failTest.ok).toBe(false);
    expect(failTest.error).toContain('network boom');
    const draftTest = await dispatcher.test({ draft: { type: 'Bark', config: { BARK_KEY: 'draft-key' } } });
    expect(draftTest.ok).toBe(true);
  });

  it('formats run results into success, error, needsLogin or null for user stops', () => {
    const base = (): RunResult => ({
      outcome: 'completed',
      stopCause: 'target',
      stats: { ...emptyStats(), confirmed: { topics: 5, floors: 42, likes: 2, replyLikes: 1, replies: 0, repliedTopics: 0 }, elapsedMs: 95_000 },
      baseline: 'not-applicable',
      levels: { initial: null, final: null },
    });

    const okMsg = formatRunResultMessage('每日', 'linuxdo/main', base());
    expect(okMsg?.event).toBe('success');
    expect(okMsg?.body).toContain('5 话题 / 42 楼层');
    expect(okMsg?.body).toContain('点赞 2');

    expect(formatRunResultMessage('每日', 'linuxdo/main', { ...base(), stopCause: 'user' })).toBeNull();
    expect(formatRunResultMessage('每日', 'linuxdo/main', { ...base(), outcome: 'cancelled', stopCause: 'app-exit' })).toBeNull();

    const errMsg = formatRunResultMessage('每日', 'linuxdo/main', {
      ...base(),
      outcome: 'failed',
      stopCause: 'error',
      failure: { code: 'network-failed', message: 'timeout' },
    });
    expect(errMsg?.event).toBe('error');
    expect(errMsg?.body).toContain('network-failed');

    const authMsg = formatRunResultMessage('每日', 'linuxdo/main', {
      ...base(),
      outcome: 'failed',
      stopCause: 'error',
      failure: { code: 'challenge-detected', message: 'cf' },
    });
    expect(authMsg?.event).toBe('needsLogin');
  });
});
