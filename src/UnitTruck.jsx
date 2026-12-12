/* The little truck drawing, shared by the app (an order's Units panel) and
   the customer's page. Its own copy of the few colors it needs, so the
   customer page doesn't load the whole app for it. */
const C = { ink: "#221D19", paper: "#F6F3EC", kraft: "#E4DCCB", moss: "#4A5D3A", gold: "#B8862B" };
const num = (n, d = 0) => (Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });

/* The little truck: an old-style yellow pickup (round cab, fat fenders, whitewalls,
   the GNWS logo on the door) whose bed is a battery. Its cells fill as units
   get built; a short unit fills part of a cell. */
export function UnitTruck({ cells, height = 46, maxWidth = 420 }) {
  const H = height;
  const n = Math.max(1, cells.length);
  const front = H * 1.75; // cab and hood
  const gap = n > 24 ? 1.5 : Math.max(1.5, H * 0.05);
  const cellW = Math.max(3, Math.min(H * 0.42, (maxWidth - front - 12) / n - gap));
  const bedW = n * (cellW + gap) + gap + 4;
  const bx = 5; // bed starts after the battery nub
  const bedTop = H * 0.16, bedH = H * 0.52;
  const yb = H * 0.78; // bottom of the body
  const x0 = bx + bedW + 1; // back of the cab
  const cw = H * 0.72, hl = H * 0.82;
  const nose = x0 + cw + hl + H * 0.16;
  const W = nose + H * 0.06;
  const r = H * 0.17; // tire
  const wy = yb + H * 0.04;
  const body = "#E9B92F", ink = C.ink, chrome = "#d9d6cf"; // Leo's yellow
  const full = cells.length > 0 && cells.every((f) => f >= 0.999);
  const frontWheel = x0 + cw + hl * 0.62;
  const rearWheels = bedW > H * 4.2 ? [bx + bedW * 0.28, bx + bedW * 0.74] : [bx + bedW * 0.62];
  const fender = (cx) => `M ${cx - r * 1.75} ${yb} Q ${cx - r * 1.6} ${yb - r * 1.75} ${cx} ${yb - r * 1.8} Q ${cx + r * 1.6} ${yb - r * 1.75} ${cx + r * 1.75} ${yb} Z`;
  const wheel = (cx, k) => (
    <g key={k}>
      <circle cx={cx} cy={wy} r={r} fill={ink} />
      <circle cx={cx} cy={wy} r={r * 0.66} fill="#fff" />
      <circle cx={cx} cy={wy} r={r * 0.45} fill={chrome} stroke={ink} strokeWidth={Math.max(0.6, H * 0.012)} />
    </g>
  );
  const sw = Math.max(1, H * 0.03);
  return (
    <svg width={W} height={wy + r + 1} viewBox={`0 0 ${W} ${wy + r + 1}`} role="img"
      aria-label={`${num(cells.reduce((s, f) => s + f, 0), 1)} of ${cells.length} units built`} style={{ display: "block", maxWidth: "100%" }}>
      {/* running board and frame */}
      <rect x={bx + H * 0.1} y={yb - H * 0.02} width={nose - bx - H * 0.2} height={H * 0.06} rx={H * 0.02} fill={ink} />
      {/* rear fenders, tucked under the bed so they never cover a cell */}
      {rearWheels.map((cx, i) => <path key={i} d={fender(cx)} fill={body} stroke={ink} strokeWidth={sw} />)}
      {/* bed: the battery */}
      <rect x={0} y={bedTop + bedH * 0.32} width={bx} height={bedH * 0.36} rx={1.5} fill={ink} />
      <rect x={bx} y={bedTop} width={bedW} height={bedH} rx={H * 0.05} fill={C.paper} stroke={ink} strokeWidth={sw} />
      {cells.map((f, i) => {
        const x = bx + 2 + gap + i * (cellW + gap);
        const ch = bedH - 2 * (gap + 2);
        const y = bedTop + gap + 2;
        return (
          <g key={i}>
            <rect x={x} y={y} width={cellW} height={ch} rx={1.2} fill={C.kraft} />
            {f > 0 && <rect x={x} y={y + ch * (1 - f)} width={cellW} height={ch * f} rx={1.2} fill={full ? C.gold : C.moss} />}
          </g>
        );
      })}
      {/* cab and hood */}
      <path
        d={`M ${x0} ${yb} L ${x0} ${H * 0.2} Q ${x0} ${H * 0.03} ${x0 + H * 0.2} ${H * 0.03} L ${x0 + cw - H * 0.18} ${H * 0.03}
            Q ${x0 + cw - H * 0.04} ${H * 0.03} ${x0 + cw + H * 0.02} ${H * 0.36} L ${x0 + cw + hl} ${H * 0.4}
            Q ${nose} ${H * 0.42} ${nose} ${H * 0.58} L ${nose} ${yb} Z`}
        fill={body} stroke={ink} strokeWidth={sw} strokeLinejoin="round" />
      {/* window */}
      <path d={`M ${x0 + H * 0.1} ${H * 0.34} L ${x0 + H * 0.1} ${H * 0.17} Q ${x0 + H * 0.1} ${H * 0.1} ${x0 + H * 0.2} ${H * 0.1} L ${x0 + cw - H * 0.2} ${H * 0.1} Q ${x0 + cw - H * 0.1} ${H * 0.1} ${x0 + cw - H * 0.05} ${H * 0.34} Z`}
        fill="#dfe8ee" stroke={ink} strokeWidth={sw * 0.6} />
      {/* door with the GNWS logo */}
      <circle cx={x0 + cw * 0.46} cy={H * 0.56} r={H * 0.15} fill="#fff" stroke={ink} strokeWidth={sw * 0.5} />
      <image href="/logos/gnws.png" x={x0 + cw * 0.46 - H * 0.14} y={H * 0.56 - H * 0.14} width={H * 0.28} height={H * 0.28} />
      {/* front fender, grille, headlight, bumper */}
      <path d={fender(frontWheel)} fill={body} stroke={ink} strokeWidth={sw} />
      {[0, 1, 2].map((i) => (
        <rect key={i} x={nose - H * 0.1 + i * H * 0.03} y={H * 0.5} width={H * 0.018} height={H * 0.24} fill={chrome} />
      ))}
      <circle cx={frontWheel + r * 1.1} cy={yb - r * 1.45} r={H * 0.07} fill="#fff6c8" stroke={ink} strokeWidth={sw * 0.7} />
      <rect x={nose - H * 0.04} y={yb - H * 0.06} width={H * 0.12} height={H * 0.08} rx={H * 0.03} fill={chrome} stroke={ink} strokeWidth={sw * 0.5} />
      <rect x={bx - 2} y={yb - H * 0.06} width={H * 0.1} height={H * 0.07} rx={H * 0.03} fill={chrome} stroke={ink} strokeWidth={sw * 0.5} />
      {rearWheels.map((cx, i) => wheel(cx, `r${i}`))}
      {wheel(frontWheel, "f")}
    </svg>
  );
}
