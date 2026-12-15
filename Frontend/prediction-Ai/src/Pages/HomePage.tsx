import { useEffect, useMemo, useState } from "react";
import {
  Section,
  actualOutcome,
  isCorrect,
  isLiveNow,
  useLiveScores,
  useMatches,
} from "../Pages/gameUi";


const ORACLE_API = import.meta.env.VITE_ORACLE_API ?? "https://pitchoracle-ai-model.onrender.com";

type View = "predictions" | "results";
type DayFilter = "today" | "tomorrow" | "upcoming";
type ResultFilter = "all" | "correct" | "missed";
type AnyMatch = ReturnType<typeof useMatches>["items"][number];
type LegState = "won" | "lost" | "live" | "pending";

type Pick = { code: string; label: string; prob: number } | null;
type Analysis = {
  home: string;
  away: string;
  probs: { H: number; D: number; A: number };
  picks?: { best: Pick; result: Pick; goals: Pick; corners: Pick };
  expected_goals: { home: number; away: number; total: number };
  expected_corners: { home: number; away: number; total: number };
};
type Leg = { fixture: string; home: string; away: string; market: string; code: string; label: string; prob: number };
type Slip = {
  name: string;
  legs: Leg[];
  combined_prob: number;
  combined_fair_odds: number;
  n_legs: number;
  expected_legs: number;
  prob_all_but_one: number;
};

const isSameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
const pct = (x: number) => `${Math.round(x * 100)}%`;
const SLIP_SIZES = [3, 4, 5, 6, 8, 10];
const akey = (home: string, away: string) => `${home}|${away}`;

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

function dayHeading(d: Date) {
  const now = new Date();
  const tomorrow = new Date();
  tomorrow.setDate(now.getDate() + 1);
  if (isSameDay(d, now)) return "Today";
  if (isSameDay(d, tomorrow)) return "Tomorrow";
  return d.toLocaleDateString([], { weekday: "long", day: "numeric", month: "short" });
}

/** Reads the live object defensively: score + minute as sent by the live feed. */
function liveInfo(live: unknown): { h: number | null; a: number | null; label: string } | null {
  const lv = live as any;
  if (!lv) return null;
  const h = lv.score?.home ?? null;
  const a = lv.score?.away ?? null;
  const label =
    lv.status === "PAUSED" ? "HT" : lv.minute ? `${lv.minute_estimated ? "~" : ""}${lv.minute}` : "LIVE";
  return { h, a, label };
}

function PickRow({ tag, pick }: { tag: string; pick: Pick | undefined }) {
  if (!pick) return null;
  return (
    <div className="hx-pickrow">
      <span className="hx-pickrow-tag">{tag}</span>
      <span className="hx-pickrow-label">{pick.label}</span>
      <b className={`hx-pickrow-prob ${pick.prob >= 0.75 ? "is-high" : ""}`}>{pct(pick.prob)}</b>
    </div>
  );
}

