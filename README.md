<p align="center">
  <img src="frontend/jukebob_logo.png" alt="JukeBoBs Logo" width="200"/>
</p>

<h1 align="center">🎵 JukeBoBs AI</h1>

<p align="center">
  <strong>The Ultimate Party Entertainment Platform</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Python-3.12+-blue?style=for-the-badge&logo=python" alt="Python"/>
  <img src="https://img.shields.io/badge/FastAPI-0.128+-green?style=for-the-badge&logo=fastapi" alt="FastAPI"/>
  <img src="https://img.shields.io/badge/Flutter-3.x-02569B?style=for-the-badge&logo=flutter" alt="Flutter"/>
  <img src="https://img.shields.io/badge/License-MIT-yellow?style=for-the-badge" alt="License"/>
</p>

<p align="center">
  <a href="#-features">Features</a> •
  <a href="#-quick-start">Quick Start</a> •
  <a href="#-architecture">Architecture</a> •
  <a href="#-api-reference">API</a> •
  <a href="#-mobile-app">Mobile App</a>
</p>

---

## ✨ Features

| Feature | Description |
|---------|-------------|
| 🎵 **Smart Jukebox** | Crowd-controlled music with VIP/Regular queue system and real-time tipping |
| 🎸 **JAM Studio** | Record a chord progression → detects tempo, key, chords, genre & feel → generates a drum/bass/keys loop to jam over |
| 🎧 **AI DJ Studio** | Dual turntable mixing interface with auto-crossfade |
| 💰 **Payment System** | Tip-based monetization with 5% platform fee |
| 📱 **Cross-Platform** | Web + Flutter mobile apps for iOS, Android, and Desktop |

---

## 🚀 Quick Start

### Prerequisites

- **Python 3.11+** (3.12 recommended)
- **Node.js** (optional, for advanced frontend development)
- **Flutter SDK** (optional, for mobile app development)

### Installation

```bash
# 1. Clone the repository
git clone https://github.com/yourusername/JukeBoB_AI.git
cd JukeBoB_AI

# 2. Create virtual environment
python -m venv .venv

# 3. Activate virtual environment
# Windows PowerShell:
.\.venv\Scripts\Activate.ps1
# macOS/Linux:
source .venv/bin/activate

# 4. Install dependencies
pip install -r requirements.txt
```

### Configuration

Copy `.env.example` to `.env` and adjust as needed. In particular, set a strong
`ADMIN_PASSWORD` and restrict `ALLOWED_ORIGINS` before deploying.

### Running the Application

JukeBoBs runs on Cloudflare: one Worker serves the website, the app and the API
(`wrangler.jsonc`, code in `worker/`). Accounts, coins, parties and the song catalogue live
in the D1 database `jukebob`; each live party is a `PartyRoom` Durable Object, and each song
JukeBoBs has learned is a `SongPrint` Durable Object. Every merge to `main` deploys through
Workers Builds.

Run the same thing on your computer (a local database and party rooms, nothing touches the live site):

```bash
npx wrangler dev --port 8080
```

The older Python server in `backend/` serves the same API and can still be run with
`cd backend && python -m uvicorn main:app --reload --port 8080`, but it is not what the live site uses.

### Access Points

| Page | URL |
|------|-----|
| 🌐 **Website** (graffiti home, FAQ, about, legal) | http://localhost:8080/ |
| 📱 **App** (sign up, home, Jukebox, JAM, AI DJ, WTPT) | http://localhost:8080/app.html |
| 🔌 **Platform API** | http://localhost:8080/api/v1/config |
| 📚 **API Docs (Swagger)** | http://localhost:8080/docs |

On a phone on the same Wi-Fi, open `http://<your-computer-ip>:8080/`. On iPhone, Share → Add to Home Screen installs the app.

### Turning features on

Everything runs without keys. Each key switches on one feature. On Cloudflare, add them in the Worker's **Settings → Variables and secrets** (keep the client secrets as secrets); locally, put them in `.dev.vars`:

