import { useState, useMemo, useEffect, useRef } from "react";
import { extractWords, findAnchors, buildCards, matchSquad } from "./ocrSquad.js";
import { meta, GW_IDX, gwLabel, spanLabel, mdScore, badge } from "./lib.jsx";

// Planner logic is unchanged from the previous site; only the look moved to the new design.
const INK = "#0E1F1A", CARD = "#FFFFFF", BORDER = "#C3CEC9", TEXT = INK, DIM = "#50625B";
const SANS = "Barlow,Arial,sans-serif", MONO = SANS;
const POS_COLOR = { FWD: "#B4500B", MID: "#0E1F1A", DEF: "#1D4F91", GK: "#6B3FA0" };

function WatchlistBox({ players, watch, toggleWatch, onPick, pickLabel, md }) {
  const ws = (watch || []).map(id => (players || []).find(p => p.id === id)).filter(Boolean);
  return (
    <div style={{ background:CARD, border:`1px solid #8A5A0055`, borderRadius:10, padding:"10px 12px", marginBottom:10 }}>
      <div style={{ fontSize: 14, fontWeight:800, color:"#8A5A00", marginBottom:6 }}>Watchlist ({ws.length})</div>
      {ws.length === 0 ? <div style={{ fontSize: 13, color:DIM }}>Highlight players (★) in the Players tab to pin them here.</div>
        : <div style={{ maxHeight:220, overflowY:"auto" }}>{ws.map(p => (
            <div key={p.id} style={{ display:"flex", alignItems:"center", gap:6, padding:"4px 0", borderTop:`1px solid ${BORDER}33` }}>
              <span style={{ flex:"1 1 auto", minWidth:0, fontSize: 14, color:INK, whiteSpace:"nowrap", overflow:"hidden", textOverflow:"ellipsis" }}>{badge(p)} {p.name} <span style={{ color:DIM, fontSize: 13 }}>{p.pos} £{p.price}m{md!=null?` · ${mdScore(p,md).pts.toFixed(1)}xP`:""}</span></span>
              {onPick && <button onClick={()=>onPick(p)} style={{ fontSize: 13, padding:"2px 7px", borderRadius:4, border:`1px solid ${BORDER}`, background:"transparent", color:"#08663F", cursor:"pointer", whiteSpace:"nowrap" }}>{pickLabel||"view"}</button>}
              <button onClick={()=>toggleWatch(p.id)} title="Remove from watchlist" style={{ fontSize: 14, padding:"2px 5px", borderRadius:4, border:"none", background:"transparent", color:"#8A5A00", cursor:"pointer" }}>★</button>
            </div>))}</div>}
    </div>
  );
}


