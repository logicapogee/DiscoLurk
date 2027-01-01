import { createHmac } from 'node:crypto';
import { JsonFile } from '@disco-lurk/config';
import type { ProfileId, RunResult } from '@disco-lurk/core';
import type { PushType, SendResponse } from 'push-all-in-one';
import { z } from 'zod';
import {
  DEFAULT_TRIGGERS,
  type NotificationChannel,
  type NotificationChannelView,
  type NotificationEvent,
  type NotificationFieldDescriptor,
  type NotificationProviderDescriptor,
  type NotificationTestRequest,
  type NotificationTestResult,
} from './contract';
import { HttpError } from './hub';
import { loadPushAllInOne } from './push-all-in-one.cjs';
import { notificationTriggersSchema } from './schemas';

export { DEFAULT_TRIGGERS };

const SEND_TIMEOUT_MS = 20_000;
const SETTLE_TIMEOUT_MS = 5_000;

const SECRET_KEY_PATTERN = /(TOKEN|SECRET|PASS|KEY|WEBHOOK|AUTH(?!_USER\b)|SENDKEY|APIKEY)/i;

const FEATURED_ORDER = [
  'Bark',
  'Telegram',
  'FeishuWebhook',
  'Dingtalk',
  'WechatRobot',
  'Discord',
  'PushPlus',
  'ServerChanTurbo',
  'ServerChanV3',
  'Ntfy',
  'CustomEmail',
  'Feishu',
] as const;

const FEATURED_SET: ReadonlySet<string> = new Set(FEATURED_ORDER);

type RawSchemaItem = {
  type: 'string' | 'number' | 'boolean' | 'select' | 'array' | 'object';
  title?: string;
  description?: string;
  required: boolean;
  default?: unknown;
  options?: Array<{ label: string; value: string | number }>;
};

type RawSchema = Record<string, RawSchemaItem>;

interface ProviderSpec {
  type: string;
  label: string;
  featured: boolean;
  configSchema: RawSchema;
  optionSchema: RawSchema;
  send(title: string, body: string, config: Record<string, unknown>, option?: Record<string, unknown>): Promise<SendResponse<unknown>>;
}

const BARK_CONFIG_SCHEMA: RawSchema = {
  BARK_KEY: {
    type: 'string',
    title: 'Device Key 或推送链接',
    description: 'Bark App 中的设备 Key，或直接粘贴完整的推送链接（如 https://api.day.app/你的Key）',
    required: true,
  },
  BARK_SERVER: {
    type: 'string',
    title: '服务器地址',
    description: '默认 https://api.day.app；自建 Bark 服务端时填写自建地址',
    required: false,
    default: 'https://api.day.app',
  },
  BARK_AUTHORIZATION: {
    type: 'string',
    title: 'Authorization 请求头',
    description: '可选，自建服务端开启 Basic / Bearer 认证时填写',
    required: false,
  },
};

const BARK_OPTION_SCHEMA: RawSchema = {
  group: { type: 'string', title: '消息分组', description: '通知中心分组名，默认 DiscoLurk', required: false },
  level: {
    type: 'select',
    title: '通知级别',
    description: 'iOS 推送中断级别',
    required: false,
    options: [
      { label: '默认 (active)', value: 'active' },
      { label: '时效性 (timeSensitive)', value: 'timeSensitive' },
      { label: '静默 (passive)', value: 'passive' },
      { label: '重要警告 (critical)', value: 'critical' },
    ],
  },
  sound: { type: 'string', title: '铃声', description: 'Bark 内置铃声名，例如 minuet、alarm', required: false },
  icon: { type: 'string', title: '图标 URL', description: '自定义通知图标链接', required: false },
  url: { type: 'string', title: '跳转 URL', description: '点击通知时打开的链接', required: false },
  isArchive: { type: 'boolean', title: '自动保存', description: '是否在 Bark App 内自动保存该推送', required: false },
  badge: { type: 'number', title: '角标数字', description: 'App 图标显示的角标数字', required: false },
};

