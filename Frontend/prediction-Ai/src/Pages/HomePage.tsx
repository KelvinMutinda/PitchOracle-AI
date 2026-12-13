import { useMemo, useState } from "react";
import {
  GameCard,
  Section,
  actualOutcome,
  isCorrect,
  isLiveNow,
  useLiveScores,
  useMatches,
} from "../Pages/gameUi";

type View = "predictions" | "results";
type DayFilter = "today" | "tomorrow" | "upcoming";
type ResultFilter = "all" | "correct" | "missed";

const isSameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

function HomePage() {
  const upcoming = useMatches("published=true&upcoming=true");
  const finishedRaw = useMatches("published=true&status=finished");
  const { liveFor, updatedAt, available } = useLiveScores();

  const [view, setView] = useState<View>("predictions");
  const [day, setDay] = useState<DayFilter>("upcoming");
  const [resultFilter, setResultFilter] = useState<ResultFilter>("all");
  const [league, setLeague] = useState("all");
  const [valueOnly, setValueOnly] = useState(false);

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

  const visibleUpcoming = useMemo(() => {
    const today = new Date();
    const tomorrow = new Date();
    tomorrow.setDate(today.getDate() + 1);

    return upcoming.items
      .filter((m) => {
        if (isLiveNow(m, liveFor(m.home.name, m.away.name))) return false; // shown in the Live now group
        const k = new Date(m.kickoff);
        if (day === "today" && !isSameDay(k, today)) return false;
        if (day === "tomorrow" && !isSameDay(k, tomorrow)) return false;
        if (league !== "all" && m.league !== league) return false;
        if (valueOnly && !m.prediction?.isValuePick) return false;
        return true;
      })
      .sort((a, b) => new Date(a.kickoff).getTime() - new Date(b.kickoff).getTime());
  }, [upcoming.items, day, league, valueOnly, liveFor]);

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

  const dayLabels: Record<DayFilter, string> = { today: "Today", tomorrow: "Tomorrow", upcoming: "All upcoming" };
  const resultLabels: Record<ResultFilter, string> = { all: "All results", correct: "Correct", missed: "Missed" };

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

          {liveNow.length > 0 && (
            <>
              <h2 className="gm-heading">
                <i className="gm-pulse" aria-hidden="true" /> Live now
              </h2>
              <ul className="gm-grid">
                {liveNow.map((m) => (
                  <li key={m._id}>
                    <GameCard match={m} live={liveFor(m.home.name, m.away.name)} />
                  </li>
                ))}
              </ul>
              <h2 className="gm-heading">Coming up</h2>
            </>
          )}

          <Section
            loading={upcoming.loading}
            error={upcoming.error}
            onRetry={upcoming.reload}
            empty={visibleUpcoming.length === 0}
            emptyText="No predictions match these filters. Try another day or league."
          >
            <ul className="gm-grid">
              {visibleUpcoming.map((m) => (
                <li key={m._id}>
                  <GameCard match={m} live={liveFor(m.home.name, m.away.name)} />
                </li>
              ))}
            </ul>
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
          <ul className="gm-grid">
            {visibleResults.map((m) => (
              <li key={m._id}>
                <GameCard match={m} />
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