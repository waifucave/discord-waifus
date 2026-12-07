import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { listDocs, readDoc } from "../docsKb.js";

const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "docs", "assistant-skills");
export const GlossaryQuerySchema = z.object({
  query: z.string().trim().min(1).max(2000),
  type: z.enum(["tool", "skill", "docs"]).optional(),
  maxResults: z.number().int().min(1).max(20).optional(),
  offset: z.number().int().min(0).max(1_000_000).optional()
}).strict();
export type GlossaryQuery = z.infer<typeof GlossaryQuerySchema>;
export type GlossaryEntry = { type: "tool" | "skill" | "docs"; id: string; title: string; description: string; deferred?: boolean; searchText?: string };
export const GLOSSARY_RESULT_MAX_CHARS = 16_000;
type Match = { entry: GlossaryEntry; exact: boolean };
export type GlossaryResolution = { matches: Match[]; unresolved: string[]; omitted: string[] };


// Domain concept expansion complements lexical ranking without a second model call, network or API key.
// Keep aliases grouped by intent, not individual tool names, so paraphrases also find docs and skills.
const CONCEPTS = [
  "ban banned banning blacklist block exclude evict permanent exclusion",
  "unban unblock pardon reinstate appeal remove ban restore access",
  "kick eject remove expel boot member",
  "timeout mute timed silence suspend cooldown communication disabled",
  "untimeout unmute resume clear timeout remove timeout",
  "role roles rank assign grant give revoke remove permissions moderator hierarchy",
  "message messages post posts chat delete purge clear clean cleanup spam",
  "slowmode slow rate limit cooldown flood spam channel",
  "lock lockdown freeze restrict channel send permission",
  "unlock reopen restore channel send permission",
  "thread archive archived unarchive lock discussion forum",
  "nickname rename nick display name",
  "moderation moderate moderator mod staff enforcement discipline safety ban kick timeout",
  "member members users people person participant directory lookup find search",
  "waifu character persona personality identity cast bot assistant",
  "profile avatar pfp banner picture bio image application username nickname sync",
  "memory context compact summarize summary reset life short term",
  "wakeup reminder watch timer schedule alarm cancel stop",
  "file files notes home folder document delete write edit",
  "model models inference provider api key credentials effort budget cost usage",
  "remote pairing pair device connection invitation trust access diagnostics reconnect",
  "discord server guild channel room setup bot token connect"
].map((group) => new Set(group.split(/\s+/u)));
const STOP = new Set("a an and are as at be by can could do for from have how i in is it me my of on or our please should that the their then this to use want what when where which who will with would you your".split(" "));
function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length > 1 && !STOP.has(word));
}
function frequencies(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const word of tokens(text)) out.set(word, (out.get(word) ?? 0) + 1);
  return out;
}
export async function readAssistantSkill(id: string): Promise<{ id: string; title: string; description: string; content: string } | undefined> {
  if (!/^[a-z0-9-]+$/u.test(id)) return undefined;
  try {
    const content = await readFile(path.join(SKILL_DIR, `${id}.md`), "utf8");
    const title = content.match(/^# (.+)$/mu)?.[1] ?? id;
    const description = content.split("\n").find((line) => line.trim() && !line.startsWith("#"))?.trim() ?? title;
    return { id, title, description, content };
  } catch { return undefined; }
}
async function skillEntries(): Promise<GlossaryEntry[]> {
  const files = (await readdir(SKILL_DIR)).filter((file) => /^[a-z0-9-]+\.md$/u.test(file)).sort();
  const results: GlossaryEntry[] = [];
  for (const file of files) {
    const skill = await readAssistantSkill(file.slice(0, -3));
    if (skill) results.push({ type: "skill", id: skill.id, title: skill.title, description: skill.description, searchText: skill.content });
  }
  return results;
}

/** Hybrid exact/name, lexical IDF, normalized document frequency, and domain-semantic expansion. */
export function rankGlossary(entries: GlossaryEntry[], options: GlossaryQuery): GlossaryEntry[] {
  const candidates = entries.filter((entry) => !options.type || entry.type === options.type);
  const query = [...new Set(tokens(options.query))];
  const normalizedQuery = query.join(" ");
  const records = candidates.map((entry) => ({ entry, title: frequencies(`${entry.id} ${entry.title}`), description: frequencies(entry.description), body: frequencies(entry.searchText ?? "") }));
  const idf = (word: string) => Math.log(1 + (records.length + 1) / (1 + records.filter((r) => r.title.has(word) || r.description.has(word) || r.body.has(word)).length));
  const expanded = new Map<string, number>();
  for (const term of query) for (const group of CONCEPTS) if (group.has(term)) for (const alias of group) if (!query.includes(alias)) expanded.set(alias, 0.22);
  const scored = records.map((r) => {
    const weighted = (word: string, weight: number) => weight * idf(word) * (4 * Math.min(1, r.title.get(word) ?? 0) + 2 * Math.min(1, r.description.get(word) ?? 0) + Math.min(1.5, Math.log1p(r.body.get(word) ?? 0) / 2));
    let score = query.reduce((sum, word) => sum + weighted(word, 1), 0);
    // Alias score is capped so a broad concept cannot swamp precise words.
    score += Math.min(4, [...expanded].reduce((sum, [word, weight]) => sum + weighted(word, weight), 0));
    if (normalizedQuery && tokens(r.entry.id).join(" ") === normalizedQuery) score += 50;
    else if (normalizedQuery && tokens(`${r.entry.title} ${r.entry.description}`).join(" ").includes(normalizedQuery)) score += 4;
    return { entry: r.entry, score };
  });
  return scored.filter((r) => r.score > 0).sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id)).slice(0, options.maxResults ?? 5).map(({ entry }) => entry);
}