| Feature | Keys | Without them |
|---------|------|--------------|
| Google sign-in | `GOOGLE_CLIENT_ID` | Party Pass sign-up only |
| YouTube Music search | `YOUTUBE_API_KEY` (a server key: nobody links an account) | Song search says it isn't set up |
| Spotify search | `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` | YouTube only |
| Admin portal | `ADMIN_EMAILS` | No one sees the admin menu |
| Join links and QR codes | `PUBLIC_BASE_URL` | Uses the address in the browser |
| Buying coins (Razorpay) | `RAZORPAY_MODE` (`test` or `live`), and for that mode `RAZORPAY_TEST_KEY_ID`, `RAZORPAY_TEST_KEY_SECRET`, `RAZORPAY_TEST_WEBHOOK_SECRET` (or the `RAZORPAY_LIVE_` ones). Setup and the switch to live: [docs/PAYMENTS.md](docs/PAYMENTS.md) | The wallet says buying coins opens soon |

Payments, payouts and ticket booking stay off until a payment gateway is connected.

### Song recognition (JukeBoBs' own fingerprint)

Song recognition is built in and uses no paid service (`frontend/fingerprint.js`, `worker/party.js`, `worker/prints.js`):

- **On the phone.** The microphone is turned into short codes: pairs of loud points in the
  sound, with the time gap between them. Only the codes are sent, never the audio.
- **Songs learn at parties.** While a host plays a song with listening on, the codes are kept.
  A new song's fingerprint waits for an admin, with checks: how many different hosts'
  recordings line up, the length against the song, how much music the phone heard, and
  whether it sounds like a song JukeBoBs already knows. A party a JukeBoBs staff member hosts
  teaches songs straight away. Once approved, later recordings that line up are added on their
  own. JukeBoBs never plays or downloads songs.
- **Every song is JukeBoBs' own record.** A party's song is looked up by JukeBoBs itself on
  YouTube (and Spotify when its keys are set). The link, title and length are saved in the
  `songs` table. The pick goes to the official upload ("Artist - Topic", VEVO, official
  audio/video) of the right length. Covers, live takes, remixes, slowed/8D edits and lyric
  videos are passed over unless asked for. A host's device never supplies the link.
- **Charging.** A bid is charged only for the song it was made on.
  - If JukeBoBs knows the song, the party room must have heard 30 seconds of it, and no other song JukeBoBs knows may sound stronger in those seconds (music from next door, or the wrong song marked). Otherwise the bid isn't charged.
  - If not yet, the host must have had it marked as playing for 30 seconds by the server's clock.
  - If the room hears a different known song, the bid isn't charged.
- **Name that song** (Jukebox tab). 18 seconds of the room are matched against every song
  JukeBoBs has learned.

Engine tests on synthetic songs in noisy, echoey rooms: `node --test worker/test/fingerprint.test.mjs`.

### The song corpus

Anyone signed in registers songs at `/songs.html`. JukeBoBs looks up the details itself, and an
admin (an address in `ADMIN_EMAILS`) checks every registration and every new fingerprint
there. The admin guide, covering the daily review, building the corpus with listening
sessions, the limits and how it scales, is [docs/CORPUS.md](docs/CORPUS.md). The code is in
`worker/corpus.js` and `worker/prints.js`.

### Tests

The API tests run against a local Worker with an empty database (see the top of the file for the exact command):

```bash
npx wrangler dev --port 8787 --local --persist-to .wrangler/test-state --var GOOGLE_CLIENT_ID:test-client.apps.googleusercontent.com --var GOOGLE_TOKENINFO_URL:http://127.0.0.1:8798/tokeninfo --var YOUTUBE_API_KEY:test --var YOUTUBE_API_BASE:http://127.0.0.1:8798/youtube/v3 --var FP_HOST_SECONDS:1 --var FP_GRACE_MS:300 --var ADMIN_EMAILS:staff@gmail.test --var RAZORPAY_API_BASE:http://127.0.0.1:8798/razorpay --var RAZORPAY_TEST_KEY_ID:rzp_test_jb --var RAZORPAY_TEST_KEY_SECRET:test-secret --var RAZORPAY_TEST_WEBHOOK_SECRET:hook-secret
node --test --test-concurrency=1 worker/test/api.test.mjs
```

