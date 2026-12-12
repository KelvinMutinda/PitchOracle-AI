"""Train PitchOracle AI.

  python train.py             download missing CSVs into data/, then train
  python train.py --refresh   re-download every CSV, then train
  python train.py --offline   no downloads, train on the CSVs already in data/
"""
import argparse
import json
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
import requests
from sklearn.calibration import CalibratedClassifierCV
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import accuracy_score, log_loss

from features import LABELS, TeamState

HERE = Path(__file__).parent
DATA_DIR = HERE / "data"
LEAGUES = {"E0": "Premier League", "E1": "Championship", "SP1": "La Liga", "D1": "Bundesliga",
           "I1": "Serie A", "F1": "Ligue 1", "N1": "Eredivisie", "P1": "Primeira Liga"}
LEAGUE_NAMES = {**LEAGUES, "F2": "Ligue 2"}          # names for any extra CSV dropped into data/
SEASONS = ["1920", "2021", "2122", "2223", "2324", "2425", "2526", "2627"]
CORE = ["Date", "HomeTeam", "AwayTeam", "FTHG", "FTAG", "FTR"]
OPTIONAL = ["HST", "AST", "HS", "AS", "HC", "AC"]
CORNER_LINES = (8.5, 9.5, 10.5)

MARKET_LABELS = {
    "result": "Match result (1X2)",
    "over15": "Over 1.5 goals",
    "over25": "Over 2.5 goals",
    "btts": "Both teams to score",
    **{f"corners_o{l}": f"Over {l} corners" for l in CORNER_LINES},
}


def download(refresh: bool):
    DATA_DIR.mkdir(exist_ok=True)
    for s in SEASONS:
        for code in LEAGUES:
            path = DATA_DIR / f"{code}_{s}.csv"
            if path.exists() and not refresh and s != SEASONS[-1]:
                continue                                   # keep saved copy (current season always refreshes)
            url = f"https://www.football-data.co.uk/mmz4281/{s}/{code}.csv"
            try:
                r = requests.get(url, timeout=30)
                r.raise_for_status()
                path.write_bytes(r.content)
                print(f"saved {path.name}")
            except Exception as e:
                print(f"skip  {path.name}: {e}" + ("  (using saved copy)" if path.exists() else ""))


def load_data() -> pd.DataFrame:
    frames = []
    for p in sorted(DATA_DIR.glob("*.csv")):
        if p.name.startswith("_"):                         # _combined_matches.csv is our own output
            continue
        try:
            df = pd.read_csv(p, encoding="latin-1", on_bad_lines="skip")
            df = df.reindex(columns=CORE + OPTIONAL + ["Div"]).dropna(subset=CORE)
            div = df["Div"].dropna().iloc[0] if df["Div"].notna().any() else p.stem.split("_")[0]
            df["League"] = LEAGUE_NAMES.get(div, div)
            frames.append(df.drop(columns=["Div"]))
        except Exception as e:
            print(f"skip  {p.name}: {e}")
    if not frames:
        raise SystemExit("No data found. Check your internet or put CSVs in Model/data/")

    data = pd.concat(frames, ignore_index=True)
    data["Date"] = pd.to_datetime(data["Date"], dayfirst=True, format="mixed", errors="coerce")
    for c in ["FTHG", "FTAG"] + OPTIONAL:
        data[c] = pd.to_numeric(data[c], errors="coerce")
    data = data[data["FTR"].isin(LABELS)].dropna(subset=["Date", "FTHG", "FTAG"])
    data = data.drop_duplicates(subset=["Date", "HomeTeam", "AwayTeam"])
    data = data.sort_values("Date", kind="stable").reset_index(drop=True)
    data.to_csv(DATA_DIR / "_combined_matches.csv", index=False, date_format="%Y-%m-%d")
    return data


def build(data: pd.DataFrame):
    state = TeamState()
    X, y, dates = [], [], []
    for r in data.itertuples(index=False):
        X.append(state.features(r.HomeTeam, r.AwayTeam))            # features BEFORE the match
        y.append(LABELS.index(r.FTR))
        dates.append(r.Date)
        state.update(r.HomeTeam, r.AwayTeam, int(r.FTHG), int(r.FTAG), r.Date, r.League,
                     hst=r.HST, ast=r.AST, hsh=r.HS, ash=r.AS, hc=r.HC, ac=r.AC)
    return np.array(X), np.array(y), np.array(dates, dtype="datetime64[ns]"), state


