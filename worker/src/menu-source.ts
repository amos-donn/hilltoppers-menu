/**
 * The menu build, run by the Worker's own five-minute cron.
 *
 * GitHub's scheduler dropped almost every run of the update workflow (two
 * scheduled runs in two days instead of 288), so the menu it committed was a
 * day old and today's day was missing. The Worker already ticks every five
 * minutes, so it reads the dining source itself, parses the same data the
 * script did, and publishes the result to KV. The pages and the status check
 * read that public file from the Worker; the copy on GitHub Pages stays as a
 * fallback. Nothing here needs a secret or a token.
 *
 * The parser follows `scripts/fetch-menu.mjs`: the source's own date and meal
 * ids, the two serving lines per meal, and each served dish's nutrition, diet
 * and allergen labels, ingredients and portion. The HTML is machine-generated
 * and regular, so a small scanner over its tags is enough and stays cheap
 * enough for the free plan's CPU limit.
 */

import { corsHeaders, json, preflight } from './http';

export const SOURCE_MENU_URL = 'https://menus.tenkites.com/eliorna/d0358';
export const PAGES_MENU_ALL_URL = 'https://amos-donn.github.io/hilltoppers-menu/menu-all.json';

/** KV keys in the STATUS_KV namespace the deploy already binds. */
export const KV_MENU_ALL = 'menu:all';
export const KV_MENU_BUILD = 'menu:build';
/** The last source day that was published, so an idle tick compares a few KB. */
export const KV_MENU_STATE = 'menu:state';
/** The date last written to D1's menu copy, so the sync runs once per day. */
export const KV_MENU_SYNCED = 'menu:synced';

export const MEALS = ['breakfast', 'lunch', 'dinner'] as const;
export const STATIONS = ['classicKitchen', 'globalFare'] as const;

export const STATION_SECTIONS = {
  globalFare: ['Global Fare', 'Jumpstart'],
  classicKitchen: ['Classic Kitchen', 'Sweet Shop', 'Soupside'],
} as const;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ZERO_GUID = '00000000-0000-0000-0000-000000000000';
const FETCH_TIMEOUT_MS = 20_000;
const NO_STORE = { 'Cache-Control': 'no-store' };
const MENU_CACHE = { 'Cache-Control': 'public, max-age=60' };

export interface SourceMeta {
  date: string;
  locationGuid: string;
  /** The meal the default page is showing, so its HTML can be reused. */
  menuGuid: string;
  mealIds: Record<string, string>;
}

export interface SourceDish {
  id: string;
  name: string;
  section: string;
  portion: string;
  nutrients: string[][];
  labels: [string, string][];
  ingredients: string[];
}

export interface SourceMeal {
  globalFare: Array<{ id: string; name: string }>;
  classicKitchen: Array<{ id: string; name: string }>;
}

export interface SourceDay {
  date: string;
  meals: Record<string, SourceMeal>;
  details: Map<string, SourceDish>;
  /** True when the source page says the hall serves no menu that day. */
  closed?: boolean;
}

export interface ParsedMealPage {
  recipes: SourceDish[];
  details: Map<string, SourceDish>;
  globalFare: Array<{ id: string; name: string }>;
  classicKitchen: Array<{ id: string; name: string }>;
}

export interface MenuAllFile {
  updatedAt: string | null;
  source: string;
  menuDates: string[];
  days: Record<string, unknown>;
  dishes: Record<string, unknown>;
  /** Dates the source reported as having no menu. No day or dish is invented. */
  closedDays: string[];
}

export interface PublishEnv {
  STATUS_KV?: KVNamespace;
}

export interface PublishDeps {
  fetch?: typeof fetch;
  now?: number;
  sourceUrl?: string;
  pagesUrl?: string;
}

export interface PublishResult {
  ok: boolean;
  date: string | null;
  changed: boolean;
  days: number;
  dishes: number;
  closed?: boolean;
  error?: string;
}

