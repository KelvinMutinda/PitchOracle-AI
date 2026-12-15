"""PitchOracle AI API.  Run:  uvicorn api:app --reload --port 8000"""
import difflib
import os
import random
import re
import time
import unicodedata
from datetime import date as date_cls, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import joblib
import numpy as np
import pandas as pd
import requests
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from features import TeamState  # noqa: F401  (TeamState must be importable to load the model)

HERE = Path(__file__).parent
load_dotenv(HERE / ".env")
FD_KEY = os.getenv("FOOTBALL_DATA_KEY", "")                 # free key from football-data.org
TIMEZONE = os.getenv("TIMEZONE", "Africa/Nairobi")
COMPETITIONS = "PL,ELC,PD,BL1,SA,FL1,DED,PPL"               # leagues the model was trained on (free-plan codes)

MODEL_PATH = HERE / "pitchoracle.joblib"
if not MODEL_PATH.exists():
    raise RuntimeError("pitchoracle.joblib not found. Run `python train.py` first.")
BUNDLE = joblib.load(MODEL_PATH)
MODELS, STATE, METRICS, ACTIVE = BUNDLE["models"], BUNDLE["state"], BUNDLE["metrics"], BUNDLE["active"]
TEAM_SET = {t["name"] for t in ACTIVE}

DATASET_PATH = HERE / "data" / "_combined_matches.csv"
DATASET = pd.read_csv(DATASET_PATH, parse_dates=["Date"]) if DATASET_PATH.exists() else None

app = FastAPI(title="PitchOracle AI")
origins = ["http://localhost:5173", "http://localhost:3000"] + [
    o.strip() for o in os.getenv("ALLOWED_ORIGINS", "").split(",") if o.strip()]
app.add_middleware(CORSMiddleware, allow_origins=origins, allow_methods=["*"], allow_headers=["*"])


class Fixture(BaseModel):
    home: str
    away: str


class AnalyzeRequest(BaseModel):
    fixtures: list[Fixture]
    slip_games: int = 8            # how many games each slip should contain


# ───────────────────────── team-name matching (live feed -> model names) ─────────────────────────
ALIASES = {
    "manchester united": "Man United", "manchester city": "Man City", "tottenham hotspur": "Tottenham",
    "wolverhampton wanderers": "Wolves", "newcastle united": "Newcastle", "nottingham forest": "Nott'm Forest",
    "west ham united": "West Ham", "brighton hove albion": "Brighton", "leeds united": "Leeds",
    "leicester city": "Leicester", "sheffield united": "Sheffield United", "west bromwich albion": "West Brom",
    "queens park rangers": "QPR", "norwich city": "Norwich", "ipswich town": "Ipswich",
    "club atletico de madrid": "Ath Madrid", "atletico madrid": "Ath Madrid", "athletic club": "Ath Bilbao",
    "real betis balompie": "Betis", "real betis": "Betis", "real sociedad de futbol": "Sociedad",
    "real sociedad": "Sociedad", "rayo vallecano de madrid": "Vallecano", "rc celta de vigo": "Celta",
    "rcd espanyol de barcelona": "Espanol", "rcd mallorca": "Mallorca", "deportivo alaves": "Alaves",
    "paris saint germain": "Paris SG", "olympique de marseille": "Marseille", "olympique lyonnais": "Lyon",
    "as saint etienne": "St Etienne", "stade rennais": "Rennes", "stade brestois 29": "Brest",
    "inter milan": "Inter", "fc internazionale milano": "Inter", "ac milan": "Milan",
    "hellas verona": "Verona", "bayer 04 leverkusen": "Leverkusen", "borussia monchengladbach": "M'gladbach",
    "eintracht frankfurt": "Ein Frankfurt", "borussia dortmund": "Dortmund", "1 fc koln": "FC Koln",
    "fc bayern munchen": "Bayern Munich", "1 fsv mainz 05": "Mainz", "sc freiburg": "Freiburg",
    "tsg 1899 hoffenheim": "Hoffenheim", "vfl wolfsburg": "Wolfsburg", "fc augsburg": "Augsburg",
    "vfb stuttgart": "Stuttgart", "1 fc union berlin": "Union Berlin", "fc st pauli 1910": "St Pauli",
    "hamburger sv": "Hamburg", "vfl bochum 1848": "Bochum", "1 fc heidenheim 1846": "Heidenheim",
    "sporting clube de portugal": "Sporting CP", "sl benfica": "Benfica", "fc porto": "Porto",
    "sporting clube de braga": "Sp Braga", "psv": "PSV Eindhoven", "afc ajax": "Ajax",
}
STOP = {"fc", "cf", "afc", "sc", "ac", "as", "ss", "us", "ssc", "rc", "rcd", "cd", "ud", "fk", "sv", "vfl",
        "vfb", "tsg", "ca", "club", "de", "calcio", "1", "04", "05", "1899", "1846", "1910", "1848", "29", "balompie"}