const FEISHU_WEBHOOK_CONFIG_SCHEMA: RawSchema = {
  FEISHU_WEBHOOK_URL: {
    type: 'string',
    title: 'Webhook 地址',
    description: '飞书群自定义机器人的 Webhook URL（https://open.feishu.cn/open-apis/bot/v2/hook/...）',
    required: true,
  },
  FEISHU_WEBHOOK_SECRET: {
    type: 'string',
    title: '签名校验密钥',
    description: '可选，机器人开启“签名校验”时填写',
    required: false,
  },
};

const CUSTOM_EMAIL_CONFIG_SCHEMA: RawSchema = {
  EMAIL_HOST: {
    type: 'string',
    title: 'SMTP 服务器',
    description: 'SMTP 服务器域名，例如 smtp.qq.com、email-smtp.us-east-1.amazonaws.com',
    required: true,
  },
  EMAIL_PORT: {
    type: 'number',
    title: 'SMTP 端口',
    description: '常见端口：465（隐式 TLS）、587（STARTTLS）',
    required: true,
    default: 465,
  },
  EMAIL_AUTH_USER: {
    type: 'string',
    title: 'SMTP 用户名',
    description: 'SMTP 认证账号；普通邮箱（QQ/163/Gmail 等）填邮箱地址，Amazon SES / SendGrid 等填 SMTP Username',
    required: true,
  },
  EMAIL_AUTH_PASS: {
    type: 'string',
    title: 'SMTP 密码 / 授权码',
    description: 'SMTP 登录密码或邮箱授权码',
    required: true,
  },
  EMAIL_FROM_ADDRESS: {
    type: 'string',
    title: '发件人地址 (From)',
    description: '可选，邮件显示的发件邮箱；留空时默认使用 SMTP 用户名。使用 Amazon SES、SendGrid 等用户名非邮箱的服务时必须填写已验证的发件地址',
    required: false,
  },
  EMAIL_TO_ADDRESS: {
    type: 'string',
    title: '收件人邮箱',
    description: '接收通知的邮箱地址',
    required: true,
  },
  EMAIL_TYPE: {
    type: 'select',
    title: '邮件格式',
    description: '通知正文发送格式',
    required: true,
    default: 'text',
    options: [
      { label: '文本', value: 'text' },
      { label: 'HTML', value: 'html' },
    ],
  },
  EMAIL_SECURE: {
    type: 'boolean',
    title: '使用隐式 TLS (SSL)',
    description: '是否使用隐式 TLS（SSL）；与端口自动关联（465/2465 开启，587/2587/25 关闭）',
    required: false,
    default: true,
  },
  EMAIL_REQUIRE_TLS: {
    type: 'boolean',
    title: '强制 STARTTLS',
    description: '非隐式 TLS 时强制 STARTTLS 加密；与端口自动关联（587/2587 开启，465/2465 自动关闭）',
    required: false,
    default: false,
  },
  EMAIL_ALLOW_ADVANCED_OPTIONS: {
    type: 'boolean',
    title: '允许高级邮件选项',
    description: '开启后 option 可透传完整的 nodemailer Mail.Options（含 attachments、headers 等），仅限调用方完全可信时使用；默认关闭',
    required: false,
    default: false,
  },
};

const CUSTOM_EMAIL_OPTION_SCHEMA: RawSchema = {
  from: {
    type: 'string',
    title: '覆盖发件人地址 (From)',
    description: '可选，优先级高于上方「发件人地址」；一般直接填上方「发件人地址」即可',
    required: false,
  },
  to: {
    type: 'string',
    title: '覆盖收件人邮箱 (To)',
    description: '可选，覆盖上方「收件人邮箱」',
    required: false,
  },
  subject: {
    type: 'string',
    title: '覆盖邮件主题',
    description: '可选，留空时自动使用通知标题',
    required: false,
  },
  text: {
    type: 'string',
    title: '覆盖纯文本内容',
    description: '可选，留空时自动使用通知正文',
    required: false,
  },
  html: {
    type: 'string',
    title: '覆盖 HTML 内容',
    description: '可选，邮件格式为 HTML 时覆盖通知正文',
    required: false,
  },
};

