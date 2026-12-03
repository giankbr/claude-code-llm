import { useCallback, useEffect, useMemo, useState } from "react";
import type { AgentInfo, ConfigOption, Role, ThreadState } from "./api";
import { AgentIcon } from "./agentIcons";
import { Icon, useOutside } from "./ui";

type Model = { agent: string; value: string; name: string };

// What each agent offered the last time one of its threads was open, so the
// picker can list another agent's models before a thread of it exists here.
const KNOWN_KEY = "maestro.models";
const FAV_KEY = "maestro.favModels";
function load<T>(key: string, fallback: T): T {
  try { const v = JSON.parse(localStorage.getItem(key) ?? ""); return v ?? fallback; } catch { return fallback; }
}
const save = (key: string, value: unknown) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full or off */ } };

const Star = ({ on }: { on: boolean }) => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill={on ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden>
    <path d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z" />
  </svg>
);
const fmt = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "K" : String(n));

/**
 * The model control of a thread: one pill that names the model and effort, and
 * a panel to search models, switch agent, set effort, and see the context.
 */
export function ModelPicker(props: {
  agents: AgentInfo[];
  agentId?: string;
  state?: ThreadState;
  busy: boolean;
  changing: boolean;
  /** Change a setting of this thread's agent (model, effort). */
  onConfig: (configId: string, value: string) => void;
  /** Continue the thread with another agent, on `model` when given. Absent: the agent cannot be switched here. */
  onAgent?: (agent: string, model?: string) => void;
  roles: Role[];
  role?: string;
  onRole?: (id: string) => void;
  onCompact?: () => void;
}) {
  const { agents, agentId, state } = props;
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [tab, setTab] = useState(agentId ?? "");
  const [sub, setSub] = useState<"" | "effort" | "role">("");
  const close = useCallback(() => { setOpen(false); setSub(""); setQ(""); }, []);
  const ref = useOutside(close);
  useEffect(() => { if (open) setTab(agentId ?? ""); }, [open, agentId]);

  const options = state?.configOptions ?? [];
  const modelOpt: ConfigOption | undefined = options.find((c) => c.category === "model" || c.id === "model");
  const effortOpt: ConfigOption | undefined = options.find((c) => c.category === "thought_level");
  const modelName = modelOpt?.options.find((o) => o.value === modelOpt.currentValue)?.name;
  const effortName = effortOpt?.options.find((o) => o.value === effortOpt.currentValue)?.name;

  const [known, setKnown] = useState<Record<string, Model[]>>(() => load(KNOWN_KEY, {}));
  const [favs, setFavs] = useState<Model[]>(() => load(FAV_KEY, []));
  // Remember this agent's models for the next time its tab is opened from elsewhere.
  const live = useMemo<Model[]>(() => (agentId && modelOpt ? modelOpt.options.map((o) => ({ agent: agentId, value: o.value, name: o.name })) : []), [agentId, modelOpt]);
  useEffect(() => {
    if (!agentId || !live.length) return;
    setKnown((prev) => {
      if (JSON.stringify(prev[agentId]) === JSON.stringify(live)) return prev;
      const next = { ...prev, [agentId]: live };
      save(KNOWN_KEY, next);
      return next;
    });
  }, [agentId, live]);

  const acp = agents.filter((a) => a.transport === "acp");
  const modelsOf = (agent: string): Model[] => (agent === agentId && live.length ? live : known[agent] ?? []);
  const isFav = (m: Model) => favs.some((f) => f.agent === m.agent && f.value === m.value);
  const toggleFav = (m: Model) => setFavs((prev) => {
    const next = prev.some((f) => f.agent === m.agent && f.value === m.value) ? prev.filter((f) => !(f.agent === m.agent && f.value === m.value)) : [...prev, m];
    save(FAV_KEY, next);
    return next;
  });
  const isCurrent = (m: Model) => m.agent === agentId && m.value === modelOpt?.currentValue;
  const usable = (agent: string) => !!acp.find((a) => a.id === agent)?.available;
  const pick = (m: Model) => {
    if (m.agent === agentId) { if (m.value !== modelOpt?.currentValue && modelOpt) props.onConfig(modelOpt.id, m.value); }
    else props.onAgent?.(m.agent, m.value);
    close();
  };

  const query = q.trim().toLowerCase();
  const found = query ? acp.flatMap((a) => modelsOf(a.id)).filter((m) => m.name.toLowerCase().includes(query) || m.value.toLowerCase().includes(query)) : [];
  const tabAgent = acp.find((a) => a.id === tab);
  const tabModels = modelsOf(tab);
  const shownFavs = favs.filter((f) => acp.some((a) => a.id === f.agent));
  const u = state?.usage;
  const role = props.roles.find((r) => r.id === props.role);
  const roleLabel = role ? role.name : props.role === "auto" ? "Auto" : "Main agent";

  const Row = ({ m }: { m: Model }) => {
    const cur = isCurrent(m);
    const off = (m.agent !== agentId && (!props.onAgent || props.busy || !usable(m.agent))) || (m.agent === agentId && props.changing);
    return (
      <div className={"mp-row" + (cur ? " cur" : "") + (off ? " off" : "")}>
        <button className="mp-main" disabled={off} onClick={() => pick(m)} title={m.agent === agentId ? m.name : `Continue this thread with ${acp.find((a) => a.id === m.agent)?.name ?? m.agent} on ${m.name}`}>
          <AgentIcon agent={m.agent} /><span>{m.name}</span>
        </button>
        <button className={"mp-star" + (isFav(m) ? " on" : "")} onClick={() => toggleFav(m)} title={isFav(m) ? "Remove from favorites" : "Add to favorites"} aria-pressed={isFav(m)}><Star on={isFav(m)} /></button>
        {cur && effortOpt && (
          <button className={"mp-effort" + (sub === "effort" ? " on" : "")} onClick={() => setSub(sub === "effort" ? "" : "effort")} title="Effort">{effortName ?? "Effort"} <Icon.chevron className="mp-side" /></button>
        )}
      </div>
    );
  };

  // The effort choices open right under the model they belong to, once.
  let placed = false;
  const rows = (list: Model[], prefix: string) => list.flatMap((m) => {
    const out = [<Row key={prefix + m.agent + m.value} m={m} />];
    if (sub === "effort" && effortOpt && isCurrent(m) && !placed) {
      placed = true;
      out.push(
        <div className="mp-sub inrow" key={prefix + "effort"}>
          {effortOpt.options.map((o) => (
            <button key={o.value} className={o.value === effortOpt.currentValue ? "on" : ""} disabled={props.changing} title={o.description} onClick={() => { if (o.value !== effortOpt.currentValue) props.onConfig(effortOpt.id, o.value); setSub(""); }}>
              <span>{o.name}</span>{o.value === effortOpt.currentValue && <Icon.check />}
            </button>
          ))}
        </div>,
      );
    }
    return out;
  });

  return (
    <div className="mp" ref={ref}>
      <button className={"pill mp-pill" + (open ? " open" : "")} onClick={() => (open ? close() : setOpen(true))} title="Model, effort and agent">
        <AgentIcon agent={agentId} />
        <span className="mp-pm">{modelName ?? acp.find((a) => a.id === agentId)?.name ?? agentId ?? "Agent"}</span>
        {effortName && <span className="mp-pe">{effortName}</span>}
        <Icon.chevron className={"chev" + (open ? "" : " flip")} />
      </button>
      {open && (
        <div className="mp-pop" role="dialog" aria-label="Model">
          <label className="mp-search"><Icon.search /><input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search models…" spellCheck={false} /></label>
          <div className="mp-tabs" role="tablist">
            {acp.map((a) => (
              <button key={a.id} role="tab" aria-selected={tab === a.id} className={tab === a.id ? "on" : ""} disabled={!a.available} title={a.name + (a.detail ? ` (${a.detail})` : "") + (a.available ? "" : ": " + (a.reason || "not set up"))} onClick={() => { setTab(a.id); setQ(""); }}>
                <AgentIcon agent={a.id} />
              </button>
            ))}
          </div>
          <div className="mp-list">
            {query ? (
              found.length ? rows(found, "q") : <p className="mp-empty">No model matches “{q.trim()}”.</p>
            ) : (
              <>
                {shownFavs.length > 0 && <><h5>Favorites</h5>{rows(shownFavs, "f")}</>}
                <h5>{tabAgent?.name ?? "Models"}{tabAgent?.detail ? ` · ${tabAgent.detail}` : ""}</h5>
                {rows(tabModels, "t")}
                {!tabModels.length && tab === agentId && <p className="mp-empty">{state ? "This agent offers no model choice." : "Loading…"}</p>}
                {!tabModels.length && tab !== agentId && tabAgent && (
                  <div className="mp-row"><button className="mp-main" disabled={!props.onAgent || props.busy || !tabAgent.available} onClick={() => { props.onAgent?.(tabAgent.id); close(); }}>
                    <AgentIcon agent={tabAgent.id} /><span>Continue with {tabAgent.name}</span>
                  </button></div>
                )}
                {tab !== agentId && props.busy && <p className="mp-empty">Stop the running turn to switch the agent.</p>}
              </>
            )}
          </div>
          {u && u.size > 0 && (
            <div className="mp-foot">
              <span>Context</span>
              <span className="mp-ctx">{fmt(u.used)} / {fmt(u.size)} · <b>{Math.round((u.used / u.size) * 100)}%</b></span>
              {props.onCompact && <button className="btn sm" disabled={props.busy} onClick={() => { props.onCompact?.(); close(); }} title="Summarise the conversation and continue with a small context">Compact</button>}
            </div>
          )}
          {props.roles.length > 0 && props.onRole && (
            <div className="mp-foot col">
              <button className="mp-line" onClick={() => setSub(sub === "role" ? "" : "role")}><span>Role · <b>{roleLabel}</b></span><Icon.chevron className={"mp-side" + (sub === "role" ? " down" : "")} /></button>
              {sub === "role" && (
                <div className="mp-sub flat">
                  {[{ id: "main", name: "Main agent", hint: "The agent of this thread answers" }, { id: "auto", name: "Auto", hint: "A role whose keywords match, else the main agent" }, ...props.roles.map((r) => ({ id: r.id, name: r.name, hint: `@${r.id}${r.model ? " · " + r.model : ""}` }))].map((r) => {
                    const on = (props.role ?? "main") === r.id;
                    return <button key={r.id} className={on ? "on" : ""} onClick={() => { props.onRole?.(r.id); setSub(""); }}><span>{r.name}<small>{r.hint}</small></span>{on && <Icon.check />}</button>;
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