def plain(s: str) -> str:
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower()
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9]+", " ", s)).strip()


def core(s: str) -> str:
    return " ".join(t for t in plain(s).split() if t not in STOP)


def alias_key(s: str) -> str:
    return " ".join(t for t in plain(s).split() if t not in ("fc", "cf", "afc"))


ALIASES = {alias_key(k): v for k, v in ALIASES.items()}
CORE_INDEX = {core(t): t for t in TEAM_SET}


def resolve_team(name: str):
    """Map a live-feed team name (e.g. 'Manchester City FC') to the model's name ('Man City')."""
    if name in TEAM_SET:
        return name
    alias = ALIASES.get(alias_key(name))
    if alias in TEAM_SET:
        return alias
    c = core(name)
    if c in CORE_INDEX:
        return CORE_INDEX[c]
    close = difflib.get_close_matches(c, list(CORE_INDEX), n=1, cutoff=0.88)   # strict: a wrong team is worse than none
    return CORE_INDEX[close[0]] if close else None


# ───────────────────────── live / matchday fixtures (football-data.org) ─────────────────────────
_cache: dict = {}


def fetch_fd(day: date_cls) -> list:
    key = day.isoformat()
    hit = _cache.get(key)
    if hit and time.time() - hit[0] < 60:                    # free plan allows 10 requests/minute
        return hit[1]
    if not FD_KEY:
        raise HTTPException(503, "FOOTBALL_DATA_KEY is not set. Put it in Model/.env (see setup steps).")
    try:
        r = requests.get(
            "https://api.football-data.org/v4/matches",
            params={"dateFrom": (day - timedelta(days=1)).isoformat(),
                    "dateTo": (day + timedelta(days=1)).isoformat(), "competitions": COMPETITIONS},
            headers={"X-Auth-Token": FD_KEY}, timeout=20)
    except requests.RequestException as e:
        raise HTTPException(502, f"Could not reach football-data.org: {e}")
    if r.status_code == 429:
        raise HTTPException(429, "football-data.org rate limit reached (10/min). Wait a minute and try again.")
    if r.status_code in (400, 401, 403):
        raise HTTPException(502, f"football-data.org refused the request ({r.status_code}): {r.text[:200]}")
    r.raise_for_status()
    matches = r.json().get("matches", [])
    _cache[key] = (time.time(), matches)
    return matches


def minute_label(m: dict, kickoff: datetime):
    """Match clock for the live badge. Uses the feed's minute when it sends one, otherwise estimates it
    from the kick-off time (estimated=True). Returns (label or None, estimated)."""
    status = m.get("status")
    if status == "PAUSED":
        return "HT", False
    if status != "IN_PLAY":
        return None, False
    if isinstance(m.get("minute"), int):
        extra = m.get("injuryTime")
        return (f"{m['minute']}+{extra}'" if extra else f"{m['minute']}'"), False
    elapsed = (datetime.now(timezone.utc) - kickoff).total_seconds() / 60
    if elapsed < 0:
        return None, True
    if elapsed <= 45:
        return f"{max(1, int(elapsed))}'", True
    if elapsed <= 63:                                        # first-half stoppage time / half-time break
        return "45+'", True
    minute = 45 + int(elapsed - 63)
    return (f"{minute}'" if minute <= 90 else "90+'"), True


# ───────────────────────── predictions ─────────────────────────
WIN_THRESHOLD = 0.65   # a straight win replaces a double chance once the model gives it at least this chance


def prob_yes(name: str, x):
    m = MODELS.get(name)
    return float(m.predict_proba(x)[0][1]) if m is not None else None


def market(group: str, code: str, label: str, prob: float) -> dict:
    prob = float(min(max(prob, 0.001), 0.999))
    return {"market": group, "code": code, "label": label, "prob": prob, "fair_odds": round(1 / prob, 2)}


def market_key(code: str):
    """Which trained model produced a market (its name in the report card)."""
    if code in ("H", "A", "1X", "X2"):
        return "result"
    if code == "O1.5":
        return "over15"
    if code in ("O2.5", "U2.5"):
        return "over25"
    if code == "BTTS":
        return "btts"
    if code.startswith("C_"):
        return "corners_o" + code[3:]                      # C_O8.5 and C_U8.5 both come from corners_o8.5
    return None


