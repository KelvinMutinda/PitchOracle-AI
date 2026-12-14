import { useMemo, useState } from "react";
import Header from "../nav/Header";
import { GameCard, Section, actualOutcome, isCorrect, isLiveNow, useLiveScores, useMatches } from "./gameUi";

type Filter = "all" | "correct" | "missed";

function Results() {
  const finishedRaw = useMatches("published=true&status=finished");
  const upcoming = useMatches("published=true&upcoming=true");
  const { liveFor, updatedAt, available } = useLiveScores();
  const [filter, setFilter] = useState<Filter>("all");
  const [league, setLeague] = useState("all");

  // Only published matches that really have a final score.
  const finished = useMemo(
    () => finishedRaw.items.filter((m) => m.isPublished !== false && m.status === "finished" && actualOutcome(m) !== null),
    [finishedRaw.items],
  );

  const leagues = useMemo(() => [...new Set(finished.map((m) => m.league))].sort(), [finished]);

  const liveNow = useMemo(
    () => upcoming.items.filter((m) => isLiveNow(m, liveFor(m.home.name, m.away.name))),
    [upcoming.items, liveFor],
  );

  const stats = useMemo(() => {
    const settled = finished.filter((m) => isCorrect(m) !== null);
    const correct = settled.filter((m) => isCorrect(m)).length;
    return {
      settled: settled.length,
      correct,
      missed: settled.length - correct,
      accuracy: settled.length ? Math.round((correct / settled.length) * 100) : null,
    };
  }, [finished]);

  // How the predictions did in each league
  const byLeague = useMemo(() => {
    const rows = new Map<string, { played: number; correct: number }>();
    finished.forEach((m) => {
      const ok = isCorrect(m);
      if (ok === null) return;
      const row = rows.get(m.league) ?? { played: 0, correct: 0 };
      row.played += 1;
      if (ok) row.correct += 1;
      rows.set(m.league, row);
    });
    return [...rows.entries()]
      .map(([name, r]) => ({ name, ...r, accuracy: Math.round((r.correct / r.played) * 100) }))
      .sort((a, b) => b.played - a.played);
  }, [finished]);

  // Last ten settled predictions, oldest first
  const form = useMemo(
    () =>
      finished
        .filter((m) => isCorrect(m) !== null)
        .sort((a, b) => new Date(b.kickoff).getTime() - new Date(a.kickoff).getTime())
        .slice(0, 10)
        .reverse(),
    [finished],
  );

  const visible = useMemo(
    () =>
      finished
        .filter((m) => {
          if (league !== "all" && m.league !== league) return false;
          if (filter === "correct") return isCorrect(m) === true;
          if (filter === "missed") return isCorrect(m) === false;
          return true;
        })
        .sort((a, b) => new Date(b.kickoff).getTime() - new Date(a.kickoff).getTime()),
    [finished, filter, league],
  );

  const labels: Record<Filter, string> = { all: "All results", correct: "Correct", missed: "Missed" };

  return (
    <>
      <Header />
      <main className="hp-page">
        <section className="hp-intro">
          <h1 className="hp-title">Results</h1>
          <p className="hp-subtitle">
            {stats.accuracy === null
              ? "Past predictions and how they turned out will appear here."
              : `${stats.correct} of ${stats.settled} predictions were correct (${stats.accuracy}%).`}
          </p>
        </section>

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
            <p className="gm-note">
              {available && updatedAt
                ? `Live scores updated ${updatedAt.toLocaleTimeString()}. They can lag the real match by a few minutes.`
                : "Live scores are not available right now."}
            </p>
          </>
        )}

        {stats.settled > 0 && (
          <>
            <section className="hp-stats" aria-label="Summary">
              <div className="hp-stat">
                <span className="hp-stat-value">{stats.settled}</span>
                <span className="hp-stat-label">Games settled</span>
              </div>
              <div className="hp-stat">
                <span className="hp-stat-value">{stats.correct}</span>
                <span className="hp-stat-label">Correct</span>
              </div>
              <div className="hp-stat">
                <span className="hp-stat-value">{stats.missed}</span>
                <span className="hp-stat-label">Missed</span>
              </div>
              <div className="hp-stat">
                <span className="hp-stat-value">{stats.accuracy}%</span>
                <span className="hp-stat-label">Accuracy</span>
              </div>
            </section>

            <div className="gm-form" aria-label="Last settled predictions">
              <span className="gm-form-label">Recent form</span>
              <span className="gm-form-dots">
                {form.map((m) => (
                  <i
                    key={m._id}
                    className={isCorrect(m) ? "gm-dot is-correct" : "gm-dot is-missed"}
                    title={`${m.home.name} ${m.result?.homeGoals}–${m.result?.awayGoals} ${m.away.name}: ${
                      isCorrect(m) ? "correct" : "missed"
                    }`}
                  />
                ))}
              </span>
              <span className="gm-note">Last {form.length} settled</span>
            </div>

            {byLeague.length > 1 && (
              <div className="gm-table-wrap">
                <table className="gm-table">
                  <thead>
                    <tr>
                      <th>League</th>
                      <th>Games</th>
                      <th>Correct</th>
                      <th>Accuracy</th>
                    </tr>
                  </thead>
                  <tbody>
                    {byLeague.map((r) => (
                      <tr key={r.name}>
                        <td>{r.name}</td>
                        <td>{r.played}</td>
                        <td>{r.correct}</td>
                        <td>{r.accuracy}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}

        <div className="hp-toolbar">
          <div className="hp-tabs" role="tablist" aria-label="Filter results">
            {(Object.keys(labels) as Filter[]).map((f) => (
              <button
                key={f}
                type="button"
                role="tab"
                aria-selected={filter === f}
                className={filter === f ? "hp-tab is-active" : "hp-tab"}
                onClick={() => setFilter(f)}
              >
                {labels[f]}
              </button>
            ))}
          </div>
          <div className="hp-filters">
            <select aria-label="League" className="hp-select" value={league} onChange={(e) => setLeague(e.target.value)}>
              <option value="all">All leagues</option>
              {leagues.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          </div>
        </div>

        <Section
          loading={finishedRaw.loading}
          error={finishedRaw.error}
          onRetry={finishedRaw.reload}
          empty={visible.length === 0}
          emptyText={
            finished.length === 0
              ? "No final scores yet. Results appear here once matches finish."
              : "No results match these filters."
          }
        >
          <ul className="gm-grid">
            {visible.map((m) => (
              <li key={m._id}>
                <GameCard match={m} />
              </li>
            ))}
          </ul>
        </Section>

        <p className="hp-disclaimer">
          Predictions are probabilities, not guarantees. Only bet what you can afford to lose. Over 18s only.
        </p>
      </main>
    </>
  );
}

export default Results;