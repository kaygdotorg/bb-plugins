// Settings › Server › Models (Q68): the model behind each job on the Honcho server, a preset for
// an OpenAI-compatible endpoint applied to every job, and provider keys entered through bb's
// secrets form. Saving is a planned change (backup, write, restart, check, roll back on failure).
// No key value ever reaches this page: only whether each key is set.
import { useEffect, useMemo, useState } from "react";
import type { ModelJobView, ModelsView } from "../lib/server/models";
import { MODEL_PRESETS, presetChanges } from "../lib/server/model-presets";
import { activeInterval, onActive, useAction, useMemoryRpc, useRemote } from "./data";
import { Badge, Button, Card, Loading, Offline, Section, cx, inputClass } from "./primitives";
import { useServerPlan } from "./server";

type Changes = Record<string, string>;
const KEY_NAME = /^[A-Z][A-Z0-9_]{0,100}_API_KEY$/;

function endpointWords(job: ModelJobView): string {
  if (job.baseUrl) return job.baseUrl;
  return job.transport === "openai" ? "OpenAI" : job.transport === "anthropic" ? "Anthropic" : job.transport === "gemini" ? "Google Gemini" : job.transport ?? "Default";
}

function JobRow({ job, draft, onDraft, keySet }: { job: ModelJobView; draft: Changes; onDraft(next: Changes): void; keySet: boolean }) {
  const [open, setOpen] = useState(false);
  if (!job.prefix) {
    return (
      <div className="space-y-0.5 px-3 py-2.5">
        <p className="text-sm leading-5">{job.label}</p>
        <p className="text-xs text-muted-foreground">{job.hint}</p>
      </div>
    );
  }
  const p = job.prefix;
  const model = draft[p + "MODEL"] ?? job.model ?? "";
  const baseUrl = draft[p + "OVERRIDES__BASE_URL"] ?? job.baseUrl ?? "";
  const keyVar = draft[p + "OVERRIDES__API_KEY_ENV"] ?? job.key.variable ?? "";
  const set = (name: string, value: string) => onDraft({ ...draft, [p + name]: value });
  const changed = Object.keys(draft).some((n) => n.startsWith(p));
  const id = `memory-model-${job.id}`;
  return (
    <div className="space-y-2 px-3 py-2.5">
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-sm leading-5">{job.label}{changed ? <span className="ml-2"><Badge tone="warn">Not saved</Badge></span> : null}</p>
          <p className="text-xs text-muted-foreground">{job.hint}</p>
        </div>
        <Button variant="ghost" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>{open ? "Done" : "Change"}</Button>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
        <dt className="text-muted-foreground">Model</dt><dd className="min-w-0 break-all font-mono">{model || "Default"}{job.usesDefault && !changed ? <span className="ml-1 font-sans text-muted-foreground">(Honcho's default)</span> : null}</dd>
        <dt className="text-muted-foreground">Endpoint</dt><dd className="min-w-0 break-all font-mono">{baseUrl || endpointWords(job)}</dd>
        <dt className="text-muted-foreground">Key</dt><dd>{keyVar ? <><span className="font-mono">{keyVar}</span> <Badge tone={keySet ? "good" : "bad"}>{keySet ? "Set" : "Missing"}</Badge></> : "None"}</dd>
        {job.hidden.length ? <><dt className="text-muted-foreground">Hidden</dt><dd>{job.hidden.length} value{job.hidden.length === 1 ? "" : "s"} looked like a key, so bb doesn't show {job.hidden.length === 1 ? "it" : "them"}.</dd></> : null}
      </dl>
      {open ? (
        <div id={id} className="grid gap-2 sm:grid-cols-3">
          <label className="block space-y-1 text-xs">Model<input className={cx(inputClass, "font-mono")} value={model} spellCheck={false} autoComplete="off" onChange={(e) => set("MODEL", e.target.value.trim())} /></label>
          <label className="block space-y-1 text-xs">Endpoint (base URL)<input className={cx(inputClass, "font-mono")} value={baseUrl} placeholder="Provider default" spellCheck={false} autoComplete="off" onChange={(e) => set("OVERRIDES__BASE_URL", e.target.value.trim())} /></label>
          <label className="block space-y-1 text-xs">Key name<input className={cx(inputClass, "font-mono")} value={keyVar} placeholder="LLM_OPENAI_API_KEY" spellCheck={false} autoComplete="off" onChange={(e) => set("OVERRIDES__API_KEY_ENV", e.target.value.trim().toUpperCase())} /></label>
        </div>
      ) : null}
    </div>
  );
}

/** One provider key: whether the server has it, and "Enter key", which opens bb's secrets form. */
function ProviderKey({ name, onServer, entered, sending, onSend, onEnter, busy }: { name: string; onServer: boolean; entered: boolean; sending: boolean; onSend(next: boolean): void; onEnter(): void; busy: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 py-2.5">
      <span className="min-w-0 flex-1 text-sm leading-5 font-mono">{name}</span>
      <Badge tone={onServer ? "good" : "bad"}>{onServer ? "On the server" : "Not on the server"}</Badge>
      {entered ? (
        <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" checked={sending} onChange={(e) => onSend(e.target.checked)} />Send the key you entered</label>
      ) : null}
      <Button disabled={busy} onClick={onEnter}>{entered ? "Enter again" : "Enter key"}</Button>
    </div>
  );
}

export function ServerModels() {
  const remote = useRemote("server.models.get", {}, { live: false, pollMs: 0 });
  const rpc = useMemoryRpc();
  const { busy, error, run } = useAction();
  const [draft, setDraft] = useState<Changes>({});
  const [presetId, setPresetId] = useState(MODEL_PRESETS[0]!.id);
  const preset = MODEL_PRESETS.find((p) => p.id === presetId)!;
  const [presetUrl, setPresetUrl] = useState(preset.baseUrl);
  const [presetModel, setPresetModel] = useState(preset.model);
  const [presetKey, setPresetKey] = useState(preset.keyVariable);
  const [presetEmbedding, setPresetEmbedding] = useState("");
  const [sendKeys, setSendKeys] = useState<Record<string, boolean>>({});
  const [entered, setEntered] = useState<string[]>([]);
  const [waitingFor, setWaitingFor] = useState<string | null>(null);
  const plans = useServerPlan(() => { setDraft({}); setSendKeys({}); void remote.refetch(); });
  useEffect(() => { setPresetUrl(preset.baseUrl); setPresetModel(preset.model); setPresetKey(preset.keyVariable); setPresetEmbedding(preset.embeddingModel ?? ""); }, [presetId]);

  const view: ModelsView | null = remote.data;
  const keyNames = useMemo(() => {
    const names = new Set<string>();
    for (const k of view?.providerKeys ?? []) names.add(k.name);
    for (const j of view?.jobs ?? []) if (j.key.variable) names.add(j.key.variable);
    for (const [n, v] of Object.entries(draft)) if (n.endsWith("OVERRIDES__API_KEY_ENV") && KEY_NAME.test(v)) names.add(v);
    return [...names].filter((n) => KEY_NAME.test(n)).sort();
  }, [view, draft]);

  // While bb's secrets form is open in a chat, check every few seconds whether the key arrived (names only).
  useEffect(() => {
    if (!waitingFor) return;
    let stop = false;
    const tick = async () => {
      try {
        const { set } = await rpc.call("server.models.keyStatus", { names: keyNames });
        if (stop) return;
        setEntered(set);
        if (set.includes(waitingFor)) { setSendKeys((s) => ({ ...s, [waitingFor]: true })); setWaitingFor(null); }
      } catch { /* try again on the next tick */ }
    };
    void tick();
    // Waiting for a key the user types in another chat: check while they're here, and on coming back.
    const stopTimer = activeInterval(() => void tick(), 4_000);
    const stopActive = onActive(() => void tick());
    return () => { stop = true; stopTimer(); stopActive(); };
  }, [waitingFor, keyNames.join(",")]);
  useEffect(() => {
    if (!keyNames.length) return;
    void rpc.call("server.models.keyStatus", { names: keyNames }).then((r) => setEntered(r.set), () => undefined);
  }, [keyNames.join(",")]);

  if (!view) return remote.error ? <Offline message={remote.error} onRetry={() => void remote.refetch()} /> : <Loading what="the server's models" />;
  const onServer = (name: string) => view.providerKeys.some((k) => k.name === name && k.set);

  const pendingSet = Object.fromEntries(Object.entries(draft).filter(([n, v]) => v !== "" && !(n.endsWith("OVERRIDES__API_KEY_ENV") && !KEY_NAME.test(v))));
  // An emptied field is cleared on the server, so Honcho's default applies again.
  const pendingUnset = Object.entries(draft).filter(([, v]) => v === "").map(([n]) => n);
  const pendingKeys = keyNames.filter((n) => sendKeys[n] && entered.includes(n)).map((name) => ({ name }));
  const hasChanges = Object.keys(pendingSet).length + pendingUnset.length + pendingKeys.length > 0;

  const review = () => plans.start("models", { set: pendingSet, unset: pendingUnset, keys: pendingKeys });
  const enterKey = (name: string) => void run(`key:${name}`, async () => {
    await rpc.call("server.models.requestKey", { name });
    setWaitingFor(name);
  });
  const applyPreset = () => {
    setDraft((d) => ({ ...d, ...presetChanges({ baseUrl: presetUrl.trim(), model: presetModel.trim(), keyVariable: presetKey.trim(), embeddingModel: presetEmbedding.trim() || null }) }));
  };
  const presetReady = !!presetModel.trim() && KEY_NAME.test(presetKey.trim()) && (presetId !== "custom" || /^https?:\/\//.test(presetUrl.trim()));

  return (
    <div className="space-y-5">
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}

      <Section title="Models" hint={`What the server at ${view.target} uses for each job.`}>
        <Card className="divide-y divide-border">
          {view.jobs.map((job) => <JobRow key={job.id} job={job} draft={draft} onDraft={setDraft} keySet={(() => { const v = draft[(job.prefix ?? "") + "OVERRIDES__API_KEY_ENV"] ?? job.key.variable; return !!v && onServer(v); })()} />)}
        </Card>
      </Section>

      <Section title="Use one endpoint for every job" hint="Any OpenAI-compatible service works.">
        <Card className="space-y-2 p-3">
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="block space-y-1 text-xs">Service
              <select className={inputClass} value={presetId} onChange={(e) => setPresetId(e.target.value)}>
                {MODEL_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
              </select>
            </label>
            <label className="block space-y-1 text-xs">Endpoint (base URL)<input className={cx(inputClass, "font-mono")} value={presetUrl} placeholder="https://example.com/v1" spellCheck={false} autoComplete="off" onChange={(e) => setPresetUrl(e.target.value)} /></label>
            <label className="block space-y-1 text-xs">Model<input className={cx(inputClass, "font-mono")} value={presetModel} spellCheck={false} autoComplete="off" onChange={(e) => setPresetModel(e.target.value)} /></label>
            <label className="block space-y-1 text-xs">Key name<input className={cx(inputClass, "font-mono")} value={presetKey} spellCheck={false} autoComplete="off" onChange={(e) => setPresetKey(e.target.value.toUpperCase())} /></label>
            <label className="block space-y-1 text-xs sm:col-span-2">Embedding model (leave empty to keep the current one)<input className={cx(inputClass, "font-mono")} value={presetEmbedding} spellCheck={false} autoComplete="off" onChange={(e) => setPresetEmbedding(e.target.value)} /></label>
          </div>
          <p className="text-xs text-muted-foreground">Changing the embedding model makes earlier search data unusable until it's rebuilt. Keep it unless you know you need a new one.</p>
          <Button disabled={!presetReady} onClick={applyPreset}>Apply to all jobs</Button>
        </Card>
      </Section>

      <Section title="Provider keys" hint="Entered in bb's secure form. bb never shows them and doesn't keep them in its settings.">
        <Card className="divide-y divide-border">
          {keyNames.length ? keyNames.map((name) => (
            <ProviderKey key={name} name={name} onServer={onServer(name)} entered={entered.includes(name)} sending={!!sendKeys[name]} busy={busy !== null}
              onSend={(next) => setSendKeys((s) => ({ ...s, [name]: next }))} onEnter={() => enterKey(name)} />
          )) : <p className="px-3 py-2.5 text-xs text-muted-foreground">No job names a key yet.</p>}
        </Card>
        {waitingFor ? <p role="status" className="text-xs">bb opened a chat with its secure form for <span className="font-mono">{waitingFor}</span>. Enter the key there; this page notices when it's done.</p> : null}
      </Section>

      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={!hasChanges || busy !== null || plans.busy !== null || plans.open} onClick={review}>Review changes</Button>
        <Button variant="ghost" disabled={!hasChanges || busy !== null || plans.open} onClick={() => { setDraft({}); setSendKeys({}); }}>Discard</Button>
        <p className="text-xs text-muted-foreground">You see every step before anything changes. The server's settings file is copied first and put back if the restart fails.</p>
      </div>
      {plans.error ? <p role="alert" className="text-xs text-destructive">{plans.error}</p> : null}
      {plans.dialog}
    </div>
  );
}