def trusted(code: str) -> bool:
    """A market is used for picks and slips only if, in testing, its model beat a simple guess (lower log loss)."""
    r = METRICS["markets"].get(market_key(code) or "")
    return bool(r) and r["log_loss"] < r["baseline_log_loss"]


def pool(pred: dict, exclude=()) -> list:
    """Trusted markets of one game, most likely first, skipping any code in `exclude`."""
    return [m for m in pred["markets"] if trusted(m["code"]) and m["code"] not in exclude]


def top(ms: list):
    return max(ms, key=lambda m: m["prob"]) if ms else None


def summary_picks(pred: dict) -> dict:
    """The model's headline picks for one game, trusted markets only."""
    ms = pool(pred)
    best_win = top([m for m in ms if m["code"] in ("H", "A")])
    if best_win and best_win["prob"] >= WIN_THRESHOLD:
        result = best_win
    else:
        result = top([m for m in ms if m["market"] == "Double chance"]) or best_win
    return {
        "best": top(ms),
        "result": result,
        "goals": top([m for m in ms if m["market"] == "Goals"]),
        "corners": top([m for m in ms if m["market"] == "Corners"]),
    }


def predict_one(home: str, away: str) -> dict:
    if home == away:
        raise HTTPException(400, "Pick two different teams")
    for t in (home, away):
        if t not in STATE.elo:
            raise HTTPException(404, f"Unknown team: {t}")
    x = np.array([STATE.features(home, away)])
    p = MODELS["result"].predict_proba(x)[0]
    ph, pdraw, pa = float(p[0]), float(p[1]), float(p[2])

    markets = [
        market("Match result", "H", f"{home} to win", ph),
        market("Match result", "A", f"{away} to win", pa),
        market("Double chance", "1X", f"{home} or Draw", ph + pdraw),
        market("Double chance", "X2", f"{away} or Draw", pdraw + pa),
    ]
    for key, code, text in (("over15", "O1.5", "Over 1.5 goals"), ("over25", "O2.5", "Over 2.5 goals")):
        pr = prob_yes(key, x)
        if pr is not None:
            markets.append(market("Goals", code, text, pr))
    o25 = prob_yes("over25", x)
    if o25 is not None:
        markets.append(market("Goals", "U2.5", "Under 2.5 goals", 1 - o25))
    b = prob_yes("btts", x)
    if b is not None:
        markets.append(market("Goals", "BTTS", "Both teams to score", b))
    for line in (8.5, 9.5, 10.5):
        pr = prob_yes(f"corners_o{line}", x)
        if pr is not None:
            markets.append(market("Corners", f"C_O{line}", f"Over {line} corners", pr))
            markets.append(market("Corners", f"C_U{line}", f"Under {line} corners", 1 - pr))
    markets.sort(key=lambda m: m["prob"], reverse=True)

    xh, xa = STATE.expected_goals(home, away)
    xch, xca = STATE.expected_corners(home, away)
    pred = {
        "home": home, "away": away,
        "probs": {"H": ph, "D": pdraw, "A": pa},
        "markets": markets, "best_pick": markets[0],
        "expected_goals": {"home": round(xh, 2), "away": round(xa, 2), "total": round(xh + xa, 2)},
        "expected_corners": {"home": round(xch, 1), "away": round(xca, 1), "total": round(xch + xca, 1)},
        "h2h": {k: round(v, 2) for k, v in STATE.h2h_stats(home, away).items()},
        "form": {"home": STATE.summary(home), "away": STATE.summary(away)},
        "elo": {"home": round(STATE.get_elo(home)), "away": round(STATE.get_elo(away))},
    }
    pred["picks"] = summary_picks(pred)
    return pred


# ───────────────────────── slips ─────────────────────────
def make_leg(pred: dict, m: dict) -> dict:
    return {"fixture": f"{pred['home']} vs {pred['away']}", "home": pred["home"], "away": pred["away"], **m}


def make_slip(name: str, preds: list, picks: list) -> dict:
    legs = [make_leg(preds[i], m) for i, m in picks]
    legs.sort(key=lambda l: l["prob"], reverse=True)
    combined = float(np.prod([l["prob"] for l in legs]))
    return {"name": name, "description": "", "legs": legs,
            "combined_prob": combined, "combined_fair_odds": round(1 / combined, 2)}


