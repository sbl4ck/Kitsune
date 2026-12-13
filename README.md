![logo.png](logo.png)

# Kitsune

Watch your favourite anime anywhere, anytime. No ads, no popups.

Kitsune is a modern, open-source anime streaming web application built with [Next.js](https://nextjs.org/), [Tailwind CSS](https://tailwindcss.com/), and [shadcn/ui](https://ui.shadcn.com/).

---

## Features

- **Ad-Free Experience**: No popups, redirects, or third-party ads.
- **PWA Ready**: Installable as a Progressive Web App on mobile and desktop.
- **Rich Anime Discovery**: Explore trending, popular, seasonal anime, search suggestions, and filters powered by AniList.
- **Advanced Player**: Integrated ArtPlayer with custom HLS playback, audio/subtitles selector, and auto-skip for intro/outro.
- **User Profiles & Sync**: Bookmarks and watch progress tracking powered by [PocketBase](https://pocketbase.io).
- **Kitsune Companion**: Lightweight optional desktop helper to bypass ISP restrictions and CORS blocking.
- **Resume & Watched Tracking**: Every episode remembers where you stopped and whether you finished it, synced through PocketBase (with an on-device fallback for guests).
- **Android TV App**: Native APK with remote (D-pad) navigation and hardware-accelerated ExoPlayer playback.

---

## Prerequisites

- **Node.js**: `v20.x` or later (Node 20+ recommended)
- **PocketBase**: For user authentication, bookmarks, and watch history
- **(Optional) Redis**: For faster caching of AniList metadata and video manifests (in-memory cache is used if omitted)
- **(Optional) Go**: `1.22+` if you want to run or build the Kitsune Companion from source

---

## Environment Variables

Copy the example environment file:

```bash
cp .env.example .env
```

| Variable                      | Required | Default                  | Description                                             |
| ----------------------------- | -------- | ------------------------ | ------------------------------------------------------- |
| `NEXT_PUBLIC_POCKETBASE_URL`  | Yes      | `http://localhost:8090`  | PocketBase instance URL                                 |
| `REDIS_URL`                   | No       | _None_                   | Redis connection string (e.g. `redis://localhost:6379`) |
| `NEXT_PUBLIC_LOCAL_PROXY_URL` | No       | `http://127.0.0.1:43210` | URL of the local Kitsune Companion                      |
| `DOMAIN_URL`                  | No       | `localhost:3000`         | Host domain for OpenGraph cards                         |

---

## Running Locally

1. **Clone the repository**:

   ```bash
   git clone https://github.com/dovakiin0/Kitsune.git
   cd Kitsune
   ```

2. **Install dependencies**:

   ```bash
   npm install
   ```

3. **Configure environment**:

   ```bash
   cp .env.example .env
   ```

4. **Start the development server**:
   ```bash
   npm run dev
   ```

Open [http://localhost:3000](http://localhost:3000) in your browser.

---

## PocketBase Setup

Kitsune uses PocketBase to manage users, authentication, bookmarks, and watch history.

1. Download and run [PocketBase](https://pocketbase.io/docs/):
   ```bash
   ./pocketbase serve --http="0.0.0.0:8090"
   ```
2. Open the Admin UI at `http://localhost:8090/_/` and create your superadmin account.
3. In the PocketBase dashboard, navigate to **Settings > Import Collections**.
4. Import the schema file located in [docs/pb.json](docs/pb.json).
5. (Optional) Under **Settings > Auth Providers**, configure OAuth2 providers (Discord) if desired.

### Watch progress (resume + watched episodes)

Resume points and watched episodes are stored in the `watch_progress` collection: one row per user, anime and episode, holding the position, the duration and a `completed` flag. A unique index on (`user`, `animeId`, `episodeNumber`) prevents duplicates, and the API rules only let users read and write their own rows.

**Existing installs** need to add the collection. Use either option:

- Re-import [docs/pb.json](docs/pb.json) under **Settings > Import Collections** (merge; existing collections are kept), or
- Copy [docs/pb_migrations/1765000000_created_watch_progress.js](docs/pb_migrations/1765000000_created_watch_progress.js) into your PocketBase `pb_migrations/` folder and restart PocketBase.

How it behaves:

- While playing, the position is saved every 10 s, and immediately on pause, seek, episode end, tab hide or app exit.
- Opening an episode resumes from the saved position, unless you were less than 10 s in or within the last 30 s.
- An episode counts as **watched** at 90 % and stays watched if you rewatch it. The playlist shows a check mark and a progress bar per episode.
- **Continue Watching** on the home page and the details-page button resume an unfinished episode, or move on to the next one after a finished episode.
- Guests get the same behaviour from local storage. The legacy `bookmarks.watchHistory` relation is still updated (at low frequency), so profile heatmaps and activity keep working.

---

## Kitsune Companion

The **Kitsune Companion** is an optional desktop utility that runs locally on your computer (`http://127.0.0.1:43210`). It routes video streams directly from your personal IP address, bypassing ISP blocks, Cloudflare challenges, and browser CORS limitations.

The web app automatically detects when Companion is running.

### Option A: Run from Source

Requires [Go](https://go.dev/dl/) installed:

```bash
cd companion
go run .
```

To build a standalone executable:

```bash
cd companion
go build -o kitsune-companion .
./kitsune-companion
```

### Option B: Download Prebuilt Binary

Download the precompiled binary for Windows, macOS, or Linux from the [GitHub Releases](https://github.com/dovakiin0/Kitsune/releases/latest) page and run it. It runs in the system tray and includes a local web UI at `http://127.0.0.1:43210/ui`.

---

## Android TV App

The `android/` folder contains **Kitsune TV**, a native Android TV app (minimum Android 6.0). It hosts your Kitsune web app and adds what a browser can't do well on a TV:

- **D-pad navigation**: the web UI switches to TV mode, with focus rings, remote-friendly navigation and no heavy blur or ambilight effects.
- **Native playback**: episodes play in Media3/ExoPlayer with hardware decoding. It handles HLS and MP4 streams, subtitles (VTT/SRT/ASS), skipping or auto-skipping intros and outros, ±10 s seeking with left/right, and a **Next episode** button.
- **Synced progress**: the native player reports its position back to the web app, which saves it to PocketBase. Resume points carry over between TV, desktop and mobile.

### Remote controls

- **Arrows** move between items row by row. Rows scroll to follow focus, and Back returns focus to the item you opened.
- **OK** opens the focused item. On a text field, OK opens the keyboard and Back closes it.
- **Back** closes menus and dialogs first, then goes back a page. Press it twice on the home page to exit.
- **Menu (☰)** opens the app settings: the server address and **Check for updates**.
- **In the player:** OK pauses or resumes, and Left/Right seek 10 s. Hold them to seek faster (30 s, then 60 s steps). Up/Down show the controls.

### Get the APK

- **From your Kitsune server** (easiest on Fire TV): the Docker image ships the APK. Open `http://<server-ip>:3000/tv` for a download page, or type `http://<server-ip>:3000/apk` into the **Downloader** app to download and install it directly. To serve a newer APK without rebuilding the image, uncomment the `tv-apk` volume in `docker-compose.yml` and put the `.apk` in `./tv-apk`. The newest APK (by the version in its file name) in that folder, the image or the GitHub branch wins; see [Updates](#updates). The bundled copy lives in `tv/` in this repo.
- **CI build**: every push that touches `android/` runs the **Android TV APK** workflow. Download the `kitsune-tv-apk` artifact from the workflow run. Pushing a `tv-v*` tag (e.g. `tv-v1.0.0`) also attaches the APKs to a GitHub release.
- **Local build** (needs JDK 17 and the Android SDK):

  ```bash
  cd android
  ./gradlew assembleRelease -PkitsuneUrl=https://your-kitsune-host
  # -> app/build/outputs/apk/release/app-release.apk
  ```

  `kitsuneUrl` is optional. Without it, the app asks for your server address on first launch (press **Menu** on the remote to change it later). The default can also be set for CI through the `KITSUNE_TV_URL` repository variable, or the workflow's manual-run input.

### Install on the TV

**Fire TV, no computer needed:**

1. Settings → My Fire TV → Developer options: turn on **Apps from Unknown Sources**. On newer models this is **Install unknown apps**, then allow **Downloader**. If Developer options is hidden, open Settings → My Fire TV → About and press OK on the device name 7 times.
2. Install **Downloader** (by AFTVnews) from the Amazon Appstore.
3. In Downloader, type `http://<server-ip>:3000/apk` and choose **Install**.
4. Open Kitsune and enter `http://<server-ip>:3000` as the server.

**With adb:** enable *Developer options → USB/Network debugging* (or "Install unknown apps") on the TV, then:

```bash
adb connect <tv-ip>:5555
adb install kitsune-tv-<version>.apk
```

### Updates

From version 1.2.0 the app updates itself from your Kitsune server. When it starts, and every few hours after that, it asks the server's `/apk/version` for the newest version. If that version is newer, it offers **Update** or **Later** (Later waits a day). You can also check from **Menu → Check for updates**. The first time, Android asks you to allow Kitsune to install apps. On Fire TV that's Settings → My Fire TV → Developer options → Install unknown apps → Kitsune.

The server offers the newest APK it finds in the image's `tv/` folder, in the `./tv-apk` volume, or on GitHub. With `KITSUNE_APK_GITHUB=owner/repo@branch` (set in `docker-compose.yml`), the server checks that branch's `tv/latest.json` every 5 minutes. A new APK committed there reaches the TVs without redeploying the server.

To publish a new version:

1. Raise `versionName`/`versionCode` in `android/app/build.gradle.kts` and build the release APK.
2. Copy it to `tv/kitsune-tv-<version>.apk` and delete the old one.
3. Run `npm run tv:manifest` and commit `tv/`. `npm run test:unit` checks that `tv/latest.json` matches the APK.

Updates must be signed with the **same key** as the installed app; otherwise Android refuses them. Use your own keystore (below) so builds from any machine or CI keep the same key.

### Release signing (optional)

Without a keystore, the release APK is signed with the debug key; that's fine for sideloading. To sign with your own key, add these repository secrets: `KITSUNE_KEYSTORE_BASE64` (`base64 -w0 release.jks`), `KITSUNE_KEYSTORE_PASSWORD`, `KITSUNE_KEY_ALIAS` and `KITSUNE_KEY_PASSWORD`. For local builds, use an `android/keystore.properties` file with `storeFile`, `storePassword`, `keyAlias` and `keyPassword`.

> The TV app needs a reachable Kitsune server (the Next.js app from this repo, e.g. the Docker image below). Plain-HTTP LAN addresses such as `http://192.168.1.20:3000` are supported.
>
> To preview TV mode in a desktop browser, open the site with `?tv=1`; `?tv=0` turns it off.

---

## Docker Setup

### Option 1: Docker Compose (Recommended)

Start Kitsune with an accompanying Redis instance:

```bash
docker compose up -d --build
```

Access the app at `http://localhost:3000`.

The compose file builds from the latest commit of a branch on GitHub
(`https://github.com/sbl4ck/Kitsune.git`, branch from `KITSUNE_BRANCH`), not
from your local checkout, and rebuilds on every `docker compose up`. The repo
is public, so the clone needs no SSH key or token, and this works the same
under Dockge or Portainer.

Set these in a `.env` file next to `docker-compose.yml` (they are baked into
the browser bundle at build time):

```bash
KITSUNE_BRANCH=claude/focused-albattani-rikkml
NEXT_PUBLIC_POCKETBASE_URL=http://<server-ip>:8090
```

To build your local checkout instead, change `build.context` to `.`.

### Option 2: Dockerfile Build

1. **Build the container image**:

   ```bash
   docker build -t kitsune .
   ```

2. **Run the container**:
   ```bash
   docker run -p 3000:3000 \
     -e NEXT_PUBLIC_POCKETBASE_URL="http://host.docker.internal:8090" \
     kitsune
   ```

---

## Contributing

1. Fork the repo
2. Create your feature branch (`git checkout -b feat/my-feature`)
3. Commit your changes (`git commit -m "feat: add feature"`)
4. Push to the branch (`git push origin feat/my-feature`)
5. Open a Pull Request

---

## Community & Support

- Discord: [https://discord.gg/6yAJ3XDHTt](https://discord.gg/6yAJ3XDHTt)
