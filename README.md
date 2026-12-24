# Tavern Jukebox

Listen to a shared YouTube playlist together, in a fantasy-MMO themed room.

## Run it

Requires Node.js 22.13 or newer.

```
npm install
npm start
```

Open http://localhost:3000. Set the `PORT` environment variable to use another port. Use
`localhost` rather than `127.0.0.1`: many music videos refuse to play on a bare IP address.

## Settings

All are optional environment variables.

| Variable | Purpose |
| --- | --- |
| `RECAPTCHA_SITE_KEY`, `RECAPTCHA_SECRET_KEY` | Turn on reCAPTCHA v3 for log in and sign up. Set both or neither. |
| `RECAPTCHA_MIN_SCORE` | Lowest accepted score, from 0 to 1. Default `0.5`. |
| `NODE_ENV=production` | Sends the login cookie over HTTPS only. Use it on the live site. |
| `DB_FILE` | Where accounts are stored. Default `data/jukebox.db`. |
| `TRUST_PROXY` | Number of reverse proxies in front of the app, so rate limits see visitors' real addresses. |

### reCAPTCHA keys

1. In the [Google Cloud console](https://console.cloud.google.com/security/recaptcha), create a
   **score-based** (v3) website key and add your domain.
2. The key ID is `RECAPTCHA_SITE_KEY`.
3. Copy the key's **secret key** into `RECAPTCHA_SECRET_KEY`. Google's documentation also calls
   it the "legacy secret key".

Without keys, the bot check is off.

## Host it (cPanel)

1. In **Setup Node.js App**, choose Node 22.13 or newer, application mode **Production**, and
   `app.cjs` as the startup file.
2. Add the reCAPTCHA variables there.
3. Upload the files, press **Run NPM Install**, restart, and enable HTTPS for the domain.
   Logging in does not work over plain `http` in production.

Serve the app from the root of a domain or subdomain (not a subfolder), and keep it to a single
instance: live room connections and playback are managed by that process.

`data/jukebox.db` holds accounts, login sessions, rooms, and playlists. Back it up, and keep the
`data` folder when you upload a new version.

## Use it

1. Sign up with a username and password, or log in. A login lasts 30 days.
2. Join a room or create one. The creator is the host (👑) and the only one who can skip or
   remove (✕) songs.
3. Paste YouTube links. Songs play in the order they were added, for everyone at once.
   Joining mid-song starts you at the room's current position.
4. Press **Share** to copy an invite link. Friends log in or sign up, then join directly.
5. When the host presses **Leave** (or logs out, or goes back), they choose to close the room or
   make another listener the host. Reloading or losing the connection keeps the room as it is.

To try the guest view on the same computer, use a private window or a different browser.

## Accounts and limits

- Accounts are stored in SQLite. Passwords are kept only as salted scrypt hashes, and login
  sessions only as digests.
- There is no password reset.
- Per user: 3 new rooms per 10 minutes, 15 songs per 5 minutes.
- Login attempts: 10 per 15 minutes per account and address, 30 per address.
- Sign-ups: 5 per hour per address.
- If the server can't tell visitors' addresses, the per-address limits are skipped, and the
  per-account login limit is shared by everyone trying that account.

## Good to know

- Rooms and playlists survive server restarts. The current song starts again from the beginning
  after a restart. Rooms close when the host chooses to close them, or after 10 minutes with no
  connected listeners. A brief disconnect does not close the room.
- The player has no YouTube controls and ignores clicks. Volume and mute only affect you.
- Some videos cannot be embedded. Ads, if YouTube shows them, can't be skipped from the player;
  you catch up with the room afterwards.
- Song lengths are reported by listeners' browsers (the host's wins). This keeps the app free of
  API keys, but it is not tamper-proof when the host is away.

## Test

```
npm test
```