/* ---------- HTML helpers ---------- */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const hex = code[1].toLowerCase() === 'x';
      const point = hex ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(point) && point > 0 && point <= 0x10ffff
        ? String.fromCodePoint(point)
        : whole;
    }
    const named = NAMED_ENTITIES[code.toLowerCase()];
    return named === undefined ? whole : named;
  });
}

function textOf(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, '')).trim();
}

export function attrOf(tag: string, name: string): string | null {
  const quoted =
    new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i').exec(tag) ||
    new RegExp(`\\b${name}\\s*=\\s*'([^']*)'`, 'i').exec(tag);
  if (quoted) return decodeEntities(quoted[1]);
  const bare = new RegExp(`\\b${name}\\s*=\\s*([^\\s"'>]+)`, 'i').exec(tag);
  return bare ? decodeEntities(bare[1]) : null;
}

const norm = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');

/** The inner HTML of the first element whose start tag carries `marker`. */
function innerByMarker(block: string, marker: string, tagName: string): string | null {
  const pos = block.indexOf(marker);
  if (pos === -1) return null;
  const openStart = block.lastIndexOf('<', pos);
  const openEnd = block.indexOf('>', pos);
  if (openStart === -1 || openEnd === -1) return null;
  const close = block.indexOf(`</${tagName}>`, openEnd + 1);
  return close === -1 ? '' : block.slice(openEnd + 1, close);
}

function textByMarker(block: string, marker: string, tagName: string): string {
  const inner = innerByMarker(block, marker, tagName);
  return inner === null ? '' : textOf(inner);
}

function settingValue(html: string, key: string): string | undefined {
  const pos = html.indexOf(key);
  if (pos === -1) return undefined;
  const eq = html.indexOf('=', pos + key.length);
  if (eq === -1) return undefined;
  const quote = html.indexOf("'", eq);
  if (quote === -1) return undefined;
  const end = html.indexOf("'", quote + 1);
  return end === -1 ? undefined : html.slice(quote + 1, end);
}

/* ---------- source parsing (same rules as scripts/fetch-menu.mjs) ---------- */

export function parseBaseMeta(html: string): SourceMeta {
  const date = settingValue(html, 'k10.settings.menu.date');
  const locationGuid = settingValue(html, 'k10.settings.menu.location.guid');
  if (!date || !locationGuid) {
    throw new Error('Cannot parse the menu date or location from the source page');
  }
  const menuGuid = settingValue(html, 'k10.settings.menu.guid') || '';

  const mealIds: Record<string, string> = {};
  const needle = 'k10-menu-selector__option';
  let pos = 0;
  while ((pos = html.indexOf(needle, pos)) !== -1) {
    const before = html.charAt(pos - 1);
    const after = html.charAt(pos + needle.length);
    if (/[A-Za-z0-9_-]/.test(before) || /[A-Za-z0-9_-]/.test(after)) {
      pos += needle.length;
      continue;
    }
    const tagStart = html.lastIndexOf('<', pos);
    const tagEnd = html.indexOf('>', pos);
    if (tagStart === -1 || tagEnd === -1) break;
    const id = (attrOf(html.slice(tagStart, tagEnd + 1), 'data-menu-identifier') || '').trim();
    const close = html.indexOf('</div>', tagEnd + 1);
    const name = norm(textOf(close === -1 ? '' : html.slice(tagEnd + 1, close)));
    if (name && id) mealIds[name] = id;
    pos = tagEnd + 1;
  }
  return { date, locationGuid, menuGuid, mealIds };
}

function labelNameFromTitle(title: string): string {
  const trimmed = String(title || '')
    .replace(/^Contains\s+/i, '')
    .replace(/^Suitable for\s+/i, '')
    .trim();
  return trimmed.split(/\s+or\s+/i)[0].trim();
}

