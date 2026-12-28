import { useState, useEffect } from "react";
import { meta, dayTime } from "./lib.jsx";
import Home from "./Home.jsx";
import Fixtures from "./Fixtures.jsx";
import Players from "./Players.jsx";
import Planner from "./Planner.jsx";
import Wildcard from "./Wildcard.jsx";
import Method from "./Method.jsx";

const TABS = [["home", "Home"], ["fixtures", "Fixtures"], ["players", "Players"], ["planner", "Planner"], ["wildcard", "Wildcard"], ["method", "Method"]];
const fromHash = () => { const h = location.hash.slice(1); return TABS.some(t => t[0] === h) ? h : "home"; };
const json = u => fetch(u).then(r => { if (!r.ok) throw new Error(`${u} ${r.status}`); return r.json(); });

export default function App() {
  const [tab, setTab] = useState(fromHash), [data, setData] = useState(null), [failed, setFailed] = useState(false), [mobile, setMobile] = useState(innerWidth <= 760);
  const [watch, setWatch] = useState(() => { try { return JSON.parse(localStorage.getItem("fpl_watch") || "[]"); } catch { return []; } });
  const toggleWatch = id => setWatch(w => w.includes(id) ? w.filter(x => x !== id) : [...w, id]);
  useEffect(() => { try { localStorage.setItem("fpl_watch", JSON.stringify(watch)); } catch { /* private mode */ } }, [watch]);
  useEffect(() => {
    const h = () => { setTab(fromHash()); scrollTo(0, 0); }, r = () => setMobile(innerWidth <= 760);
    addEventListener("hashchange", h); addEventListener("resize", r);
    return () => { removeEventListener("hashchange", h); removeEventListener("resize", r); };
  }, []);
  useEffect(() => {
    Promise.all([json("/data/players.json"), json("/data/site.json")]).then(([p, s]) => {
      if (p.gw_from !== s.gw) throw new Error("players.json and site.json are from different builds");
      meta.from = p.gw_from; meta.horizon = p.horizon; setData({ players: p.players, s });
    }).catch(e => { console.error(e); setFailed(true); });
  }, []);
  useEffect(() => { document.title = `${TABS.find(t => t[0] === tab)[1]} | makscouthijau`; }, [tab]);
  const P = { ...data, mobile, watch, toggleWatch };
  return <>
    <header className="top"><div>
      <a className="brand" href="#home"><img src="/img/makkauijau.png" alt="" />makscouthijau</a>
      <nav aria-label="Main">{TABS.map(([k, t]) => <a key={k} href={`#${k}`} aria-current={tab === k ? "page" : undefined}>{t}</a>)}</nav></div></header>
    <main>{failed ? <div className="msg" role="alert"><img src="/img/makkauijau_shout.png" alt="" height="110" /><h2>Mak kau ijau, data tak nak load</h2><p>The data didn’t load. Refresh the page to try again.</p></div>
      : !data ? <div className="msg" role="status"><img src="/img/makkauijau.png" alt="" height="110" /><b>Mak kau ijau…</b></div>
      : tab === "fixtures" ? <Fixtures {...P} /> : tab === "players" ? <Players {...P} /> : tab === "planner" ? <div className="planner"><Planner pool={data.players} {...P} /></div>
      : tab === "wildcard" ? <Wildcard {...P} /> : tab === "method" ? <Method {...P} /> : <Home {...P} />}</main>
    {data && <footer>tucheliban’s FPL Scout. Results through GW{data.s.through}, updated {dayTime(data.s.built)}. Data: FPL, Kalshi, WhoScored, vaastav archive.</footer>}
  </>;
}
