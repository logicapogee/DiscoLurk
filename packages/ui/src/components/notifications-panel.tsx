import { LIMITS } from '@disco-lurk/core';
import {
  DEFAULT_TRIGGERS,
  type NotificationChannel,
  type NotificationChannelView,
  type NotificationFieldDescriptor,
  type NotificationProviderDescriptor,
  type NotificationTriggers,
} from '@disco-lurk/server/contract';
import { useEffect, useState } from 'preact/hooks';
import type { Api } from '../api';
import { attempt, copy, errorText, type Message } from '../copy';
import { useStore } from '../store';
import { Field, Notice, Segmented, Select, Toggle } from './fields';

const providerCache = new WeakMap<Api, Promise<NotificationProviderDescriptor[]>>();

function loadProviders(api: Api): Promise<NotificationProviderDescriptor[]> {
  if (!api.notificationProviders) return Promise.resolve([]);
  let pending = providerCache.get(api);
  if (!pending) {
    pending = api.notificationProviders().catch(() => {
      providerCache.delete(api);
      return [];
    });
    providerCache.set(api, pending);
  }
  return pending;
}

const IMPLICIT_TLS_PORTS = new Set([465, 2465]);
const STARTTLS_PORTS = new Set([587, 2587]);

function syncCustomEmailPortAndTls(next: Record<string, unknown>, key: string, val: unknown): Record<string, unknown> {
  if (key === 'EMAIL_PORT') {
    const port = typeof val === 'number' ? val : Number(val);
    if (IMPLICIT_TLS_PORTS.has(port)) {
      next.EMAIL_SECURE = true;
      next.EMAIL_REQUIRE_TLS = false;
    } else if (STARTTLS_PORTS.has(port)) {
      next.EMAIL_SECURE = false;
      next.EMAIL_REQUIRE_TLS = true;
    } else if (port === 25) {
      next.EMAIL_SECURE = false;
      next.EMAIL_REQUIRE_TLS = false;
    }
    return next;
  }
  const currentPort = typeof next.EMAIL_PORT === 'number' ? next.EMAIL_PORT : Number(next.EMAIL_PORT);
  if (key === 'EMAIL_SECURE') {
    if (val === true) {
      next.EMAIL_REQUIRE_TLS = false;
      if (currentPort === 587 || currentPort === 25 || !next.EMAIL_PORT) next.EMAIL_PORT = 465;
      else if (currentPort === 2587) next.EMAIL_PORT = 2465;
    } else if (val === false) {
      if (currentPort === 465) {
        next.EMAIL_PORT = 587;
        next.EMAIL_REQUIRE_TLS = true;
      } else if (currentPort === 2465) {
        next.EMAIL_PORT = 2587;
        next.EMAIL_REQUIRE_TLS = true;
      }
    }
    return next;
  }
  if (key === 'EMAIL_REQUIRE_TLS' && val === true) {
    next.EMAIL_SECURE = false;
    if (currentPort === 465) next.EMAIL_PORT = 587;
    else if (currentPort === 2465) next.EMAIL_PORT = 2587;
  }
  return next;
}

function effectiveConfigValue(type: string, config: Record<string, unknown>, key: string): unknown {
  const val = config[key];
  if (val !== undefined || type !== 'CustomEmail') return val;
  const port = typeof config.EMAIL_PORT === 'number' ? config.EMAIL_PORT : Number(config.EMAIL_PORT);
  if (!Number.isFinite(port)) return val;
  const secure = typeof config.EMAIL_SECURE === 'boolean' ? config.EMAIL_SECURE : IMPLICIT_TLS_PORTS.has(port);
  if (key === 'EMAIL_SECURE') return secure;
  if (key === 'EMAIL_REQUIRE_TLS') return !secure && port !== 25;
  return val;
}

function blankChannel(provider?: NotificationProviderDescriptor): NotificationChannel {
  const type = provider?.type ?? 'Bark';
  const config: Record<string, unknown> = {};
  const option: Record<string, unknown> = {};
  for (const f of provider?.configFields ?? []) {
    if (f.default !== undefined) config[f.key] = f.default;
  }
  for (const f of provider?.optionFields ?? []) {
    if (f.required && f.default !== undefined) option[f.key] = f.default;
    else if (f.required && f.type === 'select' && f.options?.[0]) option[f.key] = f.options[0].value;
  }
  return {
    id: `ch-${Date.now().toString(36)}`,
    name: '',
    type,
    enabled: true,
    triggers: { ...DEFAULT_TRIGGERS },
    config,
    ...(Object.keys(option).length ? { option } : {}),
  };
}