function labelNameFromSrc(src: string): string {
  const base = String(src || '').split('/').pop() || '';
  const match =
    base.match(/AllergenIcons_color_([A-Za-z]+?)png\.png$/i) ||
    base.match(/AllergenIcons_color_([A-Za-z]+?)(?:png)?\.png$/i);
  return match ? match[1] : '';
}

export function splitIngredients(text: string): string[] {
  const raw = String(text || '')
    .replace(/^\s*ingredients?\s*:/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return [];

  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of raw) {
    if (char === '(' || char === '[') depth += 1;
    else if (char === ')' || char === ']') depth = Math.max(0, depth - 1);

    if (char === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

export function parseLabelNames(html: string): Map<string, string> {
  const names = new Map<string, string>();
  let pos = 0;
  while ((pos = html.indexOf('data-label-name', pos)) !== -1) {
    const tagStart = html.lastIndexOf('<', pos);
    const tagEnd = html.indexOf('>', pos);
    if (tagStart === -1 || tagEnd === -1) break;
    const tag = html.slice(tagStart, tagEnd + 1);
    const id = String(attrOf(tag, 'data-label-id') || '').trim();
    const name = String(attrOf(tag, 'data-label-name') || '').trim();
    if (id && name && !names.has(id)) names.set(id, name);
    pos = tagEnd + 1;
  }
  return names;
}

function parseNutrients(block: string): string[][] {
  const nutrients: string[][] = [];
  const needle = 'k10-popover__nutrients-table__tr';
  let pos = 0;
  while ((pos = block.indexOf(needle, pos)) !== -1) {
    const trEnd = block.indexOf('>', pos);
    const close = block.indexOf('</tr>', trEnd + 1);
    if (trEnd === -1 || close === -1) break;
    const body = block.slice(trEnd + 1, close);
    const cells: string[] = [];
    let cellPos = 0;
    while ((cellPos = body.indexOf('<td', cellPos)) !== -1) {
      const tdEnd = body.indexOf('>', cellPos);
      const tdClose = tdEnd === -1 ? -1 : body.indexOf('</td>', tdEnd + 1);
      if (tdEnd === -1 || tdClose === -1) break;
      cells.push(textOf(body.slice(tdEnd + 1, tdClose)));
      cellPos = tdClose + 5;
    }
    if (cells.length >= 2 && cells[0]) {
      nutrients.push([cells[0], cells[1], cells.length > 2 ? cells[2] : '']);
    }
    pos = close + 5;
  }
  return nutrients;
}

function parseDishLabels(
  block: string,
  startTag: string,
  knownLabels: Map<string, string>
): [string, string][] {
  const ids = (attrOf(startTag, 'data-labels') || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const labels: [string, string][] = [];
  let index = 0;
  const marker = 'class="k10-recipe__label"';
  let pos = 0;
  while ((pos = block.indexOf(marker, pos)) !== -1) {
    const openEnd = block.indexOf('>', pos);
    const close = openEnd === -1 ? -1 : block.indexOf('</div>', openEnd + 1);
    if (openEnd === -1 || close === -1) break;
    const holder = block.slice(openEnd + 1, close);
    let imgPos = 0;
    while ((imgPos = holder.indexOf('<img', imgPos)) !== -1) {
      const imgEnd = holder.indexOf('>', imgPos);
      if (imgEnd === -1) break;
      const tag = holder.slice(imgPos, imgEnd + 1);
      const labelId = ids[index] || '';
      index += 1;
      const labelName =
        (labelId && knownLabels.get(labelId)) ||
        labelNameFromTitle(String(attrOf(tag, 'title') || '')) ||
        labelNameFromSrc(String(attrOf(tag, 'src') || ''));
      imgPos = imgEnd + 1;
      if (!labelName) continue;
      if (labels.some((entry) => entry[1].toLowerCase() === labelName.toLowerCase())) continue;
      labels.push([labelId, labelName]);
    }
    pos = close + 6;
  }
  return labels;
}

/**
 * The meal page's two serving lines and the detail for each dish they serve.
 *
 * Only the station courses are scanned in full: the source page carries every
 * recipe for the day (Sixty-odd dishes with their nutrition), but the public
 * file needs detail only for the dishes on the two serving lines. That keeps
 * the parse inside the free plan's small per-invocation CPU budget while
 * following the same rules as scripts/fetch-menu.mjs.
 */
export function parseMealPage(html: string): ParsedMealPage {
  const courseStarts: number[] = [];
  let found = 0;
  const courseNeedle = 'k10-course_level_1';
  while ((found = html.indexOf(courseNeedle, found)) !== -1) {
    const before = html.charAt(found - 1);
    const after = html.charAt(found + courseNeedle.length);
    if (!/[A-Za-z0-9_-]/.test(before) && !/[A-Za-z0-9_-]/.test(after)) {
      const start = html.lastIndexOf('<div', found);
      if (start !== -1) courseStarts.push(start);
    }
    found += courseNeedle.length;
  }

  const courses: Array<{ start: number; end: number; name: string; recipes: SourceDish[] | null }> =
    courseStarts.map((start, index) => {
      const end = index + 1 < courseStarts.length ? courseStarts[index + 1] : html.length;
      const head = html.slice(start, Math.min(end, start + 2000));
      return {
        start,
        end,
        name: textByMarker(head, 'k10-course__name_level_1', 'div'),
        recipes: null,
      };
    });

  // The label filter panel sits above the courses; no need to scan the whole page.
  const knownLabels = parseLabelNames(html.slice(0, courseStarts[0] ?? html.length));

  const courseRecipes = (course: (typeof courses)[number]): SourceDish[] => {
    if (course.recipes) return course.recipes;
    const block = html.slice(course.start, course.end);
    const starts: Array<{ index: number; tag: string }> = [];
    let pos = 0;
    const recipeNeedle = 'k10-recipe_menu-item';
    while ((pos = block.indexOf(recipeNeedle, pos)) !== -1) {
      const start = block.lastIndexOf('<div', pos);
      const tagEnd = block.indexOf('>', pos);
      if (start === -1 || tagEnd === -1) break;
      starts.push({ index: start, tag: block.slice(start, tagEnd + 1) });
      pos = tagEnd + 1;
    }

    const dishes: SourceDish[] = [];
    for (let index = 0; index < starts.length; index += 1) {
      const start = starts[index].index;
      const end = index + 1 < starts.length ? starts[index + 1].index : block.length;
      const recipe = block.slice(start, end);
      const name = textByMarker(recipe, 'class="k10-recipe__name"', 'span');
      if (!name) continue;
      const tag = starts[index].tag;
      const id = (attrOf(tag, 'data-recipe-identifier') || '').trim() || `name-${norm(name)}`;
      dishes.push({
        id,
        name,
        section: course.name,
        portion: textByMarker(recipe, 'class="k10-popover__recipe-portion-size"', 'div'),
        nutrients: parseNutrients(recipe),
        labels: parseDishLabels(recipe, tag, knownLabels),
        ingredients: splitIngredients(
          textByMarker(recipe, 'class="k10-popover__ingredients"', 'div')
        ),
      });
    }
    course.recipes = dishes;
    return dishes;
  };

  const stationDishes = (sections: readonly string[]): SourceDish[] => {
    const seen = new Set<string>();
    const served: SourceDish[] = [];
    for (const section of sections) {
      const target = norm(section);
      const course = courses.find((entry) => norm(entry.name) === target);
      if (!course) continue;
      for (const dish of courseRecipes(course)) {
        if (seen.has(dish.id)) continue;
        seen.add(dish.id);
        served.push(dish);
      }
    }
    return served;
  };

  const globalFare = stationDishes(STATION_SECTIONS.globalFare);
  const classicKitchen = stationDishes(STATION_SECTIONS.classicKitchen);
  const servedIds = new Set([...globalFare, ...classicKitchen].map((dish) => dish.id));

  // The detail map is in page order, preferring a copy that carries nutrition,
  // the same rule collectRecipeDetails used on the whole page.
  const recipes: SourceDish[] = [];
  for (const course of courses) {
    if (!course.recipes) continue;
    for (const dish of course.recipes) if (servedIds.has(dish.id)) recipes.push(dish);
  }
  const details = new Map<string, SourceDish>();
  for (const dish of recipes) {
    const existing = details.get(dish.id);
    if (!existing || (!existing.nutrients.length && dish.nutrients.length)) {
      details.set(dish.id, dish);
    }
  }

  return {
    recipes,
    details,
    globalFare: globalFare.map((dish) => ({ id: dish.id, name: dish.name })),
    classicKitchen: classicKitchen.map((dish) => ({ id: dish.id, name: dish.name })),
  };
}

export function buildDayUrl(date: string): string {
  const url = new URL(SOURCE_MENU_URL);
  url.searchParams.set('mldate', date);
  return url.toString();
}

function buildMealUrl(meta: SourceMeta, menuGuid: string): string {
  const url = new URL(SOURCE_MENU_URL);
  url.searchParams.set('cl', 'true');
  url.searchParams.set('mguid', meta.locationGuid);
  url.searchParams.set('mldate', meta.date);
  url.searchParams.set('mlguid', menuGuid);
  url.searchParams.set('internalrequest', 'true');
  return url.toString();
}

function emptyMeals(): Record<string, SourceMeal> {
  return {
    breakfast: { classicKitchen: [], globalFare: [] },
    lunch: { classicKitchen: [], globalFare: [] },
    dinner: { classicKitchen: [], globalFare: [] },
  };
}

function countItems(meals: Record<string, SourceMeal>): number {
  return MEALS.reduce(
    (total, meal) =>
      total + meals[meal].classicKitchen.length + meals[meal].globalFare.length,
    0
  );
}

async function fetchHtml(call: typeof fetch, url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await call(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The source's own closed-day page: the date is real, every menu identifier is
 * the zero GUID (or absent), there are no courses or recipes, and the page says
 * no menu is available. A page that fails one of these checks is not closure;
 * the scrape fails as before.
 */
export function sourcePageClosed(html: string, meta: SourceMeta): boolean {
  if (!DATE_RE.test(meta.date)) return false;
  const mealIds = Object.values(meta.mealIds).filter((id) => id && id !== ZERO_GUID);
  if (mealIds.length) return false;
  const tagged = html.match(/data-menu-identifier\s*=\s*["'][^"']*["']/gi) || [];
  const real = tagged.some((attr) => {
    const raw = attr.slice(attr.indexOf('=') + 1).trim();
    const value = raw.replace(/^["']|["']$/g, '').trim();
    return Boolean(value) && value !== ZERO_GUID;
  });
  if (real) return false;
  if (html.includes('k10-recipe_menu-item') || html.includes('k10-course_level_1')) return false;
  return /no menu/i.test(html);
}

/** One day from the dining source, the same read the update workflow made. */
export async function fetchSourceDay(
  call: typeof fetch,
  baseUrl: string = SOURCE_MENU_URL
): Promise<SourceDay> {
  const baseHtml = await fetchHtml(call, baseUrl);
  const meta = parseBaseMeta(baseHtml);
  const details = new Map<string, SourceDish>();
  if (sourcePageClosed(baseHtml, meta)) {
    return { date: meta.date, meals: emptyMeals(), details, closed: true };
  }
  const meals = emptyMeals();

  for (const meal of MEALS) {
    const menuGuid = meta.mealIds[meal];
    if (!menuGuid) continue;
    // The default page is already one meal's page; do not fetch that meal twice.
    const html =
      meta.menuGuid && menuGuid === meta.menuGuid
        ? baseHtml
        : await fetchHtml(call, buildMealUrl(meta, menuGuid));
    const page = parseMealPage(html);
    meals[meal] = { globalFare: page.globalFare, classicKitchen: page.classicKitchen };
    for (const dish of page.details.values()) {
      if (!details.has(dish.id)) details.set(dish.id, dish);
    }
  }

  if (countItems(meals) === 0) {
    throw new Error(`the source has no dishes for ${meta.date}`);
  }
  return { date: meta.date, meals, details };
}

/* ---------- the public file ---------- */

/** The one-day file's shape: today's lines with ids, and served dish detail. */
/** The published state as the one-day menu.json shape the D1 sync reads. */
export function menuFileFromState(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw) || typeof raw.date !== 'string' || !DATE_RE.test(raw.date) || !isRecord(raw.day)) {
    return null;
  }
  const dishes = isRecord(raw.dishes) ? raw.dishes : {};
  const day: Record<string, Record<string, { id: string; name: string }[]>> = {};
  for (const meal of MEALS) {
    const entry = raw.day[meal];
    if (!isRecord(entry)) continue;
    const stations: Record<string, { id: string; name: string }[]> = {};
    for (const station of STATIONS) {
      const items = entry[station];
      if (!Array.isArray(items)) continue;
      const list: { id: string; name: string }[] = [];
      for (const item of items) {
        const name = typeof item === 'string' ? item.trim() : '';
        if (!name) continue;
        const detail = isRecord(dishes[name]) ? dishes[name] : null;
        const id = detail && typeof detail.id === 'string' && detail.id ? detail.id : name;
        list.push({ id, name });
      }
      if (list.length) stations[station] = list;
    }
    if (Object.keys(stations).length) day[meal] = stations;
  }
  if (!Object.keys(day).length) return null;
  return {
    updatedAt: null,
    source: 'menus.tenkites.com',
    menuDate: raw.date,
    days: { [raw.date]: day },
    dishes,
  };
}

export function buildFallbackFile(day: SourceDay, updatedAt: string | null = null) {
  const menuDay: Record<string, Record<string, { id: string; name: string }[]>> = {};
  const served = new Set<string>();
  for (const meal of MEALS) {
    const entry = day.meals[meal];
    if (!entry) continue;
    menuDay[meal] = {
      globalFare: entry.globalFare.map((dish) => ({ id: dish.id, name: dish.name })),
      classicKitchen: entry.classicKitchen.map((dish) => ({ id: dish.id, name: dish.name })),
    };
    for (const dish of [...entry.globalFare, ...entry.classicKitchen]) served.add(dish.id);
  }

  const dishes: Record<string, Record<string, unknown>> = {};
  for (const dish of day.details.values()) {
    if (!served.has(dish.id)) continue;
    dishes[dish.name] = {
      id: dish.id,
      section: dish.section || null,
      portion: dish.portion || null,
      nutrients: dish.nutrients || [],
      labels: dish.labels || [],
      ingredients: dish.ingredients || [],
    };
  }

  return {
    updatedAt,
    source: 'menus.tenkites.com',
    menuDate: day.date,
    days: { [day.date]: menuDay },
    dishes,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** One day's meals as plain dish names on the two serving lines (build-menu-static). */
function normalizeDay(raw: unknown): Record<string, Record<string, string[]>> {
  const out: Record<string, Record<string, string[]>> = {};
  if (!isRecord(raw)) return out;
  for (const meal of MEALS) {
    const entry = raw[meal];
    if (!isRecord(entry)) continue;
    const stations: Record<string, string[]> = {};
    for (const station of STATIONS) {
      const items = entry[station];
      if (!Array.isArray(items)) continue;
      const seen = new Set<string>();
      const names: string[] = [];
      for (const item of items) {
        const name =
          typeof item === 'string'
            ? item.trim()
            : isRecord(item) && typeof item.name === 'string'
              ? item.name.trim()
              : '';
        if (!name || seen.has(name)) continue;
        seen.add(name);
        names.push(name);
      }
      stations[station] = names;
    }
    if (Object.keys(stations).length) out[meal] = stations;
  }
  return out;
}

function normalizeDish(name: string, raw: unknown): Record<string, unknown> {
  const record = isRecord(raw) ? raw : {};
  const dish: Record<string, unknown> = { name };
  if (typeof record.id === 'string' && record.id) dish.id = record.id;
  dish.section = typeof record.section === 'string' ? record.section : null;
  dish.portion = typeof record.portion === 'string' ? record.portion : null;
  dish.nutrients = Array.isArray(record.nutrients) ? record.nutrients : [];
  dish.labels = Array.isArray(record.labels) ? record.labels : [];
  dish.ingredients = Array.isArray(record.ingredients) ? record.ingredients : [];
  return dish;
}

/**
 * Merge today's source into the public all-days file. Newest day wins, a day
 * appears once, keys stay sorted and every dish keeps its detail. The file's
 * own `updatedAt` moves only when the data changed; the build's time is the
 * separate stamp.
 */
export function mergeMenuAll(
  existing: unknown,
  day: SourceDay,
  nowIso: string
): { file: MenuAllFile; changed: boolean } {
  const base = isRecord(existing) ? existing : {};
  const baseDays = isRecord(base.days) ? base.days : {};
  const baseDishes = isRecord(base.dishes) ? base.dishes : {};
  const baseClosed = Array.isArray(base.closedDays)
    ? base.closedDays.filter((key): key is string => typeof key === 'string' && DATE_RE.test(key))
    : [];

  const days: Record<string, unknown> = {};
  for (const date of Object.keys(baseDays).filter((key) => DATE_RE.test(key)).sort()) {
    days[date] = baseDays[date];
  }
  const dishes: Record<string, unknown> = {};
  for (const name of Object.keys(baseDishes).sort()) {
    dishes[name] = baseDishes[name];
  }
  const closed = new Set(baseClosed);
  const before = JSON.stringify({ days, dishes, closedDays: [...closed].sort() });

  if (day.closed) {
    // A closed day is only a date. Never add a day entry, a dish or a menu.
    if (!days[day.date]) closed.add(day.date);
  } else {
    closed.delete(day.date);
    const fallback = buildFallbackFile(day, nowIso);
    const normalized = normalizeDay(fallback.days[day.date]);
    if (Object.keys(normalized).length) days[day.date] = normalized;
    for (const [name, raw] of Object.entries(fallback.dishes)) {
      dishes[name] = normalizeDish(name, raw);
    }
  }

  const sortedDays: Record<string, unknown> = {};
  for (const date of Object.keys(days).sort()) sortedDays[date] = days[date];
  const sortedDishes: Record<string, unknown> = {};
  for (const name of Object.keys(dishes).sort()) sortedDishes[name] = dishes[name];
  const sortedClosed = [...closed].sort();

  const changed =
    JSON.stringify({ days: sortedDays, dishes: sortedDishes, closedDays: sortedClosed }) !== before;
  const previousUpdatedAt =
    typeof base.updatedAt === 'string' && base.updatedAt ? base.updatedAt : null;
  const file: MenuAllFile = {
    updatedAt: changed ? nowIso : previousUpdatedAt || nowIso,
    source: 'menus.tenkites.com',
    menuDates: Object.keys(sortedDays),
    days: sortedDays,
    dishes: sortedDishes,
    closedDays: sortedClosed,
  };
  return { file, changed };
}

async function readJsonFile(call: typeof fetch, url: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await call(url, {
      headers: { 'User-Agent': 'hilltoppers-menu-sync' },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The cron's build: read the source, merge today into the public file in KV and
 * write the build stamp. A failed read leaves the last good file alone and
 * writes no stamp, so the freshness check still catches a build that stopped.
 */
export async function publishMenu(
  env: PublishEnv,
  deps: PublishDeps = {}
): Promise<PublishResult> {
  if (!env.STATUS_KV) throw new Error('the menu store is not set up');
  const call = deps.fetch ?? fetch;
  const nowIso = new Date(deps.now ?? Date.now()).toISOString();

  let day: SourceDay;
  try {
    day = await fetchSourceDay(call, deps.sourceUrl ?? SOURCE_MENU_URL);
  } catch (error) {
    return {
      ok: false,
      date: null,
      changed: false,
      days: 0,
      dishes: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const fallback = buildFallbackFile(day, null);
  const stateJson = JSON.stringify({
    date: day.date,
    closed: Boolean(day.closed),
    day: day.closed ? {} : normalizeDay(fallback.days[day.date]),
    dishes: day.closed
      ? {}
      : Object.fromEntries(
          Object.keys(fallback.dishes)
            .sort()
            .map((name) => [name, normalizeDish(name, fallback.dishes[name])])
        ),
  });
  const stamp = JSON.stringify({ builtAt: nowIso, date: day.date, source: 'worker' });

  // Most ticks find the same menu. A small state key answers that without
  // reading and parsing the 300 KB all-days file in this invocation's budget.
  const previous = await env.STATUS_KV.get(KV_MENU_STATE);
  if (previous !== null && previous === stateJson) {
    await env.STATUS_KV.put(KV_MENU_BUILD, stamp);
    return {
      ok: true,
      date: day.date,
      changed: false,
      days: countItems(day.meals),
      dishes: Object.keys(fallback.dishes).length,
      closed: Boolean(day.closed),
    };
  }

  let existing: unknown = null;
  let hadKv = false;
  try {
    const stored = await env.STATUS_KV.get(KV_MENU_ALL, 'json');
    if (isRecord(stored) && isRecord(stored.days)) {
      existing = stored;
      hadKv = true;
    }
  } catch (error) {
    console.error('[menu] the stored file could not be read', error);
  }
  if (!existing) {
    const seed = await readJsonFile(call, deps.pagesUrl ?? PAGES_MENU_ALL_URL);
    if (isRecord(seed) && isRecord(seed.days)) existing = seed;
  }

  const merged = mergeMenuAll(existing, day, nowIso);
  await env.STATUS_KV.put(KV_MENU_ALL, JSON.stringify(merged.file));
  await env.STATUS_KV.put(KV_MENU_STATE, stateJson);
  await env.STATUS_KV.put(KV_MENU_BUILD, stamp);
  return {
    ok: true,
    date: day.date,
    changed: merged.changed || !hadKv,
    days: countItems(day.meals),
    dishes: Object.keys(merged.file.dishes).length,
    closed: Boolean(day.closed),
  };
}

/**
 * `GET /menu-all.json` and `GET /menu-build.json`: the files the pages and the
 * status check read. They answer from KV and never from D1, so a spent
 * database quota cannot take the menu down with the ratings.
 */
export async function handleMenuFile(
  request: Request,
  env: PublishEnv
): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const key =
    pathname === '/menu-all.json'
      ? KV_MENU_ALL
      : pathname === '/menu-build.json'
        ? KV_MENU_BUILD
        : null;
  if (!key) return null;

  if (request.method === 'OPTIONS') return preflight();
  if (request.method !== 'GET') return json({ error: 'Only GET is allowed.' }, 405, NO_STORE);
  if (!env.STATUS_KV) return json({ error: 'No menu store is set up.' }, 503, NO_STORE);

  try {
    const body = await env.STATUS_KV.get(key);
    if (!body) return json({ error: 'No menu has been published yet.' }, 404, NO_STORE);
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        ...corsHeaders(),
        ...MENU_CACHE,
      },
    });
  } catch (error) {
    console.error('[menu] the public file could not be read', error);
    return json({ error: 'The menu file could not be read.' }, 503, NO_STORE);
  }
}
