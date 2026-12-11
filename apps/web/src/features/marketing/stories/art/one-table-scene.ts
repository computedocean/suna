/**
 * Art module for the "one table" story (/stories/one-table): one office seen
 * from directly above in soft daylight, like an architect's model, drawn on a
 * canvas, and the timeline that drives every part of the stage from the
 * scroll position. Raw colors live here by design (graphic-elements.md, art
 * modules); the brand audit skips `stories/art/`.
 *
 * The story runs on one number, `t`, from 0 to 10: one unit per screen of
 * scroll. Every part reads `t` and nothing else, so the page is the same
 * picture at the same scroll position, forwards or backwards.
 *
 * The floor plan has its own units. The booths, and later the table, run
 * along x. A wide screen sees the plan as drawn; a tall screen (a phone) sees
 * it turned a quarter, so the long table runs down the screen. The camera
 * frames a rectangle of the plan per key, and each screen fits it above the
 * captions.
 */
import { clamp, ease, lerp, mix, ramp, seeded, span } from '../engine/motion';
import type { Part, Parts, Scene, Timeline } from '../engine/scroll-story';
import type { StoryTheme } from '../scroll-story';

type V = { x: number; y: number };
type Box = { x0: number; y0: number; x1: number; y1: number };
/**
 * A partition: its standing footprint, the way it falls (one of fx, fy is
 * ±1), when it starts to fall, and the strip of the table it becomes.
 */
type Wall = Box & { fx: number; fy: number; s: number; to: Box };
/** A person: where, facing which way, how visible, the shoulders' sway while walking, how much their arms rest on the table, and their screen's light on them. */
type Pose = {
  x: number;
  y: number;
  a: number;
  on: number;
  sway: number;
  arms: number;
  rim?: number;
};
/**
 * A camera key: at `t`, frame a `long` × `cross` rectangle of the plan around
 * (cx, cy); `oy` moves it down the screen, in screen heights. A phone may
 * frame its own rectangle (`nLong`, `nCross`, `ncx`, `noy`): it sees the plan
 * turned, through a narrow window.
 */
type Key = readonly [
  t: number,
  cx: number,
  cy: number,
  long: number,
  cross: number,
  oy: number,
  nLong?: number,
  nCross?: number,
  ncx?: number,
  noy?: number,
];
type Path = { pts: V[]; cum: number[]; len: number };
type PageKind = 'report' | 'note';

const BLUE = '0,153,255';
const SHADE = '92,72,44';
/** The office floor. The page and the stage take it too, so the first paint is daylight (page.tsx, one-table-story.tsx). */
export const ONE_TABLE_FLOOR = '#f5f1ea';
/** The stage's background before the canvas paints: the floor. */
export const ONE_TABLE_STAGE = 'bg-[#f5f1ea]';
const FLOOR = ONE_TABLE_FLOOR;
const PAPER = '#ede8df';
const VEIL = 'rgba(245,241,234,.62)';
const WALL = '#fffefb';
const WALL_EDGE = '#e0d8ca';
const OAK = '#e4cfac';
const OAK_LIGHT = '#eddcbf';
const CHAIR = '#d6cebf';
const CHAIR_BACK = '#c2b8a7';
const BODY = '#bb9a7e';
const HEAD = '#9e7e63';
const LAPTOP = '#b9bbbe';
const LID = '#6b6f75';
const PAGE = '#ffffff';
const INK = '#cbc2b2';
const INK_DARK = '#a3978a';
const GLASS = '#d5dadc';
const KNOCK = '#8f8476';
const ROUTE = 'rgba(143,132,118,.6)';

/** The building's outer walls (center lines) and their thickness. It runs well past the table, so no frame shows its ends. */
const B = { x0: -500, y0: 0, x1: 2100, y1: 1040 };
const OT = 18;
/** Window centers along the top wall; each is 120 wide. */
const WINDOWS = Array.from({ length: 13 }, (_, i) => -400 + i * 200);
/** Where the top wall breaks: at every window, and once past its right end. */
const WALL_BREAKS = [...WINDOWS, B.x1 + OT / 2 + 60];
/** The booths: three per row, two rows facing each other across the spine. */
const X0 = 470;
const BW = 220;
const TOP = 220;
const SPINE = 450;
const BOT = 680;
const T = 10;
const WH = 60;
/** Shadow per unit of height: daylight comes through the windows in the top wall. */
const SHX = 0.2;
const SHY = 0.42;
/** The table once the walls are down, and once the whole team sits at it. */
const TABLE = { x0: 455, y0: 394, x1: 1145, y1: 506 };
const TABLE_LONG = { x0: 195, x1: 1405 };
const LIGHT = { x: 800, y: 450 };
const REPORT = { x: 730, y: 450 };
const SLOTS: V[] = [
  { x: 878, y: 450 },
  { x: 972, y: 450 },
  { x: 1066, y: 450 },
];
/** On a phone the cards stack down the screen, so they sit closer to keep the thread above the caption. */
const SLOTS_NARROW: V[] = [
  { x: 858, y: 450 },
  { x: 920, y: 450 },
  { x: 982, y: 450 },
];
const KNOCK_AT = { x: 477, y: 588 };
/** The three booths drafting the same report (Members 2, 4 and 6), and when each page appears. */
const WRITERS = [1, 3, 5] as const;
const PAGE_AT = [2.32, 2.46, 2.6] as const;
/** The report's chart: four bars, the same in every copy, so the copies read as one report. */
const BARS = [0.5, 0.8, 0.62, 1] as const;
/** The thread: who sends each message, and when. Member 3 leaves after sending. */
const SENDERS = [1, 2, 5] as const;
const SENT_AT = [6.6, 6.8, 7.06] as const;

/** Ten screens: one caption each (the last frame is the tenth), and with reduced motion the still each caption describes. */
export const ONE_TABLE_TIMELINE: Timeline = {
  screens: 10,
  captions: [
    [-1, 1.1],
    [1.3, 2.2],
    [2.34, 3.22],
    [3.36, 4.26],
    [4.4, 5.25],
    [5.5, 6.45],
    [6.58, 7.48],
    [7.62, 8.5],
    [8.62, 9.42],
  ],
  rest: [0.45, 1.75, 3.0, 3.98, 4.96, 6.25, 7.36, 8.18, 9.25, 9.9],
  final: 9.45,
};

const KEYS: readonly Key[] = [
  // The opening pushes in, so the first scroll moves the picture.
  [0, 800, 452, 880, 638, 0, 770, 550],
  [1.05, 800, 450, 780, 560, 0, 690, 490],
  // A phone sees one row of booths whole, the other row out of frame.
  [1.4, 800, 322, 660, 300, 0, 520, 296, 800],
  [2.15, 826, 324, 640, 292, 0, 505, 290, 812],
  // Close on the three booths writing the same report.
  [2.45, 830, 452, 700, 322, 0, 560, 400, 830],
  [3.3, 830, 452, 690, 316, 0, 550, 392, 830],
  [3.5, 790, 462, 900, 660, 0],
  [4.35, 790, 462, 900, 660, 0],
  [5.25, 800, 452, 840, 600, 0, 760, 560],
  [5.65, 800, 450, 820, 420, 0, 740, 400],
  [6.5, 800, 450, 800, 405, 0, 720, 390],
  // The thread: Member 1's seat whole at the left edge, the cards and the empty end at the right.
  [6.78, 902, 446, 600, 312, 0, 420, 270, 870],
  [7.5, 910, 446, 590, 304, 0, 400, 262, 876],
  // The approval: Member 4 whole at the left, Member 6 whole and clear of the dots at the right.
  [7.75, 700, 440, 560, 330, 0, 380, 270, 645],
  [8.5, 700, 440, 545, 322, 0, 360, 262, 635],
  // The team: a phone frames the table from its near end, under the bar; it runs off below.
  [9.2, 800, 450, 1420, 620, 0, 700, 380, 504],
  // The last frame: the camera settles before the title fades in, the table below the actions.
  [9.42, 800, 450, 1400, 580, 0.2, 920, 700, 800, 0.49],
  [10, 800, 450, 1400, 580, 0.2, 920, 700, 800, 0.49],
];