const STATUS_STYLE = {
  ok:            { c: "#08663F", t: "matched" },
  clubmismatch:  { c: "#8A5A00", t: "different club — check" },
  ambiguous:     { c: "#8A5A00", t: "close call — check" },
  pricemismatch: { c: "#8A5A00", t: "price differs — check" },
  nomatch:       { c: "#B3261E", t: "not found" },
  noname:        { c: "#B3261E", t: "name unreadable" },
  duplicate:     { c: "#B3261E", t: "duplicate" },
  surplus:       { c: "#B3261E", t: "extra card" },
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
      <div style={{ fontSize: 15, fontWeight: 800, color: INK, marginBottom: 4 }}>Import from a screenshot</div>
      <div style={{ fontSize: 13, color: DIM, marginBottom: 9 }}>
        Screenshot your team on the FPL site (<b style={{ color: "#50625B" }}>Pitch</b> view, whole pitch visible) and drop it here.
        Each card&rsquo;s opponent label — <span style={{ fontFamily: MONO, color: "#50625B" }}>SUN (A)</span> — identifies the club,
        so names are matched inside one squad rather than across every player. Nothing is uploaded; the reading happens in your browser.
      </div>

      <div
        onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => { e.preventDefault(); setDrag(false); run(e.dataTransfer.files && e.dataTransfer.files[0]); }}
        onClick={() => inputRef.current && inputRef.current.click()}
        style={{
          border: `1.5px dashed ${drag ? "#08663F" : BORDER}`, borderRadius: 9, padding: mobile ? "16px 10px" : "20px 14px",
          textAlign: "center", cursor: busy ? "default" : "pointer", background: drag ? "#08663F11" : "transparent",
          color: busy ? "#08663F" : DIM, fontSize: 14,
        }}
      >
        {busy ? (prog || "working…") : <>Drop a screenshot here, or <span style={{ color: "#08663F", fontWeight: 700 }}>choose a file</span></>}
      </div>
      <input ref={inputRef} type="file" accept="image/*" style={{ display: "none" }}
             onChange={(e) => { run(e.target.files && e.target.files[0]); e.target.value = ""; }} />

      {err && <div style={{ marginTop: 9, fontSize: 14, color: "#B3261E" }}>{err}</div>}

      {res && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 14, color: DIM, marginBottom: 6 }}>
            Read {res.rows.length} cards against <b style={{ color: "#50625B" }}>{gwLabel(res.fixtureIndex)}</b> fixtures.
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
                                      borderBottom: i < res.rows.length - 1 ? `1px solid ${BORDER}55` : "none", fontSize: 14 }}>
                  <span style={{ fontFamily: MONO, fontSize: 13, color: DIM, width: 58, flexShrink: 0 }}>{r.code} ({r.home ? "H" : "A"})</span>
                  <span style={{ color: "#50625B", width: mobile ? 74 : 110, flexShrink: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.rawName || "—"}</span>
                  <span style={{ color: DIM, flexShrink: 0 }}>→</span>
                  <select
                    value={picks[i] || ""}
                    onChange={(e) => setPicks({ ...picks, [i]: e.target.value ? +e.target.value : "" })}
                    style={{ flex: "1 1 auto", minWidth: 0, background: "#F4F7F6", color: TEXT, border: `1px solid ${st.c}55`,
                             borderRadius: 5, padding: "3px 5px", fontFamily: "inherit", fontSize: 14 }}
                  >
                    <option value="">— skip —</option>
                    {list.slice(0, 200).map((o) => (
                      <option key={o.id} value={o.id}>{o.name} ({o.nat} {o.pos} £{o.price}m)</option>
                    ))}
                  </select>
                  <span style={{ color: st.c, fontSize: 13, width: mobile ? 0 : 120, flexShrink: 0, display: mobile ? "none" : "block" }}>{st.t}</span>
                </div>
              );
            })}
          </div>

          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 9, fontSize: 14 }}>
            <span>Selected <b style={{ color: chosen.length === 15 ? "#08663F" : "#8A5A00" }}>{chosen.length}/15</b></span>
            <span style={{ color: DIM }}>·</span>
            <span style={{ color: shapeOk ? "#08663F" : "#8A5A00" }}>{counts.GK || 0} GK · {counts.DEF || 0} DEF · {counts.MID || 0} MID · {counts.FWD || 0} FWD</span>
            <span style={{ color: DIM }}>·</span>
            <span style={{ color: cost > PL_BUDGET ? "#B3261E" : "#50625B" }}>£{cost}m</span>
            {clubOver.length > 0 && <span style={{ color: "#B3261E" }}>· {clubOver.map(([c, n]) => `${n} from ${c}`).join(", ")}</span>}
            <button
              onClick={() => onApply(chosen)}
              disabled={!chosen.length}
              style={{ marginLeft: "auto", padding: "6px 12px", borderRadius: 6, cursor: chosen.length ? "pointer" : "default",
                       border: `1px solid ${chosen.length ? "#08663F" : BORDER}`, background: chosen.length ? "#08663F18" : "transparent",
                       color: chosen.length ? "#08663F" : DIM, fontFamily: "inherit", fontSize: 14, fontWeight: 700 }}
            >Load {chosen.length} into planner</button>
          </div>
          {!shapeOk && chosen.length > 0 &&
            <div style={{ fontSize: 13, color: "#8A5A00", marginTop: 6 }}>
              Not a legal 2/5/5/3 squad yet — you can still load it and fix it by hand.
            </div>}
        </div>
      )}
    </div>
  );
}


const PL_LIMITS = { GK: 2, DEF: 5, MID: 5, FWD: 3 };   // 15-man squad shape
const PL_XI_MAX = { GK: 1, DEF: 5, MID: 5, FWD: 3 };   // max of each position in the starting XI
const PL_BUDGET = 100;
const PL_FORMS = [[3, 4, 3], [3, 5, 2], [4, 3, 3], [4, 4, 2], [4, 5, 1], [5, 3, 2], [5, 4, 1]];
const PL_KEY = "fpl_planner_v1";

