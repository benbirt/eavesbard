import cloudflare from "../config/cloudflare.json" with { type: "json" };

export const AUDIO_HOST = `https://${cloudflare.audio_host}`;

export function audioUrl(file: string): string {
  return `${AUDIO_HOST}/${encodeURIComponent(file)}.mp3`;
}
