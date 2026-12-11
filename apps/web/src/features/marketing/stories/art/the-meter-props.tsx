/**
 * Art module for "The meter" (/stories/the-meter): the stage's markup. One
 * SVG holds the cab, the road, the meter, the receipt and the plan cards;
 * `the-meter-scene.ts` fills its empty groups (skyline, road, rain, cars,
 * receipt lines, plans) once and moves every part from story time. The chat
 * phone is a DOM prop over the SVG. They are illustrations, not Kortix
 * screens. Raw colors live here by design (graphic-elements.md).
 *
 * The SVG's units: x 0–1600 is the windshield, y 0–1000 the whole height.
 * The scene widens the view box to the stage's shape, so a wide screen sees
 * more of the cab's sides and a phone sees its middle. The dashboard (y 690
 * and down) is the band the captions sit on.
 */
import type { TheMeterCopy } from './the-meter-scene';

/** The cab, the road ahead and the meter. Every `data-part` group the scene fills or moves. */
export function MeterCab({ copy }: { copy: TheMeterCopy }) {
  return (
    <svg
      data-part="cab-art"
      aria-hidden
      viewBox="0 0 1600 1000"
      preserveAspectRatio="xMidYMid slice"
      className="absolute inset-0 block size-full"
    >
      <defs>
        <linearGradient id="meter-sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#06070a" />
          <stop offset=".3" stopColor="#0f1016" />
          <stop offset=".4" stopColor="#2a2120" />
          <stop offset=".44" stopColor="#14141a" />
        </linearGradient>
        <radialGradient id="meter-haze" cx=".5" cy=".4" r=".6">
          <stop offset="0" stopColor="#3a2a24" stopOpacity=".55" />
          <stop offset="1" stopColor="#000" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="meter-road" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#1c1b1f" />
          <stop offset="1" stopColor="#09090b" />
        </linearGradient>
        <radialGradient id="meter-lamp">
          <stop offset="0" stopColor="#fff1d6" stopOpacity=".95" />
          <stop offset=".18" stopColor="#ffe2b0" stopOpacity=".45" />
          <stop offset="1" stopColor="#ffe2b0" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="meter-tail">
          <stop offset="0" stopColor="#ff4033" stopOpacity=".9" />
          <stop offset="1" stopColor="#ff4033" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="meter-cab-glow">
          <stop offset="0" stopColor="#ffffff" stopOpacity=".9" />
          <stop offset="1" stopColor="#ffffff" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="meter-drop" cx=".35" cy=".3" r=".75">
          <stop offset="0" stopColor="#ffffff" stopOpacity=".55" />
          <stop offset=".5" stopColor="#9aa0ad" stopOpacity=".18" />
          <stop offset="1" stopColor="#ffffff" stopOpacity=".35" />
        </radialGradient>
        <radialGradient id="meter-led">
          <stop offset="0" stopColor="#ff4033" stopOpacity=".5" />
          <stop offset="1" stopColor="#ff4033" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="meter-housing" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#232327" />
          <stop offset="1" stopColor="#0e0e11" />
        </linearGradient>
        <linearGradient id="meter-dash" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#17171b" />
          <stop offset=".08" stopColor="#0d0d10" />
          <stop offset="1" stopColor="#050506" />
        </linearGradient>
        <linearGradient id="meter-seat" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#0b0b0d" />
          <stop offset=".85" stopColor="#121215" />
          <stop offset="1" stopColor="#1d1d22" />
        </linearGradient>
        <linearGradient id="meter-paper" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#d9d5cb" />
          <stop offset=".12" stopColor="#f4f1e8" />
          <stop offset=".88" stopColor="#f4f1e8" />
          <stop offset="1" stopColor="#cfcbc0" />
        </linearGradient>
        <linearGradient id="meter-curl" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#000" stopOpacity=".35" />
          <stop offset="1" stopColor="#000" stopOpacity="0" />
        </linearGradient>
        <clipPath id="meter-receipt-clip">
          <rect data-part="receipt-clip" x="600" y="470" width="400" height="0" />
        </clipPath>
        <clipPath id="meter-glass">
          <path d="M-1200 0H2800V700H-1200Z" />
        </clipPath>
      </defs>

      {/* Outside: the night, the skyline, the road. The scene zooms it at the end. */}
      <g data-part="world">
        <rect x="-1200" width="4000" height="1000" fill="url(#meter-sky)" />
        <rect x="-1200" width="4000" height="1000" fill="url(#meter-haze)" />
        <g data-part="far" />
        <g data-part="mid" />
        <path d="M-2400 1000L780 400H820L4000 1000Z" fill="url(#meter-road)" />
        <g data-part="lanes" />
        <g data-part="cars" />
        <g data-part="lamps" />
        <rect data-part="dim" x="-1200" width="4000" height="1000" fill="#060608" opacity="0" />
      </g>

      {/* The glass: rain, and the one wiper that clears it. */}
      <g data-part="rain" clipPath="url(#meter-glass)" />
      <g data-part="wiper" opacity="0">
        <path d="M0 -12L860 -4V4L0 12Z" fill="#050506" />
        <rect x="60" y="-5" width="800" height="10" rx="5" fill="#111114" />
      </g>

      {/* The cab: each part leaves its own way when the story pulls out of it. */}
      <g data-move="up">
        <path d="M-1200 0H2800V140C1300 70 300 70 -1200 140Z" fill="#040405" />
        <path d="M0 120C300 86 1300 86 1600 120" fill="none" stroke="#1e1e23" strokeWidth="3" />
        <rect x="788" y="92" width="24" height="34" fill="#060607" />
        <rect x="700" y="118" width="200" height="54" rx="18" fill="#0b0b0d" stroke="#25252b" strokeWidth="2" />
        <path d="M716 136C760 127 840 127 884 136" stroke="#ffffff14" strokeWidth="3" fill="none" />
      </g>
      <g data-move="left">
        <path d="M-1200 0H120L230 100L120 720H-1200Z" fill="#070708" />
        <path d="M230 100L120 720" stroke="#2a2a31" strokeWidth="3" />
      </g>
      <g data-move="right">
        <path d="M2800 0H1480L1370 100L1480 720H2800Z" fill="#070708" />
        <path d="M1370 100L1480 720" stroke="#2a2a31" strokeWidth="3" />
      </g>
      <g data-move="down">
        <path d="M-1200 730C0 700 400 690 800 690S1600 700 2800 730V1000H-1200Z" fill="url(#meter-dash)" />
        <path d="M-1200 730C0 700 400 690 800 690S1600 700 2800 730" fill="none" stroke="#2b2b31" strokeWidth="3" />
        <path d="M60 1000V620C60 570 92 540 150 536H330C388 540 420 570 420 620V1000Z" fill="url(#meter-seat)" />
        <path d="M60 620C60 570 92 540 150 536H330C388 540 420 570 420 620" fill="none" stroke="#24242a" strokeWidth="3" />
        <ellipse cx="240" cy="486" rx="70" ry="84" fill="#0a0a0c" />
        <path d="M171 470C175 422 209 402 240 402C283 402 309 431 311 470" fill="none" stroke="#2a2a31" strokeWidth="3" />
        <path d="M1540 1000V620C1540 570 1508 540 1450 536H1270C1212 540 1180 570 1180 620V1000Z" fill="url(#meter-seat)" />
        <path d="M1180 620C1180 570 1212 540 1270 536H1450C1508 540 1540 570 1540 620" fill="none" stroke="#24242a" strokeWidth="3" />
        <rect x="1295" y="452" width="130" height="88" rx="28" fill="#0c0c0e" stroke="#24242a" strokeWidth="3" />
      </g>

      {/* The meter, on a stand on the dashboard. */}
      <g data-part="meter">
        <path d="M770 634H830L846 694H754Z" fill="#0b0b0d" stroke="#25252b" strokeWidth="2" />
        <rect x="726" y="432" width="148" height="34" rx="6" fill="#0c0c0e" stroke="#2c2c33" strokeWidth="2" />
        <text data-part="sign" x="800" y="456" textAnchor="middle" className="font-sans" fontWeight="500" fontSize="18" fill="#f3f1ec">
          {copy.meter.sign}
        </text>
        <rect x="610" y="470" width="380" height="164" rx="18" fill="url(#meter-housing)" stroke="#2f2f36" strokeWidth="2" />
        <path d="M628 476H972" stroke="#ffffff18" strokeWidth="2" />
        <rect x="636" y="466" width="328" height="8" rx="3" fill="#050506" />
        <ellipse data-part="led-glow" cx="800" cy="536" rx="260" ry="120" fill="url(#meter-led)" opacity=".3" />
        <rect x="630" y="488" width="340" height="94" rx="8" fill="#140707" stroke="#000" strokeWidth="2" />
        <text x="648" y="512" className="font-sans" fontSize="16" fill="#8a4a44">
          {copy.meter.fare}
        </text>
        <text data-part="tokens" x="952" y="512" textAnchor="end" className="font-mono" fontSize="16" fill="#8a4a44" />
        <text data-part="ghost" x="950" y="568" textAnchor="end" className="font-mono" fontWeight="500" fontSize="50" fill="#2a0e0b">
          88,888.88
        </text>
        <text data-part="fare" x="950" y="568" textAnchor="end" className="font-mono" fontWeight="500" fontSize="50" fill="#ff4033">
          0.00
        </text>
        <text data-part="currency" x="646" y="566" className="font-mono" fontSize="28" fill="#ff4033">
          $
        </text>
        <text data-part="included" x="800" y="552" textAnchor="middle" className="font-sans" fontWeight="500" fontSize="30" fill="#f3f1ec" opacity="0">
          {copy.meter.included}
        </text>
        <g fill="#1b1b20" stroke="#34343b" strokeWidth="2">
          <circle cx="690" cy="608" r="11" />
          <circle cx="730" cy="608" r="11" />
          <circle cx="770" cy="608" r="11" />
        </g>
        <rect x="840" y="600" width="118" height="16" rx="5" fill="#141418" stroke="#2f2f36" strokeWidth="2" />
      </g>

      {/* The receipt prints up out of the meter's top. */}
      <g data-part="receipt" clipPath="url(#meter-receipt-clip)">
        <g data-part="paper">
          <rect data-part="paper-sheet" x="650" y="0" width="300" height="900" fill="url(#meter-paper)" />
          <g data-part="receipt-lines" className="font-mono" fontSize="16" fill="#2a2926" />
        </g>
        <rect data-part="curl" x="650" y="0" width="300" height="40" fill="url(#meter-curl)" />
      </g>

      <g data-part="plans" />
    </svg>
  );
}

