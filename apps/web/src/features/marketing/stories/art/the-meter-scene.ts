/**
 * Art module for "The meter" (/stories/the-meter): a night cab ride where the
 * AI bill is the taxi meter, and the timeline that drives the stage. The cab
 * is one SVG (`the-meter-props.tsx`); this module fills its groups once from
 * one seed and moves every part from story time. Raw colors live here by
 * design (graphic-elements.md, art modules); the brand audit skips
 * `stories/art/`.
 *
 * The story runs on one number, `t`, from 0 to 10: one unit per screen of
 * scroll. Every part reads `t` and nothing else, so the page is the same
 * picture at the same scroll position, forwards or backwards. The road moves
 * with the scroll: scroll is the cab's motion.
 *
 * Beats: you type the first question (0); the meter starts (1); agents ride
 * all night and it races (2); you watch it, not the road (3); you type a big
 * question and delete it (4); the receipt prints up over the road (5); two
 * flat monthly plans arrive (6); one taps the meter, it stops, the wiper
 * clears the rain (7); six plans, one rests at its limit and the next takes
 * over (8); the cab opens out onto a road full of lit cabs (9); last frame.
 *
 * The SVG's units: x 0–1600 the windshield, y 0–1000 the height, horizon at
 * y 400, the dashboard from y 690 (the captions' band). The view box always
 * shows the full height and widens or narrows around x 800 with the stage.
 */
import { clamp, ease, lerp, piecewise, ramp, seeded } from '../engine/motion';
import type { Part, Parts, Scene, Timeline } from '../engine/scroll-story';

/** The words the scene draws. `the-meter/content.ts` holds them. */
export type TheMeterCopy = {
  meter: { sign: string; plan: string; fare: string; tokens: string; included: string };
  phone: { title: string; first: string; ask: string; cost: string; about: string };
  receipt: {
    title: string;
    total: string;
    lines: readonly (readonly [string, string])[];
    more: string;
  };
  plans: {
    kind: string;
    ready: string;
    inUse: string;
    resting: string;
    restingShort: string;
    cards: readonly { plan: string; team: string }[];
  };
  status: { monthEnd: string };
};

/** Ten screens: one caption each and the last frame. With reduced motion, the still each screen describes. */
export const THE_METER_TIMELINE: Timeline = {
  screens: 10,
  captions: [
    [-1, 0.5],
    [0.6, 1.5],
    [1.6, 2.5],
    [2.6, 3.5],
    [3.6, 4.5],
    [4.6, 5.5],
    [5.6, 6.5],
    [6.6, 7.5],
    [7.6, 8.5],
    [8.6, 9.5],
  ],
  rest: [0.3, 1.15, 2.3, 3.1, 4.1, 5.3, 6.25, 7.4, 8.3, 9.9],
  final: 9.55,
};

/** The stage's color before the SVG paints: the night. */
export const THE_METER_STAGE = 'bg-[#0a0b0e]';

const NS = 'http://www.w3.org/2000/svg';
const HY = 400;
const SLOT = 470;
const LINE = 30;
const LAMP = '#f6e2bf';
const fmt = (v: number) =>
  v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** The fare at story time `t`: cents per question, the overnight climb, the month. */
export function fareAt(t: number) {
  return (
    1.08 * ramp(t, 0.55, 1.6) + 1940 * ease(ramp(t, 1.6, 2.7)) + 10540 * ramp(t, 2.7, 4.6) ** 2
  );
}

/** How far the cab has driven: still until the meter starts, fast through the night. */
const DRIVEN: readonly (readonly [number, number])[] = [
  [0, 0],
  [0.55, 0],
  [1.6, 4],
  [3, 20],
  [6.8, 34],
  [9.6, 56],
  [10, 56],
];

/** The clock in the status line, in minutes after 11:00 p.m. */
const MINUTES: readonly (readonly [number, number])[] = [
  [0, 42],
  [1.6, 46],
  [2.8, 202],
];

/** A point on the road: `X` across (the road's edges at ±1.55), `d` ahead. */
const road = (X: number, d: number) => [800 + (X * 900) / d, HY + 440 / d] as const;

