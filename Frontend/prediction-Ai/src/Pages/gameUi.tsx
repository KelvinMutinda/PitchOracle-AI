import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { API_URL, outcomeLabel, pct, type Match } from "./match";

/** Address of the PitchOracle AI service (it also serves the live scores). */
export const ORACLE_API: string = import.meta.env.VITE_ORACLE_API ?? "http://localhost:8000";

export type Outcome = "home" | "draw" | "away";

export type LiveMatch = {
  id: number;
  competition: string;
  kickoff: string;
  status: string;
  minute: string | null;
  minute_estimated: boolean;
  score: { home: number | null; away: number | null };
  home: string | null;
  away: string | null;
};

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */
export const initials = (name = "") => {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  return (words.length === 1 ? words[0].slice(0, 3) : words[0][0] + words[1][0]).toUpperCase();
};

export const shortDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const dayLabel = (iso: string) => {
  const d = new Date(iso);
  const today = new Date();
  const tomorrow = new Date();
  tomorrow.setDate(today.getDate() + 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === tomorrow.toDateString()) return "Tomorrow";
  return shortDate(iso);
};

const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const outcomeFromScore = (h: number, a: number): Outcome => (h > a ? "home" : h < a ? "away" : "draw");

/** What really happened, from the saved score. Null until a result is entered. */
export const actualOutcome = (m: Match): Outcome | null => {
  const h = m.result?.homeGoals;
  const a = m.result?.awayGoals;
  if (typeof h !== "number" || typeof a !== "number") return null;
  return outcomeFromScore(h, a);
};

/** true / false once settled, null when we cannot tell. */
export const isCorrect = (m: Match): boolean | null => {
  if (typeof m.predictionCorrect === "boolean") return m.predictionCorrect;
  const actual = actualOutcome(m);
  const picked = m.prediction?.predictedOutcome as Outcome | undefined;
  return actual && picked ? actual === picked : null;
};

type Phase = "upcoming" | "live" | "ht" | "ft";

/** Works out what to show for a match: saved final score first, then the live feed. */
function phaseOf(m: Match, live?: LiveMatch): { phase: Phase; home: number | null; away: number | null } {
  const dbHome = m.result?.homeGoals;
  const dbAway = m.result?.awayGoals;
  if (m.status === "finished" && typeof dbHome === "number" && typeof dbAway === "number") {
    return { phase: "ft", home: dbHome, away: dbAway };
  }
  if (live) {
    const home = live.score.home ?? 0;
    const away = live.score.away ?? 0;
    if (live.status === "IN_PLAY") return { phase: "live", home, away };
    if (live.status === "PAUSED") return { phase: "ht", home, away };
    if (live.status === "FINISHED") return { phase: "ft", home, away };
  }
  return { phase: "upcoming", home: null, away: null };
}

export const isLiveNow = (m: Match, live?: LiveMatch) => {
  const { phase } = phaseOf(m, live);
  return phase === "live" || phase === "ht";
};