---------|-----|
| 🖥️ **Frontend** | http://localhost:8080 |
| 🔌 **Backend API** | http://localhost:5000 |
| 📚 **API Docs (Swagger)** | http://localhost:5000/docs |
| 📖 **API Docs (ReDoc)** | http://localhost:5000/redoc |

---

## 🏗️ Architecture

```
JukeBoB_AI/
├── 📂 backend/                 # FastAPI Python Backend
│   ├── main.py                 # Main API server (50+ endpoints)
│   ├── ai_dj.py                # AI DJ agent logic
│   ├── admin.py                # Admin panel functionality
│   ├── tracker.py              # Analytics tracking
│   └── wtpt.py                 # Additional utilities
│
├── 📂 frontend/                # Web Frontend
│   ├── index.html              # Main application UI
│   ├── landing.html            # Landing page
│   ├── admin.html              # Admin dashboard
│   ├── app.js                  # Core JavaScript logic
│   ├── styles.css              # Theme-based styling
│   └── *.html                  # Additional pages (about, privacy, etc.)
│
├── 📂 flutter_app/             # Cross-Platform Mobile App
│   ├── lib/
│   │   ├── main.dart           # App entry point
│   │   ├── config.dart         # API configuration
│   │   ├── styles.dart         # Theme definitions
│   │   └── screens/            # UI screens
│   ├── android/                # Android platform files
│   ├── ios/                    # iOS platform files
│   └── web/                    # Web platform files
│
├── 📂 attached_assets/         # Static assets and media
├── 📄 pyproject.toml           # Python project configuration
├── 📄 uv.lock                  # UV package lock file
└── 📄 README.md                # This file
```

---

## 🎵 Core Modules

### 1. Jukebox System

The heart of JukeBoBs - a crowd-controlled music queue with monetization.

**Flow:**
```
Guest Request → Tip Amount Check → Queue Assignment → DJ Plays → Tip Released
                     │
                     ├── ₹10+ → VIP Queue (Priority)
                     └── < ₹10 → Regular Queue
```

**Key Features:**
- 🎫 Session-based parties with QR code joining
- 💵 VIP priority queue for higher tippers
- 🔐 Password-protected sessions
- 📊 Real-time stats and analytics
- 💸 5% platform fee on payouts

### 2. JAM Studio

Play 10–30 s of a chord progression (guitar, keys, ukulele…) into the mic, upload a recording, or try a built-in demo riff. JAM then:

| Step | How |
|------|-----|
| 🥁 Tempo & beat grid | Noise-floor-aware spectral-flux onsets → autocorrelation with a tempo prior; beat phase locked to low-frequency (downstroke/bass) onsets |
| 🎼 Chords & key | Peak-picked chromagram per beat, matched against major/minor/7/m7/maj7 templates with a bass-note bonus; repeating loop found by consensus across repetitions (up to 12 bars, e.g. 12-bar blues); key via Krumhansl–Schmuckler profiles; Roman numerals shown |
| 🎨 Genre & feel | Each genre scores the riff on tempo, swing (read from how hits fall between beats, whatever the phase), how long notes ring, how busy the strumming is, how bright and gritty it sounds, power chords, 7th-chord colours and progression shape (I–V–vi–IV, ii–V–I, 12-bar blues). A riff is also tried at half, double and 3:4 time, so one felt in half time can still be jazz. Pop, Rock, Lo-fi Hip-hop, House, Funk, Reggae, Blues Shuffle, Jazz and Ballad |
| 🔁 Beat loop | Drums, bass (incl. walking bass) and keys following your progression. Bass and keys are modelled instruments: electric, upright, 808 sub or synth bass; grand piano, electric piano, organ, clean or crunch guitar, pad or synth stab. Each genre has its own sound and you can pick any tone (tap one to hear it). Change style, mix and variations live; export as WAV |

