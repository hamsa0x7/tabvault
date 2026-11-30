/**
 * Default deterministic URL classification rules for Auto-Organize.
 * Ported 1:1 from Pinako heuristic-rules.json.
 */

export interface HeuristicRule {
  ruleId: string;
  type: "domain" | "url-pattern" | "temporal";
  match: {
    domain?: string;
    path?: string;
    olderThan?: string;
    newerThan?: string;
  };
  target: string;
  confidence: "high" | "medium" | "low";
  source: "default" | "user";
}

export const DEFAULT_HEURISTIC_RULES: HeuristicRule[] = [
  { ruleId: "spotify", type: "domain", match: { domain: "spotify.com" }, target: "Music", confidence: "high", source: "default" },
  { ruleId: "soundcloud", type: "domain", match: { domain: "soundcloud.com" }, target: "Music", confidence: "high", source: "default" },
  { ruleId: "bandcamp", type: "domain", match: { domain: "bandcamp.com" }, target: "Music", confidence: "high", source: "default" },
  { ruleId: "lastfm", type: "domain", match: { domain: "last.fm" }, target: "Music", confidence: "high", source: "default" },
  { ruleId: "apple-music", type: "url-pattern", match: { domain: "music.apple.com" }, target: "Music", confidence: "high", source: "default" },
  { ruleId: "podcasts-apple", type: "url-pattern", match: { domain: "podcasts.apple.com" }, target: "Podcasts", confidence: "high", source: "default" },
  { ruleId: "podcast-spotify", type: "url-pattern", match: { domain: "open.spotify.com", path: "/episode/*" }, target: "Podcasts", confidence: "high", source: "default" },

  { ruleId: "youtube", type: "domain", match: { domain: "youtube.com" }, target: "Video", confidence: "medium", source: "default" },
  { ruleId: "youtube-short", type: "domain", match: { domain: "youtu.be" }, target: "Video", confidence: "medium", source: "default" },
  { ruleId: "vimeo", type: "domain", match: { domain: "vimeo.com" }, target: "Video", confidence: "high", source: "default" },
  { ruleId: "twitch", type: "domain", match: { domain: "twitch.tv" }, target: "Video", confidence: "high", source: "default" },
  { ruleId: "netflix", type: "domain", match: { domain: "netflix.com" }, target: "Video", confidence: "high", source: "default" },

  { ruleId: "github", type: "domain", match: { domain: "github.com" }, target: "Programming", confidence: "high", source: "default" },
  { ruleId: "gitlab", type: "domain", match: { domain: "gitlab.com" }, target: "Programming", confidence: "high", source: "default" },
  { ruleId: "bitbucket", type: "domain", match: { domain: "bitbucket.org" }, target: "Programming", confidence: "high", source: "default" },
  { ruleId: "stackoverflow", type: "domain", match: { domain: "stackoverflow.com" }, target: "Programming", confidence: "high", source: "default" },
  { ruleId: "stackexchange", type: "domain", match: { domain: "stackexchange.com" }, target: "Programming", confidence: "medium", source: "default" },
  { ruleId: "mdn", type: "domain", match: { domain: "developer.mozilla.org" }, target: "Programming", confidence: "high", source: "default" },
  { ruleId: "chrome-dev", type: "domain", match: { domain: "developer.chrome.com" }, target: "Programming", confidence: "high", source: "default" },
  { ruleId: "npmjs", type: "domain", match: { domain: "npmjs.com" }, target: "Programming", confidence: "high", source: "default" },
  { ruleId: "pypi", type: "domain", match: { domain: "pypi.org" }, target: "Programming", confidence: "high", source: "default" },
  { ruleId: "rust-docs", type: "domain", match: { domain: "rust-lang.org" }, target: "Programming", confidence: "high", source: "default" },
  { ruleId: "go-docs", type: "domain", match: { domain: "go.dev" }, target: "Programming", confidence: "high", source: "default" },
  { ruleId: "dev-to", type: "domain", match: { domain: "dev.to" }, target: "Programming", confidence: "high", source: "default" },
  { ruleId: "codepen", type: "domain", match: { domain: "codepen.io" }, target: "Programming", confidence: "high", source: "default" },
  { ruleId: "codesandbox", type: "domain", match: { domain: "codesandbox.io" }, target: "Programming", confidence: "high", source: "default" },
  { ruleId: "replit", type: "domain", match: { domain: "replit.com" }, target: "Programming", confidence: "high", source: "default" },
  { ruleId: "leetcode", type: "domain", match: { domain: "leetcode.com" }, target: "Programming", confidence: "high", source: "default" },
  { ruleId: "docker-hub", type: "domain", match: { domain: "hub.docker.com" }, target: "Programming", confidence: "high", source: "default" },

  { ruleId: "arxiv", type: "domain", match: { domain: "arxiv.org" }, target: "Research", confidence: "high", source: "default" },
  { ruleId: "scholar-google", type: "domain", match: { domain: "scholar.google.com" }, target: "Research", confidence: "high", source: "default" },
  { ruleId: "pubmed", type: "domain", match: { domain: "pubmed.ncbi.nlm.nih.gov" }, target: "Research", confidence: "high", source: "default" },
  { ruleId: "nature", type: "domain", match: { domain: "nature.com" }, target: "Research", confidence: "high", source: "default" },
  { ruleId: "semantic-scholar", type: "domain", match: { domain: "semanticscholar.org" }, target: "Research", confidence: "high", source: "default" },

  { ruleId: "wikipedia", type: "url-pattern", match: { domain: "wikipedia.org" }, target: "Reference", confidence: "high", source: "default" },
  { ruleId: "britannica", type: "domain", match: { domain: "britannica.com" }, target: "Reference", confidence: "high", source: "default" },

  { ruleId: "nyt", type: "domain", match: { domain: "nytimes.com" }, target: "News", confidence: "high", source: "default" },
  { ruleId: "guardian", type: "domain", match: { domain: "theguardian.com" }, target: "News", confidence: "high", source: "default" },
  { ruleId: "bbc", type: "url-pattern", match: { domain: "bbc.com" }, target: "News", confidence: "high", source: "default" },
  { ruleId: "reuters", type: "domain", match: { domain: "reuters.com" }, target: "News", confidence: "high", source: "default" },
  { ruleId: "ap-news", type: "domain", match: { domain: "apnews.com" }, target: "News", confidence: "high", source: "default" },
  { ruleId: "bloomberg", type: "domain", match: { domain: "bloomberg.com" }, target: "News", confidence: "high", source: "default" },

  { ruleId: "techcrunch", type: "domain", match: { domain: "techcrunch.com" }, target: "Tech News", confidence: "high", source: "default" },
  { ruleId: "theverge", type: "domain", match: { domain: "theverge.com" }, target: "Tech News", confidence: "high", source: "default" },
  { ruleId: "arstechnica", type: "domain", match: { domain: "arstechnica.com" }, target: "Tech News", confidence: "high", source: "default" },
  { ruleId: "wired", type: "domain", match: { domain: "wired.com" }, target: "Tech News", confidence: "high", source: "default" },
  { ruleId: "hacker-news", type: "domain", match: { domain: "news.ycombinator.com" }, target: "Tech News", confidence: "high", source: "default" },

  { ruleId: "reddit", type: "domain", match: { domain: "reddit.com" }, target: "Social", confidence: "medium", source: "default" },
  { ruleId: "x", type: "domain", match: { domain: "x.com" }, target: "Social", confidence: "high", source: "default" },
  { ruleId: "twitter", type: "domain", match: { domain: "twitter.com" }, target: "Social", confidence: "high", source: "default" },
  { ruleId: "linkedin", type: "domain", match: { domain: "linkedin.com" }, target: "Social", confidence: "high", source: "default" },
  { ruleId: "bluesky", type: "domain", match: { domain: "bsky.app" }, target: "Social", confidence: "high", source: "default" },

  { ruleId: "amazon-product", type: "url-pattern", match: { domain: "amazon.com", path: "*/dp/*" }, target: "Shopping", confidence: "high", source: "default" },
  { ruleId: "amazon-gp", type: "url-pattern", match: { domain: "amazon.com", path: "*/gp/*" }, target: "Shopping", confidence: "high", source: "default" },
  { ruleId: "ebay", type: "domain", match: { domain: "ebay.com" }, target: "Shopping", confidence: "high", source: "default" },
  { ruleId: "etsy", type: "domain", match: { domain: "etsy.com" }, target: "Shopping", confidence: "high", source: "default" },
  { ruleId: "walmart", type: "domain", match: { domain: "walmart.com" }, target: "Shopping", confidence: "high", source: "default" },
  { ruleId: "bestbuy", type: "domain", match: { domain: "bestbuy.com" }, target: "Shopping", confidence: "high", source: "default" },

  { ruleId: "imdb", type: "domain", match: { domain: "imdb.com" }, target: "Movies & TV", confidence: "high", source: "default" },
  { ruleId: "letterboxd", type: "domain", match: { domain: "letterboxd.com" }, target: "Movies & TV", confidence: "high", source: "default" },
  { ruleId: "steam", type: "domain", match: { domain: "store.steampowered.com" }, target: "Gaming", confidence: "high", source: "default" },
  { ruleId: "booking", type: "domain", match: { domain: "booking.com" }, target: "Travel", confidence: "high", source: "default" },
  { ruleId: "airbnb", type: "domain", match: { domain: "airbnb.com" }, target: "Travel", confidence: "high", source: "default" },
  { ruleId: "google-maps", type: "domain", match: { domain: "maps.google.com" }, target: "Maps & Places", confidence: "high", source: "default" },

  { ruleId: "coursera", type: "domain", match: { domain: "coursera.org" }, target: "Learning", confidence: "high", source: "default" },
  { ruleId: "udemy", type: "domain", match: { domain: "udemy.com" }, target: "Learning", confidence: "high", source: "default" },
  { ruleId: "khan-academy", type: "domain", match: { domain: "khanacademy.org" }, target: "Learning", confidence: "high", source: "default" },

  { ruleId: "chatgpt", type: "domain", match: { domain: "chatgpt.com" }, target: "AI", confidence: "high", source: "default" },
  { ruleId: "claude-ai", type: "domain", match: { domain: "claude.ai" }, target: "AI", confidence: "high", source: "default" },
  { ruleId: "gemini", type: "domain", match: { domain: "gemini.google.com" }, target: "AI", confidence: "high", source: "default" },
  { ruleId: "perplexity", type: "domain", match: { domain: "perplexity.ai" }, target: "AI", confidence: "high", source: "default" },

  { ruleId: "vercel", type: "domain", match: { domain: "vercel.com" }, target: "Cloud & Hosting", confidence: "high", source: "default" },
  { ruleId: "netlify", type: "domain", match: { domain: "netlify.com" }, target: "Cloud & Hosting", confidence: "high", source: "default" },
  { ruleId: "cloudflare", type: "domain", match: { domain: "cloudflare.com" }, target: "Cloud & Hosting", confidence: "high", source: "default" },
  { ruleId: "aws", type: "domain", match: { domain: "aws.amazon.com" }, target: "Cloud & Hosting", confidence: "high", source: "default" },

  { ruleId: "figma", type: "domain", match: { domain: "figma.com" }, target: "Design", confidence: "high", source: "default" },
  { ruleId: "dribbble", type: "domain", match: { domain: "dribbble.com" }, target: "Design", confidence: "high", source: "default" },
  { ruleId: "behance", type: "domain", match: { domain: "behance.net" }, target: "Design", confidence: "high", source: "default" },

  { ruleId: "yahoo-finance", type: "domain", match: { domain: "finance.yahoo.com" }, target: "Finance", confidence: "high", source: "default" },
  { ruleId: "gmail", type: "url-pattern", match: { domain: "mail.google.com" }, target: "Email & Comms", confidence: "high", source: "default" },
  { ruleId: "outlook-mail", type: "domain", match: { domain: "outlook.live.com" }, target: "Email & Comms", confidence: "high", source: "default" },
  { ruleId: "slack", type: "domain", match: { domain: "slack.com" }, target: "Email & Comms", confidence: "high", source: "default" },
  { ruleId: "discord", type: "domain", match: { domain: "discord.com" }, target: "Email & Comms", confidence: "high", source: "default" },

  { ruleId: "notion", type: "domain", match: { domain: "notion.so" }, target: "Productivity", confidence: "medium", source: "default" },
  { ruleId: "google-docs", type: "url-pattern", match: { domain: "docs.google.com" }, target: "Productivity", confidence: "medium", source: "default" },
  { ruleId: "google-drive", type: "domain", match: { domain: "drive.google.com" }, target: "Productivity", confidence: "high", source: "default" },
  { ruleId: "linear", type: "domain", match: { domain: "linear.app" }, target: "Productivity", confidence: "high", source: "default" },
  { ruleId: "trello", type: "domain", match: { domain: "trello.com" }, target: "Productivity", confidence: "high", source: "default" },
  { ruleId: "asana", type: "domain", match: { domain: "asana.com" }, target: "Productivity", confidence: "high", source: "default" },

  { ruleId: "chrome-web-store", type: "domain", match: { domain: "chromewebstore.google.com" }, target: "Extensions", confidence: "high", source: "default" },
  { ruleId: "us-gov", type: "url-pattern", match: { domain: "*.gov" }, target: "Government", confidence: "medium", source: "default" },
  { ruleId: "medium", type: "domain", match: { domain: "medium.com" }, target: "Articles", confidence: "medium", source: "default" },
  { ruleId: "substack", type: "url-pattern", match: { domain: "substack.com" }, target: "Articles", confidence: "high", source: "default" },
];
