# The JukeBoBs song corpus: admin guide

The corpus is every song JukeBoBs knows. A song has two parts, and an admin checks both:

| Part | What it is | Where it comes from |
|---|---|---|
| **Details** | Title, artist, length, the YouTube Music link, the Spotify link | JukeBoBs looks them up itself on YouTube and Spotify, through their official APIs |
| **Fingerprint** | Short codes describing how the song sounds | Learned by ear at parties: the host's phone hears the song from the speakers |

JukeBoBs never plays songs, never downloads audio and never takes audio from YouTube or
Spotify. It only reads the details from their official APIs. The sound is learned from the
room, the same way the app later recognises it. Phones send codes, never recordings, and the
codes can't be turned back into sound.

## Who adds songs

- **Anyone signed in** (a host or someone in the crowd) can register a song's details at
  `/songs.html`. They pick it from a search or type its title and artist. The limit is 20
  songs a day per person. Asking for a song that is already waiting doesn't add a new item:
  it adds one to that item's "people asked" count, so the queue shows demand.
- **Every host** teaches fingerprints without doing anything extra. When a song plays for at
  least 30 s with listening on, the recording ("take") goes to that song.
- **The JukeBoBs team** does both, and its work skips the queue when the checks pass: a staff
  member's registration is approved straight away, and so is a take from a party a staff
  member hosted.

Everything else waits for an admin.

## Becoming an admin

1. In the Cloudflare dashboard, open Workers → jukebob-ai → Settings → Variables and secrets.
   Set `ADMIN_EMAILS` to the team's Google addresses, separated by commas.
2. Sign in to JukeBoBs with Google using one of those addresses. You can also connect Google
   to an existing Party Pass from the profile screen.
3. Open `/songs.html`. Admins see a **Corpus admin** section below their own songs.

## The daily routine (10 minutes)

Open **Review queue**. Each item has a verdict chip: **Looks good**, **Have a look** or
**Problem**, worked out from its checks. Good items come first, and the most-asked songs come
first within each verdict.

1. Skim the items marked good, then press **Approve all marked good**.
2. Open each "Have a look" item and decide using the checks below.
3. Turn down anything wrong, and always give a reason: the person who sent it sees it in
   **Your songs**.

### Song details items

| Check | What to do |
|---|---|
| From the artist's official channel (Topic) or an official upload (VEVO, "Official Audio/Video") | This is what you want. |
| Not from an official channel | Search YouTube Music for the official upload. If you find it, use **Fix details** and paste its link: JukeBoBs moves the song and its asks to that video and turns the old one down. |
| Title says: live, cover, remix, lyrics, slowed... | It's probably not the studio song. Replace it with the official upload, or turn it down. If it really is a famous live version people ask for, approve it. |
| Same title and artist as another song | It's a duplicate. Turn it down with the reason "Already in JukeBoBs". |
| Length is unusual (under 1 minute or over 15) | It's probably a short clip, a full album or a mix. Turn it down. |
| YouTube title differs from the stored title | JukeBoBs removed "(Official Video)" and similar from the title. Use **Fix details** if the result is wrong. |

### Fingerprint items

| Check | What to do |
|---|---|
| 2 or more different hosts' recordings line up | Strong. Two parties heard the same sound for the same song, so approve it. |
| Only one host so far | Approve it if you trust that host or the song is clearly right. Otherwise wait: the item updates itself when another party plays the song. |
| Longer than the song | The host left the song marked while something else played. Turn it down. |
| Few codes a second | The phone was too far from the speaker, or the room was too loud. Turn it down. |
| Sounds like another song JukeBoBs already knows | The host marked the wrong song. Turn it down and name the song it really was. |

Once a fingerprint is approved, every later recording of that song that lines up with it is
added automatically. A recording that doesn't line up is dropped and counted as "differs" on
the song. If a song's "differs" count keeps rising, check its print.

**Removing a print.** If JukeBoBs keeps naming a song wrongly, open **Corpus**, find the song
and press **Remove print**. The song keeps its details and learns again the next time it
plays.

## Building the corpus from zero

### Step 1: Fill the wanted list
Open **Bulk add** and paste the songs parties will play, one per line, as `Artist - Title` or
as a YouTube link. Good sources are your city's chart lists, the songs guests requested
(**Overview → Wanted**), and what hosts registered. Staff registrations that pass their checks
are registered straight away; the rest go to the queue.

Mind the YouTube quota: 10,000 units a day on the free tier. A typed title costs about 100
units (a search), so about 95 titles a day. A link costs about 1 unit, so prefer links when
pasting many songs.

### Step 2: Run listening sessions
This is the team's "background fingerprinting", and the fastest way to make songs known.

