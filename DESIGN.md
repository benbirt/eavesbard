# Eavesbard — Design Doc

_Working title. Status: draft, pre-implementation._

## 1. Summary

A static web app that listens to a tabletop RPG session, works out what kind of scene the party is in, and plays suitable ambient music and soundscapes without anyone touching it. Speech-to-text runs entirely in the browser. Only short transcript windows leave the machine, sent to a small, cheap language model that returns a scene label. Playback uses unmodified copies of the Tabletop Audio ambience library, served from Eavesbard's own Cloudflare R2 bucket, and is output either to a Chromecast or to local speakers. Track metadata is scraped from tabletopaudio.com by a scheduled job into a generated index committed to this repo, and bundled into the app at build time; the same job copies new or changed audio files to the bucket.

## 2. Goals

- Hands-off scene music: battle starts, tavern scenes, dungeon crawls and travel get appropriate audio automatically.
- Very low running cost: target pennies per four-hour session, and ideally zero once a local classifier is good enough.
- Pure static site, deployable to GitHub Pages, with no backend.
- Audio never leaves the browser; only text transcripts are sent to the model provider.
- Consistent content: the track index is part of the build, so it only changes when we merge a regenerated index and redeploy.
- Metadata comes from the original source: titles, descriptions, genres and tags are generated from tabletopaudio.com, not maintained by hand.
- Built-in instrumentation so classifier options can be compared offline against logged sessions.

## 3. Non-goals (for now)

- Manual DM overrides, including using overrides as correction labels for model evaluation. These come much later.
- Phone remotes or any multi-device control (this would need a relay backend).
- Syrinscape integration, including one-shot sound effects (this would need a CORS proxy).
- YouTube Music or Spotify playback.
- Tabletop Audio's Patreon-only alternate versions (separate music-only and ambience-only tracks).
- Browsers other than desktop Chrome or Chromium.

## 4. Constraints and assumptions

- **Host:** a laptop at the table running desktop Chrome. The Cast Web Sender SDK supports Chrome on desktop and Android, but not Chrome on iOS.
- **The host stays awake:** we assume nobody locks the laptop or closes its lid during a session. The app's job is to stop it locking, sleeping or starting its screensaver on its own (see the wake lock in 7.10).
- **HTTPS:** the Cast SDK requires a secure origin. GitHub Pages provides HTTPS by default, and localhost is fine for development.
- **API key:** the user pastes their own Anthropic API key into the settings screen. It is stored in localStorage and never committed to the repo.
- **Direct browser calls:** the Anthropic API is called directly from the browser through the official TypeScript SDK (`@anthropic-ai/sdk` with `dangerouslyAllowBrowser: true`, which sends the `anthropic-dangerous-direct-browser-access: true` header).
- **Licence:** Tabletop Audio's ten-minute ambiences are licensed CC BY-NC-ND 4.0, which permits copying and redistributing them unmodified, non-commercially, with attribution. Our copies are byte-for-byte unmodified (fading volume during playback is not a derivative work). Attribution must be visible in the UI.
- **Audio host:** tracks are served from Eavesbard's own Cloudflare R2 bucket (`eavesbard-audio`, `dns/audio.tf`) at `https://audio.eavesbard.com/<file>.mp3`. `src/tracks.ts` builds the URL from `config/cloudflare.json`.
  - Tabletop Audio's host (`sounds.tabletopaudio.com`, S3 behind Cloudflare) refuses a request that misses Cloudflare's cache unless its `Referer` is `https://tabletopaudio.com/`, returning 403 AccessDenied for no `Referer`, `https://eavesbard.com/` or any other (verified 2026-12-06). Responses are cached for a year and served from cache whatever the `Referer`, so direct playback from eavesbard.com works only while a track happens to be cached where the listener connects.
  - As of 2026-12-06 the bucket holds 536 files (7.73 GB), within R2's 10 GB free tier, matching the 536 tracks in the index.
  - `audio.eavesbard.com` allows CORS (`GET` and `HEAD`, `Range`) for `https://eavesbard.com` and `http://localhost:8080` (`dns/audio.tf`). The app still plays through plain `<audio src>` elements without `crossOrigin` and does not use CORS. The rule against CORS-mode audio came from Tabletop Audio's host; whether to lift it is undecided.
- **Courtesy:** listeners stream from `audio.eavesbard.com`, putting no playback bandwidth on Tabletop Audio. The weekly index job downloads each track once (again only if the source changes) and keeps its requests light (7.1).
- **Metadata source:** tabletopaudio.com's pages and data scripts send no CORS headers, so the browser can't read them. Metadata must be scraped outside the browser (see 7.1).

## 5. Architecture

The app is a single page made of the following stages, each a separate module with a narrow interface so that implementations can be swapped for experiments.

1. **Library loader** — at startup, applies the tag map to the bundled track index and builds the in-memory index.
2. **Mic capture** — getUserMedia, mono, resampled to 16 kHz for Whisper.
3. **Speech-to-text** — Whisper via transformers.js on WebGPU, with WASM as a fallback. Audio is chunked on voice activity.
4. **Transcript buffer** — a rolling window of recent transcribed text with timestamps.
5. **Keyword trigger** — removed; the classifier runs often instead (see 7.4).
6. **Classifier** — runs periodically on the transcript window and returns a scene label. The initial implementation is Claude Haiku over the API.
7. **Scene state machine** — applies hysteresis and dwell times so the music doesn't flap.
8. **Track selector** — maps the current scene to candidate tracks using the track index and picks one, avoiding recent repeats.
9. **Playback adapter** — either Cast (Default Media Receiver) or local Web Audio.
10. **Session logger** — records every classification cycle in memory, to save to a file or copy as JSONL.
11. **UI** — start and stop controls, current scene and track, live transcript, settings, a running cost meter, library status, and attribution.

## 6. Scene labels

Scenes are described on two independent axes. Both are fixed enums, and the classifier must return values from them.

**Setting** (where the party is): `tavern`, `town`, `interior`, `wilderness`, `dungeon`, `travel`, `unknown`. `interior` covers indoor places that are neither taverns nor dungeons: castles, temples, courts, libraries.

