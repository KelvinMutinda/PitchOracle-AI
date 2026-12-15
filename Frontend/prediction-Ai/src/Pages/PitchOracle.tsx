import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";


const API = import.meta.env.VITE_ORACLE_API ?? "https://pitchoracle-ai-model.onrender.com"; // PitchOracle AI service
const NODE_API = import.meta.env.VITE_API_URL ?? "https://pitchoracle-ai.onrender.com";      // Node/Mongo server

type Team = { name: string; league: string };
type Probs = { H: number; D: number; A: number };
type Market = { market: string; code: string; label: string; prob: number; fair_odds: number };
type Form = { pts: number; gf: number; ga: number; sh: number; cor: number; cora: number };
type Analysis = {
  home: string;
  away: string;
  probs: Probs;
  markets: Market[];
  best_pick: Market;
  expected_goals: { home: number; away: number; total: number };
  expected_corners: { home: number; away: number; total: number };
  h2h: { n: number; pts: number; goals: number; gd: number };
  form: { home: Form; away: Form };
  elo: { home: number; away: number };
};
type Leg = Market & { fixture: string; home: string; away: string };
type Slip = {
  name: string;
  description: string;
  legs: Leg[];
  combined_prob: number;
  combined_fair_odds: number;
  n_legs: number;
  expected_legs: number;
  prob_all_but_one: number;
};
type MatchRow = {
  id: number;
  competition: string;
  kickoff: string;
  status: string;
  minute: string | null;
  minute_estimated: boolean;
  score: { home: number | null; away: number | null };
  home_api: string;
  away_api: string;
  home: string | null;
  away: string | null;
  analyzable: boolean;
};
type MarketReport = {
  label: string;
  n_test: number;
  accuracy: number;
  baseline_accuracy: number;
  log_loss: number;
  baseline_log_loss: number;
  confidence: { threshold: number; matches: number; hit_rate: number }[];
};
type Metrics = { trained_on: number; test_from: string; matches: number; markets: Record<string, MarketReport> };
type DatasetSummary = {
  available: boolean;
  matches?: number;
  from?: string;
  to?: string;
  leagues?: { league: string; matches: number }[];
  files: string[];
  with_corners?: number;
};
type DatasetRow = Record<string, string | number | null>;
type Pair = { home: string; away: string; kickoff?: string; league?: string; sample?: boolean };
type LegState = "won" | "lost" | "live" | "pending";

const MAX_RANGE_DAYS = 7;

const pct = (x: number) => `${Math.round(x * 100)}%`;
const pairKey = (p: Pair) => `${p.home}|${p.away}`;
const legKey = (l: Leg) => `${l.home}|${l.away}|${l.code}`;

/** "2026/27" for a kick-off in December 2026, "2025/26" for May 2026 */
const seasonFor = (iso: string) => {
  const d = new Date(iso);
  const y = d.getFullYear();
  const start = d.getMonth() >= 6 ? y : y - 1;
  return `${start}/${String(start + 1).slice(2)}`;
};

const fmt = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const todayStr = () => fmt(new Date());
const shiftDate = (from: string, days: number) => {
  const d = new Date(`${from}T12:00:00`);
  d.setDate(d.getDate() + days);
  return fmt(d);
};

async function request<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(
    `${API}${path}`,
    body === undefined
      ? undefined
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
  );
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail ?? `Request failed (${res.status})`);
  }
  return res.json() as Promise<T>;
}

/** Did a leg win, given a finished score? Corner markets can't be checked from the score alone. */
function legResult(code: string, h: number, a: number): "won" | "lost" | "n/a" {
  const goals = h + a;
  const ok = (v: boolean) => (v ? "won" : "lost");
  switch (code) {
    case "H": return ok(h > a);
    case "A": return ok(a > h);
    case "1X": return ok(h >= a);
    case "X2": return ok(a >= h);
    case "O1.5": return ok(goals > 1.5);
    case "O2.5": return ok(goals > 2.5);
    case "U2.5": return ok(goals < 2.5);
    case "BTTS": return ok(h > 0 && a > 0);
    default: return "n/a";
  }
}

