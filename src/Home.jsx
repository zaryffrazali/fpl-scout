import { dayTime, day, pct, money, GW_IDX, gwLabel, spanLabel } from "./lib.jsx";
const POS = { GK: "Goalkeeper", DEF: "Defenders", MID: "Midfielders", FWD: "Forwards" };
export function Squad({ ids, names, cap }) {
  return <div className="four">{Object.entries(POS).map(([k, n]) => (
    <div key={k} className="stack" style={{ gap: 8 }}><h3>{k === "GK" && ids.filter(i => names[i][2] === k).length > 1 ? "Goalkeepers" : n}</h3>
      <ul className="list">{ids.filter(i => names[i][2] === k).map(i => (
        <li key={i}><b className="g">{names[i][0]}{i === cap ? " (captain)" : ""}</b><em>{names[i][1]}</em><span>{money(names[i][3])}</span></li>))}</ul></div>))}</div>;
}
export default function Home({ s, players }) {
  const N = s.names, dl = s.deadlines.find(d => d[0] === s.gw)?.[1], late = dl && Date.now() > new Date(dl).getTime();
  // A step goes once the last deadline it names has passed.
  const open = p => { const g = Math.max(...(`${p.gw}`.match(/\d+/g) || [99]).map(Number)), d = s.deadlines.find(x => x[0] === g)?.[1]; return !d || Date.now() < new Date(d).getTime(); };
  const plan = s.words.plan.filter(open), fhOpen = s.fh && open({ gw: s.fh.gw });
  const top = [...players].sort((a, b) => b.pts_balanced - a.pts_balanced).slice(0, 10);
  const market = s.next.every(r => r.s.startsWith("kalshi"));
  const form = [["xgi", "Expected goals and assists", "a game"], ["dc", "Defensive actions", "a game"], ["box", "Shots in the box", "a game"]];
  return <>
    <div className="between" style={{ alignItems: "flex-end", marginBottom: 28 }}><h1>Gameweek {s.gw}</h1>
      {dl && <b style={{ fontSize: 18 }}>{late ? "Deadline passed" : "Deadline"} {dayTime(dl)}</b>}</div>
    {plan.length > 0 && <ol className="steps three">{plan.map(p => <li key={p.gw}><span>{p.gw}, {p.when}</span><b>{p.title}</b><p>{p.why}</p></li>)}</ol>}
    {fhOpen && <section className="stack sec"><h2>Free Hit draft, GW{s.fh.gw}</h2>
      <p>{s.fh.xp} expected points, against {s.fh.own} for the current squad. Checked against prices and flags at the last update.</p>
      <Squad ids={s.fh.xi} names={N} cap={s.fh.cap} />
      <p className="small">Bench: {s.fh.bench.map(i => N[i][0]).join(", ")}.</p></section>}
    <div className="two sec">
      <section className="stack"><h2>Goals and clean sheets, GW{s.gw}</h2>
        <div className="scroll"><table className="t"><thead><tr><th className="l">Day</th><th>Home</th><th className="c">Goals</th><th className="l">Away</th><th>Home CS</th><th>Away CS</th></tr></thead>
          <tbody>{s.next.map(r => <tr key={r.h}><th scope="row" className="l">{day(r.k)}</th><td><b>{r.h}</b></td><td className="c"><b>{r.f.toFixed(1)} : {r.g.toFixed(1)}</b></td><td className="l"><b>{r.a}</b></td><td>{pct(r.hcs)}</td><td>{pct(r.acs)}</td></tr>)}</tbody></table></div>
        <p className="small">{market ? `From Kalshi match prices, pulled ${dayTime(s.market_pulled)}. ` : "From the model. "}CS is the chance of a clean sheet.</p></section>
      <div className="stack" style={{ gap: 36 }}>
        <section className="stack"><h2>Captain, GW{s.gw}</h2>
          <ol className="list">{s.captain.map(i => <li key={i}><span className="big">{s.cap_xp[i].toFixed(1)}</span><b>{N[i][0]}</b><em>{N[i][1]}</em></li>)}</ol>
          <p className="small">Expected points before doubling.</p></section>
        <section className="stack"><h2>Out or doubtful</h2>
          <ul className="list">{s.flags.slice(0, 5).map(f => <li key={f.n + f.t} style={{ flexWrap: "wrap" }}><b>{f.n}</b><em>{f.t}</em><span className={f.c ? "tag d" : "tag"}>{f.c ? `${f.c}%` : "Out"}</span><em style={{ flexBasis: "100%", fontSize: 14 }}>{f.news}</em></li>)}</ul>
          <p className="small">Most-owned players with an FPL flag.</p></section></div></div>
    <section className="stack sec"><h2>Most expected points, {spanLabel()}</h2>
      <div className="scroll"><table className="t"><thead><tr><th className="l">Player</th><th className="l">Club</th><th>Price</th>{GW_IDX().map(i => <th key={i}>{gwLabel(i)}</th>)}<th>Total</th></tr></thead>
        <tbody>{top.map(p => <tr key={p.id}><th scope="row" className="l">{p.name}</th><td className="l">{p.nat}</td><td>{money(p.price)}</td>{p.xpGW.map((x, i) => <td key={i}>{x.toFixed(1)}</td>)}<td><b>{p.pts_balanced.toFixed(1)}</b></td></tr>)}</tbody></table></div></section>
    <section className="stack sec"><h2>In form, last three gameweeks</h2>
      <div className="three">{form.map(([k, t, u]) => <div key={k} className="stack" style={{ gap: 8 }}><h3>{t}</h3>
        <ol className="list">{s.form[k].map(x => <li key={x.id}><b>{N[x.id][0]}</b><em className="g">{N[x.id][1]}, {x.s}</em><b>{x.v.toFixed(k === "xgi" ? 2 : 1)}</b></li>)}</ol><p className="small">Average {u}.{k === "dc" ? " Paid means he earned the 2 points." : ""} Past games, not a forecast.</p></div>)}</div></section>
  </>;
}