type El = SVGElement;

export function createTheMeterScene(
  part: Part,
  _parts: Parts,
  { copy }: { copy: TheMeterCopy },
): Scene {
  const svg = part<SVGSVGElement>('cab-art');
  const el = (tag: string, attrs: Record<string, string | number>, parent: Element) => {
    const n = document.createElementNS(NS, tag) as El;
    for (const k in attrs) n.setAttribute(k, String(attrs[k]));
    parent.appendChild(n);
    return n;
  };
  const set = (n: Element, attrs: Record<string, string | number>) => {
    for (const k in attrs) n.setAttribute(k, String(attrs[k]));
  };
  const rnd = seeded(7);
  // The groups this scene fills. A second mount (React's strict mode, a film remount) starts from empty ones.
  const filled = ['far', 'mid', 'lanes', 'cars', 'lamps', 'rain', 'receipt-lines', 'plans'].map((n) => part(n));
  for (const g of filled) g.replaceChildren();

  /* Skyline at the horizon: lit windows now, more that light up at the end. */
  const late: El[] = [];
  function skyline(g: Element, base: number, hmin: number, hmax: number, fill: string, lit: number, extra: number) {
    let x = -1200;
    while (x < 2800) {
      const w = 30 + rnd() * 70;
      const h = (hmin + rnd() * (hmax - hmin)) * (Math.abs(x + w / 2 - 800) < 120 ? 0.55 : 1);
      el('rect', { x: x.toFixed(1), y: (base - h).toFixed(1), width: w.toFixed(1), height: (h + 4).toFixed(1), fill }, g);
      for (let wy = base - h + 10; wy < base - 8; wy += 12)
        for (let wx = x + 6; wx < x + w - 6; wx += 10) {
          const r = rnd();
          const at = { x: wx.toFixed(1), y: wy.toFixed(1), width: 4, height: 6 };
          if (r < lit) el('rect', { ...at, fill: LAMP, opacity: (0.25 + rnd() * 0.5).toFixed(2) }, g);
          else if (r < lit + extra) late.push(el('rect', { ...at, fill: '#ffffff', opacity: 0 }, g));
        }
      x += w + rnd() * 6;
    }
  }
  skyline(part('far'), HY + 2, 40, 170, '#121219', 0.14, 0.22);
  skyline(part('mid'), HY + 6, 20, 110, '#0d0d12', 0.12, 0.3);
  for (let i = late.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [late[i], late[j]] = [late[j]!, late[i]!];
  }
  let litNow = 0;

  /* The road: lane dashes, street lamps, cars ahead. */
  const dashes = Array.from({ length: 24 }, () => el('path', { fill: '#cfc9bc' }, part('lanes')));
  const lamps = Array.from({ length: 14 }, (_, i) => {
    const g = el('g', {}, part('lamps'));
    return {
      i,
      side: i % 2 ? 1 : -1,
      pole: el('path', { stroke: '#1a1a1f', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' }, g),
      halo: el('circle', { fill: 'url(#meter-lamp)' }, g),
    };
  });
  /* Four cars on the night ride; a dozen more cabs, each roof sign lit, once the meter stops. */
  const AHEAD: readonly (readonly [number, number])[] = [
    [1.1, 5.2], [-1.1, 7.5], [0, 11], [1.1, 10], [-1.1, 17], [0, 15.5],
    [1.1, 14], [-1.1, 23], [0, 21], [1.1, 27], [-1.1, 31], [0, 34],
  ];
  const cars = [
    { X: -1.1, d: 8, late: 0 }, { X: 1.1, d: 13, late: 0 }, { X: 0, d: 20, late: 0 }, { X: -1.1, d: 28, late: 0 },
    ...AHEAD.map(([X, d], i) => ({ X, d, late: i + 1 })),
  ]
    .sort((a, b) => b.d - a.d)
    .map((c) => {
      const g = el('g', {}, part('cars'));
      return {
        ...c,
        glow: el('ellipse', { fill: 'url(#meter-cab-glow)' }, g),
        body: el('path', { fill: '#070709' }, g),
        tails: [el('ellipse', { fill: 'url(#meter-tail)' }, g), el('ellipse', { fill: 'url(#meter-tail)' }, g)],
        sign: el('rect', { fill: '#ffffff', rx: 2 }, g),
      };
    });

  /* Rain on the glass. One wiper from the middle of the dashboard; a drop clears when the blade passes it. */
  const PIV = [800, 760] as const;
  const drops = Array.from({ length: 96 }, () => {
    const x = 130 + rnd() * 1340, y = 130 + rnd() * 540, r = 2 + rnd() ** 2 * 7;
    const n = el('ellipse', { cx: x.toFixed(1), cy: y.toFixed(1), rx: r.toFixed(1), ry: (r * 1.15).toFixed(1), fill: 'url(#meter-drop)' }, part('rain'));
    return { n, a: (Math.atan2(y - PIV[1], x - PIV[0]) * 180) / Math.PI, on: -1 };
  });

  /* The receipt: its lines, and a total that is the meter's last fare. */
  const lines: readonly (readonly [string, string])[] = [
    [copy.receipt.title, ''],
    ['', ''],
    ...copy.receipt.lines,
    [copy.receipt.more, ''],
    ['', ''],
    [copy.receipt.total, `$${fmt(fareAt(10))}`],
  ];
  lines.forEach(([a, b], i) => {
    const y = 44 + i * LINE;
    const bold = { 'font-weight': i === 0 || i === lines.length - 1 ? 600 : 400 };
    el('text', { x: 666, y, ...bold }, part('receipt-lines')).textContent = a;
    el('text', { x: 934, y, 'text-anchor': 'end', ...bold }, part('receipt-lines')).textContent = b;
  });
  const RH = 44 + lines.length * LINE;
  set(part('paper-sheet'), { height: RH + 60 });

  /* Monthly plans: two arrive at the turn, six sit over the dashboard after it. */
  const plans = copy.plans.cards.map(({ plan, team }, i) => {
    const g = el('g', { opacity: 0 }, part('plans'));
    const dark = i % 2 === 1;
    const ink = dark ? '#f3f1ec' : '#17171a', soft = dark ? '#a3a09a' : '#69655d';
    el('rect', { x: -150, y: -94, width: 300, height: 188, rx: 18, fill: dark ? '#141417' : '#f4f1e8', stroke: dark ? '#3a3a41' : '#d6d1c4', 'stroke-width': 2 }, g);
    el('text', { x: -126, y: -52, class: 'font-sans', 'font-weight': 600, 'font-size': 28, fill: ink }, g).textContent = plan;
    el('text', { x: -126, y: -20, class: 'font-sans', 'font-size': 19, fill: soft }, g).textContent = team;
    el('rect', { x: -126, y: 40, width: 252, height: 8, rx: 4, fill: dark ? '#2a2a30' : '#e0dbcf' }, g);
    const bar = el('rect', { x: -126, y: 40, width: 0, height: 8, rx: 4, fill: ink }, g);
    el('text', { x: -126, y: 74, class: 'font-sans', 'font-size': 16, fill: soft }, g).textContent = copy.plans.kind;
    const status = el('text', { x: 126, y: 74, 'text-anchor': 'end', class: 'font-sans', 'font-weight': 500, 'font-size': 16, fill: ink }, g);
    return { g, bar, status, use: [0.6, 0.2, 0.12, 0.5, 0.16, 0.3][i] ?? 0.2 };
  });

  const world = part('world');
  const dim = part('dim');
  const meter = part('meter');
  const sign = part('sign');
  const glow = part('led-glow');
  const fare = part('fare');
  const ghost = part('ghost');
  const currency = part('currency');
  const tokens = part('tokens');
  const included = part('included');
  const receipt = part('receipt');
  const clip = part('receipt-clip');
  const paper = part('paper');
  const curl = part('curl');
  const wiper = part('wiper');
  const moves = [...svg.querySelectorAll<SVGGElement>('[data-move]')];
  const phone = part('phone');
  const sent = part('phone-sent');
  const typed = part('phone-typed');
  const cost = part('phone-cost');
  const status = part('status');

  let narrow = false;
  let H = 1;

  function clock(t: number) {
    const total = Math.round(piecewise(MINUTES, t)) + 23 * 60;
    const h = Math.floor(total / 60) % 24;
    return `${((h + 11) % 12) + 1}:${String(total % 60).padStart(2, '0')} ${h < 12 ? 'a.m.' : 'p.m.'}`;
  }

  return {
    resize(W, h) {
      H = h;
      narrow = W / h < 0.9;
      const a = W / h;
      svg.setAttribute('viewBox', `${(800 - 500 * a).toFixed(1)} 0 ${(1000 * a).toFixed(1)} 1000`);
    },

    destroy() {
      for (const g of filled) g.replaceChildren();
    },

    draw({ t }) {
      const z = piecewise(DRIVEN, t);

      /* The meter: runs, races, stops. */
      const stop = ease(ramp(t, 6.7, 7.0));
      const now = fareAt(t);
      const led = 1 - stop;
      fare.textContent = fmt(now);
      tokens.textContent = `${Math.round(now * 61000).toLocaleString('en-US')} ${copy.meter.tokens}`;
      sign.textContent = stop >= 0.5 ? copy.meter.plan : copy.meter.sign;
      set(sign, { fill: stop >= 0.5 ? '#ffffff' : t > 0.55 ? '#3a3a40' : '#f3f1ec' });
      for (const n of [fare, currency, tokens]) set(n, { opacity: led.toFixed(3) });
      set(ghost, { opacity: (0.25 + 0.75 * led).toFixed(3) });
      set(included, { opacity: ramp(t, 6.95, 7.1).toFixed(3) });
      const watch = ease(ramp(t, 2.6, 3.2)) * (1 - ease(ramp(t, 4.35, 4.8)));
      set(glow, { opacity: ((0.3 + 0.25 * ramp(t, 1.6, 2.7) + 0.45 * watch) * led).toFixed(3) });

      /* The cab opens out for the last beat; the meter steps off the dashboard when the six plans arrive. */
      const out = ease(ramp(t, 8.55, 9.2));
      const aside = ease(ramp(t, 7.35, 7.85));
      const ms = 1 + watch * (narrow ? 0.12 : 0.22);
      set(meter, {
        transform: `translate(${(800 * (1 - ms)).toFixed(1)} ${(552 * (1 - ms) + aside * 600).toFixed(1)}) scale(${ms.toFixed(4)})`,
        opacity: (1 - aside).toFixed(3),
      });
      for (const n of moves) {
        const m = n.dataset.move;
        const dx = m === 'left' ? -900 : m === 'right' ? 900 : 0;
        const dy = m === 'up' ? -300 : m === 'down' ? 700 : 0;
        set(n, { transform: `translate(${(dx * out).toFixed(1)} ${(dy * out).toFixed(1)})` });
      }
      const s = 1 + out * 0.45;
      set(world, { transform: `translate(${(800 * (1 - s)).toFixed(1)} ${(HY * (1 - s) + out * 170).toFixed(1)}) scale(${s.toFixed(4)})` });
      set(dim, { opacity: (watch * 0.62 + 0.15 * ramp(t, 3.6, 4.2) * led).toFixed(3) });

      /* Lane dashes. */
      dashes.forEach((n, i) => {
        const X = i < 12 ? -0.6 : 0.6;
        const d0 = 1.3 + ((((i % 12) * 3 - z) % 36) + 36) % 36, d1 = d0 + 1.1;
        const pts = [road(X - 0.02, d0), road(X + 0.02, d0), road(X + 0.02, d1), road(X - 0.02, d1)];
        set(n, {
          d: `M${pts.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join('L')}Z`,
          opacity: (0.55 * clamp(1 - d0 / 36)).toFixed(2),
        });
      });

      /* Street lamps pass on both sides. */
      for (const L of lamps) {
        const d = 1.15 + (((((L.i >> 1) * 5 - z * 0.9) % 35) + 35) % 35);
        const [gx, gy] = road(L.side * 1.6, d), top = HY - 470 / d, [ax] = road(L.side * 1.2, d);
        set(L.pole, {
          d: `M${gx.toFixed(1)} ${gy.toFixed(1)}L${gx.toFixed(1)} ${top.toFixed(1)}L${ax.toFixed(1)} ${(top + 8 / d).toFixed(1)}`,
          'stroke-width': (16 / d).toFixed(2),
        });
        set(L.halo, { cx: ax.toFixed(1), cy: (top + 14 / d).toFixed(1), r: (280 / d).toFixed(1), opacity: clamp(1.15 - d / 35).toFixed(2) });
      }

      /* Cars ahead. */
      const more = ramp(t, 7.2, 9.3) * AHEAD.length;
      cars.forEach((c, j) => {
        const vis = c.late ? ramp(more, c.late - 1, c.late) : 1;
        const d = c.d + Math.sin(z * 0.06 + j * 1.7) * 0.35;
        const [x, y] = road(c.X, d), q = 1 / d, w = 300 * q, h = 150 * q;
        const p = (fx: number, fy: number) => `${(x + w * fx).toFixed(1)} ${(y - h * fy).toFixed(1)}`;
        set(c.body, {
          d: `M${p(-0.5, 0)}L${p(-0.5, 0.5)}Q${p(-0.5, 0.6)} ${p(-0.4, 0.62)}L${p(-0.3, 1)}L${p(0.3, 1)}L${p(0.4, 0.62)}Q${p(0.5, 0.6)} ${p(0.5, 0.5)}L${p(0.5, 0)}Z`,
          opacity: vis.toFixed(2),
        });
        c.tails.forEach((e, k) =>
          set(e, { cx: (x + (k ? 1 : -1) * w * 0.36).toFixed(1), cy: (y - h * 0.38).toFixed(1), rx: (36 * q + 2).toFixed(1), ry: (16 * q + 1).toFixed(1), opacity: (vis * 0.75).toFixed(2) }),
        );
        const on = stop * vis;
        set(c.sign, { x: (x - w * 0.13).toFixed(1), y: (y - h - 20 * q).toFixed(1), width: (w * 0.26).toFixed(1), height: (20 * q).toFixed(1), opacity: on.toFixed(2) });
        set(c.glow, { cx: x.toFixed(1), cy: (y - h - 10 * q).toFixed(1), rx: (110 * q).toFixed(1), ry: (50 * q).toFixed(1), opacity: (on * 0.45).toFixed(2) });
      });

      /* One wiper sweep clears the glass as the meter stops. */
      const sweep = ramp(t, 7.0, 7.35);
      const swept = -178 + 176 * ramp(sweep, 0, 0.5);
      set(wiper, {
        opacity: sweep > 0 && sweep < 1 ? 1 : 0,
        transform: `translate(${PIV[0]} ${PIV[1]}) rotate(${(-178 + 176 * Math.sin(Math.PI * sweep)).toFixed(1)})`,
      });
      for (const D of drops) {
        const on = (sweep > 0 && (sweep >= 0.5 || D.a < swept) ? 0 : 1) * (1 - out);
        if (on !== D.on) {
          set(D.n, { opacity: on.toFixed(2) });
          D.on = on;
        }
      }

      /* The phone: the first question (beat 0 into 1), the question you delete (beat 4). */
      const first = ramp(t, 0.02, 0.2) * (1 - ramp(t, 1.35, 1.6));
      const big = ramp(t, 3.5, 3.8) * (1 - ramp(t, 4.4, 4.65));
      const pv = ease(Math.max(first, big));
      phone.style.opacity = pv.toFixed(3);
      phone.style.transform = `translateY(${((1 - pv) * 40).toFixed(1)}px) rotate(-5deg)`;
      if (big > 0) {
        const n = Math.round(copy.phone.ask.length * ramp(t, 3.65, 4.0) * (1 - ramp(t, 4.05, 4.35)));
        sent.style.display = 'none';
        typed.textContent = copy.phone.ask.slice(0, n);
        cost.textContent = n ? `${copy.phone.about} $${(n * 0.31).toFixed(2)}` : '$0.00';
      } else {
        const isSent = t > 0.45;
        sent.style.display = isSent ? 'block' : 'none';
        typed.textContent = isSent ? '' : copy.phone.first.slice(0, Math.round(copy.phone.first.length * ramp(t, 0.1, 0.42)));
        cost.textContent = `$${fmt(now)}`;
      }

      /* The receipt prints up out of the meter, covers the road, then drops away. */
      const printed = RH * ease(ramp(t, 4.55, 5.4));
      const drop = ease(ramp(t, 5.55, 5.95));
      const rtop = H < 520 ? 70 : 90;
      const ctop = Math.max(rtop, SLOT - printed);
      set(clip, { y: ctop.toFixed(1), height: (SLOT - ctop).toFixed(1) });
      set(paper, { transform: `translate(0 ${(SLOT - printed).toFixed(1)})` });
      set(curl, { y: ctop.toFixed(1), opacity: ramp(printed, SLOT - rtop, SLOT - rtop + 60).toFixed(2) });
      set(receipt, { transform: `translate(0 ${(drop * 700).toFixed(1)})`, opacity: (1 - drop).toFixed(3) });

      /* Plans: two arrive and the first taps the meter; then six over the dashboard, and the first rests at its limit. */
      const come = ease(ramp(t, 5.75, 6.3)), tap = ease(ramp(t, 6.45, 6.75)), go = ease(ramp(t, 6.85, 7.2));
      const fan = ease(ramp(t, 7.45, 8.0)), fanOut = ease(ramp(t, 8.5, 8.85));
      const run = ramp(t, 7.9, 8.4);
      plans.forEach((p, j) => {
        let x: number, y: number, r = 0, sc: number, op: number;
        if (j < 2 && fan === 0) {
          const hx = narrow ? (j ? 870 : 725) : j ? 1010 : 590;
          const hy = narrow ? (j ? 330 : 230) : j ? 320 : 300;
          x = lerp(j ? 1950 : -350, hx, come);
          y = lerp(1200, hy, come);
          r = lerp(j ? 24 : -24, j ? 6 : -6, come);
          sc = narrow ? 0.85 : 1;
          if (j === 0) {
            x = lerp(x, 800, tap);
            y = lerp(y, SLOT, tap);
            r = lerp(r, 0, tap);
            sc = lerp(sc, 0.75, tap);
          }
          op = come * (1 - (j ? ease(ramp(t, 6.8, 7.0)) : go));
          sc *= 1 - 0.25 * go;
        } else {
          const gx = narrow ? 800 : 470 + (j % 3) * 330;
          const gy = narrow ? 170 + j * 76 : 250 + Math.floor(j / 3) * 200;
          sc = 0.9;
          x = gx;
          y = lerp(1150 + j * 40, gy, fan) + fanOut * 900;
          op = fan * (1 - fanOut);
        }
        set(p.g, { transform: `translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${r.toFixed(2)}) scale(${sc.toFixed(3)})`, opacity: op.toFixed(3) });
        let use = p.use;
        let label = copy.plans.ready;
        if (j === 0) {
          use = lerp(0.6, 1, ramp(run, 0, 0.5));
          if (run >= 0.5) label = narrow ? copy.plans.restingShort : copy.plans.resting;
          else if (fan > 0 || tap > 0.5) label = copy.plans.inUse;
        }
        if (j === 1) {
          use = lerp(0.2, 0.34, ramp(run, 0.5, 1));
          if (run >= 0.5) label = copy.plans.inUse;
        }
        set(p.bar, { width: (252 * use).toFixed(1) });
        set(p.status, { y: narrow ? -20 : 74 });
        if (p.status.textContent !== label) p.status.textContent = label;
      });

      /* The whole company: the city's windows light up one by one. */
      const want = Math.floor(late.length * ramp(t, 7.3, 9.75));
      if (want !== litNow) {
        const [a, b, on] = want > litNow ? [litNow, want, 1] : [want, litNow, 0];
        for (let q = a; q < b; q++) set(late[q]!, { opacity: on ? (0.35 + (q % 5) * 0.13).toFixed(2) : 0 });
        litNow = want;
      }

      /* The status line: the night's clock, then the month's end. */
      status.textContent = t < 4.45 ? clock(t) : t < 5.95 ? copy.status.monthEnd : '';
    },
  };
}