function statusText(m: MatchRow): string {
  switch (m.status) {
    case "IN_PLAY": return m.minute ? `LIVE ${m.minute_estimated ? "~" : ""}${m.minute}` : "LIVE";
    case "PAUSED": return "Half-time";
    case "FINISHED": return "Full time";
    case "SCHEDULED":
    case "TIMED":
      return new Date(m.kickoff).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    default: return m.status.charAt(0) + m.status.slice(1).toLowerCase();
  }
}

const isLive = (m: MatchRow) => m.status === "IN_PLAY" || m.status === "PAUSED";
const hasScore = (m: MatchRow) => m.score.home !== null && m.score.away !== null;

function ProbBar({ p }: { p: Probs }) {
  return (
    <div className="pw-prob">
      <div className="pw-bar" role="img" aria-label={`Home ${pct(p.H)}, draw ${pct(p.D)}, away ${pct(p.A)}`}>
        <div className="pw-seg pw-seg-h" style={{ width: `${p.H * 100}%` }} />
        <div className="pw-seg pw-seg-d" style={{ width: `${p.D * 100}%` }} />
        <div className="pw-seg pw-seg-a" style={{ width: `${p.A * 100}%` }} />
      </div>
      <div className="pw-prob-labels">
        <span>Home <b>{pct(p.H)}</b></span>
        <span>Draw <b>{pct(p.D)}</b></span>
        <span>Away <b>{pct(p.A)}</b></span>
      </div>
    </div>
  );
}

function Tile({ value, label }: { value: string | number; label: string }) {
  return (
    <div className="pw-tile">
      <span className="pw-tile-v">{value}</span>
      <span className="pw-tile-l">{label}</span>
    </div>
  );
}