function MatchCard({ m, live, finished, a }: { m: AnyMatch; live?: unknown; finished?: boolean; a?: Analysis }) {
  const p = m.prediction;
  const liveNow = !finished && isLiveNow(m, live as any);
  const li = liveNow ? liveInfo(live) : null;

  const verdict = finished ? isCorrect(m) : null;
  const hg = m.result?.homeGoals;
  const ag = m.result?.awayGoals;
  const showFinal = finished && hg != null && ag != null;

  const probs = a
    ? { h: a.probs.H, d: a.probs.D, a: a.probs.A }
    : p
    ? { h: p.homeWin ?? 0, d: p.draw ?? 0, a: p.awayWin ?? 0 }
    : null;
  const parts = probs
    ? [
        { key: "h", name: "Home", value: probs.h },
        { key: "d", name: "Draw", value: probs.d },
        { key: "a", name: "Away", value: probs.a },
      ]
    : null;
  const top = parts ? parts.reduce((x, y) => (y.value > x.value ? y : x)) : null;
  const pickText = top
    ? top.key === "h" ? `${m.home.name} to win` : top.key === "a" ? `${m.away.name} to win` : "Draw"
    : "";

  const kick = new Date(m.kickoff);
  const statusText = finished ? "FT" : li ? li.label : kick.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  const cls = ["hx-card"];
  if (liveNow) cls.push("is-live");
  if (verdict === true) cls.push("is-correct");
  if (verdict === false) cls.push("is-missed");

  const showPicks = !finished && a?.picks;

  return (
    <article className={cls.join(" ")}>
      <div className="hx-card-top">
        <span className="hx-league">{m.league}</span>
        <span className={`hx-status ${liveNow ? "is-live" : ""}`}>
          {liveNow && <i className="hx-dot" />}
          {finished && <span className="hx-date">{kick.toLocaleDateString([], { day: "numeric", month: "short" })} ·</span>}
          {statusText}
        </span>
      </div>

      <div className="hx-teams">
        <div className="hx-team">
          <span className="hx-crest">{m.home.name.charAt(0)}</span>
          <span className="hx-name">{m.home.name}</span>
          <span className="hx-score">{showFinal ? hg : li && li.h !== null ? li.h : ""}</span>
        </div>
        <div className="hx-team">
          <span className="hx-crest hx-crest-away">{m.away.name.charAt(0)}</span>
          <span className="hx-name">{m.away.name}</span>
          <span className="hx-score">{showFinal ? ag : li && li.a !== null ? li.a : ""}</span>
        </div>
      </div>

      {parts && (
        <div className="hx-prob">
          <div className="hx-bar">
            {parts.map((x) => (
              <div key={x.key} className={`hx-seg hx-seg-${x.key} ${top?.key === x.key ? "is-top" : ""}`} style={{ width: `${x.value * 100}%` }} />
            ))}
          </div>
          <div className="hx-prob-labels">
            {parts.map((x) => (
              <span key={x.key} className={top?.key === x.key ? "is-top" : ""}>
                {x.name} <b>{pct(x.value)}</b>
              </span>
            ))}
          </div>
        </div>
      )}

      {showPicks && a?.picks && (
        <div className="hx-picks">
          <PickRow tag="Best" pick={a.picks.best} />
          <PickRow tag="Result" pick={a.picks.result} />
          <PickRow tag="Goals" pick={a.picks.goals} />
          <PickRow tag="Corners" pick={a.picks.corners} />
        </div>
      )}

      <div className="hx-card-foot">
        {showPicks && a ? (
          <span className="hx-meta">
            xG {a.expected_goals.home}–{a.expected_goals.away} · Corners {a.expected_corners.total}
          </span>
        ) : (
          top && (
            <span className="hx-pick">
              <small>Pick</small> {pickText} <b>{pct(top.value)}</b>
            </span>
          )
        )}
        <span className="hx-badges">
          {p?.isValuePick && <span className="hx-badge hx-badge-value">Value</span>}
          {verdict === true && <span className="hx-badge hx-badge-good">Correct</span>}
          {verdict === false && <span className="hx-badge hx-badge-bad">Missed</span>}
        </span>
      </div>
    </article>
  );
}

function groupByDay(items: AnyMatch[]) {
  const groups: { label: string; key: string; items: AnyMatch[] }[] = [];
  items.forEach((m) => {
    const d = new Date(m.kickoff);
    const key = d.toDateString();
    let g = groups.find((x) => x.key === key);
    if (!g) {
      g = { label: dayHeading(d), key, items: [] };
      groups.push(g);
    }
    g.items.push(m);
  });
  return groups;
}

