# Toddle Portfolio Backup

Download your child's complete portfolio from [Toddle](https://www.toddleapp.com/) — including photos, videos, PDFs, and post descriptions — before it disappears.

## Why does this exist?

Toddle is a school communication platform used by many IB/PYP schools. Parents can view their child's portfolio (journal entries, photos, videos) through a web app, but **there is no export or download feature**. When the school year ends or your child changes schools, all that content is gone.

This tool automates a browser to scroll through the student feed, open each post, navigate through photo carousels, and download every piece of media along with the post description text.

## What it backs up

For each post in the student feed:

- **All images** (full resolution, not thumbnails)
- **Videos** (mp4, webm, etc.)
- **Documents** (PDFs, Word docs, etc.)
- **Post description** saved as `description.txt`
- **Manifest** (`manifest.jsonl`) with metadata for every downloaded file

Each post gets its own folder named by date (`2025-11-04/`, `2025-12-19/`, etc.).

## Prerequisites

- [Node.js](https://nodejs.org/) 18+
- npm (comes with Node.js)

## Setup

```bash
git clone https://github.com/YOUR_USER/toddle-portfolio-backup.git
cd toddle-portfolio-backup
npm install
npx playwright install chromium
```

## Usage

### 1. Log in (first time)

Open a visible browser, navigate to your child's feed, and save the session:

```bash
npm run login -- --url "https://web.toddleapp.com/platform/SCHOOL_ID/student-profile/STUDENT_ID/studentFeed"
```

This opens Chromium with the Toddle login page. Log in with your parent account (including any SSO flow). Once you see the student feed, switch back to the terminal and press **Enter**. The session is saved to `toddle-auth.json`.

> **How to find your feed URL:** Log in to Toddle in your regular browser, navigate to your child's portfolio/feed, and copy the URL from the address bar. It looks like:
> `https://web.toddleapp.com/platform/123/student-profile/456789/studentFeed`

### 2. Run the backup

```bash
npm run backup -- --url "https://web.toddleapp.com/platform/SCHOOL_ID/student-profile/STUDENT_ID/studentFeed" --out ./out
```

This downloads everything into the `./out` directory.

### Options

| Flag | Description |
|------|-------------|
| `--url URL` | Student feed URL (required for first run) |
| `--out DIR` | Output directory (default: `./out`) |
| `--no-headless` | Show the browser window (useful for debugging) |
| `--headless` | Run headless (default) |
| `--from N` | Start from entry number N |
| `--to M` | Stop at entry number M |
| `--all` | Download all entries (ignores previous --from/--to) |
| `--scroll N` | Max scroll rounds (default: 200) |
| `--pause MS` | Pause between scroll rounds in ms (default: 5000) |
| `--login-only` | Only save the login session, don't download |
| `--debug-detail` | Save debug JSON for the first post's modal DOM |
| `--dump-dom DIR` | Dump feed DOM diagnostics to a directory |

### Examples

Download everything (visible browser for monitoring):

```bash
npm run backup -- --url "YOUR_FEED_URL" --out ./out --no-headless --all
```

Download only entries 5 through 10:

```bash
npm run backup -- --url "YOUR_FEED_URL" --out ./out --from 5 --to 10
```

### Re-running

The tool creates unique folders per date. If a folder already exists (e.g. `2025-11-04/`), subsequent runs create `2025-11-04_2/`, `2025-11-04_3/`, etc. To get a clean backup, either use a new output directory or delete the old one.

### Session expiry

If you get "access denied" errors, your session has likely expired. Re-run the login step:

```bash
npm run login -- --url "YOUR_FEED_URL"
```

## Output structure

```
out/
├── manifest.jsonl
├── 2025-09-06/
│   ├── description.txt
│   ├── photo_01.jpg
│   ├── photo_02.jpg
│   └── video_01.mp4
├── 2025-11-04/
│   ├── description.txt
│   ├── photo_01.jpg
│   ├── photo_02.jpg
│   └── document_01.pdf
└── ...
```

## How it works

1. Opens a Playwright-controlled Chromium browser with saved session cookies
2. Navigates to the student feed URL
3. Detects feed cards using Toddle's DOM structure (`data-test-id`, class names)
4. For each card: clicks to open the detail modal
5. Extracts the post date and description text from the modal DOM
6. Navigates through the photo carousel (Next button), collecting all media URLs
7. Also intercepts network API responses for lazy-loaded media (videos, PDFs)
8. Downloads each media file, detecting type by Content-Type headers and magic bytes
9. Deduplicates files globally by MD5 hash
10. Saves everything to a date-named folder with a description text file

## Troubleshooting

**"Access denied" page on load** — The tool automatically retries with page reload (up to 5 times). If it persists, re-run `npm run login`.

**Empty descriptions** — Run with `--debug-detail` and check `toddle-debug-modal.json` in the output directory for the actual DOM structure.

**Missing entries** — Toddle uses virtualized scrolling. If entries are skipped, try running with `--no-headless` to watch the process, or increase `--pause` to give the page more time to load.

**No rows found** — Run with `--dump-dom ./debug` to save DOM diagnostics, then inspect `toddle-feed-debug.json`.

## License

MIT
