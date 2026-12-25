# Save interview progress privately

[Open the 30-day sprint](https://narendranathe.github.io/DE/sprint/) and try a session. The page saves locally immediately. Pair it with the Python companion to send batches to a private GitHub repository and sync the Daily practice notebook. The 84-day course uses the same pairing in the same browser profile.

## First connection

1. Use macOS or Linux with Python 3.10 or newer and an up-to-date copy of DE. The companion uses only the standard library. A browser needs internet access to fetch the pinned Python runtime for coding checks.
2. Use a **private** GitHub repository with an initial commit on its default branch. The default target is `narendranathe/de-progress`. For your own copy, pass `--repo OWNER/PRIVATE_REPO`. Keep it private. The companion checks visibility on every read and write.
3. Use [GitHub CLI](https://cli.github.com/) signed in with access to that repo, or a [fine-grained token](https://github.com/settings/personal-access-tokens/new) limited to that repository with Contents read and write. If you set `DE_GITHUB_TOKEN` in a trusted environment it takes precedence over GitHub CLI. Otherwise the terminal asks for the token if the CLI has no login.
4. Create a [Notion internal connection](https://www.notion.so/my-integrations) in the notebook's workspace with Read content and Update content. Grant it access to just the Daily practice database and its rows. Use the **data source** ID from the notebook setup or Notion's Manage data sources menu. A database page URL is a different identifier.
5. From the project root, run this command. Enter the data source ID and any requested credentials **only in the local terminal**. Secret prompts do not echo. Never put tokens in the page, a URL, a note, a commit or chat.

```sh
python3 sync/start.py --pages
```

The companion verifies the GitHub account owns the private repository, reads 30 days and creates the initial snapshot if needed. It opens a **one-time link** valid for five minutes. Use your own browser profile. Never share the link. Allow access to the local network if prompted. Look for your GitHub username and **Synced** in the top bar. If you previously used guest mode, you can choose to copy guest drafts to your signed-in profile.

## Come back tomorrow

Bookmark the [sprint home](https://narendranathe.github.io/DE/sprint/). The same browser profile remembers your GitHub identity, last day, current block and drafts across tabs and browser restarts. A direct day link takes priority. Timers restart when a block opens. A new computer needs its own first connection, then resumes from the latest private snapshot.

The companion must be running for cloud saves. If it stops, this browser keeps the profile and queues edits. Run the launch command again to reconnect. You can pass `--source UUID` or set `DE_NOTION_SOURCE` to skip the data source question. Press Ctrl+C to stop the companion.

**Optional on a personal Mac** · Add `--keychain` on first use and on later launches. The companion stores the two service credentials in your local macOS Keychain only after verifying the connections. macOS may ask for permission. To use a different secret manager, supply `DE_NOTION_TOKEN` and `DE_GITHUB_TOKEN` through it instead.

**Sign out** · Open your username and choose **Sign out**. With the companion running, this revokes this browser's device grant, signs out other tabs in this browser profile and removes the synced account cache. Guest work is separate. If edits are still pending, the site offers to keep them locally for your next sign-in. Offline sign-out removes the browser credential locally. Stop the companion and run `python3 sync/start.py --forget --source UUID` to revoke all device grants on this computer for that profile and clear its optional Keychain entry, even if a provider token expired.

**Trust boundary** · The browser stores a revocable device token in local storage, accessible to scripts on the same origin. Use a trusted browser profile. For a separate origin, launch without `--pages` and use the loopback site. GitHub and Notion tokens stay on the computer running Python. The companion stores only device token digests in owner-only files under `~/.de-practice`. Clearing site data, private browsing, changing browser profiles or local revocation can require another sign-in.

## Try one round trip

1. Open a day, add a short recall note and check a task. Wait for **Synced**. Check the task in the linked Notion page and inspect the latest commit in your private repository at `progress/v1.json`.
2. Change **Miss** in Notion. In the paired site's Debrief panel choose **Save checkpoint** or wait five minutes. The updated text should appear. Restore your previous value when finished.
3. Save again with no edits. The site checks for updates and skips an empty commit.

## What moves

| Item | Where it goes |
|---|---|
| Progress, Cold score, Mock score, Miss, Planned, Retry, SQL, Python, design and project checkboxes | Both directions between the sprint and Notion, with a GitHub snapshot |
| Last day and block, SQL and Python source, recall, design and project notes | Browser and private GitHub |
| 84-day tracker and playground | Browser and private GitHub as two separate backups. Use Restore backup to load a different copy |
| Lesson text, notebook layout and unrelated Notion blocks | Left alone |

The notebook must contain days 1–30 with the existing property types and the four task labels defined in [notion.py](notion.py). The companion refuses an incomplete roster, unexpected fields in a snapshot or a snapshot for another notebook. GitHub records history. Edit shared fields in the tracker or Notion.

## Saving and recovery

- **Save checkpoint** sends the current batch. Passing a coding exercise, ticking or unticking a checkpoint, or changing session status also queues a save. Changes within 700 ms are grouped. A check records a milestone. Editing the code clears the previous test result while keeping that milestone.
- Every five minutes the paired page sends outstanding edits and pulls changes. While the companion runs, it also checks Notion every five minutes. Browser sleep can pause timers. Returning to the tab triggers a catch-up. Use one active editing tab.
- Changes persist in this browser until cleared. If offline, reopen using the same browser profile and site address. Restart the companion and check the pending count. Failed requests retry with backoff. Conflicting edits to one field show **Keep mine** and **Use remote**. Compare before choosing. Notion and GitHub are separate services. A failed save can leave a Notion edit visible until GitHub catches up on retry.
- **Progress & sync** shows the most recent commit made by this tab and provides a JSON export. Keep exports private. Stop the companion to end background checks.
- If the hosted page cannot reach loopback, run `python3 sync/start.py` without the Pages flag. This serves the same files privately on `127.0.0.1:8765`. Localhost and GitHub Pages have separate browser storage. Flush pending changes on the original address before switching. For local-only study use `python3 sync/start.py --local`.

## Development

```sh
python3 -B -m unittest discover -s sync
npm ci
npm test
npm install --no-save --package-lock=false playwright
npx playwright install chromium
npm run test:e2e
```

The tests use fixtures for account services. Run `python3 tools/render_site.py` after editing the classic tracker, its assets or the shared `docs/sprint/sync.js` so the standalone classic page picks up the change.