function HomePage() {
  const upcoming = useMatches("published=true&upcoming=true");
  const finishedRaw = useMatches("published=true&status=finished");
  const { liveFor, updatedAt, available } = useLiveScores();

  const [view, setView] = useState<View>("predictions");
  const [day, setDay] = useState<DayFilter>("upcoming");
  const [resultFilter, setResultFilter] = useState<ResultFilter>("all");
  const [league, setLeague] = useState("all");
  const [valueOnly, setValueOnly] = useState(false);
  const [slipSize, setSlipSize] = useState(8);
  const [slips, setSlips] = useState<Slip[]>([]);
  const [slipsLoading, setSlipsLoading] = useState(false);
  const [analysis, setAnalysis] = useState<Record<string, Analysis>>({});

  // Only published matches that really have a final score.
  const finished = useMemo(
    () => finishedRaw.items.filter((m) => m.isPublished !== false && m.status === "finished" && actualOutcome(m) !== null),
    [finishedRaw.items],
  );

  const leagues = useMemo(
    () => [...new Set([...upcoming.items, ...finished].map((m) => m.league))].sort(),
    [upcoming.items, finished],
  );

  const liveNow = useMemo(
    () =>
      upcoming.items.filter(
        (m) => isLiveNow(m, liveFor(m.home.name, m.away.name)) && (league === "all" || m.league === league),
      ),
    [upcoming.items, liveFor, league],
  );

  const stats = useMemo(() => {
    const settled = finished.filter((m) => isCorrect(m) !== null);
    const correct = settled.filter((m) => isCorrect(m)).length;
    return {
      live: upcoming.items.filter((m) => isLiveNow(m, liveFor(m.home.name, m.away.name))).length,
      upcoming: upcoming.items.length,
      value: upcoming.items.filter((m) => m.prediction?.isValuePick).length,
      settled: settled.length,
      correct,
      accuracy: settled.length ? Math.round((correct / settled.length) * 100) : null,
    };
  }, [upcoming.items, finished, liveFor]);

  // Games for the selected day + league (live games included, so slips stay stable once games kick off).
  const dayItems = useMemo(() => {
    const today = new Date();
    const tomorrow = new Date();
    tomorrow.setDate(today.getDate() + 1);
    return upcoming.items
      .filter((m) => {
        const k = new Date(m.kickoff);
        if (day === "today" && !isSameDay(k, today)) return false;
        if (day === "tomorrow" && !isSameDay(k, tomorrow)) return false;
        if (league !== "all" && m.league !== league) return false;
        return true;
      })
      .sort((a, b) => new Date(a.kickoff).getTime() - new Date(b.kickoff).getTime());
  }, [upcoming.items, day, league]);

  const visibleUpcoming = useMemo(
    () =>
      dayItems.filter((m) => {
        if (isLiveNow(m, liveFor(m.home.name, m.away.name))) return false; // shown in the Live now group
        if (valueOnly && !m.prediction?.isValuePick) return false;
        return true;
      }),
    [dayItems, valueOnly, liveFor],
  );

  const visibleResults = useMemo(
    () =>
      finished
        .filter((m) => {
          if (league !== "all" && m.league !== league) return false;
          if (resultFilter === "correct") return isCorrect(m) === true;
          if (resultFilter === "missed") return isCorrect(m) === false;
          return true;
        })
        .sort((a, b) => new Date(b.kickoff).getTime() - new Date(a.kickoff).getTime()),
    [finished, league, resultFilter],
  );

  // ---------- full model analysis for every game on the board ----------
  const upcomingKey = useMemo(
    () => JSON.stringify(upcoming.items.map((m) => ({ home: m.home.name, away: m.away.name }))),
    [upcoming.items],
  );

  useEffect(() => {
    const fixtures = JSON.parse(upcomingKey) as { home: string; away: string }[];
    if (fixtures.length === 0) return;
    let dead = false;
    fetch(`${ORACLE_API}/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fixtures, slip_games: 999 }), // analysis only: slips are built separately below
    })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("analysis unavailable"))))
      .then((d: { fixtures: Analysis[] }) => {
        if (dead) return;
        const map: Record<string, Analysis> = {};
        d.fixtures.forEach((x) => (map[akey(x.home, x.away)] = x));
        setAnalysis(map);
      })
      .catch(() => {
        /* cards fall back to the stored 1X2 prediction */
      });
    return () => {
      dead = true;
    };
  }, [upcomingKey]);

  // ---------- slips from the model service ----------
  const pairsKey = useMemo(
    () => JSON.stringify(dayItems.map((m) => ({ home: m.home.name, away: m.away.name }))),
    [dayItems],
  );
  const gameCount = dayItems.length;
  const n = Math.min(slipSize, gameCount);
  const sizeOptions = SLIP_SIZES.filter((s) => s <= gameCount);

  useEffect(() => {
    if (view !== "predictions" || n < 3) {
      setSlips([]);
      return;
    }
    let dead = false;
    setSlipsLoading(true);
    fetch(`${ORACLE_API}/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fixtures: JSON.parse(pairsKey), slip_games: n }),
    })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("slips unavailable"))))
      .then((d) => !dead && setSlips(d.slips ?? []))
      .catch(() => !dead && setSlips([]))
      .finally(() => !dead && setSlipsLoading(false));
    return () => {
      dead = true;
    };
  }, [pairsKey, n, view]);

  // ---------- leg colouring: green when the bet wins, red when it loses ----------
  const legState = (leg: Leg): { state: LegState; text: string } => {
    const all = [...upcoming.items, ...finished];
    const m = all.find((x) => x.home.name === leg.home && x.away.name === leg.away);
    if (!m) return { state: "pending", text: "" };
    if (m.status === "finished" && m.result?.homeGoals != null && m.result?.awayGoals != null) {
      const h = m.result.homeGoals;
      const a = m.result.awayGoals;
      const r = legResult(leg.code, h, a);
      return { state: r === "n/a" ? "pending" : r, text: `FT ${h}–${a}` };
    }
    const lv = liveFor(leg.home, leg.away);
    if (isLiveNow(m, lv)) {
      const li = liveInfo(lv);
      if (li && li.h !== null && li.a !== null) return { state: "live", text: `${li.h}–${li.a}` };
      return { state: "live", text: "Live" };
    }
    return { state: "pending", text: "" };
  };

  const slipState = (legs: Leg[]): LegState => {
    const states = legs.map((l) => legState(l).state);
    if (states.includes("lost")) return "lost";
    if (states.length > 0 && states.every((s) => s === "won")) return "won";
    if (states.includes("live")) return "live";
    return "pending";
  };

  const dayLabels: Record<DayFilter, string> = { today: "Today", tomorrow: "Tomorrow", upcoming: "All upcoming" };
  const resultLabels: Record<ResultFilter, string> = { all: "All results", correct: "Correct", missed: "Missed" };

  const upcomingGroups = groupByDay(visibleUpcoming);

  return (
    <main className="hp-page">
      <section className="hp-hero">
        <div className="hp-intro">
          <h1 className="hp-title">Match predictions</h1>
          <p className="hp-subtitle">
            Win, draw and loss probabilities from team strength, form, goals and head-to-head, with live scores as the
            games are played.
          </p>
        </div>

        <div className="hp-view" role="tablist" aria-label="Choose a section">
          <button
            type="button"
            role="tab"
            aria-selected={view === "predictions"}
            className={view === "predictions" ? "hp-view-btn is-active" : "hp-view-btn"}
            onClick={() => setView("predictions")}
          >
            Predictions
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "results"}
            className={view === "results" ? "hp-view-btn is-active" : "hp-view-btn"}
            onClick={() => setView("results")}
          >
            Results
            {finished.length > 0 && <span className="hp-view-count">{finished.length}</span>}
          </button>
        </div>
      </section>

      <section className="hp-stats" aria-label="Summary">
        <div className="hp-stat">
          <span className="hp-stat-value">{stats.live}</span>
          <span className="hp-stat-label">Live now</span>
        </div>
        <div className="hp-stat">
          <span className="hp-stat-value">{stats.upcoming}</span>
          <span className="hp-stat-label">Games on the board</span>
        </div>
        <div className="hp-stat">
          <span className="hp-stat-value">{stats.value}</span>
          <span className="hp-stat-label">Value picks</span>
        </div>
        <button type="button" className="hp-stat hp-stat-link" onClick={() => setView("results")}>
          <span className="hp-stat-value">{stats.accuracy === null ? "–" : `${stats.accuracy}%`}</span>
          <span className="hp-stat-label">
            Accuracy{stats.settled > 0 ? ` (${stats.correct} of ${stats.settled})` : ""}
          </span>
        </button>
      </section>

      <div className="hp-toolbar">
        {view === "predictions" ? (
          <div className="hp-tabs" role="tablist" aria-label="Choose a day">
            {(Object.keys(dayLabels) as DayFilter[]).map((d) => (
              <button
                key={d}
                type="button"
                role="tab"
                aria-selected={day === d}
                className={day === d ? "hp-tab is-active" : "hp-tab"}
                onClick={() => setDay(d)}
              >
                {dayLabels[d]}
              </button>
            ))}
          </div>
        ) : (
          <div className="hp-tabs" role="tablist" aria-label="Filter results">
            {(Object.keys(resultLabels) as ResultFilter[]).map((r) => (
              <button
                key={r}
                type="button"
                role="tab"
                aria-selected={resultFilter === r}
                className={resultFilter === r ? "hp-tab is-active" : "hp-tab"}
                onClick={() => setResultFilter(r)}
              >
                {resultLabels[r]}
              </button>
            ))}
          </div>
        )}

        <div className="hp-filters">
          <select aria-label="League" className="hp-select" value={league} onChange={(e) => setLeague(e.target.value)}>
            <option value="all">All leagues</option>
            {leagues.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
          {view === "predictions" && (
            <label className="auth-checkbox hp-value-toggle">
              <input type="checkbox" checked={valueOnly} onChange={(e) => setValueOnly(e.target.checked)} />
              Value picks only
            </label>
          )}
        </div>
      </div>

      {view === "predictions" ? (
        <>
          <p className="gm-note">
            {available
              ? `Live scores${updatedAt ? ` updated ${updatedAt.toLocaleTimeString()}` : ""}. They refresh by themselves and can lag the real match by a few minutes.`
              : "Live scores are not available right now. Predictions still show."}
          </p>

          {/* Slips */}
          {(slipsLoading || slips.length > 0) && (
            <section className="hx-slips-wrap" aria-label="Model slips">
              <div className="hx-slips-head">
                <h2 className="hx-h2">Model slips</h2>
                {sizeOptions.length > 1 && (
                  <label className="hx-size">
                    Games per slip
                    <select className="hp-select" value={n} onChange={(e) => setSlipSize(Number(e.target.value))}>
                      {sizeOptions.map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  </label>
                )}
              </div>

              {slipsLoading && slips.length === 0 ? (
                <div className="hx-slips">
                  {[0, 1, 2].map((i) => (
                    <div key={i} className="hx-slip hx-skeleton" />
                  ))}
                </div>
              ) : (
                <div className="hx-slips">
                  {slips.map((slip) => {
                    const st = slipState(slip.legs);
                    return (
                      <article key={slip.name} className={`hx-slip is-${st}`}>
                        <div className="hx-slip-head">
                          <h3>{slip.name.replace(/^Slip [A-C]: /, "")}</h3>
                          <span className="hx-pill">{slip.n_legs} games</span>
                        </div>
                        <div className="hx-legs">
                          {slip.legs.map((leg) => {
                            const { state, text } = legState(leg);
                            return (
                              <div key={`${leg.home}|${leg.away}|${leg.code}`} className={`hx-leg is-${state}`}>
                                <div className="hx-leg-main">
                                  <span className="hx-leg-fixture">
                                    {leg.fixture} · <em>{leg.market}</em>
                                  </span>
                                  <span className="hx-leg-pick">{leg.label}</span>
                                </div>
                                <div className="hx-leg-side">
                                  {text && (
                                    <span className={`hx-tag is-${state}`}>
                                      {state === "won" ? "Won " : state === "lost" ? "Lost " : ""}
                                      {text}
                                    </span>
                                  )}
                                  <span className="hx-leg-prob">{pct(leg.prob)}</span>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                        <div className="hx-tiles">
                          <div><b>{pct(slip.combined_prob)}</b><span>All legs win</span></div>
                          <div><b>{slip.combined_fair_odds}</b><span>Model odds</span></div>
                          <div><b>{pct(slip.prob_all_but_one)}</b><span>Max one fails</span></div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {liveNow.length > 0 && (
            <>
              <h2 className="hx-h2 hx-h2-live">
                <i className="hx-dot" aria-hidden="true" /> Live now
              </h2>
              <ul className="hx-grid">
                {liveNow.map((m) => (
                  <li key={m._id}>
                    <MatchCard m={m} live={liveFor(m.home.name, m.away.name)} a={analysis[akey(m.home.name, m.away.name)]} />
                  </li>
                ))}
              </ul>
            </>
          )}

          <Section
            loading={upcoming.loading}
            error={upcoming.error}
            onRetry={upcoming.reload}
            empty={visibleUpcoming.length === 0}
            emptyText="No predictions match these filters. Try another day or league."
          >
            {upcomingGroups.map((g) => (
              <div key={g.key} className="hx-day">
                <h2 className="hx-h2">
                  {g.label} <span className="hx-count">{g.items.length}</span>
                </h2>
                <ul className="hx-grid">
                  {g.items.map((m) => (
                    <li key={m._id}>
                      <MatchCard m={m} live={liveFor(m.home.name, m.away.name)} a={analysis[akey(m.home.name, m.away.name)]} />
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </Section>
        </>
      ) : (
        <Section
          loading={finishedRaw.loading}
          error={finishedRaw.error}
          onRetry={finishedRaw.reload}
          empty={visibleResults.length === 0}
          emptyText={
            finished.length === 0
              ? "No final scores yet. Results appear here once matches finish."
              : "No results match these filters."
          }
        >
          <ul className="hx-grid">
            {visibleResults.map((m) => (
              <li key={m._id}>
                <MatchCard m={m} finished />
              </li>
            ))}
          </ul>
        </Section>
      )}

      <p className="hp-disclaimer">
        Predictions are probabilities, not guarantees. Only bet what you can afford to lose. Over 18s only.
      </p>
    </main>
  );
}

export default HomePage;