function triggerSummary(t: NotificationTriggers): string[] {
  const list: string[] = [];
  if (t.success) list.push(copy.notifications.triggerLabels.success);
  if (t.error) list.push(copy.notifications.triggerLabels.error);
  if (t.needsLogin) list.push(copy.notifications.triggerLabels.needsLogin);
  if (t.skipped) list.push(copy.notifications.triggerLabels.skipped);
  return list;
}

function parseJsonObject(raw: string, label: string, allowEmpty: boolean): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return allowEmpty ? undefined : {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(copy.notifications.invalidJson(label));
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(copy.notifications.invalidJson(label));
  }
  return parsed as Record<string, unknown>;
}

function SchemaFieldInput(props: {
  field: NotificationFieldDescriptor;
  value: unknown;
  onChange(value: unknown): void;
}) {
  const { field, value } = props;
  const [revealed, setRevealed] = useState(false);
  const label = field.required ? `${field.title} *` : field.title;

  if (field.type === 'boolean') {
    return (
      <Field label={label} hint={field.description}>
        <Toggle label={field.title} checked={Boolean(value)} onChange={(v) => props.onChange(v)} />
      </Field>
    );
  }

  if (field.type === 'select' && field.options) {
    const strVal = value === undefined || value === null ? '' : String(value);
    const options = [
      ...(!field.required ? [{ value: '', label: '（默认 / 不设置）' }] : []),
      ...field.options.map((o) => ({ value: String(o.value), label: o.label })),
    ];
    return (
      <Field label={label} hint={field.description}>
        <Select
          label={field.title}
          value={strVal}
          options={options}
          onChange={(raw) => {
            if (!raw) return props.onChange(undefined);
            const matched = field.options?.find((o) => String(o.value) === raw);
            props.onChange(matched ? matched.value : raw);
          }}
        />
      </Field>
    );
  }

  if (field.type === 'number') {
    return (
      <Field label={label} hint={field.description}>
        <input
          type="text"
          inputMode="numeric"
          aria-label={field.title}
          value={value === undefined || value === null ? '' : String(value)}
          placeholder={field.default !== undefined ? String(field.default) : field.key}
          onInput={(e) => {
            const raw = (e.currentTarget as HTMLInputElement).value.trim();
            if (!raw) return props.onChange(undefined);
            const n = Number(raw);
            props.onChange(Number.isFinite(n) ? n : raw);
          }}
        />
      </Field>
    );
  }

  if (field.type === 'array' || field.type === 'object') {
    const text = value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value);
    return (
      <Field label={label} hint={field.description}>
        <input
          type="text"
          aria-label={field.title}
          value={text}
          placeholder={field.type === 'array' ? '["item1", "item2"]' : '{"key": "value"}'}
          onInput={(e) => {
            const raw = (e.currentTarget as HTMLInputElement).value;
            if (!raw.trim()) return props.onChange(undefined);
            try {
              props.onChange(JSON.parse(raw));
            } catch {
              props.onChange(raw);
            }
          }}
        />
      </Field>
    );
  }

  const textVal = value === undefined || value === null ? '' : String(value);
  if (field.secret) {
    const common = {
      'aria-label': field.title,
      value: textVal,
      placeholder: field.key,
      onInput: (e: Event) => props.onChange((e.currentTarget as HTMLInputElement).value),
    };
    return (
      <Field label={label} hint={field.description}>
        <div class="secret-input">
          {revealed ? <input type="text" {...common} /> : <input type="password" {...common} />}
          <button type="button" onClick={() => setRevealed(!revealed)}>
            {revealed ? copy.notifications.hideSecret : copy.notifications.showSecret}
          </button>
        </div>
      </Field>
    );
  }

  return (
    <Field label={label} hint={field.description}>
      <input
        type="text"
        aria-label={field.title}
        value={textVal}
        placeholder={field.default !== undefined ? String(field.default) : field.key}
        onInput={(e) => props.onChange((e.currentTarget as HTMLInputElement).value)}
      />
    </Field>
  );
}

