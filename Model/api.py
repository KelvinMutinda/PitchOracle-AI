"""PitchOracle AI API.  Run:  uvicorn api:app --reload --port 8000"""
import difflib
import math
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
    target_odds: float = 80.0      # combined odds the "best slip" should reach
    mega_games: int = 8            # how many games the "best slip" should contain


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
def prob_yes(name: str, x):
    m = MODELS.get(name)
    return float(m.predict_proba(x)[0][1]) if m is not None else None


def market(group: str, code: str, label: str, prob: float) -> dict:
    prob = float(min(max(prob, 0.001), 0.999))
    return {"market": group, "code": code, "label": label, "prob": prob, "fair_odds": round(1 / prob, 2)}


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
    return {
        "home": home, "away": away,
        "probs": {"H": ph, "D": pdraw, "A": pa},
        "markets": markets, "best_pick": markets[0],
        "expected_goals": {"home": round(xh, 2), "away": round(xa, 2), "total": round(xh + xa, 2)},
        "expected_corners": {"home": round(xch, 1), "away": round(xca, 1), "total": round(xch + xca, 1)},
        "h2h": {k: round(v, 2) for k, v in STATE.h2h_stats(home, away).items()},
        "form": {"home": STATE.summary(home), "away": STATE.summary(away)},
        "elo": {"home": round(STATE.get_elo(home)), "away": round(STATE.get_elo(away))},
    }


def best_per_fixture(preds: list, allow=None) -> list:
    out = []
    for i, p in enumerate(preds):
        cands = [m for m in p["markets"] if allow is None or allow(m)]
        if cands:
            out.append((i, max(cands, key=lambda m: m["prob"])))
    out.sort(key=lambda t: t[1]["prob"], reverse=True)
    return out


def make_leg(pred: dict, m: dict) -> dict:
    return {"fixture": f"{pred['home']} vs {pred['away']}", "home": pred["home"], "away": pred["away"], **m}


def make_slip(name: str, description: str, preds: list, picks: list) -> dict:
    legs = [make_leg(preds[i], m) for i, m in picks]
    legs.sort(key=lambda l: l["prob"], reverse=True)
    combined = float(np.prod([l["prob"] for l in legs]))
    return {"name": name, "description": description, "legs": legs,
            "combined_prob": combined, "combined_fair_odds": round(1 / combined, 2)}


def build_mega(preds: list, bankers: list, target: float, n: int):
    """The 'best slip': n games (the 2 bankers + n-2 more) whose model odds multiply to about `target`.
    Legs are chosen one market per game, then swapped around until the total is as close to the target as possible."""
    if len(preds) < n or n < 3:
        return None
    min_prob = 0.45
    odds = lambda m: 1 / m["prob"]
    banker_idx = {i for i, _ in bankers}
    chosen = {i: m for i, m in bankers}
    rest = [i for i in range(len(preds)) if i not in banker_idx]
    base = float(np.prod([odds(m) for m in chosen.values()]))
    per_leg = (target / base) ** (1 / (n - len(chosen))) if target > base else 1.2

    nearest = {}
    for i in rest:
        ms = [m for m in preds[i]["markets"] if m["prob"] >= min_prob]
        if ms:
            nearest[i] = min(ms, key=lambda m: abs(math.log(odds(m)) - math.log(per_leg)))
    for i in sorted(nearest, key=lambda i: abs(math.log(odds(nearest[i])) - math.log(per_leg)))[: n - len(chosen)]:
        chosen[i] = nearest[i]
    if len(chosen) < n:
        return None

    def gap(ch):
        return abs(math.log(float(np.prod([odds(m) for m in ch.values()])) / target))

    for _ in range(40):                                       # fine-tune the total towards the target
        best, best_gap = None, gap(chosen)
        for i in [k for k in chosen if k not in banker_idx]:
            for m in preds[i]["markets"]:                     # change the market for the same game
                if m["prob"] >= min_prob and m is not chosen[i]:
                    trial = {**chosen, i: m}
                    if gap(trial) < best_gap - 1e-9:
                        best, best_gap = trial, gap(trial)
            for j in rest:                                    # or swap in a game that is not used yet
                if j in chosen:
                    continue
                for m in preds[j]["markets"]:
                    if m["prob"] >= min_prob:
                        trial = {k: v for k, v in chosen.items() if k != i}
                        trial[j] = m
                        if gap(trial) < best_gap - 1e-9:
                            best, best_gap = trial, gap(trial)
        if best is None:
            break
        chosen = best

    slip = make_slip(f"Best slip: {n} games, about {target:g} odds",
                     "The 2 bankers plus the legs that bring the model's total odds closest to your target.",
                     preds, list(chosen.items()))
    slip["target_odds"] = target
    return slip


def build_slips(preds: list, target: float = 80.0, mega_games: int = 8):
    """Every slip has 3+ legs and always contains the day's two highest-probability picks (the 'bankers')."""
    if len(preds) < 5:
        return [], "Select at least 5 fixtures (10 teams) to build slips."
    overall = best_per_fixture(preds)
    bankers = overall[:2]
    used = {i for i, _ in bankers}

    def more(pool, n):
        return [t for t in pool if t[0] not in used][:n]

    wins = best_per_fixture(preds, lambda m: m["code"] in ("H", "A"))
    goals = best_per_fixture(preds, lambda m: m["market"] in ("Goals", "Corners"))
    slips = [
        make_slip("Slip A: Safest", "The 3 highest-probability picks of the day, any market.",
                  preds, bankers + more(overall, 1)),
        make_slip("Slip B: Win picks", "The 2 bankers plus the 2 most likely outright wins.",
                  preds, bankers + more(wins, 2)),
        make_slip("Slip C: Goals and corners", "The 2 bankers plus the 3 best goals or corners picks.",
                  preds, bankers + more(goals, 3)),
    ]
    note = None
    mega = build_mega(preds, bankers, target, mega_games)
    if mega:
        slips.insert(0, mega)
    else:
        note = f"Select at least {mega_games} fixtures to get the {mega_games}-game best slip."
    return [s for s in slips if len(s["legs"]) >= 3], note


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
    seen, preds = set(), []
    for f in req.fixtures:
        if (f.home, f.away) not in seen:
            seen.add((f.home, f.away))
            preds.append(predict_one(f.home, f.away))
    slips, note = build_slips(preds, req.target_odds, req.mega_games)
    return {"fixtures": preds, "slips": slips, "slips_note": note}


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