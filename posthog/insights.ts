// Insights for PostHog's "Eavesbard usage" dashboard (DESIGN.md 7.11). The
// query builders come from benbirt/posthog and are typed against
// src/analytics-events.ts, so a chart can only use an event the app sends and
// a property that event has. Passing PRODUCTION_HOST restricts every query to
// eavesbard.com, keeping stray test or fork traffic off the dashboard.
// //posthog:insights writes this as insights.json for dashboard.tf.
// //posthog:insights.check runs each query through PostHog's query API,
// because `tofu plan` does not check queries.

import { dashboard, type Insight } from "@benbirt/posthog-dashboard";
import { PRODUCTION_HOST, type AnalyticsEvent } from "../src/analytics-events.js";

const { trend, funnel } = dashboard<AnalyticsEvent>(PRODUCTION_HOST);

/** The dashboard, row by row. Keys identify the OpenTofu insight instances, so renaming one replaces its insight. */
export const INSIGHTS: Record<string, Insight> = {
  visitors: {
    name: "Visitors per day",
    description:
      "Unique visitors each day. Cookieless, so visitors can't be told apart across days: don't add days up.",
    tile: { x: 0, y: 0, w: 6, h: 5 },
    query: trend("$pageview", { math: "dau", interval: "day" }),
  },
  sessions: {
    name: "Sessions per day",
    description: "Sessions begun each day.",
    tile: { x: 6, y: 0, w: 6, h: 5 },
    query: trend("session_started", { math: "total", interval: "day" }),
  },
  funnel: {
    name: "From visit to music",
    description:
      "Of each day's visitors, how many agreed to downloads, began a session and heard a track, within a day.",
    tile: { x: 0, y: 5, w: 12, h: 6 },
    query: funnel([
      ["$pageview", "Visited"],
      ["downloads_allowed", "Agreed to downloads"],
      ["session_started", "Began a session"],
      ["track_started", "Heard a track"],
    ]),
  },
  tracks_by_host: {
    name: "Tracks played, by host",
    description: "Tracks asked for each week, by the site they're streamed from: the traffic Eavesbard sends each.",
    tile: { x: 0, y: 11, w: 6, h: 5 },
    query: trend("track_started", { math: "total", interval: "week", breakdown: "source" }),
  },
  session_minutes: {
    name: "Session length",
    description: "Average minutes per session, by week (sessions ended by Stop or by closing the page).",
    tile: { x: 6, y: 11, w: 3, h: 5 },
    query: trend("session_ended", { math: "avg", of: "minutes", interval: "week" }),
  },
  tracks_per_session: {
    name: "Tracks per session",
    description: "Average tracks per session, by week.",
    tile: { x: 9, y: 11, w: 3, h: 5 },
    query: trend("session_ended", { math: "avg", of: "tracks", interval: "week" }),
  },
  automatic: {
    name: "Automatic music",
    description: "Sessions with automatic music on (true) or off, last 90 days.",
    tile: { x: 0, y: 16, w: 3, h: 5 },
    query: trend("session_started", { math: "total", interval: "day", breakdown: "automatic", asBars: true }),
  },
  scene_engine: {
    name: "Scene engine",
    description: "Sessions by scene engine (local models or Claude), last 90 days.",
    tile: { x: 3, y: 16, w: 3, h: 5 },
    query: trend("session_started", { math: "total", interval: "day", breakdown: "scene_engine", asBars: true }),
  },
  speech_model: {
    name: "Speech model",
    description: "Sessions by speech model (Whisper size, or the browser's own), last 90 days.",
    tile: { x: 6, y: 16, w: 3, h: 5 },
    query: trend("session_started", { math: "total", interval: "day", breakdown: "speech_model", asBars: true }),
  },
  ended_by: {
    name: "How sessions end",
    description: "Sessions ended by Stop, or by the page closing, last 90 days.",
    tile: { x: 9, y: 16, w: 3, h: 5 },
    query: trend("session_ended", { math: "total", interval: "day", breakdown: "ended_by", asBars: true }),
  },
  model_downloads: {
    name: "First model downloads",
    description: "Models downloaded for the first time in a browser, by model, by week.",
    tile: { x: 0, y: 21, w: 12, h: 5 },
    query: trend("model_downloaded", { math: "total", interval: "week", breakdown: "model" }),
  },
};