All analysis and synthesis run in the browser (`frontend/jam-engine.js`) — audio never leaves the device. Microphone capture needs HTTPS or `localhost`; otherwise upload a file. Genre detection is heuristic, so the style can be changed with one tap.

> The Games section was removed from the web app. The `/api/games/*` endpoints remain because the Flutter app (`flutter_app/lib/screens/games_screen.dart`) still uses them.

### 3. AI DJ Studio

Two decks that read each track's tempo, beat grid and key, then beat-match and mix them.

- 🎵 **30 royalty-free tracks** built in (credits and licences in [docs/MUSIC.md](docs/MUSIC.md))
- ➕ **Add your own songs** from the phone or computer: they are decoded, analysed and squeezed to Opus in the browser tab only, never uploaded or stored, and gone when the tab closes
- 🔄 Sync, crossfader, hot cues, loops and scratching
- 🤖 Auto-mix picks the next track by tempo and key and mixes it in on the beat
- The AI DJ never calls YouTube: the YouTube API is only used in the Jukebox to look up song details

---

## 🔌 API Reference

### Session Management

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/sessions/create` | Create new jukebox session |
| `GET` | `/api/sessions/{id}` | Get session details |
| `POST` | `/api/sessions/{id}/join` | Join session with password |
| `POST` | `/api/sessions/{id}/resume` | Resume existing session |

### Song Requests

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/requests/submit` | Submit song request with tip |
| `GET` | `/api/requests/{session_id}` | Get queue (VIP + Regular) |
| `POST` | `/api/requests/{id}/complete` | Mark song as played (host token required) |
| `POST` | `/api/requests/{id}/skip` | Skip song / refund tip (host token required) |
| `POST` | `/api/requests/vote` | Vote 🔥 for a queued song (one vote per `voter_name`; votes order the crowd lane) |
| `POST` | `/api/requests/boost` | Add a tip to any queued song (can promote it to the VIP lane) |
| `POST` | `/api/requests/tip` | Add tip to existing request (wallet-based) |
| `POST` | `/api/sessions/{id}/react` | Live emoji reaction to the current song; drives the hype meter |
| `GET` | `/api/sessions/{id}/stats` | Now playing, hype, top tippers/requesters, earnings & escrow |

> The queue holds up to 10 songs. Requesting a song that's already queued merges into it (adds your vote and tip) and doesn't count towards the limit. Tips are held in escrow until the host plays the song, then become payable at checkout; skipped songs are refunded. The session QR code links to `/?join=<CODE>`, which opens the join form pre-filled.

### Games

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/games/create` | Create game room |
| `POST` | `/api/games/join/{code}` | Join game with password |
| `GET` | `/api/games/{code}` | Get game state |
| `POST` | `/api/games/move` | Make a game move |
| `POST` | `/api/games/emoji` | Send emoji reaction |
| `POST` | `/api/games/restart` | Request game restart |

### AI DJ

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/dj/{session_id}/enable` | Enable AI DJ mode |
| `GET` | `/api/dj/{session_id}/playlist` | Get DJ playlist |
| `POST` | `/api/dj/{session_id}/next` | Play next track |

### Payments

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/checkout/process` | Process tip payout (UPI/GPay; host token required) |
| `GET` | `/api/transactions/{id}` | Get transaction details |
| `GET` | `/api/app/revenue` | Get platform revenue stats |

### WebSocket

| Endpoint | Description |
|----------|-------------|
| `WS /ws/{session_id}` | Real-time session updates |

---

## 📱 Mobile App

The Flutter app provides native mobile experience for iOS and Android.

### Setup

```bash
cd flutter_app
flutter pub get
flutter run
```

### Configuration

Update `lib/config.dart` with your backend URL:

```dart
class Config {
  static const String apiBaseUrl = 'http://YOUR_SERVER:5000';
}
```

### Build for Production

```bash
# Android
flutter build apk --release