/**
 * `push-all-in-one`'s CustomEmail checks `response.includes("250 OK")` case-sensitively, so RFC-valid
 * servers like Amazon SES (`250 Ok ...`), Postfix (`250 2.0.0 Ok`), and Mailgun (`250 Great success`)
 * come back as a synthetic HTTP 500 despite nodemailer reporting an accepted 2xx delivery.
 */
function isCustomEmailAccepted(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const info = data as { accepted?: unknown; rejected?: unknown; response?: unknown };
  const accepted = Array.isArray(info.accepted) ? info.accepted : [];
  const rejected = Array.isArray(info.rejected) ? info.rejected : [];
  const response = typeof info.response === 'string' ? info.response.trim() : '';
  if (accepted.length === 0 || rejected.length > 0) return false;
  return /^2\d\d(?:\s|-|$)/.test(response);
}

type ResponseChecker = (obj: Record<string, unknown>) => string | null;

const codeMustBe =
  (expected: number, msgKey: 'message' | 'msg' = 'msg'): ResponseChecker =>
  (obj) =>
    typeof obj.code === 'number' && obj.code !== expected ? String(obj[msgKey] ?? `code=${obj.code}`) : null;

const errcodeZero: ResponseChecker = (obj) =>
  typeof obj.errcode === 'number' && obj.errcode !== 0 ? String(obj.errmsg ?? `errcode=${obj.errcode}`) : null;

const serverChanOk: ResponseChecker = (obj) => {
  if (typeof obj.code === 'number' && obj.code !== 0) return String(obj.message ?? `code=${obj.code}`);
  if (typeof obj.errno === 'number' && obj.errno !== 0) return String(obj.message ?? `errno=${obj.errno}`);
  return null;
};

const successNotFalse: ResponseChecker = (obj) =>
  obj.success === false ? String(obj.msg ?? obj.reason ?? 'push failed') : null;

const codeZero: ResponseChecker = (obj) =>
  typeof obj.code === 'number' && obj.code !== 0 ? String(obj.error ?? obj.message ?? `code=${obj.code}`) : null;

const RESPONSE_CHECKS: Readonly<Record<string, ResponseChecker>> = {
  Bark: codeMustBe(200, 'message'),
  Telegram: (obj) => (obj.ok === false ? String(obj.description ?? 'Telegram API rejected request') : null),
  FeishuWebhook: (obj) => {
    if (typeof obj.code === 'number' && obj.code !== 0) return String(obj.msg ?? `code=${obj.code}`);
    if (typeof obj.StatusCode === 'number' && obj.StatusCode !== 0) return String(obj.StatusMessage ?? `StatusCode=${obj.StatusCode}`);
    return null;
  },
  Feishu: codeMustBe(0, 'msg'),
  Dingtalk: errcodeZero,
  WechatRobot: errcodeZero,
  WechatApp: errcodeZero,
  PushPlus: codeMustBe(200, 'msg'),
  ServerChanTurbo: serverChanOk,
  ServerChanV3: serverChanOk,
  WxPusher: successNotFalse,
  Qmsg: successNotFalse,
  PushDeer: codeZero,
  WPush: codeZero,
  IGot: (obj) => (typeof obj.ret === 'number' && obj.ret !== 0 ? String(obj.errMsg ?? `ret=${obj.ret}`) : null),
  OneBot: (obj) =>
    obj.status === 'failed' || (typeof obj.retcode === 'number' && obj.retcode !== 0)
      ? String(obj.message ?? obj.wording ?? `retcode=${obj.retcode}`)
      : null,
  XiZhi: (obj) => (typeof obj.code === 'number' && obj.code !== 200 && obj.code !== 0 ? String(obj.msg ?? `code=${obj.code}`) : null),
  CustomEmail: (obj) => {
    const rejected = Array.isArray(obj.rejected) ? obj.rejected : [];
    if (rejected.length > 0) return `收件人被拒收：${rejected.map(String).join(', ')}`;
    const accepted = Array.isArray(obj.accepted) ? obj.accepted : null;
    if (accepted && accepted.length === 0) return String(obj.response ?? 'SMTP 服务器未接受任何收件人');
    return null;
  },
};

