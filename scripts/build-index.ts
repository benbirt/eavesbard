// Generates data/tracks.json from tabletopaudio.com and syncs audio to R2.
//
//   bazel run //scripts:build_index                       # fetch, sync audio, write data/tracks.json
//   bazel run //scripts:build_index -- --from <dir>       # use saved index.html, tags_data.js, dictionary_a.js (no audio sync)
//
// When fetching, checks each track on both hosts and copies any file our bucket
// lacks or whose source copy changed. CLOUDFLARE_API_TOKEN is required only
// when a file needs copying. Tracks we have no copy of are left out.
//
// Exits non-zero, leaving the index untouched, if the scrape looks wrong.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseTracksFile, type IndexedTrack, type TracksFile } from "../src/library/tracks-file.js";
import cloudflare from "../config/cloudflare.json" with { type: "json" };
import { audioUrl } from "../src/tracks.js";
import {
  buildTracks,
  checkResult,
  copyAction,
  eachTrack,
  MAX_MISSING_FILES,
  parseHomepage,
  parseKeywords,
  parseTags,
  sameFile,
  type RemoteFile,
} from "./scrape.js";

const SITE = "https://tabletopaudio.com/";
const USER_AGENT = "eavesbard-index/0.1 (+https://github.com/benbirt/eavesbard)";

interface Sources {
  html: string;
  tagsScript: string;
  dictionaryScript: string;
}

async function get(url: string): Promise<string> {
  const response = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
  if (!response.ok) throw new Error(`GET ${url}: HTTP ${response.status}`);
  return response.text();
}

/** Finds a script's URL on the page by file name, keeping its cache-busting query. */
function scriptUrl(html: string, fileName: string): string {
  const src = new RegExp(`src="([^"]*/${fileName.replace(".", "\\.")}[^"]*)"`).exec(html)?.[1];
  if (!src) throw new Error(`The homepage no longer loads ${fileName}`);
  return new URL(src, SITE).href;
}

async function fetchSources(): Promise<Sources> {
  const html = await get(SITE);
  const [tagsScript, dictionaryScript] = await Promise.all([
    get(scriptUrl(html, "tags_data.js")),
    get(scriptUrl(html, "dictionary_a.js")),
  ]);
  return { html, tagsScript, dictionaryScript };
}

function readSources(dir: string): Sources {
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  return { html: read("index.html"), tagsScript: read("tags_data.js"), dictionaryScript: read("dictionary_a.js") };
}

