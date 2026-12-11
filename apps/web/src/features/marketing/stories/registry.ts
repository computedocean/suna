/**
 * The scroll stories: one campaign page each, at `/stories/<slug>`, and the
 * index at `/stories`. Each story is its own route folder under
 * `app/[locale]/(public)/stories/`; this list holds what the index, the
 * metadata and the sitemap read, in index order.
 *
 * Add a story: a record here, a folder `stories/<slug>/page.tsx`, its copy in
 * `<slug>/content.ts`, its scene under `art/`, its poster in
 * `public/marketing/stories/`, and its share card: a row in
 * `presentations/card/cards.tsx`, rendered by `scripts/film/card.ts`. The
 * middleware already serves every path under `/stories`.
 */
export type Story = {
  slug: string;
  /** The story's name: the index card title and the share card title. */
  title: string;
  /** The page `<title>`: the name, then the category a searcher typed. The site template adds "| Kortix". */
  metaTitle: string;
  /** The meta description: 155 characters or fewer. */
  description: string;
  /** Who the story is for: the index card's first line ("For developers"). */
  audience: string;
  /**
   * What the story explains, in plain words: the index card's text. Direct, not
   * poetic: what Kortix does and how. Its capability sentences follow claims.md.
   */
  summary: string;
  /** The parts of Kortix the story shows, in story order: the card's last line. */
  shows: readonly string[];
};

export const STORIES = [
  {
    slug: 'go-home',
    title: 'Tonight, go home',
    metaTitle: 'Tonight, go home: a short story about AI agents',
    description:
      'Hand it an outcome, AI agents run it 24/7. A short story about one evening at the office, lived twice.',
    audience: 'For anyone who stays late',
    summary:
      'Hand Kortix an outcome before you leave. AI agents work on it overnight, each on its own computer, and in the morning you decide what lands.',
    shows: ['Outcomes', 'Agents on their own computers', 'Change requests'],
  },
  {
    slug: 'one-table',
    title: 'One table',
    metaTitle: 'One table: AI for the whole team',
    description:
      'One AI for the whole team: the same agents, skills and memory for everyone, shared sessions, and people approving what agents do. Members are free.',
    audience: 'For teams',
    summary:
      'One AI for the whole team. Everyone works with the same agents, skills, memory and connectors, instead of one private chat each.',
    shows: ['Shared sessions', 'Approval gates', 'Free members'],
  },
  {
    slug: 'someday',
    title: 'The someday list',
    metaTitle: 'The someday list: AI agents for founders and small businesses',
    description:
      'Every founder keeps a list of things they will do someday. Hand it an outcome, AI agents run it 24/7, and you decide what lands.',
    audience: 'For founders and small businesses',
    summary:
      'Hand over the list of things you will do someday. Agents work on every item in parallel, each on its own cloud computer, and you decide what lands.',
    shows: ['Parallel agents', 'Review by a separate agent', 'Change requests'],
  },
  {
    slug: 'close-the-lid',
    title: 'Close the lid',
    metaTitle: 'Close the lid: coding agents that keep running in the cloud',
    description:
      'A managed cloud for your coding agents. Hand your coding agent the task, close the laptop, and review the change request when you arrive.',
    audience: 'For developers',
    summary:
      'Run your coding agents on cloud computers instead of your laptop. Close the lid, and the work keeps going until a change request is ready.',
    shows: ['Cloud computers', 'A branch per session', 'Change requests'],
  },
  {
    slug: 'own-roof',
    title: 'Under your own roof',
    metaTitle: 'Under your own roof: open-source AI agents on your infrastructure',
    description:
      'Open-source AI agents. Run it on Kortix Cloud, in your VPC, or on your own on-prem network. Any model provider with your own keys.',
    audience: 'For IT and security teams',
    summary:
      'Run Kortix on your own infrastructure instead of ours: in your VPC or on your own on-prem network. Open source, with any model provider and your own keys.',
    shows: ['Self-host', 'Open source', 'Audit trail'],
  },
  {
    slug: 'house-recipes',
    title: 'House recipes',
    metaTitle: 'House recipes: your team’s AI skills, prompts and memory in one place',
    description:
      'Keep your company’s skills, prompts and memory in one repo you own. Every agent works from the same recipes, and you decide what lands.',
    audience: 'For teams',
    summary:
      'Keep your team’s skills, prompts and company memory in one place. Every agent works from it, and when an agent proposes a change, a person approves it.',
    shows: ['Skills', 'Prompts', 'Memory'],
  },
  {
    slug: 'the-meter',
    title: 'The meter',
    metaTitle: 'The meter: run AI agents on your Claude or ChatGPT subscription',
    description:
      'Run your AI agents on the Claude and ChatGPT plans you already pay for. Kortix charges nothing for those requests. Add a plan for every team.',
    audience: 'For teams with a big AI bill',
    summary:
      'Connect the Claude or ChatGPT plans you already pay for, and your agents run on them. Kortix charges nothing for those model requests. Add as many plans as you want: when one reaches its limit, the next takes over.',
    shows: ['Claude and ChatGPT plans', 'Several plans per workspace', 'The next plan at the limit'],
  },
] as const satisfies readonly Story[];

export type StorySlug = (typeof STORIES)[number]['slug'];

export const storyPath = (slug: StorySlug) => `/stories/${slug}`;

/** A still from the story, 1600 × 1000, for the index card. */
export const storyPoster = (slug: StorySlug) => `/marketing/stories/${slug}-poster.webp`;

/**
 * The share card, 1200 × 630: a still from the story with its first line and
 * its title (art-direction.md, "Scroll-story share cards"). Rendered from
 * `/presentations/card/<slug>` by `scripts/film/card.ts`.
 */
export const storyShareImage = (slug: StorySlug, title: string) => ({
  url: `/marketing/stories/${slug}-share.png`,
  width: 1200,
  height: 630,
  alt: title,
});

/** The index page's share card: its heading beside a still from every story. */
export const storiesIndexShareImage = {
  url: '/marketing/stories/stories-share.png',
  width: 1200,
  height: 630,
  alt: 'Kortix stories',
} as const;

export function getStory(slug: StorySlug): Story {
  const story = STORIES.find((s) => s.slug === slug);
  if (!story) throw new Error(`Unknown story: ${slug}`);
  return story;
}

/** The call to action every story shares: the bar and the last frame. */
export const storyActions = {
  start: 'Sign up',
  call: 'Book a call',
} as const;

/**
 * The one legal link a story carries. A story has no site footer, so this
 * quiet link (bottom right, opposite the status line) is how a visitor, and
 * Google's landing page check, reaches the privacy policy.
 */
export const storyPrivacy = { label: 'Privacy', href: '/legal?tab=privacy' } as const;

/** The index page's own words. */
export const storiesIndex = {
  /** The page `<title>`; the site template adds "| Kortix". */
  title: 'Stories: how Kortix works',
  /** The page's h1. */
  heading: 'How Kortix works, one story at a time.',
  description:
    'Short scroll stories that explain how Kortix works: agents on their own cloud computers, one AI for the whole team, self-hosting, shared skills.',
  lead: 'Short scroll stories about Kortix. Each one explains one thing the product does, how it works, and who it is for.',
} as const;
