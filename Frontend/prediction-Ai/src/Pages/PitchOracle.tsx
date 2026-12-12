import { useCallback, useEffect, useMemo, useState } from "react";

const API = import.meta.env.VITE_ORACLE_API ?? "http://localhost:8000";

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
type Slip = { name: string; description: string; legs: Leg[]; combined_prob: number; combined_fair_odds: number };
type MatchRow = {
  id: number;
  competition: string;
  kickoff: string;
  status: string;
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
type Pair = { home: string; away: string };

const pct = (x: number) => `${Math.round(x * 100)}%`;
const pairKey = (p: Pair) => `${p.home}|${p.away}`;
const legKey = (l: Leg) => `${l.home}|${l.away}|${l.code}`;

const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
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
    case "IN_PLAY": return "LIVE";
    case "PAUSED": return "Half-time";
    case "FINISHED": return "Full time";
    case "SCHEDULED":
    case "TIMED":
      return new Date(m.kickoff).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    default: return m.status.charAt(0) + m.status.slice(1).toLowerCase();
  }
}

function ProbBar({ p }: { p: Probs }) {
  return (
    <>
      <div className="po-bar" role="img" aria-label={`Home ${pct(p.H)}, draw ${pct(p.D)}, away ${pct(p.A)}`}>
        <div className="po-seg po-seg-home" style={{ width: `${p.H * 100}%` }}>{pct(p.H)}</div>
        <div className="po-seg po-seg-draw" style={{ width: `${p.D * 100}%` }}>{pct(p.D)}</div>
        <div className="po-seg po-seg-away" style={{ width: `${p.A * 100}%` }}>{pct(p.A)}</div>
      </div>
      <div className="po-legend"><span>Home win</span><span>Draw</span><span>Away win</span></div>
    </>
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
  const [mHome, setMHome] = useState("");
  const [mAway, setMAway] = useState("");
  const [analysis, setAnalysis] = useState<Analysis[]>([]);
  const [slips, setSlips] = useState<Slip[]>([]);
  const [slipsNote, setSlipsNote] = useState("");
  const [mySlip, setMySlip] = useState<Leg[]>([]);
  const [odds, setOdds] = useState<Record<string, string>>({});
  const [stake, setStake] = useState("100");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [dsOpen, setDsOpen] = useState(false);
  const [dsSummary, setDsSummary] = useState<DatasetSummary | null>(null);
  const [dsLeague, setDsLeague] = useState("");
  const [dsRows, setDsRows] = useState<DatasetRow[]>([]);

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
      .catch(() => setError(`Cannot reach the PitchOracle API at ${API}. Is it running?`));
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

  // refresh every minute while "Live updates" is on (the free feed allows 10 requests a minute)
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

  const addManual = () => {
    setError("");
    if (!mHome || !mAway) return setError("Choose both teams.");
    if (mHome === mAway) return setError("Choose two different teams.");
    if (!isSelected({ home: mHome, away: mAway })) setSelected((l) => [...l, { home: mHome, away: mAway }]);
    setMHome("");
    setMAway("");
  };

  const loadSample = async () => {
    setError("");
    try {
      const r = await request<{ fixtures: Pair[] }>("/sample-fixtures?n=10");
      setSelected(r.fixtures);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const analyze = async () => {
    setError("");
    setBusy(true);
    try {
      const r = await request<{ fixtures: Analysis[]; slips: Slip[]; slips_note: string | null }>("/analyze", {
        fixtures: selected,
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

  // ---------- small render helpers ----------
  const legBadge = (leg: Leg) => {
    const m = matchFor(leg.home, leg.away);
    if (!m || m.score.home === null || m.score.away === null) return null;
    if (m.status === "FINISHED") {
      const r = legResult(leg.code, m.score.home, m.score.away);
      if (r === "n/a") return <span className="po-badge">FT {m.score.home}–{m.score.away} · check corners yourself</span>;
      return <span className={`po-badge po-badge-${r}`}>{r === "won" ? "Won" : "Lost"} · FT {m.score.home}–{m.score.away}</span>;
    }
    if (m.status === "IN_PLAY" || m.status === "PAUSED")
      return <span className="po-badge po-badge-live">Live {m.score.home}–{m.score.away}</span>;
    return null;
  };

  const renderLeg = (leg: Leg) => (
    <div key={legKey(leg)} className="po-leg">
      <div>
        <div className="po-leg-match">{leg.fixture}</div>
        <div className="po-leg-pick">{leg.label} {legBadge(leg)}</div>
      </div>
      <div className="po-leg-prob">{pct(leg.prob)}</div>
    </div>
  );

  return (
    <div className="po-page">
      <h1 className="po-title">PitchOracle AI</h1>
      <p className="po-sub">
        Pick the day’s matches, let the model compare every market (win, double chance, goals, corners) and build
        slips. These are probabilities, not guarantees.
      </p>
      {error && <div className="po-error">{error}</div>}

      {/* 1. Matchday */}
      <section className="po-card">
        <h2>1. Matchday fixtures</h2>
        <div className="po-row">
          <input className="po-select" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          <button className="po-btn po-btn-ghost" onClick={() => void loadMatches()} disabled={loadingMatches}>
            {loadingMatches ? "Loading…" : "Refresh"}
          </button>
          <label className="po-check">
            <input type="checkbox" checked={liveOn} onChange={(e) => setLiveOn(e.target.checked)} />
            Live updates (every minute)
          </label>
          {updatedAt && <span className="po-muted">Updated {updatedAt.toLocaleTimeString()}</span>}
        </div>
        {matchError && <div className="po-error">{matchError}</div>}
        {!matchError && matches.length === 0 && !loadingMatches && (
          <p className="po-muted">No matches found for this date in the leagues the model knows.</p>
        )}
        {matches.map((m) => {
          const pair = m.home && m.away ? { home: m.home, away: m.away } : null;
          const hasScore = m.score.home !== null && m.score.away !== null;
          return (
            <label key={m.id} className={`po-match ${m.analyzable ? "" : "po-match-off"}`}>
              <input
                type="checkbox"
                disabled={!pair}
                checked={pair ? isSelected(pair) : false}
                onChange={() => pair && toggleSelected(pair)}
              />
              <span className="po-match-teams">
                {m.home_api} <em>vs</em> {m.away_api}
                <small>{m.competition}{!m.analyzable && " · not in the model, add it manually below"}</small>
              </span>
              <span className={`po-status ${m.status === "IN_PLAY" ? "po-status-live" : ""}`}>
                {hasScore && m.status !== "TIMED" && m.status !== "SCHEDULED" ? `${m.score.home}–${m.score.away} · ` : ""}
                {statusText(m)}
              </span>
            </label>
          );
        })}
        <p className="po-muted">Scores come from a free feed and can lag the real match by a few minutes.</p>
      </section>

      {/* 2. My selection */}
      <section className="po-card">
        <h2>2. Your selection ({selected.length} fixtures, {selected.length * 2} teams)</h2>
        <div className="po-row">
          <select className="po-select" value={mHome} onChange={(e) => setMHome(e.target.value)}>
            <option value="">Home team</option>
            {Object.entries(groups).map(([league, list]) => (
              <optgroup key={league} label={league}>
                {list.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}
              </optgroup>
            ))}
          </select>
          <span className="po-vs">vs</span>
          <select className="po-select" value={mAway} onChange={(e) => setMAway(e.target.value)}>
            <option value="">Away team</option>
            {Object.entries(groups).map(([league, list]) => (
              <optgroup key={league} label={league}>
                {list.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}
              </optgroup>
            ))}
          </select>
          <button className="po-btn po-btn-ghost" onClick={addManual}>Add fixture</button>
          <button className="po-btn po-btn-ghost" onClick={() => void loadSample()}>Load 10 sample fixtures</button>
        </div>
        <div className="po-chips">
          {selected.map((p) => (
            <span key={pairKey(p)} className="po-chip po-chip-static">
              {p.home} vs {p.away}
              <button className="po-x" aria-label="Remove" onClick={() => toggleSelected(p)}>✕</button>
            </span>
          ))}
        </div>
        <div className="po-row">
          <button className="po-btn" onClick={() => void analyze()} disabled={busy || selected.length === 0}>
            {busy ? "Analysing…" : "Analyse selected matches"}
          </button>
          {selected.length > 0 && selected.length < 5 && (
            <span className="po-muted">Slips need at least 5 fixtures (10 teams).</span>
          )}
        </div>
      </section>

      {/* 3. Per-match analysis */}
      {analysis.length > 0 && (
        <section className="po-card">
          <h2>3. Match analysis</h2>
          <p className="po-muted">Tap any market to add it to “My slip” (one per match).</p>
          {analysis.map((a) => {
            const live = matchFor(a.home, a.away);
            return (
              <div key={`${a.home}-${a.away}`} className="po-fixture">
                <div className="po-fixture-head">
                  <strong>{a.home} vs {a.away}</strong>
                  {live && <span className="po-status">{live.score.home ?? "–"}–{live.score.away ?? "–"} · {statusText(live)}</span>}
                </div>
                <ProbBar p={a.probs} />
                <div className="po-meta">
                  Best fit: <strong>{a.best_pick.label}</strong> ({pct(a.best_pick.prob)}) · Expected goals{" "}
                  {a.expected_goals.home}–{a.expected_goals.away} · Expected corners {a.expected_corners.total}
                </div>
                <div className="po-meta po-muted">
                  Form (last 5, points per game): {a.home} {a.form.home.pts}, {a.away} {a.form.away.pts} · Goals per game:{" "}
                  {a.form.home.gf}/{a.form.home.ga} vs {a.form.away.gf}/{a.form.away.ga} · Corners per game:{" "}
                  {a.form.home.cor} vs {a.form.away.cor} ·{" "}
                  {a.h2h.n > 0 ? `Last ${a.h2h.n} meetings: ${a.h2h.goals} goals on average` : "No recent head-to-head"}
                </div>
                <div className="po-chips">
                  {a.markets.slice(0, 8).map((m) => (
                    <button
                      key={m.code}
                      className={`po-chip ${mySlip.some((l) => l.fixture === `${a.home} vs ${a.away}` && l.code === m.code) ? "po-chip-on" : ""}`}
                      onClick={() => addToSlip(a, m)}
                    >
                      {m.label} · {pct(m.prob)}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </section>
      )}

      {/* 4. AI slips */}
      {(slips.length > 0 || slipsNote) && (
        <section className="po-slips">
          {slipsNote && <div className="po-error">{slipsNote}</div>}
          {slips.map((s) => (
            <div key={s.name} className="po-card">
              <h2>{s.name}</h2>
              <p className="po-muted">{s.description}</p>
              {s.legs.map(renderLeg)}
              <div className="po-total">
                <span>All legs win: <strong>{pct(s.combined_prob)}</strong></span>
                <span>Fair odds: <strong>{s.combined_fair_odds}</strong></span>
              </div>
              <button className="po-btn po-btn-ghost" onClick={() => setMySlip(s.legs)}>Use in calculator</button>
            </div>
          ))}
        </section>
      )}

      {/* 5. My slip / odds calculator */}
      <section className="po-card">
        <h2>My slip and odds calculator</h2>
        {mySlip.length === 0 ? (
          <p className="po-muted">Add markets from the match analysis, or load one of the AI slips.</p>
        ) : (
          <>
            {tally.rows.map(({ leg, book }) => {
              const edge = book !== null ? leg.prob * book - 1 : null;
              return (
                <div key={legKey(leg)} className="po-leg">
                  <div>
                    <div className="po-leg-match">{leg.fixture}</div>
                    <div className="po-leg-pick">{leg.label} {legBadge(leg)}</div>
                    <div className="po-muted">
                      Model {pct(leg.prob)} · fair odds {leg.fair_odds}
                      {edge !== null && ` · ${edge >= 0 ? "value" : "no value"} (${edge >= 0 ? "+" : ""}${(edge * 100).toFixed(0)}%)`}
                    </div>
                  </div>
                  <div className="po-odds-box">
                    <input
                      className="po-select"
                      inputMode="decimal"
                      placeholder="Bookmaker odds"
                      value={odds[legKey(leg)] ?? ""}
                      onChange={(e) => setOdds((o) => ({ ...o, [legKey(leg)]: e.target.value }))}
                    />
                    <button className="po-x" aria-label="Remove leg" onClick={() => setMySlip((s) => s.filter((l) => legKey(l) !== legKey(leg)))}>✕</button>
                  </div>
                </div>
              );
            })}
            <div className="po-stats">
              <div><span>{pct(tally.prob)}</span>Chance all legs win</div>
              <div><span>{tally.fair.toFixed(2)}</span>Model fair odds</div>
              <div><span>{tally.bookOdds !== null ? tally.bookOdds.toFixed(2) : "–"}</span>Bookmaker total odds</div>
              <div>
                <span>{tally.bookOdds !== null ? (tally.bookOdds * tally.amount).toFixed(0) : "–"}</span>
                Return on stake
              </div>
            </div>
            <div className="po-row">
              <label className="po-check">Stake (KSh)
                <input className="po-select" inputMode="decimal" value={stake} onChange={(e) => setStake(e.target.value)} />
              </label>
              <button className="po-btn po-btn-ghost" onClick={() => setMySlip([])}>Clear slip</button>
            </div>
            <p className="po-muted">
              Total odds multiply each leg’s odds. The chance of all legs winning also multiplies, and assumes the matches are independent.
              Enter the real bookmaker odds to see the return and whether a leg has value.
            </p>
          </>
        )}
      </section>

      {/* 6. Model report */}
      {metrics && (
        <section className="po-card">
          <h2>Model report card</h2>
          <p className="po-muted">
            Trained on {metrics.matches} matches. Tested on matches from {metrics.test_from} that the model never saw.
          </p>
          <div className="po-table-wrap">
            <table className="po-table">
              <thead>
                <tr><th>Market</th><th>Accuracy</th><th>Simple guess</th><th>Log loss</th><th>Baseline</th><th>Best confidence tier</th></tr>
              </thead>
              <tbody>
                {Object.entries(metrics.markets).map(([key, r]) => {
                  const top = r.confidence[r.confidence.length - 1];
                  return (
                    <tr key={key}>
                      <td>{r.label}</td>
                      <td>{pct(r.accuracy)}</td>
                      <td>{pct(r.baseline_accuracy)}</td>
                      <td className={r.log_loss < r.baseline_log_loss ? "po-good" : "po-bad"}>{r.log_loss.toFixed(3)}</td>
                      <td>{r.baseline_log_loss.toFixed(3)}</td>
                      <td>{top ? `${pct(top.hit_rate)} when ≥ ${pct(top.threshold)} sure (${top.matches} games)` : "–"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="po-muted">
            A market is only worth trusting where its log loss is lower than the baseline (shown in blue).
          </p>
        </section>
      )}

      {/* 7. Dataset */}
      <section className="po-card">
        <details onToggle={(e) => setDsOpen((e.currentTarget as HTMLDetailsElement).open)}>
          <summary className="po-summary">Dataset used for training</summary>
          {dsSummary && !dsSummary.available && <p className="po-muted">No dataset yet. Run python train.py first.</p>}
          {dsSummary?.available && (
            <>
              <p className="po-muted">
                {dsSummary.matches} matches from {dsSummary.from} to {dsSummary.to} · {dsSummary.with_corners} with corner data ·
                {" "}{dsSummary.files.length} CSV files saved in Model/data
              </p>
              <div className="po-row">
                <select className="po-select" value={dsLeague} onChange={(e) => setDsLeague(e.target.value)}>
                  <option value="">All leagues</option>
                  {dsSummary.leagues?.map((l) => (
                    <option key={l.league} value={l.league}>{l.league} ({l.matches})</option>
                  ))}
                </select>
              </div>
              <div className="po-table-wrap">
                <table className="po-table">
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