function readPrevious(path: string): TracksFile | undefined {
  try {
    return parseTracksFile(JSON.parse(readFileSync(path, "utf8")));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

function sameTracks(a: IndexedTrack[], b: IndexedTrack[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// Tabletop Audio's audio host. Uncached requests return 403 unless Referer is SITE.
const SOURCE_AUDIO = "https://sounds.tabletopaudio.com";

const BUCKET = cloudflare.audio_bucket;

async function head(url: string, headers: Record<string, string> = {}): Promise<RemoteFile> {
  try {
    const response = await fetch(url, { method: "HEAD", headers: { "User-Agent": USER_AGENT, ...headers } });
    return {
      status: response.status,
      etag: (response.headers.get("etag") ?? "").replace(/^W\//, "").replaceAll('"', ""),
      length: Number(response.headers.get("content-length") ?? -1),
    };
  } catch {
    return { status: 0, etag: "", length: -1 };
  }
}

/**
 * Downloads a track from Tabletop Audio, checks it matches the source
 * byte-for-byte, and uploads it to our R2 bucket through Cloudflare's API.
 */
async function copy(file: string, source: RemoteFile, token: string): Promise<void> {
  const name = `${encodeURIComponent(file)}.mp3`;
  const response = await fetch(`${SOURCE_AUDIO}/${name}`, { headers: { "User-Agent": USER_AGENT, Referer: SITE } });
  if (!response.ok) throw new Error(`GET ${name}: HTTP ${response.status}`);
  const body = Buffer.from(await response.arrayBuffer());
  const got: RemoteFile = { status: 200, etag: createHash("md5").update(body).digest("hex"), length: body.length };
  if (!sameFile(source, got)) throw new Error(`${name}: the download doesn't match the host's ETag or length`);
  const put = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${cloudflare.account_id}/r2/buckets/${BUCKET}/objects/${name}`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "audio/mpeg",
        "Cache-Control": "public, max-age=31536000",
      },
      body,
    },
  );
  if (!put.ok) throw new Error(`PUT ${name}: HTTP ${put.status} ${await put.text()}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const fromIndex = args.indexOf("--from");
  // `bazel run` starts us in the runfiles tree; write to the real workspace.
  const workspace = process.env["BUILD_WORKSPACE_DIRECTORY"] ?? process.cwd();
  const outPath = resolve(workspace, "data/tracks.json");

  const sources = fromIndex >= 0 ? readSources(resolve(workspace, args[fromIndex + 1] ?? ".")) : await fetchSources();
  const result = buildTracks(
    parseHomepage(sources.html),
    parseTags(sources.tagsScript),
    parseKeywords(sources.dictionaryScript),
  );
  const previous = readPrevious(outPath);

  // Sync audio to our bucket before writing the index, so every indexed track
  // has a copy on our host. Skipped for `--from <dir>`.
  const problems: string[] = [];
  if (fromIndex < 0) {
    const token = process.env["CLOUDFLARE_API_TOKEN"];
    const missing: IndexedTrack[] = [];
    const copied: IndexedTrack[] = [];
    await eachTrack(result.tracks, async (t) => {
      const [source, own] = await Promise.all([
        head(`${SOURCE_AUDIO}/${encodeURIComponent(t.file)}.mp3`, { Referer: SITE }),
        head(audioUrl(t.file)),
      ]);
      const action = copyAction(source, own);
      if (action === "missing") missing.push(t);
      if (action !== "copy") return;
      if (!token) throw new Error(`${t.file} needs copying to ${BUCKET}: set CLOUDFLARE_API_TOKEN`);
      try {
        await copy(t.file, source, token);
        copied.push(t);
        console.log(`Copied ${t.file}.`);
      } catch (err) {
        // A failed copy does not stop the run. Drop the track only if we have no copy yet.
        console.error(err instanceof Error ? err.message : err);
        if (own.status !== 200) missing.push(t);
      }
    });
    missing.sort((a, b) => a.id - b.id);
    if (copied.length > 0) console.log(`Copied ${copied.length} audio files to ${BUCKET}.`);
    if (missing.length > MAX_MISSING_FILES) {
      problems.push(
        `${missing.length} audio files are missing (expected at most ${MAX_MISSING_FILES}): is the audio host down?`,
      );
    } else if (missing.length > 0) {
      console.log(
        `Leaving out ${missing.length} tracks whose audio file is missing: ${missing.map((t) => `${t.id} ${t.title}`).join(", ")}.`,
      );
      const gone = new Set(missing.map((t) => t.id));
      result.tracks = result.tracks.filter((t) => !gone.has(t.id));
    }
  }

  problems.push(...checkResult(result, previous?.tracks.length ?? 0));
  console.log(
    `Found ${result.tracks.length} tracks; ${result.untagged} without tags, ${result.withoutKeywords} without keywords.`,
  );
  if (problems.length > 0) {
    console.error(`Not writing ${outPath}:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    process.exit(1);
  }

  if (previous && sameTracks(previous.tracks, result.tracks)) {
    console.log("No changes.");
    return;
  }
  const file: TracksFile = { generated: new Date().toISOString(), tracks: result.tracks };
  parseTracksFile(file);
  writeFileSync(outPath, JSON.stringify(file, null, 2) + "\n");
  const before = previous?.tracks.length ?? 0;
  console.log(`Wrote ${outPath} (${before} -> ${result.tracks.length} tracks).`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