1. Sign in as a staff member and host a party (any title, for example "Listening session").
2. Put the phone 1 to 2 m from a good speaker, in a quiet room. Turn listening on.
3. Play songs from **Overview → Wanted**, one after another, from your own licensed player
   (your own music app or files you own). For each song, start it in the party queue first,
   so the party knows which song is playing, then play it for at least 45 s. The whole song
   is better.
4. End the party when you're done. Each take passes its checks and becomes a print at once:
   about 20 songs an hour.

Don't let one song run into the next while it is still marked. Mark the next song when it
starts.

### Step 3: Let the parties do the rest
Every party with listening on adds takes. New songs show up in the queue on their own, with
"N hosts agree". Approve them in the daily routine.

### Step 4: Keep it clean
- Each week, sort **Corpus** by "Known" and spot-check a few prints in the app (Jukebox → AI
  song ID).
- Watch for songs whose prints keep getting "differs".
- Answer turned-down registrations quickly. People learn what to send from your reasons.

## Numbers and limits (Cloudflare free plan)

| Resource | Free limit | What it means for the corpus |
|---|---|---|
| D1 rows written | 100,000 a day | Each newly learned song writes about 2,000–2,500 index rows, so about 40 new prints a day. A take added to a known song rewrites its index only when the print has grown by a quarter. |
| D1 storage | 5 GB | About 100 KB of index per song, so tens of thousands of songs. |
| Worker CPU | 10 ms a request | Learning a song and "name that song" take longer than this on busy days. |
| YouTube Data API | 10,000 units a day | About 95 typed registrations, or thousands of links. |

Before launch, move to **Workers Paid** ($5 a month). It lifts the CPU limit and includes far
more D1 reads and writes. The live numbers are on **Overview**: index rows, and index rows per
song.

## Growing toward Shazam scale

| Stage | Songs | What changes |
|---|---|---|
| 1. Now | up to ~10k | Today's setup: one D1 index, one SongPrint object per song, admin review. |
| 2. Growing | 10k–100k | Workers Paid; split `fp_index` across several D1 databases by code; reindex through Cloudflare Queues instead of inline; cache popular songs' indexes. |
| 3. Big | 1M+ | A dedicated index service (an in-memory index on a few servers); a reviewer team with roles; label and distributor deals that supply reference audio under licence, which is how the big services cover every release on the day it comes out. |

The engine (`frontend/fingerprint.js`) stays the same at every stage. Only where the index
lives changes.

## What makes JukeBoBs rich in data

Shazam knows what people *wonder about*. JukeBoBs knows what people *actually play and pay
for* at parties:

- songs played to at least 30 s, by city, venue type, day and hour (the played list comes from
  what the AI hears, so it is real);
- what crowds request and bid on, and what wins;
- songs people asked for that JukeBoBs didn't know yet (the wanted list and the asks count);
- which versions of a song are actually played (studio, remix, live).

Rules for using it:

- **Consent and purpose.** India's Digital Personal Data Protection Act, 2023 applies. Tell
  people in the Privacy Policy what is collected and why, and use it only for those purposes.
- **Aggregate before sharing.** Share only city-level and song-level counts, never an
  individual's history. "Not feeling it" reactions stay private to the host, and are never
  shown to anyone else or sold per person.
- **Codes, not audio.** Phones never send sound. Waiting takes are deleted after 14 days or
  once they become part of a print, and turned-down takes are deleted at once.
- **Deletion.** When someone deletes their account, delete their registrations' "asked by"
  rows too. Songs and prints are JukeBoBs' and stay.

## Rights

- Song details come from the official YouTube and Spotify APIs, within their terms. Don't
  scrape their websites and don't download audio from them.
- Fingerprints are learned from songs heard in a room. Before any deal to fingerprint audio
  supplied by labels, get a written licence and a legal review.
- Playing music at a public event needs a public performance licence (in India, from PPL and
  IPRS). That is the venue's or host's responsibility, not JukeBoBs'. Say so in the Terms.

## API (for scripts)

Every admin call needs `Authorization: Bearer <a staff account's token>`.

| Method and path | What it does |
|---|---|
| `POST /api/v1/songs/register` `{sid}` or `{title, artist}`, optional `note` | Register a song (anyone signed in) |
| `GET /api/v1/me/songs` | Your registrations and prints |
| `GET /api/v1/admin/corpus` | Counts, the wanted list, recent decisions |
| `GET /api/v1/admin/submissions?status=pending&kind=song\|print` | The queue |
| `POST /api/v1/admin/submissions/{id}` `{action: "approve"}` with optional `title`, `artist`, `yt`; or `{action: "reject", reason}` | Decide one item |
| `GET /api/v1/admin/songs?show=all\|known\|wanted\|pending&q=` | The corpus list |
| `GET /api/v1/admin/songs/{yt:ID}` | One song and its print |
| `DELETE /api/v1/admin/songs/{yt:ID}/print?reason=` | Remove a print |

Every decision is written to `corpus_log`, with who made it and when.