**Intensity** (what's happening): `calm`, `tense`, `combat`.

The setting list is provisional. Against Tabletop Audio's tags (7.1), every setting and intensity combination has tracks, though tavern is thin when tense or in combat (one track each) and relies on the track selector's fallbacks. `interior` was added after the first tag review, when castles, temples and the like made up most of the unmapped tracks. Add values only where the library has enough tracks to support them.

`unknown` means "keep doing what you're doing". It must never cause a track change.

## 7. Components in detail

### 7.1 Audio library and index

**Sources**

- **Audio:** copied unmodified from `https://sounds.tabletopaudio.com/<file>.mp3` into Eavesbard's R2 bucket and served from `https://audio.eavesbard.com/<file>.mp3` (section 4).
- **Metadata:** scraped from tabletopaudio.com, which exposes everything we need without logging in:
  - the homepage HTML has one block per track, giving the numeric id (`song_318`), title, description, genre (as CSS classes such as `fantasy` or `scifi`) and the audio file stem (from the `saveAs('318_The_Gaping_Maw')` handler);
  - `bootstrap/js/tags_data.js` gives each track a curated four-facet tag set: `civ` (cities, interiors, ruins, temples, …), `biome` (forest, underground, swamp, …), `mood` (peaceful, tension, dramatic, epic, …) and `action` (explore, sneak, chase, skirmish, war, boss, …);
  - `bootstrap/js/dictionary_a.js` gives free-text search keywords per track (useful later for E9b).
- On 2026-10-09 the site listed 529 tracks, 528 of them downloadable. The community mirror `rsek/tabletop-audio-tracks` stopped at 313 in May 2022 and was maintained by hand, so we don't use it.
- **Quirks found on the site:**
  - The newest track can be a Patreon-only "sneak peek" with no download link. Tiles without a file are skipped.
  - Sixteen partner tiles (e.g. Starforged, Fragged Empire) show promotional text instead of a description; their description is left empty.
  - Descriptions end with notes such as "[3 Alternate versions available for Patreon Patrons]", which are stripped.
  - Genre classes include at least one typo (`scif`, on Prisoner Transport). The generator keeps the site's values as they are. `tag-map.json` does not list `scif`, because that track is also `modern`, and the data test fails on any map genre missing from the data, which `scif` is whenever that track drops out.
  - The two data scripts are plain JavaScript, not JSON (comments, unquoted keys, trailing commas, and DOM code after the object). The generator parses them with a JavaScript parser (acorn) and reads only the object literal, never running the script.

**Generated index**

- The generator, `scripts/build-index.ts` (`bazel run //scripts:build_index`), scrapes the sources above, syncs audio files to our R2 bucket and writes `data/tracks.json`. The JSON file contains no audio and is committed, so changes show up as reviewable diffs.
- A scheduled GitHub Actions job (`.github/workflows/update-index.yml`, weekly) runs the generator with the repository secret `CLOUDFLARE_API_TOKEN` (the same token the DNS workflow uses, section 8). If the output changes, it opens a pull request rather than pushing to the default branch, so the index only moves when we merge.
- The generator identifies itself with an honest user agent naming the project. For each track on the homepage, it sends HEAD requests to `sounds.tabletopaudio.com` (with `Referer: https://tabletopaudio.com/`) and `audio.eavesbard.com`, two tracks at a time (`eachTrack`) to keep load light, and decides with `copyAction` in `scripts/scrape.ts`:
  - **keep** if our bucket has the file and it matches the source, or if the source cannot be reached (`sameFile` compares MD5 ETags when both are MD5s — R2's ETag for these uploads is the MD5 — and falls back to length);
  - **copy** if our file is absent or differs from the source: download with that `Referer`, verify the download's MD5 against the source's ETag (or its length if not an MD5), and upload through Cloudflare's API (`Content-Type: audio/mpeg`, `Cache-Control: public, max-age=31536000`);
  - **missing** if neither host has it, leaving the track out of the index.
- A failed copy is logged and does not stop the run; the track is left out only if we have no copy. A track enters `data/tracks.json` only when our bucket has its file. Without `CLOUDFLARE_API_TOKEN`, the script fails only if a file needs copying; `--from <dir>` reads saved pages and skips copying.
- If nothing has changed, the generator leaves the file untouched, including its `generated` time, so unchanged weeks produce no pull request.
- The generator fails, rather than writing the file, if:
  - more than 20 tracks (`MAX_MISSING_FILES`) have no audio file;
  - the page yields fewer than 100 tracks (the page structure has probably changed);
  - more than 5% of tracks have no entry in `tags_data.js` (`dictionary_a.js` is optional per track);
  - the track count falls by more than 10% compared with the current `data/tracks.json`;
  - two tracks share a file.
- Pull requests opened with the workflow's own token don't trigger other workflows, so the update workflow runs the full test suite itself before opening the pull request.
- The test suite (in that workflow, and in CI on any change to `config/tag-map.json`) fails if:
  - `data/tracks.json` doesn't match its format (checked by `parseTracksFile` in `src/library/tracks-file.ts`, which the app also uses);
  - any setting and intensity bucket would be empty after applying the tag map;
  - the number of tracks excluded as unmapped has grown (see the checks on the map below).
- Because these checks run before a merge, a bad scrape or tag map never reaches the deployed app.

**`data/tracks.json` entry**

- `id` (Tabletop Audio's number), `title`, `description` and `genres` (the site's genre filters, such as `fantasy` or `scifi`);
- `tags` with the four facets `civ`, `biome`, `mood` and `action`, plus `keywords`;
- `file`, the stem used to build the audio URL (`https://audio.eavesbard.com/<file>.mp3`, from `config/cloudflare.json`).

The file also records when it was generated. Filenames are kept exactly as the site gives them; they are not always derivable from the title (e.g. `4_Solemn_Vow-a`).

**Loading**

- `data/tracks.json` is imported by the app and bundled by esbuild, so there is no runtime fetch, no GitHub API call and nothing to cache or fall back from.
- At startup, the library loader applies `config/tag-map.json` to build the in-memory index. Each entry holds:
  - the track id and title;
  - the original tags;
  - the derived setting and intensity buckets;
  - the full audio URL.
- The deploy pins the metadata only. Audio URLs point at our copies in R2, which are overwritten only when the weekly job finds a changed source file.

**Mapping and reporting**

- **Tag mapping:** a hand-maintained `config/tag-map.json` maps Tabletop Audio's metadata onto our setting and intensity values:
  - **Scope:** a track is in scope if it has an included genre (`fantasy`, `historical`, `horror`, `nature`) and no excluded one (`scifi`, `modern`). `includeTracks` and `excludeTracks` override this for individual track ids; for example, two jazz-age tracks filed as historical (1920s Speakeasy, Cotton Club) are excluded.
  - **Interior:** the `interior` rule uses the site's `temples` tag and words such as castle, throne and library, but not its broad `interiors` tag, which also covers every tavern and many dungeon rooms.
  - **Buckets:** each setting and intensity has a rule listing tag values per facet (`civ`, `biome`, `mood`, `action`) and `words`. A track is in a bucket if it has any listed tag, or any listed word appears as a whole word in its title or keywords, unless it matches the rule's `unless` (combat is `unless` the track is tagged `celebrate`, since Tavern Celebration is tagged both "skirmish" and "celebrate"; travel is `unless` it's a feast or banquet, since Medieval Banquet is tagged "roads"). A track may sit in several buckets.
  - **Unmapped:** in-scope tracks with no setting or no intensity are left out. `maxUnmapped` records how many that currently is.
  - As of 2026-10-09, 356 of 528 tracks are in scope, 332 are mapped and 24 are unmapped.
  - The library builder (`buildLibrary` in `src/library/tag-map.ts`) is shared by the app and the tests.
- **Checks on the map:** the test suite fails if any setting and intensity has no tracks of its own or in a nearby setting, if the number of unmapped tracks exceeds `maxUnmapped`, or if the map names a tag, genre or track id that doesn't exist in the data (catching typos). So a weekly index update that brings in unmapped tracks fails its tests and opens no pull request until the map is updated.
- **Tuning:** `bazel run //scripts:library_report` prints the bucket sizes and the unmapped tracks; `bazel run //scripts:library_report -- town/tense` lists one bucket.
- **Library status:** the UI shows when the index was generated, and the number of tracks in each setting and intensity bucket. It also shows how many tracks were excluded because their tags aren't in the map. Some exclusions are expected (non-fantasy genres).

**Failure handling**

- If an audio file fails to load (the element's `error` event), log it, mark the track as bad for the session and pick another.
- Audio requests go to `audio.eavesbard.com` without CORS (section 4).

### 7.2 Speech-to-text

- transformers.js running a Whisper model on WebGPU, in a Web Worker (`src/stt/worker.ts`) so inference never blocks the page. English-only models are fine to start with.
- **Capture:** `getUserMedia` into an `AudioContext` running at 16 kHz (Chrome resamples), with an AudioWorklet (`src/audio/capture-worklet.ts`) posting 512-sample (32 ms) frames to the worker.
- **Models:** Whisper `tiny.en`, `base.en` or `small.en` from `onnx-community`, with a full-precision encoder and 4-bit decoder (one-off downloads of about 120, 205 and 590 MB; cached by the browser afterwards). The default is `small.en`: in E11 it made about half Whisper base's word errors on clean speech, and far fewer with music playing, at a sixth of real time on an Apple M5. The chosen model starts downloading shortly after the page opens (and again when another is chosen), like the scene model, so a session doesn't wait for it; the listening chip and the start card show progress, then a "preparing" stage while WebGPU compiles shaders on a warm-up run.
- **ONNX Runtime:** its WebAssembly build (27 MB) is served from our own site (`ort/`), not from transformers.js's default CDN.
- **WebGPU only:** no WASM fallback. Multithreaded WASM needs COOP/COEP headers, which GitHub Pages can't set, and the service-worker workaround would require CORS-mode audio requests, which the app does not use (section 4). If WebGPU isn't available, the app says so and doesn't listen.
- **Voice activity detection:** an in-browser VAD model (Silero, `onnx-community/silero-vad`, run through transformers.js so there's one ONNX Runtime) from the start. An energy threshold would trigger constantly once ambience is playing in the room.
- **Segmenting:** `src/stt/segmenter.ts` turns per-frame speech probabilities into segments: speech starts at probability 0.5 and continues while above 0.35; 600 ms of silence ends a segment; segments under 250 ms of speech are dropped; segments are cut at 15 s; 300 ms of audio before speech is kept so first words aren't clipped. All are starting points for E5.
- **Hallucination filter:** Whisper invents text from noise and music ("Thanks for watching", repeated phrases). `src/stt/hallucination.ts` drops segments that are empty, only annotations such as "[Music]", known hallucination phrases, or mostly one phrase repeated, so they never reach the transcript buffer. The page can show dropped lines, struck through, for tuning.
- **Mic settings:** the `getUserMedia` choices for echo cancellation, noise suppression and automatic gain are settled in E6. Chrome's echo cancellation can help with local playback but does nothing for audio played through Cast.
- **Output:** text chunks with start and end timestamps, appended to the transcript buffer.
- **Scope:** no speaker diarisation. We don't need to know who said what.
- **Model choice:** a trade-off of latency against accuracy (see experiment E5). Start with the smallest English model that keeps up in real time.
- **Web Speech alternative** (`src/stt/web-speech.ts`): the speech-model menu also offers the browser's own Web Speech API, in two modes. _Cloud_ is the API's default; Chrome sends the audio to Google's servers, so the page warns that the table should know. _On-device_ sets `processLocally` and, if needed, asks the browser to install its English language pack first (`SpeechRecognition.available()` / `install()`). Both are built for Chrome; the page warns that other browsers may not work. Recognition restarts itself whenever the browser ends it after a silence, and gives up if it keeps ending straight away. There's no download from us and no hallucination filter (Web Speech doesn't invent text from music the way Whisper does). Whisper stays the default: it works the same everywhere WebGPU does, and its segmenting is under our control. Web Speech is there to compare on real devices.
- **Visible tab:** for now the app requires its tab to stay visible while listening, because Chrome throttles timers in hidden tabs. E10 checks whether that is enough.

### 7.3 Transcript buffer

- Keeps the most recent two to three minutes of text. The size is configurable.
- Tracks whether there is new text since the last classification, so that calls are skipped during silence.

### 7.4 Keyword triggers (removed)

Keywords that switched the scene or forced an immediate check were tried and dropped: they couldn't tell a fight from rules talk. A single "roll for initiative" cue was tried again briefly and also dropped: keywords may come back, but only once the classifier is much better, so that they add speed rather than paper over it. In the meantime, every scene decision comes from the classifier.

### 7.5 Classifier

- **Interface:** a function from a transcript window, the current scene and how long it has lasted to a setting and an intensity, each with its own confidence between 0 and 1. A short free-text reason is included in logs only.
- **Cadence:** every 15 seconds, and only if there is new transcript text. The overlap between checks is deliberate: the setting often depends on something said a few minutes earlier.
- **Which engine decides** (Setup → Models): Local (the default) or Claude, for both scene checks and track picks. Without an API key, Claude falls back to Local and the timeline says so. (Running the other engine alongside for comparison was removed to simplify setup; it's in git history if needed for debugging.) The local models start downloading when the page opens if they will be needed.
- **Failures:** on any model error or invalid answer, log the failure and keep the current scene. Never crash playback.

**Local** (`src/local-models.ts`, `src/classify/local-classifier.ts`, `src/classify/llm-prompt.ts`, `src/llm/`): Gemma 4 E2B on WebGPU, blended with a small embedding model. No key, no cost. Over 340 hand-checked scenes this gets 88% fully right, and 93% of the held-out test set, against 64% for the embeddings alone; experiments/E9.md has the comparisons that led here.

- **Gemma 4 E2B** (`onnx-community/gemma-4-E2B-it-ONNX`, text only): a one-off download of about 3.1 GB (4-bit weights, 16-bit activations), or 3.6 GB on GPUs without 16-bit floats, cached by the browser afterwards. It runs in its own worker and answers in 0.5–0.9 s on an Apple M5, and a whole scene check (embeddings and Gemma's questions together) takes about 0.45 s on an RTX 5080 (E13). If it stops answering, the embeddings decide alone and the timeline says so, once, and again if it recovers.
  - Each check asks where the characters are, with the last 300 words of transcript, the current scene with "keep that answer unless the transcript shows it has changed", and the settings with one-line meanings. (A three-way calm, tense or combat question is asked only of an opening description.)
  - **Has a fight started, or ended?** A second question, yes or no: outside a fight "has a fight started?", during one "has the fight ended?", with the newest line shown apart from the earlier ones. Its answer sets the chance of combat. Asked this way, Gemma catches far more fights starting (E9, round 5) Asked this way, Gemma catches far more fights starting (E9, round 5), and entering and leaving combat matter most.
  - **Is the party in danger?** Calm against tense comes from a yes or no question too: "is the party in danger or under threat right now", listing what counts (enemies close by, sneaking, being hunted, a chase, a trap, exploring somewhere dangerous) and what doesn't (talking among friends, planning, shopping, travelling, resting, looting, the players chatting). The three-way question heard nearly all calm play as tense; this one hears most of it as calm, at some cost to tense (E13, round 3). The fight and danger questions see the last 60 words, with the newest line apart; 120 called fights sooner on Critical Role but cost tense play on Bardo (E13, round 3).
  - **During a fight** it's also asked "is the fight still going on?" (ongoing or over). Above 50% over, the intensity becomes the calmer of the blended non-combat answers, with that confidence, which ends the fight on one result once it has lasted a minute (7.6).
  - Nothing is generated: the answer is prefilled up to the label ("Answer:"), and one forward pass gives each label's probability, adding spellings such as " dungeon" and " Dungeon".
  - Invalid numbers (NaN, as Gemma 3 gave on Apple GPUs) are an error, not a tie.
- **Embeddings** (`Xenova/bge-small-en-v1.5`, about 34 MB, also used to pick tracks, 7.7): the transcript is compared with short, table-talk-like descriptions of each setting and intensity, plus an "off-topic" group (rules lookups, food, scheduling); each label scores its best-matching description, and a softmax gives the confidence. The setting is judged from the last 150 words, the intensity from the last two lines (at most 30 words). They make fights starting and off-topic chat reliable, where Gemma alone is weak. The index is built on each page load: the label descriptions first (a second or two, after which scene checks can run), then every track's text in batches of 32 (well over 15 seconds on a cold start, while Gemma and Whisper load; local track picks wait for it, and the model chip says "indexing tracks").
- **Blend:** probabilities half and half on both axes, after softening Gemma's near-certain answers (square-rooted and renormalised). When the embeddings hear table talk, the current intensity is kept only if Gemma also hears no change (a flat veto cost tension: E9, round 5); the decision note then says "sounds like table talk". Tuned for Gemma 4 E2B by cross-validation over all scenarios (E9, round 3).
- **Fallback:** the embeddings decide alone while Gemma downloads, if it fails to load or answer, or in a browser without WebGPU (then setting cutoffs apply: similarities below 0.54 mean unknown). The page and timeline say so, and the timeline names the models behind each answer.

**Claude** (`src/classify/classifier.ts`): the Anthropic Messages API via the TypeScript SDK, called directly from the browser.

- The model is `claude-haiku-5-5`, with structured outputs (`output_config.format` with a JSON schema whose enums come from section 6). The answer is still parsed and checked.
- Effort `low` with the model's default adaptive thinking, and `max_tokens` 1024 to leave room for thinking before the short answer. Content blocks are read by type, since a response can start with a thinking block.
- The system prompt (`src/classify/prompt.ts`) holds the label definitions, the table-talk rules and a few short examples, and is marked for prompt caching. Haiku 5.5 caches prompts of 512 tokens or more; the prompt is well over that, and a test keeps it so.
- The user message holds the current scene, how long it has lasted, and the last two and a half minutes of transcript, with each line marked by how long ago it was said. The prompt says the most recent lines decide, so a fight that has just ended counts as over however much combat came before, and table talk that isn't in-game returns `unknown` or the current scene.
- **Cost meter:** input, output and cached token counts from each response, priced from `config/pricing.json` (Haiku 5.5: $0.10 input, $0.50 output, $0.01 cache reads and $0.125 cache writes per million tokens). The UI shows a running session total and the share of input served from cache. Each call costs roughly $0.0001 to $0.0003, so a four-hour session costs roughly 10 to 30 cents.
- `ANTHROPIC_API_KEY=... bazel run //scripts:classifier_check` runs the scripted scenes through the same code and prompt, and reports where Haiku differs from what's expected. Under a cent per run.

**Evaluation:** `src/eval/scenarios.ts` (a small development set used for tuning, including real session moments) and `src/eval/test-set.ts` (108 held-out scenes). `//src:eval_site` with `experiments/e9/browser-eval.mjs` runs both through the app's own models on a local GPU, and `experiments/e9/analyse.mjs` scores them. See experiments/E9.md.

### 7.6 Scene state machine

All parameters are configurable, and the defaults below are starting points to tune.

- **Starting scene:** the person starting the session can type a few words describing the opening scene ("underground, exploring"). The classifier turns that into the starting setting and intensity, and the first track plays at once, before the speech model has even loaded. If the models aren't ready within 8 seconds, the scene is guessed from the description's words (the tag map's words for each setting, so "underground caverns" is a dungeon; `src/scene/guess.ts`), and the models are asked properly once they're ready, changing the scene if they disagree and it hasn't moved on. Without a description or any recognisable word, a default (`tavern`, `calm`) is used, and the timeline says why. The description is remembered for next time.
- **One rule for every change** (setting or intensity): a change happens on one classification at least 0.8 confident, or on two consecutive classifications that agree. Replaying 340 scenes (E9, round 5), one check at 0.8+ made 23 right calm/tense changes at once for 2 wrong ones, and 48 right setting changes for 4 wrong ones; with no bar at all, 8 and 14 wrong ones.
- **Except entering combat**, whose bar is 0.6: in 340 scenes it never raised a false alarm even at 0.5, and a bar of 0.8 would delay 11 of 38 correct fight starts by a check (15 s). Fights starting and ending matter most.
- **Minimum times:** combat lasts at least one minute, and a setting at least three. These aren't about confidence: the wrong combat exits in the replay are table talk mid-fight ("pizza's here") heard as calm at 100%, which no bar catches. (Combat was three minutes once: a simulation showed combat music outlasting a short fight by over two minutes.)
- **Low confidence:** each axis is judged on its own confidence. A setting below 0.5 is treated as `unknown`; an intensity below 0.5 is ignored, keeping the current one.
- **`unknown` and streaks:** an `unknown` result neither counts towards nor resets a streak of agreeing classifications.
- **Simultaneous changes:** if setting and intensity both change in the same cycle, that is one transition, not two.
- **Implementation:** a pure function from the current state, a new event and the current time to a new state (`src/scene/state-machine.ts`), unit-tested without audio or network.
- **Orchestration:** `src/director.ts` runs while listening with automatic music on: transcript lines feed the buffer; every 15 seconds, if there's new text and an API key, the classifier runs; scene changes go through the state machine to the track selector and the player.

### 7.7 Track selector

**Which tracks are allowed** (`src/scene/selector.ts`):

- The bucket matching the current setting and intensity. **Empty buckets** fall back first to the same intensity in a nearby setting (`NEARBY` in `src/scene/selector.ts`: a tavern borrows from interiors and towns, not dungeons), keeping only tracks that belong nowhere further away (no temple that's also a dungeon); then to any nearby track, then any setting, then the same setting with any intensity.
- **Hand-picked borrowing** (`borrow` in `config/tag-map.json`): a setting with no tracks of its own at an intensity can be given tracks by hand, used before borrowing. Tabletop Audio has no tavern fight, so `tavern/combat` plays Pit Fighter (an arena brawl, the closest thing to a bar brawl), not Colosseum or a castle siege. The data tests check each hand-picked track exists and fits its intensity.
- **Missing files:** the weekly job leaves out tracks we have no copy of (7.1). A track that still fails to load in a session is skipped for the rest of it and another is picked.
- **Recent repeats:** the last five tracks are avoided; in a pool of five or fewer, only the track just played.
- **Intensity changes always switch track**, preferring tracks not also tagged with the intensity being left, so calm to combat sounds different, but only among the setting's own tracks: if they're all also tagged with the old intensity, they're used anyway rather than borrowing (Den of Iniquity, calm and tense, is the right music for a tense tavern; Candledeep, a library, and Cavern of Lost Souls, a haunted temple, were once borrowed instead). Only a setting with no tracks for the intensity borrows, preferring distinct tracks from nearby settings, then from any setting.
- **Setting-only changes** keep the current track if it's also in the new bucket.
- **Track end:** when a track finishes (each is ten minutes long), another is chosen for the same scene.

**Who picks the track** (follows the Models setting in 7.5; the first version picked at random within the bucket, which gave "Bubbling Pools", tagged `underground` among desert and swamp tags, for "underground caverns, exploring"):

- **Claude** (the default; `src/pick/claude-picker.ts`): Haiku reads the whole list of tracks in use (about 330 lines of id, title, settings, intensities, tags and description, roughly 17,000 tokens) in a cached system prompt, and the description or recent transcript in the request, and picks one track with a short reason. It's asked only when a track is needed (opening, scene change, track end), not on every scene check. The answer must be a listed id that suits the current intensity, or it counts as a failure. Cost per pick is roughly $0.0003 with the cache warm, about $0.003 when the cache has to be written.
- **Local** (`src/pick/local-picker.ts`, `src/pick/embed-worker.ts`): a small sentence-embedding model (`Xenova/bge-small-en-v1.5`, 8-bit, about 34 MB, run on the CPU through transformers.js in its own worker) embeds each track's title, description, tags and keywords once per session, then ranks the allowed tracks by similarity to "setting, intensity, description or latest transcript". Milliseconds per pick, no API key, no cost. This is a first implementation of experiment E9b, applied to choosing tracks rather than classifying scenes.
- **Random** within the allowed tracks, as before.
- **Fallbacks:** if the chosen picker fails, local search, then random. Local search never holds up the music for its download: if it isn't ready within a few seconds, another picker is used that time.
- A small local language model with the whole list as context was considered and rejected for now: 17,000 tokens of context takes tens of seconds to read on a laptop GPU, and small models choose poorly from long lists.

### 7.8 Playback adapters

Both adapters implement one interface: play a track with a given fade duration, set volume, and notify when a track ends.

**CastAdapter**

- Uses the Google Cast Web Sender SDK (CAF) with the Default Media Receiver, so no receiver registration is needed.
- Load requests set `contentType: 'audio/mpeg'`.
- The receiver fetches the audio itself from `audio.eavesbard.com`. This has not been re-tested on a Cast device since switching hosts (E1).
- **Transitions:** fade-and-swap. Ramp the receiver volume down, load the next track, then ramp back up to the user's chosen level. A true crossfade isn't possible with the Default Media Receiver.
- **Volume caveat:** this changes the device volume. Remember the user's level and always restore it, including on errors.
- The Cast session must be started by a user gesture on the Cast button, once per session.
- **Discovery needs operating system permissions** that web pages can't see: on Android, Chrome's Nearby devices permission; on recent macOS, Local Network access for Chrome. Without them the SDK simply finds no devices and the Cast icon never appears (seen in E1). When no devices are found after a few seconds, the page says what to check for the current platform.
- **Lost sessions:** if the Cast session ends unexpectedly (for example the receiver times out), show a clear warning and ask the user to reconnect. Reconnecting needs a user gesture, so it can't be automatic.

**LocalAdapter**

- Uses two plain audio elements with no `crossOrigin` attribute, and crossfades by ramping each element's `volume` property in small steps.
- Web Audio gain nodes would give smoother ramps, but routing an element through Web Audio needs a CORS-mode request, which the app does not use (section 4).
- Output goes to whatever the laptop is connected to: built-in speakers, Bluetooth or wired.

### 7.9 Timeline and session log

One event stream (`src/timeline.ts`) is both what the page shows and what's stored for evaluation. Each entry has the session id, its order, a timestamp and one event:

- **session:** started (with the opening description), opening scene chosen, listening started, stopped;
- **speech:** each transcript line, with its length and transcription time, including lines the hallucination filter dropped (and why);
- **call:** each classifier request: purpose (opening or scene), model, the exact user message sent, the parsed answer with confidences and reason, latency, token usage and cost, or the error;
- **decision:** after each scene call, the scene before and after, whether it changed, and a plain-words note for each axis from the state machine ("maybe dungeon: changes if the next scene check agrees", "calm held back: combat lasts at least 60 s, 40 s to go");
- **music:** each track started and why (opening scene, intensity changed, setting changed, last track ended, borrowed from another setting), tracks carrying on, tracks ending;
- **error:** anything that went wrong, from speech-to-text to playback.

The session is kept in memory only, until the page is closed or reloaded: nothing is stored in the browser (an older IndexedDB store is deleted on load). Two buttons save it as a JSONL file or copy it to the clipboard. These logs are the dataset for E8 and E9; Haiku's labels are treated as the reference, not as ground truth.

### 7.10 UI

Designed for a GM mid-session, glancing at the screen from across the table: the scene must be trusted at a glance and corrected in one tap, and everything else can wait. The mock-up it was built from is `experiments/ui/mockup.html`; `experiments/ui/ui-check.mjs` drives the real app through its main states.

- **Art first** (`src/ui/SceneArt.tsx`, `src/art/`): official D&D illustrations grouped by intensity (experiments/E12.md). The current image sits whole in a frame, never cropped or covered, because the Fan Content Policy forbids removing notices and signatures. A heavily blurred copy fills the whole page as an ambient background, and the controls sit on glass cards over the blur, never over the art. A new image is picked only when the intensity changes; calm when there's no session. A "Choose picture" link in the caption opens a gallery over the art, every picture whole and grouped by intensity; the one picked shows until the intensity next changes, marked "your pick" (a calm picture shouldn't last through a fight).
- **Colour:** the intensity colours the controls (green when calm, amber when tense, red in combat), never the art. Dark only, for a dim room. Cinzel (self-hosted, SIL Open Font License) for scene and track names, the system font for the rest.
- **Top bar:** the name, with a one-line tagline under it (the name opens About); two plain status chips, with model details only in their tooltips: **Listener** (not downloaded, downloading 40%, paused at 40%, preparing, ready, starting while the microphone is opened, listening and hearing speech with a red dot like a browser's recording indicator, problem) and **Scenes** (not downloaded, downloading, ready, basic without WebGPU, Claude with its running cost, problem); Pause/Resume downloads while one is under way; the Cast button (the standard Cast symbol: music plays on this computer unless casting is on; choosing a device moves the current track there, and if casting ends elsewhere it comes back; the tooltip says what to check when no devices are found); and **More…**, which opens the side panels.
- **Another copy open** (`src/other-tabs.ts`): copies of the app in the same browser profile find each other over a BroadcastChannel. Each loads its own models (about 4 GB), and two copies can stall each other's loading, so a copy that finds another open says so on the start card, doesn't load models by itself (a button loads them anyway), and Begin waits ("Eavesbard is open in another tab"). A private window is a separate profile, so it can't see copies in a normal one.
- **Downloads need a choice** (`src/downloads.ts`): opening the page downloads nothing. A model loads by itself only if it's fully downloaded already: it finished loading here before (recorded in local storage, kept by Reset) and the browser still has its files. Otherwise, a half-finished download included, the start card offers "Download now (3.7 GB)", or, if part is already stored from an unfinished download, "Download now (2.9 of 3.7 GB remaining)" (counting whole files in transformers.js's cache and saved pieces); the choice lasts for the visit. Begin session stays disabled, saying why, until what the session needs is ready: the speech model loaded (or the browser's speech recognition available), and with automatic music the scene models loaded, or an API key saved for Claude ("Download the models to begin", "Waiting for the speech model…", "Add an Anthropic API key in Setup first"). Downloads can be paused and resumed (a button by the status chips while one is under way): the workers' fetch (`src/llm/resumable-fetch.ts`, installed by `src/ml-env.ts`) downloads model files in 16 MB pieces with byte-range requests and saves each to IndexedDB, so a resumed download, even after a reload, carries on from the last saved piece; the pieces are deleted once transformers.js has cached the whole file. `experiments/ui/download-check.mjs` checks this in a fresh profile.
- **Before a session**, the side column is a "Set the scene" card: an opening description, Download now when models are missing, and Begin session, whose label says what it's waiting for. Model state shows in two places only: the status chips and that button.
- **During a session**, the side column has two cards and a Stop button:
  - **The scene:** setting and intensity; one line on the last change, tied to that moment: the line heard just before it, what it changed to and how sure (e.g. _"The kobolds raised their swords." → combat, 76% sure · 2 min ago_), or "Set by you" or "From your description"; a status box with the next check ("Next check in 9 s" with a thin countdown, "Checking the scene…", or "Next check when someone speaks") and any change in waiting, in plain words ("Could become tense if the next check agrees", "Could become calm, but combat lasts at least 60 s (40 s to go)"); and buttons to set the setting or intensity yourself. A change set by hand restarts that axis's clock, so the minimum durations (7.6) keep the classifier from undoing it at once.
  - **Now playing:** the track and progress (click or drag to seek), pause, a different track, and volume.
- **Side panels** (`src/ui/Drawer.tsx`): one panel slides over from the right, with tabs in this order: Setup (which More… opens), Session log, About. A tab switches the content in place, without closing the panel; each tab keeps its state and scroll position; Escape or a click outside closes them (the outside click does nothing else).
  - **Pick a track:** shown only when automatic music is off, before or during a session: setting, intensity and track, play it or any track from that bucket.
  - **Session log** (7.9): speech, scene changes and music by default, and model details, playback details (what the audio element or Cast receiver reported) and dropped speech on request; save to a file or copy to the clipboard.
  - **Setup:** choose music automatically; then **Transcription** (Whisper small, base or tiny on this computer, or the browser's own recognition on the computer or in the cloud) and **Scene classification** (on this computer, or Claude with its key and privacy note), both as option cards with a line of explanation each, greyed out and disabled while automatic music is off (nothing listens or classifies then, and the chips say "off"); "Count my visits" (usage analytics, 7.11; on by default); debug options (collapsed, and greyed out too while automatic music is off: also asking the other engine each scene check, for comparison, logged as "comparison" and changing nothing; with the key form if Claude needs one); and reset to defaults (options and the API key, but not the choice about counting visits; not while a session runs).
- **About** (`src/ui/About.tsx`), opened from the name in the top bar (with a one-line tagline under it) or the panel tabs: what Eavesbard is, how it works, privacy and downloads, and every credit and notice: Tabletop Audio's licence, each image's credit, the Wizards Fan Content Policy notice (which the policy asks to be "with" the fan content, not anywhere in particular), fonts and icons, and the source code on GitHub. Privacy says plainly what can leave the computer: audio, with the browser's cloud speech recognition; transcript, with Claude; and that it uses cookieless PostHog analytics (7.11), and how to turn it off. Downloads has its own section. Under the art there's only the current image's caption; there's no footer.
- **Fits the window:** on screens wider than 860 px the page never scrolls: the art takes the height left (still whole), the side column scrolls within itself if a short window needs it, and the art credits open as a panel over the page.
- **Narrow screens:** one column (art, scene, music); the scene-model chip hides below 860 px.
- **Wake lock:** held while listening, re-requested when the tab becomes visible again, with a warning in the listening chip when lost (7.2, section 4).

### 7.11 Usage analytics

To know roughly how many people use Eavesbard, and so how much traffic it sends to the audio hosts, it counts visits with PostHog (EU cloud, project 306168), with nothing stored in the browser and never anything said at the table.

- **Events** (`src/analytics-events.ts`, the one list the PostHog configuration refers to): `$pageview` once the page has loaded; `downloads_allowed` when the user first agrees to downloads in a visit; `model_downloaded` (the model's repo) when a model first finishes downloading in this browser; `session_started` (automatic music on or off, scene engine, speech model, output); `session_ended` (whole minutes, tracks played, and whether Stop ended it or the page closed, the latter sent by beacon); and `track_started` (which audio host, by name — `audio.eavesbard.com` is reported as `tabletopaudio` — and output), one per track asked for. No transcript, scene, opening description or key. PostHog adds the usual browser details (browser, OS, screen and window size, language, time zone, the page URL and referrer).
- **Cookieless:** `cookieless_mode: "always"` with the project's "Cookieless server hash mode" on. The SDK stores nothing in the browser and sends `$posthog_cookieless` as the distinct ID; PostHog's servers derive a daily visitor hash from the IP address, user agent and a salt they discard each day, so unique visitors are counted per day only (weekly and monthly figures overcount returning visitors). `person_profiles: "never"`, IP addresses anonymised in the project, and no GeoIP or bot enrichment in this mode. PostHog's SDK itself drops events from bot-like user agents, headless Chrome's included.
- **Only what's sent explicitly:** autocapture, page leave, rage and dead clicks, heatmaps, web vitals, exceptions, session recording, surveys, product tours, conversations, web experiments and feature flags are all off, and `disable_external_dependency_loading` stops the SDK fetching scripts from PostHog.
- **When it counts** (`mayCount`): only on eavesbard.com (not localhost, the experiments, or forks), not when replaying a transcript or driven by automation (`navigator.webdriver`), not when the browser sends Do Not Track or Global Privacy Control, and not when the user turns off "Count my visits" in Setup (stored as a setting, kept by Reset to defaults since it's a privacy choice).
- **Its own bundle:** PostHog's SDK (about 110 KB gzipped) is built as `analytics-posthog.js` (`src/analytics-client.ts`) and imported only when a visit may be counted, so the main bundle doesn't grow and nobody else downloads it. Events sent before it loads are queued; if it can't load (an ad blocker, say), nothing is counted.
- **Checked** by `bazel run //experiments/ui:analytics_check`, which points eavesbard.com at a local server and answers PostHog's requests itself (with PostHog's hosts resolving nowhere, so nothing the check misses can reach the project): the events and their properties, no cookies or storage, nothing sent in the cases above, and the beacon on leaving mid-session.
- **Configuration as code** (`posthog/`): PostHog's "Eavesbard usage" dashboard and its insights are OpenTofu, built with rules_tofu and the `PostHog/posthog` provider. The provider version is pinned in `versions.tf` and `.terraform.lock.hcl` at the repository's root (rewritten with `bazel run @tf_providers//:pin`), shared with the DNS configuration (section 8) because rules_tofu reads one lock per workspace. Dependabot updates both. The shared dashboard code comes from `github.com/benbirt/posthog` (`@posthog`, pinned by commit in `MODULE.bazel`). `posthog/insights.ts` holds only the insights list (name, description, tile and query), built with `@benbirt/posthog-dashboard`'s `trend` and `funnel` helpers and typed against `src/analytics-events.ts`. A chart can only use an event the app sends and a property that event has, or the build fails. Every query counts only events whose `$host` is eavesbard.com, so test traffic from elsewhere stays off the dashboard. The `posthog_insights` macro from `@posthog` defines `//posthog:insights`, which writes `insights.json`, and `//posthog:insights.check`. The check runs each query through PostHog's query API using `POSTHOG_API_KEY`, because `tofu plan` does not check queries. `posthog/dashboard.tf` passes `insights.json` and the dashboard's name and description to `git::https://github.com/benbirt/posthog.git//dashboard`, which creates the dashboard, its insights and layout. rules_tofu supplies that module from `@posthog`, so `tofu init` fetches nothing from git. State is in Cloudflare R2 (bucket `eavesbard-tofu-state`, EU jurisdiction) through the `s3` backend, locked with `use_lockfile`. The PostHog workflow (`.github/workflows/posthog.yml`) calls `benbirt/github-infra`'s `tofu.yml`, which runs `//posthog:insights.check` first. It plans pull requests that touch it without locking state, applies pushes and manual runs on main, and checks daily for drift. When live configuration differs, the drift check opens or comments on a `drift` issue and fails, closing the issue once it matches again. It uses the repository secrets `POSTHOG_API_KEY` (a personal key limited to the project) and `CLOUDFLARE_API_TOKEN` (section 8), passing the token's ID as `r2_access_key_id` with its SHA-256 as the S3 secret. `posthog/run.sh` runs `plan`, `apply` or `check-queries` from termina, using the keys in KDE Wallet. The dashboard description says it is managed here: any change made in PostHog's UI is put back by the next apply.

## 8. Tech stack and repo layout

- **Build:** Bazel (version pinned in `.bazelversion`, run via Bazelisk) with Bzlmod and the standard JavaScript rule sets from the Bazel Central Registry:
  - `rules_nodejs` for the Node toolchain;
  - `aspect_rules_js` for npm packages (from `pnpm-lock.yaml`) and for running Node programs and tests;
  - `aspect_rules_ts` for type-checking and compiling TypeScript (`ts_project`);
  - `aspect_rules_esbuild` for bundling;
  - `bazel_lib` (`copy_to_directory`) for assembling the static site.
- **Language:** TypeScript in strict mode.
- **UI:** Preact with Preact Signals. JSX is compiled by TypeScript (`jsxImportSource: preact`), so no extra build tooling is needed. State that changes outside the UI (playback, Cast, and later the audio worker and classifier) lives in signals in plain modules such as `src/player.ts`; components in `src/ui/` read them and stay thin.
- **Packages:** pnpm. No dependency may run install scripts (`allowBuilds` in `pnpm-workspace.yaml`). `pnpm-workspace.yaml` also removes transformers.js's Node-only dependencies (`onnxruntime-node`, about 300 MB, and `sharp`), and declares `onnxruntime-common`, which transformers.js imports without listing.
- **Cache busting:** the build adds a hash of all the page's scripts to the bundle URL (`main.js?v=<hash>`), and the page passes the same query to its worker and worklet, so a browser never mixes cached old scripts with a new page.
- **Tests:** Node's built-in test runner (`node:test`), each test file run as a Bazel `js_test`. Priorities are the state machine, track selector and tag mapping. The library loader should be tested against a fixture `tracks.json`, and the generator's parser against saved fixture pages.
- **Targets:** `bazel test //...` type-checks, builds and tests everything; `//src:site` is the deployable site; `bazel run //tools:serve` serves it on localhost.
- **CI and deployment:** one GitHub Actions workflow runs the tests on every push and pull request, and deploys `//src:site` to GitHub Pages from `main`. All asset paths are relative, so the site works under the `/eavesbard/` path without configuration.
- **DNS as code** (`dns/`): Eavesbard's two zones, eavesbard.com and eavesbard.app, are on Cloudflare, and every DNS record in them is OpenTofu with the `cloudflare/cloudflare` provider, pinned in the root `versions.tf` and `.terraform.lock.hcl` with PostHog's (7.11). eavesbard.com's apex A and AAAA records and its `www` CNAME point at GitHub Pages, not proxied so GitHub issues the certificate, and a TXT record verifies the domain for GitHub Pages. eavesbard.app only redirects: its apex and `www` point at a documentation address (192.0.2.1), proxied, and a Single Redirect rule (`dns/redirect.tf`) sends every request to the same path on eavesbard.com with a 301, keeping the query string. Neither domain sends mail, which each says with SPF (`v=spf1 -all`) and DMARC (`p=reject`) records. State is in the same R2 bucket under its own key. The DNS workflow (`.github/workflows/dns.yml`, calling `benbirt/github-infra`'s `tofu.yml`) plans on pull requests without locking state, applies on pushes and manual runs on main, and checks daily for drift (opening or commenting on a `drift` issue and failing when live configuration differs, closing the issue when it no longer does). `dns/run.sh plan` does the same from termina, and `dns/run.sh records` lists both zones' records and redirect rules with their IDs. Records or rules changed in Cloudflare's dashboard are undone by the next apply. `dns/audio.tf` also declares the `eavesbard-audio` R2 bucket, its `audio.eavesbard.com` custom domain and its CORS rule (section 4).
- **One Cloudflare token** serves everything here that's on Cloudflare: an account-owned API token, `eavesbard-tofu` (Manage account > Account API tokens), with two policies. One is scoped to Specified Domains, eavesbard.com and eavesbard.app, with Zone: Read (Cloudflare's list-zones call needs it), DNS: Edit and Dynamic URL Redirects: Edit; the other to R2 Buckets, `eavesbard-tofu-state`, with object read and write. The `cloudflare` provider uses the token as it is; for the state bucket, R2's S3 keys come from it by Cloudflare's rule (the access key ID is the token's ID, the secret the hex SHA-256 of the token), so there are no separate R2 keys to keep: the workflows pass the ID as `r2_access_key_id`, and the `run.sh` scripts hold it too. It's the repository secret `CLOUDFLARE_API_TOKEN` (for Actions and for Dependabot) and, on termina, in KDE Wallet (`secret-tool store --label='Cloudflare eavesbard-tofu' service cloudflare token eavesbard-tofu`). Rolling it means updating those three places, and its ID in the workflows and the `run.sh` scripts.
- A scheduled GitHub Actions workflow runs the generator and opens pull requests (7.1).

Suggested layout:

```
/config            tag-map.json, pricing.json, cloudflare.json
/data              tracks.json (generated; do not edit by hand)
/src               app entry point (app.tsx), index.html, settings, player.ts (playback state and actions)
/src/library       index format and validation, tag mapping and index build
/src/audio         mic capture, VAD
/src/stt           Whisper (transformers.js) wrapper; Web Speech alternative
/src/llm           helper LLM for local scene checks (WebGPU worker)
/src/classify      Claude classifier (Anthropic SDK), prompt, cost; local (embedding) classifier
/src/scene         transcript buffer, state machine, track selector
/src/pick          track choosers: Claude (whole track list), local embedding search (worker)
/src/eval          scripted scenarios for checking classifiers, and the local classifier's browser evaluation
/src/director.ts   automatic music: wires listening, classifier, scene and player together
/src/playback      adapter interface, cast.ts, local.ts
/src/timeline.ts   session log, JSONL file or clipboard
/src/ui            Preact components
/scripts           build-index.ts (the generator) and its parsing code
/tools             dev server, shared Bazel macros
/experiments       notes and results per experiment ID
```

The repo contains no audio, but `data/tracks.json` is third-party content: its titles, descriptions and tags are Tabletop Audio's. The README should include a "Third-party content" section stating that the ambiences are by Tabletop Audio under CC BY-NC-ND 4.0, that unmodified copies of the audio are served from Eavesbard's own R2 bucket (`audio.eavesbard.com`), that `data/tracks.json` is generated from tabletopaudio.com, and that none of it is covered by this repo's MIT licence. Tests sit next to the code they test (`*.test.ts`), and their fixtures use invented track entries and pages rather than copied data.

## 9. Experiments and open risks

Each experiment gets a short write-up in `/experiments/<ID>.md` recording what was tried, the result and the decision.

**E1 — Playing from audio.eavesbard.com.**

- Local: play a track from a plain `<audio>` element on `eavesbard.com` and on localhost. Confirm it plays, seeks and fires `ended`.
- Cast: load the same URL into the Default Media Receiver with `contentType: 'audio/mpeg'`. Confirm it plays, and that seeking and track-end events work. Not yet re-tested on a Cast device since switching to `audio.eavesbard.com`.

**E2 — Scraper and tag review.**

- Write the generator and check its output against the site: track count, a sample of titles, descriptions and filenames, and every audio URL returning 206 to a non-CORS range request.
- Review Tabletop Audio's tag facets and genres to finalise the setting list and draft `tag-map.json`.

**E3 — Self-hosting.** Done: the library is hosted in Cloudflare R2 (`eavesbard-audio`) and kept in sync by `scripts/build-index.ts` (section 4, 7.1). Hosting the files in a git repo was ruled out as well above GitHub's size guidelines.

**E4 — Rate limits and the generator.**

- `audio.eavesbard.com`: expected to be a non-issue at about one audio request every ten minutes, served from our own R2 bucket, but confirm across a full-length session.
- Check that the generator works from GitHub Actions runners. Cloudflare may treat datacentre IP addresses differently from the requests tested so far.

**E5 — In-browser Whisper.**

- Compare model sizes on WebGPU on the actual laptop.
- Measure real-time factor, end-to-end latency and transcript quality on real table audio: crosstalk, distance from the mic, background music bleeding in.
- Pick the default model.

**E6 — Microphone.** Compare the laptop's built-in mic with a USB conference or boundary mic at the centre of the table. Check whether music playing through local speakers degrades transcription.

**E7 — Transition feel.** Fade-and-swap over Cast versus crossfade locally. For Cast, check whether the media stream's own volume can be faded instead of the device volume, which would avoid fighting the speaker's own volume controls. Decide whether Cast transitions are acceptable, or whether a custom receiver is worth building later.

**E8 — Haiku baseline.**

- Run real sessions with the Haiku classifier.
- Measure cost per session, classification latency, and how often the scene changes.
- Judge subjectively whether changes feel right.
- Tune the prompt and state-machine parameters.
- This produces the logged dataset for E9.

**E9 — Local classifiers.** Done ([experiments/E9.md](experiments/E9.md)): candidates were scored against hand-labelled scenes (`src/eval/test-set.ts`, 108 held out) rather than Haiku logs, first on a CPU, then on a local GPU through the app's own code. Embeddings alone get 64% of held-out scenes right; nearest-track voting, zero-shot NLI and LLMs under 1B parameters do worse; Gemma 4 E2B blended with the embeddings gets 92% and is what the app uses (7.5). Chrome's built-in Prompt API wasn't tried.

**E11 — Gemma 4 for speech-to-text.** Done ([experiments/E11.md](experiments/E11.md)): Gemma 4 E2B's audio input transcribes worse than Whisper (21% word errors on clean text-to-speech clips, against 11% for base and 7% for small) at the same speed as Whisper small, so Whisper stays. Whisper small is the most accurate, especially with music playing.

**E10 — Browser behaviour over a full session.** On a Mac with default power and lock settings, left untouched, check:

- that the wake lock holds, and the display, screensaver and auto-lock never kick in, with both local and Cast output;
- that the wake lock is re-acquired after switching tabs and back;
- the mic stays live;
- timers keep running;
- the Cast session survives four hours;
- memory use stays flat.

## 10. Milestones

- **M0 — Skeleton:** Bazel-built TypeScript app deployed to GitHub Pages via Actions, with the settings screen, the API key in localStorage, and a manual playback test page for E1.
- **M1 — Library and playback:**
  - the generator and its scheduled job are running, and `data/tracks.json` is committed;
  - the library loader builds the index from it;
  - a manual track picker plays through both adapters.

  Complete E1 to E4 here.

- **M2 — Listening:** mic capture, VAD and in-browser Whisper with a live transcript view. Complete E5 and E6 here.
- **M3 — Automation:**
  - the Haiku classifier, state machine and track selector are wired end to end;
  - the cost meter is working.
- **M4 — Instrumentation:** the timeline (7.9) doubles as the session log, exported as JSONL, and the page is reorganised around it (7.10). Done; next, run E8 over real sessions, and E10 alongside it.
- **M5 — Local classifier experiments:** E9, then decide whether the API key remains necessary. Done: local models are the default, with Gemma 4 E2B (7.5).

Agreed next steps (one local-or-remote choice, music from incompetech, more labelled play) are in [BACKLOG.md](BACKLOG.md).

## 11. Later and out of scope

- Manual DM overrides, and using them as correction labels in the evaluation set.
- Phone remote via a small relay, such as a Cloudflare Worker with WebSockets.
- Syrinscape one-shot sound effects triggered by keywords, via a CORS proxy.
- Patreon alternate versions, which would allow independent music and ambience channels: setting drives the ambience, and intensity drives the music.
- A custom Cast receiver for true crossfades on Cast devices.