export default function PitchOracle() {
  const [teams, setTeams] = useState<Team[]>([]);
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [date, setDate] = useState(todayStr());
  const [matches, setMatches] = useState<MatchRow[]>([]);
  const [liveOn, setLiveOn] = useState(true);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [loadingMatches, setLoadingMatches] = useState(false);
  const [matchError, setMatchError] = useState("");
  const [selected, setSelected] = useState<Pair[]>([]);
  const [loadFrom, setLoadFrom] = useState(todayStr());
  const [loadTo, setLoadTo] = useState(todayStr());
  const [loadingRange, setLoadingRange] = useState(false);
  const [loadNote, setLoadNote] = useState("");
  const [mHome, setMHome] = useState("");
  const [mAway, setMAway] = useState("");
  const [analysis, setAnalysis] = useState<Analysis[]>([]);
  const [slips, setSlips] = useState<Slip[]>([]);
  const [slipsNote, setSlipsNote] = useState("");
  const [mySlip, setMySlip] = useState<Leg[]>([]);
  const [odds, setOdds] = useState<Record<string, string>>({});
  const [stake, setStake] = useState("100");
  const [slipGames, setSlipGames] = useState("8");
  const [manualTime, setManualTime] = useState("15:00");
  const [publishNow, setPublishNow] = useState(true);
  const [publishing, setPublishing] = useState(false);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [dsOpen, setDsOpen] = useState(false);
  const [dsSummary, setDsSummary] = useState<DatasetSummary | null>(null);
  const [dsLeague, setDsLeague] = useState("");
  const [dsRows, setDsRows] = useState<DatasetRow[]>([]);

  const teamLeague = useMemo(() => Object.fromEntries(teams.map((t) => [t.name, t.league])), [teams]);

  const groups = useMemo(() => {
    const g: Record<string, Team[]> = {};
    teams.forEach((t) => (g[t.league] ??= []).push(t));
    return g;
  }, [teams]);

  // ---------- load model info once ----------
  useEffect(() => {
    Promise.all([request<{ teams: Team[] }>("/teams"), request<Metrics>("/metrics")])
      .then(([t, m]) => {
        setTeams(t.teams);
        setMetrics(m);
      })
      .catch(() => setError(`Cannot reach the PitchOracle API at ${API}.`));
  }, []);

  // ---------- matchday fixtures + live scores ----------
  const loadMatches = useCallback(
    async (silent = false) => {
      if (!silent) setLoadingMatches(true);
      try {
        const r = await request<{ matches: MatchRow[] }>(`/matches?date=${date}`);
        setMatches(r.matches);
        setMatchError("");
        setUpdatedAt(new Date());
      } catch (e) {
        setMatchError((e as Error).message);
      } finally {
        if (!silent) setLoadingMatches(false);
      }
    },
    [date]
  );

  useEffect(() => {
    void loadMatches();
  }, [loadMatches]);

  useEffect(() => {
    if (!liveOn || date !== todayStr()) return;
    const id = window.setInterval(() => void loadMatches(true), 60_000);
    return () => window.clearInterval(id);
  }, [liveOn, date, loadMatches]);

  const matchFor = (home: string, away: string) => matches.find((m) => m.home === home && m.away === away);

  // ---------- choosing fixtures ----------
  const isSelected = (p: Pair) => selected.some((s) => pairKey(s) === pairKey(p));

  const toggleSelected = (p: Pair) =>
    setSelected((list) => (list.some((s) => pairKey(s) === pairKey(p)) ? list.filter((s) => pairKey(s) !== pairKey(p)) : [...list, p]));

  const pairOf = (m: MatchRow): Pair | null =>
    m.home && m.away ? { home: m.home, away: m.away, kickoff: m.kickoff, league: m.competition } : null;

  const selectAll = () => {
    const pairs = matches.map(pairOf).filter((p): p is Pair => p !== null);
    setSelected((list) => [...list, ...pairs.filter((p) => !list.some((s) => pairKey(s) === pairKey(p)))]);
  };

  const addManual = () => {
    setError("");
    if (!mHome || !mAway) return setError("Choose both teams.");
    if (mHome === mAway) return setError("Choose two different teams.");
    if (!isSelected({ home: mHome, away: mAway })) {
      const kickoff = new Date(`${date}T${manualTime}`).toISOString();
      setSelected((l) => [...l, { home: mHome, away: mAway, kickoff, league: teamLeague[mHome] }]);
    }
    setMHome("");
    setMAway("");
  };

  // Loads the real games for every day from "From" to "To" into the selection.
  const loadRange = async () => {
    setError("");
    setLoadNote("");
    if (!loadFrom || !loadTo) return setError("Choose both dates.");
    if (loadTo < loadFrom) return setError("The end date must be on or after the start date.");

    const days: string[] = [];
    for (let d = loadFrom; d <= loadTo && days.length <= MAX_RANGE_DAYS; d = shiftDate(d, 1)) days.push(d);
    if (days.length > MAX_RANGE_DAYS) return setError(`Choose ${MAX_RANGE_DAYS} days or fewer.`);

    setLoadingRange(true);
    const found: Pair[] = [];
    let failure = "";
    try {
      for (const d of days) {
        const r = await request<{ matches: MatchRow[] }>(`/matches?date=${d}`);
        r.matches
          .filter((m) => m.analyzable && m.status !== "FINISHED")
          .forEach((m) => {
            const p = pairOf(m);
            if (p) found.push(p);
          });
      }
    } catch (e) {
      failure = (e as Error).message;
    }

    let added = 0;
    setSelected((list) => {
      const next = [...list];
      for (const p of found) {
        if (!next.some((s) => pairKey(s) === pairKey(p))) {
          next.push(p);
          added++;
        }
      }
      return next;
    });
    setLoadingRange(false);
    if (failure) setError(failure);
    setLoadNote(
      found.length === 0 && !failure
        ? "No upcoming games the model can analyse in this range."
        : `Added ${added} game${added === 1 ? "" : "s"} from ${days.length} day${days.length === 1 ? "" : "s"}.`
    );
  };

  const analyze = async () => {
    setError("");
    setBusy(true);
    try {
      const r = await request<{ fixtures: Analysis[]; slips: Slip[]; slips_note: string | null }>("/analyze", {
        fixtures: selected.map((s) => ({ home: s.home, away: s.away })),
        slip_games: Math.max(3, Math.round(Number(slipGames)) || 8),
      });
      setAnalysis(r.fixtures);
      setSlips(r.slips);
      setSlipsNote(r.slips_note ?? "");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // ---------- publish to the Home page (Node/Mongo server) ----------
  const publish = async () => {
    setError("");
    setNotice("");
    setPublishing(true);
    try {
      const token = localStorage.getItem("token") ?? "";
      let existing: { home?: { name?: string }; away?: { name?: string }; kickoff?: string }[] = [];
      try {
        const r = await fetch(`${NODE_API}/api/matches?published=true&upcoming=true`);
        if (r.ok) {
          const d = await r.json();
          existing = Array.isArray(d) ? d : d.matches ?? [];
        }
      } catch {
        /* if this check fails we still try to publish */
      }

      let ok = 0, skipped = 0, failed = 0, samples = 0;
      for (const a of analysis) {
        const pair = selected.find((s) => s.home === a.home && s.away === a.away);
        if (pair?.sample) { samples++; continue; }
        if (!pair?.kickoff) { failed++; continue; }
        const day = pair.kickoff.slice(0, 10);
        if (existing.some((e) => e.home?.name === a.home && e.away?.name === a.away && e.kickoff?.slice(0, 10) === day)) {
          skipped++;
          continue;
        }
        const payload = {
          league: teamLeague[a.home] ?? pair.league ?? "Football",
          season: seasonFor(pair.kickoff),
          kickoff: pair.kickoff,
          home: { name: a.home, absences: [] },
          away: { name: a.away, absences: [] },
          prediction: {
            homeWin: a.probs.H,
            draw: a.probs.D,
            awayWin: a.probs.A,
            isValuePick: false,
            modelVersion: "PitchOracle v2",
            generatedAt: new Date(),
          },
          isPublished: publishNow,
        };
        const res = await fetch(`${NODE_API}/api/matches`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify(payload),
        });
        if (res.status === 401 || res.status === 403) throw new Error("Your session has expired or you are not an admin. Log in again.");
        if (res.ok) ok++; else failed++;
      }
      setNotice(
        `${publishNow ? "Published" : "Saved as draft"}: ${ok} · Already live: ${skipped} · Failed: ${failed}` +
          (samples ? ` · ${samples} sample fixture(s) skipped` : "")
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPublishing(false);
    }
  };

  // ---------- my slip + odds calculator ----------
  const addToSlip = (a: Analysis, m: Market) => {
    const leg: Leg = { ...m, fixture: `${a.home} vs ${a.away}`, home: a.home, away: a.away };
    setMySlip((s) => [...s.filter((l) => l.fixture !== leg.fixture), leg]);
  };

  const tally = useMemo(() => {
    const rows = mySlip.map((leg) => {
      const raw = parseFloat(odds[legKey(leg)] ?? "");
      return { leg, book: Number.isFinite(raw) && raw >= 1 ? raw : null };
    });
    const prob = rows.reduce((p, r) => p * r.leg.prob, 1);
    const allBook = rows.length > 0 && rows.every((r) => r.book !== null);
    const bookOdds = allBook ? rows.reduce((p, r) => p * (r.book as number), 1) : null;
    const s = parseFloat(stake);
    const amount = Number.isFinite(s) && s > 0 ? s : 0;
    return { rows, prob, fair: rows.length ? 1 / prob : 0, bookOdds, amount };
  }, [mySlip, odds, stake]);

  // ---------- dataset viewer ----------
  useEffect(() => {
    if (!dsOpen) return;
    request<DatasetSummary>("/dataset/summary").then(setDsSummary).catch(() => setDsSummary(null));
  }, [dsOpen]);

  useEffect(() => {
    if (!dsOpen) return;
    const q = dsLeague ? `&league=${encodeURIComponent(dsLeague)}` : "";
    request<{ rows: DatasetRow[] }>(`/dataset/matches?limit=25${q}`)
      .then((r) => setDsRows(r.rows))
      .catch(() => setDsRows([]));
  }, [dsOpen, dsLeague]);

  // ---------- leg state: green when the bet wins, red when it loses ----------
  const legInfo = (leg: Leg): { state: LegState; text: string } => {
    const m = matchFor(leg.home, leg.away);
    if (!m || !hasScore(m)) return { state: "pending", text: "" };
    const score = `${m.score.home}–${m.score.away}`;
    if (m.status === "FINISHED") {
      const r = legResult(leg.code, m.score.home as number, m.score.away as number);
      if (r === "n/a") return { state: "pending", text: `FT ${score}` };
      return { state: r, text: `FT ${score}` };
    }
    if (isLive(m)) return { state: "live", text: `Live ${score}` };
    return { state: "pending", text: "" };
  };

  const slipState = (legs: Leg[]): LegState => {
    const states = legs.map((l) => legInfo(l).state);
    if (states.includes("lost")) return "lost";
    if (states.length > 0 && states.every((s) => s === "won")) return "won";
    if (states.includes("live")) return "live";
    return "pending";
  };

  const renderLeg = (leg: Leg, extra?: ReactNode) => {
    const { state, text } = legInfo(leg);
    return (
      <div key={legKey(leg)} className={`pw-leg is-${state}`}>
        <div className="pw-leg-main">
          <span className="pw-leg-fixture">{leg.fixture}</span>
          <span className="pw-leg-pick">{leg.label}</span>
        </div>
        <div className="pw-leg-side">
          {text && <span className={`pw-tag is-${state}`}>{state === "won" ? "Won" : state === "lost" ? "Lost" : ""} {text}</span>}
          <span className="pw-leg-prob">{pct(leg.prob)}</span>
          {extra}
        </div>
      </div>
    );
  };

  const minGames = Math.round(Number(slipGames)) || 8;

  return (
    <div className="pw-page">
      <header className="pw-head">
        <h1>PitchOracle <span>AI</span></h1>
        <div className="pw-head-stats">
          <Tile value={matches.length} label="Games today" />
          <Tile value={selected.length} label="Selected" />
        </div>
      </header>

      {error && <div className="pw-alert" onClick={() => setError("")}>{error}</div>}

      {/* 1. Fixtures */}
      <section className="pw-card">
        <div className="pw-card-head">
          <h2>Fixtures</h2>
          <div className="pw-toolbar">
            <button className="pw-btn pw-btn-icon" onClick={() => setDate(shiftDate(date, -1))} aria-label="Previous day">‹</button>
            <input className="pw-input" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            <button className="pw-btn pw-btn-icon" onClick={() => setDate(shiftDate(date, 1))} aria-label="Next day">›</button>
            <button className="pw-btn" onClick={() => setDate(todayStr())}>Today</button>
            <button className="pw-btn" onClick={() => void loadMatches()} disabled={loadingMatches}>
              {loadingMatches ? "Loading…" : "Refresh"}
            </button>
            <button className="pw-btn" onClick={selectAll} disabled={matches.length === 0}>Select all</button>
            <label className="pw-switch">
              <input type="checkbox" checked={liveOn} onChange={(e) => setLiveOn(e.target.checked)} />
              <i /> Live
            </label>
            {updatedAt && <span className="pw-muted">{updatedAt.toLocaleTimeString()}</span>}
          </div>
        </div>

        {matchError && <div className="pw-alert">{matchError}</div>}
        {!matchError && matches.length === 0 && !loadingMatches && <p className="pw-empty">No matches on this date.</p>}

        <div className="pw-games">
          {matches.map((m) => {
            const pair = pairOf(m);
            const on = pair ? isSelected(pair) : false;
            const scored = hasScore(m) && m.status !== "TIMED" && m.status !== "SCHEDULED";
            const live = isLive(m);
            return (
              <button
                key={m.id}
                type="button"
                disabled={!pair}
                className={`pw-game ${on ? "is-on" : ""} ${live ? "is-live" : ""} ${!m.analyzable ? "is-off" : ""}`}
                onClick={() => pair && toggleSelected(pair)}
              >
                <div className="pw-game-top">
                  <span className="pw-league">{m.competition}</span>
                  <span className={`pw-status ${live ? "is-live" : ""} ${m.status === "FINISHED" ? "is-ft" : ""}`}>
                    {live && <i className="pw-dot" />}
                    {statusText(m)}
                  </span>
                </div>
                <div className="pw-team">
                  <span className="pw-crest">{m.home_api.charAt(0)}</span>
                  <span className="pw-name">{m.home_api}</span>
                  <span className="pw-score">{scored ? m.score.home : ""}</span>
                </div>
                <div className="pw-team">
                  <span className="pw-crest">{m.away_api.charAt(0)}</span>
                  <span className="pw-name">{m.away_api}</span>
                  <span className="pw-score">{scored ? m.score.away : ""}</span>
                </div>
                <span className="pw-check" aria-hidden="true">{on ? "✓" : ""}</span>
                {!m.analyzable && <span className="pw-unavail">Not in model</span>}
              </button>
            );
          })}
        </div>
      </section>

      {/* 2. Selection */}
      <section className="pw-card">
        <div className="pw-card-head">
          <h2>Selection <em>{selected.length}</em></h2>
        </div>

        <div className="pw-toolbar">
          <label className="pw-field">From
            <input className="pw-input" type="date" value={loadFrom} onChange={(e) => setLoadFrom(e.target.value)} />
          </label>
          <label className="pw-field">To
            <input className="pw-input" type="date" value={loadTo} min={loadFrom} onChange={(e) => setLoadTo(e.target.value)} />
          </label>
          <button className="pw-btn pw-btn-solid" onClick={() => void loadRange()} disabled={loadingRange}>
            {loadingRange ? "Loading…" : "Load games"}
          </button>
          <button className="pw-btn" onClick={() => setSelected([])} disabled={selected.length === 0}>Clear</button>
          {loadNote && <span className="pw-muted">{loadNote}</span>}
        </div>

        <div className="pw-toolbar">
          <select className="pw-input" value={mHome} onChange={(e) => setMHome(e.target.value)}>
            <option value="">Home team</option>
            {Object.entries(groups).map(([league, list]) => (
              <optgroup key={league} label={league}>
                {list.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}
              </optgroup>
            ))}
          </select>
          <span className="pw-vs">vs</span>
          <select className="pw-input" value={mAway} onChange={(e) => setMAway(e.target.value)}>
            <option value="">Away team</option>
            {Object.entries(groups).map(([league, list]) => (
              <optgroup key={league} label={league}>
                {list.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}
              </optgroup>
            ))}
          </select>
          <input className="pw-input pw-time" type="time" value={manualTime} onChange={(e) => setManualTime(e.target.value)} />
          <button className="pw-btn" onClick={addManual}>Add</button>
        </div>

        {selected.length > 0 && (
          <div className="pw-chips">
            {selected.map((p) => (
              <span key={pairKey(p)} className="pw-chip">
                {p.home} <em>v</em> {p.away}
                <button aria-label="Remove" onClick={() => toggleSelected(p)}>✕</button>
              </span>
            ))}
          </div>
        )}

        <div className="pw-toolbar pw-toolbar-end">
          <label className="pw-field">Games per slip
            <input className="pw-input pw-num" inputMode="numeric" value={slipGames} onChange={(e) => setSlipGames(e.target.value)} />
          </label>
          <button className="pw-btn pw-btn-solid" onClick={() => void analyze()} disabled={busy || selected.length === 0}>
            {busy ? "Analysing…" : "Analyse"}
          </button>
          {selected.length > 0 && selected.length < minGames && <span className="pw-muted">Need {minGames}+ fixtures for slips</span>}
        </div>
      </section>

      {/* 3. Slips */}
      {(slips.length > 0 || slipsNote) && (
        <section className="pw-section">
          {slipsNote && <div className="pw-alert pw-alert-soft">{slipsNote}</div>}
          <div className="pw-slips">
            {slips.map((slip) => {
              const st = slipState(slip.legs);
              return (
                <article key={slip.name} className={`pw-slip is-${st}`}>
                  <div className="pw-slip-head">
                    <h3>{slip.name}</h3>
                    <span className="pw-slip-n">{slip.n_legs} games</span>
                  </div>
                  <div className="pw-legs">{slip.legs.map((l) => renderLeg(l))}</div>
                  <div className="pw-tiles">
                    <Tile value={pct(slip.combined_prob)} label="All legs win" />
                    <Tile value={slip.combined_fair_odds} label="Model odds" />
                    <Tile value={pct(slip.prob_all_but_one)} label="Max one fails" />
                    <Tile value={`${slip.expected_legs}/${slip.n_legs}`} label="Expected wins" />
                  </div>
                  <button className="pw-btn pw-btn-solid pw-btn-block" onClick={() => setMySlip(slip.legs)}>Use in calculator</button>
                </article>
              );
            })}
          </div>
        </section>
      )}

      {/* 4. Match analysis */}
      {analysis.length > 0 && (
        <section className="pw-card">
          <div className="pw-card-head"><h2>Match analysis</h2></div>
          <div className="pw-analysis">
            {analysis.map((a) => {
              const live = matchFor(a.home, a.away);
              return (
                <div key={`${a.home}-${a.away}`} className="pw-fixture">
                  <div className="pw-fixture-head">
                    <strong>{a.home} <em>vs</em> {a.away}</strong>
                    {live && hasScore(live) && (
                      <span className={`pw-status ${isLive(live) ? "is-live" : ""}`}>
                        {live.score.home}–{live.score.away} · {statusText(live)}
                      </span>
                    )}
                  </div>
                  <ProbBar p={a.probs} />
                  <div className="pw-tiles">
                    <Tile value={a.best_pick.label} label={`Best pick · ${pct(a.best_pick.prob)}`} />
                    <Tile value={`${a.expected_goals.home}–${a.expected_goals.away}`} label="Expected goals" />
                    <Tile value={a.expected_corners.total} label="Expected corners" />
                    <Tile value={`${a.form.home.pts} / ${a.form.away.pts}`} label="Form (pts per game)" />
                  </div>
                  <div className="pw-markets">
                    {a.markets.slice(0, 8).map((m) => {
                      const on = mySlip.some((l) => l.fixture === `${a.home} vs ${a.away}` && l.code === m.code);
                      return (
                        <button key={m.code} className={`pw-market ${on ? "is-on" : ""}`} onClick={() => addToSlip(a, m)}>
                          {m.label}<b>{pct(m.prob)}</b>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 5. Publish */}
      {analysis.length > 0 && (
        <section className="pw-card pw-publish">
          <div>
            <h2>Publish to Home</h2>
            {notice && <p className="pw-notice">{notice}</p>}
          </div>
          <div className="pw-toolbar">
            <label className="pw-switch">
              <input type="checkbox" checked={publishNow} onChange={(e) => setPublishNow(e.target.checked)} />
              <i /> Publish now
            </label>
            <button className="pw-btn pw-btn-solid" onClick={() => void publish()} disabled={publishing}>
              {publishing ? "Publishing…" : `Publish ${analysis.length} games`}
            </button>
          </div>
        </section>
      )}

      {/* 6. Calculator */}
      <section className="pw-card">
        <div className="pw-card-head"><h2>My slip</h2></div>
        {mySlip.length === 0 ? (
          <p className="pw-empty">No legs yet.</p>
        ) : (
          <>
            <div className="pw-legs">
              {tally.rows.map(({ leg, book }) => {
                const edge = book !== null ? leg.prob * book - 1 : null;
                return renderLeg(
                  leg,
                  <>
                    <input
                      className="pw-input pw-odds"
                      inputMode="decimal"
                      placeholder="Odds"
                      value={odds[legKey(leg)] ?? ""}
                      onChange={(e) => setOdds((o) => ({ ...o, [legKey(leg)]: e.target.value }))}
                    />
                    {edge !== null && (
                      <span className={`pw-edge ${edge >= 0 ? "is-pos" : "is-neg"}`}>
                        {edge >= 0 ? "+" : ""}{(edge * 100).toFixed(0)}%
                      </span>
                    )}
                    <button className="pw-x" aria-label="Remove leg" onClick={() => setMySlip((s) => s.filter((l) => legKey(l) !== legKey(leg)))}>✕</button>
                  </>
                );
              })}
            </div>
            <div className="pw-tiles">
              <Tile value={pct(tally.prob)} label="All legs win" />
              <Tile value={tally.fair.toFixed(2)} label="Model odds" />
              <Tile value={tally.bookOdds !== null ? tally.bookOdds.toFixed(2) : "–"} label="Bookmaker odds" />
              <Tile value={tally.bookOdds !== null ? (tally.bookOdds * tally.amount).toFixed(0) : "–"} label="Return (KSh)" />
            </div>
            <div className="pw-toolbar">
              <label className="pw-field">Stake (KSh)
                <input className="pw-input pw-num" inputMode="decimal" value={stake} onChange={(e) => setStake(e.target.value)} />
              </label>
              <button className="pw-btn" onClick={() => setMySlip([])}>Clear</button>
            </div>
          </>
        )}
      </section>

      {/* 7. Model report */}
      {metrics && (
        <section className="pw-card">
          <div className="pw-card-head">
            <h2>Model report</h2>
            <span className="pw-muted">{metrics.matches} matches · tested from {metrics.test_from}</span>
          </div>
          <div className="pw-table-wrap">
            <table className="pw-table">
              <thead>
                <tr><th>Market</th><th>Accuracy</th><th>Baseline</th><th>Log loss</th><th>Baseline</th><th>Top confidence tier</th></tr>
              </thead>
              <tbody>
                {Object.entries(metrics.markets).map(([key, r]) => {
                  const top = r.confidence[r.confidence.length - 1];
                  return (
                    <tr key={key}>
                      <td>{r.label}</td>
                      <td>{pct(r.accuracy)}</td>
                      <td>{pct(r.baseline_accuracy)}</td>
                      <td className={r.log_loss < r.baseline_log_loss ? "is-pos" : "is-neg"}>{r.log_loss.toFixed(3)}</td>
                      <td>{r.baseline_log_loss.toFixed(3)}</td>
                      <td>{top ? `${pct(top.hit_rate)} at ≥${pct(top.threshold)} (${top.matches})` : "–"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* 8. Dataset */}
      <section className="pw-card">
        <details onToggle={(e) => setDsOpen((e.currentTarget as HTMLDetailsElement).open)}>
          <summary className="pw-summary">Training dataset</summary>
          {dsSummary && !dsSummary.available && <p className="pw-empty">No dataset yet.</p>}
          {dsSummary?.available && (
            <>
              <div className="pw-tiles">
                <Tile value={dsSummary.matches ?? 0} label="Matches" />
                <Tile value={`${dsSummary.from} → ${dsSummary.to}`} label="Range" />
                <Tile value={dsSummary.with_corners ?? 0} label="With corners" />
                <Tile value={dsSummary.files.length} label="CSV files" />
              </div>
              <div className="pw-toolbar">
                <select className="pw-input" value={dsLeague} onChange={(e) => setDsLeague(e.target.value)}>
                  <option value="">All leagues</option>
                  {dsSummary.leagues?.map((l) => (
                    <option key={l.league} value={l.league}>{l.league} ({l.matches})</option>
                  ))}
                </select>
              </div>
              <div className="pw-table-wrap">
                <table className="pw-table">
                  <thead>
                    <tr><th>Date</th><th>League</th><th>Home</th><th>Score</th><th>Away</th><th>Corners</th><th>Shots on target</th></tr>
                  </thead>
                  <tbody>
                    {dsRows.map((r, i) => (
                      <tr key={i}>
                        <td>{r.Date}</td>
                        <td>{r.League}</td>
                        <td>{r.HomeTeam}</td>
                        <td>{r.FTHG}–{r.FTAG}</td>
                        <td>{r.AwayTeam}</td>
                        <td>{r.HC !== null && r.AC !== null ? `${r.HC}–${r.AC}` : "–"}</td>
                        <td>{r.HST !== null && r.AST !== null ? `${r.HST}–${r.AST}` : "–"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </details>
      </section>
    </div>
  );
}