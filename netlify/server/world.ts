// Worldwide recipe suggestions. Given what someone has in their kitchen, Claude (through Netlify AI Gateway)
// suggests well-known dishes from any cuisine that fit, favouring ones they can cook right now.
// Results are cached in Netlify Blobs, so the same search is instant and is only paid for once.
import Anthropic from "@anthropic-ai/sdk";
import { createHash } from "node:crypto";

export const EQUIPMENT_KEYS = ["hob", "induction", "oven", "grill", "microwave", "airfryer", "blender", "toaster", "slowcooker", "kettle"] as const;
const COURSES = ["Starter", "Light bite", "Main", "Sweet"] as const;
const DIET_TYPES = ["vegan", "vegetarian", "pescatarian", "meat"] as const;
const ALLERGENS = ["gluten", "nuts", "soy", "dairy", "egg", "fish", "shellfish", "sesame"] as const;

export type WorldIngredient = { item: string; amount: string; pantryItem: string | null };
export type WorldRecipe = {
  id: string;
  name: string;
  cuisine: string;
  emoji: string;
  course: (typeof COURSES)[number];
  description: string;
  time: number;
  serves: number;
  ingredients: WorldIngredient[];
  nutrition: { kcal: number; protein: number; carbs: number; fat: number };
  diet: (typeof DIET_TYPES)[number];
  allergens: string[];
  equipment: string[];
};
export type WorldMethod = { steps: string[]; tips: string[] };
export type SearchInput = { ingredients: string[]; diet: string; allergies: string[]; equipment: string[] };

// Bump when the prompt or output shape changes, so old cached results are ignored.
const CACHE_VERSION = "v4";
const MAX_AGE_MS = 30 * 86_400_000;
const memoryCache = new Map<string, { value: unknown; expires: number }>();
const store = () => ({
  async get(key: string, opts?: { type?: string }) {
    const item = memoryCache.get(key);
    if (!item || item.expires < Date.now()) { memoryCache.delete(key); return null; }
    return opts?.type === "json" ? item.value : JSON.stringify(item.value);
  },
  async setJSON(key: string, value: unknown) {
    if (memoryCache.size > 500) memoryCache.clear();
    memoryCache.set(key, { value, expires: Date.now() + 30 * 86_400_000 });
  },
});

const DIET_RULES: Record<string, string> = {
  any: "No dietary restrictions.",
  vegetarian: "Vegetarian: no meat, poultry, fish or seafood, and no animal rennet cheese.",
  vegan: "Vegan: no meat, fish, seafood, dairy, eggs, honey or other animal products.",
  pescatarian: "Pescatarian: no meat or poultry. Fish and seafood are fine.",
};
const ALLERGY_RULES: Record<string, string> = {
  gluten: "Gluten-free: no wheat, barley, rye or ordinary soy sauce. Name gluten-free versions where needed (for example tamari, rice noodles).",
  coeliac: "Coeliac: strictly no gluten, including hidden sources such as stock cubes, soy sauce and malt vinegar. Name certified gluten-free versions.",
  nuts: "Nut allergy: no peanuts, tree nuts or nut oils.",
  soy: "Soy allergy: no soy sauce, tofu, miso, edamame or soya flour.",
};

const METHOD_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["steps", "tips"],
  properties: { steps: { type: "array", items: { type: "string" } }, tips: { type: "array", items: { type: "string" } } },
} as const;