export default function PlannerTab({ pool, mobile, watch, toggleWatch }) {
  const byId = useMemo(() => { const m = {}; (pool || []).forEach(p => { m[p.id] = p; }); return m; }, [pool]);
  const load = () => { try { return JSON.parse(localStorage.getItem(PL_KEY)) || {}; } catch { return {}; } };
  // A saved squad can hold players who have since left the data. Drop them, or the page crashes on every visit.
  const [init] = useState(() => {
    const d = load(), known = a => [...new Set((Array.isArray(a) ? a : []).map(Number))].filter(id => byId[id]);
    const squad = known(d.squad).slice(0, 15), starters = known(d.starters).filter(id => squad.includes(id)).slice(0, 11);
    const role = id => starters.includes(Number(id)) ? Number(id) : null;
    return { ...d, squad, starters, captain: role(d.captain), viceCaptain: role(d.viceCaptain) };
  });
  const [squad, setSquad] = useState(init.squad || []);
  const [starters, setStarters] = useState(init.starters || []);
  const [captain, setCaptain] = useState(init.captain ?? null);
  const [viceCaptain, setViceCaptain] = useState(init.viceCaptain ?? null);
  const [transfers, setTransfers] = useState(init.transfers || 0);
  const [freeT, setFreeT] = useState(init.freeT || 1);   // banked free transfers, 1-5
  const [pendingOut, setPendingOut] = useState(0);   // removals from a full squad awaiting a replacement
  const [md, setMd] = useState(0);
  const [pickPos, setPickPos] = useState(null);
  const [pickQ, setPickQ] = useState("");
  const [pickMax, setPickMax] = useState("");   // optional max-price cap in the picker
  // Your real budget is squad value + bank, which drifts from £100m as prices move and is
  // computed from SELL prices, not the now_cost this file carries. So it is editable, and
  // going over it is allowed — the planner warns, it does not block. See addPlayer.
  const [budget, setBudget] = useState(Number.isFinite(init.budget) ? init.budget : PL_BUDGET);
  const [pngBusy, setPngBusy] = useState(false);
  const [menuId, setMenuId] = useState(null);        // pitch player whose action menu is open
  const [subbingId, setSubbingId] = useState(null);  // starter being subbed out (awaiting bench pick)

  useEffect(() => {
    try { localStorage.setItem(PL_KEY, JSON.stringify({ squad, starters, captain, viceCaptain, transfers, freeT, budget })); } catch { /* private mode */ }
  }, [squad, starters, captain, viceCaptain, transfers, freeT, budget]);

  const sp = squad.map(id => byId[id]).filter(Boolean);
  const spent = +sp.reduce((s, p) => s + p.price, 0).toFixed(1);
  const remaining = +(budget - spent).toFixed(1);
  const countPos = (pos) => sp.filter(p => p.pos === pos).length;
  const benchPlayers = sp.filter(p => !starters.includes(p.id));

  // per-MD projected points — same model number the Players table shows (no flat scout bonus;
  // scout upside is conditional, flagged by the badge and already in the 3-gameweek EV)
  const ptsOf = (p, mi) => +mdScore(p, mi).pts.toFixed(1);
  const oppOf = (p, mi) => mdScore(p, mi).opp;
  const codeOf = useMemo(() => Object.fromEntries((pool || []).map(p => [p.team, p.nat])), [pool]);
  const oppCode = (p, mi) => { const f = (p.fixtures || [])[mi]; return f ? `${codeOf[f.opponent] || f.opponent} (${f.home ? "H" : "A"})` : null; };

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
      cands.sort((x, y) => ptsOf(y, 0) - ptsOf(x, 0) || (y.pts_balanced || 0) / y.price - (x.pts_balanced || 0) / x.price);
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
  //  1. GAIN IS BEST-XI OVER THE REST OF THE meta.horizon, not one gameweek. A transfer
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
      const canvas = await h2c(node, { backgroundColor: "#FFFFFF", scale: 2 });
      const blob = await new Promise(res => canvas.toBlob(res, "image/png"));
      const file = new File([blob], `fpl-planner-${spanLabel().replace(/[^A-Za-z0-9]+/g, "-")}.png`, { type: "image/png" });
      const download = () => { const a = document.createElement("a"); a.download = file.name; a.href = URL.createObjectURL(blob); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); };
      // mobile: open the share sheet (→ "Save to Photos"); desktop or unsupported: download to Files
      if (mobile && navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: "FPL Planner — my squad" }); }
        catch (e) { if (e && e.name !== "AbortError") download(); }   // not a user-cancel → fall back
      } else { download(); }
    } catch (e) { alert("PNG export needs an internet connection to load the renderer.\n(" + e.message + ")"); }
    setPngBusy(false);
  };

  const transferHit = Math.max(0, transfers - freeT) * 4;
  const POS_ORDER = ["GK", "DEF", "MID", "FWD"];
  const btn = (active) => ({ padding: "7px 12px", borderRadius: 6, fontFamily: "inherit", fontSize: 14, cursor: "pointer", border: `1px solid ${active ? "#08663F" : BORDER}`, background: active ? "#08663F18" : "transparent", color: active ? "#08663F" : INK });

  // ─ player chip used in squad list ─
  const SquadCard = (p) => {
    const isS = starters.includes(p.id), isC = captain === p.id, isVC = viceCaptain === p.id, pts = ptsOf(p, md), opp = oppOf(p, md);
    return (
      <div key={p.id} style={{ background: isS ? "#EAF3EE" : CARD, border: `1px solid ${isC ? "#8A5A00" : isVC ? "#50625B" : isS ? "#08663F55" : BORDER}`, borderRadius: 8, padding: "8px 10px", display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ fontSize: 13, color: POS_COLOR[p.pos], fontFamily: MONO, width: 26 }}>{p.pos}</span>
        <div style={{ flex: "1 1 auto", minWidth: 0 }}>
          <div style={{ color: INK, fontWeight: 700, fontSize: 15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{badge(p)} {p.name} {isC && <span style={{ color: "#8A5A00" }}>©</span>}{isVC && <span style={{ color: "#50625B" }}>Ⓥ</span>} </div>
          <div style={{ fontSize: 13, color: DIM }}>{p.team} · £{p.price}m · {opp ? `${gwLabel(md)} vs ${opp}` : `no ${gwLabel(md)} fixture`} · <b style={{ color: pts > 6 ? "#08663F" : pts > 4 ? "#08663F" : DIM }}>{pts} xP</b></div>
        </div>
        <button onClick={() => toggleStarter(p.id)} title="Toggle starter / bench" style={{ ...btn(isS), padding: "4px 8px" }}>{isS ? "XI" : "sub"}</button>
        <button onClick={() => { setCaptain(p.id); if (viceCaptain === p.id) setViceCaptain(null); }} disabled={!isS} title="Make captain" style={{ ...btn(isC), padding: "4px 8px", opacity: isS ? 1 : 0.4 }}>C</button>
        <button onClick={() => { setViceCaptain(p.id); if (captain === p.id) setCaptain(null); }} disabled={!isS} title="Make vice-captain" style={{ ...btn(isVC), padding: "4px 8px", opacity: isS ? 1 : 0.4 }}>VC</button>
        <button onClick={() => removePlayer(p.id)} title="Remove" style={{ ...btn(false), padding: "4px 8px", color: "#B3261E", borderColor: "#B3261E55" }}>✕</button>
      </div>
    );
  };

  // ─ off-screen export node: every gameweek in the horizon ─
  const ExportNode = () => (
    <div id="planner-export" style={{ position: "absolute", left: -99999, top: 0, width: 520, background: "#FFFFFF", padding: 18, fontFamily: SANS, color: TEXT }}>
      <div style={{ fontSize: 18, fontWeight: 900, color: INK, marginBottom: 2 }}>FPL SCOUT — My Squad</div>
      <div style={{ fontSize: 13, color: DIM, marginBottom: 10 }}>Budget £{spent}m/£{budget}m · {formationValid ? formationStr : "XI incomplete"}</div>
      {GW_IDX().map(mi => (
        <div key={mi} style={{ marginBottom: 12, borderTop: `1px solid ${BORDER}`, paddingTop: 8 }}>
          <div style={{ fontSize: 14, fontWeight: 800, color: "#08663F", marginBottom: 4 }}>{gwLabel(mi)} — {mdTotal(mi)} xPts</div>
          {starters.map(id => byId[id]).filter(Boolean).sort((a, b) => POS_ORDER.indexOf(a.pos) - POS_ORDER.indexOf(b.pos)).map(p => (
            <div key={p.id} style={{ fontSize: 13, color: "#50625B", display: "flex", justifyContent: "space-between" }}>
              <span>{p.pos} · {p.name}{captain === p.id ? " ©" : ""} {oppOf(p, mi) ? `vs ${oppOf(p, mi)}` : ""}</span>
              <span style={{ color: "#50625B" }}>{ptsOf(p, mi)}{captain === p.id ? " ×2" : ""}</span>
            </div>
          ))}
        </div>
      ))}
      <div style={{ fontSize: 13, color: DIM, marginTop: 4 }}>makscouthijau.uk</div>
    </div>
  );

  return (
    <div>
      {ExportNode()}
      <div className="lead"><h1>Planner</h1><p>Build a 15-man squad, pick a team and captain, and test transfers. It is saved in this browser only.</p></div>

      {/* budget + squad status */}
      <div style={{ background: CARD, border: `1px solid ${BORDER}`, borderRadius: 10, padding: "12px 14px", marginBottom: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8, fontSize: 14 }}>
          <span style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            Budget: <b style={{ color: remaining < 0 ? "#B3261E" : INK }}>£{spent}m</b> /
            <input type="number" min="0" step="0.1" value={budget}
              onChange={e => setBudget(e.target.value === "" ? 0 : +e.target.value)}
              title="Your real budget = squad value + bank. FPL sells at your own sell price, which this file does not carry, so the default £100m is only a starting point — set it to what the FPL site shows you."
              style={{ width: 62, background: "#F4F7F6", border: `1px solid ${BORDER}`, borderRadius: 6, padding: "3px 6px", color: TEXT, fontFamily: "inherit", fontSize: 14 }} />m ·
            <span style={{ color: remaining < 0 ? "#B3261E" : "#08663F" }}>£{Math.abs(remaining)}m {remaining < 0 ? "over" : "left"}</span>
            {budget !== PL_BUDGET && <button onClick={() => setBudget(PL_BUDGET)} style={{ background: "none", border: "none", color: "#08663F", cursor: "pointer", fontSize: 13, padding: 0 }}>reset</button>}
          </span>
          <span>Squad: <b style={{ color: squad.length === 15 ? "#08663F" : INK }}>{squad.length}/15</b> · XI: <b style={{ color: formationValid ? "#08663F" : "#8A5A00" }}>{starters.length}/11 {formationValid ? `(${formationStr})` : "(invalid)"}</b></span>
        </div>
        {remaining < 0 && <div style={{ fontSize: 13, color: "#B3261E", marginTop: 6 }}>
          £{Math.abs(remaining)}m over budget — you can still plan with it, but FPL will reject it. Change the budget above if it is wrong.
        </div>}
        <div style={{ height: 6, background: "#F4F7F6", borderRadius: 4, marginTop: 8, overflow: "hidden" }}>
          <div style={{ height: "100%", width: `${Math.min(100, budget > 0 ? spent / budget * 100 : 0)}%`, background: remaining < 0 ? "#B3261E" : "linear-gradient(90deg,#08663F,#08663F)" }} />
        </div>
        <div style={{ display: "flex", gap: 6, marginTop: 10, flexWrap: "wrap" }}>
          <button onClick={autofill} disabled={squad.length >= 15} style={btn(false)}>Autofill (best xP, affordable)</button>
          <button onClick={() => autoXI(md)} disabled={squad.length < 11} style={btn(false)}>Auto-pick XI ({gwLabel(md)})</button>
          <button onClick={exportPng} disabled={!starters.length || pngBusy} style={btn(false)}>{pngBusy ? "…rendering" : `Save PNG (${meta.horizon} GWs)`}</button>
          <button onClick={() => { if (confirm("Clear your whole squad?")) { setSquad([]); setStarters([]); setCaptain(null); setViceCaptain(null); setTransfers(0); setPendingOut(0); setSubbingId(null); setMenuId(null); } }} style={{ ...btn(false), color: "#B3261E", borderColor: "#B3261E55" }}>Clear</button>
        </div>
        {squad.length >= 15 && <div style={{ fontSize: 13, color: DIM, marginTop: 8 }}>Transfers made: <b style={{ color: INK }}>{transfers}</b> · free transfers <select value={freeT} onChange={e => setFreeT(+e.target.value)} style={{ background: "#F4F7F6", color: INK, border: `1px solid ${BORDER}`, borderRadius: 4, fontSize: 13, fontFamily: "inherit" }}>{[1, 2, 3, 4, 5].map(k => <option key={k} value={k}>{k}</option>)}</select>, then −4 each → projected hit <b style={{ color: transferHit ? "#B3261E" : "#08663F" }}>−{transferHit}</b> · <button onClick={() => setTransfers(0)} style={{ background: "none", border: "none", color: "#08663F", cursor: "pointer", fontSize: 13, padding: 0 }}>reset (new gameweek)</button></div>}
      </div>

      <ScreenshotImport pool={pool} onApply={applyImport} mobile={mobile} />

      {/* MD tabs + total */}
      <div style={{ display: "flex", gap: 4, marginBottom: 10, alignItems: "center", flexWrap: "wrap" }}>
        {GW_IDX().map(i => <button key={i} onClick={() => setMd(i)} style={btn(md === i)}>{gwLabel(i)}</button>)}
        <span style={{ marginLeft: "auto", fontSize: 15, fontWeight: 800, color: INK }}>{gwLabel(md)} projected: <span style={{ color: "#08663F" }}>{mdTotal(md)} xPts</span></span>
      </div>

      <div style={{ display:"flex", gap:14, alignItems:"flex-start", flexDirection: mobile?"column":"row", marginBottom:10 }}>
      <div style={{ flex:"1 1 0", minWidth:0 }}>
      {/* PITCH — selected starting XI in auto-formation + bench (shown on mobile too) */}
      {(
        <div style={{ marginBottom: 16 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 6 }}>
            <span style={{ fontSize: 15, fontWeight: 800, color: INK }}>Starting XI {formationValid ? `· ${formationStr}` : `· ${starters.length}/11`} {!formationValid && <span style={{ color: "#8A5A00", fontWeight: 400, fontSize: 13 }}>(pick a valid XI: 1 GK, 3-5 DEF, 2-5 MID, 1-3 FWD)</span>}</span>
            <span style={{ fontSize: 13, color: DIM }}>tap a player for options · {gwLabel(md)}: <b style={{ color: "#08663F" }}>{mdTotal(md)} xPts</b></span>
          </div>
          <div onClick={() => setMenuId(null)} style={{ position: "relative", width: "100%", maxWidth: 560, margin: "0 auto", aspectRatio: "3/4", background: "#0B5A38", border: "2px solid #0B5A38", borderRadius: 10 }}>
            <div style={{ position: "absolute", top: "50%", left: 0, right: 0, height: 1, background: "#5C9A7C" }} />
            <div style={{ position: "absolute", left: "30%", right: "30%", bottom: 0, height: "14%", border: "1px solid #5C9A7C", borderBottom: "none" }} />
            {[["GK", 88], ["DEF", 70], ["MID", 48], ["FWD", 24]].flatMap(([ln, y]) => {
              const arr = starters.map(id => byId[id]).filter(p => p && p.pos === ln), n = arr.length;
              return arr.map((p, i) => {
                const x = n === 1 ? 50 : 50 + (i - (n - 1) / 2) * Math.min(22, 76 / (n - 1)), isC = captain === p.id, isVC = viceCaptain === p.id, pts = ptsOf(p, md), opp = oppCode(p, md);
                const bord = isC ? "3px solid #fbbf24" : isVC ? "3px solid #cbd5e1" : subbingId === p.id ? "3px dashed #f97316" : "2px solid #ffffff55";
                return (
                  <div key={p.id} style={{ position: "absolute", left: `${x}%`, top: `${y}%`, transform: "translate(-50%,-50%)", textAlign: "center", width: mobile?68:96, zIndex: menuId === p.id ? 30 : 1 }}>
                    <div onClick={(e) => { e.stopPropagation(); setSubbingId(null); setMenuId(menuId === p.id ? null : p.id); }} title="Tap for options"
                      style={{ width: mobile?40:46, height: mobile?40:46, margin: "0 auto", borderRadius: "50%", background: POS_COLOR[p.pos], display: "flex", alignItems: "center", justifyContent: "center", fontSize: mobile?14:15, fontWeight: 800, color: "#fff", border: bord, position: "relative", cursor: "pointer" }}>
                      {pts}
                      {isC && <span style={{ position: "absolute", top: -6, right: -6, width: 18, height: 18, fontSize: 12, fontWeight: 800, background: "#fbbf24", color: "#000", borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center" }}>C</span>}
                      {isVC && <span style={{ position: "absolute", top: -7, right: -8, minWidth: 18, height: 16, padding: "0 3px", fontSize: 11, fontWeight: 800, background: "#cbd5e1", color: "#000", borderRadius: 9, display: "flex", alignItems: "center", justifyContent: "center" }}>VC</span>}
                    </div>
                    <div style={{ fontSize: mobile?13:14, color: "#fff", fontWeight: 700, marginTop: 3, textShadow: "0 1px 3px #000", lineHeight: 1.1, maxWidth: mobile?68:96, marginLeft: "auto", marginRight: "auto", overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis" }}>{p.name}</div>
                    {opp && <div style={{ fontSize: 13, color: "#E4EAE7", textShadow: "0 1px 3px #000" }}>{opp}</div>}
                    {menuId === p.id && (
                      <div onClick={(e) => e.stopPropagation()} style={{ position: "absolute", left: "50%", top: 48, transform: "translateX(-50%)", background: "#FFFFFF", border: `1px solid ${BORDER}`, borderRadius: 8, padding: 4, display: "flex", flexDirection: "column", gap: 3, width: 128, boxShadow: "0 6px 16px #000b" }}>
                        <button onClick={() => { setCaptain(p.id); if (viceCaptain === p.id) setViceCaptain(null); setMenuId(null); }} style={{ ...btn(isC), padding: "5px 8px", textAlign: "left" }}>© Captain</button>
                        <button onClick={() => { setViceCaptain(p.id); if (captain === p.id) setCaptain(null); setMenuId(null); }} style={{ ...btn(isVC), padding: "5px 8px", textAlign: "left" }}>Ⓥ Vice-captain</button>
                        <button onClick={() => { setSubbingId(p.id); setMenuId(null); }} style={{ ...btn(false), padding: "5px 8px", textAlign: "left" }}>⇄ Sub out</button>
                      </div>
                    )}
                  </div>
                );
              });
            })}
            {starters.length === 0 && <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", color: "#FFFFFF", fontSize: 13, textAlign: "center", padding: 24 }}>Add players below and tap <b>&nbsp;sub→XI&nbsp;</b> to build your XI — or hit <b>&nbsp;Auto-pick XI</b>.</div>}
          </div>
          {/* bench */}
          <div style={{ marginTop: 10 }}>
            {subbingId ? (
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6, flexWrap: "wrap" }}>
                <span style={{ fontSize: 13, color: "#8A5A00" }}>Subbing out <b>{byId[subbingId]?.name}</b> — tap a highlighted replacement:</span>
                <button onClick={() => setSubbingId(null)} style={{ ...btn(false), padding: "3px 8px" }}>cancel</button>
              </div>
            ) : (
              <div style={{ fontSize: 13, color: DIM, fontFamily: MONO, marginBottom: 6 }}>BENCH ({benchPlayers.length}) — tap to move into XI</div>
            )}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {benchPlayers.length === 0 ? <span style={{ fontSize: 13, color: DIM }}>No substitutes yet.</span>
                : benchPlayers.map(p => {
                  const canIn = subbingId ? validReplacement(subbingId, p.id) : false;
                  const dim = subbingId && !canIn;
                  return (
                    <div key={p.id} onClick={() => { if (subbingId) { if (canIn) doSub(subbingId, p.id); } else toggleStarter(p.id); }}
                      title={subbingId ? (canIn ? "Swap in" : "Can't swap — would break the formation") : "Move into starting XI"}
                      style={{ background: CARD, border: `1px solid ${canIn ? "#08663F" : BORDER}`, borderRadius: 8, padding: "6px 10px", cursor: dim ? "not-allowed" : "pointer", minWidth: 130, opacity: dim ? 0.4 : 1, boxShadow: canIn ? "0 0 8px #08663F55" : "none" }}>
                      <div style={{ fontSize: 14, color: INK, fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 150 }}><span style={{ color: POS_COLOR[p.pos], fontFamily: MONO, fontSize: 13 }}>{p.pos}</span> {badge(p)} {p.name}</div>
                      <div style={{ fontSize: 13, color: DIM }}>{ptsOf(p, md)} xP · £{p.price}m</div>
                    </div>
                  );
                })}
            </div>
          </div>
        </div>
      )}
      </div>{/* left: pitch + bench */}
      <div style={{ flex:"1 1 0", minWidth:0 }}>
      <div style={{ fontSize: 13, color:DIM, fontFamily:MONO, marginBottom:6 }}>YOUR SQUAD ({squad.length}/15) — toggle XI / captain</div>
      {/* squad by position + add buttons */}
      {POS_ORDER.map(pos => (
        <div key={pos} style={{ marginBottom: 10 }}>
          <div style={{ fontSize: 13, color: POS_COLOR[pos], fontFamily: MONO, marginBottom: 4 }}>{pos} ({countPos(pos)}/{PL_LIMITS[pos]})</div>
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
        <div style={{ background: CARD, border: `1px solid #08663F55`, borderRadius: 10, padding: 12, marginBottom: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
            <b style={{ color: INK, fontSize: 15 }}>Add a {pickPos} — highest {gwLabel(md)} xP first</b>
            <button onClick={() => setPickPos(null)} style={{ ...btn(false), padding: "4px 8px" }}>close</button>
          </div>
          <div style={{ display: "flex", gap: 8, marginBottom: 8, flexWrap: "wrap", alignItems: "center" }}>
            <input autoFocus placeholder="Search player or team…" value={pickQ} onChange={e => setPickQ(e.target.value)} style={{ flex: "1 1 160px", minWidth: 0, background: "#F4F7F6", border: `1px solid ${BORDER}`, borderRadius: 6, padding: "8px 10px", color: TEXT, fontFamily: "inherit", fontSize: 15 }} />
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: DIM, whiteSpace: "nowrap" }} title="Hide players above this price. This is a display filter only — it does not change what you can afford.">Max £
              <input type="number" min="0" step="0.1" placeholder="any" value={pickMax} onChange={e => setPickMax(e.target.value)} style={{ width: 64, background: "#F4F7F6", border: `1px solid ${BORDER}`, borderRadius: 6, padding: "8px 8px", color: TEXT, fontFamily: "inherit", fontSize: 15 }} />m
            </label>
            <span style={{ fontSize: 13, color: DIM }}>you can afford ≤ £{remaining}m</span>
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
            {shown.length === 0 && <div style={{ fontSize: 14, color: DIM, padding: "10px 4px" }}>No {pickPos} matches “{pickQ}”.</div>}
            {shown.map(({ p, s, over }) => {
                // Every row is pickable, including the ones over budget — the bank shown here
                // is an estimate. Over-budget is priced in amber and takes the total red.
                const afford = over <= 0;
                return (
                <div key={p.id} onClick={() => addPlayer(p)}
                     title={afford ? "" : `£${over}m over the £${remaining}m this planner thinks you have — you can still pick him, the total just goes red`}
                     style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 8px", borderRadius: 6,
                              cursor: "pointer", opacity: afford ? 1 : 0.72,
                              border: `1px solid ${afford ? BORDER + "33" : "#8A5A0033"}` }}>
                  <span style={{ color: INK, fontSize: 15, fontWeight: 600, flex: "1 1 auto", minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{badge(p)} {p.name} </span>
                  <span style={{ fontSize: 13, color: DIM }}>{p.team}</span>
                  <span style={{ fontSize: 13, color: afford ? "#50625B" : "#8A5A00" }}>£{p.price}m{afford ? "" : ` (+${over})`}</span>
                  <span style={{ fontSize: 14, color: s > 6 ? "#08663F" : s > 4 ? "#08663F" : DIM, fontWeight: 700, width: 34, textAlign: "right" }}>{s}</span>
                </div>
              ); })}
            {hidden > 0 && <div style={{ fontSize: 13, color: DIM, padding: "4px 6px" }}>
              {hidden} more — {q ? "narrow the search" : "type a name to see the rest"}</div>}
          </div>
          ); })()}
        </div>
      )}

      {/* watchlist (highlighted in the Players tab) → quick-add to squad */}
      <WatchlistBox players={pool} watch={watch} toggleWatch={toggleWatch} md={md} onPick={(p) => addPlayer(p)} pickLabel="+ add" />

      {/* suggested transfers */}
      <div style={{ background: CARD, border: `1px solid ${BORDER}`, borderRadius: 10, padding: 12, marginTop: 6 }}>
        <div style={{ fontSize: 14, fontWeight: 800, color: INK, marginBottom: 2 }}>Suggested transfers — {gwLabel(md)}–{gwLabel(meta.horizon - 1)}</div>
        <div style={{ fontSize: 13, color: DIM, marginBottom: 7 }}>
          Gain is the change in your <b>best legal XI</b> summed over {gwLabel(md)}–{gwLabel(meta.horizon - 1)}, so an upgrade that only ever sits on your bench scores nothing.
          Same-bracket swaps (within £{SIDEWAYS}m) are listed first. Each row is an independent single swap, checked for the 3-per-club limit and availability.
        </div>
        {sp.length < 11 ? <div style={{ fontSize: 14, color: DIM }}>Fill your squad to see transfer suggestions.</div>
          : suggestions.length === 0 ? <div style={{ fontSize: 14, color: DIM }}>No swap gains more than {MIN_GAIN} xP over {gwLabel(md)}–{gwLabel(meta.horizon - 1)} — your squad looks optimal, and anything smaller than that is inside the model&rsquo;s error.</div>
            : suggestions.map((sg, i) => {
              const side = sg.dPrice <= SIDEWAYS;
              return (
              <div key={i} style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 0", borderTop: i ? `1px solid ${BORDER}33` : "none", fontSize: 14, flexWrap: "wrap" }}>
                <span title={side ? (sg.dPrice < -0.05 ? "Frees money" : "Same price bracket") : "Costs money"}
                  style={{ fontFamily: MONO, fontSize: 13, padding: "2px 5px", borderRadius: 4, whiteSpace: "nowrap", color: side ? "#08663F" : "#8A5A00", border: `1px solid ${side ? "#08663F55" : "#8A5A0055"}` }}>
                  {sg.dPrice > 0 ? `+£${sg.dPrice.toFixed(1)}m` : sg.dPrice < 0 ? `−£${Math.abs(sg.dPrice).toFixed(1)}m` : "£0.0m"}
                </span>
                <span style={{ color: "#B4500B", flex: "1 1 120px" }}>OUT {sg.outP.name} <span style={{ color: DIM }}>(£{sg.outP.price}m)</span></span>
                <span style={{ color: "#08663F", flex: "1 1 120px" }}>IN {sg.inP.name}  <span style={{ color: DIM }}>(£{sg.inP.price}m)</span></span>
                <span title={`+${sg.gain} xP over ${gwLabel(md)}–${gwLabel(meta.horizon - 1)} · ${sg.gwGain >= 0 ? "+" : ""}${sg.gwGain} in ${gwLabel(md)} alone`}
                  style={{ color: "#08663F", fontWeight: 700, fontFamily: MONO }}>+{sg.gain.toFixed(1)}</span>
                <button onClick={() => applySwap(sg.outP.id, sg.inP.id)} style={{ ...btn(false), padding: "4px 8px" }}>apply</button>
              </div>
            ); })}
      </div>
      <p className="small" style={{ marginTop: 10 }}>Suggestions leave out the 4-point hit and the value of saving a free transfer, so a gain under about 4 is not worth a hit.</p>
    </div>
  );
}
