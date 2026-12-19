import { DEFAULT_QUICK_FLOORS, EXPERIMENTS_OFF, LIMITS, type BrowseMode, type BrowserMode } from '@disco-lurk/core';
import type { ActiveRun, StoredPreset } from '@disco-lurk/server/contract';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { ConfirmDialog } from '../components/dialog';
import { Field, Notice, Segmented, Select, Toggle } from '../components/fields';
import { LogPanel } from '../components/log';
import { ExperimentsField, ExtraWaitField, InteractionField, QuickFloorsField, RunModeField, SampleField } from '../components/preset-fields';
import { LevelTable, StatsPanel } from '../components/stats';
import { apiMessage, attempt, copy, errorText, type Message } from '../copy';
import { duration, remainingText, runModeSpecText, runModeText } from '../format';
import { useStore } from '../store';

type NamingMode = { kind: 'new' | 'rename'; value: string };

function normalizePreset(p: StoredPreset): StoredPreset {
  return {
    ...p,
    unreadOnly: p.unreadOnly ?? false,
    quickFloors: p.quickFloors ?? DEFAULT_QUICK_FLOORS,
    experiments: p.experiments ?? EXPERIMENTS_OFF,
  };
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  if (Array.isArray(b)) return false;
  const oa = a as Record<string, unknown>;
  const ob = b as Record<string, unknown>;
  const ka = Object.keys(oa);
  return ka.length === Object.keys(ob).length && ka.every((k) => sameValue(oa[k], ob[k]));
}

/** The run to show for a preset: the one running now, else the newest that finished. */
function runFor(runs: Record<string, ActiveRun>, presetId: string): ActiveRun | undefined {
  const mine = Object.values(runs).filter((r) => r.presetId === presetId);
  return mine.find((r) => !r.result) ?? mine.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
}

