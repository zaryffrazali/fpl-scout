import { useState, useMemo, useEffect, useRef } from "react";
import { extractWords, findAnchors, buildCards, matchSquad } from "./ocrSquad.js";

// ─── PALETTE (module scope so all tab components share it) ─────────────────────
const BG = "#060d1a", CARD = "#0d1829", BORDER = "#1e2d42", TEXT = "#e2e8f0", DIM = "#64748b";
const SANS = "'Inter','DM Sans',system-ui,sans-serif";
const MONO = "'DM Mono','Fira Code','Courier New',monospace";  // badges / tier codes / pos tags only
const POS_COLOR = { FWD:"#f97316", MID:"#22c55e", DEF:"#3b82f6", GK:"#a855f7" };
// team → flag (players.json only carries `nat` for the 56 seed players, so derive from team)
const TEAM_FLAG = {
  "Algeria":"🇩🇿","Argentina":"🇦🇷","Australia":"🇦🇺","Austria":"🇦🇹","Belgium":"🇧🇪","Bosnia and Herzegovina":"🇧🇦",
  "Brazil":"🇧🇷","Canada":"🇨🇦","Cape Verde":"🇨🇻","Colombia":"🇨🇴","Croatia":"🇭🇷","Curacao":"🇨🇼","Czech Republic":"🇨🇿",
  "DR Congo":"🇨🇩","Ecuador":"🇪🇨","Egypt":"🇪🇬","England":"🏴󠁧󠁢󠁥󠁮󠁧󠁿","France":"🇫🇷","Germany":"🇩🇪","Ghana":"🇬🇭","Haiti":"🇭🇹",
  "Iran":"🇮🇷","Iraq":"🇮🇶","Ivory Coast":"🇨🇮","Japan":"🇯🇵","Jordan":"🇯🇴","Mexico":"🇲🇽","Morocco":"🇲🇦","Netherlands":"🇳🇱",
  "New Zealand":"🇳🇿","Norway":"🇳🇴","Panama":"🇵🇦","Paraguay":"🇵🇾","Portugal":"🇵🇹","Qatar":"🇶🇦","Saudi Arabia":"🇸🇦",
  "Scotland":"🏴󠁧󠁢󠁳󠁣󠁴󠁿","Senegal":"🇸🇳","South Africa":"🇿🇦","South Korea":"🇰🇷","Spain":"🇪🇸","Sweden":"🇸🇪","Switzerland":"🇨🇭",
  "Tunisia":"🇹🇳","Turkey":"🇹🇷","United States":"🇺🇸","Uruguay":"🇺🇾","Uzbekistan":"🇺🇿" };
const flagOf = (p) => p.team_code
  ? <img src={`https://resources.premierleague.com/premierleague/badges/t${p.team_code}.png`}
         alt={p.nat || ""} title={p.team || ""} loading="lazy"
         style={{ height:16, width:16, verticalAlign:"-3px", objectFit:"contain" }} />
  : (p.nat || "");
// FPL Fran's S-tier / best-by-position picks — paste his selections here (full names, any case/accents).
// Players matched here get a 👍 badge in the table. (Empty until the picks are provided.)
const FRAN_PICKS = [
  // e.g. "Kylian Mbappé", "Bukayo Saka", ...
];
const _franNorm = s => (s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z ]/g, " ").trim();
const _FRAN_SET = new Set(FRAN_PICKS.map(_franNorm));
const isFranPick = (p) => _FRAN_SET.has(_franNorm(p.name));
const ROLE_MULT = {
  SAME:[1,1], DEF_to_ATT:[1.40,1.60], ATT_to_DEF:[0.60,0.70],
  MID_to_ATT:[1.25,1.20], MID_to_DEF:[0.75,0.80], WING_to_STRIKER:[1.30,0.80],
};
const cleanCluster = (c) => (c || "").replace(/_\d+$/, "").replace(/_/g, " ");

// ─── HORIZON ───────────────────────────────────────────────────────────────────
// How many gameweeks the model projects is a property of the DATA FILE, not of this
// app. It used to be hardcoded as 3 in about twenty places — every [0,1,2] loop, the
// "xPTS·3GW" labels, both gameweek pickers, buildXI and the squad optimiser — so
// emitting a five-gameweek file would have rendered three of the five and silently
// mislabelled every total. Set once on load from players.json; everything reads it.
let HORIZON = 3, GW_FROM = 1;
const setHorizon = (n, from) => { HORIZON = Math.max(1, Math.min(12, n | 0)); GW_FROM = from || 1; };
const GW_IDX = () => Array.from({ length: HORIZON }, (_, i) => i);
const gwLabel = (i) => `GW${GW_FROM + i}`;
const spanLabel = () => `${gwLabel(0)}–${gwLabel(HORIZON - 1)}`;
const xptsLabel = () => `xPTS·${HORIZON}GW`;
// One definition for the desktop table's columns, used by the header row and every player
// row. It has to be one definition: they are separate grids, and if their track lists ever
// drift the headers stop sitting over their own numbers.
//
// The name column is minmax, not 1fr, because 1fr has no floor. Emitting a five-gameweek
// file added two 32px gameweek columns and a HAUL column to a row whose fixed tracks already
// filled the card, so the only flexible track absorbed the whole overflow and collapsed to
// its ellipsis - the table rendered every player as a badge and three dots. The floor keeps
// the name readable and lets the row overflow into a horizontal scroll instead. 200px fits the longest name in the
// game next to the star and the club badge.
const NAME_COL_MIN = 200;
const ROW_COLS = () =>
  `24px minmax(${NAME_COL_MIN}px,1fr) 46px 40px 52px 48px 46px `
  + GW_IDX().map(() => "32px").join(" ")
  + ` 44px 50px 88px 28px 40px`;

// ─── PREDICTION ENGINE (uses upgraded schema: minutes, per-MD odds, role, etc.) ─
function computePrediction(p, riskMode) {
  const fx = p.fixtures || [];
  const rm = ROLE_MULT[p.roleShift] || [1, 1];
  const fm = p.form_mult || 1;                  // international form (10_form_tracker)
  let xG = (p.xGp90 || 0) * rm[0] * fm;
  let xA = (p.xAp90 || 0) * rm[1] * fm;
  if (typeof p.intl_premium_xG === "number") xG *= 1 + p.intl_premium_xG * 0.3; // model adj

  // per-gameweek fixture difficulty (GW1/GW2/GW3 weighted equally)
  // f.csP is P(0 conceded) read off the Dixon–Coles score grid. The old linear proxy
  // (oddsWin·0.72 + oddsDraw·0.28) over-stated it by up to +0.17 for leaky sides, which
  // flattered cheap keepers at bad defences. Use the model number when it is present.
  let csP = 0, goalP = 0;
  fx.forEach((f) => {
    csP += typeof f.csP === "number" ? f.csP : f.oddsWin * 0.72 + f.oddsDraw * 0.28;
    goalP += (typeof f.lamFor === "number" ? f.lamFor : 1.4) / 1.4;   // team goals vs league average
  });
  csP = fx.length ? csP / fx.length : (p.csP || 0.3);
  goalP = fx.length ? goalP / fx.length : 1.0;

  const sp = p.startProb ?? 0.85;
  const E_mins = sp * (p.minsIfStarted ?? 90);

  // SINGLE ENGINE: 3-gameweek base = sum of the three per-gameweek projections (mdScore).
  // This guarantees xPTS·3GW === GW1 + GW2 + GW3 — no hidden adjustments baked into the headline.
  let base = 0;
  for (let mi = 0; mi < HORIZON; mi++) base += mdScore(p, mi).pts;

  // surfaced SEPARATELY (flag/badge), not silently added to the displayed total
  const scoutBonusEV = p.own < 5 ? 1.8 : 0;
  const causalAdj = 0.5 * (p.causal_pts_adjustment || 0);

  // floor/ceiling from player PROFILE, not a flat ×0.88/×1.28 (forwards boom-or-bust; keepers steady)
  const posVar = p.pos === "FWD" ? 0.42 : p.pos === "MID" ? 0.34 : p.pos === "DEF" ? 0.26 : 0.22;
  const spLift = (p.penTaker ? 0.05 : 0) + (p.fkTaker ? 0.02 : 0);          // set-piece duty lifts the floor
  const floorF = Math.max(0.55, 1 - posVar + spLift), ceilF = 1 + posVar;

  const pts_mean = +base.toFixed(2);
  // Floor and ceiling are the 15th and 85th percentiles of the CONVOLVED horizon
  // distribution when the data file carries them (emitted by dist.py), and fall back to
  // the old positional-constant approximation when it does not. The old version was
  // `mean × floorF` with floorF fixed per position, so within a position it could not
  // reorder anything — which is why the squad optimiser below returns identical squads
  // for Safe and Balanced. These are real quantiles and they are not a rescaled mean.
  const hasDist = typeof p.pts_safe === "number" && typeof p.pts_diff === "number"
                  && p.pts_diff > p.pts_safe;
  const pts_median = hasDist ? p.pts_safe : +(base * floorF).toFixed(2);
  const pts_p90 = hasDist ? p.pts_diff : +(base * ceilF).toFixed(2);
  const capMult = p.captainSlot === 3 ? 1.15 : p.captainSlot === 2 ? 1.08 : 1.0;
  const captainValue = pts_p90 * capMult;

  const displayPts = riskMode === "safe" ? pts_median : riskMode === "diff" ? pts_p90 : pts_mean;
  // value per million, and value per million net of appearance points. A starter banks
  // 2 pts/GW just for playing, so ~6 of any 3-gameweek total is bought at any price —
  // dividing the raw total by price therefore ranks £4.0m keepers above £15.5m strikers
  // by construction. VAPM removes that constant before dividing.
  const APPEARANCE_BASE = 2 * HORIZON;
  return { pts_median, pts_mean, pts_p90, displayPts, value: displayPts / p.price,
           vapm: (displayPts - APPEARANCE_BASE) / p.price,
           scoutBonusEV, causalAdj, captainValue, E_MATCHES: HORIZON, E_mins, csP, goalP, xGadj: xG, xAadj: xA };
}

// ─── PER-MATCHDAY xPts (shared by Fantasy XI, Players tab next-MD col, and Planner) ─
function mdScore(p, mi) {
  const f = (p.fixtures || [])[mi]; if (!f) return { pts: 0, opp: null, win: 0 };
  // xpGW[] is the model's OWN per-gameweek projection, emitted by the Python
  // pipeline (Dixon-Coles lambda -> 2026/27 scoring, component by component)
  // and guaranteed to sum to model_xpts. Read it; do not re-derive it here --
  // a second formula in the client is a second model, and it will drift.
  const mp = (p.xpGW || [])[mi];
  if (typeof mp === "number") return { pts: mp, opp: f.opponent, win: f.oddsWin };
  return { pts: mdScoreFallback(p, f), opp: f.opponent, win: f.oddsWin };
}
// Only reached when the data file predates xpGW. FPL 2026/27 rules only:
// goal GK 10 / DEF 6 / MID 5 / FWD 4, assist 3, CS GK 4 / DEF 4 / MID 1,
// saves 1 per 3, -1 per 2 conceded (GK/DEF). There is no shots-on-target or
// chances-created scoring in FPL; anything of that shape belonged to the
// World Cup ruleset and has been removed.
function mdScoreFallback(p, f) {
  const mf = (p.startProb ?? 0.85) * (p.minsIfStarted ?? 90) / 90;
  const csP = typeof f.csP === "number" ? f.csP : f.oddsWin * 0.72 + f.oddsDraw * 0.28;
  const att = (typeof f.lamFor === "number" ? f.lamFor : 1.4) / 1.4;
  const conc = typeof f.lamAg === "number" ? -0.5 * f.lamAg : -0.7;
  const xG = (p.xGp90 || 0) * att * mf, xA = (p.xAp90 || 0) * att * mf;
  const GOAL = { GK: 10, DEF: 6, MID: 5, FWD: 4 }, CS = { GK: 4, DEF: 4, MID: 1, FWD: 0 };
  let r = (p.startProb ?? 0.85) * 2 + xG * GOAL[p.pos] + xA * 3 + CS[p.pos] * csP * (p.startProb ?? 0.85);
  if (p.pos === "GK") r += ((p.savesP90 || 2.8) * mf) / 3 + conc * mf;
  if (p.pos === "DEF") r += conc * mf;
  r -= (p.cardRisk === "high" ? 0.12 : p.cardRisk === "medium" ? 0.06 : 0.02) * mf;
  return r;
}
// model-implied anytime-scorer / anytime-assister probabilities for a player in gameweek mi.
// Poisson: P(≥1) = 1 − e^(−λ), where λ is the player's expected goals (μ for assists) THIS match —
// xG/90 (role-, form-, premium-adjusted) × minutes share × the fixture's goal-context multiplier.
function mdScorerProb(p, mi) {
  const f = (p.fixtures || [])[mi]; if (!f) return { pGoal: 0, pAssist: 0, opp: null };
  const rm = ROLE_MULT[p.roleShift] || [1, 1], fm = p.form_mult || 1;
  let xG = (p.xGp90 || 0) * rm[0] * fm, xA = (p.xAp90 || 0) * rm[1] * fm;
  if (typeof p.intl_premium_xG === "number") xG *= 1 + p.intl_premium_xG * 0.3;
  const goalMult = (f.oddsWin * 1.6 + f.oddsDraw * 0.5) / 1.1;     // team scores more when favoured
  const mins = (p.startProb ?? 0.85) * (p.minsIfStarted ?? 90) / 90;
  let lam = xG * goalMult * mins, mu = xA * goalMult * mins;
  if (p.penTaker) lam += 0.06 * mins;                              // small penalty bump
  return { pGoal: 1 - Math.exp(-lam), pAssist: 1 - Math.exp(-mu), opp: f.opponent };
}
// clean-sheet probability for a team given one of its fixtures (win/draw weighted, model-consistent)
const csFromFixture = f => (f ? f.oddsWin * 0.72 + f.oddsDraw * 0.28 : 0);
// "Next gameweek" index from today's date. Walks the real 2026/27 deadline list rather
// than hardcoding two cut points, so it stays correct for any horizon.
const GW_DEADLINES = [
  "2026-08-21T17:30:00Z", "2026-08-28T17:30:00Z", "2026-09-04T17:30:00Z",
  "2026-09-12T12:30:00Z", "2026-09-18T17:30:00Z", "2026-10-10T10:00:00Z",
  "2026-10-17T10:00:00Z", "2026-10-23T17:30:00Z", "2026-10-31T11:30:00Z",
  "2026-11-07T14:00:00Z", "2026-11-21T14:00:00Z", "2026-11-28T14:00:00Z",
].map(x => new Date(x).getTime());
function currentNextMd() {
  const t = Date.now();
  const i = GW_DEADLINES.findIndex(d => t < d);          // first deadline still ahead of us
  if (i < 0) return HORIZON - 1;
  return Math.min(Math.max(i - (GW_FROM - 1), 0), HORIZON - 1);
}
const NEXT_MD = currentNextMd();
// Date range for horizon slot i, derived from the real deadline list rather than a
// hardcoded array. There used to be three separate copies of ["Aug 21-24", ...] and
// they all still said GW1-3 after the projection had moved to GW4.
const _MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const gwDateLabel = (i) => {
  const d = GW_DEADLINES[GW_FROM - 1 + i];
  if (!d) return "";
  const s = new Date(d), e = new Date(d + 2 * 86400000);
  return s.getUTCMonth() === e.getUTCMonth()
    ? `${_MONTHS[s.getUTCMonth()]} ${s.getUTCDate()}-${e.getUTCDate()}`
    : `${_MONTHS[s.getUTCMonth()]} ${s.getUTCDate()} – ${_MONTHS[e.getUTCMonth()]} ${e.getUTCDate()}`;
};
// Scout-bonus eligibility: +2 pts when a player is owned by <5% and returns >4 pts.
const scoutEligible = (p) => (p.own ?? 100) < 5;

// ─── SMALL UI BITS ─────────────────────────────────────────────────────────────
function OwnBar({ pct }) {
  const color = pct > 30 ? "#f97316" : pct > 10 ? "#eab308" : "#22c55e";
  const tip = `Owned by ${pct}% of managers. ` + (pct>30 ? "Template pick — high ownership limits mini-league upside." : pct>=10 ? "Moderate ownership — balanced template/differential." : "Low ownership — scouting-bonus eligible, differential value.");
  return (
    <div title={tip} style={{ display:"flex", alignItems:"center", gap:6, cursor:"help" }}>
      <div style={{ width:32, height:6, background:"#1e293b", borderRadius:3, overflow:"hidden", flex:"0 0 auto" }}>
        <div style={{ width:`${Math.min(pct,100)}%`, height:"100%", background:color }} />
      </div>
      <span style={{ fontSize:11, color }}>{pct}%</span>
    </div>
  );
}
const Badge = ({ children, bg, fg, bd, title }) => (
  <span title={title} style={{ background:bg, border:`1px solid ${bd}`, color:fg, fontSize:9, padding:"1px 5px",
    borderRadius:4, fontWeight:700, letterSpacing:0.5, whiteSpace:"nowrap", fontFamily:MONO, cursor: title?"help":"default" }}>{children}</span>
);
// FPL 2026/27 scoring
const POS_TIP = {
  FWD:"Forward — 4pts per goal, 3pts assist, 2pts for 12+ defensive contributions",
  MID:"Midfielder — 5pts per goal, 3pts assist, 1pt clean sheet, 2pts for 12+ defensive contributions",
  DEF:"Defender — 6pts per goal, 3pts assist, 4pts clean sheet, −1 per 2 conceded, 2pts for 10+ CBIT",
  GK:"Goalkeeper — 10pts per goal, 4pts clean sheet, 1pt per 3 saves, −1 per 2 conceded" };
const CLUSTER_TIP = {
  HIGH_PRESS_POSSESSION:"High press, possession-based — high-quality chances; attackers & creative mids thrive",
  COUNTER_DEFENSIVE:"Counter-attacking, defensive-first — defenders valuable for clean sheets; attackers boom-or-bust",
  DIRECT_PHYSICAL:"Direct, physical — target men & wide players benefit; set-piece threat",
  TECHNICAL_LOWBLOCK:"Low block, technical — fewer goals, high clean-sheet prob; GKs & CBs valuable",
  BALANCED_TRANSITIONAL:"Balanced, transitions both ways — creative mids & mobile forwards most valuable" };
const TIER_TIP = { S:"S-Tier — top 8% by gambling score. Build-around pick.", A:"A-Tier — top 25%. Strong core piece.", B:"B-Tier — top 50%. Solid contributor.", C:"C-Tier — situational/fixture-dependent.", D:"D-Tier — avoid / bench fodder." };

// ── filter predicates (Change A) ───────────────────────────────────────────────
// Thresholds were hand-calibrated on the FPL 3-gameweek scale (top total ~20 pts, best
// team clean-sheet probability ~0.44). A longer horizon inflates every points total, so
// the point thresholds are scaled by the horizon and the probability ones are not.
const P3 = (x) => x * HORIZON / 3;
const ROLE_PREDS = {
  pen:p=>p.penTaker, fk:p=>p.fkTaker, corner:p=>p.cornerTaker,
  setCombo:p=>[p.penTaker,p.fkTaker,p.cornerTaker].filter(Boolean).length>=2,
  csFort:p=>(p.csP||0)>0.40, scout:p=>p.own<5,
  budgetEnabler:p=>p.price<=5.0 && p.pts_balanced>P3(9),
  multiThreat:p=>((p.xGp90||0)+(p.xAp90||0))>0.45,
  captainViable:p=>p.captainSlot===3 && p.startProb>0.90,
  cardSafe:p=>p.cardRisk==="low",
};
const ROLE_DEFS = [["pen","🎯 PEN"],["fk","🦶 FK"],["corner","📐 CORNER"],
  ["setCombo","🔫 SET-PIECE COMBO"],["csFort","🧤 CS FORT"],["scout","👁 SCOUT"],["budgetEnabler","📊 BUDGET ENABLER"],
  ["multiThreat","💥 MULTI THREAT"],["captainViable","⚡ CAPTAIN VIABLE"],["cardSafe","🃏 CARD SAFE"]];
const SMART_PREDS = {
  // attacking starters who contribute a lot; the auto-set MD + "easy fixture" filter adds the
  // high-win-probability-vs-weak-opponent half (switch MD via the Gameweek dropdown).
  captainPicks:p=>p.startProb>=0.85 && (p.pts_balanced||0)>P3(10) && (p.pos==="MID"||p.pos==="FWD"),
  scoutTargets:p=>p.own<5 && p.pts_balanced>P3(9) && p.startProb>0.75,
  budgetBuilders:p=>p.price<=5.5 && (p.pts_balanced||0)>P3(8) && (p.startProb||0)>0.70,
  // role/usage mispricing: attacking role-shift OR model-underrated, low-owned, and a plausible starter
  roleArb:p=>p.mispricing_flag==="UNDERRATED" && p.own<20 && (p.startProb||0)>=0.65 && (p.pts_balanced||0)>8,
  defHolds:p=>(p.pos==="DEF"||p.pos==="GK") && (p.csP||0)>0.33 && p.cardRisk!=="high" && (p.startProb||0)>=0.6,
  diffStack:p=>p.own<10 && (p.startProb||0)>=0.7 && (p.pts_diff||0)>P3(12),
};
const SMART_DEFS = [["captainPicks","🎯 Captain Picks (pick GW)"],["scoutTargets","🔍 Low-Owned Returns"],
  ["budgetBuilders","💰 Budget Builders"],["roleArb","⬆️ Price Arbitrage"],["defHolds","🏰 Defensive Holds"],["diffStack","📈 Differential Stack"]];
const CLUSTERS = ["HIGH_PRESS_POSSESSION","COUNTER_DEFENSIVE","DIRECT_PHYSICAL","TECHNICAL_LOWBLOCK","BALANCED_TRANSITIONAL"];
const FILTER_DEFAULT = { roles:{}, smart:null, md:null, fixStr:"all", teamPlay:"All", oppPlay:"All", xMins:60, advMin:0, ptsMin:0 };
function passesFilters(p, F, cl) {
  for (const k in F.roles) if (F.roles[k] && !ROLE_PREDS[k](p)) return false;
  if (F.smart && SMART_PREDS[F.smart] && !SMART_PREDS[F.smart](p)) return false;
  const fx = F.md!=null ? (p.fixtures||[])[F.md] : null;
  if (F.md!=null && F.fixStr!=="all") {
    const w = fx?.oddsWin ?? 0;
    if (F.fixStr==="easy" && !(w>0.65)) return false;
    if (F.fixStr==="medium" && !(w>=0.40 && w<=0.65)) return false;
    if (F.fixStr==="hard" && !(w<0.40)) return false;
  }
  if (F.teamPlay!=="All" && (p.team_cluster||"").replace(/_\d+$/,"")!==F.teamPlay) return false;
  if (F.md!=null && F.oppPlay!=="All" && (!fx || cl[fx.opponent]!==F.oppPlay)) return false;
  // when a smart filter is active, don't let the DEFAULT minutes/survival sliders silently empty the
  // cohort (that made the badge count and the table disagree) — only apply them if the user raised them
  const applyXMins = !F.smart || F.xMins !== 60;
  const applyAdv = !F.smart || F.advMin !== 0;
  if (applyXMins && (p.startProb||0)*(p.minsIfStarted||0) < F.xMins) return false;
  if (applyAdv && (p.advP||0) < F.advMin) return false;
  if ((p.pts_balanced||0) < P3(F.ptsMin)) return false;
  return true;
}
const activeFilterCount = F => Object.values(F.roles).filter(Boolean).length + (F.smart?1:0) + (F.md!=null?1:0)
  + (F.fixStr!=="all"?1:0) + (F.teamPlay!=="All"?1:0) + (F.oppPlay!=="All"?1:0)
  + (F.xMins!==60?1:0) + (F.advMin!==0?1:0) + (F.ptsMin!==0?1:0);
const ScoutBadge = () => <Badge bg="#16a34a22" bd="#22c55e88" fg="#4ade80" title="Scouting Bonus eligible — under 5% owned. +2 bonus pts when scoring >4 pts in a match. Mini-league swing pick.">🎯 SCOUT</Badge>;
const PenBadge   = () => <Badge bg="#7c3aed22" bd="#a855f788" fg="#c084fc" title="Confirmed penalty taker — adds +0.5 pts EV per game from penalties.">PEN</Badge>;
function RoleArrow({ shift, note }) {
  if (!shift || shift === "SAME") return <span style={{ color:DIM }} title="Same as club role">—</span>;
  const up = /ATT|STRIKER/.test(shift);
  return <span title={note || shift} style={{ color: up ? "#f97316" : "#3b82f6", fontWeight:700, cursor:"help" }}>{up ? "↑" : "↓"}</span>;
}
function MispriceTag({ flag, score }) {
  if (!flag || flag === "FAIR" || flag === "INSUFFICIENT_DATA")
    return <span style={{ fontSize:11, color:DIM }}>{score!=null ? `${score>0?"+":""}${score.toFixed(1)}σ` : "—"}</span>;
  const c = flag === "UNDERRATED" ? "#4ade80" : "#ff6b6b";
  return <span style={{ fontSize:11, color:c, fontWeight:600 }}>{score>0?"+":""}{score?.toFixed(1)}σ</span>;
}
function MDDots({ fixtures }) {
  return (
    <div style={{ display:"flex", gap:4, justifyContent:"flex-end" }}>
      {(fixtures||[]).map((f,i) => {
        const c = f.oddsWin > 0.65 ? "#22c55e" : f.oddsWin >= 0.40 ? "#eab308" : "#ef4444";
        return <div key={i} title={`MD${f.md} vs ${f.opponent} — ${Math.round(f.oddsWin*100)}% win`}
          style={{ width:9, height:9, borderRadius:"50%", background:c }} />;
      })}
    </div>
  );
}

function Sparkline({ matches, w=72, h=22 }) {
  if (!matches || !matches.length) return <span style={{ color:DIM, fontSize:10 }}>no intl data</span>;
  const vals = matches.map(m => m.gi);
  const max = Math.max(...vals, 0.5), min = Math.min(...vals, 0), span = (max-min)||1;
  const xy = i => [vals.length>1 ? (i/(vals.length-1))*w : w/2, h - ((vals[i]-min)/span)*h];
  const pts = vals.map((_,i)=>xy(i).map(n=>n.toFixed(1)).join(",")).join(" ");
  const last = vals[vals.length-1], col = last>0.6?"#4ade80":last>0.3?"#eab308":"#ef4444";
  return (
    <svg width={w} height={h} style={{ display:"block" }}>
      <polyline points={pts} fill="none" stroke={col} strokeWidth="1.5" />
      {vals.map((_,i)=>{ const [x,y]=xy(i); return <circle key={i} cx={x} cy={y} r="1.7" fill={col} />; })}
    </svg>
  );
}