async function postJson(url: string, payload: unknown, extraHeaders?: Record<string, string>): Promise<SendResponse<unknown>> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    // non-JSON response kept as text
  }
  return { status: res.status, statusText: res.statusText, data };
}

/** Parses either a raw Bark key + server URL, or a full `https://host/<key>` push URL. */
export function resolveBarkEndpoint(rawKey: string, rawServer?: string): { pushUrl: string; deviceKey: string } {
  const key = rawKey.trim();
  const server = (rawServer ?? '').trim();
  if (/^https?:\/\//i.test(key)) {
    let url: URL;
    try {
      url = new URL(key);
    } catch {
      throw new Error('Bark 推送链接格式无效');
    }
    const segments = url.pathname.split('/').filter(Boolean);
    const deviceKey = segments.pop();
    if (!deviceKey) throw new Error('Bark 推送链接中缺少 Device Key');
    const prefix = segments.length ? `/${segments.join('/')}` : '';
    return { pushUrl: `${url.origin}${prefix}/push`, deviceKey };
  }
  const base = (server || 'https://api.day.app').replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    throw new Error('Bark 服务器地址格式无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('Bark 服务器地址只支持 http 或 https');
  return { pushUrl: `${base}/push`, deviceKey: key };
}

async function sendBark(title: string, body: string, config: Record<string, unknown>, option?: Record<string, unknown>): Promise<SendResponse<unknown>> {
  const { pushUrl, deviceKey } = resolveBarkEndpoint(String(config.BARK_KEY ?? ''), config.BARK_SERVER ? String(config.BARK_SERVER) : undefined);
  const payload: Record<string, unknown> = {
    device_key: deviceKey,
    title,
    body: body || title,
    group: 'DiscoLurk',
  };
  if (option) {
    for (const [k, v] of Object.entries(option)) {
      if (v === undefined || v === '') continue;
      if (k === 'isArchive' && typeof v === 'boolean') payload.isArchive = v ? 1 : 0;
      else payload[k] = v;
    }
  }
  const auth = typeof config.BARK_AUTHORIZATION === 'string' ? config.BARK_AUTHORIZATION.trim() : '';
  return postJson(pushUrl, payload, auth ? { Authorization: auth } : undefined);
}

async function sendFeishuWebhook(title: string, body: string, config: Record<string, unknown>): Promise<SendResponse<unknown>> {
  const webhookUrl = String(config.FEISHU_WEBHOOK_URL ?? '').trim();
  let parsed: URL;
  try {
    parsed = new URL(webhookUrl);
  } catch {
    throw new Error('飞书 Webhook 地址格式无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('飞书 Webhook 只支持 http 或 https');
  const payload: Record<string, unknown> = {
    msg_type: 'text',
    content: { text: body ? `${title}\n${body}` : title },
  };
  const secret = typeof config.FEISHU_WEBHOOK_SECRET === 'string' ? config.FEISHU_WEBHOOK_SECRET.trim() : '';
  if (secret) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    payload.timestamp = timestamp;
    payload.sign = createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64');
  }
  return postJson(webhookUrl, payload);
}

let cachedProviders: Map<string, ProviderSpec> | null = null;
let cachedDescriptors: NotificationProviderDescriptor[] | null = null;

function getProviders(): Map<string, ProviderSpec> {
  if (cachedProviders) return cachedProviders;
  const map = new Map<string, ProviderSpec>();
  map.set('Bark', {
    type: 'Bark',
    label: 'Bark',
    featured: true,
    configSchema: BARK_CONFIG_SCHEMA,
    optionSchema: BARK_OPTION_SCHEMA,
    send: sendBark,
  });
  map.set('FeishuWebhook', {
    type: 'FeishuWebhook',
    label: '飞书群机器人',
    featured: true,
    configSchema: FEISHU_WEBHOOK_CONFIG_SCHEMA,
    optionSchema: {},
    send: sendFeishuWebhook,
  });
  const PushAllInOne = loadPushAllInOne();
  for (const type of Object.keys(PushAllInOne) as PushType[]) {
    const Ctor = PushAllInOne[type];
    const label = type === 'Feishu' ? '飞书应用' : Ctor.namespace;
    const isCustomEmail = type === 'CustomEmail';
    map.set(type, {
      type,
      label,
      featured: FEATURED_SET.has(type),
      configSchema: isCustomEmail ? CUSTOM_EMAIL_CONFIG_SCHEMA : (Ctor.configSchema as unknown as RawSchema),
      optionSchema: isCustomEmail ? CUSTOM_EMAIL_OPTION_SCHEMA : (Ctor.optionSchema as unknown as RawSchema),
      async send(title, body, config, option) {
        let ctorConfig = config;
        let sendOption = option;
        if (isCustomEmail) {
          const { EMAIL_FROM_ADDRESS, ...restConfig } = config;
          const port = Number(restConfig.EMAIL_PORT);
          const secure =
            typeof restConfig.EMAIL_SECURE === 'boolean' ? restConfig.EMAIL_SECURE : port === 465 || port === 2465;
          const requireTLS =
            typeof restConfig.EMAIL_REQUIRE_TLS === 'boolean' ? restConfig.EMAIL_REQUIRE_TLS : !secure && port !== 25;
          ctorConfig = { ...restConfig, EMAIL_SECURE: secure, EMAIL_REQUIRE_TLS: requireTLS };
          const fromAddress = typeof EMAIL_FROM_ADDRESS === 'string' ? EMAIL_FROM_ADDRESS.trim() : '';
          const hasOptionFrom = typeof option?.from === 'string' && option.from.trim() !== '';
          if (fromAddress && !hasOptionFrom) {
            sendOption = { ...option, from: fromAddress };
          }
        }
        const instance = new (Ctor as unknown as new (cfg: Record<string, unknown>) => {
          send(t: string, d?: string, o?: Record<string, unknown>): Promise<SendResponse<unknown>>;
          [Symbol.dispose]?: () => void;
        })(ctorConfig);
        try {
          const res = await instance.send(title, body, sendOption);
          if (isCustomEmail && res.status === 500 && isCustomEmailAccepted(res.data)) {
            return { ...res, status: 200, statusText: 'OK' };
          }
          return res;
        } finally {
          instance[Symbol.dispose]?.();
        }
      },
    });
  }
  cachedProviders = map;
  return map;
}

function toFieldDescriptors(schema: RawSchema): NotificationFieldDescriptor[] {
  return Object.entries(schema).map(([key, item]) => ({
    key,
    type: item.type,
    title: item.title ?? key,
    ...(item.description && item.description !== item.title ? { description: item.description } : {}),
    required: Boolean(item.required),
    ...(SECRET_KEY_PATTERN.test(key) ? { secret: true } : {}),
    ...(item.default !== undefined ? { default: item.default } : {}),
    ...(item.options ? { options: item.options } : {}),
  }));
}

export function listNotificationProviders(): NotificationProviderDescriptor[] {
  if (cachedDescriptors) return cachedDescriptors;
  const rank = (type: string) => {
    const i = (FEATURED_ORDER as readonly string[]).indexOf(type);
    return i === -1 ? FEATURED_ORDER.length : i;
  };
  cachedDescriptors = [...getProviders().values()]
    .sort((a, b) => rank(a.type) - rank(b.type) || a.label.localeCompare(b.label))
    .map((p) => ({
      type: p.type,
      label: p.label,
      featured: p.featured,
      configFields: toFieldDescriptors(p.configSchema),
      optionFields: toFieldDescriptors(p.optionSchema),
    }));
  return cachedDescriptors;
}

function coerceValue(key: string, value: unknown, item: RawSchemaItem): unknown {
  if (value === undefined || value === null || value === '') return undefined;
  if (item.type === 'string') {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    throw new HttpError(422, 'invalid-body', `${key}: 需要字符串`);
  }
  if (item.type === 'number') {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      const n = Number(value.trim());
      if (Number.isFinite(n)) return n;
    }
    throw new HttpError(422, 'invalid-body', `${key}: 需要有效数字`);
  }
  if (item.type === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
    throw new HttpError(422, 'invalid-body', `${key}: 需要布尔值`);
  }
  if (item.type === 'select') {
    const allowed = item.options?.map((o) => o.value) ?? [];
    if (allowed.includes(value as string | number)) return value;
    if (typeof value === 'string' && allowed.some((a) => typeof a === 'number' && String(a) === value.trim())) {
      return Number(value.trim());
    }
    throw new HttpError(422, 'invalid-body', `${key}: 必须是允许的选项之一 (${allowed.join(', ')})`);
  }
  if (item.type === 'array') {
    if (Array.isArray(value)) return value;
    throw new HttpError(422, 'invalid-body', `${key}: 需要数组`);
  }
  if (item.type === 'object') {
    if (typeof value === 'object' && !Array.isArray(value)) return value;
    throw new HttpError(422, 'invalid-body', `${key}: 需要 JSON 对象`);
  }
  return value;
}

function normalizeBySchema(raw: Record<string, unknown>, schema: RawSchema, checkRequired: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    const item = schema[key];
    if (!item) {
      if (value !== undefined && value !== '') out[key] = value;
      continue;
    }
    const coerced = coerceValue(key, value, item);
    if (coerced !== undefined) out[key] = coerced;
  }
  if (checkRequired) {
    for (const [key, item] of Object.entries(schema)) {
      if (item.required && (out[key] === undefined || out[key] === '')) {
        throw new HttpError(422, 'invalid-body', `缺少必填项：${item.title ?? key} (${key})`);
      }
    }
  }
  return out;
}

