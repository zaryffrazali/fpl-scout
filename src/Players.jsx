import { useState, useMemo, Fragment } from "react";
import { GW_IDX, gwLabel, spanLabel, badge, pct, money, Toggle } from "./lib.jsx";
const RISK = { pts_safe: "Bad run", pts_balanced: "Expected", pts_diff: "Good run" };
const COMP = { appearance: "Appearance", goals: "Goals", assists: "Assists", cleansheet: "Clean sheets", conceded: "Goals conceded", saves: "Saves", pensave: "Penalty saves", defcon: "Defensive points", bonus: "Bonus", cards: "Cards" };
const val = (p, k, risk) => k === "total" ? p[risk] : k === "value" ? (p.pts_balanced - 2 * p.xpGW.length) / p.price : k === "haul" ? p.p_haul : k === "mins" ? p.xm90 : k.startsWith("g") ? p.xpGW[+k.slice(1)] : p[k];
export default function Players({ players, watch, toggleWatch }) {
  const [q, setQ] = useState(""), [pos, setPos] = useState("ALL"), [club, setClub] = useState(""), [maxP, setMaxP] = useState(""), [maxO, setMaxO] = useState(""), [only, setOnly] = useState(false);
  const [risk, setRisk] = useState("pts_balanced"), [sort, setSort] = useState("total"), [n, setN] = useState(50), [open, setOpen] = useState(null);
  const clubs = useMemo(() => [...new Set(players.map(p => p.nat))].sort(), [players]);
  const list = useMemo(() => { const t = q.trim().toLowerCase();
    return players.filter(p => (pos === "ALL" || p.pos === pos) && (!club || p.nat === club) && (!t || p.name.toLowerCase().includes(t) || p.team.toLowerCase().includes(t)) && (maxP === "" || p.price <= +maxP) && (maxO === "" || p.own <= +maxO) && (!only || watch.includes(p.id)))
      .sort((a, b) => (val(b, sort, risk) ?? -99) - (val(a, sort, risk) ?? -99)); }, [players, q, pos, club, maxP, maxO, only, watch, sort, risk]);
  const H = (k, t, title) => <th scope="col" key={k} aria-sort={sort === k ? "descending" : undefined}><button type="button" className="sort" title={title} aria-pressed={sort === k} onClick={() => setSort(k)}>{t}</button></th>;
  return <>
    <div className="lead"><h1>Players</h1><p>Expected points for {spanLabel()}. Pick a column heading to sort, or a name to see where the points come from.</p></div>
    <div className="group" style={{ alignItems: "flex-end", gap: 14, marginBottom: 16 }}>
      <label className="f">Search<input className="field" value={q} onChange={e => setQ(e.target.value)} placeholder="Player or club" /></label>
      <label className="f">Club<select className="field" value={club} onChange={e => setClub(e.target.value)}><option value="">All</option>{clubs.map(c => <option key={c}>{c}</option>)}</select></label>
      <label className="f">Max price (£m)<input className="field" style={{ width: 110 }} type="number" step="0.5" min="3" value={maxP} onChange={e => setMaxP(e.target.value)} /></label>
      <label className="f">Max owned (%)<input className="field" style={{ width: 110 }} type="number" min="0" max="100" value={maxO} onChange={e => setMaxO(e.target.value)} /></label>
      <button type="button" className="btn" aria-pressed={only} onClick={() => setOnly(!only)}>Watchlist ({watch.length})</button></div>
    <div className="between" style={{ marginBottom: 16 }}><Toggle label="Position" value={pos} set={setPos} options={[["ALL", "All"], ["GK", "GK"], ["DEF", "DEF"], ["MID", "MID"], ["FWD", "FWD"]]} />
      <Toggle label="Which total to show" value={risk} set={setRisk} options={Object.entries(RISK)} /></div>
    {list.length === 0 ? <div className="msg" style={{ minHeight: 240 }}><img src="/img/makkauijau.png" alt="" height="80" /><b>Mak kau ijau, takde sapa.</b><p>No player matches. Clear a filter and try again.</p></div> :
      <div className="scroll"><table className="t"><thead><tr><th scope="col"><span className="small">Watch</span></th><th scope="col" className="l">Player</th>{H("total", RISK[risk], "Total over all gameweeks shown")}{H("price", "Price")}{H("mins", "Minutes", "Expected minutes in the next gameweek")}{GW_IDX().map(i => H(`g${i}`, gwLabel(i)))}{H("value", "Value", "Expected points above the 2 a game any starter gets, per £1m")}{H("haul", "Hauls", "Expected number of gameweeks with 10 or more points")}{H("own", "Owned")}</tr></thead>
        <tbody>{list.slice(0, n).map(p => <Fragment key={p.id}><tr>
          <td><button type="button" className="star" aria-pressed={watch.includes(p.id)} aria-label={`Watch ${p.name}`} onClick={() => toggleWatch(p.id)}>{watch.includes(p.id) ? "★" : "☆"}</button></td>
          <th scope="row" className="l"><button type="button" className="open" aria-expanded={open === p.id} onClick={() => setOpen(open === p.id ? null : p.id)}>{badge(p)}<span>{p.name} <small>{p.nat} {p.pos}</small> {p.availability < 1 && <span className={p.availability ? "tag d" : "tag"}>{p.availability ? pct(p.availability) : "Out"}</span>}</span></button></th>
          <td><b>{p[risk].toFixed(1)}</b></td><td>{money(p.price)}</td><td>{Math.round(p.xm90)}</td>{p.xpGW.map((x, i) => <td key={i}>{(x ?? 0).toFixed(1)}</td>)}<td>{val(p, "value").toFixed(2)}</td><td>{p.p_haul.toFixed(2)}</td><td>{p.own}%</td></tr>
          {open === p.id && <tr><td className="detail" colSpan={8 + p.xpGW.length}><Detail p={p} /></td></tr>}</Fragment>)}</tbody></table></div>}
    <div className="between" style={{ marginTop: 14 }}><p className="small">Showing {Math.min(n, list.length)} of {list.length}. Bad run and good run are the 15th and 85th percentiles.</p>{n < list.length && <button type="button" className="btn" onClick={() => setN(n + 50)}>Show 50 more</button>}</div>
  </>;
}
function Detail({ p }) {
  const rows = Object.entries(p.comp).filter(([k, v]) => COMP[k] && Math.abs(v) >= .05).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])), mx = Math.max(...rows.map(r => Math.abs(r[1])), .01);
  return <div className="two">
    <div className="stack" style={{ gap: 8 }}><h3>Where the points come from</h3>{rows.map(([k, v]) => <div key={k}><div className="between"><span>{COMP[k]}</span><b>{v.toFixed(1)}</b></div><div className="meter"><i className={v < 0 ? "n" : ""} style={{ width: `${Math.abs(v) / mx * 100}%` }} /></div></div>)}</div>
    <div className="stack" style={{ gap: 8 }}><h3>Fixtures</h3><table className="t"><thead><tr><th className="l">Game</th><th>Scores</th><th>Concedes</th><th>Clean sheet</th><th>Win</th></tr></thead><tbody>{p.fixtures.map((f, i) => <tr key={i}><th scope="row" className="l wrap">GW{f.md} {f.opponent}{f.home ? "" : " (A)"}</th><td>{f.lamFor.toFixed(1)}</td><td>{f.lamAg.toFixed(1)}</td><td>{pct(f.csP)}</td><td>{pct(f.oddsWin)}</td></tr>)}</tbody></table>
      <p className="small">Chance of starting next: {pct(p.startProb)}. Starts in the last four: {p.v3.startsLast4}. Per 90 minutes: {p.v3.npxG90.toFixed(2)} expected goals without penalties, {p.v3.xA90.toFixed(2)} expected assists.{p.penTaker ? " First-choice penalty taker." : ""}{p.news ? ` ${p.news}.` : ""}</p></div></div>;
}
