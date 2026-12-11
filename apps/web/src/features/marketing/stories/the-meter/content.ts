/**
 * Copy for "The meter" (/stories/the-meter): a night cab ride where the AI
 * bill is the taxi meter, until the meter stops. Plain English here, like the
 * other stories; wire i18n keys once the copy is locked.
 *
 * Voice rules: the `kortix-brand` skill. Every capability line is a claims.md
 * row ("Models and subscriptions"): a Claude Pro or Max or a ChatGPT plan
 * supplies the model requests, Kortix charges nothing for them, each plan's
 * own limits apply, and when one account reaches its limit the session moves
 * to the next one. Never "unlimited", never "free": session computers still
 * use credits, so the words say "model requests". The fares, the receipt and
 * the teams are examples.
 */
export const theMeter = {
  kicker: 'A short story about the AI bill.',
  /** One line per screen of scroll, in story order. The scene times them. */
  captions: [
    { line: 'Every question you ask an AI is a short ride.' },
    {
      line: 'The meter starts the moment you get in.',
      sub: 'You pay for every word it reads and every word it writes.',
    },
    { line: 'Agents take longer rides.', sub: 'All night, across town, with the meter running.' },
    { line: 'So you start watching the meter.', sub: 'Instead of the road.' },
    {
      line: 'You ask less.',
      sub: 'The big question waits for next month. The team gets a budget.',
    },
    { line: 'Then the receipt comes.', sub: 'It’s longer than the ride.' },
    {
      line: 'But you already pay a flat price.',
      sub: 'Your Claude or ChatGPT plan. The one you bought for Claude Code or Codex.',
    },
    {
      line: 'Connect it to Kortix, and the meter stops.',
      sub: 'Your agents’ model requests run on that plan. Kortix charges nothing for them.',
    },
    {
      line: 'Add as many plans as you want.',
      sub: 'Each plan keeps its own limits. When one reaches its limit, the next one takes over.',
    },
    {
      line: 'Now the whole company rides.',
      sub: 'Every team, every agent, day and night, on plans you already pay for.',
    },
  ],
  final: {
    title: 'Stop watching the meter.',
    lead: 'Run your agents on the Claude and ChatGPT plans you already pay for.',
  },
  hint: 'Scroll to begin',
  meter: {
    sign: 'For hire',
    plan: 'Your plan',
    fare: 'Fare',
    tokens: 'tokens',
    included: 'Included in your plan',
  },
  phone: {
    title: 'New chat',
    first: 'Summarize this thread for me',
    ask: 'Read every contract we signed this year and flag the renewals we should',
    cost: 'This request',
    about: 'about',
  },
  /** An example month of agent runs. The total is the meter's last fare. */
  receipt: {
    title: 'AI usage, this month',
    total: 'Total',
    more: '…',
    lines: [
      ['01 Research agent', '$18.40'],
      ['01 Support replies', '$6.92'],
      ['02 Code review', '$41.07'],
      ['02 Sales follow-ups', '$12.30'],
      ['03 Invoice agent', '$38.12'],
      ['03 Weekly report', '$9.84'],
      ['04 Code review', '$52.66'],
      ['04 Lead research', '$27.15'],
      ['05 Data cleanup', '$64.90'],
      ['06 Support replies', '$8.71'],
      ['07 Contract review', '$33.48'],
      ['08 Code review', '$47.02'],
      ['09 Research agent', '$21.19'],
      ['10 Migration agent', '$212.60'],
      ['11 Sales follow-ups', '$15.77'],
      ['12 Code review', '$58.31'],
      ['13 Invoice agent', '$36.90'],
      ['14 Overnight run', '$486.25'],
      ['15 Research agent', '$19.62'],
      ['16 Code review', '$61.13'],
      ['17 Support replies', '$9.40'],
    ],
  },
  /** Example plans, one per team. Claude Pro or Max and ChatGPT are the subscriptions Kortix signs in to. */
  plans: {
    kind: 'Monthly plan',
    ready: 'Ready',
    inUse: 'In use',
    resting: 'Resting, back in 3 h',
    restingShort: 'Resting, 3 h',
    cards: [
      { plan: 'Claude Max', team: 'Engineering' },
      { plan: 'ChatGPT Pro', team: 'Sales' },
      { plan: 'Claude Max', team: 'Support' },
      { plan: 'ChatGPT Pro', team: 'Finance' },
      { plan: 'Claude Pro', team: 'Marketing' },
      { plan: 'ChatGPT Plus', team: 'Operations' },
    ],
  },
  status: { monthEnd: 'End of the month' },
} as const;