/** The phone in your hand: the first question you send, and the one you delete. */
export function ChatPhone({ copy }: { copy: TheMeterCopy['phone'] }) {
  return (
    <div
      data-part="phone"
      aria-hidden
      className="absolute top-[13%] left-5 w-[150px] opacity-0 sm:top-[18%] sm:left-[max(24px,7vw)] sm:w-[clamp(180px,15vw,220px)]"
    >
      <div className="aspect-[9/15] rounded-[28px] border border-[#34343a] bg-[#151518] p-2 shadow-[0_30px_60px_rgba(0,0,0,.6)]">
        <div className="flex h-full flex-col gap-2.5 rounded-[21px] bg-[#f4f2ee] px-3 pt-6 pb-4 text-[13px] leading-snug text-[#17171a]">
          <p className="m-0 mb-auto border-b border-[#e2ded5] pb-1.5 font-medium">{copy.title}</p>
          <p data-part="phone-sent" className="m-0 hidden self-end rounded-[14px_14px_4px_14px] bg-[#17171a] px-2.5 py-2 text-[#f4f2ee]">
            {copy.first}
          </p>
          <p className="m-0 min-h-14 rounded-2xl border border-[#d6d3cc] bg-white px-2.5 py-2">
            <span data-part="phone-typed" />
            <i className="ml-px inline-block h-[1.05em] w-[1.5px] bg-[#17171a] align-[-0.15em]" />
          </p>
          <p className="m-0 flex justify-between gap-2 font-mono text-[13px] text-[#8a877f]">
            <span>{copy.cost}</span>
            <span data-part="phone-cost" className="tabular-nums" />
          </p>
        </div>
      </div>
    </div>
  );
}

/** The scrim that keeps the captions readable over the dashboard and the road. */
export function MeterShades() {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_top,rgba(6,6,8,.82),rgba(6,6,8,.45)_22%,rgba(6,6,8,0)_42%)]"
    />
  );
}

/** The dark behind the last frame's words, so they read over the lit city. */
export function MeterNightGlow() {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute -inset-x-[16%] -inset-y-[22%] -z-10 bg-[radial-gradient(closest-side,rgba(8,9,12,.8),rgba(8,9,12,0))]"
    />
  );
}