# iOS
flutter build ios --release

# Web
flutter build web --release
```

---

## 🎨 Theming

JukeBoBs features distinct visual themes for each section:

| Section | Theme | Primary Colors |
|---------|-------|----------------|
| 🎵 Jukebox | Dark Neon | Deep purple, Neon pink/cyan |
| 🎸 JAM | Aurora | Hot pink / violet / amber gradients, glass panels |
| 🎧 AI DJ | Tech | Sleek black, Futuristic blue |

---

## 💰 Monetization

| Revenue Stream | Details |
|----------------|---------|
| Platform Fee | 5% on all artist payouts |
| VIP Threshold | ₹10+ for priority queue |
| Payment Methods | UPI, GPay (simulated) |

---

## 🔐 Security

- ✅ SHA-256 password hashing
- ✅ Token-based authorization for host-only actions (complete/skip/checkout)
- ✅ Per-player tokens prevent game-move impersonation
- ✅ Server-side output escaping + client-side escaping (`esc`) on all rendered user input (XSS)
- ✅ Configurable CORS origins (no wildcard-with-credentials)
- ✅ Admin credentials read from environment, sessions expire after a TTL
- ✅ No plain-text password storage; password hashes and host tokens never leave the server

---

## 🔧 Environment Variables

Create a `.env` file in the root directory:

```env
# Server Configuration
REPLIT_DEV_DOMAIN=localhost:5000

# Database (optional - uses in-memory by default)
SUPABASE_URL=your_supabase_url
SUPABASE_KEY=your_supabase_key

# Payments (optional - simulated by default)
STRIPE_SECRET_KEY=your_stripe_key
```

---

## 📚 Documentation

| Document | Description |
|----------|-------------|
| [USER_WALKTHROUGH.md](USER_WALKTHROUGH.md) | Detailed user guide |
| [technical_drawings.html](technical_drawings.html) | Architecture diagrams |
| [JukeBoB_Legal_Walkthrough.html](JukeBoB_Legal_Walkthrough.html) | Legal documentation |

---

## 🚀 Deployment

### Replit (Recommended)

Click the **Deploy** button in Replit to get a live URL instantly.

### Docker

```bash
docker build -t jukebob-ai .
docker run -p 5000:5000 jukebob-ai
```

### Manual Deployment

1. Set up a server with Python 3.11+
2. Install dependencies: `pip install -r requirements.txt`
3. Run with production server: `uvicorn backend.main:app --host 0.0.0.0 --port 5000`

---

## 🔜 Roadmap

- [ ] 🗄️ Supabase database integration
- [ ] 💳 Live Stripe/Razorpay payment processing
- [ ] 🎸 JAM: record your own take over the generated loop
- [ ] 🎵 Advanced AI DJ with beat matching
- [ ] 🏢 Multi-room venue support
- [ ] 👤 User authentication & profiles
- [ ] 📊 Analytics dashboard
- [ ] 🌐 Social sharing features

---

## ⚠️ Known Limitations

| Limitation | Workaround |
|------------|------------|
| JSON-file persistence | Survives restarts; migrate to Supabase/Postgres for scale |
| Simulated payments | Integrate real payment gateway for production |
| Basic AI crossfade | No beat matching (yet) |
| Single instance | No horizontal scaling support |

---

## 🤝 Contributing

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/AmazingFeature`)
3. Commit your changes (`git commit -m 'Add some AmazingFeature'`)
4. Push to the branch (`git push origin feature/AmazingFeature`)
5. Open a Pull Request

---

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

---

## 🙏 Acknowledgments

- Built with ❤️ using FastAPI and Flutter
- Icons from various open-source projects
- Inspired by modern party entertainment needs

---

<p align="center">
  <strong>🎉 Happy Partying with JukeBoBs! 🎉</strong>
</p>

<p align="center">
  <em>Version 1.0 • January 2025</em>
</p>