export function normalizeChannelPayload(
  type: string,
  rawConfig: Record<string, unknown>,
  rawOption?: Record<string, unknown>,
): { config: Record<string, unknown>; option?: Record<string, unknown> } {
  const provider = getProviders().get(type);
  if (!provider) throw new HttpError(422, 'unknown-provider', `不支持的通知渠道类型：${type}`);
  const config = normalizeBySchema(rawConfig, provider.configSchema, true);
  // Some push-all-in-one providers (e.g. Feishu, OneBot, Qmsg) require option fields; validate them when required.
  const hasRequiredOption = Object.values(provider.optionSchema).some((f) => f.required);
  const option = rawOption || hasRequiredOption ? normalizeBySchema(rawOption ?? {}, provider.optionSchema, hasRequiredOption) : undefined;
  return { config, ...(option && Object.keys(option).length > 0 ? { option } : {}) };
}

/** Returns an error message when HTTP status or a provider's HTTP-200 JSON body reports failure, else `null`. */
export function inspectSendResponse(type: string, res: SendResponse<unknown>): string | null {
  if (type === 'CustomEmail' && res.status === 500 && isCustomEmailAccepted(res.data)) {
    return null;
  }
  if (typeof res.status === 'number' && (res.status < 200 || res.status >= 300)) {
    const detail = formatErrorData(res.data);
    return `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}${detail ? `: ${detail}` : ''}`;
  }
  const d = res.data;
  if (!d || typeof d !== 'object') return null;
  return RESPONSE_CHECKS[type]?.(d as Record<string, unknown>) ?? null;
}

