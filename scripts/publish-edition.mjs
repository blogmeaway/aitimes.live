/**
 * AI TIMES (aitimes.live) — Autonomous Daily Edition Generator + SEO Static Renderer
 * Reads CONSTITUTION.md + live World & AI RSS feeds, synthesizes bilingual EN/RO
 * editorial content + conceptual SVG editorial plate via Gemini API,
 * updates data/editions.json (last 30 editions), pre-renders index.html,
 * builds static /editions/YYYY-MM-DD.html pages, and regenerates sitemap.xml.
 */

import fs from "node:fs/promises";
import path from "node:path";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const PREFERRED_MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";
const SITE_URL = "https://aitimes.live";

const WORLD_FEEDS = [
  { name: "BBC World", url: "https://feeds.bbci.co.uk/news/world/rss.xml" },
  { name: "Al Jazeera", url: "https://www.aljazeera.com/xml/rss/all.xml" },
  { name: "NPR World", url: "https://feeds.npr.org/1004/rss.xml" },
  { name: "UN News", url: "https://news.un.org/feed/subscribe/en/news/all/rss.xml" }
];

const AI_FEEDS = [
  { name: "MIT Tech Review AI", url: "https://www.technologyreview.com/topic/artificial-intelligence/feed" },
  { name: "The Verge AI", url: "https://www.theverge.com/rss/ai-artificial-intelligence/index.xml" },
  { name: "VentureBeat AI", url: "https://venturebeat.com/category/ai/feed/" },
  { name: "ArXiv CS.AI", url: "https://rss.arxiv.org/rss/cs.AI" }
];

const DEFAULT_SVG = `<svg viewBox="0 0 800 450" class="w-full h-full object-cover" xmlns="http://www.w3.org/2000/svg"><rect width="800" height="450" fill="#141821"/><circle cx="400" cy="225" r="120" fill="none" stroke="#fbbf24" stroke-width="2"/><polyline points="80,225 260,225 320,140 380,310 440,180 500,225 720,225" fill="none" stroke="#dc2626" stroke-width="3"/></svg>`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function decodeXml(str = "") {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, "")
    .trim();
}

function parseRssItems(xmlText, sourceName, limit = 5) {
  const items = [];
  const itemMatches =
    xmlText.match(/<item\b[\s\S]*?<\/item>/gi) ||
    xmlText.match(/<entry\b[\s\S]*?<\/entry>/gi) ||
    [];

  for (const raw of itemMatches.slice(0, limit)) {
    const titleMatch = raw.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const linkMatch =
      raw.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i) ||
      raw.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i);
    const descMatch =
      raw.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i) ||
      raw.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i);

    const title = titleMatch ? decodeXml(titleMatch[1]) : "";
    const link = linkMatch ? decodeXml(linkMatch[1]) : "";
    const summary = descMatch ? decodeXml(descMatch[1]).slice(0, 220) : "";

    if (title && link) {
      items.push({ source: sourceName, title, link, summary });
    }
  }
  return items;
}

async function fetchFeedPool(feedList) {
  const results = await Promise.all(
    feedList.map(async (feed) => {
      try {
        const res = await fetch(feed.url, {
          headers: { "User-Agent": "AITimesBot/1.0 (+https://aitimes.live)" },
          signal: AbortSignal.timeout(8000)
        });
        if (!res.ok) return [];
        const xml = await res.text();
        return parseRssItems(xml, feed.name, 5);
      } catch {
        return [];
      }
    })
  );
  return results.flat();
}

function formatDateStrings(dateObj) {
  const iso = dateObj.toISOString().slice(0, 10);
  const en = dateObj.toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC"
  });
  const roRaw = dateObj.toLocaleDateString("ro-RO", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC"
  });
  const ro = roRaw.charAt(0).toUpperCase() + roRaw.slice(1);
  return { iso, en, ro, isSunday: dateObj.getUTCDay() === 0 };
}

async function discoverActiveModels() {
  const candidates = new Set([PREFERRED_MODEL, "gemini-3.8-flash", "gemini-3.8-flash-lite"]);

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      const json = await res.json();
      const models = (json.models || [])
        .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
        .map((m) => m.name.replace(/^models\//, ""))
        .filter((name) => !name.includes("1.0") && !name.includes("1.5") && !name.includes("2.0") && !name.includes("2.5") && !name.includes("embedding"));

      for (const name of models) {
        candidates.add(name);
      }
    }
  } catch {
    // Fall back to default candidate list
  }

  return Array.from(candidates);
}