function keyOf(entry: GlossaryEntry): string { return `${entry.type}:${entry.id}`; }
const normalizeName = (name: string) => name.trim().toLowerCase().replace(/\s+/gu, " ");

/** Exact names load the object; natural-language phrases rank the deferred/catalog entries. */
export async function resolveGlossary(tools: GlossaryEntry[], options: GlossaryQuery): Promise<GlossaryResolution> {
  const parts = options.query.split(",").map((text) => text.trim()).filter(Boolean);
  if (!parts.length || parts.length > 20) throw new Error("Provide 1–20 comma-separated names or queries.");
  if (options.offset !== undefined && parts.length !== 1) throw new Error("Use offset with one exact document or skill name at a time.");
  const limit = options.maxResults ?? Math.min(20, Math.max(5, parts.length));
  const entries: GlossaryEntry[] = options.type && options.type !== "tool" ? [] : [...tools];
  if (!options.type || options.type === "docs") {
    for (const doc of await listDocs()) {
      const body = await readDoc(doc.slug);
      if (body) entries.push({ type: "docs", id: doc.slug, title: doc.title, description: doc.description, searchText: body.content });
    }
  }
  if (!options.type || options.type === "skill") entries.push(...await skillEntries());
  const unresolved: string[] = [], omitted: string[] = [];
  const exacts: Match[] = [];
  const searches: Match[][] = [];
  for (const part of parts) {
    // A namespace is an explicit name request, not a fuzzy search. This also disambiguates
    // a doc and a skill with the same ID, such as remote-access.
    const qualified = /^(tool|skill|docs|doc):\s*(.+)$/iu.exec(part);
    const prefix = qualified?.[1]?.toLowerCase();
    const type = prefix === "doc" ? "docs" : prefix as GlossaryEntry["type"] | undefined;
    if (type && options.type && type !== options.type) { unresolved.push(part); continue; }
    const requested = normalizeName(qualified?.[2] ?? part);
    const candidates = entries.filter((entry) => !(type ?? options.type) || entry.type === (type ?? options.type));
    const exact = candidates.filter((entry) => normalizeName(entry.id) === requested || normalizeName(entry.title) === requested || (entry.type !== "tool" && `${normalizeName(entry.id)}.md` === requested));
    if (exact.length) { exacts.push(...exact.map((entry) => ({ entry, exact: true }))); continue; }
    if (qualified || options.offset !== undefined) { unresolved.push(part); continue; }
    const ranked = rankGlossary(candidates.filter((entry) => entry.type !== "tool" || entry.deferred), { query: part, maxResults: limit });
    if (!ranked.length) unresolved.push(part);
    else searches.push(ranked.map((entry) => ({ entry, exact: false })));
  }
  const matches: Match[] = [];
  const seen = new Set<string>();
  const append = (match: Match) => {
    const key = keyOf(match.entry);
    if (seen.has(key)) return;
    seen.add(key);
    if (matches.length < limit) matches.push(match);
    else if (match.exact) omitted.push(key);
  };
  // Resolve every exact name before using remaining slots on search results. Search phrases
  // share those slots round-robin so one broad phrase cannot monopolize a mixed query.
  for (const match of exacts) append(match);
  for (let round = 0; round < limit && matches.length < limit; round++) {
    for (const bucket of searches) {
      if (matches.length === limit) break;
      if (bucket[round]) append(bucket[round]!);
    }
  }
  if (options.offset !== undefined) {
    if (exacts.length !== 1 || matches.length !== 1 || !matches[0]!.exact || matches[0]!.entry.type === "tool") {
      throw new Error("Offset requires an unambiguous exact doc or skill name (use docs: or skill:). ");
    }
    if (options.offset > (matches[0]!.entry.searchText?.length ?? 0)) throw new Error("Offset is beyond the end of this entry.");
  }
  return { matches, unresolved, omitted };
}

