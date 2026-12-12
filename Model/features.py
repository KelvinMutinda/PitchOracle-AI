"""Shared feature engineering for PitchOracle AI (used by train.py and api.py)."""
import math

import numpy as np

LABELS = ["H", "D", "A"]  # home win, draw, away win
SHORT_N, LONG_N, H2H_N = 5, 10, 5
K, HOME_ADV = 20, 60
# Neutral values used when a team has no history yet
DEFAULT = {"pts": 1.3, "gf": 1.3, "ga": 1.3, "sot": 4.0, "sota": 4.0,
           "sh": 12.0, "sha": 12.0, "cor": 5.0, "cora": 5.0}
KEYS = tuple(DEFAULT)


def _num(x, default):
    try:
        x = float(x)
        return default if math.isnan(x) else x
    except (TypeError, ValueError):
        return default


class TeamState:
    """Rolling Elo, form, play style (shots/corners) and head-to-head.
    Only ever sees matches played BEFORE the one being predicted."""

    def __init__(self):
        self.elo = {}
        self.recent = {}      # team -> list of dicts (most recent last)
        self.h2h = {}         # (teamA, teamB) sorted -> list of meetings
        self.league = {}
        self.last_date = {}

    def get_elo(self, team):
        return self.elo.get(team, 1500.0)

    def _avg(self, team, n, venue=None):
        games = self.recent.get(team, [])
        if venue:
            games = [g for g in games if g["venue"] == venue]
        games = games[-n:]
        if not games:
            return dict(DEFAULT)
        return {k: float(np.mean([g[k] for g in games])) for k in KEYS}

    def expected_goals(self, home, away):
        h = self._avg(home, SHORT_N, "H")   # home side's home form
        a = self._avg(away, SHORT_N, "A")   # away side's away form
        return (h["gf"] + a["ga"]) / 2, (a["gf"] + h["ga"]) / 2

    def expected_corners(self, home, away):
        h = self._avg(home, SHORT_N, "H")
        a = self._avg(away, SHORT_N, "A")
        return (h["cor"] + a["cora"]) / 2, (a["cor"] + h["cora"]) / 2

    def h2h_stats(self, home, away):
        """Last meetings between the two teams, seen from `home`'s side."""
        meetings = self.h2h.get(tuple(sorted((home, away))), [])
        if not meetings:
            return {"n": 0, "pts": 1.3, "goals": 2.6, "gd": 0.0}
        pts, goals, gd = [], [], []
        for m in meetings:
            gf, ga = (m["hg"], m["ag"]) if m["home"] == home else (m["ag"], m["hg"])
            pts.append(3 if gf > ga else 1 if gf == ga else 0)
            goals.append(gf + ga)
            gd.append(gf - ga)
        return {"n": len(meetings), "pts": float(np.mean(pts)),
                "goals": float(np.mean(goals)), "gd": float(np.mean(gd))}

    def summary(self, team, n=SHORT_N):
        a = self._avg(team, n)
        return {k: round(a[k], 2) for k in ("pts", "gf", "ga", "sh", "cor", "cora")}

    def features(self, home, away):
        eh, ea = self.get_elo(home), self.get_elo(away)
        h5, a5 = self._avg(home, SHORT_N), self._avg(away, SHORT_N)
        h10, a10 = self._avg(home, LONG_N), self._avg(away, LONG_N)
        xh, xa = self.expected_goals(home, away)
        xch, xca = self.expected_corners(home, away)
        h2h = self.h2h_stats(home, away)
        return (
            [eh, ea, eh - ea + HOME_ADV]
            + [h5[k] for k in KEYS] + [a5[k] for k in KEYS]
            + [h5["pts"] - a5["pts"]]
            + [h10[k] for k in ("pts", "gf", "ga")] + [a10[k] for k in ("pts", "gf", "ga")]
            + [xh, xa, xh - xa, xh + xa, xch, xca, xch + xca]
            + [h2h["n"], h2h["pts"], h2h["goals"], h2h["gd"]]
        )

    def update(self, home, away, hg, ag, date, league,
               hst=None, ast=None, hsh=None, ash=None, hc=None, ac=None):
        eh, ea = self.get_elo(home), self.get_elo(away)
        exp_h = 1 / (1 + 10 ** (-(eh + HOME_ADV - ea) / 400))
        score_h = 1.0 if hg > ag else 0.5 if hg == ag else 0.0
        self.elo[home] = eh + K * (score_h - exp_h)
        self.elo[away] = ea - K * (score_h - exp_h)

        hpts = 3 if hg > ag else 1 if hg == ag else 0
        apts = 3 if ag > hg else 1 if hg == ag else 0
        hst, ast = _num(hst, DEFAULT["sot"]), _num(ast, DEFAULT["sot"])
        hsh, ash = _num(hsh, DEFAULT["sh"]), _num(ash, DEFAULT["sh"])
        hc, ac = _num(hc, DEFAULT["cor"]), _num(ac, DEFAULT["cor"])
        self.recent.setdefault(home, []).append(
            {"venue": "H", "pts": hpts, "gf": hg, "ga": ag, "sot": hst, "sota": ast,
             "sh": hsh, "sha": ash, "cor": hc, "cora": ac})
        self.recent.setdefault(away, []).append(
            {"venue": "A", "pts": apts, "gf": ag, "ga": hg, "sot": ast, "sota": hst,
             "sh": ash, "sha": hsh, "cor": ac, "cora": hc})
        meetings = self.h2h.setdefault(tuple(sorted((home, away))), [])
        meetings.append({"home": home, "hg": hg, "ag": ag})
        del meetings[:-H2H_N]
        for t in (home, away):
            self.recent[t] = self.recent[t][-LONG_N * 2:]
            self.league[t] = league
            self.last_date[t] = date