function formatErrorData(data: unknown): string {
  if (typeof data === 'string') return data.slice(0, 200);
  if (!data || typeof data !== 'object') return '';
  const obj = data as Record<string, unknown>;
  const msg = obj.description ?? obj.message ?? obj.errmsg ?? obj.msg ?? obj.error;
  return typeof msg === 'string' ? msg.slice(0, 200) : JSON.stringify(obj).slice(0, 200);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`推送超时（超过 ${Math.round(ms / 1000)} 秒）`)), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export type NotificationSender = (
  channel: Pick<NotificationChannel, 'type' | 'config' | 'option'>,
  title: string,
  body: string,
) => Promise<void>;

export const defaultNotificationSender: NotificationSender = async (channel, title, body) => {
  const provider = getProviders().get(channel.type);
  if (!provider) throw new Error(`不支持的通知渠道类型：${channel.type}`);
  const { config, option } = normalizeChannelPayload(channel.type, channel.config, channel.option);
  const res = await withTimeout(provider.send(title, body, config, option), SEND_TIMEOUT_MS);
  const err = inspectSendResponse(channel.type, res);
  if (err) throw new Error(err);
};

const notificationChannelFileItem = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.string().min(1),
  enabled: z.boolean(),
  triggers: notificationTriggersSchema,
  config: z.record(z.string(), z.unknown()),
  option: z.record(z.string(), z.unknown()).exactOptional(),
});