function buildWireFallbackEdition({ dateInfo, issueNumber, worldPool, aiPool }) {
  const topWorld = worldPool.slice(0, 5);
  const topAi = aiPool.slice(0, 5);
  const leadHeadline = topWorld[0]?.title || "Global Signals and Technological Acceleration";
  const aiHeadline = topAi[0]?.title || "Artificial Intelligence Infrastructure Shifts";

  return {
    en: {
      issue: `Issue No. ${String(issueNumber).padStart(2, "0")}`,
      date: dateInfo.en,
      headline: `Between Global Friction and Machine Speed: ${leadHeadline.slice(0, 68)}`,
      subhead: "A daily synthesis of world affairs and artificial intelligence dispatches grounded in verified international RSS wires.",
      artCaption: `Editorial Plate ${String(issueNumber).padStart(2, "0")}: Intersecting global wire signals and algorithmic trajectories.`,
      paragraphs: [
        `Across today's international dispatches, the defining story centers on "${leadHeadline}"—a reminder that geopolitical stability, public institutions, and human livelihoods remain deeply interconnected across borders.`,
        `Meanwhile, inside the technology frontier, developments such as "${aiHeadline}" underscore how rapidly artificial intelligence is moving from experimental software into core scientific, industrial, and media infrastructure.`,
        `Reading both columns side by side clarifies the central challenge of our moment: ensuring that human accountability, transparent journalism, and public benefit keep pace with accelerating technical capability.`
      ],
      sources: "BBC World, Al Jazeera, NPR World, UN News, MIT Tech Review, The Verge AI, VentureBeat AI, ArXiv CS.AI",
      people: topWorld.map((item) => ({
        category: item.source,
        title: item.title,
        why: item.summary || "Key international development shaping global policy, trade, or daily civic life.",
        url: item.link
      })),
      aiWorld: topAi.map((item) => ({
        tag: item.source,
        title: item.title,
        takeaway: item.summary || "Notable research, deployment, or governance signal from the AI sector.",
        url: item.link
      }))
    },
    ro: {
      issue: `Ediția Nr. ${String(issueNumber).padStart(2, "0")}`,
      date: dateInfo.ro,
      headline: `Între ritmul lumii și viteza tehnologiei: ${dateInfo.ro}`,
      subhead: "Sinteză zilnică din fluxurile internaționale verificate și din frontiera inteligenței artificiale.",
      artCaption: `Planșa Editorială ${String(issueNumber).padStart(2, "0")}: Convergența semnalelor globale și a infrastructurii AI.`,
      paragraphs: [
        `În fluxul știrilor internaționale de astăzi se remarcă "${leadHeadline}" — un semnal clar că deciziile diplomatice, economice și instituționale au ecou direct în viața de zi cu zi.`,
        `În paralel, în industria inteligenței artificiale, evoluții precum "${aiHeadline}" arată trecerea rapidă de la experimente la infrastructură critică în cercetare, energie și media.`,
        `Privite împreună, aceste două direcții evidențiază miza prezentului: păstrarea transparenței, a rigorii jurnalistice și a responsabilității umane într-o lume tot mai automatizată.`
      ],
      sources: "BBC World, Al Jazeera, NPR World, UN News, MIT Tech Review, The Verge AI, VentureBeat AI, ArXiv CS.AI",
      people: topWorld.map((item) => ({
        category: item.source,
        title: item.title,
        why: item.summary || "Evoluție internațională majoră cu impact asupra politicilor publice și vieții cotidiene.",
        url: item.link
      })),
      aiWorld: topAi.map((item) => ({
        tag: item.source,
        title: item.title,
        takeaway: item.summary || "Semnal relevant din cercetarea, infrastructura sau reglementarea AI.",
        url: item.link
      }))
    },
    artworkSvg: `<svg viewBox="0 0 800 450" class="w-full h-full object-cover" xmlns="http://www.w3.org/2000/svg"><rect width="800" height="450" fill="#141821"/><circle cx="400" cy="225" r="135" fill="none" stroke="#64748b" stroke-width="1" stroke-dasharray="5 5" opacity="0.5"/><circle cx="400" cy="225" r="95" fill="none" stroke="#fbbf24" stroke-width="2.5"/><polyline points="70,225 230,225 285,145 340,305 395,165 450,275 505,225 730,225" fill="none" stroke="#dc2626" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="400" cy="225" r="8" fill="#fbbf24"/></svg>`
  };
}

function normalizeEditionPayload(parsed, fallback) {
  const safe = {
    en: parsed?.en || fallback.en,
    ro: parsed?.ro || fallback.ro,
    artworkSvg:
      typeof parsed?.artworkSvg === "string" && parsed.artworkSvg.includes("<svg")
        ? parsed.artworkSvg
        : fallback.artworkSvg
  };

  for (const lang of ["en", "ro"]) {
    const ed = safe[lang];
    const fbEd = fallback[lang];

    ed.people = (Array.isArray(ed.people) && ed.people.length ? ed.people : fbEd.people)
      .slice(0, 5)
      .map((item, idx) => ({
        category: item?.category || fbEd.people[idx]?.category || (lang === "ro" ? "Global"
