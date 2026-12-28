const T = ({ head, rows }) => <div className="scroll"><table className="t"><thead><tr>{head.map((h, i) => <th key={h} className={i ? "" : "l"}>{h}</th>)}</tr></thead><tbody>{rows.map(r => <tr key={r[0]}>{r.map((c, i) => i ? <td key={i} className="wrap">{c}</td> : <th key={i} scope="row" className="l wrap">{c}</th>)}</tr>)}</tbody></table></div>;
export default function Method({ s }) {
  return <>
    <div className="lead"><h1>How it works</h1><p>The model estimates how likely each scoring event is, then adds up the FPL points. It uses results through GW{s.through}.</p></div>
    <details open><summary>Where the data comes from</summary><div><ul>
      <li>FPL: minutes, expected goals and assists, defensive actions, prices, ownership and injury flags.</li>
      <li>Kalshi: match and total-goals prices for the next two gameweeks. The second week’s prices have barely traded, so they are less reliable.</li>
      <li>WhoScored: where each chance and shot happened.</li>
      <li>Past seasons: the vaastav Fantasy-Premier-League archive.</li></ul></div></details>
    <details><summary>Fixture difficulty</summary><div>
      <p>Goals for = league average × attack rating × opponent’s defence rating × home or away × how the opponent’s conceded positions match the attack.</p>
      <p>Ratings blend this season with last season’s, because one season’s rating carries over only in part. Match prices replace the ratings for the next two gameweeks.</p>
      <p>On 28 December, 24 versions were tested on 200 team performances from GW8–17. Lower error is better.</p>
      <T head={["Version", "Error", "Decision"]} rows={[["Ratings only", "0.558", "Starting point"], ["Add conceded by position", "0.553", "Used. The gain is within noise"], ["Add flank weakness", "0.560", "Shown, not used"], ["Weight recent games more", "0.559 to 0.560", "Not used"], ["Separate home advantage per club", "0.578", "Not used"], ["League average for everyone", "0.658", "For comparison"]]} /></div></details>
    <details><summary>Player points</summary><div><ul>
      <li>Starts: from the last four gameweeks and FPL’s flag, scaled so each club fields one keeper and ten others.</li>
      <li>Goals and assists: each player’s own rate, blended with last season and the position average, then scaled to the fixture.</li>
      <li>Clean sheets, saves and goals conceded: from the opponent’s expected goals.</li>
      <li>Defensive points: the chance of reaching 10 actions for defenders, or 12 for midfielders and forwards.</li>
      <li>Bonus: a fixed 6.35 points a match, shared by this season’s bonus record.</li></ul></div></details>
    <details><summary>Wildcard timing</summary><div>
      <p>For each gameweek, 80 simulated seasons compare playing the wildcard then with never playing it. Both sides use free transfers every week, planning six gameweeks ahead on what is known at the time.</p>
      <p>These inputs are assumptions, not measurements: a regular loses his place 5% of weeks and returns 15% of weeks, form drifts by 4% a week, prices do not move, and no other chip is played.</p></div></details>
    <details><summary>What it gets wrong</summary><div><ul>
      <li>It ranks starters only a little better than chance. In a one-week test on GW17, its order had a correlation of 0.14 with actual points, against 0.02 for price.</li>
      <li>Team news beyond FPL’s flag is not included, so a returning first-choice player is underrated until he starts again.</li>
      <li>Penalties are estimated, because Understat, the shot source used for them, is down.</li>
      <li>Blanks and doubles count only once the league confirms them, except in the wildcard’s doubles view.</li></ul></div></details>
  </>;
}