// ─── FILTER PANEL (Change A) ────────────────────────────────────────────────────
function FilterPanel({ F, setF, show, setShow, pool }) {
  const n = activeFilterCount(F);
  const toggleRole = k => setF(s=>({...s, roles:{...s.roles, [k]:!s.roles[k]}}));
  const setSmart = k => setF(s=>({...s, smart:s.smart===k?null:k, md:k==="captainPicks"?0:s.md, fixStr:k==="captainPicks"?"easy":s.fixStr}));
  const set = (k,v) => setF(s=>({...s, [k]:v}));
  const pills = [];
  Object.keys(F.roles).forEach(k=>{ if(F.roles[k]) pills.push([(ROLE_DEFS.find(d=>d[0]===k)||[,k])[1], ()=>toggleRole(k)]); });
  if(F.smart) pills.push([(SMART_DEFS.find(d=>d[0]===F.smart)||[,F.smart])[1], ()=>set("smart",null)]);
  if(F.md!=null) pills.push([`MD${F.md+1}`, ()=>set("md",null)]);
  if(F.fixStr!=="all") pills.push([`Fix: ${F.fixStr}`, ()=>set("fixStr","all")]);
  if(F.teamPlay!=="All") pills.push([`Team: ${F.teamPlay.replace(/_/g," ")}`, ()=>set("teamPlay","All")]);
  if(F.oppPlay!=="All") pills.push([`Opp: ${F.oppPlay.replace(/_/g," ")}`, ()=>set("oppPlay","All")]);
  if(F.xMins!==60) pills.push([`xMins ≥ ${F.xMins}'`, ()=>set("xMins",60)]);
  if(F.advMin!==0) pills.push([`adv ≥ ${F.advMin}%`, ()=>set("advMin",0)]);
  if(F.ptsMin!==0) pills.push([`xPts ≥ ${F.ptsMin}`, ()=>set("ptsMin",0)]);
  const btn = (a,ex={}) => ({ padding:"5px 9px", borderRadius:6, fontFamily:"inherit", fontSize:11, cursor:"pointer",
    border:`1px solid ${a?"#f97316":BORDER}`, background:a?"#f9731618":"transparent", color:a?"#f97316":DIM, ...ex });
  const sel = { background:BG, border:`1px solid ${BORDER}`, borderRadius:6, padding:"5px 8px", color:TEXT, fontFamily:"inherit", fontSize:11 };
  return (
    <div style={{ marginBottom:12 }}>
      <div style={{ display:"flex", gap:8, alignItems:"center", flexWrap:"wrap" }}>
        <button onClick={()=>setShow(v=>!v)} style={btn(n>0,{fontSize:12,padding:"6px 12px"})}>⚙ FILTERS{n>0?` (${n} active)`:""}</button>
        {pills.map(([l,clr],i)=>(
          <span key={i} style={{ display:"inline-flex", alignItems:"center", gap:5, background:"#f9731614", border:"1px solid #f9731644", color:"#f97316", borderRadius:12, padding:"3px 8px", fontSize:11 }}>
            {l}<span onClick={clr} style={{ cursor:"pointer", fontWeight:700 }}>×</span></span>))}
        {n>0 && <button onClick={()=>setF(FILTER_DEFAULT)} style={btn(false,{marginLeft:"auto", color:"#ff6b6b", border:"1px solid #ff6b6b55"})}>CLEAR ALL</button>}
      </div>
      {show && (
        <div style={{ background:CARD, border:`1px solid ${BORDER}`, borderRadius:10, padding:"12px 14px", marginTop:8 }}>
          <div style={{ fontSize:9, letterSpacing:2, color:DIM, marginBottom:6 }}>SMART FILTERS</div>
          <div style={{ display:"flex", gap:6, flexWrap:"wrap", marginBottom:12 }}>
            {SMART_DEFS.map(([k,l])=>(<button key={k} className="smart-filter" onClick={()=>setSmart(k)} style={btn(F.smart===k)}>{l} ({pool.filter(SMART_PREDS[k]).length})</button>))}
          </div>
          <div style={{ fontSize:9, letterSpacing:2, color:DIM, marginBottom:6 }}>PLAYER ROLE</div>
          <div style={{ display:"flex", gap:6, flexWrap:"wrap", marginBottom:12 }}>
            {ROLE_DEFS.map(([k,l])=>(<button key={k} className="smart-filter" onClick={()=>toggleRole(k)} style={btn(!!F.roles[k])}>{l}</button>))}
          </div>
          <div style={{ fontSize:9, letterSpacing:2, color:DIM, marginBottom:6 }}>FIXTURES</div>
          <div style={{ display:"flex", gap:12, flexWrap:"wrap", marginBottom:12, alignItems:"center" }}>
            <label style={{fontSize:11,color:DIM}}>Gameweek <select value={F.md==null?"":F.md} onChange={e=>set("md",e.target.value===""?null:+e.target.value)} style={sel}><option value="">—</option>{GW_IDX().map(i=><option key={i} value={i}>{gwLabel(i)}</option>)}</select></label>
            {F.md!=null && <label style={{fontSize:11,color:DIM}}>Strength <select value={F.fixStr} onChange={e=>set("fixStr",e.target.value)} style={sel}><option value="all">All</option><option value="easy">Easy &gt;65%</option><option value="medium">Medium 40-65%</option><option value="hard">Hard &lt;40%</option></select></label>}
            <label style={{fontSize:11,color:DIM}}>Team style <select value={F.teamPlay} onChange={e=>set("teamPlay",e.target.value)} style={sel}><option>All</option>{CLUSTERS.map(c=><option key={c} value={c}>{c.replace(/_/g," ")}</option>)}</select></label>
            {F.md!=null && <label style={{fontSize:11,color:DIM}}>Opp style <select value={F.oppPlay} onChange={e=>set("oppPlay",e.target.value)} style={sel}><option>All</option>{CLUSTERS.map(c=><option key={c} value={c}>{c.replace(/_/g," ")}</option>)}</select></label>}
          </div>
          <div style={{ fontSize:9, letterSpacing:2, color:DIM, marginBottom:6 }}>THRESHOLDS</div>
          <div style={{ display:"flex", gap:20, flexWrap:"wrap" }}>
            <label style={{fontSize:11,color:DIM}}>Min minutes: {F.xMins}'<br/><input type="range" min={45} max={90} value={F.xMins} onChange={e=>set("xMins",+e.target.value)} style={{accentColor:"#f97316"}}/></label>
            <label style={{fontSize:11,color:DIM}}>Min xPts: {F.ptsMin}<br/><input type="range" min={0} max={40} value={F.ptsMin} onChange={e=>set("ptsMin",+e.target.value)} style={{accentColor:"#f97316"}}/></label>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── WATCHLIST (shared between Players tab and Planner) ───────────────────────────
function WatchlistBox({ players, watch, toggleWatch, onPick, pickLabel, md }) {
  const ws = (watch || []).map(id => (players || []).find(p => p.id === id)).filter(Boolean);
  return (
    <div style={{ background:CARD, border:`1px solid #fbbf2455`, borderRadius:10, padding:"10px 12px", marginBottom:10 }}>
      <div style={{ fontSize:12, fontWeight:800, color:"#fbbf24", marginBottom:6 }}>⭐ Watchlist ({ws.length})</div>
      {ws.length === 0 ? <div style={{ fontSize:11, color:DIM }}>Highlight players (★) in the Players tab to pin them here.</div>
        : <div style={{ maxHeight:220, overflowY:"auto" }}>{ws.map(p => (
            <div key={p.id} style={{ display:"flex", alignItems:"center", gap:6, padding:"4px 0", borderTop:`1px solid ${BORDER}33` }}>
              <span style={{ flex:"1 1 auto", minWidth:0, fontSize:12, color:"#fff", whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis" }}>{flagOf(p)} {p.name} <span style={{ color:DIM, fontSize:10 }}>{p.pos} £{p.price}m{md!=null?` · ${mdScore(p,md).pts.toFixed(1)}xP`:""}</span></span>
              {onPick && <button onClick={()=>onPick(p)} style={{ fontSize:10, padding:"2px 7px", borderRadius:4, border:`1px solid ${BORDER}`, background:"transparent", color:"#4ade80", cursor:"pointer", whiteSpace:"nowrap" }}>{pickLabel||"view"}</button>}
              <button onClick={()=>toggleWatch(p.id)} title="Remove from watchlist" style={{ fontSize:12, padding:"2px 5px", borderRadius:4, border:"none", background:"transparent", color:"#fbbf24", cursor:"pointer" }}>★</button>
            </div>))}</div>}
    </div>
  );
}

// ─── TAB: PLAYER TABLE ──────────────────────────────────────────────────────────
function PlayerTableTab({ players, selected, setSelected, riskMode, setRiskMode,
                          posFilter, setPosFilter, sortBy, setSortBy, search, setSearch,
                          ownMax, setOwnMax, priceMax, setPriceMax, mispricedOnly, setMispricedOnly,
                          F, setF, showFilters, setShowFilters, allPlayers, mobile, dataTimestamp, watch, toggleWatch }) {
  const refreshed = dataTimestamp
    ? new Date(dataTimestamp).toLocaleString("en-US", { timeZone:"Asia/Kuala_Lumpur", month:"short", day:"numeric", year:"numeric", hour:"numeric", minute:"2-digit", hour12:true })
    : null;
  const riskLabel = { safe:"🛡️ Safe", balanced:"⚖️ Balanced", diff:"🎯 Differential" };
  const riskDesc  = { safe:`15th percentile over ${spanLabel()} — what a bad run still returns`,
                      balanced:"Mean expected pts — default projection",
                      diff:`85th percentile over ${spanLabel()} — sort by HAUL for real differentials` };
  return (
    <>
      {/* risk mode */}
      <div style={{ background:CARD, border:`1px solid ${BORDER}`, borderRadius:10, padding:"12px 16px", marginBottom:12 }}>
        <div style={{ fontSize:9, letterSpacing:3, color:DIM, marginBottom:8 }}>RISK PREFERENCE</div>
        <div style={{ display:"flex", gap:8, flexWrap:"wrap", marginBottom:8 }}>
          {["safe","balanced","diff"].map(m => (
            <button key={m} className="risk-btn" onClick={()=>setRiskMode(m)} style={{ padding:"6px 13px", borderRadius:6,
              border:`1px solid ${riskMode===m?"#f97316":BORDER}`, background:riskMode===m?"#f9731618":"transparent",
              color:riskMode===m?"#f97316":DIM, cursor:"pointer", fontSize:12, fontFamily:"inherit" }}>{riskLabel[m]}</button>
          ))}
        </div>
        <div style={{ fontSize:13, color:"#94a3b8" }}>{riskDesc[riskMode]}</div>
      </div>

      {/* filters */}
      <div style={{ display:"flex", gap:8, flexWrap:"wrap", marginBottom:12, alignItems:"center" }}>
        <input placeholder="Search player or team..." value={search} onChange={e=>setSearch(e.target.value)}
          style={{ background:CARD, border:`1px solid ${BORDER}`, borderRadius:6, padding:"7px 11px",
            color:TEXT, fontFamily:"inherit", fontSize:12, flex:"1 1 160px", minWidth:0, outline:"none" }} />
        {["ALL","FWD","MID","DEF","GK"].map(pos => (
          <button key={pos} className="filter-btn" onClick={()=>setPosFilter(pos)} style={{ padding:"7px 12px", borderRadius:6,
            fontFamily:"inherit", fontSize:12, cursor:"pointer",
            border:`1px solid ${posFilter===pos?(POS_COLOR[pos]||"#f97316"):BORDER}`,
            background:posFilter===pos?`${(POS_COLOR[pos]||"#f97316")}18`:"transparent",
            color:posFilter===pos?(POS_COLOR[pos]||"#f97316"):DIM }}>{pos}</button>
        ))}
        <button onClick={()=>setMispricedOnly(v=>!v)} title="Role shift OR model-underrated, sub-20% owned"
          style={{ padding:"7px 12px", borderRadius:6, fontFamily:"inherit", fontSize:12, cursor:"pointer",
          border:`1px solid ${mispricedOnly?"#4ade80":BORDER}`, background:mispricedOnly?"#16a34a22":"transparent",
          color:mispricedOnly?"#4ade80":DIM }}>★ MISPRICED</button>
        <div style={{ display:"flex", alignItems:"center", gap:8, marginLeft:"auto", flexWrap:"wrap" }}>
          <span style={{ fontSize:11, color:DIM, whiteSpace:"nowrap" }}>£ ≤ {priceMax}m{priceMax>=16?" (all)":""}</span>
          <input type="range" min={3.5} max={16} step={0.5} value={priceMax} onChange={e=>setPriceMax(+e.target.value)}
            style={{ width:70, accentColor:"#f97316" }} />
          <span style={{ fontSize:11, color:DIM, whiteSpace:"nowrap" }}>Own ≤ {ownMax}%</span>
          <input type="range" min={1} max={100} value={ownMax} onChange={e=>setOwnMax(+e.target.value)}
            style={{ width:70, accentColor:"#f97316" }} />
        </div>
      </div>

      {/* filter panel */}
      <FilterPanel F={F} setF={setF} show={showFilters} setShow={setShowFilters} pool={allPlayers||[]} />

      <div style={{ display:"flex", gap:14, alignItems:"flex-start", flexDirection: mobile?"column":"row" }}>
      <div style={{ flex:"1 1 0", minWidth:0 }}>
      {mobile && <WatchlistBox players={allPlayers} watch={watch} toggleWatch={toggleWatch} onPick={(p)=>setSelected(p)} pickLabel="view" />}
      {/* sort hint + count (sorting now lives on the clickable column headers) */}
      <div style={{ display:"flex", alignItems:"center", borderBottom:`1px solid ${BORDER}`, padding:"6px 2px" }}>
        <span style={{ fontSize:11, color:DIM }}>Tip: click any column header ({xptsLabel()}, xP/£M, VAPM, HAUL, per-gameweek, OWN, TIER…) to sort high → low</span>
        <span style={{ marginLeft:"auto", fontSize:10, color:DIM, paddingRight:4 }}>{players.length>200?`top 200 of ${players.length}`:`${players.length} players`}</span>
      </div>

      {/* last updated */}
      {refreshed && <div style={{ textAlign:"right", fontSize:11, color:"#64748b", margin:"6px 0" }}>Projections generated: {refreshed} MYT · rebuilt manually from the FPL API</div>}

      {/* table — empty-state meme, else mobile cards / desktop grid */}
      {players.length === 0 ? (
        <div style={{ textAlign:"center", padding:"44px 20px", color:DIM }}>
          <img src="/img/makkauijau.png" alt="" className="mki-shake" style={{ height:78, filter:"drop-shadow(0 3px 6px #000a)" }} />
          <div style={{ fontSize:14, fontWeight:800, color:"#4ade80", marginTop:10, fontStyle:"italic" }}>Mak kau ijau — takde sapa 😤</div>
          <div style={{ fontSize:12, marginTop:4 }}>{F.roles.aerial ? "Aerial-threat data isn't loaded yet — run r-analytics/aerial_pull.R to populate it (Big-5 league players only)." : <>No players match these filters.{posFilter!=="ALL" ? ` You're filtered to ${posFilter} — most role filters (set-pieces, scout, etc.) have few or no ${posFilter}s, so try ALL positions.` : " Loosen them or hit CLEAR ALL."}</>}</div>
        </div>
      ) : mobile ? (
        <div style={{ display:"flex", flexDirection:"column", gap:6, marginTop:4 }}>
          {players.slice(0,200).map((p) => { const posCol = POS_COLOR[p.pos]; const isOpen = selected?.id===p.id;
            return (
              <div key={p.id}>
              <div onClick={()=>setSelected(isOpen?null:p)}
                style={{ background:isOpen?"#f9731610":CARD, border:`1px solid ${isOpen?"#f97316aa":BORDER}`, borderRadius: isOpen?"8px 8px 0 0":8, padding:"8px 11px", cursor:"pointer" }}>
                <div style={{ display:"flex", flexWrap:"nowrap", alignItems:"center", gap:6, overflow:"hidden" }}>
                  <span onClick={e=>{e.stopPropagation(); toggleWatch&&toggleWatch(p.id);}} style={{ cursor:"pointer", color:(watch||[]).includes(p.id)?"#fbbf24":"#475569", fontSize:13, flex:"0 0 auto" }}>{(watch||[]).includes(p.id)?"★":"☆"}</span>
                  <span style={{ color:"#fff", fontWeight:700, fontSize:14, whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis", flex:"1 1 auto", minWidth:0 }}>{flagOf(p)} {p.name}</span>
                  <span title={POS_TIP[p.pos]} style={{ flex:"0 0 auto", fontSize:10, color:posCol, border:`1px solid ${posCol}44`, padding:"0 5px", borderRadius:3, fontFamily:MONO }}>{p.pos}</span>
                  <span style={{ flex:"0 0 auto", fontSize:12, fontWeight:800, fontFamily:MONO, color:p.tier==="S"?"#fbbf24":p.tier==="A"?"#cbd5e1":p.tier==="B"?"#d97706":DIM }}>{p.tier||"-"}</span>
                  <span style={{ flex:"0 0 auto", color: isOpen?"#f97316":DIM, fontSize:10 }}>{isOpen?"▲":"▼"}</span>
                </div>
                <div style={{ display:"flex", gap:8, fontSize:12, color:DIM, marginTop:3, whiteSpace:"nowrap", overflow:"hidden" }}>
                  <span style={{ color:"#94a3b8" }}>£{p.price}m</span>
                  <span style={{ color:p.E_mins<60?"#eab308":"#94a3b8" }}>{Math.round(p.E_mins)}'</span>
                  <span style={{ color:p.displayPts>15?"#f97316":p.displayPts>11?"#22c55e":TEXT, fontWeight:700 }}>xPTS {p.displayPts.toFixed(1)}</span>
                  <span style={{ color:"#7b8cde" }} title={`${GW_IDX().map(gwLabel).join("·")} xPts`}>GW {GW_IDX().map(i=>mdScore(p,i).pts.toFixed(1)).join("·")}</span>
                  <span style={{ color:"#94a3b8" }} title={`xPts per £m over ${spanLabel()}`}>{(p.value||0).toFixed(2)}/£m</span>
                  <span>Own {p.own}%</span>
                </div>
              </div>
              {isOpen && <div style={{ border:"1px solid #f97316aa", borderTop:"none", borderRadius:"0 0 8px 8px", overflow:"hidden" }}>
                <PlayerDetail p={p} riskMode={riskMode} onClose={()=>setSelected(null)} watch={watch} toggleWatch={toggleWatch} />
              </div>}
              </div>);
          })}
        </div>
      ) : (
      <div style={{ background:CARD, border:`1px solid ${BORDER}`, borderRadius:"0 0 10px 10px", overflowX:"auto", overflowY:"hidden" }}>
        <div style={{ display:"grid", gridTemplateColumns:ROW_COLS(),
          gap:8, padding:"8px 12px", borderBottom:`1px solid ${BORDER}`, fontSize:9, letterSpacing:1, color:DIM, background:"#0a121f" }}>
          {(() => { const SH = (k, label, align="right", title) => (
            <div onClick={()=>setSortBy(k)} title={title || `Sort by ${label} (high → low)`}
              style={{ textAlign:align, cursor:"pointer", color:sortBy===k?"#f97316":DIM, fontWeight:sortBy===k?800:400 }}>
              {label}{sortBy===k?" ▼":""}</div>); return (<>
          <div>#</div><div>PLAYER</div>
          {SH("price","£")}
          {SH("xmins","xMIN")}
          {SH("displayPts",xptsLabel(),"right",`Projected FPL points over the next ${HORIZON} gameweeks (${spanLabel()}), straight from the model — the same ${HORIZON} games for every player.`)}
          {SH("value","xP/£M","right",`xPts over the next ${HORIZON} gameweeks ÷ price. Structurally favours cheap nailed players: about ${2*HORIZON} of those points are appearance points, which cost the same at £4.0m as at £15.5m. Use it for bench and enabler slots.`)}
          {SH("vapm","VAPM","right",`Value above the appearance baseline: (${HORIZON}-gameweek xPts − ${2*HORIZON}) ÷ price. Strips the 2 pts/GW every starter earns for turning up, so it ranks by what you are actually paying for. Use it for your XI.`)}
          {GW_IDX().map(i => <div key={`h${i}`} style={{display:"contents"}}>{SH(`md${i}`, gwLabel(i), "right", `Projected xPts in ${gwLabel(i)}`)}</div>)}
          {SH("haul","HAUL","right","Expected number of 10+ point gameweeks over the horizon, from the convolved points distribution — not the mean rescaled. Over a multi-gameweek total the 85th percentile is almost perfectly correlated with the mean (r ≈ 0.995 within position), so the ceiling cannot find you a differential. The count of haul gameweeks can: it separates keepers and defenders in particular, where it correlates with the mean at only 0.42 and 0.86.")}
          {SH("blend","BLEND","right","Ranking blend: 0.35 × this model + 0.65 × last season's total points, both z-scored. Replaying 2025/26 GW1–6, last season's points out-ranked the model on its own (Spearman 0.713 vs 0.683) and the blend beat both (0.718, and 8 of the true top 20 against 7 for either alone). Use it as a second opinion on the top of the table, not as a points estimate.")}
          {SH("own","OWN")}
          {SH("tier","TIER","center")}
          <div style={{textAlign:"right"}}>FIX</div>
          </>); })()}
        </div>
        {players.slice(0,200).map((p,i) => {
          const posCol = POS_COLOR[p.pos];
          return (
            <div key={p.id} onClick={()=>setSelected(selected?.id===p.id?null:p)}
              style={{ display:"grid", gridTemplateColumns:ROW_COLS(),
                gap:8, padding:"9px 12px", borderBottom:`1px solid ${BORDER}33`,
                background:selected?.id===p.id?"#f9731610": i<3?"#0f1c2d":"transparent",
                cursor:"pointer", alignItems:"center" }}>
              <div style={{ fontSize:10, color:i<3?"#f97316":DIM }}>{i+1}</div>
              <div style={{ minWidth:0 }}>
                <div style={{ display:"flex", gap:6, alignItems:"center", minWidth:0 }}>
                  <span onClick={e=>{e.stopPropagation(); toggleWatch&&toggleWatch(p.id);}} title="Highlight → adds to Squad Planner watchlist" style={{ cursor:"pointer", color:(watch||[]).includes(p.id)?"#fbbf24":"#475569", fontSize:15, flexShrink:0 }}>{(watch||[]).includes(p.id)?"★":"☆"}</span>
                  <span style={{ color:"#fff", fontWeight:700, fontSize:15, whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis", minWidth:0 }}>{flagOf(p)} {p.name}</span>
                </div>
                <div style={{ display:"flex", gap:5, alignItems:"center", flexWrap:"wrap", marginTop:3 }}>
                  <span title={POS_TIP[p.pos]} style={{ fontSize:10, color:posCol, border:`1px solid ${posCol}44`, padding:"0 5px", borderRadius:3, fontFamily:MONO, cursor:"help" }}>{p.pos}</span>
                  {p.qualifyingForm==="EXCELLENT" && <Badge bg="#052e16" bd="#22c55e" fg="#86efac" title="Excellent qualifying form — 0.6+ goal contributions/game in recent competitive internationals.">QF ★★★</Badge>}
                  {p.qualifyingForm==="GOOD" && <Badge bg="#0a1f1c" bd="#22c55e88" fg="#4ade80" title="Good qualifying form — 0.3–0.6 goal contributions/game in recent competitive internationals.">QF ★★</Badge>}
                  {p.own<5 && <ScoutBadge/>}
                  {p.mispricing_flag==="UNDERRATED" && <Badge bg="#16a34a22" bd="#22c55e88" fg="#4ade80" title={`Value edge: +${(p.intl_premium_score||0).toFixed(2)}σ points per £m vs position. May be undervalued.`}>★ EDGE</Badge>}
                  {isFranPick(p) && <Badge bg="#1e3a8a44" bd="#3b82f6aa" fg="#93c5fd" title="FPL Fran's S-tier / best-by-position pick">👍 FRAN</Badge>}
                  {p.penTaker && <PenBadge/>}
                  {typeof p.availability === "number" && p.availability < 1 && (
                    <Badge bg={p.availability===0?"#7f1d1d33":"#78350f22"} bd={p.availability===0?"#ef444488":"#f59e0b88"}
                      fg={p.availability===0?"#fca5a5":"#fcd34d"} title={p.news || "Flagged by the FPL API"}>
                      {p.availability===0 ? "OUT" : `${Math.round(p.availability*100)}%`}
                    </Badge>)}
                  {p.promoted_side && <Badge bg="#4c1d9522" bd="#a855f788" fg="#c4b5fd" title="Newly promoted: no Premier League match history to fit on, so this club's goal model rests entirely on the official FDR and its players' rates are positional priors rather than their own. Treat any projection here as a prior, not a forecast.">NEW TO PL</Badge>}
                  {p.minutes_confidence === "low" && <Badge bg="#78350f22" bd="#f59e0b88" fg="#fcd34d" title="This club's squad list in the snapshot is too short (or too long) for the minutes budget to be corrected in full, so expected minutes here are still under- or over-stated. Refresh the snapshot once the transfer window closes.">xMINS ?</Badge>}
                  {p.data_tier && p.data_tier!=="curated" && <Badge bg="#1e293b" bd="#334155" fg="#64748b" title="Prior-filled — stats from position/price priors (not hand-curated or FBref-matched). Lower confidence.">prior</Badge>}
                  {p.form_n>0 && <Badge bg="#0a1f1c" bd={p.form_mult>1.05?"#22c55e88":p.form_mult<0.95?"#ef444488":"#33415588"} fg={p.form_mult>1.05?"#4ade80":p.form_mult<0.95?"#ff6b6b":"#94a3b8"} title={`International form ×${p.form_mult} vs club baseline (last ${p.form_n} match${p.form_n>1?"es":""}), applied to xG/xA.`}>≈×{p.form_mult}</Badge>}
                </div>
                <div style={{ display:"flex", gap:8, alignItems:"center", marginTop:3 }}>
                  <span style={{ fontSize:10, color:DIM }}>{p.team}</span>
                  {p.team_cluster && <span title={CLUSTER_TIP[(p.team_cluster||"").replace(/_\d+$/,"")]} style={{ fontSize:9, color:"#7b8cde", cursor:"help" }}>{cleanCluster(p.team_cluster)}</span>}
                  <span style={{ fontSize:11 }}>{p.form}</span>
                </div>
              </div>
              <div style={{ textAlign:"right", fontSize:15, color:"#94a3b8", fontWeight:600 }}>£{p.price}m</div>
              <div style={{ textAlign:"right", fontSize:12, color:p.E_mins<60?"#eab308":"#94a3b8" }}>{Math.round(p.E_mins)}'</div>
              <div title={`Predicted ${p.displayPts.toFixed(1)} pts over ${spanLabel()} (${riskMode}). 15th pct ${p.pts_median?.toFixed(1)} · 85th pct ${p.pts_p90?.toFixed(1)}`}
                style={{ textAlign:"right", fontSize:18, fontWeight:800, cursor:"help",
                color:p.displayPts>15?"#f97316":p.displayPts>11?"#22c55e":TEXT }}>{p.displayPts.toFixed(1)}</div>
              <div title={`${(p.value||0).toFixed(2)} xPts per £m over ${spanLabel()}`} style={{ textAlign:"right", fontSize:13, fontWeight:700, cursor:"help", color:p.value>2.1?"#f97316":p.value>1.8?"#22c55e":DIM }}>{(p.value||0).toFixed(2)}</div>
              <div title={`${(p.vapm||0).toFixed(2)} xPts per £m above the 2 pts/GW appearance baseline`} style={{ textAlign:"right", fontSize:13, fontWeight:700, cursor:"help", color:p.vapm>1.1?"#f97316":p.vapm>0.9?"#22c55e":DIM }}>{(p.vapm||0).toFixed(2)}</div>
              {GW_IDX().map(mi => { const ms = mdScore(p, mi); return (
                <div key={mi} title={`${gwLabel(mi)}${ms.opp?` vs ${ms.opp}`:""} — projected ${ms.pts.toFixed(1)} pts`} style={{ textAlign:"right", fontSize:12, fontWeight:700, cursor:"help", color: ms.pts>6?"#f97316":ms.pts>4?"#22c55e":DIM }}>{ms.pts.toFixed(1)}</div>
              ); })}
              <div title={`Expects ${(p.p_haul??0).toFixed(2)} gameweeks of 10+ points over ${spanLabel()}, and ${(p.p_blank??0).toFixed(2)} of 2 or fewer. From the convolved distribution, not the mean.`}
                style={{ textAlign:"right", fontSize:12, fontWeight:700, fontFamily:MONO, cursor:"help",
                color:(p.p_haul??0)>0.6?"#f97316":(p.p_haul??0)>0.35?"#22c55e":DIM }}>{(p.p_haul??0).toFixed(2)}</div>
              <div title={`Blend ${(p.blend_z??0).toFixed(2)}σ — model ${p.model_xpts?.toFixed(1)} xPts, last season ${p.last_season_pts ?? "—"} pts`}
                style={{ textAlign:"right", fontSize:13, fontWeight:700, fontFamily:MONO, cursor:"help",
                color:(p.blend_z??0)>2?"#f97316":(p.blend_z??0)>1?"#22c55e":(p.blend_z??0)<-0.5?"#64748b":DIM }}>{(p.blend_z??0)>0?"+":""}{(p.blend_z??0).toFixed(2)}</div>
              <div style={{ display:"flex", justifyContent:"flex-end" }}><OwnBar pct={p.own}/></div>
              <div title={TIER_TIP[p.tier]||""} style={{ textAlign:"center", fontSize:13, fontWeight:800, fontFamily:MONO, cursor:"help",
                color:p.tier==="S"?"#fbbf24":p.tier==="A"?"#cbd5e1":p.tier==="B"?"#d97706":DIM }}>{p.tier||"-"}</div>
              <div><MDDots fixtures={p.fixtures}/></div>
            </div>
          );
        })}
      </div>
      )}
      </div>{/* left: table */}
      {!mobile && (
        <div style={{ flex:"0 0 320px", width:320, position:"sticky", top:8, alignSelf:"flex-start", maxHeight:"calc(100vh - 24px)", overflowY:"auto" }}>
          <WatchlistBox players={allPlayers} watch={watch} toggleWatch={toggleWatch} onPick={(p)=>setSelected(p)} pickLabel="view" />
          {selected ? <PlayerDetail p={selected} riskMode={riskMode} onClose={()=>setSelected(null)} watch={watch} toggleWatch={toggleWatch} />
            : <div style={{ background:CARD, border:`1px dashed ${BORDER}`, borderRadius:10, padding:"24px 16px", textAlign:"center", color:DIM, fontSize:12 }}>Click a player to see their full breakdown here.</div>}
        </div>
      )}
      </div>{/* 2-col */}
    </>
  );
}

// ─── PLAYER DETAIL (with MODEL DEEP DIVE + fixtures + role analysis) ────────────
function PlayerDetail({ p, riskMode, onClose, watch, toggleWatch }) {
  const hot = (watch || []).includes(p.id);
  const pred = computePrediction(p, riskMode);
  const posCol = POS_COLOR[p.pos];
  const rm = ROLE_MULT[p.roleShift] || [1,1];
  return (
    <div style={{ background:CARD, border:`1px solid ${posCol}44`, borderRadius:10, padding:"18px 20px",
      marginTop:10, boxShadow:`0 0 30px ${posCol}18` }}>
      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start", marginBottom:14, flexWrap:"wrap", gap:10 }}>
        <div>
          <div style={{ fontSize:20, fontWeight:900, color:"#fff" }}>{flagOf(p)} {p.name}</div>
          <div style={{ fontSize:12, color:DIM, marginTop:3 }}>{p.team} · {p.pos} · £{p.price}m · {p.own}% owned</div>
          {toggleWatch && <div style={{ fontSize:10, color:"#fbbf2599", marginTop:3 }}>Highlighted players appear in the Squad Planner ⭐</div>}
        </div>
        <div style={{ display:"flex", gap:6, flexShrink:0 }}>
          {toggleWatch && <button onClick={()=>toggleWatch(p.id)} style={{ background: hot?"#fbbf2422":"transparent", border:`1px solid ${hot?"#fbbf24":BORDER}`, color: hot?"#fbbf24":DIM, padding:"4px 10px", borderRadius:6, cursor:"pointer", fontFamily:"inherit", fontSize:11, fontWeight:700, whiteSpace:"nowrap" }}>{hot?"★ Highlighted":"☆ Highlight"}</button>}
          <button onClick={onClose} style={{ background:"transparent", border:`1px solid ${BORDER}`, color:DIM,
            padding:"4px 10px", borderRadius:6, cursor:"pointer", fontFamily:"inherit", fontSize:11 }}>✕</button>
        </div>
      </div>

      <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fit,minmax(230px,1fr))", gap:10 }}>
        {/* points */}
        <div style={{ background:"#0a121f", borderRadius:8, padding:"12px 14px" }}>
          <div style={{ fontSize:9, letterSpacing:3, color:DIM, marginBottom:10 }}>PREDICTED POINTS</div>
          {[["Median (safe)",pred.pts_median,"#64748b"],["Mean (balanced)",pred.pts_mean,"#f97316"],
            ["P90 (diff)",pred.pts_p90,"#22c55e"],["Captain value",pred.captainValue,"#fbbf24"]].map(([l,v,c])=>(
            <div key={l} style={{ display:"flex", justifyContent:"space-between", marginBottom:6 }}>
              <span style={{ fontSize:11, color:DIM }}>{l}</span><span style={{ fontSize:14, fontWeight:700, color:c }}>{v.toFixed(1)}</span>
            </div>
          ))}
          <div style={{ borderTop:`1px solid ${BORDER}`, marginTop:8, paddingTop:8, fontSize:11, color:DIM }}>
            xMins/game <b style={{color:TEXT}}>{Math.round(pred.E_mins)}'</b> · Exp matches <b style={{color:TEXT}}>{pred.E_MATCHES.toFixed(1)}</b>
            {pred.scoutBonusEV>0 && <div style={{ color:"#4ade80", marginTop:4 }}>✓ Scout Bonus EV +{pred.scoutBonusEV.toFixed(1)}</div>}
          </div>
        </div>

        {/* fixture schedule */}
        <div style={{ background:"#0a121f", borderRadius:8, padding:"12px 14px" }}>
          <div style={{ fontSize:9, letterSpacing:3, color:DIM, marginBottom:10 }}>FIXTURE SCHEDULE</div>
          {(p.fixtures||[]).map(f => {
            const c = f.oddsWin>0.65?"#22c55e":f.oddsWin>=0.40?"#eab308":"#ef4444";
            return (
              <div key={f.md} style={{ marginBottom:9 }}>
                <div style={{ display:"flex", justifyContent:"space-between", fontSize:12, marginBottom:3 }}>
                  <span style={{ color:TEXT }}>GW{f.md} · {f.opponent}</span>
                  <span style={{ color:DIM }}>{Math.round(f.oddsWin*100)}/{Math.round(f.oddsDraw*100)}/{Math.round(f.oddsLoss*100)}</span>
                </div>
                <div style={{ height:5, background:"#1e293b", borderRadius:3, overflow:"hidden" }}>
                  <div style={{ width:`${f.oddsWin*100}%`, height:"100%", background:c }} />
                </div>
              </div>
            );
          })}
        </div>

        {/* where the points come from */}
        <div style={{ background:"#0a121f", borderRadius:8, padding:"12px 14px" }}>
          <div style={{ fontSize:9, letterSpacing:3, color:DIM, marginBottom:10 }}>WHERE THE POINTS COME FROM</div>
          {p.comp ? (() => {
            const LBL = { appearance:"Appearance", goals:"Goals", assists:"Assists", cleansheet:"Clean sheets",
                          conceded:"Goals conceded", saves:"Saves", defcon:"Defensive contribution",
                          bonus:"Bonus", cards:"Cards" };
            const rows = Object.entries(p.comp).filter(([,v]) => Math.abs(v) >= 0.05)
                               .sort((a,b) => Math.abs(b[1]) - Math.abs(a[1]));
            const span = Math.max(...rows.map(([,v]) => Math.abs(v)), 0.01);
            return (<>
              {rows.map(([k,v]) => (
                <div key={k} style={{ marginBottom:6 }}>
                  <div style={{ display:"flex", justifyContent:"space-between", fontSize:11, marginBottom:2 }}>
                    <span style={{ color:DIM }}>{LBL[k]||k}</span>
                    <span style={{ color: v<0?"#ff6b6b":TEXT, fontFamily:MONO, fontWeight:700 }}>{v>0?"+":""}{v.toFixed(2)}</span>
                  </div>
                  <div style={{ height:4, background:"#1e293b", borderRadius:2, overflow:"hidden" }}>
                    <div style={{ width:`${Math.abs(v)/span*100}%`, height:"100%", background: v<0?"#ef4444":"#f97316" }} />
                  </div>
                </div>
              ))}
              <div style={{ borderTop:`1px solid ${BORDER}`, marginTop:8, paddingTop:8, fontSize:11, color:DIM, lineHeight:1.6 }}>
                Sums to <b style={{color:TEXT}}>{(p.model_xpts ?? 0).toFixed(2)}</b> over {spanLabel()}.
                Appearance points are {(((p.comp.appearance||0)/Math.max(p.model_xpts||1,0.01))*100).toFixed(0)}% of the total —
                every nailed starter banks those, so compare players on VAPM, not raw xPts.
              </div>
            </>);
          })() : <div style={{ fontSize:12, color:DIM }}>No component breakdown in this data file.</div>}
        </div>

        {/* MODEL DEEP DIVE */}
        <div style={{ background:"#0a121f", borderRadius:8, padding:"12px 14px" }}>
          <div style={{ fontSize:9, letterSpacing:3, color:DIM, marginBottom:10 }}>MODEL DEEP DIVE</div>
          <ul style={{ margin:0, paddingLeft:16, fontSize:11, color:"#c8c8c8", lineHeight:1.7 }}>
            <li>npxG/90 <b style={{color:TEXT}}>{(p.xGp90||0).toFixed(3)}</b> · xA/90 <b style={{color:TEXT}}>{(p.xAp90||0).toFixed(3)}</b> <span style={{color:DIM}}>(shrunk, penalties split out)</span></li>
            <li>xMins <b style={{color:TEXT}}>{Math.round(p.xm90 ?? pred.E_mins)}'</b> · <span title="P(3+ starts in the first six gameweeks) — the classifier's actual target. NOT the probability he starts this particular match; a player at 97% here can still be starting only ~71% of games. Read xMins for that." style={{cursor:"help",borderBottom:"1px dotted #64748b"}}>regular starter</span> <b style={{color:TEXT}}>{((p.startProb??0)*100).toFixed(0)}%</b></li>
            <li>Clean-sheet prob <b style={{color:TEXT}}>{Math.round((pred.csP||0)*100)}%</b> · team goals vs league avg <b style={{color:TEXT}}>×{(pred.goalP||1).toFixed(2)}</b></li>
            <li>xPts per £m <b style={{color:TEXT}}>{(pred.value||0).toFixed(2)}</b> · VAPM <b style={{color:TEXT}}>{(pred.vapm||0).toFixed(2)}</b></li>
            <li>Tier <b style={{color:p.tier==="S"?"#fbbf24":TEXT}}>{p.tier||"-"}</b> (score {p.tier_score ?? "—"})</li>
            {p.penTaker && <li style={{color:"#fbbf24"}}>Penalties: first choice</li>}
          </ul>
          {p.mispricing_flag==="UNDERRATED" &&
            <div style={{ marginTop:8, fontSize:11, color:"#4ade80" }}>★ Model underprices: +{p.intl_premium_score?.toFixed(2)}σ value edge</div>}
          {p.mispricing_flag==="OVERRATED" &&
            <div style={{ marginTop:8, fontSize:11, color:"#ff6b6b" }}>Model overprices: {p.intl_premium_score?.toFixed(2)}σ value edge</div>}
        </div>

        {/* CAUSAL OUTLOOK */}
        {p.team_overperf_predicted != null && (
          <div style={{ background:"#0a121f", borderRadius:8, padding:"12px 14px" }}>
            <div style={{ fontSize:9, letterSpacing:3, color:DIM, marginBottom:10 }}>CAUSAL OUTLOOK</div>
            <div style={{ fontSize:12, color:"#c8c8c8", marginBottom:8 }}>
              Team overperformance (model): <b style={{ color: p.team_overperf_predicted>0?"#4ade80":p.team_overperf_predicted<0?"#ff6b6b":TEXT }}>
              {p.team_overperf_predicted>0?"+":""}{p.team_overperf_predicted}</b> rounds vs ELO expectation
            </div>
            {p.giant_killer_flag && <div style={{ fontSize:11, color:"#4ade80", fontWeight:700, marginBottom:4 }}>🏔 GIANT KILLER TEAM — defenders/GK underpriced vs true clean-sheet odds</div>}
            {p.overvalued_team_flag && <div style={{ fontSize:11, color:"#ff8c42", fontWeight:700, marginBottom:4 }}>⚠ OVERVALUED TEAM RISK — early-exit caps points ceiling</div>}
            <div style={{ fontSize:12, fontWeight:700, color: p.causal_pts_adjustment>0?"#4ade80":p.causal_pts_adjustment<0?"#ff6b6b":DIM }}>
              {p.causal_pts_adjustment>0?"+":""}{p.causal_pts_adjustment} pts (causal adj)
            </div>
          </div>
        )}

        {/* RECENT FORM (sparkline) */}
        {p.form_n>0 && (
          <div style={{ background:"#0a121f", borderRadius:8, padding:"12px 14px" }}>
            <div style={{ fontSize:9, letterSpacing:3, color:DIM, marginBottom:10 }}>RECENT FORM</div>
            <div style={{ display:"flex", alignItems:"center", gap:12, marginBottom:8 }}>
              <Sparkline matches={p.formMatches}/>
              <span style={{ fontSize:18, fontWeight:800, color:p.form_mult>1.05?"#4ade80":p.form_mult<0.95?"#ff6b6b":TEXT }}>×{p.form_mult}</span>
            </div>
            {(p.formMatches||[]).map((m,i)=>(
              <div key={i} style={{ display:"flex", justifyContent:"space-between", fontSize:11, color:"#c8c8c8" }}>
                <span>{m.date} · {m.opp}</span><span style={{ color:m.gi>0.6?"#4ade80":m.gi>0.3?"#eab308":DIM }}>{m.gi} xGI</span>
              </div>
            ))}
            <div style={{ fontSize:10, color:DIM, marginTop:6 }}>form multiplier applied to xG/xA vs club baseline</div>
          </div>
        )}
      </div>
    </div>
  );
}


// ─── SQUAD OPTIMISER (shared by Fantasy XI and Squad Strategies) ───────────────
// FPL squad selection is a multi-dimensional knapsack: 15 players, 2/5/5/3, £100.0m,
// at most 3 per club, 11 starting in a legal formation.
//
// The original builder filled positions in the fixed order GK → DEF → MID → FWD, greedily
// by points, reserving a flat minimum price per unfilled slot. Forwards were priced last
// with the money already gone, so a £15.5m striker was rejected in every formation while
// the XI finished ~£17m under budget.
//
// This uses an exact lower bound on the money still to be spent, a seeded run for each
// expensive candidate so premiums are judged on their merits, a hill-climb over 1-swaps
// (straight upgrade) and 2-swaps (upgrade one slot, downgrade another to pay for it), and
// it only ever compares COMPLETE fifteens — an XI that cannot be completed to a legal squad
// is discarded rather than reported.
//
// opts: spMin, candFilter, benchSpMin, benchMinPts, formations, minPriceCount {price, n}
const FORMATIONS = [[3,4,3],[3,5,2],[4,3,3],[4,4,2],[4,5,1],[5,3,2],[5,4,1]];
const OPT_POS = ["GK", "DEF", "MID", "FWD"];

// Cheapest total cost of filling `need` from `byCheap`, skipping ids already used.
// An exact lower bound on the money still to be spent — far tighter than slots x global-min,
// which is what let the old builder finish an XI £17m under budget while rejecting a premium.
function minRemainingCost(byCheap, need, used, team, maxClub) {
  let t = 0;
  for (const pos of OPT_POS) {
    let n = need[pos] || 0; if (!n) continue;
    for (const p of byCheap[pos]) {
      if (n <= 0) break;
      if (used.has(p.id) || (team[p.team]||0) >= maxClub) continue;
      t += p.price; n--;
    }
    if (n > 0) return Infinity;
  }
  return t;
}

function greedyFill(cands, byCheap, need, budget, seed, maxClub) {
  const chosen = [], team = {}, used = new Set();
  const left = { ...need };
  let cost = 0;
  for (const s of (seed || [])) {
    if (!left[s.pos]) return null;
    chosen.push(s); used.add(s.id); team[s.team] = (team[s.team]||0)+1; cost += s.price; left[s.pos]--;
  }
  if (cost > budget + 1e-9) return null;
  for (const pos of OPT_POS) {
    while (left[pos] > 0) {
      let picked = null;
      for (const p of cands[pos]) {
        if (used.has(p.id) || (team[p.team]||0) >= maxClub) continue;
        const after = { ...left }; after[pos]--;
        const nu = new Set(used); nu.add(p.id);
        const nt = { ...team }; nt[p.team] = (nt[p.team]||0)+1;
        if (cost + p.price + minRemainingCost(byCheap, after, nu, nt, maxClub) > budget + 1e-9) continue;
        picked = p; break;
      }
      if (!picked) return null;
      chosen.push(picked); used.add(picked.id); team[picked.team] = (team[picked.team]||0)+1;
      cost += picked.price; left[pos]--;
    }
  }
  return { chosen, cost, team, used };
}

// Hill-climb: 1-swaps (straight upgrade), then 2-swaps (upgrade one slot, downgrade another
// to pay for it). The 2-swap is what actually buys a £15.5m striker.
function hillClimb(sol, cands, scoreFn, budget, maxClub, need, keep) {
  let { chosen, cost, team, used } = sol;
  // a structural constraint (e.g. "at least 3 players over £9.0m") must survive the hill-climb
  const okKeep = arr => !keep || arr.filter(keep.test).length >= keep.n;
  const score = a => a.reduce((s,p)=>s+scoreFn(p),0);
  for (let pass = 0; pass < 6; pass++) {
    let moved = false;
    for (let i = 0; i < chosen.length; i++) {
      const out = chosen[i];
      for (const inn of cands[out.pos]) {
        if (used.has(inn.id)) continue;
        if (scoreFn(inn) <= scoreFn(out)) break;                    // sorted desc: nothing better left
        const tc = (team[inn.team]||0) - (inn.team === out.team ? 1 : 0);
        if (tc >= maxClub) continue;
        if (cost - out.price + inn.price > budget + 1e-9) continue;
        if (!okKeep(chosen.map((c, k) => k === i ? inn : c))) continue;
        chosen[i] = inn; used.delete(out.id); used.add(inn.id);
        team[out.team]--; team[inn.team] = (team[inn.team]||0)+1;
        cost += inn.price - out.price; moved = true; break;
      }
    }
    for (let i = 0; i < chosen.length && !moved; i++) {
      const out = chosen[i];
      for (const inn of cands[out.pos]) {
        if (used.has(inn.id)) continue;
        const gain = scoreFn(inn) - scoreFn(out);
        if (gain <= 0) break;
        const short = cost - out.price + inn.price - budget;
        if (short <= 1e-9) continue;                                 // handled by the 1-swap pass
        let bestJ = -1, bestLoss = Infinity, bestRep = null;
        for (let j = 0; j < chosen.length; j++) {
          if (j === i) continue;
          const dOut = chosen[j];
          for (const dIn of cands[dOut.pos]) {
            if (used.has(dIn.id) || dIn.id === inn.id) continue;
            if (dOut.price - dIn.price < short - 1e-9) continue;      // does not free enough
            const loss = scoreFn(dOut) - scoreFn(dIn);
            if (loss >= gain || loss >= bestLoss) continue;
            const t2 = { ...team };
            t2[out.team]--; t2[inn.team] = (t2[inn.team]||0)+1;
            t2[dOut.team]--; t2[dIn.team] = (t2[dIn.team]||0)+1;
            if (t2[inn.team] > maxClub || t2[dIn.team] > maxClub) continue;
            bestJ = j; bestLoss = loss; bestRep = dIn;
          }
        }
        if (bestJ >= 0 && !okKeep(chosen.map((c, k) => k === i ? inn : (k === bestJ ? bestRep : c)))) bestJ = -1;
        if (bestJ >= 0) {
          const dOut = chosen[bestJ];
          chosen[i] = inn; chosen[bestJ] = bestRep;
          used.delete(out.id); used.delete(dOut.id); used.add(inn.id); used.add(bestRep.id);
          team[out.team]--; team[inn.team] = (team[inn.team]||0)+1;
          team[dOut.team]--; team[bestRep.team] = (team[bestRep.team]||0)+1;
          cost += inn.price - out.price + bestRep.price - dOut.price;
          moved = true; break;
        }
      }
    }
    if (!moved) break;
  }
  return { chosen, cost, team, used, pts: score(chosen) };
}

function fillBench(benchNeed, byCheap, cands, scoreFn, state, budget, maxClub) {
  const bench = [], team = { ...state.team }, used = new Set(state.used);
  let cost = state.cost;
  for (const pos of OPT_POS) {
    let n = benchNeed[pos] || 0;
    for (const p of byCheap[pos]) {
      if (n <= 0) break;
      if (used.has(p.id) || (team[p.team] || 0) >= maxClub) continue;
      if (cost + p.price > budget + 1e-9) continue;
      bench.push(p); used.add(p.id); team[p.team] = (team[p.team] || 0) + 1; cost += p.price; n--;
    }
    if (n > 0) return null;                       // this XI cannot be completed to a legal 15
  }
  for (let pass = 0; pass < 4; pass++) {          // spend whatever is left upgrading the bench
    let moved = false;
    for (let i = 0; i < bench.length; i++) {
      const out = bench[i];
      for (const inn of cands[out.pos]) {
        if (used.has(inn.id) || scoreFn(inn) <= scoreFn(out)) continue;
        if ((team[inn.team] || 0) - (inn.team === out.team ? 1 : 0) >= maxClub) continue;
        if (cost - out.price + inn.price > budget + 1e-9) continue;
        bench[i] = inn; used.delete(out.id); used.add(inn.id);
        team[out.team]--; team[inn.team] = (team[inn.team] || 0) + 1;
        cost += inn.price - out.price; moved = true; break;
      }
    }
    if (!moved) break;
  }
  return { bench, cost, team, used };
}

function optimiseSquad(pool, scoreFn, opts = {}) {
  const budget = opts.budget ?? 100, maxClub = opts.maxClub ?? 3, anchorN = opts.anchors ?? 12;
  const forms = opts.formations || FORMATIONS;
  const keep = opts.minPriceCount
    ? { test: p => p.price >= opts.minPriceCount.price, n: opts.minPriceCount.n } : null;
  const narrowed = (pool || []).filter(p => p.price > 0 && (!opts.candFilter || opts.candFilter(p)));
  const elig = narrowed.length >= 30 ? narrowed : (pool || []).filter(p => p.price > 0);
  if (elig.length < 15) return null;
  const starters = elig.filter(p => !opts.spMin || (p.startProb || 0) >= opts.spMin);
  const cands = {}, byCheap = {};
  for (const pos of OPT_POS) {
    cands[pos] = starters.filter(p => p.pos === pos).sort((a, b) => scoreFn(b) - scoreFn(a));
    if (cands[pos].length < 6) cands[pos] = elig.filter(p => p.pos === pos).sort((a, b) => scoreFn(b) - scoreFn(a));
    const dependable = elig.filter(p => p.pos === pos && (p.startProb || 0) >= (opts.benchSpMin ?? 0.60)
                                        && (p.pts_balanced || 0) >= (opts.benchMinPts ?? 6));
    byCheap[pos] = (dependable.length >= 5 ? dependable : elig.filter(p => p.pos === pos))
                     .slice().sort((a, b) => a.price - b.price);
  }
  let best = null;
  for (const form of forms) {
    const [d, m, f] = form;
    const need = { GK: 1, DEF: d, MID: m, FWD: f };
    const benchNeed = { GK: 1, DEF: 5 - d, MID: 5 - m, FWD: 3 - f };
    const reserve0 = minRemainingCost(byCheap, benchNeed, new Set(), {}, maxClub);
    if (!isFinite(reserve0)) continue;
    const premiums = keep ? starters.filter(keep.test).sort((a, b) => scoreFn(b) - scoreFn(a)) : [];
    const seedSets = [];
    if (keep) {
      for (const head of premiums.slice(0, 6)) {
        const set = [], tm = {}, room = { ...need };
        for (const p of [head, ...premiums]) {
          if (set.length >= keep.n) break;
          if (set.includes(p) || !room[p.pos] || (tm[p.team] || 0) >= maxClub) continue;
          set.push(p); room[p.pos]--; tm[p.team] = (tm[p.team] || 0) + 1;
        }
        if (set.length === keep.n) seedSets.push(set);
      }
      if (!seedSets.length) continue;
    } else {
      seedSets.push(null);
      for (const a of starters.slice().sort((x, y) => y.price - x.price).slice(0, anchorN)) {
        if (need[a.pos] > 0) seedSets.push([a]);
      }
    }
    for (const seed of seedSets) {
      // The bench reserve is only a lower bound: once the XI has taken players and filled
      // clubs, the cheapest legal bench can cost more than the estimate. So try progressively
      // larger reserves and keep the best COMPLETE 15 - never an XI that cannot be completed.
      for (const pad of [0, 1.5, 3.5, 6.0, 10.0]) {
        const s0 = greedyFill(cands, byCheap, need, budget - reserve0 - pad, seed, maxClub);
        if (!s0) continue;
        if (keep && s0.chosen.filter(keep.test).length < keep.n) continue;
        const s = hillClimb(s0, cands, scoreFn, budget - reserve0 - pad, maxClub, need, keep);
        const b = fillBench(benchNeed, byCheap, cands, scoreFn, s, budget, maxClub);
        if (!b) continue;
        if (!best || s.pts > best.pts) {
          best = { xi: s.chosen, bench: b.bench, pts: s.pts, cost: +b.cost.toFixed(1),
                   form: `${d}-${m}-${f}`, dims: form };
        }
        break;                                    // this seed is feasible; a bigger pad only hurts
      }
    }
  }
  if (!best) return null;
  return { xi: best.xi, bench: best.bench, formation: best.form, dims: best.dims,
           xiPts: best.pts, cost: best.cost };
}

// ─── TAB: STARTING XI (CSS pitch with positioned cards) ────────────────────────
function StartingXITab({ pool, mobile }) {
  const [open, setOpen] = useState(null);
  const [md, setMd] = useState(0);
  const [showDesc, setShowDesc] = useState(true);
  if (!pool || !pool.length) return <div style={{ color:DIM }}>No player data.</div>;

  // centred spread: keeps lines balanced and puts a 2-man strikeforce central (≈39/61) not on the flanks
  const ROW = n => { if (!n) return []; const step = n>1 ? Math.min(22, 76/(n-1)) : 0; return Array.from({length:n}, (_,i)=> 50 + (i-(n-1)/2)*step); };
  const score = (p, mi) => mdScore(p, mi);   // single shared per-gameweek engine (no duplicate formula)
  const benchReason = (p, mi) => {
    const wins=(p.fixtures||[]).map(f=>f?.oddsWin||0), bestMd=wins.indexOf(Math.max(...wins));
    if (bestMd>mi) return `Tough ${gwLabel(mi)} fixture — key ${gwLabel(bestMd)} asset`;
    if ((p.startProb||1)<0.88) return "Rotation risk — monitor";
    if (p.own<10) return "Differential option — activate for easy fixtures";
    if (p.price<5.0) return "Budget enabler — quality backup";
    return `Strong backup — covers ${p.pos} injury risk`;
  };
  const buildXI = (mi) => {
    const sc = pool.map(p => { const s = score(p, mi); return { ...p, mdPts: s.pts, mdOpp: s.opp, mdWin: s.win }; });
    // optimise the XI for THIS gameweek while still funding a legal 15-man squad
    const r = optimiseSquad(sc, p => p.mdPts, { benchMinPts: 0, benchSpMin: 0.55 });
    if (!r) return { formation: "-", total_pts: 0, players: [], bench: [], budget: 0, captain: null };
    const [d, m, f] = r.dims;
    const order = { GK: 0, DEF: 1, MID: 2, FWD: 3 };
    const arr = r.xi.slice().sort((a, b) => order[a.pos] - order[b.pos] || b.mdPts - a.mdPts);
    const xs = [50, ...ROW(d), ...ROW(m), ...ROW(f)];
    const ys = [88, ...Array(d).fill(72), ...Array(m).fill(50), ...Array(f).fill(22)];
    const cap = arr.reduce((a, b) => b.mdPts > a.mdPts ? b : a);
    const cap2 = arr.filter(p => p.id !== cap.id).reduce((a, b) => ((b.pts_diff || b.mdPts) > (a.pts_diff || a.mdPts) ? b : a));
    const players = arr.map((p, i) => ({ ...p, x: xs[i], y: ys[i], pts_balanced: Math.round(p.mdPts * 10) / 10,
      is_captain: p.id === cap.id, is_vc: p.id === cap2.id, value: +(p.mdPts / p.price).toFixed(2) }));
    const bench = r.bench.map((p, i) => ({ ...p, benchOrder: i + 1, pts_balanced: Math.round(p.mdPts * 10) / 10,
      benchPts: +((p.mdPts || 0) * 0.3).toFixed(1), benchReason: benchReason(p, mi) }));
    return { formation: r.formation, total_pts: r.xiPts, players, bench,
      budget: r.cost, captain: { ...cap, opp: cap.mdOpp, win: cap.mdWin } };
  };
  const xis = GW_IDX().map(buildXI);
  const idSets = xis.map(x=>new Set(x.players.map(p=>p.id)));
  const allThree = id => idSets.every(s=>s.has(id));      // FIXTURE SHIFT = not in all 3 MD XIs
  const xi = xis[md], cap = xi.captain;
  const fixCtx = [...new Map(pool.filter(p=>(p.fixtures||[])[md]).map(p=>{const f=p.fixtures[md];return [p.team,{team:p.team,opp:f.opponent,win:f.oddsWin}];})).values()].sort((a,b)=>b.win-a.win).slice(0,5);

  return (
    <div>
      <div style={{ fontSize:16, fontWeight:800, color:"#fff", marginBottom:2 }}>Econometrics Best Fantasy XI</div>
      <div style={{ fontSize:11, color:DIM, marginBottom:6, lineHeight:1.5, maxWidth:760 }}>
        Optimised for <b style={{color:"#94a3b8"}}>one gameweek at a time</b> — pick a gameweek below and it rebuilds. A full £100m
        15-man squad, 2/5/5/3, at most 3 per club. For the squad you actually register and keep, use
        <b style={{color:"#94a3b8"}}> Squad Strategies</b>, which optimises over {spanLabel()} together.
      </div>
      <div style={{ fontSize:11, color:DIM, marginBottom:12 }}>Model-selected optimal XI · Built from xPts, role regression, fixture difficulty and LP optimization</div>
      <div style={{ display:"flex", gap:4, marginBottom:12 }}>
        {GW_IDX().map(i=>(
          <button key={i} onClick={()=>setMd(i)} style={{ padding:"7px 16px", borderRadius:6, fontFamily:"inherit", fontSize:13, cursor:"pointer", fontWeight:md===i?700:400,
            border:`1px solid ${md===i?"#f97316":BORDER}`, background:md===i?"#f9731618":"transparent", color:md===i?"#f97316":DIM }}>{gwLabel(i)}</button>
        ))}
      </div>
      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"baseline", flexWrap:"wrap", gap:8, marginBottom:6 }}>
        <span style={{ fontSize:15, fontWeight:800, color:"#fff" }}>Formation: {xi.formation} | Total xPts: {Math.round(xi.total_pts)} | Budget: £{xi.budget}m used</span>
        <label style={{ fontSize:11, color:DIM, cursor:"pointer", display:"flex", alignItems:"center", gap:5 }}>
          <input type="checkbox" checked={showDesc} onChange={e=>setShowDesc(e.target.checked)} style={{accentColor:"#f97316"}} /> Show descriptions
        </label>
      </div>
      <div style={{ fontSize:12, color:DIM, marginBottom:6 }}>{gwLabel(md)} — {gwDateLabel(md)} | optimised for {gwLabel(md)} fixtures</div>
      <div style={{ fontSize:12, color:"#fbbf24", marginBottom:4, fontWeight:600 }}>{gwLabel(md)} CAPTAIN: {cap.name} vs {cap.opp} ({Math.round(cap.win*100)}% win prob)</div>
      <div style={{ fontSize:11, color:DIM, marginBottom:12 }}>Easiest fixtures: {fixCtx.map(x=>`${x.team} v ${x.opp} (${Math.round(x.win*100)}%)`).join(" · ")}</div>
      {mobile && <div style={{ fontSize:11, color:DIM, marginBottom:8 }}>Tap a player for detail · bench is below the pitch</div>}
      {<div style={{ position:"relative", width:"100%", maxWidth:560, margin:"0 auto", aspectRatio:"3/4",
        background:"linear-gradient(#0a3d1f,#072d17)", border:`2px solid #1e6b3a`, borderRadius:10 }}>
        <div style={{ position:"absolute", top:"50%", left:0, right:0, height:1, background:"#2e7d4f" }} />
        <div style={{ position:"absolute", left:"30%", right:"30%", bottom:0, height:"14%", border:"1px solid #2e7d4f", borderBottom:"none" }} />
        {xi.players.map(pl => (
          <div key={pl.id} onClick={()=>setOpen(open===pl.id?null:pl.id)}
            style={{ position:"absolute", left:`${pl.x}%`, top:`${pl.y}%`, transform:"translate(-50%,-50%)",
              textAlign:"center", cursor:"pointer", width: mobile?58:84 }}>
            <div style={{ width: mobile?40:52, height: mobile?40:52, margin:"0 auto", borderRadius:"50%", background:POS_COLOR[pl.pos], display:"flex",
              alignItems:"center", justifyContent:"center", fontSize: mobile?11:13, fontWeight:800, color:"#fff",
              border: pl.is_captain ? "3px solid #fbbf24" : pl.is_vc ? "3px solid #cbd5e1" : "2px solid #ffffff55", position:"relative" }}>
              {pl.pts_balanced}
              {pl.is_captain && <span style={{ position:"absolute", top:-6, right:-6, width:18, height:18, fontSize:10, fontWeight:800, background:"#fbbf24", color:"#000", borderRadius:"50%", display:"flex", alignItems:"center", justifyContent:"center" }}>C</span>}
              {pl.is_vc && <span style={{ position:"absolute", top:-6, right:-6, width:18, height:18, fontSize:8, fontWeight:800, background:"#cbd5e1", color:"#000", borderRadius:"50%", display:"flex", alignItems:"center", justifyContent:"center" }}>VC</span>}
            </div>
            <div style={{ fontSize: mobile?9:12, color:"#fff", fontWeight:700, marginTop:3, textShadow:"0 1px 3px #000", maxWidth: mobile?56:80, marginLeft:"auto", marginRight:"auto", lineHeight:1.1, display:"-webkit-box", WebkitLineClamp:2, WebkitBoxOrient:"vertical", overflow:"hidden" }}>{pl.name}</div>
            {pl.mdOpp && <div style={{ fontSize: mobile?8:9, color:"#9fb4c9", textShadow:"0 1px 3px #000", marginTop:1 }}>vs {pl.mdOpp}</div>}
            {pl.is_captain && <div style={{ fontSize:10, color:"#f97316", fontWeight:700 }}>2× pts</div>}
            {pl.is_vc && <div style={{ fontSize:10, color:"#f97316" }}>2× if C DNP</div>}
          </div>
        ))}
      </div>}
      {!mobile && (
        <div style={{ width:"100%", maxWidth:560, margin:"4px auto 0", background:"#06210f", border:`2px solid #1e6b3a`, borderRadius:10, padding:"8px 10px" }}>
          <div style={{ fontSize:9, letterSpacing:2, color:"#7fa890", fontFamily:MONO, marginBottom:6 }}>BENCH (auto-sub order)</div>
          <div style={{ display:"flex", gap:8 }}>
            {(xi.bench||[]).map(b=>(
              <div key={b.id} onClick={()=>setOpen(open===b.id?null:b.id)} style={{ textAlign:"center", cursor:"pointer", flex:"1 1 0", minWidth:0 }}>
                <div style={{ width:40, height:40, margin:"0 auto", borderRadius:"50%", background:POS_COLOR[b.pos], display:"flex", alignItems:"center", justifyContent:"center", fontSize:11, fontWeight:800, color:"#fff", border:"2px solid #ffffff44" }}>{b.pts_balanced}</div>
                <div style={{ fontSize:10, color:"#fff", fontWeight:600, marginTop:2, whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis" }}>{b.name}</div>
                <div style={{ fontSize:9, color:"#7fa890" }}>{b.pos} · £{b.price}m</div>
              </div>
            ))}
          </div>
        </div>
      )}
      <div style={{ display:"grid", gridTemplateColumns: mobile ? "1fr" : "repeat(auto-fill,minmax(260px,1fr))", gap:10, marginTop:16 }}>
        {xi.players.map(pl => (
          <div key={pl.id} onClick={()=>setOpen(open===pl.id?null:pl.id)}
            style={{ background:CARD, border:`1px solid ${pl.is_captain?"#fbbf24":BORDER}`, borderRadius:8, padding:"10px 12px", cursor:"pointer" }}>
            <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center" }}>
              <span style={{ color:"#fff", fontWeight:700, fontSize:14 }}>{pl.name} {pl.is_captain && <span style={{color:"#fbbf24"}}>©</span>}
                {!allThree(pl.id) && <span style={{ fontSize:9, color:"#f97316", marginLeft:6, fontFamily:MONO }}>⇄ SHIFT</span>}</span>
              <span style={{ fontSize:12, color:POS_COLOR[pl.pos], fontFamily:MONO }}>{pl.pos}</span>
            </div>
            <div style={{ fontSize:11, color:DIM, margin:"4px 0" }}>{pl.team} · £{pl.price}m · {pl.pts_balanced} xPts · {pl.value} val</div>
            {showDesc && (() => {
              const why = `${gwLabel(md)} pick — ${Math.round(pl.mdWin*100)}% win vs ${pl.mdOpp}, ${pl.pts_balanced} xPts over ${spanLabel()}.`;
              const key = (pl.pos==="GK"||pl.pos==="DEF")
                ? `Clean sheet prob ${Math.round((pl.csP||0)*100)}% (model, not a win-odds proxy) → expected CS points`
                : `npxG/90 ${(pl.xGp90||0).toFixed(2)} → goal threat, scaled by the fixture's expected team goals`;
              const risk = pl.own>40 ? `⚠ ${pl.own}% owned — template, no mini-league edge`
                : pl.cardRisk==="high" ? "⚠ High card risk — avoid captaining"
                : (pl.startProb||1)<0.88 ? "⚠ Rotation risk — xMins below a nailed starter"
                : "✓ Low risk profile";
              return (
                <div style={{ marginTop:6, borderTop:`1px solid ${BORDER}`, paddingTop:6, fontSize:11, lineHeight:1.5 }}>
                  <div style={{ color:"#c8c8c8" }}>{why}</div>
                  <div style={{ color:"#94a3b8", marginTop:3 }}>{key}</div>
                  <div style={{ color: risk.startsWith("✓")?"#4ade80":"#ff8c42", marginTop:3 }}>{risk}</div>
                </div>
              );
            })()}
          </div>
        ))}
      </div>

      {/* BENCH */}
      <div style={{ marginTop:18 }}>
        <div style={{ fontSize:11, letterSpacing:2, color:DIM, marginBottom:8, fontFamily:MONO }}>BENCH — AUTO-SUB ORDER</div>
        <div style={{ display:"flex", gap:10, flexWrap: mobile?"nowrap":"wrap", overflowX: mobile?"auto":"visible", WebkitOverflowScrolling:"touch", paddingBottom: mobile?6:0 }}>
          {(xi.bench||[]).map(b=>(
            <div key={b.id} style={{ flex: mobile?"0 0 70%":"1 1 170px", background:CARD, border:`1px solid ${BORDER}`, borderRadius:8, padding:"10px 12px" }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center" }}>
                <span style={{ color:"#fff", fontWeight:700, fontSize:13 }}>
                  <span title={`Priority ${b.benchOrder} auto-sub — activates if a starter does not play`} style={{ background:"#1e293b", color:"#94a3b8", borderRadius:4, padding:"0 5px", fontSize:10, marginRight:5, fontFamily:MONO, cursor:"help" }}>{b.benchOrder}</span>
                  {b.name}</span>
                <span style={{ fontSize:11, color:POS_COLOR[b.pos], fontFamily:MONO }}>{b.pos}</span>
              </div>
              <div style={{ fontSize:11, color:DIM, margin:"4px 0" }}>£{b.price}m · Bench EV: {b.benchPts} pts</div>
              <div style={{ fontSize:11, color:"#94a3b8" }}>{b.benchReason}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ─── TAB: OPTIMAL SQUADS ─────────────────────────────────────────────────────────
// Squad builder (client-side). Optimises the STARTING XI's points and fills the 4 bench slots with the
// CHEAPEST valid players — so it never wastes budget stacking 8 premium attackers (only 7 can start) and
// it spends on a real starting keeper. 2/5/5/3, £100m, ≤3 per team; always returns a valid, complete 15.
function buildBalancedSquad(pool, scoreFn, spMin, opts = {}) {
  const r = optimiseSquad(pool, scoreFn, { spMin, ...opts });
  if (!r) {
    if (spMin || opts.candFilter) {
      return buildBalancedSquad(pool, scoreFn, spMin ? Math.max(0, spMin - 0.1) : 0, { ...opts, candFilter: null });
    }
    return null;
  }
  return { chosen: r.xi.concat(r.bench), starterIds: new Set(r.xi.map(p => p.id)),
           xiPts: r.xiPts, form: r.formation, cost: r.cost };
}
function buildOptimalSquads(pool) {
  if (!pool || !pool.length) return { squads: null, meta: {} };
  // Six strategies. Each is a different STRUCTURE — a different constraint set or a different
  // objective — not the same ranking with a different threshold. The old set had Safe and
  // Balanced returning identical squads, because pts_safe was pts_balanced x 0.72 and a
  // monotone transform cannot reorder anything. pts_safe and pts_diff are now the 15th and
  // 85th percentiles of the convolved horizon distribution, so they carry real information —
  // but over a five-gameweek TOTAL they still correlate with the mean at about 0.995 within
  // position, because a sum of five gameweeks is close to normal and its quantiles are close
  // to mean ± a constant. The tail information that does reorder is p_haul, the expected
  // COUNT of 10+ point gameweeks, which correlates with the mean at only 0.42 for keepers and
  // 0.86 for defenders. That is what the Psychopath objective now maximises.
  const X = p => p.pts_balanced || 0;
  const defs = {
    safe: {
      label: "Safe — Minutes Certainty",
      description: "Maximise points, but only over players the minutes model is confident in: 72+ projected minutes, and 90%+ to be a regular starter. Note the second condition is weaker than it sounds — it is P(3+ starts in six gameweeks), not P(starts this match). xMins is the binding one.",
      objective: "max XI Σ xPts  s.t.  xMins ≥ 72, P(regular) ≥ 0.90",
      score: X, sp: 0.90,
      opts: { candFilter: p => (p.xm90 || 0) >= 72, benchSpMin: 0.85, benchMinPts: 8 },
    },
    balanced: {
      label: "Balanced — Unconstrained Optimum",
      description: `The most projected points a legal £100m squad can produce over ${spanLabel()}, with nothing else asked of it. Every other strategy is a constraint on this one, so the gap tells you what that constraint costs.`,
      objective: "max XI Σ xPts",
      score: X, sp: 0.75,
    },
    stars: {
      label: "Stars & Scrubs — Premium Heavy",
      description: "At least three players at £9.0m+ in the XI, funded by bench fodder. The classic template bet: own the best assets outright and accept a thin bench.",
      objective: "max XI Σ xPts  s.t.  ≥3 starters at £9.0m+",
      score: X, sp: 0.70,
      opts: { minPriceCount: { price: 9.0, n: 3 }, benchMinPts: 0, benchSpMin: 0.5 },
    },
    spread: {
      label: "Spread — No Premiums",
      description: "Nobody above £8.0m. The opposite structural bet to Stars & Scrubs: eleven good players instead of three great ones and a bench you cannot start.",
      objective: "max XI Σ xPts  s.t.  price ≤ £8.0m",
      score: X, sp: 0.75,
      opts: { candFilter: p => p.price <= 8.0 },
    },
    diff: {
      label: "Differential — Off Template",
      description: "Nobody above 15% owned. Built to gain rank when it hits rather than to track the field, so it will look wrong most weeks by design.",
      objective: "max XI Σ xPts  s.t.  ownership < 15%",
      score: X, sp: 0.70,
      opts: { candFilter: p => p.own < 15, benchMinPts: 7 },
    },
    ceiling: {
      label: "Psychopath — Ceiling Chase",
      description: "Maximises the expected COUNT of 10+ point gameweeks instead of expected points. Different arithmetic, not a re-weighting: it reads the right tail of the convolved points distribution, so it buys the players most likely to actually haul rather than the ones with the highest average.",
      objective: "max XI Σ P(goal or assist)",
      score: p => (p.p_haul ?? p.model_haul ?? 0), sp: 0.70,
      opts: { benchMinPts: 0, benchSpMin: 0.5 },
    },
  };
  const squads = {}, meta = {};
  Object.entries(defs).forEach(([k, d]) => {
    const r = buildBalancedSquad(pool, d.score, d.sp, d.opts);
    if (!r) { squads[k] = []; meta[k] = { label: d.label, description: d.description, objective: d.objective }; return; }
    const sq = r.chosen.map(p => ({ id: p.id, name: p.name, pos: p.pos, price: p.price, pts: Math.round((p.pts_balanced || 0) * 10) / 10, own: p.own, start: r.starterIds.has(p.id) }));
    squads[k] = sq;
    const xi = sq.filter(p => p.start);
    const tot = xi.reduce((s, p) => s + p.pts, 0), bud = sq.reduce((s, p) => s + p.price, 0);
    const returns = r.chosen.filter(p => r.starterIds.has(p.id)).reduce((s, p) => s + (p.model_haul || 0), 0);
    const own = sq.length ? sq.reduce((s, p) => s + (p.own || 0), 0) / sq.length : 0;
    // the expensive players this objective decided not to buy — the answer to "where is X?"
    const inSquad = new Set(sq.map(p => p.id));
    const omitted = pool.filter(p => !inSquad.has(p.id) && p.price >= 8.0 && (p.startProb || 0) >= 0.7)
                        .sort((a, b) => (b.pts_balanced || 0) - (a.pts_balanced || 0)).slice(0, 3)
                        .map(p => ({ name: p.name, price: p.price, pts: Math.round((p.pts_balanced || 0) * 10) / 10, own: p.own }));
    meta[k] = { label: d.label, description: d.description + ` · ${r.form} · ${HORIZON}-gameweek xPts`, objective: d.objective, omitted,
      total_pts: Math.round(tot), budget: Math.round(bud * 10) / 10, avg_own: Math.round(own * 10) / 10,
      returns: Math.round(returns * 10) / 10,
      n_scout: sq.filter(p => (p.own || 0) < 5).length, template_overlap_pct: Math.round(sq.filter(p => (p.own || 0) > 20).length / (sq.length || 1) * 100) };
  });
  return { squads, meta };
}

function OptimalSquadsTab({ squads, meta, mobile }) {
  if (!squads) return <div style={{ color:DIM }}>No squad data loaded.</div>;
  return (
    <div style={{ display:"grid", gridTemplateColumns: mobile ? "1fr" : "repeat(auto-fit,minmax(250px,1fr))", gap:12 }}>
      {Object.entries(squads).map(([key, sq]) => {
        if (!sq) return null;
        const m = (meta && meta[key]) || {};
        return (
          <div key={key} style={{ background:CARD, border:`1px solid ${BORDER}`, borderRadius:10, padding:"12px 14px" }}>
            <div style={{ fontSize:14, fontWeight:800, color:"#fff", marginBottom:3, display:"flex", alignItems:"center", gap:6 }}>{key==="ceiling" && <img src="/img/makkauijau.png" alt="" className="mki-shake" style={{ height:24 }} />}{key==="safe" && <img src="/img/tucheliban.png" alt="tucheliban" title="tucheliban" className="mki-shake" style={{ height:28, width:28, borderRadius:"50%", objectFit:"cover" }} />}{m.label||key}</div>
            <div style={{ fontSize:11, color:"#94a3b8", marginBottom:6, lineHeight:1.45 }}>{m.description||""}</div>
            <div style={{ fontSize:mobile?11:10, color:"#475569", fontFamily:MONO, marginBottom:8 }}>{m.objective||""}</div>
            <div style={{ display:"flex", flexWrap:"wrap", gap:10, fontSize:11, color:DIM, marginBottom:10, borderBottom:`1px solid ${BORDER}`, paddingBottom:8 }}>
              <span><b style={{color:TEXT}}>{m.total_pts??"—"}</b> XI pts</span>
              <span><b style={{color:TEXT}}>£{m.budget??"—"}m</b></span>
              <span>own <b style={{color:TEXT}}>{m.avg_own??"—"}%</b></span>
              <span title={`Expected number of matches across the XI in which a player scores or assists, over ${spanLabel()}. The ceiling metric.`}>returns <b style={{color:"#4ade80"}}>{m.returns??"—"}</b></span>
              <span>template <b style={{color:TEXT}}>{m.template_overlap_pct??"—"}%</b></span>
            </div>
            {!!(m.omitted && m.omitted.length) && (
              <div style={{ fontSize:10, color:DIM, marginBottom:8, lineHeight:1.5 }}>
                <span style={{ letterSpacing:1, fontFamily:MONO }}>PASSED OVER </span>
                {m.omitted.map(o => (
                  <span key={o.name} title={`${o.name} projects ${o.pts} xPts over ${spanLabel()} at £${o.price}m — this objective found a better use of the money. ${o.own}% owned.`}
                    style={{ color:"#94a3b8", cursor:"help", marginRight:6 }}>
                    {o.name} <span style={{ color:"#475569" }}>£{o.price}m·{o.pts}</span>
                  </span>
                ))}
              </div>
            )}
            {["GK","DEF","MID","FWD"].map(pos => (
              <div key={pos} style={{ marginBottom:6 }}>
                <div style={{ fontSize:9, color:POS_COLOR[pos], letterSpacing:1, marginBottom:2 }}>{pos}</div>
                {sq.filter(p=>p.pos===pos).sort((a,b)=>(b.start?1:0)-(a.start?1:0)).map(p => (
                  <div key={p.id} style={{ display:"flex", justifyContent:"space-between", fontSize:11, padding:"2px 0", opacity:p.start===false?0.5:1 }}>
                    <span style={{ color:"#e2e8f0" }}>{p.name}{p.start===false && <span style={{ color:DIM, fontSize:9 }}> · bench</span>}</span>
                    <span style={{ color:DIM }}>£{p.price}m · {p.pts}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

// ─── TAB: TIERS ──────────────────────────────────────────────────────────────────
const BAND_CUT = { GK:[4.1,5.0], DEF:[4.4,5.5], MID:[6.4,8.5], FWD:[6.9,9.0] };  // [budgetMax, premiumMin]
const bandOf = (pos,pr) => { const c=BAND_CUT[pos]||[6.4,8.5]; return pr>=c[1]?"PREMIUM":pr<=c[0]?"BUDGET":"MID-RANGE"; };
const TIER_COLOR = { S:"#fbbf24", A:"#cbd5e1", B:"#d97706", C:"#64748b", D:"#475569" };

function TiersTab({ tiers, pool, riskMode, posFilter, setPosFilter, pureDiff, setPureDiff, mobile }) {
  const [tierTab, setTierTab] = useState("S");
  const [open, setOpen] = useState(null);
  if (!pool || !pool.length) return <div style={{ color:DIM }}>No data.</div>;
  const xptsOf = p => riskMode==="safe"?p.pts_safe : riskMode==="diff"?p.pts_diff : p.pts_balanced;
  const narr = {}; ["S","A","B"].forEach(t=>(tiers?.[t]||[]).forEach(n=>{narr[n.id]=n;}));
  const bestInBand = {};
  pool.forEach(p=>{ const k=p.pos+"|"+bandOf(p.pos,p.price); if(!bestInBand[k]||(p.tier_score||0)>bestInBand[k].ts) bestInBand[k]={id:p.id, ts:p.tier_score||0}; });
  const BANDS=["PREMIUM","MID-RANGE","BUDGET"], POSES=["GK","DEF","MID","FWD"];

  const card = (p) => {
    const band=bandOf(p.pos,p.price), n=narr[p.id]||{}, tc=TIER_COLOR[p.tier]||DIM;
    const isBest=bestInBand[p.pos+"|"+band]?.id===p.id;
    return (
      <div key={p.id} onClick={()=>setOpen(open===p.id?null:p.id)}
        style={{ background:CARD, border:`1.5px solid ${tc}`, borderRadius:10, padding:"11px 13px", cursor:"pointer", marginBottom:8, boxShadow:p.tier==="S"?"0 0 12px #fbbf2422":"none" }}>
        <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:4 }}>
          <span style={{ color:"#fff", fontWeight:700, fontSize:14 }}>{flagOf(p)} {p.name}</span>
          <span style={{ fontSize:12, color:tc, fontWeight:800 }} title={TIER_TIP[p.tier]}>{(p.tier_score||0).toFixed(0)}</span>
        </div>
        <div style={{ display:"flex", gap:5, alignItems:"center", marginBottom:6, flexWrap:"wrap" }}>
          <span style={{ fontSize:11, color:DIM }}>{p.team}</span>
          <span title={POS_TIP[p.pos]} style={{ fontSize:10, color:POS_COLOR[p.pos], border:`1px solid ${POS_COLOR[p.pos]}44`, padding:"0 5px", borderRadius:3, fontFamily:MONO, cursor:"help" }}>{p.pos}</span>
          <span style={{ fontSize:11, color:DIM }}>£{p.price}m · {band}</span>
          {isBest && <Badge bg="#3b2f0a" bd="#fbbf24" fg="#fbbf24" title="Highest tier score in this position + price band">BEST IN BAND</Badge>}
          {p.own<5 && <ScoutBadge/>}
          {p.mispricing_flag==="UNDERRATED" && <Badge bg="#16a34a22" bd="#22c55e88" fg="#4ade80" title={`Value edge: +${(p.intl_premium_score||0).toFixed(2)}σ points per £m`}>★ MODEL EDGE</Badge>}
          {p.roleShift && p.roleShift!=="SAME" && <Badge bg="#f9731618" bd="#f9731688" fg="#f97316" title={`Role shift: ${p.roleShiftNote||p.roleShift}`}>↑ ROLE SHIFT</Badge>}
          {p.aerial_threat && <Badge bg="#0ea5e918" bd="#38bdf888" fg="#38bdf8" title={`Aerial threat — wins ${p.aerial_won_p90??"?"} aerials/90 at ${p.aerial_won_pct??"?"}% (club, FBref)`}>🛩 AERIAL</Badge>}
        </div>
        <OwnBar pct={p.own}/>
        <div style={{ fontSize:12, color:TEXT, marginTop:6 }}>{xptsOf(p)?.toFixed(1)} xPts <span style={{color:DIM,fontSize:10}}>({riskMode})</span></div>
        <div style={{ fontSize:11, color:"#94a3b8", marginTop:4, fontStyle:"italic" }}>{n.one_line_verdict||n.headline||""}</div>
        {open===p.id && (
          <div style={{ marginTop:8, borderTop:`1px solid ${BORDER}`, paddingTop:8, fontSize:11, color:"#c8c8c8", lineHeight:1.6 }}>
            <div style={{ marginBottom:5 }}><b style={{color:TIER_COLOR[p.tier]}}>CEILING:</b> {n.ceiling_case||"—"}</div>
            <div style={{ marginBottom:5 }}><b style={{color:"#4ade80"}}>EDGE:</b> {n.differential_edge||"—"}</div>
            <div style={{ marginBottom:5, color:"#ff8c42" }}><b>RISK:</b> {n.floor_warning||"—"}</div>
            {p.captainSlot===3 && n.captain_verdict && <div style={{ color:"#fbbf24" }}>{n.captain_verdict}</div>}
          </div>
        )}
      </div>
    );
  };

  const tierPlayers = pool.filter(p=>p.tier===tierTab && (posFilter==="ALL"||p.pos===posFilter) && (!pureDiff||p.own<=15));
  return (
    <div>
      {/* BEST VALUE BY BAND */}
      <div style={{ fontSize:13, fontWeight:900, color:"#fff", letterSpacing:1, marginBottom:10 }}>BEST VALUE BY BAND</div>
      <div style={{ marginBottom:24 }}>
        {BANDS.map(b=>(
          <div key={b} style={{ marginBottom:12 }}>
            <div style={{ fontSize:11, fontWeight:800, color:"#f97316", letterSpacing:1, marginBottom:6 }}>{b}</div>
            <div style={{ display:"grid", gridTemplateColumns: mobile ? "repeat(2,1fr)" : "repeat(4,1fr)", gap:8 }}>
              {POSES.map(pos=>{
                const best=pool.filter(p=>p.pos===pos&&bandOf(p.pos,p.price)===b).sort((a,c)=>(c.tier_score||0)-(a.tier_score||0))[0];
                if(!best) return (
                  <div key={b+pos} style={{ background:CARD, border:`1px dashed ${BORDER}`, borderRadius:8, padding:"9px 11px", opacity:0.5 }}>
                    <div style={{ fontSize:9, color:DIM, letterSpacing:1 }}>BEST {b} {pos}</div>
                    <div style={{ fontSize:11, color:DIM, marginTop:6 }}>—</div>
                  </div>);
                const tc=TIER_COLOR[best.tier]||DIM; const n=narr[best.id]||{};
                return (
                  <div key={b+pos} style={{ background:CARD, border:`2px solid ${tc}`, borderRadius:8, padding:"9px 11px" }}>
                    <div style={{ fontSize:9, color:DIM, letterSpacing:1, marginBottom:3 }}>BEST {b} {pos}</div>
                    <div style={{ color:"#fff", fontWeight:700, fontSize:13 }}>{TEAM_FLAG[best.team]||best.nat||"🏳️"} {best.name}</div>
                    <div style={{ fontSize:11, color:DIM, marginTop:2 }}><b style={{color:tc}}>{best.tier}</b> · {xptsOf(best)?.toFixed(1)} xPts · £{best.price}m</div>
                    <div style={{ fontSize:10, color:"#94a3b8", marginTop:3, fontStyle:"italic" }}>{(n.one_line_verdict||n.headline||"").slice(0,70)}</div>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {/* tier tabs + filters */}
      <div style={{ display:"flex", gap:6, marginBottom:12, flexWrap:"wrap", alignItems:"center" }}>
        {["S","A","B"].map(t=>(
          <button key={t} className="tier-tab" onClick={()=>setTierTab(t)} style={{ padding:"7px 16px", borderRadius:6, fontFamily:"inherit", fontSize:13, fontWeight:tierTab===t?800:400, cursor:"pointer",
            border:`1px solid ${tierTab===t?TIER_COLOR[t]:BORDER}`, background:tierTab===t?`${TIER_COLOR[t]}18`:"transparent", color:tierTab===t?TIER_COLOR[t]:DIM }}>{t} TIER</button>
        ))}
        <span style={{ width:12 }} />
        {["ALL","FWD","MID","DEF","GK"].map(pos=>(
          <button key={pos} className="filter-btn" onClick={()=>setPosFilter(pos)} style={{ padding:"6px 11px", borderRadius:6, fontFamily:"inherit", fontSize:12, cursor:"pointer",
            border:`1px solid ${posFilter===pos?(POS_COLOR[pos]||"#f97316"):BORDER}`, background:posFilter===pos?`${(POS_COLOR[pos]||"#f97316")}18`:"transparent", color:posFilter===pos?(POS_COLOR[pos]||"#f97316"):DIM }}>{pos}</button>
        ))}
        <button onClick={()=>setPureDiff(v=>!v)} style={{ padding:"6px 11px", borderRadius:6, fontFamily:"inherit", fontSize:12, cursor:"pointer", marginLeft:"auto",
          border:`1px solid ${pureDiff?"#4ade80":BORDER}`, background:pureDiff?"#16a34a22":"transparent", color:pureDiff?"#4ade80":DIM }}>PURE DIFFERENTIALS</button>
      </div>

      {/* band grid (single column on mobile — bands become section headers) */}
      <div style={{ display:"grid", gridTemplateColumns: mobile ? "1fr" : "repeat(auto-fit,minmax(280px,1fr))", gap:14 }}>
        {BANDS.map(b=>(
          <div key={b}>
            <div style={{ fontSize:12, fontWeight:800, color:"#fff", letterSpacing:1, marginBottom:8, borderBottom:`2px solid ${BORDER}`, paddingBottom:4 }}>{b}</div>
            {POSES.map(pos=>{
              const grp=tierPlayers.filter(p=>p.pos===pos&&bandOf(p.pos,p.price)===b).sort((a,c)=>(c.tier_score||0)-(a.tier_score||0));
              if(!grp.length) return null;
              return (<div key={pos} style={{ marginBottom:6 }}>
                <div style={{ fontSize:9, color:POS_COLOR[pos], letterSpacing:1, marginBottom:4 }}>{pos}</div>
                {grp.map(card)}
              </div>);
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

// ─── TAB: CAUSAL (overperformance model + giant killers + historical scatter) ──
function CausalTab({ causal, players }) {
  if (!causal) return <div style={{ color:DIM }}>No causal analysis — run the R pipeline (09).</div>;
  const coefs = (causal.stage2_coefficients || []).filter(c => c.term !== "(Intercept)");
  const maxAbs = Math.max(...coefs.map(c => Math.abs(c.Estimate)), 1);
  const preds = causal.overperformance_predictions || [];
  const killers = preds.filter(t => t.giant_killer_flag);
  const overv = preds.filter(t => t.overvalued_flag);
  const hist = causal.historical || [];
  const teamPlayers = (tm) => players.filter(p => p.team === tm).map(p => p.name);
  // scatter scales
  const elos = hist.map(h => h.elo_entering); const eMin = Math.min(...elos, 1480), eMax = Math.max(...elos, 1990);
  const sx = e => 6 + ((e - eMin) / (eMax - eMin)) * 88;          // % x
  const sy = r => 92 - (r / 5) * 84;                              // % y (rounds 0-5)
  const notable = { "Iceland2016":1, "Morocco2022":1, "Germany2022":1, "Croatia2018":1, "Denmark2021":1, "Argentina2022":1 };

  return (
    <div>
      {/* SECTION 1 — coefficient plot */}
      <div style={{ marginBottom:8, fontSize:15, fontWeight:800, color:"#fff" }}>What Predicts Beating Expectations</div>
      <div style={{ fontSize:11, color:DIM, marginBottom:12 }}>
        Stage-2 causal predictors (controlling for team quality) · major tournaments 2016–2024 ·
        adj R² {causal.model_summary?.stage2_adj_r2}. <span style={{ color:"#ff8c42" }}>{causal.model_summary?.model_warning}</span>
      </div>
      <div style={{ background:CARD, border:`1px solid ${BORDER}`, borderRadius:10, padding:"14px 16px", marginBottom:24 }}>
        {coefs.map(c => {
          const pos = c.Estimate >= 0, w = (Math.abs(c.Estimate) / maxAbs) * 50;
          return (
            <div key={c.term} style={{ display:"flex", alignItems:"center", gap:10, marginBottom:8 }}>
              <div style={{ width:170, fontSize:11, color:"#c8c8c8", textAlign:"right" }}>{c.term.replace(/_/g," ")}</div>
              <div style={{ flex:1, display:"flex", alignItems:"center", position:"relative", height:18 }}>
                <div style={{ position:"absolute", left:"50%", top:0, bottom:0, width:1, background:BORDER }} />
                <div style={{ position:"absolute", left:pos?"50%":`${50-w}%`, width:`${w}%`, height:14,
                  background:pos?"#22c55e":"#ef4444", borderRadius:2 }} />
              </div>
              <div style={{ width:54, fontSize:11, color:pos?"#4ade80":"#ff6b6b", textAlign:"left" }}>
                {pos?"+":""}{c.Estimate.toFixed(2)}</div>
            </div>
          );
        })}
        <div style={{ fontSize:10, color:DIM, marginTop:6 }}>← hurts overperformance · helps overperformance →</div>
      </div>

      {/* SECTION 2 — giant killers vs overvalued */}
      <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fit,minmax(280px,1fr))", gap:16, marginBottom:24 }}>
        <div>
          <div style={{ fontSize:13, fontWeight:900, color:"#4ade80", letterSpacing:1, marginBottom:10 }}>🏔 GIANT KILLERS (iceland ≥ 4)</div>
          {killers.length===0 && <div style={{ color:DIM, fontSize:12 }}>None flagged.</div>}
          {killers.map(t => (
            <div key={t.team} style={{ background:CARD, border:"1px solid #22c55e55", borderRadius:8, padding:"10px 12px", marginBottom:8 }}>
              <div style={{ display:"flex", justifyContent:"space-between" }}>
                <span style={{ color:"#fff", fontWeight:700 }}>{t.team}</span>
                <span style={{ color:"#4ade80", fontSize:12 }}>iceland {t.iceland_score}/6 · +{t.overperformance_predicted} rounds</span>
              </div>
              <div style={{ fontSize:11, color:DIM, marginTop:4 }}>ELO {t.elo_entering} · expected {t.rounds_expected} rounds · {t.confidence} confidence</div>
              <div style={{ fontSize:11, color:"#94a3b8", marginTop:4 }}>Underpriced players: {teamPlayers(t.team).join(", ")||"—"}</div>
            </div>
          ))}
        </div>
        <div>
          <div style={{ fontSize:13, fontWeight:900, color:"#ff8c42", letterSpacing:1, marginBottom:10 }}>⚠ OVERVALUED (germany 2022 print)</div>
          {overv.length===0 && <div style={{ color:DIM, fontSize:12 }}>None flagged.</div>}
          {overv.map(t => (
            <div key={t.team} style={{ background:CARD, border:"1px solid #ff8c4255", borderRadius:8, padding:"10px 12px", marginBottom:8 }}>
              <div style={{ display:"flex", justifyContent:"space-between" }}>
                <span style={{ color:"#fff", fontWeight:700 }}>{t.team}</span>
                <span style={{ color:"#ff8c42", fontSize:12 }}>{t.overperformance_predicted} rounds</span>
              </div>
              <div style={{ fontSize:11, color:DIM, marginTop:4 }}>ELO {t.elo_entering} · dispersed squad, low cohesion</div>
              <div style={{ fontSize:11, color:"#94a3b8", marginTop:4 }}>Premium risk: {teamPlayers(t.team).join(", ")||"—"}</div>
            </div>
          ))}
        </div>
      </div>

      {/* SECTION 3 — historical scatter */}
      <div style={{ fontSize:13, fontWeight:800, color:"#fff", marginBottom:4 }}>The Iceland Test — Historical Overperformers</div>
      <div style={{ fontSize:11, color:DIM, marginBottom:10 }}>ELO entering (x) vs rounds reached (y) · green = beat expectation, red = fell short · 2016–2024</div>
      <div style={{ position:"relative", width:"100%", maxWidth:640, height:300, background:CARD, border:`1px solid ${BORDER}`, borderRadius:10 }}>
        {[0,1,2,3,4,5].map(r => (
          <div key={r} style={{ position:"absolute", left:0, right:0, top:`${sy(r)}%`, borderTop:`1px dashed ${BORDER}55`, fontSize:9, color:DIM }}>
            <span style={{ position:"absolute", left:2, top:-6 }}>{["Grp","R16","QF","SF","Fin","Win"][r]}</span></div>
        ))}
        {hist.map((h,i) => {
          const key = h.team + h.year, label = notable[key];
          const c = h.overperformance > 0.3 ? "#22c55e" : h.overperformance < -0.3 ? "#ef4444" : "#94a3b8";
          const sz = 6 + Math.min(Math.abs(h.overperformance) * 5, 12);
          return (
            <div key={i} title={`${h.team} ${h.year}: reached ${h.rounds_reached}, expected ${h.rounds_expected} (${h.overperformance>0?"+":""}${h.overperformance})`}
              style={{ position:"absolute", left:`${sx(h.elo_entering)}%`, top:`${sy(h.rounds_reached)}%`,
                transform:"translate(-50%,-50%)", width:sz, height:sz, borderRadius:"50%", background:c,
                border: label?"2px solid #fff":"none" }}>
              {label && <span style={{ position:"absolute", left:sz+2, top:-4, fontSize:9, color:"#fff", whiteSpace:"nowrap" }}>{h.team} {String(h.year).slice(2)}</span>}
            </div>
          );
        })}
      </div>
      <div style={{ fontSize:10, color:"#475569", marginTop:8 }}>
        Iceland/Germany fingerprints are heuristic pattern-matching, not model output. 2026 composition features are estimated.
        Closest 2026 "Iceland": <b style={{color:"#4ade80"}}>{causal.iceland_2016_analysis?.closest_2026_match}</b>.
      </div>
    </div>
  );
}

// ─── TAB: LINEUPS (Change 8 — reads pre-fetched public/data/lineups.json) ──────
const LU_GROUPS = {A:["Mexico","South Korea","South Africa","Czech Republic"],B:["Canada","Switzerland","Qatar","Bosnia and Herzegovina"],C:["Brazil","Morocco","Scotland","Haiti"],D:["United States","Paraguay","Australia","Turkey"],E:["Germany","Curacao","Ivory Coast","Ecuador"],F:["Netherlands","Japan","Sweden","Tunisia"],G:["Belgium","Egypt","Iran","New Zealand"],H:["Spain","Cape Verde","Saudi Arabia","Uruguay"],I:["France","Senegal","Iraq","Norway"],J:["Argentina","Algeria","Austria","Jordan"],K:["Portugal","DR Congo","Uzbekistan","Colombia"],L:["England","Croatia","Ghana","Panama"]};
const LU_CONF = {UEFA:["Spain","France","England","Germany","Portugal","Netherlands","Belgium","Croatia","Switzerland","Austria","Norway","Scotland","Sweden","Czech Republic","Bosnia and Herzegovina","Turkey"],CONMEBOL:["Brazil","Argentina","Uruguay","Colombia","Ecuador","Paraguay"],CAF:["Morocco","Senegal","Egypt","Algeria","Tunisia","Ivory Coast","South Africa","DR Congo","Cape Verde","Ghana"],AFC:["Japan","South Korea","Iran","Saudi Arabia","Qatar","Australia","Iraq","Uzbekistan","Jordan"],CONCACAF:["Mexico","United States","Canada","Panama","Haiti","Curacao"],OFC:["New Zealand"]};
const LU_GROUP_OF = {}; Object.entries(LU_GROUPS).forEach(([g,ts])=>ts.forEach(t=>LU_GROUP_OF[t]=g));
// pitch layout: each slot → a vertical row + a left-right order. Players in the same row are
// spread horizontally (so a double pivot sits side-by-side, two strikers sit central, LB/RB on
// the correct flanks, and CAM sits on its own row ABOVE the CM/CDM line).
const PITCH_ROW_Y = { GK:88, DEF:70, MID:50, AM:34, FWD:18 };
const SLOT_ROW = { GK:"GK",
  LB:"DEF",LWB:"DEF",LCB:"DEF",CB:"DEF",RCB:"DEF",RB:"DEF",RWB:"DEF",
  CDM:"MID",LDM:"MID",RDM:"MID",LM:"MID",LCM:"MID",CM:"MID",RCM:"MID",RM:"MID",
  CAM:"AM",LAM:"AM",RAM:"AM",
  LW:"FWD",LF:"FWD",ST:"FWD",CF:"FWD",RF:"FWD",RW:"FWD" };
const SLOT_ORDER = { GK:50,
  LB:10,LWB:6,LCB:34,CB:50,RCB:66,RB:90,RWB:94,
  LDM:36,CDM:50,RDM:64, LM:12,LCM:36,CM:50,RCM:64,RM:88,
  LAM:30,CAM:50,RAM:70, LW:14,LF:36,ST:50,CF:50,RF:64,RW:86 };
const POS_ROW = { GK:"GK", DEF:"DEF", MID:"MID", FWD:"FWD" };
const luNorm = s => (s||"").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g,"").replace(/[^a-z ]/g," ").trim();
const luStatusColor = (status, pos) => status==="DOUBT" ? "#eab308" : status==="OUT" ? "#475569"
  : status==="PROBABLE" ? (POS_COLOR[pos]||"#888")+"aa" : (POS_COLOR[pos]||"#888");

function LineupReview({ L }) {
  const [open, setOpen] = useState(false);
  const conf = L.confidence, rev = L.review || {};
  const nCorr = (rev.errors_found || []).length;
  let b;
  if (conf === "SEED_DATA" || conf === "AI_PREDICTED") b = { txt:"🤖 AI predicted lineup — based on squad knowledge", bg:"#0a1322", bd:BORDER, fg:"#60a5fa" };
  else if (conf === "UNREVIEWED") b = { txt:"🔍 Unreviewed prediction", bg:"#1e293b", bd:"#334155", fg:"#94a3b8" };
  else if (conf === "LOW") b = { txt:"⚠️ Low confidence — verify independently", bg:"#3a1e00", bd:"#b45309", fg:"#fb923c" };
  else if (conf === "MEDIUM" || nCorr > 0) b = { txt:`⚠️ Reviewed — ${nCorr} correction${nCorr === 1 ? "" : "s"} applied`, bg:"#3d2a00", bd:"#a16207", fg:"#eab308" };
  else if (conf === "HIGH") b = { txt:"✅ Reviewed — high confidence", bg:"#052e16", bd:"#15803d", fg:"#4ade80" };
  else b = { txt:`🔍 ${conf || "Unreviewed"}`, bg:"#1e293b", bd:"#334155", fg:"#94a3b8" };
  const details = rev.reviewer_note || nCorr > 0;
  return (
    <div style={{ marginTop:6 }}>
      <span style={{ display:"inline-block", fontSize:11, fontWeight:600, background:b.bg, border:`1px solid ${b.bd}`, color:b.fg, borderRadius:6, padding:"3px 9px" }}>{b.txt}</span>
      {details && <span onClick={()=>setOpen(o=>!o)} style={{ marginLeft:8, fontSize:11, color:DIM, cursor:"pointer" }}>Show review details {open?"↑":"↓"}</span>}
      {open && details && (
        <div style={{ marginTop:6, background:BG, border:`1px solid ${BORDER}`, borderRadius:8, padding:"8px 11px", fontSize:11, color:"#c8c8c8", lineHeight:1.5 }}>
          {rev.reviewer_note && <div style={{ marginBottom: nCorr ? 6 : 0 }}><b style={{ color:DIM }}>Reviewer:</b> {rev.reviewer_note}</div>}
          {(rev.errors_found || []).map((e,i)=>(
            <div key={i} style={{ color:"#ff8c42", marginBottom:3 }}>• <b>{e.type}</b>{e.player_affected ? ` (${e.player_affected})` : ""} — {e.description}{e.correction ? ` → ${e.correction}` : ""}</div>
          ))}
        </div>
      )}
    </div>
  );
}

function FullSquad({ players }) {
  const [open, setOpen] = useState(false);
  if (!players || !players.length) return null;
  return (
    <div style={{ marginTop:10 }}>
      <span onClick={()=>setOpen(o=>!o)} style={{ fontSize:11, color:DIM, cursor:"pointer" }}>{open ? "− Hide full squad" : `+ Show full squad (${players.length} players)`}</span>
      {open && <div style={{ display:"flex", gap:6, flexWrap:"wrap", marginTop:6 }}>
        {players.map((p,i)=><span key={i} style={{ fontSize:11, background:BG, border:`1px solid ${BORDER}`, borderRadius:14, padding:"3px 9px", color:"#cbd5e1" }}>{p.name} <span style={{ color:DIM }}>{p.slot || p.position}</span></span>)}
      </div>}
    </div>
  );
}

function LineupsTab({ lineups, pool, goToPlayer, mobile, narrow, sel, setSel, cmp, setCmp }) {
  const [compareMode, setCompareMode] = useState(false);
  if (!lineups) return <div style={{ color:DIM }}>Loading lineups… (run <code>npm run fetch-lineups</code> to populate)</div>;
  const teamsData = lineups.teams || {};
  const matchPool = (nm, team) => {
    const toks = new Set(luNorm(nm).split(" ").filter(t=>t.length>1));
    return pool.filter(p=>p.team===team).map(p=>({p, s:luNorm(p.name).split(" ").filter(t=>toks.has(t)).length}))
      .filter(x=>x.s>0).sort((a,b)=>b.s-a.s)[0]?.p;
  };

  const renderLineup = (team) => {
    const L = teamsData[team];
    if (!L) return <div style={{ color:DIM, padding:12 }}>No lineup fetched for {team}. Run <code>npm run fetch-lineups</code>.</div>;
    const picks = (L.players||[]).map(pl=>({pl, m:matchPool(pl.name, team)})).filter(x=>x.m)
      .map(x=>({...x.pl, m:x.m})).sort((a,b)=>(b.m.pts_balanced||0)-(a.m.pts_balanced||0));
    return (
      <div style={{ background:CARD, border:`1px solid ${BORDER}`, borderRadius:10, padding:"14px 16px", marginTop:8 }}>
        <div style={{ display:"flex", justifyContent:"space-between", flexWrap:"wrap", gap:8 }}>
          <div style={{ fontSize:16, fontWeight:800, color:"#fff" }}>{L.flag} {L.team} <span style={{ fontSize:12, color:DIM, fontWeight:400 }}>{L.formation} · {L.manager}</span></div>
        </div>
        <LineupReview L={L} />
        <div style={{ fontSize:10, color: L.news_items_used>0?"#60a5fa":DIM, marginTop:4 }}>
          {L.news_items_used>0 ? `📰 ${L.news_items_used} news item${L.news_items_used===1?"":"s"} used as context` : "ℹ No recent news context available"}
        </div>
        <div style={{ display:"grid", gridTemplateColumns: mobile ? "1fr" : "minmax(220px,1fr) minmax(220px,1.2fr)", gap:14, marginTop:10 }}>
          {/* pitch — hidden on very narrow screens (<480); positions computed per line with ≥18% x spacing */}
          {!narrow && <div style={{ position:"relative", aspectRatio:"3/4", maxWidth:"100%", background:"linear-gradient(#0a3d1f,#072d17)", border:"2px solid #1e6b3a", borderRadius:10 }}>
            <div style={{ position:"absolute", top:"50%", left:0, right:0, height:1, background:"#2e7d4f" }} />
            {(() => {
              const players = L.players || [];
              // group players into vertical rows (GK/DEF/MID/AM/FWD), order each row left→right by slot,
              // then spread evenly so nothing stacks: double pivots sit side-by-side, CAM sits above the
              // CM/CDM line, two strikers sit central, full-backs hug the flanks.
              const rows = {};
              players.forEach(pl => { const r = SLOT_ROW[pl.slot] || POS_ROW[pl.position] || "MID"; (rows[r] = rows[r] || []).push(pl); });
              const positioned = [];
              Object.entries(rows).forEach(([r, arr]) => {
                arr.sort((a, b) => (SLOT_ORDER[a.slot] ?? 50) - (SLOT_ORDER[b.slot] ?? 50));
                const n = arr.length, step = n > 1 ? Math.min(22, 76 / (n - 1)) : 0;
                arr.forEach((pl, i) => positioned.push({ pl, x: n === 1 ? (SLOT_ORDER[pl.slot] ?? 50) : 50 + (i - (n - 1) / 2) * step, y: PITCH_ROW_Y[r] }));
              });
              return positioned.map(({pl,x,y},i)=>(
                <div key={i} title={pl.doubt_reason||pl.status} style={{ position:"absolute", left:`${x}%`, top:`${y}%`, transform:"translate(-50%,-50%)", textAlign:"center", width:64 }}>
                  <div style={{ width:52, height:52, margin:"0 auto", borderRadius:"50%", background:luStatusColor(pl.status,pl.position), border:"2px solid #ffffff55", display:"flex", alignItems:"center", justifyContent:"center", fontSize:11, color:"#06121f", fontWeight:800 }}>
                    {pl.status==="DOUBT"?"⚠":pl.status==="OUT"?"✕":pl.slot}
                  </div>
                  <div style={{ fontSize:11, color:"#fff", fontWeight:700, marginTop:3, textShadow:"0 1px 3px #000", lineHeight:1.1, display:"-webkit-box", WebkitLineClamp:2, WebkitBoxOrient:"vertical", overflow:"hidden" }}>{pl.name}</div>
                </div>
              ));
            })()}
          </div>}
          {/* list — name prominent, slot/status/price below (ISSUE 3) */}
          <div>
            {(L.players||[]).map((pl,i)=>{ const m=matchPool(pl.name,team);
              return (<div key={i} style={{ display:"flex", gap:8, padding:"7px 0", borderBottom:`1px solid ${BORDER}33`, alignItems:"flex-start" }}>
                <span style={{ width:18, flex:"0 0 auto", color:DIM, fontFamily:MONO, fontSize:12, paddingTop:1 }}>{i+1}</span>
                <div style={{ flex:"1 1 auto", minWidth:0 }}>
                  <div style={{ fontSize:14, fontWeight:700, color:"#fff", whiteSpace: mobile?"nowrap":"normal", overflow:"hidden", textOverflow:"ellipsis" }}>{pl.name}
                    {m && !mobile && <span onClick={(e)=>{e.stopPropagation();goToPlayer(m.name);}} style={{ marginLeft:6, fontSize:9, color:"#f97316", cursor:"pointer", border:"1px solid #f9731655", borderRadius:3, padding:"0 4px", whiteSpace:"nowrap" }}>VIEW →</span>}
                  </div>
                  <div style={{ display:"flex", gap:6, alignItems:"center", flexWrap:"wrap", marginTop:2 }}>
                    <span style={{ fontSize:10, color:POS_COLOR[pl.position], fontFamily:MONO }}>{pl.slot}</span>
                    <Badge bg={pl.status==="CERTAIN"?"#16a34a22":pl.status==="DOUBT"?"#3d2a00":"#1e293b"} bd={pl.status==="CERTAIN"?"#22c55e88":pl.status==="DOUBT"?"#eab30888":"#334155"} fg={pl.status==="CERTAIN"?"#4ade80":pl.status==="DOUBT"?"#eab308":"#94a3b8"}>{pl.status}</Badge>
                    {m && <span style={{ fontSize:10, color:DIM }}>£{m.price}m · {m.pts_balanced} xPts · {m.own}%</span>}
                    {m && mobile && <span onClick={(e)=>{e.stopPropagation();goToPlayer(m.name);}} style={{ fontSize:13, color:"#f97316", cursor:"pointer" }}>→</span>}
                  </div>
                  {pl.doubt_reason && <div style={{ fontSize:10, color:"#ff6b6b", marginTop:2 }}>{pl.doubt_reason}</div>}
                </div>
              </div>);
            })}
          </div>
        </div>
        {(L.key_absences||[]).length>0 && <div style={{ marginTop:10 }}>
          <div style={{ fontSize:9, letterSpacing:2, color:DIM, marginBottom:4 }}>KEY ABSENCES</div>
          <div style={{ display:"flex", gap:6, flexWrap:"wrap" }}>{L.key_absences.map((a,i)=><span key={i} style={{ fontSize:11, color:"#ff8c42", background:"#3d0d0d", border:"1px solid #5a0000", borderRadius:6, padding:"3px 8px" }}>{a}</span>)}</div>
        </div>}
        {L.tactical_note && <div style={{ fontSize:12, color:"#c8c8c8", marginTop:10 }}><b style={{color:DIM}}>Tactical:</b> {L.tactical_note}</div>}
        {L.fantasy_note && <div style={{ fontSize:12, color:"#4ade80", marginTop:4 }}><b style={{color:DIM}}>Fantasy:</b> {L.fantasy_note}</div>}
        {(L.bench||[]).length>0 && <div style={{ marginTop:12 }}>
          <div style={{ fontSize:9, letterSpacing:2, color:DIM, marginBottom:6 }}>BENCH</div>
          <div style={{ display:"flex", gap:8, flexWrap: mobile?"nowrap":"wrap", overflowX: mobile?"auto":"visible", paddingBottom: mobile?6:0 }}>
            {L.bench.map((bp,i)=>(
              <div key={i} style={{ flex: mobile?"0 0 58%":"0 0 auto", background:BG, border:`1px solid ${BORDER}`, borderRadius:8, padding:"7px 10px", minWidth:120 }}>
                <div style={{ color:"#fff", fontWeight:700, fontSize:12 }}>{bp.name}</div>
                <div style={{ fontSize:10, color:DIM, marginTop:1 }}><span style={{ color:POS_COLOR[bp.position], fontFamily:MONO }}>{bp.slot}</span> · {bp.status}</div>
              </div>
            ))}
          </div>
        </div>}
        {(() => {
          const seen = new Set([...(L.players||[]), ...(L.bench||[])].map(p=>luNorm(p.name)));
          const extras = (L.squad||[]).filter(p=>!seen.has(luNorm(p.name)));
          return <FullSquad players={extras} />;
        })()}
        {picks.length>0 && <div style={{ marginTop:12, borderTop:`1px solid ${BORDER}`, paddingTop:10 }}>
          <div style={{ fontSize:11, letterSpacing:1, color:"#f97316", fontWeight:700, marginBottom:8 }}>⭐ FANTASY PICKS FROM THIS XI</div>
          <div style={{ display:"flex", gap:8, flexWrap:"wrap" }}>{picks.map(x=>(
            <div key={x.m.id} onClick={()=>goToPlayer(x.m.name)} style={{ background:BG, border:`1px solid ${BORDER}`, borderRadius:8, padding:"7px 10px", cursor:"pointer", minWidth:130 }}>
              <div style={{ color:"#fff", fontWeight:700, fontSize:12 }}>{x.m.name} <span style={{ fontSize:10, color:POS_COLOR[x.m.pos] }}>{x.m.pos}</span></div>
              <div style={{ fontSize:11, color:DIM }}>£{x.m.price}m · {x.m.pts_balanced} xPts · {x.m.own}% {x.m.tier&&<b style={{color:TIER_COLOR[x.m.tier]}}>· {x.m.tier}</b>}</div>
            </div>))}</div>
        </div>}
        <div style={{ marginTop:12, fontSize:10, color:DIM, fontStyle:"italic" }}>🤖 AI predicted lineup based on squad knowledge · Verify against official team announcements</div>
      </div>
    );
  };

  const QUICK = [["Spain","🇪🇸","ESP"],["France","🇫🇷","FRA"],["Brazil","🇧🇷","BRA"],["Argentina","🇦🇷","ARG"],["England","🏴󠁧󠁢󠁥󠁮󠁧󠁿","ENG"],["Germany","🇩🇪","GER"],["Portugal","🇵🇹","POR"],["Morocco","🇲🇦","MAR"]];
  const selectStyle = { width:"100%", background:"#0d1829", border:`1px solid ${BORDER}`, color:"#e2e8f0", padding:"10px 36px 10px 14px", borderRadius:8, fontFamily:SANS, fontSize:14, minHeight:44, appearance:"none", WebkitAppearance:"none", MozAppearance:"none", cursor:"pointer", outline:"none" };
  const teamSelect = (value, onChange, placeholder) => (
    <div style={{ position:"relative", width: mobile?"100%":400, maxWidth:"100%" }}>
      <select value={value||""} onChange={e=>onChange(e.target.value||null)} style={selectStyle}>
        <option value="">{placeholder}</option>
        {Object.entries(LU_CONF).map(([conf,ts])=>(
          <optgroup key={conf} label={`── ${conf} (${ts.length}) ──`}>
            {ts.map(t=><option key={t} value={t}>{(teamsData[t]?.flag?teamsData[t].flag+" ":"")}{t}</option>)}
          </optgroup>
        ))}
      </select>
      <span style={{ position:"absolute", right:14, top:"50%", transform:"translateY(-50%)", color:"#f97316", pointerEvents:"none", fontSize:11 }}>▼</span>
    </div>
  );
  const statusFor = (t) => {
    if (!t) return null;
    const L = teamsData[t];
    if (!L) return { txt:"○ Not yet fetched", c:DIM };
    if (L.confidence==="SEED_DATA") return { txt:"🤖 AI predicted lineup — based on squad knowledge", c:"#60a5fa" };
    return { txt:"🤖 AI predicted · updated manually before each gameweek", c:"#60a5fa" };
  };
  const status = statusFor(sel);

  return (
    <div>
      <div style={{ marginBottom:4, fontSize:16, fontWeight:800, color:"#fff" }}>📋 Predicted Lineups — WC2026</div>
      <div style={{ fontSize:11, color:DIM, marginBottom:2 }}>AI squad-knowledge based · Updated manually before each gameweek</div>
      <div style={{ fontSize:11, color:"#475569", marginBottom:12 }}>Last updated: {lineups.generated_at}</div>

      {/* prominent AI disclaimer (always shown) */}
      <div style={{ background:"#1e1010", border:"1px solid #7f1d1d", color:"#fca5a5", borderRadius:10, padding:"12px 14px", marginBottom:14, fontSize:12, lineHeight:1.55 }}>
        <div style={{ fontWeight:800, marginBottom:4 }}>🤖 AI-Predicted Lineups — Powered by Claude AI</div>
        These lineups are generated by artificial intelligence based on squad knowledge and training data. They are NOT scraped from official sources and may contain errors, outdated information, or hallucinations.
        <div style={{ marginTop:6 }}>Always verify against official team announcements before making fantasy decisions. Take with a heap of salt.</div>
        <div style={{ marginTop:8, color:"#86efac", fontSize:11, lineHeight:1.6 }}>
          <div>✓ Confirmed FIFA WC 2026 squad lists (sourced from Wikipedia)</div>
          <div>✓ Latest injury/lineup news (from AI news feed)</div>
          <div>✓ AI tactical knowledge of each team's system</div>
        </div>
      </div>

      {/* selector row */}
      <div style={{ display:"flex", gap:10, flexWrap:"wrap", alignItems:"center", marginBottom:8 }}>
        {teamSelect(sel, setSel, "🔍 Select a team…")}
        <button onClick={()=>setCompareMode(v=>!v)} style={{ minHeight:44, padding:"9px 14px", borderRadius:8, fontFamily:"inherit", fontSize:13, cursor:"pointer", border:`1px solid ${compareMode?"#f97316":BORDER}`, background:compareMode?"#f9731618":"transparent", color:compareMode?"#f97316":DIM }}>⇄ COMPARE</button>
        <button onClick={()=>alert("To refresh lineups, run:  npm run fetch-lineups\nor trigger the 'Update Predicted Lineups' GitHub Action.")} style={{ minHeight:44, padding:"9px 14px", borderRadius:8, fontFamily:"inherit", fontSize:13, cursor:"pointer", border:`1px solid ${BORDER}`, background:"transparent", color:DIM }}>↻ REFRESH</button>
        {status && <span style={{ fontSize:11, color:status.c }}>{status.txt}</span>}
      </div>

      {/* quick picks (desktop) */}
      {!mobile && (
        <div style={{ display:"flex", gap:6, flexWrap:"wrap", alignItems:"center", marginBottom:12 }}>
          <span style={{ fontSize:10, letterSpacing:1, color:DIM, marginRight:2 }}>QUICK PICK</span>
          {QUICK.map(([team,flag,code])=>(
            <button key={code} onClick={()=>setSel(team)} style={{ display:"inline-flex", alignItems:"center", gap:5, minHeight:36, padding:"5px 10px", borderRadius:20, border:`1px solid ${sel===team?"#f97316":BORDER}`, background:sel===team?"#f9731618":CARD, color:sel===team?"#f97316":"#cbd5e1", cursor:"pointer", fontFamily:"inherit", fontSize:12 }}>{flag} {code}</button>
          ))}
        </div>
      )}

      {/* compare second selector */}
      {compareMode && (
        <div style={{ marginBottom:12 }}>
          <div style={{ fontSize:10, letterSpacing:1, color:DIM, marginBottom:4 }}>COMPARE WITH</div>
          {teamSelect(cmp, setCmp, "🔍 Compare with…")}
        </div>
      )}

      {/* lineups */}
      {compareMode ? (
        <div style={{ display:"grid", gridTemplateColumns: mobile?"1fr":"repeat(auto-fit,minmax(300px,1fr))", gap:12 }}>
          {sel ? renderLineup(sel) : <div style={{ color:DIM, padding:12 }}>Select a team above.</div>}
          {cmp ? renderLineup(cmp) : <div style={{ color:DIM, padding:12, alignSelf:"center" }}>Pick a second team to compare…</div>}
        </div>
      ) : (sel ? renderLineup(sel) : <div style={{ color:DIM, padding:"24px 12px", textAlign:"center" }}>Select a team to view its predicted XI.</div>)}
    </div>
  );
}

// ─── TAB: METHOD (static methodology explainer) ───────────────────────────────
const OR = "#f97316";
function MtCollapse({ title, sub, children, open: defOpen=false }) {
  const [open, setOpen] = useState(defOpen);
  return (
    <div style={{ border:`1px solid ${BORDER}`, borderRadius:8, marginBottom:8, background:CARD, overflow:"hidden" }}>
      <div onClick={()=>setOpen(o=>!o)} style={{ display:"flex", alignItems:"center", gap:8, padding:"11px 14px", cursor:"pointer" }}>
        <span style={{ color:OR, fontSize:11, width:10 }}>{open?"▾":"▸"}</span>
        <span style={{ fontWeight:700, color:"#fff", fontSize:13.5 }}>{title}</span>
        {sub && <span style={{ fontSize:11, color:DIM }}>· {sub}</span>}
      </div>
      {open && <div style={{ padding:"0 16px 14px 32px", fontSize:13, lineHeight:1.6, color:"#cbd5e1" }}>{children}</div>}
    </div>
  );
}
const MtFormula = ({ children }) => (
  <div style={{ background:"#0a1322", border:`1px solid ${BORDER}`, borderLeft:`3px solid ${OR}`, borderRadius:6, padding:"10px 14px", margin:"10px 0", fontFamily:MONO, fontSize:12.5, color:"#e2e8f0", whiteSpace:"pre-wrap", lineHeight:1.7 }}>{children}</div>
);
const MtH = ({ children }) => <div style={{ fontSize:18, fontWeight:800, color:"#fff", margin:"30px 0 4px" }}>{children}</div>;
const MtO = ({ children }) => <span style={{ color:OR, fontWeight:700, fontFamily:MONO }}>{children}</span>;
const MtNote = ({ children }) => <div style={{ background:"#1a1206", border:"1px solid #3d2a00", borderRadius:6, padding:"9px 12px", margin:"8px 0", fontSize:12, color:"#d4a574", fontStyle:"italic" }}>⚠ {children}</div>;
const MtTable = ({ head, rows }) => (
  <div style={{ overflowX:"auto", margin:"10px 0" }}>
    <table style={{ borderCollapse:"collapse", fontSize:12, width:"100%" }}>
      <thead><tr>{head.map((h,i)=><th key={i} style={{ textAlign:"left", padding:"6px 10px", color:DIM, borderBottom:`1px solid ${BORDER}`, fontWeight:600, whiteSpace:"nowrap" }}>{h}</th>)}</tr></thead>
      <tbody>{rows.map((r,i)=><tr key={i}>{r.map((c,j)=><td key={j} style={{ padding:"5px 10px", borderBottom:`1px solid ${BORDER}44`, color: j===r.length-1&&typeof c==="string"&&c.includes("✓")?"#4ade80":"#cbd5e1" }}>{c}</td>)}</tr>)}</tbody>
    </table>
  </div>
);

function MethodTab({ analytics }) {
  return (
    <div style={{ maxWidth:800, margin:"0 auto", fontFamily:SANS }}>
      <div style={{ background:CARD, borderLeft:`4px solid ${OR}`, borderRadius:8, padding:"16px 18px", marginBottom:14 }}>
        <div style={{ fontSize:10, letterSpacing:3, color:OR, marginBottom:8, fontFamily:MONO }}>TL;DR</div>
        <div style={{ fontSize:14.5, lineHeight:1.65, color:"#e2e8f0" }}>
          FPL SCOUT builds expected points from the ground up. It does not regress on FPL points — it models each scoring event's probability and sums them, so the output is a distribution rather than a single number. <b style={{ color:"#fff" }}>Every number has a source. Every pick has a reason.</b>
          <div style={{ marginTop:10, fontSize:12.5, color:"#94a3b8" }}>Current scope: xPts covers <b style={{color:"#fff"}}>{spanLabel()}</b>, so every player is compared over the same {HORIZON} fixtures. Fixture difficulty is not a rating — it is a parameter inside a fitted goal model. Expected minutes come from a model validated out of sample at <b style={{color:"#fff"}}>AUC 0.856</b>.</div>
        </div>
        <div style={{ display:"flex", gap:8, marginTop:14, flexWrap:"wrap" }}>
          {["Dixon-Coles goal model","fitted expected minutes","full points distribution"].map(t=>(
            <span key={t} style={{ background:"#0a1322", border:`1px solid ${BORDER}`, borderRadius:20, padding:"6px 14px", fontSize:12, color:"#fff", fontWeight:600 }}>{t}</span>
          ))}
        </div>
      </div>

      <MtH>What data powers this</MtH>
      <MtCollapse title="1.1 — The official FPL API" sub="the spine">
        <div>Everything player-level comes from <code>fantasy.premierleague.com/api</code>, which now carries advanced stats natively:</div>
        <ul style={{ margin:"8px 0", paddingLeft:18 }}>
          <li><MtO>expected_goals</MtO>, <MtO>expected_assists</MtO>, <MtO>expected_goals_conceded</MtO> — available since 2022/23</li>
          <li><MtO>tackles</MtO>, <MtO>clearances_blocks_interceptions</MtO>, <MtO>recoveries</MtO>, <MtO>defensive_contribution</MtO> — since 2025/26</li>
          <li><MtO>penalties_order</MtO>, direct free-kick and corner order — machine-readable set-piece duty</li>
          <li>prices, ownership, availability flags and news timestamps</li>
        </ul>
        <MtNote>Scoring rules are read from <code>game_config.scoring</code> at runtime rather than hard-coded — they have changed twice in two seasons.</MtNote>
      </MtCollapse>
      <MtCollapse title="1.2 — Match history" sub="1,900 matches, five seasons">
        <div>Team ratings are fitted on every Premier League match from 2021/22 to 2025/26, time-decayed. Historical per-gameweek data comes from the MIT-licensed <code>vaastav/Fantasy-Premier-League</code> archive.</div>
        <MtNote>FBref is <b>not</b> used. Opta terminated Sports Reference's licence in January 2026 and the advanced data was deleted, so that route is closed for anything new.</MtNote>
      </MtCollapse>
      <MtCollapse title="1.3 — Bookmaker odds" sub="optional, and the strongest single input">
        <div>When supplied, closing odds are de-vigged using <b>Shin's method</b> and solved jointly across the 1X2 and over/under markets for each side's expected goals. The published evidence is consistent that the closing market beats every statistical model on match outcomes.</div>
        <div style={{ marginTop:8 }}>Because odds only exist a match or two ahead, the weight on the market <b style={{color:"#fff"}}>decays with horizon</b> — about 0.80 for the next gameweek, falling to near zero by GW+5, where the fitted goal model carries the projection instead.</div>
      </MtCollapse>

      <MtH>How xPts is calculated</MtH>
      <div style={{ fontSize:13, color:"#cbd5e1", lineHeight:1.6, marginBottom:6 }}>xPts is not a single number — it is a <b>distribution</b>. Three versions are reported: <MtO>Median</MtO> (floor), <MtO>Mean</MtO> (balanced) and <MtO>P90</MtO> (ceiling). The risk slider moves between them.</div>
      <MtCollapse title="2.1 — FPL 2026/27 scoring" sub="read from the API at runtime">
        <MtTable head={["Action","GK","DEF","MID","FWD"]} rows={[
          ["Goal scored","+10","+6","+5","+4"],
          ["Assist","+3","+3","+3","+3"],
          ["Clean sheet (60+ mins)","+4","+4","+1","—"],
          ["Every 2 goals conceded","−1","−1","—","—"],
          ["Every 3 saves","+1","—","—","—"],
          ["Defensive contribution","—","+2","+2","+2"],
          ["Appearance <60 / 60+ mins","+1 / +2","+1 / +2","+1 / +2","+1 / +2"],
          ["Penalty save / miss","+5 / −2","−2","−2","−2"],
          ["Yellow / red card","−1 / −3","−1 / −3","−1 / −3","−1 / −3"],
          ["Bonus","1–3","1–3","1–3","1–3"],
        ]} />
        <MtNote>Goalkeeper goals are worth 10 — unusual, and easy to miss. Defensive contribution is a capped 2 points at a hard threshold: 10 combined clearances, blocks, interceptions and tackles for defenders; 12 including ball recoveries for midfielders and forwards. Goalkeepers are not eligible.</MtNote>
      </MtCollapse>
      <MtCollapse title="2.2 — Expected minutes" sub="a fitted model, not a heuristic">
        <div>This is the single biggest driver of variance in FPL, so it is modelled rather than assumed. The problem is framed as supervised learning — pre-season state to realised early-season minutes — and trained on three seasons, 2,510 player-seasons:</div>
        <MtFormula>{`P(nailed starter)   AUC 0.856
expected minutes    RMSE 25.0 min/game  (target sd 33.6)`}</MtFormula>
        <div>Validated leave-one-season-out, then isotonic-calibrated because the top decile over-predicted. Features are only what a pre-season snapshot contains: prior minutes and starts, price, price rank within club and position, ownership, availability flag, position.</div>
        <MtNote><b>These numbers were 0.944 and 17.2 until an audit found the training set was leaking.</b> It paired each season's end-of-season snapshot with that same season's first six gameweeks, so the <code>minutes</code> feature contained the target — correlation exactly 1.0. Leave-one-season-out could not catch it, because the leak was inside each row rather than across rows. Rebuilt as prior-season totals → next-season GW1–6, the honest model explains about 45% of the variance in early-season minutes rather than 70%. Every figure elsewhere in this tab now comes from the clean harness.</MtNote>
        <MtNote>Players who joined a new club since June have their expected minutes shrunk 25% toward the positional median — last season's minutes were earned somewhere else, and their role is unproven.</MtNote>
      </MtCollapse>
      <MtCollapse title="2.3 — Fixture difficulty is not a rating" sub="it is a model parameter">
        <div>There is no difficulty multiplier anywhere in the scoring path. Opponent strength enters <b style={{color:"#fff"}}>inside</b> a Dixon–Coles bivariate Poisson goal model:</div>
        <MtFormula>{`log λ_home = μ + att[home] − def[away] + γ + β·FDR
log λ_away = μ + att[away] − def[home]     + β·FDR`}</MtFormula>
        <div>The opponent's defence rating is <b>subtracted from</b> your attack rating on the log scale, so it acts multiplicatively — already home/away split, already estimated with a standard error. Clean-sheet probability then falls out as <MtO>e^(−λ_opponent)</MtO> with the Dixon–Coles low-score correction applied.</div>
        <div style={{ marginTop:8 }}>Fitted on 1,900 matches with a 210-day decay half-life and ridge shrinkage. The official FDR is included as a covariate, not as the metric — it carries genuine pre-season expert information about transfers and managerial change that a purely results-based model cannot see.</div>
        <MtNote>Why this matters: P(clean sheet) is convex in opponent strength. A linear 1–5 difficulty scale is not, and the error runs to 11 percentage points through the middle of the range — around 0.46 points per match for a defender.</MtNote>
      </MtCollapse>
      <MtCollapse title="2.4 — Non-linear terms are integrated, not approximated" sub="the detail most models get wrong">
        <div>The goals-conceded penalty is −⌊n/2⌋, which is a step function. Evaluating it at the mean rather than over the distribution gives the wrong answer, sometimes dramatically:</div>
        <MtFormula>{`E[−⌊N/2⌋]  = −0.610        summed over the distribution
−⌊E[N]/2⌋  =  0.000        evaluated at the mean`}</MtFormula>
        <div>Same logic governs the 60-minute appearance threshold, the defensive-contribution threshold and bonus. Every one is summed over its full distribution.</div>
      </MtCollapse>
      <MtCollapse title="2.5 — Penalties are a role, not a skill" sub="separated from open play">
        <div>The API's <code>expected_goals</code> includes penalties, so a designated taker's rate carries roughly 0.087 xG/90 that belongs to the <b>job</b> — and it stays attached to him after he loses it, while his replacement inherits nothing.</div>
        <div style={{ marginTop:8 }}>The two halves are therefore treated differently: open play is a skill estimate and is shrunk toward the positional mean; the penalty term is a role and is not shrunk. Worth about <MtO>16.5 points a season</MtO>, and it moves with the job.</div>
      </MtCollapse>

      <MtCollapse title="2.6 — Reading the value columns" sub="why cheap keepers top a points-per-million table">
        <div>Three columns in the Players tab answer three different questions, and mixing them up is the most common way to misread this table.</div>
        <MtTable head={["Column","Definition","Use it for"]} rows={[
          [xptsLabel(),`Σ xPts over ${spanLabel()}`,"Who scores most. Captaincy."],
          ["xP/£M",`${xptsLabel()} ÷ price`,"Bench and enabler slots."],
          ["VAPM",`(${xptsLabel()} − ${2*HORIZON}) ÷ price`,"Your starting XI."],
          ["HAUL","Expected count of 10+ point gameweeks","Differentials. This is where the tail lives, not in the ceiling."],
        ]} />
        <div style={{ marginTop:8 }}>Any starter banks <b style={{color:"#fff"}}>2 points a gameweek simply for playing</b> — 6 over this horizon — and those cost the same at £4.0m as at £15.5m. Dividing the raw total by price therefore rewards being cheap, not being good: it puts a £4.5m keeper at 2.36 above every attacker in the game. Subtracting the appearance baseline first is the standard correction, and it is what VAPM does.</div>
        <MtNote>Neither is a substitute for the raw total in the slot where you are spending your budget. A 15-man squad has a fixed points ceiling set by the XI; value metrics tell you where to find the money to pay for it.</MtNote>
      </MtCollapse>
      <MtCollapse title="2.7 — One engine, no client-side re-derivation" sub="what the numbers on screen actually are">
        <div>The per-gameweek figures in every table are emitted by the Python pipeline as <code>xpGW</code> and read straight through. The site does not recompute points in the browser.</div>
        <div style={{ marginTop:8 }}>This mattered: the frontend inherited a World Cup scoring formula that included a <b>shots-on-target bonus</b> and a <b>chances-created bonus</b>. Neither exists in FPL. Those terms were adding up to 4.8 points per player over three gameweeks — enough to rank a £6.0m forward above assets the model itself had 8 points clear.</div>
        <MtNote>Rule going forward: a second scoring formula in the client is a second model, and it will drift from the first one silently.</MtNote>
      </MtCollapse>

      <MtCollapse title="2.8 — Corrections from the end-to-end audit" sub="what was wrong and what it was worth">
        <div>Four defects found reviewing the pipeline against the live rules and the match archive:</div>
        <MtTable head={["Defect","Effect","Status"]} rows={[
          ["Expected minutes were unconstrained","A team plays 990 player-minutes a match. The model's per-team totals ranged 778–1171, a 50% relative distortion between clubs with no football in it.","Rescaled within club, capped at 90 per player"],
          ["Promoted sides had no parameters","No match history ⇒ att = dfn = 0, which reads as an average Premier League team. Over four promotion cohorts the model over-rated promoted attacks by 0.25 goals a game (p = 0.013).","Log-scale offset, −27.6% attack RMSE leave-one-season-out"],
          ["Ipswich Town ≠ Ipswich","A name mismatch between the fixture table and the match archive threw away their 2024/25 season and treated them as a brand-new club.","Aliased"],
          ["Two scoring terms missing","game_config carries penalties_missed −2 and red_cards −3. Neither was in the projection; the penalty term lands only on takers, who were being credited the upside of the same penalties.","Added"],
          ["The squad builder could not afford a premium","It filled GK → DEF → MID → FWD greedily, so forwards were priced last with the money already gone: a £15.5m striker was rejected in every formation while the XI finished ~£17m under budget.","Replaced with an exact cost bound, seeded runs per premium, and a 1- and 2-swap hill-climb"],
        ]} />
        <MtNote>Honest accounting: replaying 2025/26 GW1–6, these corrections did <b>not</b> measurably improve player-level accuracy (Spearman 0.6835 → 0.6834, paired t on absolute error p = 0.58). That is expected — the 2025/26 snapshot's per-team minutes already summed to 956 of 990, so the validation season barely contains the defect being fixed, and only 3 of 20 clubs are affected by the promotion correction. What did improve is internal consistency: summed player xG against team λ went from 0.80 to 1.03 excluding promoted sides. The corrections are justified by the rules and the mechanism, not by a win on the replay.</MtNote>
      </MtCollapse>
      <MtCollapse title="2.9 — Where the model is blind" sub="read this before trusting a number">
        <ul style={{ margin:"8px 0", paddingLeft:18, lineHeight:1.7 }}>
          <li><b>Coventry, Hull and Ipswich Town</b> have no usable Premier League history. Their goal model is the official FDR and nothing else, and their players' per-90 rates are positional priors rather than their own. Summed player xG covers only 15–23% of those clubs' team λ. Anything the table says about them is a prior, not a forecast.</li>
          <li><b>Bookmaker odds are not applied</b> in the deployed projections. The team backtest put 0.807 weight on the closing market for next-gameweek forecasts; none of that is in these numbers.</li>
          <li><b>The player pool is a snapshot.</b> Registration runs to the September deadline, so squads are incomplete and nine clubs are flagged <MtO>xMINS ?</MtO> — their minutes could not be corrected in full.</li>
          <li><b>Bonus is last season's realised rate</b>, so a player who out-performed his xG last season carries an inflated bonus estimate on top of a shrunk goal estimate.</li>
        </ul>
      </MtCollapse>

      <MtH>What this model doesn't do well</MtH>
      <div style={{ fontSize:13, color:"#cbd5e1", lineHeight:1.7, marginBottom:10 }}>
        Stated plainly, because a model that only advertises its strengths is not much use.
      </div>
      <MtCollapse title="Its ranking edge does not convert into squad points" sub="three seasons, strictly out of sample">
        <div>Refitting the whole pipeline before each season's GW1 deadline and scoring GW1–GW6 over 2023/24, 2024/25 and 2025/26 — the model ranks players significantly better than anything simple:</div>
        <MtTable head={["Spearman vs realised GW1–6","all players","featured only","projected starters"]} rows={[
          ["Model xPts","0.696","0.500","0.348"],
          ["Template (most owned at GW1)","0.486","0.457","0.384"],
          ["Last season's points","0.502","0.371","0.334"],
          ["Price","0.499","0.313","0.324"],
        ]} />
        <div style={{ marginTop:8 }}>Paired on absolute error, pooled n = 1,964, that is <MtO>t = −5.63, p = 2 × 10⁻⁸</MtO> in the model's favour. But read across the row. <b style={{color:"#fff"}}>The advantage is almost entirely in knowing who plays.</b> Restricted to players the model already expects to start — the pool you actually pick from — ownership ranks better than the model does.</div>
        <div style={{ marginTop:8 }}>So at squad level the two are indistinguishable. A pre-season XI picked by the model returned <MtO>313</MtO> points on average across the three seasons against the template's <MtO>322</MtO>, with the model holding the better floor (275 against 238). Perfect hindsight was 514; random was 114.</div>
        <MtNote>Three seasons is three observations. The player-ranking result is established; the squad-level difference is not.</MtNote>
      </MtCollapse>
      <MtCollapse title="Expected minutes is the binding constraint" sub="and there is a hard ceiling on it">
        <div>The team sheet arrives about an hour <b>after</b> the deadline. Every deadline-time minutes model is estimating something that becomes observable immediately after it stops being actionable. That is a structural feature of the game, not a modelling failure — and it is why commercial services with human curation of press conferences retain an edge on low-return players.</div>
      </MtCollapse>
      <MtCollapse title="Deep-lying players are under-predicted" sub="measured, cause unknown">
        <div>Players with high defensive volume for their position score about 1.8 points more per standard deviation over six gameweeks than projected (p = 0.020). Overdispersion in the defensive-contribution counts and bonus accrual have both been ruled out as the cause. This is an open problem, not a solved one.</div>
      </MtCollapse>
      <MtCollapse title="Other known approximations" sub="the honest list">
        <ul style={{ margin:"8px 0", paddingLeft:18, lineHeight:1.7 }}>
          <li>Bonus uses shrunk empirical per-90 means, not a within-fixture BPS rank simulation. Bonus is a rank statistic across all 22 players, which this does not model.</li>
          <li>The squad optimiser has no covariance term, so it does not know when it is stacking correlated risk.</li>
          <li>Defensive contribution is fitted on a single season, under a BPS regime that was retuned underneath it for 2026/27.</li>
          <li>Team xG is not used. The columns exist from 2022/23 but are empty for that season's first 19 gameweeks, so usable history is too thin to fit on.</li>
          <li>No chips, price changes, transfer economy, or double/blank gameweek handling yet.</li>
        </ul>
      </MtCollapse>
      <MtCollapse title="A cautionary result from the predecessor" sub="why calibration is checked, not assumed">
        <div>This engine began as a World Cup fantasy model. When that tournament finished, its frozen pre-tournament predictions were scored against realised points.</div>
        <div style={{ marginTop:8 }}>It ordered players acceptably — the tiers separated cleanly and monotonically — but its point projections were <b style={{color:"#fff"}}>roughly 3× too high</b>, with 82% of players who featured finishing below what was billed as their floor. Nobody noticed for six weeks, because a scale error is invisible in a ranking.</div>
        <MtNote>Hence the rule here: check the levels, not just the ordering. Projections get scored against realised points once enough gameweeks exist to do it.</MtNote>
      </MtCollapse>

      <MtCollapse title="2.10 — What actually wins early gameweeks" sub="every lever, backtested over three seasons">
        <div>Pre-season information is at its most valuable in exactly the window you want to attack. The same projection scored against later windows decays monotonically in all three seasons: <MtO>0.70</MtO> for GW1–6, <MtO>0.63</MtO> for GW7–12, <MtO>0.59</MtO> for GW13–18.</div>
        <MtTable head={["Lever","Result","Verdict"]} rows={[
          ["Constrain the squad","Unconstrained max-xPts had the best mean (313) AND the best floor (275). An xMins ≥ 60 gate cost 30 points; ownership ≥ 10% cost 19; a premium quota cost 25; a price cap cost 33.","Add no constraints"],
          ["Bench weight","Ignoring the bench cost 23 points. Weighting it at 0.10 was the peak.","Weight the bench ~10%"],
          ["Captaincy","The swing between the best and worst armband inside your own XI was 29–51 points over six gameweeks — as large as the entire spread between squad strategies.","Where your attention belongs"],
          ["Captaincy rule","Captain your most expensive starter: 47 of a possible 49. The model's own pick: 38. Most-owned: 27.","Price beats the model here"],
          ["Optimisation horizon","GW1 only / GW1–3 / GW1–6 scored 329 / 294 / 313 on the same realised window, each winning once.","Within noise — ignore"],
          ["Money in the bank","£0–2m banked is free. Beyond that it costs ~3.5 points per £m over six gameweeks. Over GW1–8 only 6–7% of players rose at all and the biggest riser in three seasons was +£1.0m.","Spend it"],
        ]} />
        <MtNote>The money-in-the-bank result rules out banking for price rises. It says nothing about banking for <b>transfer flexibility</b> — the ability to make the move you want without downgrading elsewhere — which a static-squad backtest cannot price.</MtNote>
      </MtCollapse>

      <MtH>Recommended workflow</MtH>
      <div style={{ fontSize:13, color:"#cbd5e1", lineHeight:1.8, marginBottom:12 }}>
        1. <b style={{color:"#fff"}}>Players</b> — sort by {xptsLabel()} for your premium slots and VAPM for everything else, then sanity-check expected minutes. Anything under about 60 is a rotation risk regardless of how good the rate looks. Click any player for the point-by-point breakdown of where their total comes from.<br/>
        2. <b style={{color:"#fff"}}>Tiers</b> — the tier machinery was the most reliable component in the predecessor's validation. Trust the ordering more than the absolute numbers.<br/>
        3. <b style={{color:"#fff"}}>Squad Strategies</b> — four objectives over the same constraints, each a full £100m 15-man squad optimised across {spanLabel()}. Compare them rather than picking one, and read the <MtO>PASSED OVER</MtO> line: it names the expensive players each objective decided not to buy.<br/>
        4. <b style={{color:"#fff"}}>Planner</b> — build the XI by hand and see what the model thinks.<br/>
        5. <b style={{color:"#fff"}}>Odds</b> — per-fixture scorer, assist and clean-sheet probabilities, straight from the goal model.
      </div>

      <MtH>tucheliban's FPL SCOUT</MtH>
      <div style={{ fontSize:12, color:"#64748b", lineHeight:1.7 }}>
        Data: official FPL API · vaastav/Fantasy-Premier-League (MIT) · optional bookmaker closing odds<br/>
        Model: Python (Dixon–Coles, scikit-learn, SciPy MILP)<br/>
        Frontend: React + Vite · deployed on Cloudflare Pages
      </div>
      <div style={{ textAlign:"right", fontSize:11, fontStyle:"italic", color:"#475569", marginTop:18 }}>it's coming home 🏴󠁧󠁢󠁥󠁮󠁧󠁿</div>
    </div>
  );
}

// ─── MOBILE + CHROME (hook, deadline banner, url badge, news tab, global css) ──
function useIsMobile() {
  const [w, setW] = useState(typeof window !== "undefined" ? window.innerWidth : 1200);
  useEffect(() => {
    const on = () => setW(window.innerWidth);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return { mobile: w <= 768, narrow: w < 480, width: w };
}

function GlobalCSS() {
  return <style>{`
    *, *::before, *::after { box-sizing: border-box; }
    html, body, #root { width: 100%; max-width: 100vw; margin: 0; overflow-x: hidden; }
    @keyframes dlPulse { 0%,100%{opacity:1} 50%{opacity:.5} }
    @keyframes dlFlash { 0%,100%{background:#991b1b} 50%{background:#5c0f0f} }
    @keyframes mkiShake { 0%{transform:translate(0,0) rotate(-4deg)} 20%{transform:translate(-1.5px,1px) rotate(3deg)} 40%{transform:translate(1.5px,-1px) rotate(-3deg)} 60%{transform:translate(-1px,-1px) rotate(4deg)} 80%{transform:translate(1px,1.5px) rotate(-2deg)} 100%{transform:translate(0,0) rotate(-4deg)} }
    .mki-shake { animation: mkiShake .42s infinite; transform-origin:center; }
    .tabbar { overflow-x: auto; -webkit-overflow-scrolling: touch; scrollbar-width: thin; scroll-behavior: smooth; }
    .tabbar::-webkit-scrollbar { height: 3px; }
    .tabbar::-webkit-scrollbar-thumb { background:#334155; border-radius:2px; }
    .urlbadge:hover { border-color:#f97316 !important; color:#fff !important; }
    .filter-btn, .sort-tab, .risk-btn, .smart-filter, .tier-tab, .news-filter { min-height: 44px; }
    @media (max-width:768px){
      .tabwrap { position: relative; }
      .tabwrap::after { content:""; position:absolute; top:0; right:0; bottom:0; width:30px; pointer-events:none; background:linear-gradient(to right, transparent, #060d1a); }
    }
  `}</style>;
}

const MATCHDAY_DEADLINES = [
  { label: "GW1 Deadline",  datetime: "2026-08-21T17:30:00Z" },
  { label: "GW2 Deadline",  datetime: "2026-08-28T17:30:00Z" },
  { label: "GW3 Deadline",  datetime: "2026-09-04T17:30:00Z" },
  { label: "GW4 Deadline",  datetime: "2026-09-12T12:30:00Z" },
  { label: "GW5 Deadline",  datetime: "2026-09-18T17:30:00Z" },
  { label: "GW6 Deadline",  datetime: "2026-10-10T10:00:00Z" },
  { label: "GW7 Deadline",  datetime: "2026-10-17T10:00:00Z" },
  { label: "GW8 Deadline",  datetime: "2026-10-23T17:30:00Z" },
  { label: "GW9 Deadline",  datetime: "2026-10-31T11:00:00Z" },
  { label: "GW10 Deadline", datetime: "2026-11-07T13:30:00Z" },
];
const MD_FULL = Object.fromEntries(Array.from({length:10},(_,i)=>[`GW${i+1} Deadline`,`Gameweek ${i+1}`]));
const pad2 = n => String(n).padStart(2, "0");

function DeadlineBanner({ mobile }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, []);
  const next = MATCHDAY_DEADLINES.find(d => new Date(d.datetime).getTime() > now);
  const base = { display:"flex", alignItems:"center", justifyContent:"center", color:"#fff",
    fontFamily:SANS, borderBottom:`1px solid ${BORDER}` };
  if (!next) return <div style={{ ...base, height: mobile?28:36, fontSize: mobile?12:14, fontWeight:700, background:"linear-gradient(90deg,#166534,#14532d)" }}>Season complete 🏆</div>;
  const ms = new Date(next.datetime).getTime() - now;
  const d = Math.floor(ms/86400000), h = Math.floor(ms/3600000)%24, m = Math.floor(ms/60000)%60, s = Math.floor(ms/1000)%60;
  const under24 = ms < 86400000, under1 = ms < 3600000;
  const short = next.label.split(" ")[0], full = MD_FULL[next.label] || next.label;
  const center = short === full ? full : `${short} · ${full}`;
  const cd = `${d}d ${pad2(h)}h ${pad2(m)}m ${pad2(s)}s`;
  const bg = under1 ? "#991b1b" : under24 ? "#991b1b" : "linear-gradient(90deg,#92400e,#78350f)";
  const anim = under1 ? "dlFlash 1s steps(1) infinite" : undefined;
  const cdAnim = under24 ? "dlPulse 1.2s ease-in-out infinite" : undefined;

  if (mobile) {
    return (
      <div style={{ ...base, height:28, fontSize:12, background:bg, animation:anim, gap:8, padding:"0 12px" }}>
        {under24 && <img src="/img/makkauijau.png" alt="" className="mki-shake" style={{ height:22 }} />}
        <span style={{ fontFamily:MONO, fontWeight:700, animation:cdAnim }}>{short} · {d}d {pad2(h)}h {pad2(m)}m</span>
        {under1 && <span style={{ fontSize:10, fontWeight:800 }}>⚠ LOCK</span>}
      </div>
    );
  }
  return (
    <div style={{ ...base, height:36, background:bg, animation:anim, padding:"0 20px" }}>
      <div style={{ maxWidth:1240, width:"100%", margin:"0 auto", display:"flex", alignItems:"center", gap:14 }}>
        {under24 && <img src="/img/makkauijau.png" alt="" title="Mak kau ijau — deadline dah dekat!" className="mki-shake" style={{ height:30, filter:"drop-shadow(0 1px 2px #000a)" }} />}
        <span style={{ fontSize:9, letterSpacing:2, color:"#fde68a", fontFamily:MONO }}>NEXT DEADLINE</span>
        <span style={{ fontSize:13, fontWeight:700 }}>{center}</span>
        {under1 && <span style={{ fontSize:11, fontWeight:800, color:"#fff" }}>⚠ LOCK IMMINENT</span>}
        <span style={{ marginLeft:"auto", fontFamily:MONO, fontSize:17, fontWeight:800, letterSpacing:0.5, animation:cdAnim }}>{cd}</span>
      </div>
    </div>
  );
}

function UrlBadge() {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const t = "https://fpl.makscouthijau.uk";
    (navigator.clipboard?.writeText(t) || Promise.reject())
      .then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })
      .catch(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); });
  };
  return (
    <span className="urlbadge" title="Share this dashboard" onClick={copy}
      style={{ background:"#0f172a", border:"1px solid #334155", color:"#94a3b8", borderRadius:20,
        padding:"4px 10px", fontSize:11, cursor:"pointer", whiteSpace:"nowrap", transition:"all .15s",
        fontFamily:MONO }}>
      {copied ? "✓ copied!" : "🌐 fpl.makscouthijau.uk"}
    </span>
  );
}

// ─── TAB: NEWS (reads pre-fetched public/data/news.json; no client API calls) ──
function NewsTab({ news, mobile }) {
  const [filter, setFilter] = useState("ALL");
  const [q, setQ] = useState("");
  const items = news?.items || [];
  const gen = news?.generated_at;
  const ageH = gen ? (Date.now() - new Date(gen).getTime()) / 3600000 : null;
  const stale = ageH == null ? { t:"● —", c:DIM } : ageH < 3 ? { t:"● LIVE", c:"#4ade80" } : ageH < 6 ? { t:"● RECENT", c:"#eab308" } : { t:"● STALE", c:"#ef4444" };
  const PRI = { HIGH:"#ef4444", MEDIUM:"#f97316", LOW:"#475569" };
  const Header = () => (
    <div style={{ marginBottom:12 }}>
      <div style={{ display:"flex", alignItems:"baseline", gap:10, flexWrap:"wrap" }}>
        <span style={{ fontSize:17, fontWeight:800, color:"#fff" }}>📡 LIVE INTEL</span>
        <span style={{ fontSize:12, fontWeight:700, color:stale.c }}>{stale.t}</span>
        {gen && <span style={{ fontSize:11, color:DIM }}>updated {new Date(gen).toLocaleString("en-GB",{ timeZone:"Asia/Kuala_Lumpur", day:"numeric", month:"short", hour:"2-digit", minute:"2-digit" })} MYT</span>}
      </div>
      <div style={{ fontSize:11, color:"#475569", marginTop:2 }}>Refreshes every 3 hours</div>
    </div>
  );
  if (!items.length) return (
    <div><Header />
      <div style={{ background:CARD, border:`1px dashed ${BORDER}`, borderRadius:10, padding:"40px 20px", textAlign:"center", color:DIM, fontSize:14 }}>
        📡 News data loading — check back shortly
      </div>
    </div>
  );
  const FILTERS = [["ALL","ALL"],["HIGH","🔴 HIGH"],["INJURY","INJURY"],["LINEUP","LINEUP"],["TRAINING","TRAINING"],["SUSPENSION","SUSPENSION"]];
  const s = (q||"").toLowerCase();
  const shown = items.filter(it => {
    if (filter === "HIGH" && it.priority !== "HIGH") return false;
    if (filter !== "ALL" && filter !== "HIGH" && it.category !== filter) return false;
    return !s || (it.player_name||"").toLowerCase().includes(s) || (it.team||"").toLowerCase().includes(s) || (it.headline||"").toLowerCase().includes(s);
  });
  return (
    <div><Header />
      <div style={{ display:"flex", gap:6, flexWrap:"wrap", marginBottom:10 }}>
        {FILTERS.map(([k,l]) => (
          <button key={k} className="news-filter" onClick={()=>setFilter(k)} style={{ padding:"8px 11px", borderRadius:6, fontFamily:"inherit", fontSize:12, cursor:"pointer",
            border:`1px solid ${filter===k?"#f97316":BORDER}`, background:filter===k?"#f9731618":"transparent", color:filter===k?"#f97316":DIM }}>{l}</button>
        ))}
      </div>
      <input placeholder="Search player or team…" value={q} onChange={e=>setQ(e.target.value)} style={{ width:"100%", background:CARD, border:`1px solid ${BORDER}`, borderRadius:6, padding:"9px 12px", color:TEXT, fontFamily:"inherit", fontSize:13, marginBottom:12 }} />
      {shown.map((it,i) => (
        <div key={it.id||i} style={{ background:CARD, border:`1px solid ${BORDER}`, borderLeft:`4px solid ${PRI[it.priority]||DIM}`, borderRadius:8, padding:"11px 14px", marginBottom:8 }}>
          <div style={{ display:"flex", gap:6, alignItems:"center", flexWrap:"wrap", marginBottom:4 }}>
            <Badge bg="#0a1322" bd={BORDER} fg="#94a3b8">{it.category||"NEWS"}</Badge>
            {it.priority==="HIGH" && <Badge bg="#3d0d0d" bd="#ef444488" fg="#ff6b6b">HIGH</Badge>}
            {it.player_name && <span style={{ color:"#fff", fontWeight:700, fontSize:13 }}>{it.player_name}</span>}
            {it.team && <span style={{ fontSize:11, color:DIM }}>{it.team}</span>}
            {it.timestamp && <span style={{ marginLeft:"auto", fontSize:10, color:"#475569" }}>{new Date(it.timestamp).toLocaleString("en-GB",{ day:"numeric", month:"short", hour:"2-digit", minute:"2-digit" })}</span>}
          </div>
          <div style={{ fontSize:14, fontWeight:600, color:"#e2e8f0", marginBottom:3 }}>{it.headline}</div>
          {it.summary && <div style={{ fontSize:12.5, color:"#94a3b8", lineHeight:1.5 }}>{it.summary}</div>}
          {it.fantasy_impact && <div style={{ fontSize:12, color:"#4ade80", marginTop:5 }}>⚽ {it.fantasy_impact}</div>}
          {it.source_hint && <div style={{ fontSize:10, color:"#475569", marginTop:4 }}>{it.source_hint}</div>}
        </div>
      ))}
      {!shown.length && <div style={{ color:DIM, padding:12 }}>No items match this filter.</div>}
    </div>
  );
}

// ─── TAB: PLANNER (build 15-man squad, £100m cap, per-MD xP, transfers, PNG) ──────
// ─── SCREENSHOT IMPORT ─────────────────────────────────────────────────────────
// Reads a screenshot of the FPL "Pick Team" / "Transfers" pitch and loads the 15
// into the planner. Parsing lives in ocrSquad.js so it can be tested in Node
// against real screenshots; this component is only image prep + review UI.
//
// tesseract.js is loaded on demand — it is a few hundred KB plus a wasm core, and
// most visits never touch this feature.

const STATUS_STYLE = {
  ok:            { c: "#4ade80", t: "matched" },
  clubmismatch:  { c: "#eab308", t: "different club — check" },
  ambiguous:     { c: "#eab308", t: "close call — check" },
  pricemismatch: { c: "#eab308", t: "price differs — check" },
  nomatch:       { c: "#ef4444", t: "not found" },
  noname:        { c: "#ef4444", t: "name unreadable" },
  duplicate:     { c: "#ef4444", t: "duplicate" },
  surplus:       { c: "#ef4444", t: "extra card" },
};

/** 2× upscale + greyscale + contrast. OCR accuracy on FPL's small card labels
 *  roughly doubles with this; at native resolution four names in fifteen were lost. */
async function prepImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im); im.onerror = () => rej(new Error("Could not read that image"));
      im.src = url;
    });
    const scale = Math.max(2, Math.min(3.2, 2900 / img.naturalWidth));
    const cv = document.createElement("canvas");
    cv.width = Math.round(img.naturalWidth * scale);
    cv.height = Math.round(img.naturalHeight * scale);
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, cv.width, cv.height);
    const d = ctx.getImageData(0, 0, cv.width, cv.height);
    const px = d.data, K = 1.3;                       // mild contrast stretch
    for (let i = 0; i < px.length; i += 4) {
      const g = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
      const v = Math.max(0, Math.min(255, (g - 128) * K + 128));
      px[i] = px[i + 1] = px[i + 2] = v;
    }
    ctx.putImageData(d, 0, 0);
    return cv;
  } finally { URL.revokeObjectURL(url); }
}

function ScreenshotImport({ pool, onApply, mobile }) {
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState("");
  const [err, setErr] = useState("");
  const [res, setRes] = useState(null);          // { rows, squad, fixtureIndex }
  const [picks, setPicks] = useState({});        // row index -> player id | "" (skip)
  const [drag, setDrag] = useState(false);
  const inputRef = useRef(null);

  const run = async (file) => {
    if (!file) return;
    setErr(""); setRes(null); setPicks({}); setBusy(true); setProg("preparing image…");
    try {
      const canvas = await prepImage(file);
      setProg("loading OCR engine…");
      const Tesseract = await import("tesseract.js");
      const createWorker = Tesseract.createWorker || (Tesseract.default && Tesseract.default.createWorker);
      if (!createWorker) throw new Error("OCR engine failed to load");
      const worker = await createWorker("eng", 1, {
        logger: (m) => { if (m.status === "recognizing text") setProg(`reading… ${Math.round((m.progress || 0) * 100)}%`); },
      });
      let data;
      try {
        setProg("reading…");
        ({ data } = await worker.recognize(canvas, {}, { text: true, blocks: true }));
      } finally { await worker.terminate(); }
      const words = extractWords(data.blocks);
      const cards = buildCards(words, findAnchors(words));
      if (!cards.length) throw new Error("No player cards found. Use the Pitch view on the FPL site and include the whole pitch.");
      const r = matchSquad(cards, pool);
      const seed = {};
      r.rows.forEach((row, i) => { seed[i] = row.match ? row.match.id : ""; });
      setPicks(seed); setRes(r);
    } catch (e) {
      setErr(e && e.message ? e.message : "Could not read that screenshot");
    } finally { setBusy(false); setProg(""); }
  };

  const chosen = useMemo(() => {
    if (!res) return [];
    const ids = Object.values(picks).filter(Boolean);
    return [...new Set(ids)];
  }, [res, picks]);
  const chosenPlayers = chosen.map((id) => pool.find((p) => p.id === id)).filter(Boolean);
  const counts = chosenPlayers.reduce((a, p) => ({ ...a, [p.pos]: (a[p.pos] || 0) + 1 }), {});
  const clubOver = Object.entries(chosenPlayers.reduce((a, p) => ({ ...a, [p.nat]: (a[p.nat] || 0) + 1 }), {})).filter(([, n]) => n > 3);
  const cost = +chosenPlayers.reduce((s, p) => s + p.price, 0).toFixed(1);
  const shapeOk = counts.GK === 2 && counts.DEF === 5 && counts.MID === 5 && counts.FWD === 3;

  const box = { background: CARD, border: `1px solid ${BORDER}`, borderRadius: 10, padding: "12px 14px", marginBottom: 12 };

  return (
    <div style={box}>
      <div style={{ fontSize: 13, fontWeight: 800, color: "#fff", marginBottom: 4 }}>📷 Import from a screenshot</div>
      <div style={{ fontSize: 11.5, color: DIM, marginBottom: 9 }}>
        Screenshot your team on the FPL site (<b style={{ color: "#cbd5e1" }}>Pitch</b> view, whole pitch visible) and drop it here.
        Each card&rsquo;s opponent label — <span style={{ fontFamily: MONO, color: "#cbd5e1" }}>SUN (A)</span> — identifies the club,
        so names are matched inside one squad rather than across every player. Nothing is uploaded; the reading happens in your browser.
      </div>

      <div
        onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => { e.preventDefault(); setDrag(false); run(e.dataTransfer.files && e.dataTransfer.files[0]); }}
        onClick={() => inputRef.current && inputRef.current.click()}
        style={{
          border: `1.5px dashed ${drag ? "#f97316" : BORDER}`, borderRadius: 9, padding: mobile ? "16px 10px" : "20px 14px",
          textAlign: "center", cursor: busy ? "default" : "pointer", background: drag ? "#f9731611" : "transparent",
          color: busy ? "#f97316" : DIM, fontSize: 12.5,
        }}
      >
        {busy ? (prog || "working…") : <>Drop a screenshot here, or <span style={{ color: "#f97316", fontWeight: 700 }}>choose a file</span></>}
      </div>
      <input ref={inputRef} type="file" accept="image/*" style={{ display: "none" }}
             onChange={(e) => { run(e.target.files && e.target.files[0]); e.target.value = ""; }} />

      {err && <div style={{ marginTop: 9, fontSize: 12, color: "#ef4444" }}>⚠ {err}</div>}

      {res && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 12, color: DIM, marginBottom: 6 }}>
            Read {res.rows.length} cards against <b style={{ color: "#cbd5e1" }}>{gwLabel(res.fixtureIndex)}</b> fixtures.
            Check anything highlighted, then load it.
          </div>
          <div style={{ maxHeight: 300, overflowY: "auto", border: `1px solid ${BORDER}`, borderRadius: 8 }}>
            {res.rows.map((r, i) => {
              const st = STATUS_STYLE[r.status] || STATUS_STYLE.ok;
              const opts = r.alternatives && r.alternatives.length
                ? r.alternatives
                : (r.club ? pool.filter((p) => p.nat === r.club).map((p) => ({ id: p.id, name: p.name, nat: p.nat, price: p.price, pos: p.pos })) : []);
              const wide = pool.slice().sort((a, b) => a.name.localeCompare(b.name));
              const list = r.status === "ok" ? opts : [...opts, ...wide.filter((w) => !opts.some((o) => o.id === w.id))];
              return (
                <div key={i} style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 9px",
                                      borderBottom: i < res.rows.length - 1 ? `1px solid ${BORDER}55` : "none", fontSize: 12 }}>
                  <span style={{ fontFamily: MONO, fontSize: 10, color: DIM, width: 58, flexShrink: 0 }}>{r.code} ({r.home ? "H" : "A"})</span>
                  <span style={{ color: "#94a3b8", width: mobile ? 74 : 110, flexShrink: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.rawName || "—"}</span>
                  <span style={{ color: DIM, flexShrink: 0 }}>→</span>
                  <select
                    value={picks[i] || ""}
                    onChange={(e) => setPicks({ ...picks, [i]: e.target.value ? +e.target.value : "" })}
                    style={{ flex: "1 1 auto", minWidth: 0, background: "#0a121f", color: TEXT, border: `1px solid ${st.c}55`,
                             borderRadius: 5, padding: "3px 5px", fontFamily: "inherit", fontSize: 12 }}
                  >
                    <option value="">— skip —</option>
                    {list.slice(0, 200).map((o) => (
                      <option key={o.id} value={o.id}>{o.name} ({o.nat} {o.pos} £{o.price}m)</option>
                    ))}
                  </select>
                  <span style={{ color: st.c, fontSize: 10, width: mobile ? 0 : 120, flexShrink: 0, display: mobile ? "none" : "block" }}>{st.t}</span>
                </div>
              );
            })}
          </div>

          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 9, fontSize: 12 }}>
            <span>Selected <b style={{ color: chosen.length === 15 ? "#4ade80" : "#eab308" }}>{chosen.length}/15</b></span>
            <span style={{ color: DIM }}>·</span>
            <span style={{ color: shapeOk ? "#4ade80" : "#eab308" }}>{counts.GK || 0} GK · {counts.DEF || 0} DEF · {counts.MID || 0} MID · {counts.FWD || 0} FWD</span>
            <span style={{ color: DIM }}>·</span>
            <span style={{ color: cost > PL_BUDGET ? "#ef4444" : "#cbd5e1" }}>£{cost}m</span>
            {clubOver.length > 0 && <span style={{ color: "#ef4444" }}>· {clubOver.map(([c, n]) => `${n} from ${c}`).join(", ")}</span>}
            <button
              onClick={() => onApply(chosen)}
              disabled={!chosen.length}
              style={{ marginLeft: "auto", padding: "6px 12px", borderRadius: 6, cursor: chosen.length ? "pointer" : "default",
                       border: `1px solid ${chosen.length ? "#f97316" : BORDER}`, background: chosen.length ? "#f9731618" : "transparent",
                       color: chosen.length ? "#f97316" : DIM, fontFamily: "inherit", fontSize: 12, fontWeight: 700 }}
            >Load {chosen.length} into planner</button>
          </div>
          {!shapeOk && chosen.length > 0 &&
            <div style={{ fontSize: 11, color: "#eab308", marginTop: 6 }}>
              Not a legal 2/5/5/3 squad yet — you can still load it and fix it by hand.
            </div>}
        </div>
      )}
    </div>
  );
}

// ─── TAB: FIXTURES ─────────────────────────────────────────────────────────────
// Fixture difficulty split by what the player actually needs from the fixture.
//
// A single FDR number is the wrong shape. An attacker wants an opponent that
// concedes; a defender wants an opponent that does not create. Those are different
// questions and for some fixtures they point opposite ways — Man City away at
// Manchester United is a fine attacking fixture and a poor defensive one.
//
// Both scales come from the model's own per-fixture goal rates, which already carry
// opponent strength, home advantage and (for the next gameweek) the betting market:
//   ATT = lamFor, this team's expected goals   — higher is better
//   DEF = lamAg,  this team's expected goals conceded — lower is better
// That is the same thing as "who concedes a lot" and "who creates little", but
// fixture-specific rather than a season average, so venue is priced in.

// FPL-style five-step ramp, dark green (easy) → dark red (hard).
const FDR_RAMP = ["#0e7a4a", "#2fa96a", "#8a8f98", "#d97b45", "#c0392b"];
function fdrBucket(v, lo, hi, invert) {
  if (!Number.isFinite(v) || hi <= lo) return 2;
  let t = (v - lo) / (hi - lo);              // 0 = lo, 1 = hi
  if (invert) t = 1 - t;                      // for DEF, low conceded = easy
  return Math.max(0, Math.min(4, Math.floor((1 - t) * 5)));
}

function FixturesTab({ pool, mobile }) {
  const [mode, setMode] = useState("att");     // att | def
  const [sortBy, setSortBy] = useState("total");

  // one row per club, pulled from any player of that club
  const rows = useMemo(() => {
    const byTeam = {};
    for (const p of pool || []) {
      if (!p.nat || byTeam[p.nat]) continue;
      const fx = (p.fixtures || []).slice().sort((a, b) => a.md - b.md);
      if (fx.length) byTeam[p.nat] = { code: p.nat, team: p.team, fx };
    }
    return Object.values(byTeam);
  }, [pool]);

  // shared colour scale across every club and gameweek on screen
  const { loF, hiF, loA, hiA } = useMemo(() => {
    const F = [], A = [];
    rows.forEach(r => r.fx.forEach(f => {
      if (Number.isFinite(f.lamFor)) F.push(f.lamFor);
      if (Number.isFinite(f.lamAg)) A.push(f.lamAg);
    }));
    const q = (arr, p) => { if (!arr.length) return 0; const s = arr.slice().sort((a, b) => a - b); return s[Math.floor((s.length - 1) * p)]; };
    return { loF: q(F, 0.08), hiF: q(F, 0.92), loA: q(A, 0.08), hiA: q(A, 0.92) };
  }, [rows]);

  const val = (f) => mode === "att" ? f.lamFor : f.lamAg;
  const total = (r) => r.fx.reduce((s, f) => s + (val(f) || 0), 0);
  const sorted = useMemo(() => {
    const c = rows.slice();
    if (sortBy === "total") c.sort((a, b) => mode === "att" ? total(b) - total(a) : total(a) - total(b));
    else if (sortBy === "next") c.sort((a, b) => mode === "att" ? (val(b.fx[0]) || 0) - (val(a.fx[0]) || 0) : (val(a.fx[0]) || 0) - (val(b.fx[0]) || 0));
    else c.sort((a, b) => a.code.localeCompare(b.code));
    return c;
  }, [rows, mode, sortBy, loF, hiF]);

  const btn = (on) => ({ padding: "6px 12px", borderRadius: 6, fontFamily: "inherit", fontSize: 12.5,
    cursor: "pointer", fontWeight: on ? 700 : 400, border: `1px solid ${on ? "#f97316" : BORDER}`,
    background: on ? "#f9731618" : "transparent", color: on ? "#f97316" : DIM });

  return (
    <div>
      <div style={{ fontSize: 16, fontWeight: 800, color: "#fff", marginBottom: 2 }}>🗓️ Fixture difficulty</div>
      <div style={{ fontSize: 12.5, color: DIM, marginBottom: 10, maxWidth: 780, lineHeight: 1.5 }}>
        Two ratings, because attackers and defenders want different things from a fixture.
        <b style={{ color: "#cbd5e1" }}> Attack</b> is this club&rsquo;s expected goals — good when the
        opponent concedes. <b style={{ color: "#cbd5e1" }}> Defence</b> is expected goals conceded — good
        when the opponent creates little. Both are the model&rsquo;s own per-fixture rates, so venue and
        opponent strength are already priced in, and {gwLabel(0)} is anchored on the betting market.
        They disagree often: a fixture can be a fine one to attack and a poor one to keep a clean sheet in.
      </div>

      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10, alignItems: "center" }}>
        <button onClick={() => setMode("att")} style={btn(mode === "att")}>⚔️ Attack</button>
        <button onClick={() => setMode("def")} style={btn(mode === "def")}>🛡️ Defence</button>
        <span style={{ width: 10 }} />
        <span style={{ fontSize: 11, color: DIM }}>sort</span>
        <button onClick={() => setSortBy("total")} style={btn(sortBy === "total")}>best overall</button>
        <button onClick={() => setSortBy("next")} style={btn(sortBy === "next")}>best {gwLabel(0)}</button>
        <button onClick={() => setSortBy("az")} style={btn(sortBy === "az")}>A–Z</button>
        <span style={{ marginLeft: "auto", display: "flex", gap: 4, alignItems: "center", fontSize: 10, color: DIM }}>
          easy
          {FDR_RAMP.map((c, i) => <span key={i} style={{ width: 16, height: 12, background: c, borderRadius: 2 }} />)}
          hard
        </span>
      </div>

      <div style={{ overflowX: "auto", border: `1px solid ${BORDER}`, borderRadius: 10 }}>
        <table style={{ borderCollapse: "collapse", width: "100%", fontSize: mobile ? 11 : 12 }}>
          <thead>
            <tr style={{ background: CARD }}>
              <th style={{ textAlign: "left", padding: "8px 10px", color: DIM, fontWeight: 600, position: "sticky", left: 0, background: CARD }}>Club</th>
              {GW_IDX().map(i => <th key={i} style={{ padding: "8px 6px", color: DIM, fontWeight: 600 }}>{gwLabel(i)}</th>)}
              <th style={{ padding: "8px 10px", color: DIM, fontWeight: 600 }}>{mode === "att" ? "Σ xG" : "Σ xGA"}</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map(r => (
              <tr key={r.code} style={{ borderTop: `1px solid ${BORDER}55` }}>
                <td style={{ padding: "6px 10px", fontWeight: 700, color: "#fff", position: "sticky", left: 0, background: BG, whiteSpace: "nowrap" }}>{r.code}</td>
                {GW_IDX().map(i => {
                  const f = r.fx[i];
                  if (!f) return <td key={i} style={{ padding: 3, textAlign: "center", color: DIM }}>—</td>;
                  const v = val(f);
                  const b = mode === "att" ? fdrBucket(v, loF, hiF, false) : fdrBucket(v, loA, hiA, true);
                  return (
                    <td key={i} style={{ padding: 3, textAlign: "center" }}>
                      <div title={`${r.code} ${f.home ? "vs" : "at"} ${f.opponent} · xG ${f.lamFor?.toFixed(2)} · xGA ${f.lamAg?.toFixed(2)} · clean sheet ${(f.csP * 100).toFixed(0)}%`}
                           style={{ background: FDR_RAMP[b], borderRadius: 5, padding: mobile ? "4px 2px" : "5px 4px", color: "#fff", lineHeight: 1.25 }}>
                        <div style={{ fontWeight: 700, fontSize: mobile ? 10 : 11 }}>{(f.opponent || "").slice(0, 3).toUpperCase()}{f.home ? "" : " (a)"}</div>
                        <div style={{ fontSize: mobile ? 9 : 10, opacity: 0.92, fontFamily: MONO }}>{v?.toFixed(2)}</div>
                      </div>
                    </td>
                  );
                })}
                <td style={{ padding: "6px 10px", textAlign: "right", fontWeight: 700, fontFamily: MONO, color: "#cbd5e1" }}>{total(r).toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div style={{ fontSize: 11, color: DIM, marginTop: 8, lineHeight: 1.5 }}>
        Cell shows the opponent and the rate. Hover for both rates plus the clean-sheet probability.
        Colour is a percentile ramp across every club and gameweek on screen, so it is a comparison
        within this window rather than an absolute scale. {gwLabel(0)} rates are anchored on Kalshi;
        later gameweeks are the model alone, and the model ran about 25% hot on goals in {gwLabel(-1)}.
      </div>
    </div>
  );
}

const PL_LIMITS = { GK: 2, DEF: 5, MID: 5, FWD: 3 };   // 15-man squad shape
const PL_XI_MAX = { GK: 1, DEF: 5, MID: 5, FWD: 3 };   // max of each position in the starting XI
const PL_BUDGET = 100;
const PL_FORMS = [[3, 4, 3], [3, 5, 2], [4, 3, 3], [4, 4, 2], [4, 5, 1], [5, 3, 2], [5, 4, 1]];
const PL_KEY = "fpl_planner_v1";

function PlannerTab({ pool, mobile, watch, toggleWatch }) {
  const byId = useMemo(() => { const m = {}; (pool || []).forEach(p => { m[p.id] = p; }); return m; }, [pool]);
  const load = () => { try { return JSON.parse(localStorage.getItem(PL_KEY)) || {}; } catch { return {}; } };
  const init = load();
  const [squad, setSquad] = useState(init.squad || []);
  const [starters, setStarters] = useState(init.starters || []);
  const [captain, setCaptain] = useState(init.captain ?? null);
  const [viceCaptain, setViceCaptain] = useState(init.viceCaptain ?? null);
  const [transfers, setTransfers] = useState(init.transfers || 0);
  const [pendingOut, setPendingOut] = useState(0);   // removals from a full squad awaiting a replacement
  const [md, setMd] = useState(NEXT_MD);
  const [pickPos, setPickPos] = useState(null);
  const [pickQ, setPickQ] = useState("");
  const [pickMax, setPickMax] = useState("");   // optional max-price cap in the picker
  // Your real budget is squad value + bank, which drifts from £100m as prices move and is
  // computed from SELL prices, not the now_cost this file carries. So it is editable, and
  // going over it is allowed — the planner warns, it does not block. See addPlayer.
  const [budget, setBudget] = useState(init.budget ?? PL_BUDGET);
  const [pngBusy, setPngBusy] = useState(false);
  const [menuId, setMenuId] = useState(null);        // pitch player whose action menu is open
  const [subbingId, setSubbingId] = useState(null);  // starter being subbed out (awaiting bench pick)

  useEffect(() => {
    try { localStorage.setItem(PL_KEY, JSON.stringify({ squad, starters, captain, viceCaptain, transfers, budget })); } catch { /* private mode */ }
  }, [squad, starters, captain, viceCaptain, transfers, budget]);

  const sp = squad.map(id => byId[id]).filter(Boolean);
  const spent = +sp.reduce((s, p) => s + p.price, 0).toFixed(1);
  const remaining = +(budget - spent).toFixed(1);
  const countPos = (pos) => sp.filter(p => p.pos === pos).length;
  const benchPlayers = sp.filter(p => !starters.includes(p.id));

  // per-MD projected points — same model number the Players table shows (no flat scout bonus;
  // scout upside is conditional, flagged by the 🔍 badge and already in the 3-gameweek EV)
  const ptsOf = (p, mi) => +mdScore(p, mi).pts.toFixed(1);
  const oppOf = (p, mi) => mdScore(p, mi).opp;

  const addPlayer = (p) => {
    if (squad.includes(p.id)) return;
    if (countPos(p.pos) >= PL_LIMITS[p.pos]) return;   // 2/5/5/3 — a real FPL rule
    if (squad.length >= 15) return;                    // 15 players — a real FPL rule
    // NO PRICE CHECK. The planner's budget is an estimate: it prices your squad at
    // now_cost, whereas FPL sells at your own sell price, so the bank shown here can be
    // wrong by a pound or more. Blocking on it stopped people picking players they could
    // actually afford. Over-budget is shown in red instead — a warning, not a wall.
    setSquad([...squad, p.id]);
    if (pendingOut > 0) { setPendingOut(pendingOut - 1); setTransfers(t => t + 1); }   // completing a swap on a full squad
  };
  const removePlayer = (id) => {
    if (squad.length >= 15 || pendingOut > 0) setPendingOut(pendingOut + 1);            // removing from a full squad starts a transfer
    setSquad(squad.filter(x => x !== id));
    setStarters(starters.filter(x => x !== id));
    if (captain === id) setCaptain(null);
    if (viceCaptain === id) setViceCaptain(null);
    if (subbingId === id) setSubbingId(null);
  };
  const toggleStarter = (id) => {
    if (starters.includes(id)) {
      setStarters(starters.filter(x => x !== id));
      if (captain === id) setCaptain(null);
      if (viceCaptain === id) setViceCaptain(null);
    } else {
      const p = byId[id]; if (!p || starters.length >= 11) return;
      const inPos = starters.map(i => byId[i]).filter(x => x && x.pos === p.pos).length;
      if (inPos >= PL_XI_MAX[p.pos]) return;   // blocks a 2nd GK, 6th DEF, etc.
      setStarters([...starters, id]);
    }
  };
  // a bench player is a valid replacement for a starter if the resulting XI is still a legal formation
  const validReplacement = (outId, inId) => {
    const next = starters.filter(x => x !== outId).concat(inId).map(i => byId[i]).filter(Boolean);
    const c = (pos) => next.filter(p => p.pos === pos).length;
    return next.length === 11 && c("GK") === 1 && c("DEF") >= 3 && c("DEF") <= 5 && c("MID") >= 2 && c("MID") <= 5 && c("FWD") >= 1 && c("FWD") <= 3;
  };
  const doSub = (outId, inId) => {
    if (!validReplacement(outId, inId)) return;
    setStarters(starters.map(x => x === outId ? inId : x));
    if (captain === outId) setCaptain(inId);
    if (viceCaptain === outId) setViceCaptain(inId);
    setSubbingId(null);
  };

  const startersPos = (pos) => starters.map(id => byId[id]).filter(p => p && p.pos === pos);
  const fCounts = { GK: startersPos("GK").length, DEF: startersPos("DEF").length, MID: startersPos("MID").length, FWD: startersPos("FWD").length };
  const formationValid = starters.length === 11 && fCounts.GK === 1 && fCounts.DEF >= 3 && fCounts.DEF <= 5 && fCounts.MID >= 2 && fCounts.MID <= 5 && fCounts.FWD >= 1 && fCounts.FWD <= 3;
  const formationStr = `${fCounts.DEF}-${fCounts.MID}-${fCounts.FWD}`;

  const autoXI = (mi) => {
    const byPos = (pos) => sp.filter(p => p.pos === pos).map(p => ({ id: p.id, s: ptsOf(p, mi) })).sort((a, b) => b.s - a.s);
    const G = byPos("GK"), D = byPos("DEF"), M = byPos("MID"), F = byPos("FWD");
    let best = null;
    for (const [d, m, f] of PL_FORMS) {
      if (!G[0] || D.length < d || M.length < m || F.length < f) continue;
      const arr = [G[0], ...D.slice(0, d), ...M.slice(0, m), ...F.slice(0, f)];
      const tot = arr.reduce((s, x) => s + x.s, 0);
      if (!best || tot > best.tot) best = { ids: arr.map(x => x.id), tot };
    }
    if (best) { setStarters(best.ids); const capId = best.ids.reduce((a, b) => ptsOf(byId[b], mi) > ptsOf(byId[a], mi) ? b : a); setCaptain(capId); }
  };

  // Replace the whole squad from a screenshot import, then pick the best legal XI
  // for the gameweek currently in view so the planner is immediately useful.
  const applyImport = (ids) => {
    const players = ids.map(id => byId[id]).filter(Boolean).slice(0, 15);
    setSquad(players.map(p => p.id));
    setTransfers(0); setPendingOut(0); setSubbingId(null); setMenuId(null);
    const byPos = (pos) => players.filter(p => p.pos === pos).map(p => ({ id: p.id, s: ptsOf(p, md) })).sort((a, b) => b.s - a.s);
    const G = byPos("GK"), D = byPos("DEF"), M = byPos("MID"), F = byPos("FWD");
    let best = null;
    for (const [d, m, f] of PL_FORMS) {
      if (!G[0] || D.length < d || M.length < m || F.length < f) continue;
      const arr = [G[0], ...D.slice(0, d), ...M.slice(0, m), ...F.slice(0, f)];
      const tot = arr.reduce((s, x) => s + x.s, 0);
      if (!best || tot > best.tot) best = { ids: arr.map(x => x.id), tot };
    }
    if (best) {
      setStarters(best.ids);
      setCaptain(best.ids.reduce((a, b) => ptsOf(byId[b], md) > ptsOf(byId[a], md) ? b : a));
      setViceCaptain(null);
    } else { setStarters([]); setCaptain(null); setViceCaptain(null); }
  };

  // Autofill: fill remaining squad slots with the highest next-MD xP players that are affordable,
  // reserving ~£3.9m per still-empty slot so the squad can always be completed to 15.
  const autofill = () => {
    const sq = [...squad];
    const priceOf = id => byId[id]?.price || 0;
    const cntP = pos => sq.map(id => byId[id]).filter(p => p && p.pos === pos).length;
    let guard = 0;
    while (sq.length < 15 && guard++ < 80) {
      const rem = budget - sq.reduce((s, id) => s + priceOf(id), 0);
      const reserve = (15 - sq.length - 1) * 3.9;   // keep enough for the cheapest remaining fills
      const cands = (pool || []).filter(p => !sq.includes(p.id) && cntP(p.pos) < PL_LIMITS[p.pos] && p.price <= rem - reserve + 1e-9);
      if (!cands.length) break;
      cands.sort((x, y) => ptsOf(y, NEXT_MD) - ptsOf(x, NEXT_MD) || (y.pts_balanced || 0) / y.price - (x.pts_balanced || 0) / x.price);
      sq.push(cands[0].id);
    }
    setSquad(sq);
  };

  const mdTotal = (mi) => {
    let t = starters.map(id => ptsOf(byId[id], mi)).reduce((s, x) => s + x, 0);
    if (captain && starters.includes(captain)) t += ptsOf(byId[captain], mi);   // captain scores double
    return Math.round(t * 10) / 10;
  };

  // ── Suggested transfers ──────────────────────────────────────────────────────
  // Four rules, each fixing a way the old version produced nonsense:
  //
  //  1. GAIN IS BEST-XI OVER THE REST OF THE HORIZON, not one gameweek. A transfer
  //     costs a free transfer or 4 points, so a single-gameweek delta is the wrong
  //     unit. Scoring the best legal XI also means an upgrade to a player who only
  //     ever sits on your bench correctly scores zero.
  //  2. LEGALITY IS CHECKED. The old version had no club-count test and would
  //     happily propose a fourth player from the same club.
  //  3. THE INCOMING PLAYER MUST BE PLAYING. status 'a', not flagged, and a start
  //     probability floor — a fringe player with one juicy fixture is noise.
  //  4. SAME-BRACKET SWAPS RANK FIRST. Ranking on raw xP with only an affordability
  //     cap degenerates into "buy the most expensive player you can afford", which
  //     is a way of spending the bank rather than a transfer suggestion.
  //
  // Each row is an INDEPENDENT single swap from the squad as it stands; the list is
  // deduplicated on both sides so it reads as alternatives, not a combinable plan.
  const SIDEWAYS = 0.5;     // £m — within this, treat as the same price bracket
  const MIN_GAIN = 0.8;     // xP over the horizon; below this it is model noise
  const MIN_EFF = 0.8;      // xP per £m spent, required of money-spending upgrades

  const suggestions = useMemo(() => {
    if (sp.length < 11 || !pool) return [];
    const rest = GW_IDX().filter(i => i >= md);            // this gameweek onward
    const clubs = {};
    sp.forEach(p => { clubs[p.nat] = (clubs[p.nat] || 0) + 1; });

    // Best legal XI total across `rest`, given per-gameweek per-position xP arrays.
    const xiTotal = (byGw) => {
      let tot = 0;
      for (const by of byGw) {
        let best = 0;
        for (const [d, m, f] of PL_FORMS) {
          if (!by.GK.length || by.DEF.length < d || by.MID.length < m || by.FWD.length < f) continue;
          let t = by.GK[0];
          for (let k = 0; k < d; k++) t += by.DEF[k];
          for (let k = 0; k < m; k++) t += by.MID[k];
          for (let k = 0; k < f; k++) t += by.FWD[k];
          if (t > best) best = t;
        }
        tot += best;
      }
      return tot;
    };
    const groupSorted = (players) => rest.map(mi => {
      const by = { GK: [], DEF: [], MID: [], FWD: [] };
      players.forEach(p => by[p.pos].push(mdScore(p, mi).pts));
      for (const k in by) by[k].sort((a, b) => b - a);
      return by;
    });
    const base = xiTotal(groupSorted(sp));

    // A candidate must be an available, nailed player who keeps the squad legal.
    const eligible = (c, o) => {
      if (c.pos !== o.pos || squad.includes(c.id)) return false;
      if (c.status !== "a" || (c.availability ?? 1) < 0.75) return false;
      if ((c.startProb ?? 0) < 0.6) return false;
      if (c.price > remaining + o.price + 1e-9) return false;
      if (c.nat !== o.nat && (clubs[c.nat] || 0) >= 3) return false;   // max 3 per club
      return true;
    };

    const rows = [];
    sp.forEach(o => {
      // Everything except `o`, grouped once, so each candidate is one insertion.
      const without = groupSorted(sp.filter(p => p.id !== o.id));
      pool.forEach(c => {
        if (!eligible(c, o)) return;
        const byGw = without.map((by, k) => {
          const arr = by[c.pos].slice();
          const v = mdScore(c, rest[k]).pts;
          let i = 0; while (i < arr.length && arr[i] > v) i++;
          arr.splice(i, 0, v);
          return { ...by, [c.pos]: arr };
        });
        const gain = +(xiTotal(byGw) - base).toFixed(1);
        if (gain < MIN_GAIN) return;
        const dPrice = +(c.price - o.price).toFixed(1);
        const eff = dPrice > 0 ? gain / dPrice : Infinity;
        if (dPrice > SIDEWAYS && eff < MIN_EFF) return;   // a lot of money for very little
        rows.push({ outP: o, inP: c, gain, dPrice, eff, gwGain: +(ptsOf(c, md) - ptsOf(o, md)).toFixed(1) });
      });
    });

    // Same-bracket and money-freeing swaps claim their players first — that is the
    // priority — then money-spending upgrades fill the remaining places by efficiency.
    const used = new Set(), picked = [];
    const claim = (list) => list.forEach(r => {
      if (picked.length >= 6 || used.has(r.inP.id) || used.has(r.outP.id)) return;
      picked.push(r); used.add(r.inP.id); used.add(r.outP.id);
    });
    claim(rows.filter(r => r.dPrice <= SIDEWAYS).sort((a, b) => b.gain - a.gain));
    claim(rows.filter(r => r.dPrice > SIDEWAYS).sort((a, b) => b.eff - a.eff || b.gain - a.gain));
    return picked;
  }, [squad, md, remaining, pool]); // eslint-disable-line

  const applySwap = (outId, inId) => {
    const inP = byId[inId], outP = byId[outId]; if (!inP || !outP) return;
    // Suggestions are scored one at a time against the squad as it stands, so applying
    // two of them in sequence can still break a rule. Re-check here, at the moment the
    // squad actually changes, rather than trusting the row that produced it.
    const after = sp.filter(p => p.id !== outId).concat(inP);
    const clubN = after.filter(p => p.nat === inP.nat).length;
    // The 3-per-club limit is a rule you cannot buy your way around, so it still blocks.
    // Budget does not: it is an estimate here, so going over is a red number, not a refusal.
    if (clubN > 3) { alert(`That would give you ${clubN} ${inP.team} players — the limit is 3.`); return; }
    const wasStarter = starters.includes(outId), wasCap = captain === outId;
    setSquad(squad.map(x => x === outId ? inId : x));
    setStarters(prev => wasStarter ? prev.map(x => x === outId ? inId : x) : prev);
    if (wasCap) setCaptain(inId);
    setTransfers(t => t + 1);
  };

  const exportPng = async () => {
    setPngBusy(true);
    try {
      const mod = await import(/* @vite-ignore */ "https://esm.sh/html2canvas@1.4.1");
      const h2c = mod.default || mod;
      const node = document.getElementById("planner-export");
      const canvas = await h2c(node, { backgroundColor: "#0d1829", scale: 2 });
      const blob = await new Promise(res => canvas.toBlob(res, "image/png"));
      const file = new File([blob], "fpl-planner-gw1-3.png", { type: "image/png" });
      const download = () => { const a = document.createElement("a"); a.download = file.name; a.href = URL.createObjectURL(blob); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); };
      // mobile: open the share sheet (→ "Save to Photos"); desktop or unsupported: download to Files
      if (mobile && navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: "FPL Planner — my squad" }); }
        catch (e) { if (e && e.name !== "AbortError") download(); }   // not a user-cancel → fall back
      } else { download(); }
    } catch (e) { alert("PNG export needs an internet connection to load the renderer.\n(" + e.message + ")"); }
    setPngBusy(false);
  };

  const transferHit = Math.max(0, transfers - 2) * 4;
  const POS_ORDER = ["GK", "DEF", "MID", "FWD"];
  const btn = (active) => ({ padding: "7px 12px", borderRadius: 6, fontFamily: "inherit", fontSize: 12, cursor: "pointer", border: `1px solid ${active ? "#f97316" : BORDER}`, background: active ? "#f9731618" : "transparent", color: active ? "#f97316" : DIM });

  // ─ player chip used in squad list ─
  const SquadCard = (p) => {
    const isS = starters.includes(p.id), isC = captain === p.id, isVC = viceCaptain === p.id, pts = ptsOf(p, md), opp = oppOf(p, md), scout = scoutEligible(p);
    return (
      <div key={p.id} style={{ background: isS ? "#0f1c2d" : CARD, border: `1px solid ${isC ? "#fbbf24" : isVC ? "#cbd5e1" : isS ? "#22c55e55" : BORDER}`, borderRadius: 8, padding: "8px 10px", display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ fontSize: 10, color: POS_COLOR[p.pos], fontFamily: MONO, width: 26 }}>{p.pos}</span>
        <div style={{ flex: "1 1 auto", minWidth: 0 }}>
          <div style={{ color: "#fff", fontWeight: 700, fontSize: 13, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{flagOf(p)} {p.name} {isC && <span style={{ color: "#fbbf24" }}>©</span>}{isVC && <span style={{ color: "#cbd5e1" }}>Ⓥ</span>} {scout && <span title="Scout-bonus eligible (<5% owned): +2 pts if returns >4">🔍</span>}</div>
          <div style={{ fontSize: 10, color: DIM }}>{p.team} · £{p.price}m · {opp ? `${gwLabel(md)} vs ${opp}` : `no ${gwLabel(md)} fixture`} · <b style={{ color: pts > 6 ? "#f97316" : pts > 4 ? "#22c55e" : DIM }}>{pts} xP</b></div>
        </div>
        <button onClick={() => toggleStarter(p.id)} title="Toggle starter / bench" style={{ ...btn(isS), padding: "4px 8px" }}>{isS ? "XI" : "sub"}</button>
        <button onClick={() => { setCaptain(p.id); if (viceCaptain === p.id) setViceCaptain(null); }} disabled={!isS} title="Make captain" style={{ ...btn(isC), padding: "4px 8px", opacity: isS ? 1 : 0.4 }}>C</button>
        <button onClick={() => { setViceCaptain(p.id); if (captain === p.id) setCaptain(null); }} disabled={!isS} title="Make vice-captain" style={{ ...btn(isVC), padding: "4px 8px", opacity: isS ? 1 : 0.4 }}>VC</button>
        <button onClick={() => removePlayer(p.id)} title="Remove" style={{ ...btn(false), padding: "4px 8px", color: "#ff6b6b", borderColor: "#ef444455" }}>✕</button>
      </div>
    );
  };

  // ─ off-screen export node: every gameweek in the horizon ─
  const ExportNode = () => (
    <div id="planner-export" style={{ position: "absolute", left: -99999, top: 0, width: 520, background: "#0d1829", padding: 18, fontFamily: SANS, color: TEXT }}>
      <div style={{ fontSize: 16, fontWeight: 900, color: "#fff", marginBottom: 2 }}>FPL SCOUT — My Squad</div>
      <div style={{ fontSize: 10, color: DIM, marginBottom: 10 }}>Budget £{spent}m/£{budget}m · {formationValid ? formationStr : "XI incomplete"}</div>
      {GW_IDX().map(mi => (
        <div key={mi} style={{ marginBottom: 12, borderTop: `1px solid ${BORDER}`, paddingTop: 8 }}>
          <div style={{ fontSize: 12, fontWeight: 800, color: "#f97316", marginBottom: 4 }}>{gwLabel(mi)} ({gwDateLabel(mi)}) — {mdTotal(mi)} xPts</div>
          {starters.map(id => byId[id]).filter(Boolean).sort((a, b) => POS_ORDER.indexOf(a.pos) - POS_ORDER.indexOf(b.pos)).map(p => (
            <div key={p.id} style={{ fontSize: 11, color: "#cbd5e1", display: "flex", justifyContent: "space-between" }}>
              <span>{p.pos} · {p.name}{captain === p.id ? " ©" : ""} {oppOf(p, mi) ? `vs ${oppOf(p, mi)}` : ""}</span>
              <span style={{ color: "#94a3b8" }}>{ptsOf(p, mi)}{captain === p.id ? " ×2" : ""}</span>
            </div>
          ))}
        </div>
      ))}
      <div style={{ fontSize: 9, color: DIM, marginTop: 4 }}>fpl.makscouthijau.uk · xP = model projection incl. scout bonus</div>
    </div>
  );

  return (
    <div>
      {ExportNode()}
      <div style={{ fontSize: 16, fontWeight: 800, color: "#fff", marginBottom: 2 }}>🧑‍💼 Team Planner</div>
      <div style={{ fontSize: 11, color: DIM, marginBottom: 12 }}>Build a 15-man squad · pick your XI + captain · plan transfers across gameweeks · saved in your browser</div>

      {/* budget + squad status */}
      <div style={{ background: CARD, border: `1px solid ${BORDER}`, borderRadius: 10, padding: "12px 14px", marginBottom: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8, fontSize: 12 }}>
          <span style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            Budget: <b style={{ color: remaining < 0 ? "#ef4444" : "#fff" }}>£{spent}m</b> /
            <input type="number" min="0" step="0.1" value={budget}
              onChange={e => setBudget(e.target.value === "" ? 0 : +e.target.value)}
              title="Your real budget = squad value + bank. FPL sells at your own sell price, which this file does not carry, so the default £100m is only a starting point — set it to what the FPL site shows you."
              style={{ width: 62, background: "#0a121f", border: `1px solid ${BORDER}`, borderRadius: 6, padding: "3px 6px", color: TEXT, fontFamily: "inherit", fontSize: 12 }} />m ·
            <span style={{ color: remaining < 0 ? "#ef4444" : "#4ade80" }}>£{remaining}m {remaining < 0 ? "over" : "left"}</span>
            {budget !== PL_BUDGET && <button onClick={() => setBudget(PL_BUDGET)} style={{ background: "none", border: "none", color: "#f97316", cursor: "pointer", fontSize: 10, padding: 0 }}>reset</button>}
          </span>
          <span>Squad: <b style={{ color: squad.length === 15 ? "#4ade80" : "#fff" }}>{squad.length}/15</b> · XI: <b style={{ color: formationValid ? "#4ade80" : "#eab308" }}>{starters.length}/11 {formationValid ? `(${formationStr})` : "(invalid)"}</b></span>
        </div>
        {remaining < 0 && <div style={{ fontSize: 10.5, color: "#ef4444", marginTop: 6 }}>
          £{Math.abs(remaining)}m over budget — allowed here so you can plan freely, but FPL will reject it. Raise the budget above if it is understating what you actually have.
        </div>}
        <div style={{ height: 6, background: "#0a121f", borderRadius: 4, marginTop: 8, overflow: "hidden" }}>
          <div style={{ height: "100%", width: `${Math.min(100, budget > 0 ? spent / budget * 100 : 0)}%`, background: remaining < 0 ? "#ef4444" : "linear-gradient(90deg,#22c55e,#f97316)" }} />
        </div>
        <div style={{ display: "flex", gap: 6, marginTop: 10, flexWrap: "wrap" }}>
          <button onClick={autofill} disabled={squad.length >= 15} style={btn(false)}>✨ Autofill (best xP, affordable)</button>
          <button onClick={() => autoXI(md)} disabled={squad.length < 11} style={btn(false)}>⚡ Auto-pick XI ({gwLabel(md)})</button>
          <button onClick={exportPng} disabled={!starters.length || pngBusy} style={btn(false)}>{pngBusy ? "…rendering" : `📸 Save PNG (${HORIZON} GWs)`}</button>
          <button onClick={() => { if (confirm("Clear your whole squad?")) { setSquad([]); setStarters([]); setCaptain(null); setViceCaptain(null); setTransfers(0); setPendingOut(0); setSubbingId(null); setMenuId(null); } }} style={{ ...btn(false), color: "#ff6b6b", borderColor: "#ef444455" }}>Clear</button>
        </div>
        {squad.length >= 15 && <div style={{ fontSize: 11, color: DIM, marginTop: 8 }}>Transfers made: <b style={{ color: "#fff" }}>{transfers}</b> · 2 free/MD, then −4 each → projected hit <b style={{ color: transferHit ? "#ef4444" : "#4ade80" }}>−{transferHit}</b> · <button onClick={() => setTransfers(0)} style={{ background: "none", border: "none", color: "#f97316", cursor: "pointer", fontSize: 11, padding: 0 }}>reset (new gameweek)</button></div>}
      </div>

      <ScreenshotImport pool={pool} onApply={applyImport} mobile={mobile} />

      {/* MD tabs + total */}
      <div style={{ display: "flex", gap: 4, marginBottom: 10, alignItems: "center", flexWrap: "wrap" }}>
        {GW_IDX().map(i => <button key={i} onClick={() => setMd(i)} style={btn(md === i)}>{gwLabel(i)}</button>)}
        <span style={{ marginLeft: "auto", fontSize: 13, fontWeight: 800, color: "#fff" }}>{gwLabel(md)} projected: <span style={{ color: "#f97316" }}>{mdTotal(md)} xPts</span></span>
      </div>

      <div style={{ display:"flex", gap:14, alignItems:"flex-start", flexDirection: mobile?"column":"row", marginBottom:10 }}>
      <div style={{ flex:"1 1 0", minWidth:0 }}>
      {/* PITCH — selected starting XI in auto-formation + bench (shown on mobile too) */}
      {(
        <div style={{ marginBottom: 16 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 6 }}>
            <span style={{ fontSize: 13, fontWeight: 800, color: "#fff" }}>Starting XI {formationValid ? `· ${formationStr}` : `· ${starters.length}/11`} {!formationValid && <span style={{ color: "#eab308", fontWeight: 400, fontSize: 11 }}>(pick a valid XI: 1 GK, 3-5 DEF, 2-5 MID, 1-3 FWD)</span>}</span>
            <span style={{ fontSize: 11, color: DIM }}>tap a player = captain · {gwLabel(md)}: <b style={{ color: "#f97316" }}>{mdTotal(md)} xPts</b></span>
          </div>
          <div onClick={() => setMenuId(null)} style={{ position: "relative", width: "100%", maxWidth: 560, margin: "0 auto", aspectRatio: "3/4", background: "linear-gradient(#0a3d1f,#072d17)", border: "2px solid #1e6b3a", borderRadius: 10 }}>
            <div style={{ position: "absolute", top: "50%", left: 0, right: 0, height: 1, background: "#2e7d4f" }} />
            <div style={{ position: "absolute", left: "30%", right: "30%", bottom: 0, height: "14%", border: "1px solid #2e7d4f", borderBottom: "none" }} />
            {[["GK", 88], ["DEF", 70], ["MID", 48], ["FWD", 24]].flatMap(([ln, y]) => {
              const arr = starters.map(id => byId[id]).filter(p => p && p.pos === ln), n = arr.length;
              return arr.map((p, i) => {
                const x = n === 1 ? 50 : 50 + (i - (n - 1) / 2) * Math.min(22, 76 / (n - 1)), isC = captain === p.id, isVC = viceCaptain === p.id, pts = ptsOf(p, md), opp = oppOf(p, md);
                const bord = isC ? "3px solid #fbbf24" : isVC ? "3px solid #cbd5e1" : subbingId === p.id ? "3px dashed #f97316" : "2px solid #ffffff55";
                return (
                  <div key={p.id} style={{ position: "absolute", left: `${x}%`, top: `${y}%`, transform: "translate(-50%,-50%)", textAlign: "center", width: mobile?56:78, zIndex: menuId === p.id ? 30 : 1 }}>
                    <div onClick={(e) => { e.stopPropagation(); setSubbingId(null); setMenuId(menuId === p.id ? null : p.id); }} title="Tap for options"
                      style={{ width: mobile?40:46, height: mobile?40:46, margin: "0 auto", borderRadius: "50%", background: POS_COLOR[p.pos], display: "flex", alignItems: "center", justifyContent: "center", fontSize: mobile?11:12, fontWeight: 800, color: "#fff", border: bord, position: "relative", cursor: "pointer" }}>
                      {pts}
                      {isC && <span style={{ position: "absolute", top: -6, right: -6, width: 18, height: 18, fontSize: 10, fontWeight: 800, background: "#fbbf24", color: "#000", borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center" }}>C</span>}
                      {isVC && <span style={{ position: "absolute", top: -7, right: -8, minWidth: 18, height: 16, padding: "0 3px", fontSize: 8, fontWeight: 800, background: "#cbd5e1", color: "#000", borderRadius: 9, display: "flex", alignItems: "center", justifyContent: "center" }}>VC</span>}
                    </div>
                    <div style={{ fontSize: mobile?9:11, color: "#fff", fontWeight: 700, marginTop: 3, textShadow: "0 1px 3px #000", lineHeight: 1.1, maxWidth: mobile?56:78, marginLeft: "auto", marginRight: "auto", overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis" }}>{p.name}</div>
                    {opp && <div style={{ fontSize: 9, color: "#9fb4c9", textShadow: "0 1px 3px #000" }}>vs {opp}</div>}
                    {menuId === p.id && (
                      <div onClick={(e) => e.stopPropagation()} style={{ position: "absolute", left: "50%", top: 48, transform: "translateX(-50%)", background: "#0d1829", border: `1px solid ${BORDER}`, borderRadius: 8, padding: 4, display: "flex", flexDirection: "column", gap: 3, width: 128, boxShadow: "0 6px 16px #000b" }}>
                        <button onClick={() => { setCaptain(p.id); if (viceCaptain === p.id) setViceCaptain(null); setMenuId(null); }} style={{ ...btn(isC), padding: "5px 8px", textAlign: "left" }}>© Captain</button>
                        <button onClick={() => { setViceCaptain(p.id); if (captain === p.id) setCaptain(null); setMenuId(null); }} style={{ ...btn(isVC), padding: "5px 8px", textAlign: "left" }}>Ⓥ Vice-captain</button>
                        <button onClick={() => { setSubbingId(p.id); setMenuId(null); }} style={{ ...btn(false), padding: "5px 8px", textAlign: "left" }}>⇄ Sub out</button>
                      </div>
                    )}
                  </div>
                );
              });
            })}
            {starters.length === 0 && <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", color: "#cbd5e1", fontSize: 13, textAlign: "center", padding: 24 }}>Add players below and tap <b>&nbsp;sub→XI&nbsp;</b> to build your XI — or hit <b>&nbsp;Auto-pick XI</b>.</div>}
          </div>
          {/* bench */}
          <div style={{ marginTop: 10 }}>
            {subbingId ? (
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6, flexWrap: "wrap" }}>
                <span style={{ fontSize: 11, color: "#fbbf24" }}>Subbing out <b>{byId[subbingId]?.name}</b> — tap a highlighted replacement:</span>
                <button onClick={() => setSubbingId(null)} style={{ ...btn(false), padding: "3px 8px" }}>cancel</button>
              </div>
            ) : (
              <div style={{ fontSize: 10, letterSpacing: 2, color: DIM, fontFamily: MONO, marginBottom: 6 }}>BENCH ({benchPlayers.length}) — tap to move into XI</div>
            )}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {benchPlayers.length === 0 ? <span style={{ fontSize: 11, color: DIM }}>No substitutes yet.</span>
                : benchPlayers.map(p => {
                  const canIn = subbingId ? validReplacement(subbingId, p.id) : false;
                  const dim = subbingId && !canIn;
                  return (
                    <div key={p.id} onClick={() => { if (subbingId) { if (canIn) doSub(subbingId, p.id); } else toggleStarter(p.id); }}
                      title={subbingId ? (canIn ? "Swap in" : "Can't swap — would break the formation") : "Move into starting XI"}
                      style={{ background: CARD, border: `1px solid ${canIn ? "#22c55e" : BORDER}`, borderRadius: 8, padding: "6px 10px", cursor: dim ? "not-allowed" : "pointer", minWidth: 130, opacity: dim ? 0.4 : 1, boxShadow: canIn ? "0 0 8px #22c55e55" : "none" }}>
                      <div style={{ fontSize: 12, color: "#fff", fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 150 }}><span style={{ color: POS_COLOR[p.pos], fontFamily: MONO, fontSize: 10 }}>{p.pos}</span> {flagOf(p)} {p.name}</div>
                      <div style={{ fontSize: 10, color: DIM }}>{ptsOf(p, md)} xP · £{p.price}m</div>
                    </div>
                  );
                })}
            </div>
          </div>
        </div>
      )}
      </div>{/* left: pitch + bench */}
      <div style={{ flex:"1 1 0", minWidth:0 }}>
      <div style={{ fontSize:11, letterSpacing:1, color:DIM, fontFamily:MONO, marginBottom:6 }}>YOUR SQUAD ({squad.length}/15) — toggle XI / captain</div>
      {/* squad by position + add buttons */}
      {POS_ORDER.map(pos => (
        <div key={pos} style={{ marginBottom: 10 }}>
          <div style={{ fontSize: 10, letterSpacing: 1, color: POS_COLOR[pos], fontFamily: MONO, marginBottom: 4 }}>{pos} ({countPos(pos)}/{PL_LIMITS[pos]})</div>
          <div style={{ display: "grid", gridTemplateColumns: mobile ? "1fr" : "repeat(auto-fill,minmax(300px,1fr))", gap: 6 }}>
            {sp.filter(p => p.pos === pos).sort((a, b) => ptsOf(b, md) - ptsOf(a, md)).map(SquadCard)}
            {countPos(pos) < PL_LIMITS[pos] && <button onClick={() => { setPickPos(pos); setPickQ(""); setPickMax(""); }} style={{ ...btn(pickPos === pos), padding: "10px", borderStyle: "dashed" }}>+ Add {pos}</button>}
          </div>
        </div>
      ))}
      </div>{/* right: squad selection */}
      </div>{/* pitch + squad 2-col */}

      {/* inline picker */}
      {pickPos && (
        <div style={{ background: CARD, border: `1px solid #f9731655`, borderRadius: 10, padding: 12, marginBottom: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
            <b style={{ color: "#fff", fontSize: 13 }}>Add a {pickPos} — highest {gwLabel(md)} xP first</b>
            <button onClick={() => setPickPos(null)} style={{ ...btn(false), padding: "4px 8px" }}>close</button>
          </div>
          <div style={{ display: "flex", gap: 8, marginBottom: 8, flexWrap: "wrap", alignItems: "center" }}>
            <input autoFocus placeholder="Search player or team…" value={pickQ} onChange={e => setPickQ(e.target.value)} style={{ flex: "1 1 160px", minWidth: 0, background: "#0a121f", border: `1px solid ${BORDER}`, borderRadius: 6, padding: "8px 10px", color: TEXT, fontFamily: "inherit", fontSize: 13 }} />
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: DIM, whiteSpace: "nowrap" }} title="Hide players above this price. This is a display filter only — it does not change what you can afford.">Max £
              <input type="number" min="0" step="0.1" placeholder="any" value={pickMax} onChange={e => setPickMax(e.target.value)} style={{ width: 64, background: "#0a121f", border: `1px solid ${BORDER}`, borderRadius: 6, padding: "8px 8px", color: TEXT, fontFamily: "inherit", fontSize: 13 }} />m
            </label>
            <span style={{ fontSize: 10, color: DIM }}>you can afford ≤ £{remaining}m</span>
          </div>
          {(() => {
            // Two SEPARATE numbers. `budget` is what you can afford and only greys a row out;
            // `ceiling` is the Max £ box, a pure display filter. They used to be collapsed into
            // one `Math.min(remaining, pickMax)`, which meant the Max £ box could only ever
            // make the list smaller: typing 8 with £4.8m banked still capped everything at 4.8,
            // so Hall at £5.1m stayed invisible no matter what you typed.
            const budget = remaining;
            const ceiling = pickMax !== "" && +pickMax > 0 ? +pickMax : Infinity;
            const q = pickQ.trim().toLowerCase();
            // Never silently drop a player. Filtering the unaffordable OUT made the tool look
            // like it did not know them: with a full squad and £0.2m banked, searching "Hall"
            // returned nothing even though he is the 24th-best defender in the file. Show them,
            // greyed, with the shortfall — and lift the 40-row cap whenever a search is active.
            const all = (pool || [])
              .filter(p => p.pos === pickPos && !squad.includes(p.id) && p.price <= ceiling + 1e-9)
              .filter(p => !q || p.name.toLowerCase().includes(q) || p.team.toLowerCase().includes(q))
              .map(p => ({ p, s: ptsOf(p, md), over: +(p.price - budget).toFixed(1) }))
              .sort((a, b) => (a.over > 0) - (b.over > 0) || b.s - a.s);
            const shown = q ? all.slice(0, 120) : all.slice(0, 40);
            const hidden = all.length - shown.length;
            return (
          <div style={{ maxHeight: 280, overflowY: "auto", display: "flex", flexDirection: "column", gap: 4 }}>
            {shown.length === 0 && <div style={{ fontSize: 12, color: DIM, padding: "10px 4px" }}>No {pickPos} matches “{pickQ}”.</div>}
            {shown.map(({ p, s, over }) => {
                // Every row is pickable, including the ones over budget — the bank shown here
                // is an estimate. Over-budget is priced in amber and takes the total red.
                const afford = over <= 0;
                return (
                <div key={p.id} onClick={() => addPlayer(p)}
                     title={afford ? "" : `£${over}m over the £${remaining}m this planner thinks you have — you can still pick him, the total just goes red`}
                     style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 8px", borderRadius: 6,
                              cursor: "pointer", opacity: afford ? 1 : 0.72,
                              border: `1px solid ${afford ? BORDER + "33" : "#eab30833"}` }}>
                  <span style={{ color: "#fff", fontSize: 13, fontWeight: 600, flex: "1 1 auto", minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{flagOf(p)} {p.name} {scoutEligible(p) && "🔍"}</span>
                  <span style={{ fontSize: 11, color: DIM }}>{p.team}</span>
                  <span style={{ fontSize: 11, color: afford ? "#94a3b8" : "#eab308" }}>£{p.price}m{afford ? "" : ` (+${over})`}</span>
                  <span style={{ fontSize: 12, color: s > 6 ? "#f97316" : s > 4 ? "#22c55e" : DIM, fontWeight: 700, width: 34, textAlign: "right" }}>{s}</span>
                </div>
              ); })}
            {hidden > 0 && <div style={{ fontSize: 10.5, color: DIM, padding: "4px 6px" }}>
              {hidden} more — {q ? "narrow the search" : "type a name to see the rest"}</div>}
          </div>
          ); })()}
        </div>
      )}

      {/* watchlist (highlighted in the Players tab) → quick-add to squad */}
      <WatchlistBox players={pool} watch={watch} toggleWatch={toggleWatch} md={md} onPick={(p) => addPlayer(p)} pickLabel="+ add" />

      {/* suggested transfers */}
      <div style={{ background: CARD, border: `1px solid ${BORDER}`, borderRadius: 10, padding: 12, marginTop: 6 }}>
        <div style={{ fontSize: 12, fontWeight: 800, color: "#fff", marginBottom: 2 }}>💡 Suggested transfers — {gwLabel(md)}–{gwLabel(HORIZON - 1)} (🔍 = scout upgrade)</div>
        <div style={{ fontSize: 10, color: DIM, marginBottom: 7 }}>
          Gain is the change in your <b>best legal XI</b> summed over {gwLabel(md)}–{gwLabel(HORIZON - 1)}, so an upgrade that only ever sits on your bench scores nothing.
          Same-bracket swaps (within £{SIDEWAYS}m) are listed first. Each row is an independent single swap, checked for the 3-per-club limit and availability.
        </div>
        {sp.length < 11 ? <div style={{ fontSize: 12, color: DIM }}>Fill your squad to see transfer suggestions.</div>
          : suggestions.length === 0 ? <div style={{ fontSize: 12, color: DIM }}>No swap gains more than {MIN_GAIN} xP over {gwLabel(md)}–{gwLabel(HORIZON - 1)} — your squad looks optimal, and anything smaller than that is inside the model&rsquo;s error.</div>
            : suggestions.map((sg, i) => {
              const side = sg.dPrice <= SIDEWAYS;
              return (
              <div key={i} style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 0", borderTop: i ? `1px solid ${BORDER}33` : "none", fontSize: 12, flexWrap: "wrap" }}>
                <span title={side ? (sg.dPrice < -0.05 ? "Frees money" : "Same price bracket") : "Costs money"}
                  style={{ fontFamily: MONO, fontSize: 9, padding: "2px 5px", borderRadius: 4, whiteSpace: "nowrap", color: side ? "#4ade80" : "#eab308", border: `1px solid ${side ? "#4ade8055" : "#eab30855"}` }}>
                  {sg.dPrice > 0 ? `+£${sg.dPrice.toFixed(1)}m` : sg.dPrice < 0 ? `−£${Math.abs(sg.dPrice).toFixed(1)}m` : "£0.0m"}
                </span>
                <span style={{ color: "#ff8c42", flex: "1 1 120px" }}>OUT {sg.outP.name} <span style={{ color: DIM }}>(£{sg.outP.price}m)</span></span>
                <span style={{ color: "#4ade80", flex: "1 1 120px" }}>IN {sg.inP.name} {scoutEligible(sg.inP) && "🔍"} <span style={{ color: DIM }}>(£{sg.inP.price}m)</span></span>
                <span title={`+${sg.gain} xP over ${gwLabel(md)}–${gwLabel(HORIZON - 1)} · ${sg.gwGain >= 0 ? "+" : ""}${sg.gwGain} in ${gwLabel(md)} alone`}
                  style={{ color: "#f97316", fontWeight: 700, fontFamily: MONO }}>+{sg.gain.toFixed(1)}</span>
                <button onClick={() => applySwap(sg.outP.id, sg.inP.id)} style={{ ...btn(false), padding: "4px 8px" }}>apply</button>
              </div>
            ); })}
      </div>
      <div style={{ fontSize: 10, color: "#475569", marginTop: 10, fontStyle: "italic" }}>xP projections reuse the dashboard model (per-MD fixture odds, role shift, minutes) and include a projected scout bonus (+2 if &lt;5% owned and &gt;4 pts). Suggestions ignore the 4-point hit and the value of holding a free transfer — a gain under about 4 is not worth taking a hit for. Plan only — verify against the AI Lineups and News tabs.</div>
    </div>
  );
}

// ─── TAB: ODDS (model-implied match + scorer/assist probabilities, GW1–3) ─────────
function OddsTab({ pool, lineups, mobile }) {
  const [md, setMd] = useState(NEXT_MD);
  if (!pool || !pool.length) return <div style={{ color: DIM }}>No data.</div>;
  const teams = {};
  pool.forEach(p => {
    if (!teams[p.team]) teams[p.team] = { flag: lineups?.teams?.[p.team]?.flag || TEAM_FLAG[p.team] || p.nat || "", fx: {}, players: [] };
    teams[p.team].players.push(p);
    (p.fixtures || []).forEach((f, idx) => { teams[p.team].fx[idx] = f; });   // key by 0-based MD index (matches mdScore)
  });
  const seen = new Set(), matches = [];
  Object.entries(teams).forEach(([t, info]) => {
    const f = info.fx[md]; if (!f) return;
    const key = [t, f.opponent].sort().join("|");
    if (seen.has(key)) return; seen.add(key);
    matches.push({ a: t, b: f.opponent, fa: f });
  });
  matches.sort((x, y) => Math.max(y.fa.oddsWin, y.fa.oddsLoss) - Math.max(x.fa.oddsWin, x.fa.oddsLoss));
  const pct = v => Math.round((v || 0) * 100);
  const flag = t => teams[t]?.flag || "";
  const scorers = (mt) => {
    const ps = [...(teams[mt.a]?.players || []), ...(teams[mt.b]?.players || [])]
      .map(p => ({ p, ...mdScorerProb(p, md) })).filter(x => x.pGoal > 0.03);
    return { goals: ps.slice().sort((a, b) => b.pGoal - a.pGoal).slice(0, 5), assists: ps.slice().sort((a, b) => b.pAssist - a.pAssist).slice(0, 3) };
  };
  const Row = ({ g, key2 }) => (
    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, padding: "2px 0" }}>
      <span style={{ color: "#e2e8f0", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{g.p.name} <span style={{ color: DIM, fontSize: 10 }}>{g.p.team}</span></span>
      <span style={{ color: g[key2] > 0.4 ? "#f97316" : g[key2] > 0.22 ? "#22c55e" : DIM, fontWeight: 700, flex: "0 0 auto", marginLeft: 8 }}>{pct(g[key2])}%</span>
    </div>
  );
  return (
    <div>
      <div style={{ fontSize: 16, fontWeight: 800, color: "#fff" }}>🎲 Match Odds & Scorer Probabilities</div>
      <div style={{ fontSize: 11, color: DIM, marginBottom: 10 }}>Model-implied probabilities (Poisson on the xG/xA model) — not bookmaker lines. Group stage · {matches.length} fixtures.</div>
      <div style={{ display: "flex", gap: 4, marginBottom: 12, alignItems: "center" }}>
        {GW_IDX().map(i => <button key={i} onClick={() => setMd(i)} style={{ padding: "7px 16px", borderRadius: 6, fontFamily: "inherit", fontSize: 13, cursor: "pointer", fontWeight: md === i ? 700 : 400, border: `1px solid ${md === i ? "#f97316" : BORDER}`, background: md === i ? "#f9731618" : "transparent", color: md === i ? "#f97316" : DIM }}>{gwLabel(i)}</button>)}
        <span style={{ marginLeft: "auto", fontSize: 11, color: DIM }}>{gwDateLabel(md)}</span>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: mobile ? "1fr" : "repeat(auto-fill,minmax(330px,1fr))", gap: 12 }}>
        {matches.map((mt, i) => {
          const fa = mt.fa, wA = fa.oddsWin, dr = fa.oddsDraw, wB = fa.oddsLoss;
          const csA = csFromFixture(fa), csB = wB * 0.72 + dr * 0.28;
          const { goals, assists } = scorers(mt);
          return (
            <div key={i} style={{ background: CARD, border: `1px solid ${BORDER}`, borderRadius: 10, padding: "12px 14px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 13, fontWeight: 700, color: "#fff", marginBottom: 8, gap: 6 }}>
                <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{flag(mt.a)} {mt.a}</span>
                <span style={{ color: DIM, fontSize: 10, flex: "0 0 auto" }}>vs</span>
                <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", textAlign: "right" }}>{mt.b} {flag(mt.b)}</span>
              </div>
              <div style={{ display: "flex", height: 8, borderRadius: 4, overflow: "hidden", marginBottom: 4 }}>
                <div style={{ width: `${pct(wA)}%`, background: "#22c55e" }} />
                <div style={{ width: `${pct(dr)}%`, background: "#475569" }} />
                <div style={{ width: `${pct(wB)}%`, background: "#3b82f6" }} />
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, marginBottom: 8 }}>
                <span style={{ color: "#4ade80" }}>{pct(wA)}% W</span><span style={{ color: DIM }}>{pct(dr)}% D</span><span style={{ color: "#60a5fa" }}>{pct(wB)}% W</span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: "#94a3b8", marginBottom: 8, borderBottom: `1px solid ${BORDER}`, paddingBottom: 8 }}>
                <span>🧤 {mt.a}: <b style={{ color: csA > 0.4 ? "#4ade80" : TEXT }}>{pct(csA)}%</b> CS</span>
                <span>🧤 {mt.b}: <b style={{ color: csB > 0.4 ? "#4ade80" : TEXT }}>{pct(csB)}%</b> CS</span>
              </div>
              <div style={{ fontSize: 10, letterSpacing: 1, color: DIM, marginBottom: 4, fontFamily: MONO }}>⚽ ANYTIME SCORER</div>
              {goals.length ? goals.map((g, j) => <Row key={j} g={g} key2="pGoal" />) : <div style={{ fontSize: 11, color: DIM }}>—</div>}
              <div style={{ fontSize: 10, letterSpacing: 1, color: DIM, margin: "8px 0 4px", fontFamily: MONO }}>🅰 ANYTIME ASSIST</div>
              {assists.length ? assists.map((g, j) => <Row key={j} g={g} key2="pAssist" />) : <div style={{ fontSize: 11, color: DIM }}>—</div>}
            </div>
          );
        })}
      </div>
      <div style={{ fontSize: 10, color: "#475569", marginTop: 12, fontStyle: "italic" }}>Win/draw/loss from odds-derived fixture probabilities. Clean sheet = win×0.72 + draw×0.28. Anytime scorer/assist = 1 − e^(−λ), λ = expected goals/assists this match (xG/xA × minutes × fixture goal-context). Model estimates, not betting advice.</div>
    </div>
  );
}

// ─── HOME ────────────────────────────────────────────────────────────────────────
// Six charts plus an availability list, built from dashboard.json (see ../make_dashboard.py).
// Every panel states its own source. A panel with no data says so rather than rendering empty.
const H_BLUE = "#3b82f6", H_GREEN = "#22c55e", H_RED = "#ef4444", H_AMBER = "#f59e0b";

function Seg({ opts, v, set, mobile }) {
  return (
    <span style={{ display: "inline-flex", gap: 2, background: "#0a1424", border: `1px solid ${BORDER}`, borderRadius: 6, padding: 2 }}>
      {opts.map(([k, label]) => (
        <button key={k} onClick={() => set(k)} aria-pressed={v === k}
          style={{ fontFamily: MONO, fontSize: mobile ? 9.5 : 10, letterSpacing: ".04em", border: 0, cursor: "pointer",
            padding: mobile ? "4px 7px" : "4px 10px", borderRadius: 4,
            background: v === k ? CARD : "transparent", color: v === k ? "#fff" : DIM, fontWeight: v === k ? 700 : 400 }}>
          {label}
        </button>
      ))}
    </span>
  );
}

function Bar({ v, max, color, h = 13, lo = 0, floor = 0 }) {
  const span = Math.max(max - lo, 1e-6);
  const w = Math.max(0, Math.min(100, ((v - lo) / span) * (100 - floor) + floor));
  return (
    <span style={{ display: "block", flex: 1, height: h, background: "#0a1424", borderRadius: 3, overflow: "hidden" }}>
      <span style={{ display: "block", width: `${w}%`, height: "100%", background: color, borderRadius: "0 3px 3px 0" }} />
    </span>
  );
}

function Empty({ what }) {
  return <div style={{ fontSize: 11, color: DIM, fontStyle: "italic", padding: "8px 0" }}>No data for {what} in this build. The panel is intentionally blank rather than showing stale numbers.</div>;
}

function Panel({ n, title, sub, right, children, mobile }) {
  return (
    <div style={{ background: CARD, border: `1px solid ${BORDER}`, borderRadius: 10, padding: mobile ? "12px 12px" : "14px 16px", marginBottom: 14 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginBottom: 2, flexWrap: "wrap" }}>
        <span style={{ fontFamily: MONO, fontSize: 10, color: "#f97316" }}>{n}</span>
        <span style={{ fontSize: mobile ? 13 : 14, fontWeight: 700, color: "#fff" }}>{title}</span>
        <span style={{ marginLeft: "auto" }}>{right}</span>
      </div>
      <div style={{ fontSize: 11, color: DIM, marginBottom: 10, lineHeight: 1.5 }}>{sub}</div>
      {children}
    </div>
  );
}

// heat chip for a single fixture cell — blue = good for the side you are viewing
function fxChip(v, lo, hi, invert) {
  let t = (v - lo) / Math.max(hi - lo, 1e-6);
  if (invert) t = 1 - t;
  t = Math.max(0, Math.min(1, t));
  const a = (0.14 + t * 0.62).toFixed(2);
  return `rgba(59,130,246,${a})`;
}

function HomeTab({ d, mobile }) {
  const [fxMode, setFxMode] = useState("att");
  const [xpMode, setXpMode] = useState("xp");
  const [spOpen, setSpOpen] = useState(false);

  if (!d) return <div style={{ fontSize: 12, color: DIM }}>dashboard.json not found. Run make_dashboard_v2.py.</div>;
  if (!d.meta) return (
    <div style={{ fontSize: 12, color: DIM, lineHeight: 1.6 }}>
      This build of the Home tab expects the v2 dashboard schema and the file on disk is the old one.
      Rebuild it with <span style={{ fontFamily: MONO, color: TEXT }}>make_dashboard_v2.py</span>.
    </div>
  );

  const M = d.meta, R = M.reliability || {};
  const row = { display: "flex", alignItems: "center", gap: 8, padding: "5px 0", borderBottom: `1px solid ${BORDER}` };
  const num = { width: 42, textAlign: "right", fontSize: 12, fontFamily: MONO };
  const nameCell = { width: mobile ? 86 : 116, fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };

  // ── 01 next gameweek ──
  const nx = d.next || [];
  const maxF = Math.max(...nx.map(r => r.xgf), 1);

  // ── 02 fixture difficulty ──
  const att = fxMode === "att";
  const fixt = [...(d.fixtures || [])].sort((a, b) => att ? b.att - a.att : a.def - b.def);
  const cells = fixt.flatMap(t => t.fx.map(f => att ? f.xgf : f.xga));
  const lo = Math.min(...cells), hi = Math.max(...cells);
  // one "higher is better" scale so the attack and defence views are directly comparable
  const good = t => att ? t.att : -t.def;
  const goods = fixt.map(good);
  const gLo = Math.min(...goods), gHi = Math.max(...goods);

  // ── 03 expected points / value ──
  const list = xpMode === "xp" ? (d.xpts || []) : (d.value || []);
  const barVals = list.map(r => xpMode === "xp" ? r.xp : r.vpm);
  const maxBar = Math.max(...barVals, 1), loBar = Math.min(...barVals);

  // ── 04 outliers ──
  const O = d.outliers || {};
  const outCols = [
    ["npxGI per 90", O.npxgi, H_BLUE, "non-penalty xG + xA"],
    ["DefCon hit rate", O.defcon, H_GREEN, "P(clearing threshold)"],
    ["Shots in box per 90", O.box, H_AMBER, "inside the area only"],
  ];

  const SP = (d.setpiece && d.setpiece.teams) || [];
  const spShown = spOpen ? SP : SP.slice(0, 6);

  return (
    <div>
      {/* ── header ── */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: mobile ? 6 : 10, alignItems: "baseline", marginBottom: 4 }}>
        <span style={{ fontSize: 16, fontWeight: 800, color: "#fff" }}>Gameweek {M.gw}</span>
        {M.current_gw && M.current_gw !== M.gw && (
          <span style={{ fontFamily: MONO, fontSize: 10, color: H_AMBER, border: `1px solid ${H_AMBER}55`,
            borderRadius: 4, padding: "1px 6px" }}>
            GW{M.current_gw} {M.current_state === "in_progress" ? "in progress" : "complete"}
          </span>
        )}
        <span style={{ fontSize: 11, color: DIM }}>
          planning {M.horizon} gameweeks · built {String(M.built_at).slice(0, 10)}
        </span>
      </div>
      <div style={{ fontSize: 10.5, color: "#475569", marginBottom: 14, lineHeight: 1.6, fontFamily: MONO }}>
        form read through GW{M.data_through} ({M.data_through} games) — reliability of that sample:
        {" "}team xG <span style={{ color: DIM }}>{R.xg}</span>
        {" · "}team xGC <span style={{ color: DIM }}>{R.xgc}</span>
        {" · "}DefCon rate <span style={{ color: H_GREEN }}>{R.defcon}</span>
        <span style={{ color: "#334155" }}> — trust the DefCon column about three times as far as the defensive one.</span>
      </div>

      {/* ── 01 next gameweek ── */}
      <Panel n="01" mobile={mobile}
        title={`Gameweek ${M.gw} — projected goal rates`}
        sub={d.market && d.market.available
          ? `Market-implied, solved from ${d.market.source}. Highest first.`
          : (d.market ? d.market.note : "")}
        right={<span style={{ fontFamily: MONO, fontSize: 9.5, color: d.market && d.market.available ? H_GREEN : DIM,
          border: `1px solid ${BORDER}`, borderRadius: 4, padding: "2px 7px" }}>
          {d.market && d.market.available ? "market" : "model"}
        </span>}>
        {nx.map(r => (
          <div key={r.t} style={row}>
            <span style={{ width: 34, fontSize: 11, fontWeight: 700 }}>{r.t}</span>
            <span style={{ width: mobile ? 50 : 62, fontSize: 10, color: DIM }}>{r.ha} v {r.opp}</span>
            <Bar v={r.xgf} max={maxF} color={H_BLUE} />
            <span style={num}>{r.xgf.toFixed(2)}</span>
            {!mobile && <span style={{ width: 54, textAlign: "right", fontSize: 10, color: DIM, fontFamily: MONO }}>
              {r.xga.toFixed(2)} ag
            </span>}
            <span style={{ width: 40, textAlign: "right", fontSize: 11, fontFamily: MONO, color: H_GREEN }}>
              {Math.round(r.pcs * 100)}%
            </span>
          </div>
        ))}
        <div style={{ fontSize: 10, color: "#475569", marginTop: 8, fontStyle: "italic" }}>
          Right-hand column is clean-sheet probability under a Poisson assumption.
        </div>
      </Panel>

      {/* ── 02 fixture difficulty ── */}
      <Panel n="02" mobile={mobile}
        title={`Fixture difficulty, GW${M.gw}–${M.gw + M.horizon - 1}`}
        sub={(M.notes && M.notes.fixtures) || ""}
        right={<Seg mobile={mobile} v={fxMode} set={setFxMode}
          opts={[["att", "for attackers"], ["def", "for defenders"]]} />}>
        {fixt.map(t => (
          <div key={t.t} style={{ display: "grid", gridTemplateColumns: mobile ? "32px 1fr 44px" : "38px 92px 1fr 52px",
            gap: 7, alignItems: "center", padding: "5px 0", borderBottom: `1px solid ${BORDER}` }}>
            <div style={{ fontSize: 11, fontWeight: 700 }}>{t.t}</div>
            {!mobile && <Bar h={11} color={att ? H_BLUE : H_GREEN}
              v={good(t)} lo={gLo} max={gHi} floor={8} />}
            <div style={{ display: "flex", gap: 3, alignItems: "center", flexWrap: "wrap" }}>
              {t.fx.map(f => (
                <span key={f.gw}
                  title={`GW${f.gw} ${f.ha} v ${f.opp} — ${f.xgf.toFixed(2)} xG for, ${f.xga.toFixed(2)} against, ${Math.round(f.pcs * 100)}% clean sheet`}
                  style={{ fontSize: 9.5, padding: "2px 5px", borderRadius: 3, fontFamily: MONO, whiteSpace: "nowrap",
                    background: fxChip(att ? f.xgf : f.xga, lo, hi, !att), color: TEXT }}>
                  {f.opp}{f.ha === "A" ? <span style={{ opacity: .55 }}>·a</span> : ""}
                </span>
              ))}
            </div>
            <div style={{ textAlign: "right", fontSize: 11, fontFamily: MONO, color: att ? H_BLUE : H_GREEN }}>
              {att ? t.att.toFixed(1) : t.def.toFixed(1)}
            </div>
          </div>
        ))}
        <div style={{ fontSize: 10, color: "#475569", marginTop: 9, lineHeight: 1.5, fontStyle: "italic" }}>
          Attack and defence are scored separately because one fixture can be good for a club's forwards and bad for
          its defenders. Totals are projected xG over the {M.horizon} gameweeks{att ? " scored" : " conceded"};
          {att ? " higher is better." : " lower is better."} Home games this window range
          {" "}{Math.min(...fixt.map(t => t.nH))}&ndash;{Math.max(...fixt.map(t => t.nH))} per club.
        </div>
      </Panel>

      {/* ── 03 expected points ── */}
      <Panel n="03" mobile={mobile}
        title={`Best picks, GW${M.gw}–${M.gw + M.horizon - 1}`}
        sub={(M.notes && M.notes.xpts) || ""}
        right={<Seg mobile={mobile} v={xpMode} set={setXpMode}
          opts={[["xp", "total points"], ["vpm", "per £m"]]} />}>
        {list.map((r, i) => (
          <div key={r.n + r.t} style={row}>
            <span style={{ width: 16, fontSize: 10, color: DIM, fontFamily: MONO }}>{i + 1}</span>
            <span style={nameCell}>{r.n}{r.flag ? <span style={{ color: H_AMBER, fontSize: 9 }}> ●</span> : null}</span>
            <span style={{ width: 28, fontSize: 10, color: DIM }}>{r.t}</span>
            {!mobile && <span style={{ width: 26, fontSize: 10, color: DIM }}>{r.pos}</span>}
            <span style={{ width: 30, fontSize: 10, color: DIM, fontFamily: MONO }}>{r.pr.toFixed(1)}</span>
            {!mobile && <span style={{ width: 38, fontSize: 10, color: DIM, fontFamily: MONO }}>{r.own.toFixed(1)}%</span>}
            <Bar v={xpMode === "xp" ? r.xp : r.vpm} max={maxBar} lo={loBar} floor={8} color={xpMode === "xp" ? H_BLUE : H_GREEN} />
            <span style={num}>{xpMode === "xp" ? r.xp.toFixed(1) : r.vpm.toFixed(2)}</span>
            {!mobile && <span style={{ width: 54, textAlign: "right", fontSize: 10, color: DIM, fontFamily: MONO, whiteSpace: "nowrap" }}>
              {xpMode === "xp" ? `${r.vpm.toFixed(2)}/m` : `${r.xp.toFixed(1)} tot`}
            </span>}
          </div>
        ))}
        <div style={{ fontSize: 10, color: "#475569", marginTop: 9, fontStyle: "italic" }}>
          {xpMode === "xp"
            ? "Ranked on total projected points. Switch to per £m for the value order — it reorders this list substantially, because the projection correlates only 0.39 with price."
            : "Ranked on points per £m, filtered to players projected above 3.4 points a gameweek so it is not cheap bench fodder. An amber dot marks a player currently carrying a flag."}
        </div>
      </Panel>

      {/* ── 04 outliers ── */}
      <Panel n="04" mobile={mobile}
        title={`Form through GW${M.data_through}`}
        sub={(M.notes && M.notes.outliers) || ""}>
        <div style={{ display: "grid", gridTemplateColumns: mobile ? "1fr" : "repeat(3,minmax(0,1fr))", gap: 10 }}>
          {outCols.map(([label, listc, col, hint]) => (
            <div key={label} style={{ background: "#0a1424", borderRadius: 8, padding: "9px 11px" }}>
              <div style={{ fontSize: 10.5, color: TEXT, fontWeight: 700, marginBottom: 1 }}>{label}</div>
              <div style={{ fontSize: 9.5, color: "#475569", marginBottom: 7 }}>{hint}</div>
              {(listc || []).map(p => (
                <div key={p.n} style={{ padding: "4px 0", borderBottom: `1px solid #10203a` }}>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                    <span style={{ fontSize: 11.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {p.n} <span style={{ color: DIM, fontSize: 9 }}>{p.t} {p.pos}</span>
                    </span>
                    <span style={{ fontSize: 11.5, fontWeight: 700, fontFamily: MONO, color: col }}>
                      {label.startsWith("DefCon") ? `${Math.round(p.v * 100)}%` : p.v.toFixed(2)}
                    </span>
                  </div>
                  <div style={{ fontSize: 9.5, color: "#475569", fontFamily: MONO }}>
                    {p.sub} · £{p.pr.toFixed(1)}m · {p.own.toFixed(1)}%
                  </div>
                </div>
              ))}
            </div>
          ))}
        </div>
      </Panel>

      {/* ── 05 set pieces ── */}
      <Panel n="05" mobile={mobile}
        title="Set-piece targeting"
        sub={(M.notes && M.notes.setpiece) || ""}>
        {spShown.map(t => (
          <div key={t.t} style={{ padding: "7px 0", borderBottom: `1px solid ${BORDER}` }}>
            <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginBottom: 3, flexWrap: "wrap" }}>
              <span style={{ width: 34, fontSize: 11, fontWeight: 700 }}>{t.t}</span>
              <span style={{ fontSize: 10, color: DIM, fontFamily: MONO }}>{t.sh} shots · {t.xg.toFixed(2)} xG</span>
              {t.dl.length > 0 && (
                <span style={{ fontSize: 10, color: "#475569", marginLeft: "auto" }}>
                  delivered by <span style={{ color: DIM }}>{t.dl.map(x => x.n.split(" ").slice(-1)[0]).join(", ")}</span>
                </span>
              )}
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", paddingLeft: mobile ? 0 : 42 }}>
              {t.tg.map(g => (
                <span key={g.n} title={`${g.sh} dead-ball shots, ${g.hd} headed, ${g.xg.toFixed(2)} xG`}
                  style={{ fontSize: 10.5, padding: "3px 7px", borderRadius: 4, background: "#0a1424",
                    border: `1px solid ${BORDER}`, whiteSpace: "nowrap" }}>
                  {g.n}
                  <span style={{ color: DIM, fontFamily: MONO, fontSize: 9.5 }}> {g.sh}sh</span>
                  {g.hd > 0 && <span style={{ color: H_AMBER, fontFamily: MONO, fontSize: 9.5 }}> {g.hd}hd</span>}
                  <span style={{ color: H_BLUE, fontFamily: MONO, fontSize: 9.5 }}> {g.xg.toFixed(2)}</span>
                  {g.pr ? <span style={{ color: "#475569", fontFamily: MONO, fontSize: 9.5 }}> £{g.pr.toFixed(1)}</span> : null}
                </span>
              ))}
            </div>
          </div>
        ))}
        {SP.length > 6 && (
          <button onClick={() => setSpOpen(o => !o)}
            style={{ marginTop: 9, background: "transparent", border: `1px solid ${BORDER}`, borderRadius: 5,
              color: DIM, fontFamily: MONO, fontSize: 10, padding: "5px 10px", cursor: "pointer" }}>
            {spOpen ? "show fewer" : `show all ${SP.length} clubs`}
          </button>
        )}
        <div style={{ fontSize: 10, color: "#475569", marginTop: 9, lineHeight: 1.5, fontStyle: "italic" }}>
          Volume is not quality: a player with many dead-ball shots but little xG is arriving on deliveries that land
          in poor positions. Sorted by total dead-ball xG created.
        </div>
      </Panel>

      {/* ── 06 availability ── */}
      <Panel n="06" mobile={mobile}
        title="Availability"
        sub={`Ruled out for all ${M.horizon} gameweeks, then players missing part of the window, ranked by the points at stake. Return dates are parsed from the FPL feed.`}>
        {(d.inj.out || []).length > 0 && <>
          <div style={{ fontSize: 10, color: H_RED, marginBottom: 5, fontWeight: 700 }}>Out for the whole window</div>
          <ul style={{ margin: "0 0 12px", paddingLeft: 17, fontSize: 12, lineHeight: 1.7 }}>
            {d.inj.out.map(r => (
              <li key={r.n} style={{ marginBottom: 3 }}>
                <span style={{ fontWeight: 700 }}>{r.n}</span> <span style={{ color: DIM, fontSize: 10 }}>{r.t}</span>
                {" — "}<span style={{ color: DIM }}>{r.news}</span>
                <span style={{ color: "#475569", fontSize: 10 }}> · {r.own.toFixed(1)}% owned</span>
              </li>
            ))}
          </ul>
        </>}
        <div style={{ fontSize: 10, color: H_AMBER, marginBottom: 5, fontWeight: 700 }}>Missing part of the window</div>
        {(d.inj.doubtful || []).length === 0 ? <Empty what="doubtful players" /> : (
          <ul style={{ margin: 0, paddingLeft: 17, fontSize: 12, lineHeight: 1.7 }}>
            {d.inj.doubtful.map(r => (
              <li key={r.n} style={{ marginBottom: 3 }}>
                <span style={{ fontWeight: 700 }}>{r.n}</span> <span style={{ color: DIM, fontSize: 10 }}>{r.t}</span>
                {" — "}<span style={{ color: DIM }}>{r.news || "flagged"}</span>
                <span style={{ color: "#475569", fontSize: 10 }}>
                  {" "}· available {r.gw} of {M.horizon} · {r.own.toFixed(1)}% owned · {r.risk.toFixed(1)} xPts
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}

// ─── MAIN APP ────────────────────────────────────────────────────────────────────
export default function App() {
  const [tab, setTab] = useState("home");
  const [dash, setDash] = useState(null);
  const [riskMode, setRiskMode] = useState("balanced");
  const [posFilter, setPosFilter] = useState("ALL");
  const [sortBy, setSortBy] = useState("displayPts");
  const [search, setSearch] = useState("");
  const [ownMax, setOwnMax] = useState(100);
  const [priceMax, setPriceMax] = useState(16);
  const [selected, setSelected] = useState(null);
  const [mispricedOnly, setMispricedOnly] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const [F, setF] = useState(FILTER_DEFAULT);
  const [tierPos, setTierPos] = useState("ALL");
  const [pureDiff, setPureDiff] = useState(false);
  const [lineupSel, setLineupSel] = useState("Spain");
  const [lineupCmp, setLineupCmp] = useState(null);

  const [rawPlayers, setRawPlayers] = useState(null);
  const [dataTimestamp, setDataTimestamp] = useState(null);
  const [analytics, setAnalytics] = useState(null);
  const [lineups, setLineups] = useState(null);
  const [news, setNews] = useState(null);
  const [loadError, setLoadError] = useState(false);
  const [watch, setWatch] = useState(() => { try { return JSON.parse(localStorage.getItem("fpl_watch") || "[]"); } catch { return []; } });
  const toggleWatch = (id) => setWatch(w => w.includes(id) ? w.filter(x => x !== id) : [...w, id]);
  useEffect(() => { try { localStorage.setItem("fpl_watch", JSON.stringify(watch)); } catch { /* private mode */ } }, [watch]);
  const [loading, setLoading] = useState(true);     // artificial 1s loader on open + every tab switch
  const [loaderFrame, setLoaderFrame] = useState(0);
  const { mobile, narrow } = useIsMobile();

  useEffect(() => {
    Promise.all([
      fetch("/data/players.json").then(r => { if (!r.ok) throw new Error("players " + r.status); return r.json(); }),
      fetch("/data/analytics.json").then(r => r.ok ? r.json() : null).catch(() => null), // optional
      fetch("/data/lineups.json").then(r => r.ok ? r.json() : null).catch(() => null), // optional
      fetch("/data/news.json").then(r => r.ok ? r.json() : null).catch(() => null), // optional
      fetch("/data/dashboard.json").then(r => r.ok ? r.json() : null).catch(() => null), // optional
    ])
      .then(([players, a, l, nw, dsh]) => {
        setDash(dsh);
        // players.json may be a bare array (legacy) or { generated_at, players }
        const arr = Array.isArray(players) ? players : players.players;
        // the file states its own horizon; fall back to the length of the first xpGW array
        setHorizon(players?.horizon ?? (arr?.[0]?.xpGW?.length ?? 3), players?.gw_from ?? 1);
        // merge R-model outputs (tier, tier_score, intl_premium_*, causal_pts_adjustment, form_mult, …)
        // from analytics.player_analytics by id — without this the Tiers tab/badges and smart filters are empty
        const paById = {}; (a?.player_analytics || []).forEach(r => { if (r && r.id != null) paById[r.id] = r; });
        // ground start probability in the predicted lineups: build a per-team name→role (XI/bench) lookup
        const lutok = nm => luNorm(nm).split(" ").filter(t => t.length > 2);
        const luByTeam = {};
        Object.entries(l?.teams || {}).forEach(([team, L]) => {
          const m = [];
          const add = (pl, role) => { const a = lutok(pl.name); m.push({ set: new Set(a), surname: a[a.length - 1] || "", role, status: pl.status || "CERTAIN" }); };
          (L.players || []).forEach(pl => add(pl, "XI"));
          (L.bench || []).forEach(pl => add(pl, "BENCH"));
          luByTeam[team] = m;
        });
        const roleOf = (p) => {
          const list = luByTeam[p.team]; if (!list) return null;            // team has no predicted lineup → keep prior
          const toks = lutok(p.name), ps = toks[toks.length - 1] || "", tset = new Set(toks);
          // surname match, plus mononym handling: "Alisson" (lineup) ↔ "Alisson Becker" (pool).
          // Still avoids "James" Trafford ↔ Reece "James" (neither side is a mononym there).
          const cands = list.filter(e =>
            e.surname === ps ||                                  // surname == surname
            (e.set.size === 1 && tset.has(e.surname)) ||         // lineup mononym appears in the pool name
            (toks.length === 1 && e.set.has(ps)));               // pool mononym appears in the lineup name
          if (!cands.length) return { role: "OUT" };                        // in squad but not XI/bench → deep squad
          let best = cands[0], bestS = -1;                                  // disambiguate same-surname by full overlap
          cands.forEach(e => { const s = toks.filter(t => e.set.has(t)).length; if (s > bestS) { bestS = s; best = e; } });
          return best;
        };
        const merged = arr.map(p => {
          const q = paById[p.id] ? { ...p, ...paById[p.id], id: p.id } : { ...p };
          const m = roleOf(q);
          if (m) {
            if (m.role === "XI") {
              // start prob from the lineup's confidence; minutes by position (forwards subbed more than keepers)
              q.startProb = m.status === "DOUBT" ? 0.62 : m.status === "PROBABLE" ? 0.82 : 0.92;
              q.minsIfStarted = q.pos === "GK" ? 90 : q.pos === "DEF" ? 88 : q.pos === "MID" ? 84 : 80;
            } else if (m.role === "BENCH") { q.startProb = 0.30; q.minsIfStarted = 30; }
            else { q.startProb = 0.10; q.minsIfStarted = 15; }              // OUT (deep squad)
          }
          // recompute the points distribution with the grounded start prob so the Players table,
          // Tiers and smart filters all read the same numbers
          const cp = computePrediction(q);
          q.pts_safe = +cp.pts_median.toFixed(1); q.pts_balanced = +cp.pts_mean.toFixed(1); q.pts_diff = +cp.pts_p90.toFixed(1);
          return q;
        });
        // re-derive tier_score + tier letters (S/A/B/C/D) on the horizon numbers, replacing the
        // R pipeline's full-tournament tiers so the Tiers tab matches the rest of the dashboard
        // The weights below were tuned against 3-gameweek point totals, so a longer horizon
        // would silently swamp the constants (scout bonus, captaincy, set pieces, penalties).
        // Rescale the two points terms to a 3-gameweek equivalent and the balance is preserved.
        const S3 = 3 / HORIZON;
        const tierScoreOf = q => {
          const scoutEV = q.own < 5 ? 1.8 : 0;
          const capB = q.captainSlot === 3 ? 1 : q.captainSlot === 2 ? 0.5 : 0;
          const setP = (q.penTaker ? 1 : 0) + (q.fkTaker ? 0.6 : 0) + (q.cornerTaker ? 0.4 : 0);
          const cardPen = q.cardRisk === "high" ? 1.5 : q.cardRisk === "medium" ? 0.6 : 0;
          const startPen = (1 - (q.startProb ?? 0.5)) * 4;          // rotation risk
          const exitPen = (1 - ((q.advP ?? 50) / 100)) * 2;          // early-exit risk
          return (q.pts_diff || 0) * S3 * 0.45 + ((q.pts_diff || 0) - (q.pts_safe || 0)) * S3 * 0.20 + scoutEV * 0.15 + ((q.intl_premium_score || 0)) * 0.10 + capB * 0.5 + setP * 0.4 - cardPen - startPen - exitPen;
        };
        merged.forEach(q => { q.tier_score = +tierScoreOf(q).toFixed(1); });
        const ORD = ["S", "A", "B", "C", "D"];
        // rank tiers WITHIN the realistic fantasy pool (likely starters, startProb ≥ 0.5), not all 1481 —
        // otherwise the ~745 deep-squad players dilute the cutoffs and S-tier balloons.
        const relevant = merged.filter(q => (q.startProb ?? 0) >= 0.5).sort((x, y) => y.tier_score - x.tier_score);
        const NT = relevant.length || 1;
        relevant.forEach((q, i) => {
          const pct = i / NT;
          let t = pct < 0.08 ? "S" : pct < 0.25 ? "A" : pct < 0.50 ? "B" : pct < 0.75 ? "C" : "D";
          if ((q.startProb ?? 1) < 0.70 && (t === "S" || t === "A")) t = "B";        // not a nailed starter → cap at B
          if ((q.advP ?? 100) < 40 && t === "S") t = "A";                              // unlikely to advance → no S
          let idx = ORD.indexOf(t);
          if (q.own > 55) idx = Math.min(4, idx + 1);                                   // heavy template → down one
          if ((q.intl_premium_score || 0) > 1.5 && q.own < 10) idx = Math.max(0, idx - 1); // hidden edge → up one
          q.tier = ORD[idx];
        });
        merged.forEach(q => { if ((q.startProb ?? 0) < 0.5) q.tier = "D"; });          // deep squad → bottom tier
        setRawPlayers(merged);
        setDataTimestamp(Array.isArray(players) ? null : players.generated_at);
        setAnalytics(a); setLineups(l); setNews(nw);
      })
      .catch(err => { console.error("Failed to load data:", err); setLoadError(true); });
  }, []);

  // artificial 1-second loader on open/refresh and on every tab switch
  useEffect(() => { setLoading(true); const id = setTimeout(() => setLoading(false), 1000); return () => clearTimeout(id); }, [tab]);
  // while loading, flip through the loader images (kid calm → kid shouting → tucheliban)
  useEffect(() => { if (!loading) return; const id = setInterval(() => setLoaderFrame(f => f + 1), 260); return () => clearInterval(id); }, [loading]);

  const goToPlayer = (name) => { setSearch(name); setPosFilter("ALL"); setTab("table"); };

  const formById = useMemo(() => {
    const m = {}; (analytics?.form_log || []).forEach(r => { (m[r.id] = m[r.id] || []).push(r); }); return m;
  }, [analytics]);
  const clusterByTeam = useMemo(() => {
    const m = {}; (analytics?.team_clusters || []).forEach(t => { m[t.team] = (t.team_cluster||"").replace(/_\d+$/,""); }); return m;
  }, [analytics]);

  const players = useMemo(() => {
    if (!rawPlayers) return [];
    return rawPlayers
      .filter(p => posFilter === "ALL" || p.pos === posFilter)
      .filter(p => p.name.toLowerCase().includes(search.toLowerCase()) || p.team.toLowerCase().includes(search.toLowerCase()))
      .filter(p => p.own <= ownMax)
      .filter(p => p.price <= priceMax)
      .filter(p => !mispricedOnly || ((p.roleShift !== "SAME" || p.mispricing_flag === "UNDERRATED") && p.own < 20))
      .filter(p => passesFilters(p, F, clusterByTeam))
      .map(p => ({ ...p, ...computePrediction(p, riskMode), formMatches: formById[p.id] || [] }))
      .sort((a,b) => {
        if (sortBy === "displayPts") return b.displayPts - a.displayPts;
        if (sortBy === "value")      return b.value - a.value;
        if (sortBy === "vapm")       return (b.vapm||0) - (a.vapm||0);
        if (sortBy === "price")      return b.price - a.price;
        if (sortBy === "own")        return b.own - a.own;
        if (sortBy === "tier")       return (b.tier_score||0) - (a.tier_score||0);
        if (/^md\d+$/.test(sortBy)) { const i = +sortBy.slice(2); return mdScore(b, i).pts - mdScore(a, i).pts; }
        if (sortBy === "haul")       return (b.p_haul||0) - (a.p_haul||0);
        if (sortBy === "xmins")      return (b.E_mins||0) - (a.E_mins||0);
        if (sortBy === "blend")      return (b.blend_z||0) - (a.blend_z||0);
        if (sortBy === "intl")       return (b.intl_premium_score||0) - (a.intl_premium_score||0);
        return 0;
      });
  }, [rawPlayers, riskMode, posFilter, sortBy, search, ownMax, priceMax, mispricedOnly, formById, F, clusterByTeam]);

  const optimal = useMemo(() => buildOptimalSquads(rawPlayers || []), [rawPlayers]);

  const LOADER_IMGS = ["/img/makkauijau.png", "/img/makkauijau_shout.png", "/img/tucheliban.png"];
  const loaderOverlay = (
    <div style={{ position:"fixed", inset:0, zIndex:9999, background:"rgba(6,13,26,0.97)", display:"flex", flexDirection:"column", alignItems:"center", justifyContent:"center", gap:14, fontFamily:SANS }}>
      <GlobalCSS />
      <img key={loaderFrame % LOADER_IMGS.length} src={LOADER_IMGS[loaderFrame % LOADER_IMGS.length]} alt="" className="mki-shake" style={{ height:100, width:100, objectFit:"contain", filter:"drop-shadow(0 3px 8px #000a)" }} />
      <div style={{ fontSize:15, fontWeight:800, color:"#4ade80", fontStyle:"italic" }}>Mak kau ijau…</div>
    </div>
  );

  if (loadError) return (
    <div style={{ background:BG, minHeight:"100vh", color:TEXT, display:"flex", flexDirection:"column", alignItems:"center", justifyContent:"center", gap:12, fontFamily:SANS }}>
      <GlobalCSS />
      <img src="/img/makkauijau.png" alt="" className="mki-shake" style={{ height:90, filter:"drop-shadow(0 3px 6px #000a)" }} />
      <div style={{ fontSize:15, fontWeight:800, color:"#ff6b6b", fontStyle:"italic" }}>Mak kau ijau — data tak nak load 😤</div>
      <div style={{ fontSize:12, color:DIM }}>Failed to load data. Try refreshing.</div>
    </div>);
  if (!rawPlayers) return loaderOverlay;

  const TABS = [["home","🏠 Home"],["table","📊 Players"],["fixtures","🗓️ Fixtures"],["planner","🧑‍💼 Planner"],["xi","⚽ Fantasy XI"],["squads","🧮 Squad Strategies"],["tiers","🏆 Tiers"],["odds","🎲 Odds"],["method","🔬 Method"]];
  return (
    <div style={{ background:BG, minHeight:"100vh", color:TEXT, fontFamily:SANS, fontSize:mobile?14:13, fontVariantNumeric:"tabular-nums" }}>
      <GlobalCSS />
      {loading && loaderOverlay}
      <div style={{ background:"linear-gradient(135deg,#0d1829,#0a1020)", borderBottom:`1px solid ${BORDER}`, padding:mobile?"12px 12px 0":"16px 20px 0" }}>
        <div style={{ maxWidth:1240, margin:"0 auto" }}>
          {!mobile && <div style={{ fontSize:9, letterSpacing:5, color:"#f97316", marginBottom:4, fontFamily:MONO }}>PREMIER LEAGUE 2026/27 · FANTASY ANALYTICS</div>}
          <div style={{ display:"flex", alignItems:"center", gap:12, flexWrap:"wrap" }}>
            <div title="Mak kau ijau" style={{ display:"flex", flexDirection:"column", alignItems:"center", flex:"0 0 auto" }}>
              <img src="/img/makkauijau.png" alt="Mak kau ijau" className="mki-shake" style={{ height:mobile?40:52, width:"auto", display:"block", filter:"drop-shadow(0 2px 5px #000a)" }} />
              <span style={{ fontSize:mobile?8:9, fontWeight:800, color:"#4ade80", marginTop:2, whiteSpace:"nowrap", fontStyle:"italic", letterSpacing:0.3 }}>Mak kau ijau</span>
            </div>
            <div style={{ fontSize:mobile?20:24, fontWeight:900, letterSpacing:-1, color:"#fff" }}>
              <span style={{ fontSize:mobile?15:17, fontWeight:400, fontStyle:"italic", color:"#fff" }}>tucheliban's </span>
              FPL <span style={{ color:"#f97316" }}>SCOUT</span>
            </div>
            <span style={{ fontSize:11, fontStyle:"italic", color:"#64748b" }}>it's coming home 🏴󠁧󠁢󠁥󠁮󠁧󠁿</span>
            <span style={{ marginLeft:"auto" }}><UrlBadge /></span>
          </div>
          <div style={{ fontSize:mobile?10:11, color:"#475569", marginTop:3, fontStyle:"italic" }}>makscouthijau — .uk because that was the cheapest domain</div>
          <div style={{ fontSize:mobile?11:12, color:DIM, marginTop:4 }}>Expected-points engine · {rawPlayers.length} players · Dixon–Coles + fitted xMins · {spanLabel()}</div>
        </div>
      </div>

      <DeadlineBanner mobile={mobile} />

      <div className="tabwrap" style={{ background:"linear-gradient(135deg,#0d1829,#0a1020)", borderBottom:`1px solid ${BORDER}` }}>
        <div style={{ maxWidth:1240, margin:"0 auto", padding:mobile?"0 12px":"0 20px" }}>
          <div className="tabbar" style={{ display:"flex", gap:mobile?2:4 }}>
            {TABS.map(([k,l]) => (
              <button key={k} onClick={()=>setTab(k)} style={{ padding:mobile?"8px 10px":"8px 14px", minHeight:mobile?44:0, border:"none", whiteSpace:"nowrap",
                borderBottom:`2px solid ${tab===k?"#f97316":"transparent"}`, background:"transparent",
                color:tab===k?"#f97316":DIM, cursor:"pointer", fontFamily:"inherit", fontSize:mobile?11:12, fontWeight:tab===k?700:400 }}>{l}</button>
            ))}
          </div>
        </div>
      </div>

      <div style={{ maxWidth:1240, margin:"0 auto", padding:mobile?"14px 12px 40px":"16px 16px 40px" }}>
        {tab==="home" && <HomeTab d={dash} mobile={mobile} />}
        {tab==="table" && <PlayerTableTab {...{ players, selected, setSelected, riskMode, setRiskMode,
          posFilter, setPosFilter, sortBy, setSortBy, search, setSearch, ownMax, setOwnMax, priceMax, setPriceMax, mispricedOnly, setMispricedOnly,
          F, setF, showFilters, setShowFilters, allPlayers: rawPlayers, mobile, dataTimestamp, watch, toggleWatch }} />}
        {tab==="xi" && <StartingXITab pool={rawPlayers} mobile={mobile} />}
        {tab==="fixtures" && <FixturesTab pool={rawPlayers} mobile={mobile} />}
        {tab==="planner" && <PlannerTab pool={rawPlayers} mobile={mobile} watch={watch} toggleWatch={toggleWatch} />}
        {tab==="lineups" && <LineupsTab lineups={lineups} pool={rawPlayers} goToPlayer={goToPlayer} mobile={mobile} narrow={narrow} sel={lineupSel} setSel={setLineupSel} cmp={lineupCmp} setCmp={setLineupCmp} />}
        {tab==="news" && <NewsTab news={news} mobile={mobile} />}
        {tab==="odds" && <OddsTab pool={rawPlayers} lineups={lineups} mobile={mobile} />}
        {tab==="squads" && <OptimalSquadsTab squads={optimal.squads} meta={optimal.meta} mobile={mobile} />}
        {tab==="tiers" && <TiersTab tiers={analytics?.tier_list} pool={rawPlayers} riskMode={riskMode} posFilter={tierPos} setPosFilter={setTierPos} pureDiff={pureDiff} setPureDiff={setPureDiff} mobile={mobile} />}
        {tab==="causal" && <CausalTab causal={analytics?.causal_analysis} players={rawPlayers} />}
        {tab==="method" && <MethodTab analytics={analytics} />}

        {analytics?.model_summary && (
          <div style={{ display:"flex", gap:16, marginTop:24, flexWrap:"wrap", fontSize:10, color:DIM, borderTop:`1px solid ${BORDER}`, paddingTop:12 }}>
            <span>{analytics.model_summary.n_underrated} underrated · {analytics.model_summary.n_overrated} overrated</span>
            <span>top value: {analytics.model_summary.top_value_pick}</span>
            <span>top differential: {analytics.model_summary.top_differential}</span>
            <span style={{ marginLeft:"auto", color:"#475569" }}>R pipeline · FBref-blocked → seed-model · {analytics.generated_at}</span>
          </div>
        )}
      </div>
    </div>
  );
}