/* ------------------------------------------------------------------ */
/* Data hooks                                                          */
/* ------------------------------------------------------------------ */
export function useMatches(query: string) {
  const [items, setItems] = useState<Match[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`${API_URL}/api/matches?${query}`);
      if (!res.ok) throw new Error();
      const data = await res.json();
      setItems(Array.isArray(data) ? data : data.matches ?? []);
    } catch {
      setError("This could not be loaded. Check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }, [query]);

  useEffect(() => {
    load();
  }, [load]);

  return { items, loading, error, reload: load };
}

/** Live scores and match minute for today's games, refreshed every 45 seconds while the tab is open. */
export function useLiveScores() {
  const [live, setLive] = useState<LiveMatch[]>([]);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [available, setAvailable] = useState(true);

  useEffect(() => {
    let stopped = false;
    const load = async () => {
      if (document.visibilityState === "hidden") return;
      try {
        const res = await fetch(`${ORACLE_API}/matches?date=${localToday()}`);
        if (!res.ok) throw new Error();
        const data = await res.json();
        if (!stopped) {
          setLive(data.matches ?? []);
          setUpdatedAt(new Date());
          setAvailable(true);
        }
      } catch {
        if (!stopped) setAvailable(false);
      }
    };
    load();
    const id = window.setInterval(load, 45_000);
    return () => {
      stopped = true;
      window.clearInterval(id);
    };
  }, []);

  const liveFor = useCallback(
    (home: string, away: string) => live.find((l) => l.home === home && l.away === away),
    [live]
  );

  return { live, liveFor, updatedAt, available };
}

/* ------------------------------------------------------------------ */
/* Loading / error / empty wrapper                                     */
/* ------------------------------------------------------------------ */
export function Section({
  loading,
  error,
  onRetry,
  empty,
  emptyText,
  children,
}: {
  loading: boolean;
  error: string;
  onRetry: () => void;
  empty: boolean;
  emptyText: string;
  children: ReactNode;
}) {
  if (loading) {
    return (
      <ul className="gm-grid" aria-busy="true" aria-label="Loading">
        {[0, 1, 2].map((i) => (
          <li key={i}>
            <div className="gm-card gm-skeleton" />
          </li>
        ))}
      </ul>
    );
  }
  if (error) {
    return (
      <div className="hp-state">
        <p>{error}</p>
        <button type="button" className="btn btn-outline" onClick={onRetry}>
          Try again
        </button>
      </div>
    );
  }
  if (empty) return <p className="hp-state">{emptyText}</p>;
  return <>{children}</>;
}

/* ------------------------------------------------------------------ */
/* The game card (upcoming, live and finished in one design)           */
/* ------------------------------------------------------------------ */
function Crest({ name, side }: { name: string; side: "home" | "away" }) {
  return (
    <span className={`gm-crest gm-crest-${side}`} aria-hidden="true">
      {initials(name)}
    </span>
  );
}

export function GameCard({ match: m, live }: { match: Match; live?: LiveMatch }) {
  const p = m.prediction ?? {};
  const { phase, home, away } = phaseOf(m, live);
  const missing = (m.home.absences?.length ?? 0) + (m.away.absences?.length ?? 0);
  const picked = p.predictedOutcome as Outcome | undefined;

  let verdict: { text: string; good: boolean } | null = null;
  if (picked && home !== null && away !== null) {
    if (phase === "ft") {
      const ok = m.status === "finished" ? isCorrect(m) : outcomeFromScore(home, away) === picked;
      if (ok !== null) verdict = { text: ok ? "Correct" : "Missed", good: ok };
    } else if (phase === "live" || phase === "ht") {
      const ok = outcomeFromScore(home, away) === picked;
      verdict = { text: ok ? "On track" : "Behind", good: ok };
    }
  }

  const columns = [
    { key: "home", label: "Home win", prob: p.homeWin, odds: m.odds?.home },
    { key: "draw", label: "Draw", prob: p.draw, odds: m.odds?.draw },
    { key: "away", label: "Away win", prob: p.awayWin, odds: m.odds?.away },
  ] as const;

  const minute = live?.minute ? `${live.minute_estimated ? "~" : ""}${live.minute}` : "LIVE";

  return (
    <Link to={`/match/${m._id}`} className={`gm-card gm-${phase}`}>
      <div className="gm-top">
        <span className="gm-league">{m.league}</span>
        {phase === "live" && (
          <span className="gm-chip gm-chip-live">
            <i className="gm-pulse" aria-hidden="true" />
            {minute}
          </span>
        )}
        {phase === "ht" && <span className="gm-chip gm-chip-live">Half-time</span>}
        {phase === "ft" && <span className="gm-chip">Full time</span>}
        {phase === "upcoming" && (
          <span className="gm-chip">
            {dayLabel(m.kickoff)} · {clock(m.kickoff)}
          </span>
        )}
      </div>

      <div className="gm-body">
        <div className="gm-team">
          <Crest name={m.home.name} side="home" />
          <span className="gm-team-name">{m.home.name}</span>
        </div>

        {home !== null && away !== null ? (
          <div className="gm-score" aria-label={`Score ${home} to ${away}`}>
            <span>{home}</span>
            <span className="gm-score-dash">–</span>
            <span>{away}</span>
          </div>
        ) : (
          <span className="gm-vs">VS</span>
        )}

        <div className="gm-team gm-team-away">
          <Crest name={m.away.name} side="away" />
          <span className="gm-team-name">{m.away.name}</span>
        </div>
      </div>

      <div
        className="gm-bar"
        role="img"
        aria-label={`${m.home.name} ${pct(p.homeWin)}, draw ${pct(p.draw)}, ${m.away.name} ${pct(p.awayWin)}`}
      >
        <span className="gm-bar-home" style={{ width: pct(p.homeWin) }} />
        <span className="gm-bar-draw" style={{ width: pct(p.draw) }} />
        <span className="gm-bar-away" style={{ width: pct(p.awayWin) }} />
      </div>

      <div className="gm-probs">
        {columns.map((c) => (
          <div key={c.key} className={picked === c.key ? "gm-prob is-pick" : "gm-prob"}>
            <span className="gm-prob-label">{c.label}</span>
            <span className="gm-prob-value">{pct(c.prob)}</span>
            <span className="gm-prob-odds">{c.odds ? c.odds.toFixed(2) : "–"}</span>
          </div>
        ))}
      </div>

      <div className="gm-foot">
        <span className="gm-pick">
          Our pick <strong>{outcomeLabel(m, p.predictedOutcome)}</strong>
        </span>
        <span className="gm-tags">
          {verdict && <span className={verdict.good ? "gm-tag gm-tag-good" : "gm-tag gm-tag-bad"}>{verdict.text}</span>}
          {missing > 0 && <span className="gm-tag">{missing} missing</span>}
          {p.isValuePick && <span className="gm-tag gm-tag-value">Value pick</span>}
        </span>
      </div>
    </Link>
  );
}