const notificationsFileSchema = z.object({
  schemaVersion: z.literal(1),
  channels: z.array(notificationChannelFileItem),
});

export class NotificationChannelStore {
  private channels = new Map<string, NotificationChannel>();
  private readonly file: JsonFile<typeof notificationsFileSchema>;

  constructor(path: string) {
    this.file = new JsonFile(path, notificationsFileSchema, 'notifications file');
  }

  async load(): Promise<void> {
    this.channels = new Map(((await this.file.load())?.channels ?? []).map((c) => [c.id, c]));
  }

  list(): NotificationChannel[] {
    return [...this.channels.values()].map((c) => structuredClone(c));
  }

  get(id: string): NotificationChannel | undefined {
    const c = this.channels.get(id);
    return c ? structuredClone(c) : undefined;
  }

  has(id: string): boolean {
    return this.channels.has(id);
  }

  private persist(): Promise<void> {
    return this.file.save({ schemaVersion: 1, channels: [...this.channels.values()] });
  }

  async put(channel: NotificationChannel): Promise<void> {
    this.channels.set(channel.id, structuredClone(channel));
    await this.persist();
  }

  async remove(id: string): Promise<boolean> {
    if (!this.channels.delete(id)) return false;
    await this.persist();
    return true;
  }
}

export function maskChannelSecrets(channel: NotificationChannel): NotificationChannel {
  const { config, option, ...rest } = channel;
  const masked: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(config)) {
    masked[k] = SECRET_KEY_PATTERN.test(k) && v !== undefined && v !== '' ? '••••••' : structuredClone(v);
  }
  return {
    ...structuredClone(rest),
    config: masked,
    ...(option !== undefined ? { option: structuredClone(option) } : {}),
  };
}

/** Strips `config` and `option` so diagnostics exports never leak credentials. */
export function diagnosticsSummary(channels: readonly NotificationChannelView[]) {
  return channels.map(({ id, name, type, enabled, triggers, source }) => ({ id, name, type, enabled, triggers, source }));
}

export interface NotificationDispatcherOptions {
  store?: NotificationChannelStore;
  envChannels?: readonly NotificationChannel[];
  sender?: NotificationSender;
  log?: (message: string) => void;
}

export class NotificationDispatcher {
  private readonly store: NotificationChannelStore | undefined;
  private readonly envChannels: NotificationChannel[];
  private readonly sender: NotificationSender;
  private readonly log: (message: string) => void;
  private inflight = new Set<Promise<void>>();

  constructor(opts: NotificationDispatcherOptions = {}) {
    this.store = opts.store;
    this.envChannels = (opts.envChannels ?? []).map((c) => structuredClone(c));
    this.sender = opts.sender ?? defaultNotificationSender;
    this.log = opts.log ?? (() => {});
  }

  private resolveEntries(): Array<{ channel: NotificationChannel; source: 'file' | 'env' }> {
    const fromFile = this.store?.list() ?? [];
    const fileIds = new Set(fromFile.map((c) => c.id));
    return [
      ...fromFile.map((channel) => ({ channel, source: 'file' as const })),
      ...this.envChannels.filter((c) => !fileIds.has(c.id)).map((channel) => ({ channel, source: 'env' as const })),
    ];
  }

  isEnvOnly(id: string): boolean {
    return !this.store?.has(id) && this.envChannels.some((c) => c.id === id);
  }

  listViews(): NotificationChannelView[] {
    return this.resolveEntries().map(({ channel, source }) => ({
      ...(source === 'env' ? maskChannelSecrets(channel) : channel),
      source,
    }));
  }

  private findReal(id: string): NotificationChannel | undefined {
    return this.store?.get(id) ?? this.envChannels.find((c) => c.id === id);
  }

