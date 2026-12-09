# Media & Tech Dashboard

Public pages for the Oaks Church Media & Tech team, with Notion as the database.

| Page | What it does | Saves to (Notion) |
|---|---|---|
| `index.html` | Volunteer training site. Lessons load live from **Training Modules**. | Training Completions |
| `request.html` | Tech / fix request: location, what it is, what happened. | Tech & Fix Requests |
| `checkin.html` | Leader post-service check-in. | Leader Feedback |

The admin dashboard (open seats, team, training admin, requests, leaders) stays in Claude, because it uses your Planning Center login.

## How it fits together

```
GitHub Pages (this repo)  ──►  Cloudflare Worker (worker/)  ──►  Notion
   public, no login            holds the Notion key               your databases
```

The Notion key never touches the public pages. If the Worker is down, the training site falls back to `modules.json` so lessons still show.

## Editing lessons

Edit the module's page in Notion (Media & Tech Command Center → Training Modules):

- **H2 headings** become lesson sections; bullets under them are the points.
- Checkboxes under **Before your first shift** become the checklist.
- Under **Quick check**, each numbered question has its answers as bullets. **Bold** the right one.
- Put a YouTube, Vimeo or Google Drive link in **Video URL** and it plays inside the lesson.
- Set **Status** to Published to show a module, Draft to hide it.

Changes show on the site within 5 minutes.

## One-time setup

1. **Notion key.** Go to notion.so/my-integrations → New integration (internal) → copy the secret. In Notion, open *Media & Tech Command Center* → ••• → Connections → add your integration.
2. **Worker.** Deploy `worker/` to Cloudflare, either:
   - in GitHub: Settings → Secrets → Actions, add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, then run *Deploy API Worker* in the Actions tab; or
   - from a computer: `cd worker && npx wrangler deploy`.
   Then add the Notion key: Cloudflare dashboard → Workers → media-tech-dashboard → Settings → Variables → add secret `NOTION_TOKEN` (or `npx wrangler secret put NOTION_TOKEN`).
3. **Connect the site.** Put the Worker address in `config.js` (`window.MTD_API = "https://media-tech-dashboard.<you>.workers.dev"`).
4. **GitHub Pages.** Settings → Pages → Deploy from branch → `main`, folder `/ (root)`.
5. If you add a custom domain, add it to `ALLOWED_ORIGINS` in `worker/wrangler.toml`.