export function RunPage() {
  const [state, store] = useStore();
  const { api } = store;
  const current = state.presets.find((p) => p.id === state.settings.currentPresetId);
  const [siteId, setSiteId] = useState(current?.siteId ?? state.sites[0]?.site.id ?? '');
  const [draft, setDraft] = useState<StoredPreset | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [pending, setPending] = useState<'start' | 'refresh' | 'save' | 'delete' | null>(null);
  const [proxy, setProxy] = useState('');
  const [naming, setNaming] = useState<NamingMode | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [, tick] = useState(0);

  const site = state.sites.find((s) => s.site.id === siteId);
  const sitePresets = state.presets.filter((p) => p.siteId === siteId);
  const profiles = state.profiles.filter((p) => p.siteId === siteId);
  const profile = profiles.find((p) => p.id === draft?.profileId);
  const stored = draft ? sitePresets.find((p) => p.id === draft.id) : undefined;
  const isSaved = stored !== undefined;
  const dirty = useMemo(() => draft !== null && (!stored || !sameValue(normalizePreset(draft), normalizePreset(stored))), [draft, stored]);
  const run = draft ? runFor(state.runs, draft.id) : undefined;
  const running = run !== undefined && !run.result;
  // A stopped run may still wait minutes for the site's statistics; a second press ends that wait.
  const canSkipWait = running && run.stopping && !run.skippingWait && run.state === 'verifying';
  const events = run ? (state.events[run.runId] ?? []) : [];
  const live = run ? state.live[run.runId] : undefined;
  const stats = run?.result?.stats ?? live?.stats;

  const clearTransient = (clearMessage = true) => {
    setNaming(null);
    setConfirmDelete(false);
    if (clearMessage) setMessage(null);
  };

  const pickSitePreset = (list: readonly StoredPreset[]) => {
    const runningId = Object.values(store.state.runs).find((r) => !r.result && r.plan.siteId === siteId)?.presetId;
    return list.find((p) => p.id === runningId) ?? (current?.siteId === siteId ? list.find((p) => p.id === current.id) : undefined) ?? list[0];
  };

  const fetchDefaultPreset = async (): Promise<StoredPreset> => ({
    ...(await api.defaultPreset(siteId)),
    profileId: profiles[0]?.id ?? null,
  });

  useEffect(() => {
    if (!siteId) return;
    clearTransient();
    const saved = pickSitePreset(sitePresets);
    if (saved) setDraft(structuredClone(saved));
    else void fetchDefaultPreset().then(setDraft, (err: unknown) => setMessage({ kind: 'error', text: errorText(err) }));
  }, [siteId]);

  useEffect(() => setProxy(profile?.proxy ?? ''), [profile?.id, profile?.proxy]);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running]);

  const categories = site?.categories ?? [];
  const selected = useMemo(() => new Set(draft?.categoryPaths ?? []), [draft]);
  const headlessOnly = state.info.headlessOnly;

  if (!site) return <Notice>{copy.dashboard.noSites}</Notice>;
  if (!draft) return <div class="muted">{copy.common.loading}</div>;

  const update = (patch: Partial<StoredPreset>) => setDraft({ ...draft, ...patch });
  const interaction = draft.interaction;

  const save = async (d: StoredPreset) => {
    const saved = await api.savePreset(d);
    await store.refreshPresets();
    return saved;
  };

  const persist = async (target: StoredPreset) => {
    setPending('save');
    const saved = await attempt(() => save(target), setMessage);
    setPending(null);
    if (!saved) return undefined;
    setDraft(structuredClone(saved));
    setMessage({ kind: 'ok', text: copy.run.presetSaved(saved.name) });
    return saved;
  };

  const start = async () => {
    if (!draft.profileId) return setMessage({ kind: 'error', text: apiMessage('no-profile') });
    clearTransient(false);
    setPending('start');
    await attempt(async () => {
      const saved = await save(draft);
      setDraft(structuredClone(saved));
      const started = await api.startRun(saved.id);
      store.set({ runs: { ...store.state.runs, [started.runId]: started } });
    }, setMessage);
    setPending(null);
  };

  const stop = () =>
    run &&
    attempt(async () => {
      const v = await api.stopRun(run.runId);
      store.set({ runs: { ...store.state.runs, [v.runId]: v } });
    }, setMessage);

  const refreshCategories = async () => {
    if (!draft.profileId) return setMessage({ kind: 'error', text: apiMessage('no-profile') });
    setPending('refresh');
    setMessage(null);
    try {
      const r = await api.refreshCategories(siteId, draft.profileId);
      await store.refreshSites();
      setMessage({ kind: r.health.status === 'ready' ? 'ok' : 'error', text: r.health.status === 'ready' ? copy.login.categoriesHint : copy.login.healthBad(copy.profiles.statuses[r.health.status] ?? r.health.status) });
    } catch (err) {
      setMessage({ kind: 'error', text: errorText(err) });
    } finally {
      setPending(null);
    }
  };

  const saveProxy = async () => {
    if (!profile || proxy === (profile.proxy ?? '')) return;
    await attempt(async () => {
      await api.patchProfile(profile.id, { proxy: proxy.trim() || null });
      await store.refreshProfiles();
    }, setMessage);
  };

  // An inline name field: WKWebView has no window.prompt.
  const submitNaming = async () => {
    if (!naming || (naming.kind === 'rename' && locked)) return;
    const trimmed = naming.value.trim();
    if (!trimmed) return;
    const target = naming.kind === 'new' ? { ...draft, id: `${siteId}-${Date.now().toString(36)}`, name: trimmed } : { ...draft, name: trimmed };
    if (await persist(target)) setNaming(null);
  };

  const deleteCurrent = async () => {
    setConfirmDelete(false);
    const target = draft;
    setPending('delete');
    const next = await attempt(async () => {
      await api.deletePreset(target.id);
      await store.refreshPresets();
      const picked = pickSitePreset(store.state.presets.filter((p) => p.siteId === siteId));
      return picked ? structuredClone(picked) : fetchDefaultPreset();
    }, setMessage);
    setPending(null);
    if (!next) return;
    setNaming(null);
    setDraft(next);
    setMessage({ kind: 'ok', text: copy.run.presetDeleted(target.name) });
  };

  const elapsedMs = run ? (run.result?.stats.elapsedMs ?? Date.now() - Date.parse(run.startedAt)) : 0;
  const remaining = run ? remainingText(run.plan.preset.runMode, run.plan.preset.browseMode, stats, elapsedMs) : null;
  const onOff = (b: boolean) => (b ? copy.run.on : copy.run.off);
  const summary = copy.run.summaryLine({
    account: profile ? `${profile.health?.username ?? profile.name}（${profile.id}）` : copy.common.none,
    browser: copy.run.browsers[headlessOnly ? 'headless' : draft.browserMode],
    target: runModeSpecText(draft.runMode),
    categories: draft.categoryPaths.length,
    unreadOnly: draft.unreadOnly === true,
    like: onOff(interaction.like.enabled),
    reply: onOff(interaction.reply.enabled),
  });
  const busy = pending === 'start' || pending === 'save' || pending === 'delete';
  const locked = running || busy;

  return (
    <div class="page run-page">
      <h1>{copy.run.title}</h1>
      <div class="columns">
        <form class="panel settings-form" onSubmit={(e) => e.preventDefault()} aria-label={copy.run.title}>
          {/* Site/preset switching and save-as-new stay unlocked while running so another run can start alongside it. */}
          <fieldset disabled={busy}>
            <Field label={copy.run.site}>
              <Select label={copy.run.site} value={siteId} options={state.sites.map((s) => ({ value: s.site.id, label: s.site.displayName }))} onChange={setSiteId} />
            </Field>
            <Field label={copy.run.preset}>
              <div class="row">
                <Select
                  label={copy.run.preset}
                  value={draft.id}
                  options={[...sitePresets.filter((p) => p.id !== draft.id), draft].map((p) => ({ value: p.id, label: p.name }))}
                  onChange={(id) => {
                    const p = sitePresets.find((x) => x.id === id);
                    if (p) {
                      setDraft(structuredClone(p));
                      clearTransient();
                    }
                  }}
                />
                {naming === null ? (
                  <>
                    <button type="button" disabled={locked} onClick={() => setNaming({ kind: 'rename', value: draft.name })}>
                      {copy.run.renamePreset}
                    </button>
                    <button type="button" onClick={() => setNaming({ kind: 'new', value: `${draft.name} 2` })}>
                      {copy.run.newPreset}
                    </button>
                    <button type="button" class="danger" disabled={!isSaved || locked} onClick={() => setConfirmDelete(true)}>
                      {copy.run.deletePreset}
                    </button>
                  </>
                ) : (
                  <>
                    <input
                      type="text"
                      aria-label={naming.kind === 'new' ? copy.run.newPresetName : copy.run.renamePresetName}
                      value={naming.value}
                      maxLength={LIMITS.nameLength}
                      disabled={naming.kind === 'rename' && locked}
                      onInput={(e) => setNaming({ ...naming, value: (e.currentTarget as HTMLInputElement).value })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void submitNaming();
                        } else if (e.key === 'Escape') {
                          setNaming(null);
                        }
                      }}
                    />
                    <button type="button" class="primary" disabled={!naming.value.trim() || (naming.kind === 'rename' && locked)} onClick={() => void submitNaming()}>
                      {copy.common.save}
                    </button>
                    <button type="button" onClick={() => setNaming(null)}>
                      {copy.common.cancel}
                    </button>
                  </>
                )}
              </div>
            </Field>
          </fieldset>
          <fieldset disabled={locked}>
            <Field label={copy.run.profile} hint={profiles.length === 0 ? copy.run.noProfile : undefined}>
              <div class="row">
                <Select
                  label={copy.run.profile}
                  value={draft.profileId ?? ''}
                  options={[{ value: '', label: '—' }, ...profiles.map((p) => ({ value: p.id, label: `${p.name}${p.health?.username ? ` · ${p.health.username}` : ''}` }))]}
                  onChange={(v) => update({ profileId: v || null })}
                />
                {profile && <span class={`chip status-${profile.status}`}>{copy.profiles.statuses[profile.status]}</span>}
              </div>
            </Field>
            <Field label={copy.run.proxy} hint={copy.run.proxyHint}>
              <input type="text" aria-label={copy.run.proxy} value={proxy} disabled={!profile} placeholder="http://127.0.0.1:7890" onInput={(e) => setProxy((e.currentTarget as HTMLInputElement).value)} onBlur={saveProxy} />
            </Field>
            <Field label={copy.run.categories} hint={site.site.categorySource === 'builtin' ? copy.run.categoriesBuiltin : copy.run.categoriesDiscovered}>
              <div class="row">
                <button type="button" onClick={() => update({ categoryPaths: categories.map((c) => c.path) })}>
                  {copy.run.selectAll}
                </button>
                <button type="button" onClick={() => update({ categoryPaths: [] })}>
                  {copy.run.selectNone}
                </button>
                {site.site.categorySource === 'discovered' && (
                  <button type="button" onClick={refreshCategories} disabled={pending === 'refresh'}>
                    {pending === 'refresh' ? copy.run.refreshing : copy.run.refreshCategories}
                  </button>
                )}
              </div>
              {categories.length === 0 && <div class="hint">{copy.run.noCategories}</div>}
              <div class="category-grid">
                {categories.map((c) => (
                  <label key={c.path} class={`chip${selected.has(c.path) ? ' on' : ''}`}>
                    <input
                      type="checkbox"
                      checked={selected.has(c.path)}
                      onChange={(e) => {
                        const on = (e.currentTarget as HTMLInputElement).checked;
                        update({ categoryPaths: on ? [...draft.categoryPaths, c.path] : draft.categoryPaths.filter((p) => p !== c.path) });
                      }}
                    />
                    {c.name}
                  </label>
                ))}
              </div>
            </Field>
            <RunModeField value={draft.runMode} browseMode={draft.browseMode} onChange={(runMode) => update({ runMode })} />
            <Field label={copy.run.browseMode}>
              <Segmented label={copy.run.browseMode} value={draft.browseMode} options={(['deep', 'quick'] as BrowseMode[]).map((m) => ({ value: m, label: copy.run.browseModes[m] }))} onChange={(browseMode) => update({ browseMode })} />
              {draft.browseMode === 'quick' && (
                <div class="sub">
                  <QuickFloorsField value={draft.quickFloors ?? DEFAULT_QUICK_FLOORS} onChange={(quickFloors) => update({ quickFloors })} />
                </div>
              )}
            </Field>
            <Field label={copy.run.topicFilter} hint={copy.run.unreadOnlyHint}>
              <Toggle label={copy.run.unreadOnly} checked={draft.unreadOnly === true} onChange={(unreadOnly) => update({ unreadOnly })} />
            </Field>
            <Field label={copy.run.interaction}>
              <InteractionField value={interaction} onChange={(i) => update({ interaction: i })} />
              <ExtraWaitField value={draft.extraWait} onChange={(extraWait) => update({ extraWait })} />
            </Field>
            <Field label={copy.run.browser} hint={headlessOnly ? copy.run.headlessOnlyHint : undefined}>
              <Segmented
                label={copy.run.browser}
                value={headlessOnly ? 'headless' : draft.browserMode}
                options={(['headed', 'headless'] as BrowserMode[]).map((m) => ({ value: m, label: copy.run.browsers[m], disabled: headlessOnly && m === 'headed' }))}
                onChange={(browserMode) => update({ browserMode })}
              />
            </Field>
            <details class="advanced">
              <summary>{copy.run.advanced}</summary>
              <SampleField value={draft.samplePerCategory} onChange={(samplePerCategory) => update({ samplePerCategory })} />
              <ExperimentsField value={draft.experiments ?? EXPERIMENTS_OFF} onChange={(experiments) => update({ experiments })} />
            </details>
          </fieldset>
        </form>

        <div class="run-side">
          <div class="panel">
            <div class="panel-head">
              <h3>{copy.run.summary}</h3>
              {dirty && !running && <span class="chip">{copy.run.presetUnsaved}</span>}
            </div>
            <p class="summary">{summary}</p>
            {message && <Notice kind={message.kind}>{message.text}</Notice>}
            <div class="actions">
              {running ? (
                <button type="button" class="danger big" onClick={stop} disabled={run.stopping && !canSkipWait}>
                  {canSkipWait ? copy.run.skipWait : run.stopping ? copy.run.stopping : copy.run.stop}
                </button>
              ) : (
                <>
                  <button type="button" class="primary big" onClick={start} disabled={busy}>
                    {pending === 'start' ? copy.run.starting : copy.run.start}
                  </button>
                  <button type="button" class="big" onClick={() => void persist(draft)} disabled={busy || !dirty}>
                    {pending === 'save' ? copy.run.savingPreset : copy.run.savePreset}
                  </button>
                </>
              )}
            </div>
          </div>
          {run && (
            <div class="panel">
              <div class="panel-head">
                <h3>{running ? copy.states[run.state] : copy.run.lastRun}</h3>
                <span class={`chip state-${run.state}`}>{copy.states[run.state]}</span>
              </div>
              <div class="kv">
                <span>{copy.run.target}</span>
                <span>
                  {runModeText(run.plan.preset.runMode)}
                  {run.plan.preset.runMode.kind === 'topics' ? ` · ${copy.run.topicsHint[run.plan.preset.browseMode]}` : ''}
                </span>
                <span>{copy.run.elapsed}</span>
                <span>{duration(elapsedMs)}</span>
                {remaining !== null && (
                  <>
                    <span>{copy.run.remaining}</span>
                    <span>{remaining}</span>
                  </>
                )}
                {run.result && (
                  <>
                    <span>{copy.history.cause}</span>
                    <span>
                      {copy.stopCauses[run.result.stopCause] ?? run.result.stopCause}
                      {run.result.failure ? ` · ${copy.errors[run.result.failure.code]}：${run.result.failure.message}` : ''}
                    </span>
                  </>
                )}
              </div>
            </div>
          )}
          {stats && <StatsPanel stats={stats} />}
          {run && <LevelTable levels={run.result?.levels ?? live?.levels ?? { initial: null, final: null }} baseline={run.result?.baseline ?? null} stats={stats} events={events} />}
        </div>
      </div>
      {run && <LogPanel api={api} runId={run.runId} events={events} />}
      {!run && <p class="muted">{copy.run.noRun}</p>}
      {confirmDelete && (
        <ConfirmDialog
          title={copy.run.deletePreset}
          confirmLabel={copy.common.delete}
          danger
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => void deleteCurrent()}
        >
          <p>{copy.run.deletePresetBody(draft.name)}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