/** The six seats: Members 1–3 along the top row facing down, 4–6 along the bottom row facing up. A little turn each, so nobody sits like a pin. */
const SEATS = (() => {
  const rnd = seeded(5);
  return [0, 1, 2, 3, 4, 5].map((i) => ({
    x: X0 + BW * (i % 3) + BW / 2,
    y: i < 3 ? 368 : 532,
    f: i < 3 ? 1 : -1,
    turn: (rnd() - 0.5) * 0.24,
  }));
})();
/** Neighbors turned to each other once the team is at the table, keyed by x × f (the row). */
const TALK = new Map([
  [-360, 0.62],
  [-470, -0.62],
  [1240, -0.6],
  [1350, 0.6],
]);
/** Where the rest of the team sits once the table grows: between and beyond the first six. */
const MORE = (() => {
  const rnd = seeded(9);
  return [250, 360, 470, 690, 910, 1130, 1240, 1350].flatMap((x) =>
    [1, -1].map((f) => ({ x, f, turn: TALK.get(x * f) ?? (rnd() - 0.5) * 0.1 })),
  );
})();

const boothBox = (r: number, c: number): Box => ({
  x0: X0 + BW * c + T / 2,
  x1: X0 + BW * (c + 1) - T / 2,
  y0: r === 0 ? TOP + T / 2 : SPINE + T / 2,
  y1: r === 0 ? SPINE - T / 2 : BOT - T / 2,
});

/** A partition's flat footprint once it lies on the floor. */
function flatBox(w: Box & { fx: number; fy: number }): Box {
  if (w.fx > 0) return { ...w, x0: w.x1, x1: w.x1 + WH };
  if (w.fx < 0) return { ...w, x0: w.x0 - WH, x1: w.x0 };
  if (w.fy > 0) return { ...w, y0: w.y1, y1: w.y1 + WH };
  return { ...w, y0: w.y0 - WH, y1: w.y0 };
}

/** The strip of the table a flat partition becomes: its own stretch of x, on its own side of the spine. */
function landing(flat: Box, top: boolean): Box {
  const x0 = clamp(flat.x0, TABLE.x0, TABLE.x1 - 24);
  return {
    x0,
    x1: Math.max(x0 + 24, clamp(flat.x1, TABLE.x0, TABLE.x1)),
    y0: top ? TABLE.y0 : SPINE,
    y1: top ? SPINE : TABLE.y1,
  };
}

function buildWalls() {
  const walls: Wall[] = [];
  const start = (x: number, y: number) =>
    4.5 + Math.hypot(x - KNOCK_AT.x, y - KNOCK_AT.y) * 0.00044;
  const add = (w: Box & { fx: number; fy: number; s: number }, top: boolean) =>
    walls.push({ ...w, to: landing(flatBox(w), top) });
  for (let c = 0; c <= 3; c++) {
    const x = X0 + BW * c;
    for (const [y0, y1] of [
      [TOP, SPINE],
      [SPINE, BOT],
    ] as const) {
      // Every wall falls away from the knock: the end walls outward, the rest toward +x.
      add(
        {
          x0: x - T / 2,
          x1: x + T / 2,
          y0: y0 - T / 2,
          y1: y1 + T / 2,
          fx: c === 0 ? -1 : 1,
          fy: 0,
          s: start(x, (y0 + y1) / 2),
        },
        y0 === TOP,
      );
    }
  }
  for (const [y, fy] of [
    [TOP, -1],
    [BOT, 1],
  ] as const) {
    let x = X0 - T / 2;
    for (let c = 0; c <= 3; c++) {
      const d0 = c < 3 ? X0 + BW * c + 28 : X0 + BW * 3 + T / 2;
      add(
        { x0: x, x1: d0, y0: y - T / 2, y1: y + T / 2, fx: 0, fy, s: start((x + d0) / 2, y) },
        y === TOP,
      );
      x = d0 + 56;
    }
  }
  // Which walls close each booth: its light leaves the booth as they fall.
  const touches = (w: Box, b: Box) =>
    w.x0 <= b.x1 + T && w.x1 >= b.x0 - T && w.y0 <= b.y1 + T && w.y1 >= b.y0 - T;
  const booths = [0, 1, 2, 3, 4, 5].map((i) => {
    const box = boothBox(i < 3 ? 0 : 1, i % 3);
    return { box, walls: walls.filter((w) => touches(w, box)) };
  });
  return { walls, booths, spineAt: start(800, SPINE) };
}

function makePath(pts: V[]): Path {
  const cum = [0];
  for (let i = 1; i < pts.length; i++)
    cum.push(cum[i - 1]! + Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y));
  return { pts, cum, len: cum[cum.length - 1]! };
}

function pointAt(p: Path, d: number): V {
  d = clamp(d, 0, p.len);
  let i = 1;
  while (i < p.pts.length - 1 && p.cum[i]! < d) i++;
  const A = p.pts[i - 1]!;
  const Bp = p.pts[i]!;
  const k = (d - p.cum[i - 1]!) / Math.max(1e-6, p.cum[i]! - p.cum[i - 1]!);
  return { x: lerp(A.x, Bp.x, k), y: lerp(A.y, Bp.y, k) };
}

/** A walker on a path at progress `u` (0–1): where they are, which way they face, and how far they have walked. */
function walk(p: Path, u: number) {
  const d = clamp(u) * p.len;
  const at = pointAt(p, d);
  const a = pointAt(p, d - 16);
  const b = pointAt(p, d + 16);
  return { x: at.x, y: at.y, a: Math.atan2(b.y - a.y, b.x - a.x), d };
}

const lerpAngle = (a: number, b: number, k: number) =>
  a + Math.atan2(Math.sin(b - a), Math.cos(b - a)) * k;
const lerpBox = (a: Box, b: Box, k: number): Box => ({
  x0: lerp(a.x0, b.x0, k),
  y0: lerp(a.y0, b.y0, k),
  x1: lerp(a.x1, b.x1, k),
  y1: lerp(a.y1, b.y1, k),
});
/** A walk's pace: mostly even, easing in and out at the ends. */
const pace = (t: number, a: number, b: number) => {
  const k = ramp(t, a, b);
  return lerp(k, ease(k), 0.6);
};

