import { useState } from "react";
import { Toggle, money } from "./lib.jsx";
import { Squad } from "./Home.jsx";
export default function Wildcard({ s }) {
  const [m, setM] = useState("base"), W = s.words, B = s.wc.base.filter(x => x.w >= s.gw), D = s.wc.dbl.filter(x => x.w >= s.gw), Q = m === "base" ? B : D;
  const mx = Math.max(...B.map(x => x.m), ...D.map(x => x.m)), best = [...Q].sort((a, b) => b.m - a.m).slice(0, 2).map(x => x.w), pick = B.filter((x, i) => i < 3 || (x.w % 4 === 0));
  const rng = x => `${Math.round(x.lo) || 0} to ${Math.round(x.hi)}`;
  return <>
    <div className="lead"><h1>{W.wc_title}</h1><p style={{ fontSize: 18, maxWidth: 760 }}>{W.wc_lead}</p></div>
    <section className="stack"><div className="between"><h2>Points gained, by gameweek played</h2><Toggle label="Fixture scenario" value={m} set={setM} options={[["base", "As scheduled"], ["dbl", "With likely doubles"]]} /></div>
      <div className="bars" role="img" aria-label={`Points gained by playing the wildcard in each gameweek. Highest in gameweeks ${best.join(" and ")}.`}>{Q.map(x => <div key={x.w}><b>{Math.round(x.m)}</b><i className={best.includes(x.w) ? "on" : ""} style={{ height: `${Math.max(1, x.m / mx * 80)}%` }} /><span>{x.w}</span></div>)}</div>
      <p>{W.wc_scenario}</p></section>
    <div className="two sec"><section className="stack"><h2>How sure is this?</h2>
      <div className="scroll"><table className="t"><thead><tr><th className="l">Gameweek</th><th>As scheduled</th><th>Likely range</th><th>With doubles</th><th>Likely range</th></tr></thead>
        <tbody>{pick.map(x => { const d = D.find(y => y.w === x.w); return <tr key={x.w}><th scope="row" className="l">GW{x.w}</th><td><b>{Math.round(x.m)}</b></td><td>{rng(x)}</td><td><b>{Math.round(d.m)}</b></td><td>{rng(d)}</td></tr>; })}</tbody></table></div>
      <p className="small">Range covers 8 in 10 simulated seasons, with injuries, lost places and changing form. How often those happen is assumed, not measured.</p></section>
      <section className="stack"><h2>What would change the call</h2><ul style={{ margin: 0, paddingLeft: 20, display: "flex", flexDirection: "column", gap: 10 }}>{W.wc_notes.map(n => <li key={n}>{n}</li>)}</ul></section></div>
    <section className="stack sec"><h2>Today’s GW{s.wcdraft.gw} draft</h2><p>{s.wcdraft.changes} changes, {money(s.wcdraft.bank)} left. Prices and fitness will move before then.</p><Squad ids={s.wcdraft.ids} names={s.names} /></section>
  </>;
}
