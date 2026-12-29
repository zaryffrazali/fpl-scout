import { Component, useState, useEffect } from "react";
import { meta, dayTime } from "./lib.jsx";
import Home from "./Home.jsx";
import Fixtures from "./Fixtures.jsx";
import Players from "./Players.jsx";
import Planner from "./Planner.jsx";
import Wildcard from "./Wildcard.jsx";
import Method from "./Method.jsx";

const TABS = [["home", "Home"], ["fixtures", "Fixtures"], ["players", "Players"], ["planner", "Planner"], ["wildcard", "Wildcard"], ["method", "Method"]];
const fromHash = () => { const h = location.hash.slice(1); return TABS.some(t => t[0] === h) ? h : "home"; };
const json = (u, o) => fetch(u, o).then(r => { if (!r.ok) throw new Error(`${u} ${r.status}`); return r.json(); });
// While a new version is going live, a visitor can briefly get one new data file and one old one (or a web page in place of
// a file). Try again past every cache before giving up.
const loadOnce = n => {
  const q = n ? `?r=${Date.now()}` : "", o = n ? { cache: "no-store" } : undefined;
  return Promise.all([json(`/data/players.json${q}`, o), json(`/data/site.json${q}`, o)]).then(([p, s]) => {
    if (p.gw_from !== s.gw) throw new Error("players.json and site.json are from different builds");
    return [p, s];
  });
};
const WAITS = [1000, 3000, 6000, 10000];
const load = (n = 0) => loadOnce(n).catch(e => {
  if (n >= WAITS.length) throw e;
  return new Promise(r => setTimeout(r, WAITS[n])).then(() => load(n + 1));
});
// One broken page must not take the header and the other pages down with it.
class Guard extends Component {
  state = { bad: false };
  static getDerivedStateFromError() { return { bad: true }; }
  componentDidCatch(e) { console.error(e); }
  render() {
    return this.state.bad ? <div className="msg" role="alert"><img src="/img/makkauijau_shout.png" alt="" height="110" /><h2>Mak kau ijau, page ni rosak</h2><p>This page hit an error. The other pages still work.</p></div> : this.props.children;
  }
}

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
    load().then(([p, s]) => {
      meta.from = p.gw_from; meta.horizon = p.horizon; setData({ players: p.players, s });
    }).catch(e => { console.error(e); setFailed(true); });
  }, []);
  useEffect(() => { document.title = `${TABS.find(t => t[0] === tab)[1]} | makscouthijau`; }, [tab]);
  const P = { ...data, mobile, watch, toggleWatch };
  return <>
    <header className="top"><div>
      <a className="brand" href="#home"><img src="/img/makkauijau.png" alt="" />makscouthijau</a>
      <nav aria-label="Main">{TABS.map(([k, t]) => <a key={k} href={`#${k}`} aria-current={tab === k ? "page" : undefined}>{t}</a>)}</nav></div></header>
    <main>{failed ? <div className="msg" role="alert"><img src="/img/makkauijau_shout.png" alt="" height="110" /><h2>Mak kau ijau, data tak nak load</h2><p>The data didn’t load after five tries. Check the connection, then try again.</p><button type="button" className="btn" onClick={() => location.reload()}>Try again</button></div>
      : !data ? <div className="msg" role="status"><img src="/img/makkauijau.png" alt="" height="110" /><b>Mak kau ijau…</b></div>
      : <Guard key={tab}>{tab === "fixtures" ? <Fixtures {...P} /> : tab === "players" ? <Players {...P} /> : tab === "planner" ? <div className="planner"><Planner pool={data.players} {...P} /></div>
      : tab === "wildcard" ? <Wildcard {...P} /> : tab === "method" ? <Method {...P} /> : <Home {...P} />}</Guard>}</main>
    {data && <footer>tucheliban’s FPL Scout. Results through GW{data.s.through}, updated {dayTime(data.s.built)}. Data: FPL, Kalshi, WhoScored, vaastav archive.</footer>}
  </>;
}
