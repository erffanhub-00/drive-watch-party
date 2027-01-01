![drive-watch-party](assets/banner-jellykit.svg)

> [فارسی](README_fa.md)

# drive-watch-party

Put your films in a Google Drive folder, deploy your own copy on your own Cloudflare account, and watch together with friends through one invite link. The video streams from your Drive through your own Worker to each viewer's browser — no central server, and everything runs on free tiers.

## How it works

- One Cloudflare Worker + two Durable Objects (SQLite-backed, free plan). No database, no card.
- Films stay in your Drive. The Worker lists the folder, streams the film same-origin (Drive blocks direct embedding), serves subtitles, and keeps viewers in sync.
- Guests need no account and install nothing: open the link, tap join, watch. Refreshing rejoins the same viewer — no duplicates.
- **The host controls everything**: play, pause, seek, ±10 seconds, episode, and the subtitle. Guests only watch and chat — they have no playback or subtitle buttons at all, not even through Safari's native controls.
- Playback starts only once everyone is buffered at the target position, then all start together on a server-scheduled moment. Seeking while paused pre-buffers everyone at the new position, so pressing play starts instantly. A real mid-film stall pauses everyone and resumes together; micro-stalls do not freeze the room.
- The watch page is a large video window with a tidy chat panel beside it (below the video on mobile).
- Persian (RTL) and English (LTR) interface.
- Series folders play episode after episode; solo watching resumes where you left off.
- Closing the room takes every guest to a clear "room closed" page.

## Your Drive folder

One root folder. Each film or series gets its own subfolder:

```text
Movies/
  Dune (2021)/
    Dune.mp4
    Persian.srt
    English.srt
    poster.jpg
  Some Series/
    S01E01.mp4
    S01E02.mp4
```

Share the root folder as "Anyone with the link". Subtitle names can be anything — the host picks the subtitle inside the player (folder file, extracted track, own upload, or none) and that choice is shown to everyone; the program never guesses by filename. Embedded subtitle tracks inside an MKV can be extracted once from Settings and then behave like a normal subtitle file.

## Deploy your own

You need a free [Cloudflare](https://dash.cloudflare.com/sign-up) account (no card) and Node.js 18+.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/erffanhub-00/drive-watch-party)

Or from your computer:

1. Clone this repo and enter it: `git clone https://github.com/erffanhub-00/drive-watch-party && cd drive-watch-party`
2. `npm install`
3. `npm run build` — bundles the client.
4. `npx wrangler login` — sign in to your own Cloudflare account.
5. `npm run deploy` — creates your Worker and prints your site address (`https://drive-watch-party.<your-subdomain>.workers.dev`).
6. **Immediately** set your admin password: `npx wrangler secret put ADMIN_PASSWORD` and type a strong password. Until this is set, nobody can log in — but set it before sharing your link.
7. Open your site, log in with that password, and follow the short wizard:
   - Paste your Drive folder link (folder shared as "Anyone with the link"; the wizard shows the exact clicks).
   - Paste your own Google API key (the wizard walks you through creating one and restricting it to the Google Drive API only). The key stays server-side in your Worker and is never sent to guests.
   - Run the connection test, then finish. The wizard locks after setup.

That's it — your copy, your Drive, your Cloudflare. Nothing talks to any central server.

## Security notes

- `ADMIN_PASSWORD` lives only as a Cloudflare secret; never put it (or your Google API key) in code, `.dev.vars`, or a commit. `.dev.vars.example` shows the shape with a placeholder only.
- Guests can only stream the current room film and the subtitle the host selected; they cannot see your library, settings, or API key.
- Use a room password for private rooms, and remember the honest limit below: it protects the room, not the anyone-with-link Drive file.

## Local development

```bash
npm install
cp .dev.vars.example .dev.vars   # set ADMIN_PASSWORD
npm run dev
sh test/make-fixtures.sh  # generate binary fixtures (needs ffmpeg)
npm test                  # unit tests
npm run test:integration  # mocked Drive + real Worker/DOs
npm run test:browser      # headless Chrome, host + guest end-to-end
node test/perf-probe.mjs  # throttled-guest sync latency probe
```

## Honest limits

- MP4 (H.264 + AAC) and WebM play reliably. MKV with H.264 + AAC plays everywhere, including Safari/iPhone: where the browser cannot play Matroska natively, the site remuxes it to MP4 inside the viewer's own browser while streaming (no re-encode, no quality loss, no server cost). MKV with other codecs (HEVC, DTS, AC3…) still cannot play on iPhone — convert those to MP4 (H.264 + AAC). The film card and the player say this plainly instead of failing silently.
- The invite link stays the same while the room is open: refreshing or re-entering the same film never changes it. It changes only when you close the room (or rotate the link) and start a new one.
- A far seek downloads from the previous keyframe; on a slow connection that wait is network-bound and no player can skip it. Pre-buffering starts the moment the host seeks, so the wait overlaps the host's own pause.
- The room password protects the room, not the Drive file: anyone who has the file link can download it.
- Image-based embedded subtitles (PGS/VobSub) cannot be turned into text; use a separate subtitle file for those.
- One subtitle at a time; dual subtitles may come later.

## License

MIT — see [LICENSE](LICENSE).

---

## Me
[![Telegram](https://img.shields.io/badge/Telegram-erffan__hub-blue?style=for-the-badge&logo=telegram)](https://t.me/erffan_hub)
[![Twitter](https://img.shields.io/badge/Twitter-@Erffanhub__00-000000?style=for-the-badge&logo=x&logoColor=white)](https://x.com/Erffanhub_00)
[![Gist](https://img.shields.io/badge/Gist-Profile-000000?style=for-the-badge&logo=github)](https://gist.github.com/erffanhub-00)
[![Github](https://img.shields.io/badge/Github-Profile-000000?style=for-the-badge&logo=github)](https://github.com/erffanhub-00)
