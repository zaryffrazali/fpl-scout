// The projections are computed by the Python model and read here as they are: no scoring formula lives in the browser.
export const meta = { from: 1, horizon: 5 };
export const GW_IDX = () => Array.from({ length: meta.horizon }, (_, i) => i);
export const gwLabel = i => `GW${meta.from + i}`;
export const spanLabel = () => `${gwLabel(0)}–${meta.from + meta.horizon - 1}`;
export const mdScore = (p, i) => {
  const f = (p.fixtures || [])[i];
  return { pts: p.xpGW?.[i] ?? 0, opp: f ? `${f.opponent}${f.home ? "" : " (A)"}` : null };
};
export const badge = p => p.team_code
  ? <img src={`https://resources.premierleague.com/premierleague/badges/t${p.team_code}.png`} alt="" loading="lazy" width="18" height="18" style={{ objectFit: "contain", verticalAlign: "-3px" }} />
  : null;
export const pct = x => `${Math.round(x * 100)}%`;
export const money = x => `£${x.toFixed(1)}m`;
const D = (iso, o) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", ...o }).format(new Date(iso));
export const dayTime = iso => `${D(iso, { weekday: "short", day: "numeric", month: "short" })}, ${D(iso, { hour: "2-digit", minute: "2-digit" })}`;
export const day = iso => D(iso, { weekday: "short" });
export const Toggle = ({ label, value, set, options }) => (
  <div className="group" role="group" aria-label={label}>
    {options.map(([k, t]) => <button key={k} type="button" className="btn" aria-pressed={value === k} onClick={() => set(k)}>{t}</button>)}
  </div>);