export function createOneTableScene(
  part: Part,
  parts: Parts,
  opts: { copies: string; onTheme: (theme: StoryTheme) => void },
): Scene {
  const canvas = part<HTMLCanvasElement>('floor');
  const ctx = canvas.getContext('2d');
  if (!ctx) return { draw() {} };
  const c2 = ctx;
  const messages = parts('message');
  const captions = parts('caption');
  const approval = part('approval');
  const approveBtn = part('approve');
  const stamp = part('stamp');
  const arm = part('arm');
  const hand = part('hand');
  const status = part('status');

  const { walls, booths, spineAt } = buildWalls();
  // Member 1 carries notes the long way round, to Member 4 across the spine.
  const away = makePath([
    { x: 580, y: 346 },
    { x: 524, y: 296 },
    { x: 524, y: 182 },
    { x: 416, y: 182 },
    { x: 416, y: 738 },
    { x: 526, y: 738 },
    { x: 526, y: 640 },
    { x: 528, y: 592 },
  ]);
  const back = makePath([
    { x: 528, y: 592 },
    { x: 424, y: 606 },
    { x: 420, y: 328 },
    { x: 578, y: 330 },
  ]);
  const leave = makePath([
    { x: 1020, y: 342 },
    { x: 1066, y: 312 },
    { x: 1240, y: 308 },
  ]);
  const DROP_U = 0.75;
  const dropFrom = walk(away, DROP_U);
  const DROP_TO = { x: 392, y: 762, r: 0.55 };
  const GIVE_TO = { x: 532, y: 480, r: 0.1 };

  // One soft blue light, drawn once: every glow on the plan is this sprite, scaled.
  const sprite = document.createElement('canvas');
  sprite.width = sprite.height = 128;
  const sg = sprite.getContext('2d');
  if (sg) {
    const g = sg.createRadialGradient(64, 64, 0, 64, 64, 64);
    g.addColorStop(0, `rgba(${BLUE},1)`);
    g.addColorStop(0.4, `rgba(${BLUE},.41)`);
    g.addColorStop(1, `rgba(${BLUE},0)`);
    sg.fillStyle = g;
    sg.fillRect(0, 0, 128, 128);
  }

  let W = 0,
    H = 0,
    DPR = 1,
    narrow = false;
  let camX = 800,
    camY = 450,
    camZ = 1,
    camYc = 0;
  /** The art sits between the bar (ART_TOP) and the tallest caption (artBottom). */
  const ART_TOP = 64;
  let artBottom = 600;
  /** Where the hand taps the card: from the card's center to a point on its Approve button, in card pixels. */
  let tap = { x: 0, y: 0 };
  let lastStatus = '';
  let lastStamp = '';
  let lastPress = '';
  opts.onTheme('light');

  function measure() {
    let top = H;
    for (const c of captions) top = Math.min(top, c.offsetTop);
    artBottom = top > H * 0.4 ? top - 16 : H * 0.75;
    const fx = narrow ? 0.84 : 0.13;
    tap = {
      x:
        approval.clientLeft +
        approveBtn.offsetLeft +
        approveBtn.offsetWidth * fx -
        approval.offsetWidth / 2,
      y:
        approval.clientTop +
        approveBtn.offsetTop +
        approveBtn.offsetHeight * 0.8 -
        approval.offsetHeight / 2,
    };
  }

  function resize(w: number, h: number, dpr: number) {
    W = w;
    H = h;
    DPR = dpr;
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    narrow = W < H * 0.85;
    measure();
  }
  // The captions' height depends on the web font; measure again once it is in.
  void document.fonts?.ready.then(measure);

  /** The zoom that fits a `long` × `cross` rectangle between the bar and the captions. */
  function fit(long: number, cross: number) {
    const avail = artBottom - ART_TOP;
    return narrow ? Math.min(avail / long, W / cross) : Math.min(W / long, avail / cross);
  }

  function camera(t: number) {
    let i = 1;
    while (i < KEYS.length - 1 && t > KEYS[i]![0]) i++;
    const A = KEYS[i - 1]!;
    const K = KEYS[i]!;
    const k = ease(clamp((t - A[0]) / (K[0] - A[0])));
    const zoom = (q: Key) => (narrow ? fit(q[6] ?? q[3], q[7] ?? q[4]) : fit(q[3], q[4]));
    const cx = (q: Key) => (narrow ? (q[8] ?? q[1]) : q[1]);
    const oy = (q: Key) => (narrow ? (q[9] ?? q[5]) : q[5]);
    camZ = Math.exp(lerp(Math.log(zoom(A)), Math.log(zoom(K)), k));
    camX = lerp(cx(A), cx(K), k);
    camY = lerp(A[2], K[2], k);
    camYc = (ART_TOP + artBottom) / 2 + lerp(oy(A), oy(K), k) * H;
  }

  const sx = (x: number, y: number) =>
    narrow ? W / 2 - (y - camY) * camZ : W / 2 + (x - camX) * camZ;
  const sy = (x: number, y: number) =>
    narrow ? camYc + (x - camX) * camZ : camYc + (y - camY) * camZ;

  function worldTransform() {
    const z = camZ * DPR;
    if (narrow)
      c2.setTransform(0, z, -z, 0, DPR * (W / 2 + camY * camZ), DPR * (camYc - camX * camZ));
    else c2.setTransform(z, 0, 0, z, DPR * (W / 2 - camX * camZ), DPR * (camYc - camY * camZ));
  }

  /** Place a DOM prop at a screen point: centered, upright, at `scale` (CSS pixels per card pixel). */
  function placeAt(el: HTMLElement, X: number, Y: number, scale: number, alpha: number) {
    if (alpha < 0.01) {
      el.style.visibility = 'hidden';
      return;
    }
    el.style.visibility = 'visible';
    el.style.opacity = alpha.toFixed(3);
    el.style.transform = `translate(${X.toFixed(1)}px,${Y.toFixed(1)}px) translate(-50%,-50%) scale(${scale.toFixed(4)})`;
  }
  /** A prop's scale on screen: one card pixel is one plan unit, a little larger on a phone. */
  const propScale = (k: number) => camZ * k * (narrow ? 1.2 : 1);

  /* ---------- shapes ---------- */

  /** A box's shadow: its footprint swept along the light by its height (exact for an upright box). */
  function shadowBox(b: Box, h: number) {
    if (h <= 0.2) return;
    const vx = SHX * h,
      vy = SHY * h;
    c2.moveTo(b.x0, b.y0);
    c2.lineTo(b.x1, b.y0);
    c2.lineTo(b.x1 + vx, b.y0 + vy);
    c2.lineTo(b.x1 + vx, b.y1 + vy);
    c2.lineTo(b.x0 + vx, b.y1 + vy);
    c2.lineTo(b.x0, b.y1);
    c2.closePath();
  }

  const fold = (t: number, w: Wall) => ease(ramp(t, w.s, w.s + 0.26));
  /** Flat, the walls glide in together, the ones nearest the knock a little first. */
  const glide = (t: number, w: Wall) => {
    const a = 5.0 + (w.s - 4.5) * 0.35;
    return ease(ramp(t, a, a + 0.32));
  };

  /**
   * A partition this frame. Falling, it turns about its base: from above you
   * see its back face tilting up toward the sky (shaded by how far it still
   * leans away from the light) and its top edge at the tip. Flat, it glides
   * into its strip of the table and takes the table's oak.
   */
  function wallNow(w: Wall, t: number) {
    const th = (fold(t, w) * Math.PI) / 2;
    const c = Math.cos(th),
      s = Math.sin(th);
    const b: Box = { x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1 };
    const face: Box = { ...b };
    if (w.fx > 0) {
      [b.x0, b.x1] = [w.x1 - T * c, w.x1 + WH * s];
      [face.x0, face.x1] = [b.x0, b.x0 + WH * s];
    } else if (w.fx < 0) {
      [b.x0, b.x1] = [w.x0 - WH * s, w.x0 + T * c];
      [face.x0, face.x1] = [b.x1 - WH * s, b.x1];
    } else if (w.fy > 0) {
      [b.y0, b.y1] = [w.y1 - T * c, w.y1 + WH * s];
      [face.y0, face.y1] = [b.y0, b.y0 + WH * s];
    } else {
      [b.y0, b.y1] = [w.y0 - WH * s, w.y0 + T * c];
      [face.y0, face.y1] = [b.y1 - WH * s, b.y1];
    }
    const g = glide(t, w);
    return {
      b: g > 0 ? lerpBox(b, w.to, g) : b,
      face,
      shade: g > 0 ? 0 : 0.34 * s * (1 - s),
      h: (WH * c + T * s) * (1 - g),
      g,
    };
  }

  function rect(b: Box) {
    c2.rect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
  }

  function chair(x: number, y: number, a: number, alpha: number) {
    if (alpha < 0.01) return;
    c2.save();
    c2.globalAlpha = alpha;
    c2.translate(x, y);
    c2.rotate(a);
    c2.fillStyle = CHAIR;
    c2.beginPath();
    c2.roundRect(-13, -17, 28, 34, 7);
    c2.fill();
    c2.fillStyle = CHAIR_BACK;
    c2.beginPath();
    c2.roundRect(-16, -17, 7, 34, 3.5);
    c2.fill();
    c2.restore();
  }

  /** A person from above: arms (when seated), shoulders and a head, facing `a`. Their own screen lights the front of the head. */
  function person(p: Pose) {
    if (p.on < 0.01) return;
    const ca = Math.cos(p.a),
      sa = Math.sin(p.a);
    c2.globalAlpha = p.on;
    if (p.arms > 0.01) {
      c2.strokeStyle = BODY;
      c2.lineWidth = 7.5;
      c2.lineCap = 'round';
      c2.beginPath();
      for (const side of [-1, 1]) {
        const fx = (fwd: number, lat: number) => p.x + ca * fwd - sa * side * lat;
        const fy = (fwd: number, lat: number) => p.y + sa * fwd + ca * side * lat;
        c2.moveTo(fx(2, 17), fy(2, 17));
        c2.lineTo(fx(2 + 22 * p.arms, 11), fy(2 + 22 * p.arms, 11));
      }
      c2.stroke();
    }
    c2.fillStyle = BODY;
    c2.beginPath();
    c2.ellipse(p.x, p.y, 23, 12.5, p.a + Math.PI / 2 + p.sway, 0, 7);
    c2.fill();
    c2.fillStyle = HEAD;
    c2.beginPath();
    c2.arc(p.x + ca * 3, p.y + sa * 3, 10.2, 0, 7);
    c2.fill();
    if (p.rim && p.rim > 0.01) {
      c2.strokeStyle = `rgba(${BLUE},${(0.55 * p.rim).toFixed(3)})`;
      c2.lineWidth = 1.8;
      c2.beginPath();
      c2.arc(p.x + ca * 3, p.y + sa * 3, 9.4, p.a - 0.95, p.a + 0.95);
      c2.stroke();
    }
    c2.globalAlpha = 1;
  }

  /**
   * A sheet of paper. The report: a title, two lines, a small chart and two
   * more lines, the same in every copy; `fill` writes it row by row. A note:
   * a smaller card of three lines, Member 1's own context.
   */
  function page(x: number, y: number, r: number, kind: PageKind, fill: number, alpha: number) {
    if (alpha < 0.01) return;
    const report = kind === 'report';
    const w = report ? 36 : 28,
      h = report ? 46 : 22;
    c2.save();
    c2.globalAlpha = alpha;
    c2.translate(x, y);
    c2.rotate(r);
    if (narrow) c2.scale(1.25, 1.25);
    c2.fillStyle = `rgba(${SHADE},.13)`;
    c2.fillRect(-w / 2 + 1.4, -h / 2 + 2.4, w, h);
    c2.fillStyle = PAGE;
    c2.fillRect(-w / 2, -h / 2, w, h);
    const lx = -w / 2 + 5;
    const inner = w - 10;
    if (report) {
      const n = fill * 6;
      const row = (i: number) => clamp(n - i);
      c2.fillStyle = INK_DARK;
      c2.fillRect(lx, -h / 2 + 5.5, 0.56 * inner * row(0), 3.2);
      for (let b = 0; b < BARS.length; b++) {
        const bh = 10 * BARS[b]! * row(3);
        if (bh > 0.1) c2.fillRect(lx + 1 + b * 6, -h / 2 + 30 - bh, 4, bh);
      }
      c2.fillStyle = INK;
      c2.fillRect(lx, -h / 2 + 12.5, 0.94 * inner * row(1), 1.8);
      c2.fillRect(lx, -h / 2 + 16.3, 0.8 * inner * row(2), 1.8);
      c2.fillRect(lx, -h / 2 + 30, inner * row(3), 0.9);
      c2.fillRect(lx, -h / 2 + 34.6, 0.9 * inner * row(4), 1.8);
      c2.fillRect(lx, -h / 2 + 38.4, 0.6 * inner * row(5), 1.8);
    } else {
      c2.fillStyle = INK;
      c2.fillRect(lx, -h / 2 + 5, 0.8 * inner, 1.7);
      c2.fillRect(lx, -h / 2 + 9.6, 0.92 * inner, 1.7);
      c2.fillRect(lx, -h / 2 + 14.2, 0.55 * inner, 1.7);
    }
    c2.restore();
  }

  /** Blue light: the one sprite, at (x, y), radius r, strength a. `screen` brightens what it falls on instead of tinting it gray. */
  function glow(x: number, y: number, r: number, a: number, screen = false) {
    if (a < 0.004 || r < 1) return;
    if (screen) c2.globalCompositeOperation = 'screen';
    c2.globalAlpha = Math.min(1, a);
    c2.drawImage(sprite, x - r, y - r, r * 2, r * 2);
    c2.globalAlpha = 1;
    if (screen) c2.globalCompositeOperation = 'source-over';
  }

  /* ---------- poses ---------- */

  const lean = (t: number) => ease(ramp(t, 5.75, 6.2));
  const seat = (i: number, t: number) => {
    const s = SEATS[i]!;
    return {
      x: s.x,
      y: s.y + s.f * 8 * lean(t),
      a: (s.f * Math.PI) / 2 + s.turn * (1 - lean(t) * 0.6),
    };
  };
  const step = (d: number, reduced: boolean) => (reduced ? 0 : Math.sin(d * 0.16) * 0.14);

  /** Member 1: stands, carries the notes the long way round, knocks, then walks back to the table. */
  function carrier(t: number, wAway: ReturnType<typeof walk>, reduced: boolean): Pose {
    const s = seat(0, t);
    if (t < 3.3 || t > 5.88) return { ...s, on: 1, sway: 0, arms: 1 };
    if (t < 3.4) {
      const k = ease(ramp(t, 3.3, 3.4));
      return { x: lerp(s.x, 580, k), y: lerp(s.y, 346, k), a: s.a, on: 1, sway: 0, arms: 1 - k };
    }
    if (t < 4.22) {
      return {
        x: wAway.x,
        y: wAway.y,
        a: lerpAngle(s.a, wAway.a, ramp(wAway.d, 0, 30)),
        on: 1,
        sway: step(wAway.d, reduced),
        arms: 0,
      };
    }
    if (t < 5.2) {
      const a = lerpAngle(-Math.PI / 2, Math.PI, ramp(t, 4.3, 4.4));
      return { x: 528, y: 592, a, on: 1, sway: 0, arms: 0 };
    }
    if (t < 5.78) {
      const w = walk(back, pace(t, 5.2, 5.78));
      return {
        x: w.x,
        y: w.y,
        a: lerpAngle(Math.PI, w.a, ramp(w.d, 0, 30)),
        on: 1,
        sway: step(w.d, reduced),
        arms: 0,
      };
    }
    const k = ease(ramp(t, 5.78, 5.88));
    return {
      x: lerp(578, s.x, k),
      y: lerp(330, s.y, k),
      a: lerpAngle(0, s.a, ramp(t, 5.76, 5.84)),
      on: 1,
      sway: 0,
      arms: k,
    };
  }

  /** Member 3: sends a message, then gets up and leaves; comes back first when the team joins. */
  function leaver(t: number, reduced: boolean): Pose {
    const s = seat(2, t);
    if (t < 6.98) return { ...s, on: 1, sway: 0, arms: 1 };
    if (t > 8.6) {
      const k = ease(ramp(t, 8.62, 8.88));
      return { ...s, y: s.y - 70 * (1 - k), on: k, sway: 0, arms: ramp(k, 0.8, 1) };
    }
    if (t < 7.04) {
      const k = ease(ramp(t, 6.98, 7.04));
      return { x: s.x, y: lerp(s.y, 342, k), a: s.a, on: 1, sway: 0, arms: 1 - k };
    }
    const w = walk(leave, pace(t, 7.04, 7.34));
    return {
      x: w.x,
      y: w.y,
      a: lerpAngle(s.a, w.a, ramp(w.d, 0, 30)),
      on: 1 - ramp(t, 7.22, 7.33),
      sway: step(w.d, reduced),
      arms: 0,
    };
  }

  /** When someone joins the table: inner seats first, outer seats last. */
  const joinAt = (x: number) => 8.66 + (Math.abs(x - 800) / 550) * 0.34;

  /* ---------- the frame ---------- */

  function draw({ t, reduced }: { t: number; reduced: boolean }) {
    camera(t);
    c2.setTransform(DPR, 0, 0, DPR, 0, 0);
    c2.fillStyle = PAPER;
    c2.fillRect(0, 0, W, H);
    worldTransform();
    const up = narrow ? -Math.PI / 2 : 0;

    // Floor and the daylight from the windows.
    c2.fillStyle = FLOOR;
    c2.fillRect(B.x0, B.y0, B.x1 - B.x0, B.y1 - B.y0);
    const sun = c2.createLinearGradient(0, B.y0, 0, B.y0 + 170);
    sun.addColorStop(0, 'rgba(255,254,250,.9)');
    sun.addColorStop(1, 'rgba(255,254,250,0)');
    c2.fillStyle = sun;
    c2.beginPath();
    for (const wx of WINDOWS) {
      c2.moveTo(wx - 60, B.y0);
      c2.lineTo(wx + 60, B.y0);
      c2.lineTo(wx + 60 + 170 * (SHX / SHY), B.y0 + 170);
      c2.lineTo(wx - 60 + 170 * (SHX / SHY), B.y0 + 170);
      c2.closePath();
    }
    c2.fill();

    // State of the walls, the desks, the light and the table.
    const mergeK = ease(ramp(t, 5.12, 5.5));
    const merged = mergeK >= 1;
    const tableK = ramp(mergeK, 0.55, 1);
    const growK = ease(ramp(t, 8.55, 8.98));
    const tx0 = lerp(TABLE.x0, TABLE_LONG.x0, growK),
      tx1 = lerp(TABLE.x1, TABLE_LONG.x1, growK);
    const table: Box = { x0: tx0, x1: tx1, y0: TABLE.y0, y1: TABLE.y1 };
    const spineF = ease(ramp(t, spineAt, spineAt + 0.24));
    const spineOak = ramp(t, 5.1, 5.4);
    const lapOn = 1 - ramp(t, 5.28, 5.5);
    const gather = ease(ramp(t, 5.3, 5.85));
    const shared = ease(ramp(t, 5.55, 5.85));
    const desks: Box[] = [];
    if (!merged) {
      for (let i = 0; i < 6; i++) {
        const c = i % 3,
          top = i < 3;
        const bx = X0 + BW * c;
        const d: Box = { x0: bx + 22, x1: bx + BW - 22, y0: top ? 398 : 454, y1: top ? 446 : 502 };
        const sl: Box = {
          x0: TABLE.x0 + 230 * c,
          x1: TABLE.x0 + 230 * (c + 1),
          y0: top ? TABLE.y0 : LIGHT.y,
          y1: top ? LIGHT.y : TABLE.y1,
        };
        desks.push(lerpBox(d, sl, mergeK));
      }
    }

    // Each booth's own light, on the floor, held in by its walls; it spreads as they fall.
    const breathe = (i: number) => (reduced ? 1 : 1 + 0.035 * Math.sin(t * 7 + i * 1.7));
    const ripple = span(t, 1.08, 2.4, 0.22);
    const poolA = 1 - ramp(gather, 0.85, 1);
    booths.forEach((bo, i) => {
      if (poolA < 0.01) return;
      const s = SEATS[i]!;
      let open = 0;
      for (const w of bo.walls) open += fold(t, w);
      open /= bo.walls.length;
      const cx = lerp(s.x, LIGHT.x, gather),
        cy = lerp(s.y + s.f * 34, LIGHT.y, gather);
      const box = bo.box;
      const x0 = lerp(box.x0, B.x0 + OT / 2, open),
        y0 = lerp(box.y0, B.y0 + OT / 2, open);
      c2.save();
      c2.beginPath();
      c2.rect(
        x0,
        y0,
        lerp(box.x1, B.x1 - OT / 2, open) - x0,
        lerp(box.y1, B.y1 - OT / 2, open) - y0,
      );
      c2.clip();
      // Out of its booth the light spreads wider and thinner: the same light, no brighter.
      glow(
        cx,
        cy,
        lerp(200 * lerp(1, 1.3, open), 90, gather) * breathe(i),
        0.34 * poolA * lerp(1, 0.5, open),
      );
      if (ripple > 0.01) {
        c2.strokeStyle = `rgb(${BLUE})`;
        c2.lineWidth = 1.6;
        for (let k = 0; k < 2; k++) {
          const ph = (((t * 1.3 + i * 0.37 + k * 0.5) % 1) + 1) % 1;
          c2.globalAlpha = ripple * (1 - ph) ** 1.5 * 0.42;
          c2.beginPath();
          c2.arc(cx, cy, 16 + ph * 240, 0, 7);
          c2.stroke();
        }
        c2.globalAlpha = 1;
      }
      c2.restore();
    });

    // The long way round: a dashed route behind Member 1, like a line on a plan.
    const wAway = walk(away, pace(t, 3.4, 4.22));
    const route = ramp(t, 3.4, 3.46) * (1 - ramp(t, 4.4, 4.62));
    if (route > 0.01) {
      c2.strokeStyle = ROUTE;
      c2.globalAlpha = route;
      c2.lineWidth = 2.4;
      c2.lineCap = 'round';
      c2.setLineDash([1, 9]);
      c2.beginPath();
      c2.moveTo(away.pts[0]!.x, away.pts[0]!.y);
      for (let i = 1; i < away.pts.length && away.cum[i - 1]! < wAway.d; i++) {
        const q = away.cum[i]! <= wAway.d ? away.pts[i]! : pointAt(away, wAway.d);
        c2.lineTo(q.x, q.y);
      }
      c2.stroke();
      c2.setLineDash([]);
      c2.globalAlpha = 1;
    }

    // Everyone's pose this frame. In a booth, each person's own screen lights them.
    const m1 = carrier(t, wAway, reduced);
    const poses: Pose[] = [m1, { ...seat(1, t), on: 1, sway: 0, arms: 1 }, leaver(t, reduced)];
    for (let i = 3; i < 6; i++) poses.push({ ...seat(i, t), on: 1, sway: 0, arms: 1 });
    for (let i = 0; i < 6; i++) {
      const p = poses[i]!;
      const sat = Math.hypot(p.x - SEATS[i]!.x, p.y - SEATS[i]!.y) < 12;
      p.rim = sat ? lapOn : 0;
    }
    // The person approving lifts their arms off the table while one reaches for the card.
    const who = narrow ? 0 : 3;
    const tuck = ease(ramp(t, 7.96, 8.02)) * (1 - ease(ramp(t, 8.36, 8.42)));
    poses[who]!.arms = 1 - tuck;
    const chairs = SEATS.map((s, i) => {
      const p = seat(i, t);
      const out =
        i === 0
          ? ramp(t, 3.3, 3.38) * (1 - ramp(t, 5.8, 5.88))
          : i === 2
            ? ramp(t, 6.98, 7.03) * (1 - ramp(t, 8.62, 8.72))
            : 0;
      return {
        x: p.x - Math.cos(p.a) * (14 + 12 * out),
        y: p.y - Math.sin(p.a) * (14 + 12 * out),
        a: p.a,
        on: 1,
      };
    });
    /** Seats with a light in front of them once the table is one: x, row, and how present the person is. */
    const lit: { x: number; f: number; on: number }[] = SEATS.map((s, i) => ({
      x: s.x,
      f: s.f,
      on: i === 0 ? ramp(t, 5.78, 5.88) : i === 2 ? poses[2]!.on : 1,
    }));
    if (t > 8.6) {
      for (const m of MORE) {
        const y = m.f > 0 ? 376 : 524;
        const a = (m.f * Math.PI) / 2 + m.turn;
        const j = joinAt(m.x);
        const on = ease(ramp(t, j, j + 0.12));
        chairs.push({ x: m.x, y: y - m.f * (14 + 10 * (1 - on)), a, on });
        const k = ease(ramp(t, j + 0.05, j + 0.3));
        poses.push({ x: m.x, y: y - m.f * 70 * (1 - k), a, on: k, sway: 0, arms: ramp(k, 0.8, 1) });
        lit.push({ x: m.x, f: m.f, on: k });
      }
    }

    // Shadows: one pass, darker near the base.
    c2.fillStyle = `rgba(${SHADE},.07)`;
    for (const pass of [1, 0.45]) {
      c2.beginPath();
      for (const w of walls) {
        if (merged) break;
        const st = wallNow(w, t);
        shadowBox(st.b, st.h * pass);
      }
      if (!merged)
        shadowBox(
          { x0: X0 - T / 2, x1: X0 + BW * 3 + T / 2, y0: SPINE - T / 2, y1: SPINE + T / 2 },
          WH * (1 - spineF) * pass,
        );
      for (const d of desks) shadowBox(d, 22 * pass);
      if (tableK > 0) shadowBox(table, 22 * pass * tableK);
      shadowBox(
        { x0: B.x0 - OT / 2, x1: B.x1 + OT / 2, y0: B.y0 - OT / 2, y1: B.y0 + OT / 2 },
        90 * pass,
      );
      shadowBox(
        { x0: B.x0 - OT / 2, x1: B.x1 + OT / 2, y0: B.y1 - OT / 2, y1: B.y1 + OT / 2 },
        90 * pass,
      );
      for (const p of poses) {
        if (p.on < 0.3) continue;
        const h = 32 * pass;
        c2.moveTo(p.x + SHX * h + 23, p.y + SHY * h);
        c2.ellipse(p.x + SHX * h, p.y + SHY * h, 23, 13, p.a + Math.PI / 2, 0, 7);
      }
      c2.fill();
    }

    // The table forms under the desks as they meet, so no seam drops in one frame; then the desks.
    c2.fillStyle = OAK;
    if (tableK > 0) {
      c2.globalAlpha = tableK;
      c2.beginPath();
      c2.roundRect(table.x0, table.y0, table.x1 - table.x0, table.y1 - table.y0, 4);
      c2.fill();
      c2.globalAlpha = 1;
    }
    if (desks.length) {
      c2.beginPath();
      for (const d of desks) c2.roundRect(d.x0, d.y0, d.x1 - d.x0, d.y1 - d.y0, 4);
      c2.fill();
    }

    // Partitions: standing, falling, flat, then gliding into the table as oak.
    if (!merged) {
      c2.lineWidth = 1;
      for (const w of walls) {
        const st = wallNow(w, t);
        const oak = ramp(st.g, 0.2, 0.9);
        c2.fillStyle = oak > 0 ? mix(WALL, [[OAK, oak]]) : WALL;
        c2.beginPath();
        rect(st.b);
        c2.fill();
        if (oak < 1) {
          c2.strokeStyle = WALL_EDGE;
          c2.globalAlpha = 1 - oak;
          c2.stroke();
          c2.globalAlpha = 1;
        }
        if (st.shade > 0.004) {
          c2.fillStyle = `rgba(${SHADE},${st.shade.toFixed(3)})`;
          c2.fillRect(st.face.x0, st.face.y0, st.face.x1 - st.face.x0, st.face.y1 - st.face.y0);
        }
      }
      // The spine sinks, then takes the oak as the desks close over it.
      const spine: Box = {
        x0: X0 - T / 2,
        x1: X0 + BW * 3 + T / 2,
        y0: SPINE - T / 2,
        y1: SPINE + T / 2,
      };
      c2.fillStyle = spineOak > 0 ? mix(WALL, [[OAK, spineOak]]) : WALL;
      c2.beginPath();
      rect(spine);
      c2.fill();
      if (spineOak < 1) {
        c2.strokeStyle = WALL_EDGE;
        c2.globalAlpha = 1 - spineOak;
        c2.stroke();
        c2.globalAlpha = 1;
      }
    }

    // The top edge's light: per desk, then along the one table.
    c2.fillStyle = OAK_LIGHT;
    c2.beginPath();
    if (desks.length && tableK < 1) {
      c2.globalAlpha = 1 - tableK;
      for (const d of desks) c2.rect(d.x0 + 4, d.y0 + 2.5, d.x1 - d.x0 - 8, 2);
      c2.fill();
      c2.beginPath();
    }
    if (tableK > 0) {
      c2.globalAlpha = tableK;
      c2.rect(table.x0 + 4, table.y0 + 2.5, table.x1 - table.x0 - 8, 2);
      c2.fill();
    }
    c2.globalAlpha = 1;

    // The one shared light: a soft pool on the oak, a light inlaid along the table, and a
    // light at every seat. It brightens the oak (screen) instead of graying it.
    if (shared > 0.01) {
      // As the six lights arrive, the one light blooms with all of them, then settles.
      const bloom = Math.sin(Math.PI * ramp(t, 5.62, 6.2)) ** 2;
      const pulse = reduced ? 0 : 0.3 * Math.sin(Math.PI * ramp(t, 8.42, 8.62));
      const lift = 1 + pulse + 0.9 * bloom;
      c2.save();
      c2.translate(LIGHT.x, LIGHT.y);
      c2.scale(1.7, 1);
      glow(0, 0, 70 * lerp(0.7, 1, shared) * (1 + 0.35 * bloom), 0.62 * shared * lift, true);
      c2.restore();
      glow(LIGHT.x, LIGHT.y, 30 + 30 * bloom, 0.42 * shared * lift);
      const seamK = ease(ramp(t, 5.92, 6.32));
      const half = (tx1 - tx0) / 2 - 14;
      const reach = seamK * half;
      if (reach > 1) {
        // The inlay fades toward the ends, like light running along a groove.
        const seam = c2.createLinearGradient(LIGHT.x - reach, 0, LIGHT.x + reach, 0);
        seam.addColorStop(0, `rgba(${BLUE},0)`);
        seam.addColorStop(0.5, `rgba(${BLUE},${(0.5 * shared).toFixed(3)})`);
        seam.addColorStop(1, `rgba(${BLUE},0)`);
        c2.fillStyle = seam;
        c2.fillRect(LIGHT.x - reach, LIGHT.y - 0.8, reach * 2, 1.6);
        c2.beginPath();
        for (const l of lit) {
          const a = clamp((reach - Math.abs(l.x - LIGHT.x) + 8) / 28) * l.on;
          if (a < 0.01) continue;
          const gy = LIGHT.y - l.f * 27;
          glow(l.x, gy, 13, 0.9 * a, true);
          glow(l.x, gy, 9, 0.22 * a);
          c2.moveTo(l.x + 1.7, gy);
          c2.arc(l.x, gy, 1.7 * a, 0, 7);
        }
        c2.fillStyle = `rgba(${BLUE},.85)`;
        c2.fill();
      }
      c2.fillStyle = `rgba(${BLUE},${shared.toFixed(3)})`;
      c2.beginPath();
      c2.arc(LIGHT.x, LIGHT.y, 5.5, 0, 7);
      c2.fill();
    }

    // The pages: three copies of one report, Member 1's notes, and the one report they become.
    const fillK = ramp(t, 2.62, 3.15);
    /** Every page on its way into the one report: the first stays, the rest fold into it. */
    const onTable = (from: { x: number; y: number; r: number }, i: number) => {
      const k = ease(ramp(t, 5.46 + i * 0.03, 5.82 + i * 0.03));
      return {
        x: lerp(from.x, REPORT.x, k),
        y: lerp(from.y, REPORT.y, k),
        r: lerp(from.r, up, k),
        a: i === 0 ? 1 : 1 - ramp(k, 0.8, 1),
      };
    };
    WRITERS.forEach((wi, i) => {
      const s = SEATS[wi]!;
      const top = s.f > 0;
      // The page slides out of the laptop onto the desk, upright on screen in every copy.
      const out = ease(ramp(t, PAGE_AT[i]!, PAGE_AT[i]! + 0.12));
      const ly = top ? 412 : 488;
      const p = onTable(
        {
          x: lerp(s.x, s.x + 58, out),
          y: lerp(ly, top ? 422 : 478, out),
          r: lerp(0.3, top ? -0.05 : 0.07, out) + up,
        },
        i,
      );
      page(
        p.x,
        p.y,
        p.r,
        'report',
        t > 5.4 ? 1 : fillK,
        ramp(t, PAGE_AT[i]!, PAGE_AT[i]! + 0.05) * p.a,
      );
    });
    // Member 1's notes: written out of the laptop, carried, one dropped in the corridor, one given to Member 4.
    const ca = Math.cos(m1.a),
      sa = Math.sin(m1.a);
    const inHand = (side: number) => ({
      x: m1.x + ca * 18 - sa * side * 5,
      y: m1.y + sa * 18 + ca * side * 5,
      r: m1.a - Math.PI / 2 + side * 0.1,
    });
    const lift = ease(ramp(t, 3.3, 3.4));
    const onDesk = [
      { x: 632, y: 424, r: 0.16 + up },
      { x: 628, y: 418, r: -0.08 + up },
    ];
    const dropK = ease(ramp(wAway.d, DROP_U * away.len, DROP_U * away.len + 60));
    const giveK = ease(ramp(t, 4.22, 4.32));
    [1, -1].forEach((side, i) => {
      const desk = onDesk[i]!;
      const written = ease(ramp(t, 3.16 + i * 0.04, 3.28 + i * 0.04));
      if (written < 0.01) return;
      let n = inHand(side);
      if (lift < 1) {
        const d = {
          x: lerp(580, desk.x, written),
          y: lerp(412, desk.y, written),
          r: lerp(0.4 + up, desk.r, written),
        };
        n = { x: lerp(d.x, n.x, lift), y: lerp(d.y, n.y, lift), r: lerp(d.r, n.r, lift) };
      } else if (i === 0 && dropK > 0) {
        const h = {
          x: dropFrom.x + Math.cos(dropFrom.a) * 18,
          y: dropFrom.y + Math.sin(dropFrom.a) * 18,
        };
        n = {
          x: lerp(h.x, DROP_TO.x, dropK),
          y: lerp(h.y, DROP_TO.y, dropK),
          r: lerp(dropFrom.a - Math.PI / 2, DROP_TO.r + up, dropK),
        };
      } else if (i === 1 && giveK > 0)
        n = {
          x: lerp(n.x, GIVE_TO.x, giveK),
          y: lerp(n.y, GIVE_TO.y, giveK),
          r: lerp(n.r, GIVE_TO.r + up, giveK),
        };
      const p = onTable(n, 3 + i);
      page(p.x, p.y, p.r, 'note', 1, ramp(written, 0, 0.4) * p.a);
    });

    // Laptops: each one's own chat. They go when the walls do; their light leaves them for the table.
    if (lapOn > 0.01) {
      c2.globalAlpha = lapOn;
      for (const s of SEATS) {
        const y = s.f > 0 ? 412 : 488;
        c2.fillStyle = LAPTOP;
        c2.beginPath();
        c2.roundRect(s.x - 18, y - 10, 36, 20, 2.5);
        c2.fill();
        c2.fillStyle = LID;
        c2.fillRect(s.x - 18, y + s.f * 10, 36, s.f * 5);
        c2.fillStyle = `rgb(${BLUE})`;
        c2.fillRect(s.x - 15, y + s.f * 10, 30, -s.f * 2.6);
      }
      c2.globalAlpha = 1;
      // Each screen's glow on its own desk (under the person, so people stay warm).
      for (const s of SEATS) glow(s.x, s.f > 0 ? 418 : 482, 54, 0.4 * lapOn, true);
    }
    // Each screen's light, on its way to the middle of the table: six points become one.
    const travel = ramp(t, 5.24, 5.34) * (1 - ramp(gather, 0.9, 1));
    if (travel > 0.01) {
      c2.beginPath();
      for (const s of SEATS) {
        const x = lerp(s.x, LIGHT.x, gather),
          y = lerp(s.f > 0 ? 421 : 479, LIGHT.y, gather);
        glow(x, y, 26, 0.75 * travel);
        c2.moveTo(x + 3.2, y);
        c2.arc(x, y, 3.2, 0, 7);
      }
      c2.fillStyle = `rgba(${BLUE},${travel.toFixed(3)})`;
      c2.fill();
    }

    // Chairs and people.
    for (const ch of chairs) chair(ch.x, ch.y, ch.a, ch.on);
    for (const p of poses) person(p);

    // Spotlight on the three booths writing the same report.
    const spot = span(t, 2.36, 3.3, 0.14);
    if (spot > 0.01) {
      c2.fillStyle = VEIL;
      c2.globalAlpha = spot;
      c2.beginPath();
      for (const i of [0, 2, 4]) rect(boothBox(i < 3 ? 0 : 1, i % 3));
      c2.fill();
      c2.globalAlpha = 1;
    }

    // Outer walls and windows, on top of everything at the edge of the plan.
    c2.fillStyle = WALL;
    c2.strokeStyle = WALL_EDGE;
    c2.lineWidth = 1;
    c2.beginPath();
    let wallX = B.x0 - OT / 2;
    for (const wx of WALL_BREAKS) {
      rect({ x0: wallX, x1: wx - 60, y0: B.y0 - OT / 2, y1: B.y0 + OT / 2 });
      wallX = wx + 60;
    }
    rect({ x0: B.x0 - OT / 2, x1: B.x1 + OT / 2, y0: B.y1 - OT / 2, y1: B.y1 + OT / 2 });
    c2.fill();
    c2.stroke();
    c2.fillStyle = GLASS;
    c2.beginPath();
    for (const wx of WINDOWS) c2.rect(wx - 60, B.y0 - 2, 120, 4);
    c2.fill();

    // The knock: two quiet rings on the wall, then the walls fall away from it.
    c2.strokeStyle = KNOCK;
    c2.lineWidth = 2;
    for (const k0 of [4.42, 4.5]) {
      const k = ramp(t, k0, k0 + 0.24);
      if (k <= 0 || k >= 1) continue;
      c2.globalAlpha = (1 - k) * 0.7;
      c2.beginPath();
      c2.arc(KNOCK_AT.x, KNOCK_AT.y, 8 + 54 * ease(k), 0, 7);
      c2.stroke();
    }
    c2.globalAlpha = 1;

    // The thread on the table: one card per message, each from its sender's seat. The light
    // reads them one at a time, nearest first, each gone before the next arrives.
    messages.forEach((el, i) => {
      const who = SENDERS[i]!;
      const s = seat(who, t);
      const k = ease(ramp(t, SENT_AT[i]!, SENT_AT[i]! + 0.18));
      const read = ease(ramp(t, 7.4 + i * 0.06, 7.58 + i * 0.06));
      const from = { x: s.x, y: s.y + SEATS[who]!.f * 46 };
      const slot = (narrow ? SLOTS_NARROW : SLOTS)[i]!;
      const x = lerp(lerp(from.x, slot.x, k), LIGHT.x, read);
      const y = lerp(lerp(from.y, slot.y, k), LIGHT.y, read);
      placeAt(
        el,
        sx(x, y),
        sy(x, y),
        propScale(lerp(0.7, 1, k) * lerp(1, 0.6, read)),
        ramp(k, 0, 0.3) * (1 - ramp(read, 0, 0.45)),
      );
    });

    // The approval: the light slides one card to one person. They tap Approve, the card takes
    // a stamp, and they slide it back into the light. The card is upright on screen, so the
    // person sits by its Approve button: on a wide screen Member 4, below the card; on a
    // phone Member 1, at its right.
    const out = ease(ramp(t, 7.7, 7.98));
    const push = ease(ramp(t, 8.22, 8.46));
    const sAp = propScale(1);
    const me = seat(who, t);
    const cf = Math.cos(me.a),
      sf = Math.sin(me.a);
    // The right shoulder, and the point in front of it where the hand presses: under one body length.
    const shoulder = { x: me.x + cf * 2 - sf * 14, y: me.y + sf * 2 + cf * 14 };
    const press = { x: me.x + cf * 40 - sf * 19, y: me.y + sf * 40 + cf * 19 };
    const tipX = sx(press.x, press.y),
      tipY = sy(press.x, press.y);
    const cardX = tipX - tap.x * sAp,
      cardY = tipY - tap.y * sAp;
    const lx = sx(LIGHT.x, LIGHT.y),
      ly = sy(LIGHT.x, LIGHT.y);
    const ck = out * (1 - push);
    placeAt(
      approval,
      lerp(lx, cardX, ck),
      lerp(ly, cardY, ck),
      sAp * lerp(0.6, 1, ck),
      ramp(out, 0, 0.25) * (1 - ramp(push, 0.65, 1)),
    );
    // The stamp lands as the button is pressed.
    const stampK = ramp(t, 8.09, 8.15);
    const stampCss =
      stampK > 0
        ? `${stampK.toFixed(2)}|rotate(-7deg) scale(${lerp(1.5, 1, ease(stampK)).toFixed(3)})`
        : '0|rotate(-7deg) scale(1.5)';
    if (stampCss !== lastStamp) {
      lastStamp = stampCss;
      const [o, tf] = stampCss.split('|');
      stamp.style.opacity = o!;
      stamp.style.transform = tf!;
    }
    const pressed = !reduced && t > 8.07 && t < 8.12 ? 'scale(.94)' : '';
    if (pressed !== lastPress) {
      lastPress = pressed;
      approveBtn.style.transform = pressed;
    }
    // The arm: out to the button, holds while the card is stamped, then pushes the card a
    // little way toward the light and lets go.
    const reach = ease(ramp(t, 8.0, 8.08)) * (1 - ease(ramp(t, 8.3, 8.4)));
    if (reach > 0.02) {
      // The hand rides the card for the first part of the push.
      const hk = 1 - Math.min(push, 0.22);
      const hs = sAp * lerp(0.6, 1, hk);
      const hx = lerp(lx, cardX, hk) + tap.x * hs,
        hy = lerp(ly, cardY, hk) + tap.y * hs;
      const rx = sx(shoulder.x, shoulder.y),
        ry = sy(shoulder.x, shoulder.y);
      const px = lerp(rx, hx, reach),
        py = lerp(ry, hy, reach);
      const ang = Math.atan2(py - ry, px - rx);
      arm.style.visibility = hand.style.visibility = 'visible';
      arm.style.opacity = hand.style.opacity = ramp(reach, 0, 0.2).toFixed(3);
      arm.style.width = `${Math.max(1, Math.hypot(px - rx, py - ry) / camZ).toFixed(1)}px`;
      arm.style.transform = `translate(${rx.toFixed(1)}px,${ry.toFixed(1)}px) translateY(-50%) rotate(${ang.toFixed(4)}rad) scale(${camZ.toFixed(3)})`;
      const k = !reduced && t > 8.07 && t < 8.12 ? 0.88 : 1;
      hand.style.transform = `translate(${px.toFixed(1)}px,${py.toFixed(1)}px) translate(-50%,-50%) rotate(${ang.toFixed(4)}rad) scale(${(camZ * k).toFixed(3)})`;
    } else if (arm.style.visibility !== 'hidden') {
      arm.style.visibility = hand.style.visibility = 'hidden';
    }

    // The status line: how many copies of the same report exist.
    const copies = t >= 5.85 ? 1 : PAGE_AT.filter((a) => t >= a).length;
    const line = `${opts.copies}: ${copies}`;
    if (line !== lastStatus) {
      lastStatus = line;
      status.textContent = line;
    }
    status.style.opacity = (
      ramp(t, PAGE_AT[0], PAGE_AT[0] + 0.08) *
      (1 - ramp(t, 9.3, 9.42))
    ).toFixed(3);
  }

  return { resize, draw };
}