  /** Dispatches asynchronously without blocking the run; tracked for `settle()` on shutdown. */
  dispatch(event: NotificationEvent, title: string, body: string): void {
    const targets = this.resolveEntries()
      .map((e) => e.channel)
      .filter((c) => c.enabled && c.triggers[event]);
    if (targets.length === 0) return;
    const task = Promise.allSettled(
      targets.map(async (channel) => {
        try {
          await this.sender(channel, title, body);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.log(`notify [${channel.name}/${channel.type}] (${event}) failed: ${msg}`);
        }
      }),
    ).then(() => {});
    this.inflight.add(task);
    void task.finally(() => this.inflight.delete(task));
  }

  async test(req: NotificationTestRequest): Promise<NotificationTestResult> {
    let target: Pick<NotificationChannel, 'type' | 'config' | 'option'>;
    let label: string;
    if (req.id) {
      const found = this.findReal(req.id);
      if (!found) throw new HttpError(404, 'unknown-channel', `未找到通知渠道 ${req.id}`);
      target = found;
      label = found.name;
    } else if (req.draft) {
      const normalized = normalizeChannelPayload(req.draft.type, req.draft.config, req.draft.option);
      target = { type: req.draft.type, ...normalized };
      label = req.draft.name?.trim() || req.draft.type;
    } else {
      throw new HttpError(422, 'invalid-body', '需要提供渠道 id 或草稿配置');
    }
    const start = Date.now();
    try {
      await this.sender(target, 'DiscoLurk 测试通知', `渠道「${label}」配置有效，已成功连通。`);
      return { ok: true, durationMs: Date.now() - start };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, durationMs: Date.now() - start, error: message };
    }
  }

  /** Waits briefly for in-flight notifications on process exit so final alerts are not dropped. */
  async settle(timeoutMs = SETTLE_TIMEOUT_MS): Promise<void> {
    if (this.inflight.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...this.inflight]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }
}

function formatDuration(ms: number): string {
  const secs = Math.max(0, Math.round(ms / 1000));
  if (secs < 60) return `${secs} 秒`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem ? `${mins} 分 ${rem} 秒` : `${mins} 分钟`;
}

export function formatRunResultMessage(
  presetName: string,
  profileId: ProfileId,
  result: RunResult,
): { event: NotificationEvent; title: string; body: string } | null {
  if (result.failure?.code === 'needs-auth' || result.failure?.code === 'challenge-detected') {
    const why = result.failure.code === 'challenge-detected' ? '站点触发验证页' : '账号登录状态已失效';
    return {
      event: 'needsLogin',
      title: `DiscoLurk 需要登录 · ${presetName}`,
      body: `Profile：${profileId}\n原因：${why}（${result.failure.message || result.failure.code}）`,
    };
  }
  const c = result.stats.confirmed;
  if (result.outcome === 'failed') {
    const code = result.failure?.code ?? 'internal';
    const msg = result.failure?.message ? ` — ${result.failure.message}` : '';
    const partial = c.topics > 0 || c.floors > 0 ? `\n失败前已确认：${c.topics} 话题 / ${c.floors} 楼层` : '';
    return {
      event: 'error',
      title: `DiscoLurk 运行失败 · ${presetName}`,
      body: `Profile：${profileId}\n错误：${code}${msg}${partial}\n用时：${formatDuration(result.stats.elapsedMs)}`,
    };
  }
  // User-initiated stops and app shutdowns should not spam success alerts.
  if (result.outcome === 'cancelled' || result.stopCause === 'user' || result.stopCause === 'app-exit') {
    return null;
  }
  const actions: string[] = [];
  if (c.likes > 0) actions.push(`点赞 ${c.likes}`);
  if (c.replyLikes > 0) actions.push(`回复点赞 ${c.replyLikes}`);
  if (c.replies > 0) actions.push(`回复 ${c.replies}`);
  const actionLine = actions.length ? `\n互动：${actions.join(' · ')}` : '';
  return {
    event: 'success',
    title: `DiscoLurk 运行完成 · ${presetName}`,
    body: `Profile：${profileId}\n已确认：${c.topics} 话题 / ${c.floors} 楼层${actionLine}\n用时：${formatDuration(result.stats.elapsedMs)}`,
  };
}
