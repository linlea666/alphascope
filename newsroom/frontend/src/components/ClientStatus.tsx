import { getTranslations } from "next-intl/server";
import { fmtTime } from "@/lib/format";

export type ClientState = { client?: string; version?: string | null; x_handle?: string | null; state: string;
  detail?: string | null; posted_today?: number | null; pending_results?: number | null };

const ONLINE_MS = 2 * 60_000; // the extension beats every 30 seconds while its browser runs
const STATES = ["idle", "waiting", "cooldown", "posting", "dry_run", "paused", "error"];

/** What a browser extension last reported (docs/15 §3.6): online or not, its X account, what it is doing. */
export async function ClientStatus({ state, at, now, locale, waiting = 0 }: { state: ClientState | null; at: string | null;
  now: number; locale: string; waiting?: number }) {
  const t = await getTranslations("client");
  // posts this extension's accounts have ready while it is away: the publisher that should be running isn't
  const stranded = waiting > 0 && <span className="ml-1 text-down">{t("stranded", { n: waiting })}</span>;
  if (!state || !at) return <span className="text-muted">{t("never")}{stranded}</span>;
  const online = now - new Date(at).getTime() < ONLINE_MS;
  const bits = [state.x_handle ? `@${state.x_handle}` : null, STATES.includes(state.state) ? t(`state.${state.state}`) : state.state,
    state.posted_today != null ? t("today", { n: state.posted_today }) : null,
    state.pending_results ? t("pending", { n: state.pending_results }) : null].filter(Boolean);
  return (
    <span title={state.detail ?? undefined}>
      <span className={online ? (state.state === "error" || state.state === "paused" ? "text-warn" : "text-up") : "text-down"}>
        ● {online ? t("online") : t("offline", { at: fmtTime(at, locale) })}
      </span>
      {!online && stranded}
      {online && <span className="ml-1 text-muted">{bits.join(" · ")}</span>}
      {state.detail && (state.state === "error" || state.state === "paused") && <span className="ml-1 text-warn">{state.detail}</span>}
    </span>
  );
}