// Each search runs as two smaller requests at once (dishes that are ready now, and dishes a few
// ingredients away), and each answers one dish per line, so the page can show dishes as they arrive.
// Plain JSON lines are used rather than a strict output schema: the strict schema made the model fill in
// fields in alphabetical order (allergens before it had named the dish), which produced empty or single
// results and forced slow retries.
const SYSTEM = `You are the recipe engine for PantryChefGo, a UK cooking app. People tell you what food they have, and you suggest real, well-known dishes from cuisines anywhere in the world that they can cook with it.

How to choose dishes:
- Work out what the ingredients are pointing at. Broth, noodles, garlic and chicken point to chicken ramen, phở gà or chicken noodle soup. Chicken, garlic and onions point to pollo al ajillo, pollo encebollado or chicken do pyaza. Rice, eggs and soy sauce point to egg fried rice. Chickpeas, spinach and tinned tomatoes point to chana saag or espinacas con garbanzos.
- The best suggestions use as many of the person's ingredients as possible, especially the main ones (meat, fish, tofu, eggs, noodles, pasta, rice, pulses, broth). Never suggest a dish that ignores their main ingredients when one would use them.
- Only suggest real dishes people actually cook and would recognise, with their authentic name (add a short English name in brackets if the name isn't English) and an accurate cuisine (for example "Japanese", "Vietnamese", "Thai", "Indian", "Mexican", "Italian", "British", "West African"). Don't invent generic dishes such as "garlic chicken bowl". Vary cuisines where it makes sense, but never force a poor fit.
- Basic staples are salt, black pepper, cooking oil and water. Assume nothing else is in the kitchen.
- Ignore anything in the ingredient list that isn't food.

For each dish:
- ingredients: every ingredient except the basic staples. item is the plain ingredient name (for example "fresh ginger", "soy sauce"), with no preparation notes. amount is a UK amount for the whole recipe, and can include how to prepare it (for example "2 thighs, sliced", "1 litre", "3 cloves, crushed"). Set pantryItem to the exact text of the person's ingredient it uses, copied from their list. If it's something they don't have, set pantryItem to "". Only use their ingredient if it really is the same thing or a fair stand-in (their "chicken" covers chicken thighs or breast; their "broth" covers stock).
- time: total preparation and cooking time in minutes. serves: number of portions.
- nutrition: honest estimate per serving (kcal, grams of protein, carbs and fat).
- diet: the strictest of "vegan", "vegetarian", "pescatarian" or "meat" that the dish fits.
- allergens: which of these the dish contains: "gluten", "nuts", "soy", "dairy", "egg", "fish", "shellfish", "sesame".
- equipment: every appliance needed, from: "hob", "oven", "grill", "microwave", "airfryer", "blender", "toaster", "slowcooker", "kettle". Use "hob" for any pan cooking.
- course: one of "Starter", "Light bite", "Main", "Sweet".
- emoji: one food emoji. description: one short, appealing sentence.

Output format: one dish per line, each line a complete JSON object, best match first. Write nothing else: no introduction, no numbering, no code fences, no array. Use exactly these keys in this order:
{"name":"Phở Gà (Vietnamese chicken noodle soup)","cuisine":"Vietnamese","emoji":"🍜","course":"Main","description":"Fragrant broth with tender chicken and silky rice noodles.","time":40,"serves":2,"ingredients":[{"item":"chicken","amount":"2 thighs","pantryItem":"chicken"},{"item":"fresh ginger","amount":"3cm piece, sliced","pantryItem":""}],"nutrition":{"kcal":520,"protein":38,"carbs":60,"fat":12},"diet":"meat","allergens":["fish"],"equipment":["hob"]}`;

// The two halves of every search, run at the same time.
const ASKS = [
  "Give me 4 different real dishes I can cook right now, using only my ingredients plus the basic staples, best match first. Think across cuisines: the same few ingredients are a classic dish in many countries. Only give fewer than 4 if that many real dishes genuinely aren't possible.",
  "Give me 4 different well-known dishes that are built around my main ingredients and need just 1 to 3 extra ingredients, best match first. Don't include anything I could make with only what I have.",
];