function serializeJsonDraft(channel: Pick<NotificationChannel, 'config' | 'option'>): { config: string; option: string } {
  return {
    config: JSON.stringify(channel.config ?? {}, null, 2),
    option: channel.option && Object.keys(channel.option).length ? JSON.stringify(channel.option, null, 2) : '',
  };
}

function ChannelForm(props: {
  initial: NotificationChannel;
  providers: readonly NotificationProviderDescriptor[];
  onSaved(channels: NotificationChannelView[]): void;
  onCancel(): void;
}) {
  const [, store] = useStore();
  const [draft, setDraft] = useState<NotificationChannel>(() => structuredClone(props.initial));
  const [jsonDraft, setJsonDraft] = useState<{ config: string; option: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<Message | null>(null);

  const mode: 'form' | 'json' = jsonDraft ? 'json' : 'form';
  const provider = props.providers.find((p) => p.type === draft.type);
  const featured = props.providers.filter((p) => p.featured);
  const others = props.providers.filter((p) => !p.featured);

  const switchMode = (next: 'form' | 'json') => {
    setFeedback(null);
    if (next === 'json') {
      setJsonDraft(serializeJsonDraft(draft));
      return;
    }
    if (!jsonDraft) return;
    try {
      const config = parseJsonObject(jsonDraft.config, copy.notifications.configJson, false) ?? {};
      const opt = parseJsonObject(jsonDraft.option, copy.notifications.optionJson, true);
      const { option: _prev, ...base } = draft;
      setDraft({ ...base, config, ...(opt && Object.keys(opt).length ? { option: opt } : {}) });
      setJsonDraft(null);
    } catch (err) {
      setFeedback({ kind: 'error', text: errorText(err) });
    }
  };

  const changeType = (type: string) => {
    const fresh = blankChannel(props.providers.find((p) => p.type === type));
    const { option: _prev, ...base } = draft;
    const next: NotificationChannel = {
      ...base,
      type,
      config: fresh.config,
      ...(fresh.option ? { option: fresh.option } : {}),
    };
    setDraft(next);
    if (jsonDraft) setJsonDraft(serializeJsonDraft(next));
    setFeedback(null);
  };

  const materialize = (): NotificationChannel => {
    const config = jsonDraft ? (parseJsonObject(jsonDraft.config, copy.notifications.configJson, false) ?? {}) : draft.config;
    const rawOption = jsonDraft ? parseJsonObject(jsonDraft.option, copy.notifications.optionJson, true) : draft.option;
    const cleanOption = rawOption && Object.keys(rawOption).length ? rawOption : undefined;
    const { option: _prev, ...base } = draft;
    return {
      ...base,
      name: draft.name.trim() || provider?.label || draft.type,
      config,
      ...(cleanOption ? { option: cleanOption } : {}),
    };
  };

  const updateMap = (section: 'config' | 'option', key: string, val: unknown) => {
    const next = { ...(draft[section] ?? {}) };
    if (val === undefined || val === '') delete next[key];
    else next[key] = val;
    if (section === 'config' && draft.type === 'CustomEmail') {
      syncCustomEmailPortAndTls(next, key, val);
    }
    setDraft({ ...draft, [section]: next });
  };

  const runTest = async () => {
    setTesting(true);
    try {
      await attempt(async () => {
        const channel = materialize();
        const res = await store.api.testNotification({
          draft: {
            name: channel.name,
            type: channel.type,
            config: channel.config,
            ...(channel.option ? { option: channel.option } : {}),
          },
        });
        setFeedback(
          res.ok
            ? { kind: 'ok', text: copy.notifications.testOk(res.durationMs) }
            : { kind: 'error', text: copy.notifications.testFail(res.error ?? copy.common.unknown) },
        );
      }, setFeedback);
    } finally {
      setTesting(false);
    }
  };

  const save = async (e: Event) => {
    e.preventDefault();
    setSaving(true);
    try {
      const list = await attempt(async () => store.api.saveNotificationChannel(materialize()), setFeedback);
      if (list) props.onSaved(list);
    } finally {
      setSaving(false);
    }
  };

  const requiredOptions = (provider?.optionFields ?? []).filter((f) => f.required);
  const optionalOptions = (provider?.optionFields ?? []).filter((f) => !f.required);

  return (
    <form class="notify-form" onSubmit={save}>
      <Field label={copy.notifications.type}>
        <select aria-label={copy.notifications.type} value={draft.type} onChange={(e) => changeType((e.currentTarget as HTMLSelectElement).value)}>
          <optgroup label={copy.notifications.featuredGroup}>
            {featured.map((p) => (
              <option key={p.type} value={p.type}>
                {p.label} ({p.type})
              </option>
            ))}
          </optgroup>
          {others.length > 0 && (
            <optgroup label={copy.notifications.otherGroup}>
              {others.map((p) => (
                <option key={p.type} value={p.type}>
                  {p.label} ({p.type})
                </option>
              ))}
            </optgroup>
          )}
        </select>
      </Field>

      <Field label={copy.notifications.name}>
        <input
          type="text"
          aria-label={copy.notifications.name}
          value={draft.name}
          maxLength={LIMITS.nameLength}
          placeholder={provider?.label ?? draft.type}
          onInput={(e) => setDraft({ ...draft, name: (e.currentTarget as HTMLInputElement).value })}
        />
      </Field>

      <Field label={copy.notifications.triggers}>
        <div class="trigger-grid">
          {(['success', 'error', 'needsLogin', 'skipped'] as const).map((ev) => (
            <Toggle
              key={ev}
              label={copy.notifications.triggerLabels[ev]}
              checked={draft.triggers[ev]}
              onChange={(checked) => setDraft({ ...draft, triggers: { ...draft.triggers, [ev]: checked } })}
            />
          ))}
        </div>
      </Field>

      <Field label={copy.notifications.mode}>
        <Segmented
          label={copy.notifications.mode}
          value={mode}
          options={[
            { value: 'form', label: copy.notifications.modeForm },
            { value: 'json', label: copy.notifications.modeJson },
          ]}
          onChange={switchMode}
        />
      </Field>

      {!jsonDraft && provider ? (
        <>
          {provider.configFields.map((f) => (
            <SchemaFieldInput
              key={f.key}
              field={f}
              value={effectiveConfigValue(draft.type, draft.config, f.key)}
              onChange={(v) => updateMap('config', f.key, v)}
            />
          ))}
          {requiredOptions.map((f) => (
            <SchemaFieldInput key={f.key} field={f} value={draft.option?.[f.key]} onChange={(v) => updateMap('option', f.key, v)} />
          ))}
          {optionalOptions.length > 0 && (
            <details class="notify-advanced">
              <summary>{copy.notifications.optionDetails}</summary>
              <div class="notify-advanced-body">
                {optionalOptions.map((f) => (
                  <SchemaFieldInput key={f.key} field={f} value={draft.option?.[f.key]} onChange={(v) => updateMap('option', f.key, v)} />
                ))}
              </div>
            </details>
          )}
        </>
      ) : (
        <>
          <Field label={copy.notifications.configJson}>
            <textarea
              class="code-input"
              aria-label={copy.notifications.configJson}
              rows={6}
              value={jsonDraft?.config ?? ''}
              onInput={(e) => setJsonDraft({ config: (e.currentTarget as HTMLTextAreaElement).value, option: jsonDraft?.option ?? '' })}
            />
          </Field>
          <Field label={copy.notifications.optionJson}>
            <textarea
              class="code-input"
              aria-label={copy.notifications.optionJson}
              rows={4}
              placeholder="{}"
              value={jsonDraft?.option ?? ''}
              onInput={(e) => setJsonDraft({ config: jsonDraft?.config ?? '', option: (e.currentTarget as HTMLTextAreaElement).value })}
            />
          </Field>
        </>
      )}

      <Field label="">
        <Toggle label={copy.notifications.enabled} checked={draft.enabled} onChange={(enabled) => setDraft({ ...draft, enabled })} />
      </Field>

      {feedback && <Notice kind={feedback.kind}>{feedback.text}</Notice>}

      <div class="actions">
        <button type="button" onClick={props.onCancel}>
          {copy.common.cancel}
        </button>
        <button type="button" disabled={testing || saving} onClick={runTest}>
          {testing ? copy.notifications.testing : copy.notifications.test}
        </button>
        <button type="submit" class="primary" disabled={testing || saving}>
          {copy.common.save}
        </button>
      </div>
    </form>
  );
}

export function NotificationsPanel() {
  const [state, store] = useStore();
  const channels = state.notifications;
  const [providers, setProviders] = useState<NotificationProviderDescriptor[]>([]);
  const [editing, setEditing] = useState<NotificationChannel | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [message, setMessage] = useState<Message | null>(null);

  useEffect(() => {
    void loadProviders(store.api).then(setProviders);
  }, [store.api]);

  const providerLabel = (type: string) => providers.find((p) => p.type === type)?.label ?? type;

  const toggleEnabled = (c: NotificationChannelView) =>
    attempt(async () => {
      const { source: _source, ...plain } = c;
      store.set({ notifications: await store.api.saveNotificationChannel({ ...plain, enabled: !c.enabled }) });
    }, setMessage);

  const remove = (id: string) =>
    attempt(async () => {
      store.set({ notifications: await store.api.deleteNotificationChannel(id) });
      if (editing?.id === id) setEditing(null);
    }, setMessage);

  const testChannel = async (c: NotificationChannelView) => {
    setTestingId(c.id);
    try {
      await attempt(async () => {
        const res = await store.api.testNotification({ id: c.id });
        setMessage(
          res.ok
            ? { kind: 'ok', text: `${c.name}：${copy.notifications.testOk(res.durationMs)}` }
            : { kind: 'error', text: `${c.name}：${copy.notifications.testFail(res.error ?? copy.common.unknown)}` },
        );
      }, setMessage);
    } finally {
      setTestingId(null);
    }
  };

  return (
    <section class="panel">
      <div class="panel-head">
        <h3>{copy.notifications.title}</h3>
        {!editing && (
          <button type="button" class="primary" onClick={() => setEditing(blankChannel(providers[0]))}>
            {copy.notifications.add}
          </button>
        )}
      </div>
      <p class="hint">{copy.notifications.hint}</p>
      {message && <Notice kind={message.kind}>{message.text}</Notice>}
      {channels.length === 0 && !editing && <p class="muted">{copy.notifications.empty}</p>}
      {channels.length > 0 && (
        <ul class="notify-list">
          {channels.map((c) => {
            const events = triggerSummary(c.triggers);
            const { source: _source, ...plain } = c;
            return (
              <li class="notify-card" key={c.id}>
                <div class="panel-head">
                  <div class="row">
                    <strong>{c.name}</strong>
                    <span class="chip">{providerLabel(c.type)}</span>
                    {c.source === 'env' && <span class="chip">{copy.notifications.envChip}</span>}
                    {!c.enabled && <span class="chip">{copy.notifications.disabledChip}</span>}
                  </div>
                  <div class="actions">
                    <button type="button" disabled={testingId !== null} onClick={() => testChannel(c)}>
                      {testingId === c.id ? copy.notifications.testing : copy.notifications.test}
                    </button>
                    {c.source === 'file' && (
                      <>
                        <button type="button" onClick={() => toggleEnabled(c)}>
                          {c.enabled ? copy.notifications.disable : copy.notifications.enable}
                        </button>
                        <button type="button" onClick={() => setEditing(structuredClone(plain))}>
                          {copy.common.edit}
                        </button>
                        <button type="button" class="danger" onClick={() => remove(c.id)}>
                          {copy.common.delete}
                        </button>
                      </>
                    )}
                  </div>
                </div>
                <div class="muted notify-meta">
                  {events.length > 0 ? `${copy.notifications.triggers}：${events.join(' · ')}` : copy.notifications.noTriggers}
                  {c.source === 'env' && ` · ${copy.notifications.envHint}`}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {editing && (
        <ChannelForm
          key={editing.id}
          initial={editing}
          providers={providers}
          onCancel={() => setEditing(null)}
          onSaved={(next) => {
            store.set({ notifications: next });
            setEditing(null);
            setMessage({ kind: 'ok', text: copy.common.saved });
          }}
        />
      )}
    </section>
  );
}
