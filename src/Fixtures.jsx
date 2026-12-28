import { useState, useMemo } from "react";
import { Toggle, pct } from "./lib.jsx";
export default function Fixtures({ s }) {
  const [m, setM] = useState("att"), k = m === "att" ? "f" : "a";
  const { rows, bucket } = useMemo(() => {
    const all = s.fix.flatMap(r => Object.values(r.c).flat().map(c => c[k])).sort((a, b) => a - b);
    const bucket = v => { let q = all.filter(x => x < v).length / all.length; if (k === "f") q = 1 - q; return Math.max(0, Math.min(4, Math.floor(q * 5))); };
    // sum over fixtures, so a double counts twice and a blank counts zero
    const sum = r => Object.values(r.c).flat().reduce((t, c) => t + c[k], 0), n = r => Math.max(1, Object.values(r.c).flat().length);
    const rows = s.fix.map(r => ({ ...r, avg: sum(r) / n(r) })).sort((a, b) => k === "f" ? b.avg - a.avg : a.avg - b.avg);
    return { rows, bucket };
  }, [s, k]);
  const P = ["defenders", "midfielders", "forwards"], E = Object.entries(s.pos), F = Object.entries(s.flank), tot = f => f[0] + f[1] + f[2];
  return <>
    <div className="lead"><h1>Fixture difficulty</h1><p>Attack shows the goals a club should score. Defence shows the goals it should concede. Form, opponent, home or away and the positions each side concedes to are all built in.</p></div>
    <div className="between" style={{ marginBottom: 12 }}><Toggle label="Difficulty view" value={m} set={setM} options={[["att", "Attack"], ["def", "Defence"]]} />
      <div className="key">Easier{[0, 1, 2, 3, 4].map(i => <i key={i} className={`h${i}`} aria-hidden="true" />)}Harder</div></div>
    <div style={{ overflowX: "auto" }}><table className="heat"><thead><tr><th scope="col" style={{ width: "9%", textAlign: "left" }}>Club</th>{s.gws.map((g, i) => <th scope="col" key={g} className={i > 3 ? "far" : ""}>GW{g}</th>)}<th scope="col" className="far" style={{ width: "13%", textAlign: "right" }}>{m === "att" ? "Goals per game" : "Conceded per game"}</th></tr></thead>
      <tbody>{rows.map(r => <tr key={r.t}><th scope="row">{r.t}</th>{s.gws.map((g, i) => <td key={g} className={i > 3 ? "far" : ""}>{(r.c[g] || []).length === 0 ? <div className="cell">No game</div> : r.c[g].map((c, j) => <div key={j} className={`cell h${bucket(c[k])}`} title={`Chance of a clean sheet ${pct(c.cs)}`}><b>{c.o} ({c.v})</b><span>{c[k].toFixed(1)}</span></div>)}</td>)}<td className="far" style={{ textAlign: "right", fontWeight: 700 }}>{r.avg.toFixed(2)}</td></tr>)}</tbody></table></div>
    <section className="stack sec"><h2>Who concedes to which position</h2><p>Expected goals each club concedes per game to each position. How a club’s total splits by position feeds the difficulty score.</p>
      <div className="three">{P.map((n, i) => <div key={n} className="stack" style={{ gap: 8 }}><h3>Target with {n} <span style={{ fontWeight: 400, color: "var(--mut)" }}>(average {(E.reduce((t, e) => t + e[1][i], 0) / E.length).toFixed(2)})</span></h3>
        <ul className="list">{[...E].sort((a, b) => b[1][i] - a[1][i]).slice(0, 5).map(([t, v]) => <li key={t}><b className="g">{t}</b><em>{v[i].toFixed(2)} a game</em></li>)}</ul></div>)}</div></section>
    <section className="stack sec"><h2>Where chances against were created</h2><p>Sides are the attacker’s own left and right. For information only: a club’s weak side in one half of its games did not carry into the other half, so it does not change the score.</p>
      <div className="scroll"><table className="t"><thead><tr><th className="l">Conceding club</th><th>From the left</th><th>Centre</th><th>From the right</th><th>Chances</th></tr></thead>
        <tbody>{F.sort((a, b) => tot(b[1]) - tot(a[1])).map(([t, v]) => <tr key={t}><th scope="row" className="l">{t}</th>{v.map((x, i) => <td key={i}>{pct(x / tot(v))}</td>)}<td>{tot(v)}</td></tr>)}</tbody></table></div>
      <p className="small">Open-play chances, GW1–{s.through}. Event data: WhoScored.</p></section>
  </>;
}