def at_least(probs: list, k: int) -> float:
    """Chance that at least k of the legs win (the legs are treated as independent)."""
    dist = [1.0]
    for p in probs:
        nxt = [0.0] * (len(dist) + 1)
        for wins, v in enumerate(dist):
            nxt[wins] += v * (1 - p)
            nxt[wins + 1] += v * p
        dist = nxt
    return float(sum(dist[k:]))


def greedy(cands: list, n: int, cap: int, used: set | None = None) -> list:
    """Take the most likely (game, market) pairs first: one leg per game, and no market code
    more than `cap` times, so a slip is not filled with a single kind of bet."""
    used = set() if used is None else used
    counts, picks = {}, []
    for i, m in sorted(cands, key=lambda t: t[1]["prob"], reverse=True):
        if len(picks) >= n:
            break
        if i in used or counts.get(m["code"], 0) >= cap:
            continue
        used.add(i)
        counts[m["code"]] = counts.get(m["code"], 0) + 1
        picks.append((i, m))
    return picks


def picks_best(preds: list, n: int, ex: dict) -> list:
    """Slip A: the surest pick per game across every trusted market, any one market capped at a third."""
    cands = [(i, m) for i, p in enumerate(preds) for m in pool(p, ex.get(i, ()))]
    return greedy(cands, n, -(-n // 3))


def picks_results(preds: list, n: int, ex: dict) -> list:
    """Slip B: a direct win where the model gives it WIN_THRESHOLD or more (at most half the slip),
    a double chance everywhere else."""
    cap = max(1, n // 2)
    strong, rest = [], []
    for i, p in enumerate(preds):
        ms = pool(p, ex.get(i, ()))
        bw = top([m for m in ms if m["code"] in ("H", "A")])
        bd = top([m for m in ms if m["market"] == "Double chance"])
        if bw and bw["prob"] >= WIN_THRESHOLD:
            strong.append((i, bw, bd))
        elif bd:
            rest.append((i, bd))
    strong.sort(key=lambda t: t[1]["prob"], reverse=True)
    picks = [(i, bw) for i, bw, _ in strong[:cap]]
    rest += [(i, bd) for i, _, bd in strong[cap:] if bd]
    rest.sort(key=lambda t: t[1]["prob"], reverse=True)
    return (picks + rest)[:n]


def picks_goals_corners(preds: list, n: int, ex: dict) -> list:
    """Slip C: half corners, half goals, each from the games where that market is surest."""
    k = n // 2
    corner_c, goal_c = [], []
    for i, p in enumerate(preds):
        for m in pool(p, ex.get(i, ())):
            if m["market"] == "Corners":
                corner_c.append((i, m))
            elif m["market"] == "Goals":
                goal_c.append((i, m))
    used: set = set()
    picks = greedy(corner_c, k, max(1, -(-k // 2)), used)
    picks += greedy(goal_c, n - len(picks), -(-n // 3), used)
    if len(picks) < n:
        picks += greedy(corner_c, n - len(picks), n, used)
    return picks


SLIP_STYLES = [
    ("Slip A: Best picks", picks_best),
    ("Slip B: Match results", picks_results),
    ("Slip C: Goals and corners", picks_goals_corners),
]


def build_slips(preds: list, n: int = 8):
    """Three slips of exactly n games each, each built from a different kind of market.
    Only markets that beat a simple guess in testing are used. A slip that would repeat an
    earlier one is rebuilt with each game's next-best pick."""
    n = max(3, n)
    if len(preds) < n:
        return [], f"Select at least {n} fixtures to build {n}-game slips."
    slips, seen = [], []
    for name, build in SLIP_STYLES:
        excluded: dict = {}
        for _ in range(4):
            picks = build(preds, n, excluded)
            if len(picks) < n:
                break
            key = frozenset((i, m["code"]) for i, m in picks)
            if key not in seen:
                seen.append(key)
                slip = make_slip(name, preds, picks)
                probs = [l["prob"] for l in slip["legs"]]
                slip["n_legs"] = n
                slip["expected_legs"] = round(sum(probs), 1)
                slip["prob_all_but_one"] = at_least(probs, n - 1)
                slips.append(slip)
                break
            for i, m in picks:
                excluded.setdefault(i, set()).add(m["code"])
    notes = []
    if len(slips) < 3:
        notes.append("Not enough reliable picks to build all three slips.")
    left_out = [r["label"] for r in METRICS["markets"].values() if r["log_loss"] >= r["baseline_log_loss"]]
    if left_out:
        notes.append("Not used (no better than a simple guess in testing): " + ", ".join(left_out) + ".")
    return slips, " ".join(notes) or None


# ───────────────────────── endpoints ─────────────────────────
@app.get("/health")
def health():
    return {"status": "ok", "live_feed": bool(FD_KEY)}


@app.get("/teams")
def teams():
    return {"teams": ACTIVE}


@app.get("/metrics")
def metrics():
    return METRICS


@app.get("/matches")
def matches(date: str | None = None):
    """Fixtures and live scores for one day (default: today). Scores on the free plan are slightly delayed."""
    tz = ZoneInfo(TIMEZONE)
    try:
        day = datetime.strptime(date, "%Y-%m-%d").date() if date else datetime.now(tz).date()
    except ValueError:
        raise HTTPException(400, "date must look like 2026-12-13")
    rows = []
    for m in fetch_fd(day):
        kickoff = datetime.fromisoformat(m["utcDate"].replace("Z", "+00:00"))
        if kickoff.astimezone(tz).date() != day:
            continue
        full = (m.get("score") or {}).get("fullTime") or {}
        home_api, away_api = m["homeTeam"]["name"], m["awayTeam"]["name"]
        home, away = resolve_team(home_api), resolve_team(away_api)
        minute, estimated = minute_label(m, kickoff)
        rows.append({
            "id": m["id"], "competition": m["competition"]["name"], "kickoff": m["utcDate"],
            "status": m["status"], "minute": minute, "minute_estimated": estimated,
            "score": {"home": full.get("home"), "away": full.get("away")},
            "home_api": home_api, "away_api": away_api, "home": home, "away": away,
            "analyzable": bool(home and away),
        })
    rows.sort(key=lambda r: r["kickoff"])
    return {"date": day.isoformat(), "timezone": TIMEZONE, "matches": rows}


@app.post("/predict")
def predict(f: Fixture):
    return predict_one(f.home, f.away)


@app.post("/analyze")
def analyze(req: AnalyzeRequest):
    if not req.fixtures:
        raise HTTPException(400, "Select at least one fixture")
    seen, preds, skipped = set(), [], []
    for f in req.fixtures:
        if (f.home, f.away) in seen:
            continue
        seen.add((f.home, f.away))
        try:
            preds.append(predict_one(f.home, f.away))
        except HTTPException:                                  # a team the model does not know: skip that game only
            skipped.append(f"{f.home} vs {f.away}")
    if not preds:
        raise HTTPException(404, "None of these teams are in the model.")
    slips, note = build_slips(preds, req.slip_games)
    return {"fixtures": preds, "slips": slips, "slips_note": note, "skipped": skipped}


@app.get("/sample-fixtures")
def sample_fixtures(n: int = 10):
    """Random same-league pairings, only for testing the UI (not real upcoming matches)."""
    by_league = {}
    for t in ACTIVE:
        by_league.setdefault(t["league"], []).append(t["name"])
    pairs = []
    for names in by_league.values():
        random.shuffle(names)
        pairs += [{"home": names[i], "away": names[i + 1]} for i in range(0, len(names) - 1, 2)]
    random.shuffle(pairs)
    return {"fixtures": pairs[:n]}


@app.get("/dataset/summary")
def dataset_summary():
    files = sorted(p.name for p in (HERE / "data").glob("*.csv") if not p.name.startswith("_"))
    if DATASET is None:
        return {"available": False, "files": files}
    by_league = DATASET.groupby("League").size().sort_values(ascending=False)
    return {"available": True, "matches": int(len(DATASET)),
            "from": DATASET["Date"].min().strftime("%Y-%m-%d"), "to": DATASET["Date"].max().strftime("%Y-%m-%d"),
            "leagues": [{"league": k, "matches": int(v)} for k, v in by_league.items()],
            "files": files, "with_corners": int(DATASET["HC"].notna().sum())}


@app.get("/dataset/matches")
def dataset_matches(league: str | None = None, team: str | None = None, limit: int = 30):
    if DATASET is None:
        raise HTTPException(404, "Dataset not found. Run `python train.py` first.")
    df = DATASET
    if league:
        df = df[df["League"] == league]
    if team:
        df = df[(df["HomeTeam"] == team) | (df["AwayTeam"] == team)]
    df = df.sort_values("Date", ascending=False).head(max(1, min(limit, 200))).copy()
    df["Date"] = df["Date"].dt.strftime("%Y-%m-%d")
    df = df.astype(object).where(df.notna(), None)
    return {"rows": df.to_dict("records")}