const clean = (s: unknown, max: number) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, max) : "");
const int = (v: unknown, min: number, max: number, fallback: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

// Accepts loosely-typed input from the browser and turns it into a small, predictable search.
export function parseSearch(body: Record<string, unknown>): SearchInput {
  const raw = Array.isArray(body.ingredients) ? body.ingredients : [];
  const ingredients = [...new Set(
    raw
      .map((i) => clean(i, 40).toLowerCase().replace(/[^\p{L}\p{N} '&\-]/gu, "").trim())
      .filter(Boolean),
  )].slice(0, 30).sort();
  const diet = typeof body.diet === "string" && DIET_RULES[body.diet] ? body.diet : "any";
  const allergies = (Array.isArray(body.allergies) ? body.allergies : [])
    .filter((a): a is string => typeof a === "string" && Boolean(ALLERGY_RULES[a])).sort();
  const equipment = (Array.isArray(body.equipment) ? body.equipment : [])
    .filter((e): e is string => typeof e === "string" && (EQUIPMENT_KEYS as readonly string[]).includes(e)).sort();
  return { ingredients, diet, allergies: [...new Set(allergies)], equipment: [...new Set(equipment)] };
}

const keyOf = (input: SearchInput) =>
  createHash("sha256").update(JSON.stringify([CACHE_VERSION, input])).digest("hex").slice(0, 32);

// "Onions" and "onion" are the same thing, so plurals and case don't stop an ingredient matching.
const forms = (s: string) => {
  const t = s.toLowerCase().replace(/\s+/g, " ").trim();
  return [t, t.replace(/s$/, ""), t.replace(/es$/, "")];
};
const sameFood = (a: string, b: string) => {
  const fa = forms(a);
  return forms(b).some((f) => f && fa.includes(f));
};

// Links a recipe ingredient to the matching item in the person's kitchen, if there is one.
function matchPantry(pantryItem: string, item: string, pantry: string[]): string | null {
  const exact = pantry.find((p) => p === pantryItem.toLowerCase());
  if (exact) return exact;
  for (const candidate of [pantryItem, item]) {
    if (!candidate) continue;
    const found = pantry.find((p) => sameFood(p, candidate));
    if (found) return found;
  }
  return null;
}

function tidy(raw: Record<string, unknown>, input: SearchInput): WorldRecipe | null {
  const name = clean(raw.name, 80);
  const ingredients = (Array.isArray(raw.ingredients) ? raw.ingredients : []).slice(0, 25).map((i) => {
    const x = (i ?? {}) as Record<string, unknown>;
    const item = clean(x.item, 60);
    return { item, amount: clean(x.amount, 40), pantryItem: matchPantry(clean(x.pantryItem, 40), item, input.ingredients) };
  }).filter((i) => i.item);
  if (!name || name.length < 3 || ingredients.length < 2) return null;
  // A dish that uses none of what they have isn't a match.
  if (!ingredients.some((i) => i.pantryItem)) return null;
  const n = (raw.nutrition ?? {}) as Record<string, unknown>;
  const pick = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T => (allowed as readonly unknown[]).includes(v) ? (v as T) : fallback;
  const id = createHash("sha256").update(JSON.stringify([name, ingredients.map((i) => i.item)])).digest("hex").slice(0, 20);
  return {
    id,
    name,
    cuisine: clean(raw.cuisine, 40) || "International",
    emoji: clean(raw.emoji, 8) || "🍽️",
    course: pick(raw.course, COURSES, "Main"),
    description: clean(raw.description, 200),
    time: int(raw.time, 2, 600, 30),
    serves: int(raw.serves, 1, 12, 2),
    ingredients,
    nutrition: { kcal: int(n.kcal, 0, 3000, 0), protein: int(n.protein, 0, 300, 0), carbs: int(n.carbs, 0, 500, 0), fat: int(n.fat, 0, 300, 0) },
    diet: pick(raw.diet, DIET_TYPES, "meat"),
    allergens: [...new Set((Array.isArray(raw.allergens) ? raw.allergens : []).filter((a): a is string => (ALLERGENS as readonly unknown[]).includes(a)))],
    equipment: [...new Set((Array.isArray(raw.equipment) ? raw.equipment : []).filter((e): e is string => (EQUIPMENT_KEYS as readonly unknown[]).includes(e)))],
  };
}

const missingCount = (r: WorldRecipe) => r.ingredients.filter((i) => !i.pantryItem).length;
const usedCount = (r: WorldRecipe) => new Set(r.ingredients.map((i) => i.pantryItem).filter(Boolean)).size;
// Ready-now dishes first, then the ones using most of what you have.
const bestFirst = (a: WorldRecipe, b: WorldRecipe) =>
  Math.min(missingCount(a), 4) - Math.min(missingCount(b), 4) || usedCount(b) - usedCount(a);
// The words of a dish name, without accents or filler, e.g. "Phở Gà (chicken noodle soup)".
const FILLER = new Set(["with", "and", "the", "a", "of", "in", "style", "simple", "easy", "classic", "quick"]);
const words = (name: string) => new Set(
  name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !FILLER.has(w)),
);
// Two names for the same dish are shown once. "Chicken Noodle Soup" matches "Chicken Noodle Soup (American)";
// a translation in brackets only counts within the same cuisine, so "Tofu Fried Rice" (Chinese) matches
// "Dòufu Chǎofàn (Chinese tofu fried rice)", but British chicken noodle soup doesn't match Vietnamese phở gà.
const sameDish = (a: WorldRecipe, b: WorldRecipe) => {
  const within = (x: Set<string>, y: Set<string>) => x.size >= 2 && [...x].every((w) => y.has(w));
  const plain = (r: WorldRecipe) => words(r.name.replace(/\(.*?\)/g, " "));
  if (within(plain(a), plain(b)) || within(plain(b), plain(a))) return true;
  if (words(a.cuisine).size && [...words(a.cuisine)].join() !== [...words(b.cuisine)].join()) return false;
  const [wa, wb] = [words(a.name), words(b.name)];
  wa.delete(a.cuisine.toLowerCase()); wb.delete(b.cuisine.toLowerCase());
  return within(wa, wb) || within(wb, wa);
};

export class WorldSearchError extends Error {}

let client: Anthropic | null = null;

function userMessage(input: SearchInput, ask: string) {
  return [
    `My ingredients: ${input.ingredients.join(", ")}`,
    `Diet: ${DIET_RULES[input.diet]}`,
    input.allergies.length ? `Allergies (these are strict, never break them): ${input.allergies.map((a) => ALLERGY_RULES[a]).join(" ")}` : "Allergies: none.",
    input.equipment.length
      ? `Kitchen equipment I have: ${input.equipment.join(", ")}. Only suggest dishes I can make with these.`
      : "Kitchen equipment: assume a normal UK kitchen.",
    "",
    ask,
  ].join("\n");
}

// Streams one half of a search, handing over each dish as soon as its line is complete.
async function askClaude(input: SearchInput, ask: string, onDish: (raw: Record<string, unknown>) => void) {
  client ??= new Anthropic();
  let buffer = "";
  const flush = (final: boolean) => {
    const lines = buffer.split("\n");
    buffer = final ? "" : lines.pop() ?? "";
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith("{")) continue;
      try { onDish(JSON.parse(t)); } catch { /* skip a malformed line */ }
    }
  };
  try {
    const stream = client.messages.stream({
      model: "claude-opus-5-5",
      max_tokens: 12000,
      output_config: { effort: "low" },
      system: SYSTEM,
      messages: [{ role: "user", content: userMessage(input, ask) }],
    });
    stream.on("text", (t) => { buffer += t; if (t.includes("\n")) flush(false); });
    const message = await stream.finalMessage();
    flush(true);
    if (message.stop_reason === "refusal") throw new WorldSearchError("We couldn't find recipes for those ingredients. Try changing them.");
  } catch (err) {
    if (err instanceof WorldSearchError) throw err;
    if (err instanceof Anthropic.RateLimitError) throw new WorldSearchError("Recipe search is busy right now. Please try again in a minute.");
    if (err instanceof Anthropic.APIError) {
      console.error("World recipe search failed", err.status, err.message);
      throw new WorldSearchError("Recipe search isn't available right now. Please try again shortly.");
    }
    throw err;
  }
}

// Dishes found recently, so one can be opened before its saved copy is readable.
const recent = new Map<string, WorldRecipe>();
const remember = (r: WorldRecipe) => {
  if (recent.size > 2000) recent.clear();
  recent.set(r.id, r);
};

type Search = { recipes: WorldRecipe[]; listeners: Set<(r: WorldRecipe) => void>; done: Promise<WorldRecipe[]> };
// Identical searches running at the same moment share the same AI calls.
const inFlight = new Map<string, Search>();

export async function cachedSearch(input: SearchInput): Promise<WorldRecipe[] | null> {
  const hit = (await store().get(`search/${keyOf(input)}`, { type: "json" }).catch(() => null)) as { at: number; recipes: WorldRecipe[] } | null;
  return hit && Date.now() - hit.at < MAX_AGE_MS && hit.recipes?.length ? hit.recipes : null;
}

// Runs a fresh search. onDish is called for each dish as it's found; the result is every dish, best first.
export function runSearch(input: SearchInput, onDish: (r: WorldRecipe) => void = () => {}): Promise<WorldRecipe[]> {
  const key = keyOf(input);
  const existing = inFlight.get(key);
  if (existing) {
    existing.recipes.forEach(onDish);
    existing.listeners.add(onDish);
    return existing.done;
  }
  const search: Search = { recipes: [], listeners: new Set([onDish]), done: Promise.resolve([]) };
  const s = store();
  const saves: Promise<unknown>[] = [];
  const add = (raw: Record<string, unknown>) => {
    const r = tidy(raw, input);
    if (!r || search.recipes.some((x) => x.name.toLowerCase() === r.name.toLowerCase() || sameDish(x, r))) return;
    search.recipes.push(r);
    remember(r);
    saves.push(s.setJSON(`recipe/${r.id}`, r).catch((err) => console.error("Couldn't save world recipe", err)));
    search.listeners.forEach((fn) => { try { fn(r); } catch { /* listener gone */ } });
  };
  search.done = (async () => {
    const results = await Promise.allSettled(ASKS.map((ask) => askClaude(input, ask, add)));
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    const recipes = [...search.recipes].sort(bestFirst);
    if (!recipes.length) {
      if (failed) throw failed.reason;
      throw new WorldSearchError("We couldn't find recipes for those ingredients. Try adding a few more.");
    }
    await Promise.all(saves);
    // Only keep complete answers, so a search that half-failed runs again next time.
    if (!failed) {
      await s.setJSON(`search/${key}`, { at: Date.now(), recipes }).catch((err) => console.error("Couldn't cache world recipes", err));
    }
    return recipes;
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, search);
  return search.done;
}

export async function getWorldRecipe(id: string): Promise<WorldRecipe | null> {
  if (!/^[a-f0-9]{20}$/.test(id)) return null;
  return recent.get(id) ?? ((await store().get(`recipe/${id}`, { type: "json" })) as WorldRecipe | null);
}

// The card shows everything except the method, which is unlocked like any other recipe.
export const publicRecipe = (r: WorldRecipe) => r;

// ---------- Methods ----------
// Written the first time someone with a plan opens a dish, then saved for everyone after them.
const METHOD_SYSTEM = `You write cooking methods for PantryChefGo, a UK cooking app. You get one dish with its ingredients and the person's kitchen equipment. Basic staples (salt, black pepper, cooking oil, water) are always available.

Write:
- steps: 3 to 7 short, clear steps in British English, using the listed amounts, temperatures in °C and realistic timings. Cook it the authentic way for the dish, simplified for a home kitchen.
- tips: up to 2 short, useful tips, such as how to make it in an air fryer, microwave or slow cooker if they have one, or a good swap. Can be empty.`;

const methodsInFlight = new Map<string, Promise<WorldMethod>>();

export async function getWorldMethod(recipe: WorldRecipe, equipment: string[]): Promise<WorldMethod> {
  const key = `method/${recipe.id}`;
  const saved = (await store().get(key, { type: "json" }).catch(() => null)) as WorldMethod | null;
  if (saved?.steps?.length) return saved;
  const existing = methodsInFlight.get(recipe.id);
  if (existing) return existing;
  const p = (async () => {
    client ??= new Anthropic();
    const dish = {
      name: recipe.name, cuisine: recipe.cuisine, serves: recipe.serves, time: recipe.time,
      ingredients: recipe.ingredients.map((i) => `${i.amount} ${i.item}`.trim()),
      equipment: equipment.length ? equipment : recipe.equipment,
    };
    let response: Anthropic.Message;
    try {
      response = await client.messages.create({
        model: "claude-opus-5-5",
        max_tokens: 8000,
        output_config: { effort: "low", format: { type: "json_schema", schema: METHOD_SCHEMA as unknown as Record<string, unknown> } },
        system: METHOD_SYSTEM,
        messages: [{ role: "user", content: JSON.stringify(dish) }],
      });
    } catch (err) {
      if (err instanceof Anthropic.APIError) {
        console.error("World recipe method failed", err.status, err.message);
        throw new WorldSearchError("We couldn't load this method right now. Please try again in a moment.");
      }
      throw err;
    }
    const text = response.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    let parsed: Record<string, unknown> = {};
    try { parsed = JSON.parse(text); } catch { /* handled below */ }
    const list = (v: unknown, max: number, n: number) => (Array.isArray(v) ? v : []).map((x) => clean(x, max)).filter(Boolean).slice(0, n);
    const method = { steps: list(parsed.steps, 400, 10), tips: list(parsed.tips, 240, 3) };
    if (method.steps.length < 2) throw new WorldSearchError("We couldn't load this method right now. Please try again in a moment.");
    await store().setJSON(key, method).catch((err) => console.error("Couldn't save method", err));
    return method;
  })().finally(() => methodsInFlight.delete(recipe.id));
  methodsInFlight.set(recipe.id, p);
  return p;
}