type ResultRow = Omit<GlossaryEntry, "searchText"> & {
  match: "exact" | "search";
  available?: "always" | "next_round";
  content?: string;
  offset?: number;
  nextOffset?: number;
  totalLength?: number;
};

/** Return whole valid JSON, with fair bounded content pages for multiple exact docs/skills. */
export function formatGlossary(resolution: GlossaryResolution, options: GlossaryQuery): string {
  const load: Array<{ row: ResultRow; body: string; start: number }> = [];
  const results: ResultRow[] = resolution.matches.map(({ entry: { searchText, ...entry }, exact }) => {
    const row: ResultRow = { ...entry, description: entry.description.slice(0, resolution.matches.length > 12 ? 100 : 160), match: exact ? "exact" : "search" };
    if (entry.type === "tool") row.available = entry.deferred ? "next_round" : "always";
    if (exact && entry.type !== "tool" && searchText !== undefined) {
      const start = options.offset ?? 0;
      row.content = "";
      row.offset = start;
      row.totalLength = searchText.length;
      // Reserve the longest cursor before allocating the content budget.
      row.nextOffset = searchText.length;
      load.push({ row, body: searchText, start });
    }
    return row;
  });
  const response = { results, ...(resolution.unresolved.length ? { unresolved: resolution.unresolved } : {}), ...(resolution.omitted.length ? { omitted: resolution.omitted } : {}) };
  for (const [index, { row, body, start }] of load.entries()) {
    const budget = Math.max(0, Math.floor((GLOSSARY_RESULT_MAX_CHARS - JSON.stringify(response).length) / (load.length - index)));
    // JSON encoding may expand quotes, backslashes or control characters. Measure the actual
    // encoded length so the model never receives a truncated/malformed JSON payload.
    let low = 0, high = body.length - start;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (JSON.stringify(body.slice(start, start + middle)).length - 2 <= budget) low = middle;
      else high = middle - 1;
    }
    let end = start + low;
    // Avoid splitting a UTF-16 surrogate pair across pages.
    if (end > start && end < body.length && /[\uD800-\uDBFF]/u.test(body[end - 1]!)) end--;
    row.content = body.slice(start, end);
    if (end < body.length) row.nextOffset = end;
    else delete row.nextOffset;
  }
  return JSON.stringify(response);
}