def make_targets(data: pd.DataFrame) -> dict:
    goals = data["FTHG"] + data["FTAG"]
    corners = data["HC"] + data["AC"]
    all_ok = np.ones(len(data), dtype=bool)
    corners_ok = corners.notna().to_numpy()
    targets = {
        "over15": ((goals > 1.5).to_numpy().astype(int), all_ok),
        "over25": ((goals > 2.5).to_numpy().astype(int), all_ok),
        "btts": (((data["FTHG"] > 0) & (data["FTAG"] > 0)).to_numpy().astype(int), all_ok),
    }
    for line in CORNER_LINES:
        targets[f"corners_o{line}"] = ((corners > line).to_numpy().astype(int), corners_ok)
    return targets


def make_model():
    base = HistGradientBoostingClassifier(max_depth=3, learning_rate=0.05, max_iter=150, l2_regularization=1.0)
    return CalibratedClassifierCV(base, method="sigmoid", cv=3)


def evaluate(model, X_te, y_te, y_tr) -> dict:
    proba = model.predict_proba(X_te)
    n_classes = proba.shape[1]
    pred = proba.argmax(axis=1)
    priors = np.bincount(y_tr, minlength=n_classes) / len(y_tr)
    out = {
        "n_test": int(len(y_te)),
        "accuracy": float(accuracy_score(y_te, pred)),
        "baseline_accuracy": float((y_te == priors.argmax()).mean()),
        "log_loss": float(log_loss(y_te, proba, labels=list(range(n_classes)))),
        "baseline_log_loss": float(log_loss(y_te, np.tile(priors, (len(y_te), 1)), labels=list(range(n_classes)))),
        "confidence": [],
    }
    conf = proba.max(axis=1)
    for t in ((0.40, 0.50, 0.60, 0.70) if n_classes == 3 else (0.60, 0.70, 0.80)):
        m = conf >= t
        if m.sum() >= 20:
            out["confidence"].append({"threshold": t, "matches": int(m.sum()),
                                      "hit_rate": float(accuracy_score(y_te[m], pred[m]))})
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--refresh", action="store_true")
    ap.add_argument("--offline", action="store_true")
    args = ap.parse_args()

    if not args.offline:
        download(args.refresh)
    data = load_data()
    print(f"\n{len(data)} matches, {data['Date'].min().date()} -> {data['Date'].max().date()}")
    print(f"Combined dataset saved to {DATA_DIR / '_combined_matches.csv'}")
    X, y, dates, state = build(data)

    warmup = min(300, len(y) // 5)                      # skip cold-start rows (Elo/form not warmed up yet)
    span = data["Date"].max() - data["Date"].min()
    cutoff = (data["Date"].max() - min(pd.Timedelta(days=365), span * 0.25)).to_datetime64()  # test = latest season
    idx = np.arange(len(y))
    train = (dates < cutoff) & (idx >= warmup)
    test = dates >= cutoff

    jobs = {"result": (y, np.ones(len(y), dtype=bool)), **make_targets(data)}
    models, metrics = {}, {}
    for name, (target, valid) in jobs.items():
        tr, te = train & valid, test & valid
        if tr.sum() < 200 or te.sum() < 50 or len(np.unique(target[tr])) < 2:
            print(f"skip market {name}: not enough data")
            continue
        m = make_model().fit(X[tr], target[tr])
        metrics[name] = {"label": MARKET_LABELS[name], **evaluate(m, X[te], target[te], target[tr])}
        models[name] = make_model().fit(X[(idx >= warmup) & valid], target[(idx >= warmup) & valid])  # refit on everything
        r = metrics[name]
        print(f"{MARKET_LABELS[name]:<24} acc {r['accuracy']:.3f} (baseline {r['baseline_accuracy']:.3f})  "
              f"log loss {r['log_loss']:.3f} (baseline {r['baseline_log_loss']:.3f})  n={r['n_test']}")

    latest = data["Date"].max()
    active = [{"name": t, "league": state.league[t]} for t, d in state.last_date.items()
              if (latest - d).days <= 365]
    active.sort(key=lambda t: (t["league"], t["name"]))

    report = {"trained_on": int(train.sum()), "test_from": str(pd.Timestamp(cutoff).date()),
              "matches": int(len(data)), "markets": metrics}
    joblib.dump({"models": models, "state": state, "metrics": report, "active": active}, HERE / "pitchoracle.joblib")
    print(json.dumps(metrics.get("result", {}), indent=2))
    print(f"\nSaved pitchoracle.joblib  ({len(models)} models, {len(active)} active teams)")


if __name__ == "__main__":
    main()