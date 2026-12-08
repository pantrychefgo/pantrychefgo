import type { Config, Context } from "@netlify/server";
import Stripe from "stripe";
import { FREE_RECIPE_LIMIT, PLANS, TRIAL_DAYS, type PlanId, stripe, getPriceIds, planFromPrice, createCheckoutUrl, startPlanNow, billingPortalUrl, PaymentsUnavailableError } from "./billing.ts";
import { and, asc, count, eq, gte, lte } from "drizzle-orm";
import { db } from "../../db/index.ts";
import { accounts, recipeViews, profiles, foodLog } from "../../db/schema.ts";
import { RECIPE_CONTENT } from "./recipes.ts";
import { EQUIPMENT_KEYS, WorldSearchError, cachedSearch, getWorldMethod, getWorldRecipe, parseSearch, publicRecipe, runSearch } from "./world.ts";

class HttpError extends Error {
  status: number;
  code: string;
  extra: Record<string, unknown>;
  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

// ---------- Auth (Netlify Identity) ----------
type AuthUser = { id: string; email: string };
const authCache = new Map<string, { user: AuthUser; until: number }>();

function readToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (header?.startsWith("Bearer ")) return header.slice(7).trim() || null;
  const cookie = req.headers.get("cookie") ?? "";
  const match = cookie.match(/(?:^|;\s*)nf_jwt=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

// The Identity service checks the token's signature and expiry and returns the user it belongs to.
async function requireUser(req: Request): Promise<AuthUser> {
  const token = readToken(req);
  if (!token) throw new HttpError(401, "signed_out", "Please log in.");
  const cached = authCache.get(token);
  if (cached && cached.until > Date.now()) return cached.user;
  const origin = new URL(req.url).origin;
  let res: Response;
  try {
    res = await fetch(`${origin}/.netlify/identity/user`, { headers: { Authorization: `Bearer ${token}` } });
  } catch {
    throw new HttpError(503, "auth_unavailable", "Sign-in is temporarily unavailable. Please try again.");
  }
  if (res.status >= 500) throw new HttpError(503, "auth_unavailable", "Sign-in is temporarily unavailable. Please try again.");
  if (!res.ok) throw new HttpError(401, "signed_out", "Your session has expired. Please log in again.");
  const data = (await res.json()) as { id?: string; email?: string; confirmed_at?: string | null };
  if (!data.id || !data.email) throw new HttpError(401, "signed_out", "Please log in.");
  const user = { id: data.id, email: data.email };
  if (authCache.size > 5000) authCache.clear();
  authCache.set(token, { user, until: Date.now() + 60_000 });
  return user;
}

// ---------- Account + subscription state ----------
async function getAccount(user: AuthUser) {
  const [existing] = await db.select().from(accounts).where(eq(accounts.userId, user.id));
  if (existing) return existing;
  const [created] = await db
    .insert(accounts)
    .values({ userId: user.id, email: user.email })
    .onConflictDoNothing()
    .returning();
  return created ?? (await db.select().from(accounts).where(eq(accounts.userId, user.id)))[0];
}

async function getOrCreateCustomer(user: AuthUser) {
  const account = await getAccount(user);
  if (account.stripeCustomerId) return account.stripeCustomerId;
  const customer = await stripe().customers.create({
    email: user.email,
    metadata: { netlify_user_id: user.id },
  });
  const [updated] = await db
    .update(accounts)
    .set({ stripeCustomerId: customer.id })
    .where(and(eq(accounts.userId, user.id)))
    .returning();
  return updated.stripeCustomerId!;
}

type AccessState = "none" | "trialing" | "active" | "payment_issue";
const LIVE = new Set(["trialing", "active", "past_due", "unpaid", "incomplete"]);

async function getSubscriptionInfo(customerId: string | null) {
  if (!customerId) return { sub: null as Stripe.Subscription | null, hadSubscription: false };
  const list = await stripe().subscriptions.list({ customer: customerId, status: "all", limit: 20 });
  const sub = list.data.find((s) => LIVE.has(s.status)) ?? null;
  return { sub, hadSubscription: list.data.length > 0 };
}

const stateOf = (sub: Stripe.Subscription | null): AccessState => {
  if (!sub) return "none";
  if (sub.status === "trialing") return "trialing";
  if (sub.status === "active") return "active";
  return "payment_issue";
};

async function recipesUsed(userId: string) {
  const [row] = await db.select({ n: count() }).from(recipeViews).where(eq(recipeViews.userId, userId));
  return Number(row?.n ?? 0);
}

async function accountSummary(user: AuthUser) {
  const account = await getAccount(user);
  const { sub, hadSubscription } = await getSubscriptionInfo(account.stripeCustomerId);
  const state = stateOf(sub);
  const item = sub?.items.data[0];
  const used = await recipesUsed(user.id);
  const viewed = state === "trialing"
    ? (await db.select({ recipe: recipeViews.recipe }).from(recipeViews).where(eq(recipeViews.userId, user.id))).map((r) => r.recipe)
    : [];
  return {
    user: { email: user.email },
    state,
    plan: planFromPrice(item?.price),
    trialEndsAt: sub?.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null,
    renewsAt: item?.current_period_end ? new Date(item.current_period_end * 1000).toISOString() : null,
    cancelAtPeriodEnd: Boolean(sub?.cancel_at_period_end || sub?.cancel_at),
    trialAvailable: !hadSubscription,
    recipesUsed: used,
    recipeLimit: FREE_RECIPE_LIMIT,
    viewedRecipes: viewed,
    _sub: sub,
    _customerId: account.stripeCustomerId,
  };
}
const publicSummary = ({ _sub, _customerId, ...rest }: Awaited<ReturnType<typeof accountSummary>>) => rest;

const readPlan = async (req: Request): Promise<PlanId> => {
  const body = (await req.json().catch(() => ({}))) as { plan?: string };
  if (body.plan !== "monthly" && body.plan !== "yearly") throw new HttpError(400, "bad_plan", "Choose monthly or yearly.");
  return body.plan;
};

// ---------- Nutrition profile and food log ----------
// Only people with a free month or paid plan can use tracking. Positive checks are cached briefly to spare Stripe.
const entitledCache = new Map<string, number>();
async function requireEntitled(user: AuthUser) {
  if ((entitledCache.get(user.id) ?? 0) > Date.now()) return;
  const summary = await accountSummary(user);
  if (summary.state !== "trialing" && summary.state !== "active") {
    throw new HttpError(402, "subscription_required", "Start your free month to track your nutrition.");
  }
  if (entitledCache.size > 5000) entitledCache.clear();
  entitledCache.set(user.id, Date.now() + 60_000);
}

const DIETS = new Set(["any", "vegetarian", "vegan", "pescatarian"]);
const ALLERGIES = new Set(["gluten", "coeliac", "nuts", "soy"]);
const SEXES = new Set(["male", "female"]);
const ACTIVITY = new Set(["sedentary", "light", "moderate", "very", "athlete"]);
const GOALS = new Set(["lose", "maintain", "gain"]);
const UNITS = new Set(["metric", "imperial"]);

const bad = (msg: string) => new HttpError(400, "invalid", msg);
const num = (v: unknown, min: number, max: number, label: string, integer = false) => {
  if (v === null) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw bad(`${label} must be between ${min} and ${max}.`);
  return integer ? Math.round(n) : Math.round(n * 10) / 10;
};
const pick = (v: unknown, allowed: Set<string>, label: string) => {
  if (v === null) return null;
  if (typeof v !== "string" || !allowed.has(v)) throw bad(`Invalid ${label}.`);
  return v;
};
const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

const profileOut = (p: typeof profiles.$inferSelect | undefined) => p ? {
  sex: p.sex, age: p.age, heightCm: p.heightCm, weightKg: p.weightKg, activity: p.activity, goal: p.goal, units: p.units,
  targets: p.kcalTarget ? { kcal: p.kcalTarget, protein: p.proteinTarget, carbs: p.carbsTarget, fat: p.fatTarget } : null,
  diet: p.diet, allergies: p.allergies, updatedAt: p.updatedAt,
} : null;

// Accepts any subset of fields, so diet changes and calculator results can be saved separately.
function parseProfile(body: Record<string, unknown>) {
  const out: Partial<typeof profiles.$inferInsert> = {};
  if ("sex" in body) out.sex = pick(body.sex, SEXES, "sex");
  if ("age" in body) out.age = num(body.age, 18, 100, "Age", true);
  if ("heightCm" in body) out.heightCm = num(body.heightCm, 120, 230, "Height (cm)");
  if ("weightKg" in body) out.weightKg = num(body.weightKg, 35, 300, "Weight (kg)");
  if ("activity" in body) out.activity = pick(body.activity, ACTIVITY, "activity level");
  if ("goal" in body) out.goal = pick(body.goal, GOALS, "goal");
  if ("units" in body) out.units = pick(body.units, UNITS, "units");
  if ("targets" in body) {
    const t = body.targets as Record<string, unknown> | null;
    if (t === null) Object.assign(out, { kcalTarget: null, proteinTarget: null, carbsTarget: null, fatTarget: null });
    else if (t && typeof t === "object") {
      out.kcalTarget = num(t.kcal, 800, 6000, "Daily calories", true);
      out.proteinTarget = num(t.protein, 0, 500, "Protein", true);
      out.carbsTarget = num(t.carbs, 0, 1000, "Carbs", true);
      out.fatTarget = num(t.fat, 0, 400, "Fat", true);
    } else throw bad("Invalid targets.");
  }
  if ("diet" in body) {
    const d = pick(body.diet, DIETS, "diet");
    out.diet = d ?? "any";
  }
  if ("allergies" in body) {
    if (!Array.isArray(body.allergies) || body.allergies.length > 10) throw bad("Invalid allergies.");
    const list = [...new Set(body.allergies)];
    if (!list.every((a) => typeof a === "string" && ALLERGIES.has(a))) throw bad("Invalid allergies.");
    out.allergies = list as string[];
  }
  return out;
}

// ---------- Recipe access ----------
// Paid plans see every method. The free month includes FREE_RECIPE_LIMIT different recipes; re-opening one is free.
async function unlockRecipe(user: AuthUser, key: string) {
  const summary = await accountSummary(user);
  if (summary.state === "active") return {};
  if (summary.state === "none") throw new HttpError(402, "subscription_required", "Start your free month to see recipes.");
  if (summary.state === "payment_issue") throw new HttpError(402, "payment_issue", "There's a problem with your payment.");
  const inserted = await db.insert(recipeViews).values({ userId: user.id, recipe: key }).onConflictDoNothing().returning();
  const used = await recipesUsed(user.id);
  if (inserted.length && used > FREE_RECIPE_LIMIT) {
    await db.delete(recipeViews).where(and(eq(recipeViews.userId, user.id), eq(recipeViews.recipe, key)));
    throw new HttpError(402, "trial_limit", `You've used your ${FREE_RECIPE_LIMIT} free recipes.`, { recipesUsed: FREE_RECIPE_LIMIT });
  }
  return { recipesUsed: used, recipeLimit: FREE_RECIPE_LIMIT };
}

// ---------- Worldwide search helpers ----------
// Each new (uncached) search costs an AI call, so limit how many one visitor can run.
const SEARCHES_PER_HOUR = 20;
const searchLog = new Map<string, number[]>();
function allowSearch(ip: string | undefined) {
  const key = ip || "unknown";
  const now = Date.now();
  const recent = (searchLog.get(key) ?? []).filter((t) => now - t < 3_600_000);
  if (recent.length >= SEARCHES_PER_HOUR) return false;
  recent.push(now);
  if (searchLog.size > 10_000) searchLog.clear();
  searchLog.set(key, recent);
  return true;
}

// A fresh search can take longer than the server's 20-second limit for starting a response,
// so send the headers straight away, keep the connection alive with spaces, then send the JSON.
function slowJson(work: Promise<unknown>) {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const beat = setInterval(() => controller.enqueue(enc.encode(" ")), 5_000);
      try {
        controller.enqueue(enc.encode(" "));
        controller.enqueue(enc.encode(JSON.stringify(await work)));
      } catch (err) {
        if (!(err instanceof WorldSearchError)) console.error(err);
        const message = err instanceof WorldSearchError ? err.message : "Something went wrong. Please try again.";
        controller.enqueue(enc.encode(JSON.stringify({ error: "failed", message })));
      } finally {
        clearInterval(beat);
        controller.close();
      }
    },
  });
  return new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

// Streams a fresh worldwide search as one JSON object per line: each dish as it's found, then
// {"done":true,"recipes":[...best first]}, or {"error":...}. Blank lines keep the connection alive.
function streamSearch(input: ReturnType<typeof parseSearch>) {
  const enc = new TextEncoder();
  let open = true;
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (line: string) => {
        if (!open) return;
        try { controller.enqueue(enc.encode(line + "\n")); } catch { open = false; }
      };
      const beat = setInterval(() => send(""), 5_000);
      send("");
      try {
        const recipes = await runSearch(input, (r) => send(JSON.stringify({ recipe: publicRecipe(r) })));
        send(JSON.stringify({ done: true, recipes: recipes.map(publicRecipe) }));
      } catch (err) {
        if (!(err instanceof WorldSearchError)) console.error(err);
        const message = err instanceof WorldSearchError ? err.message : "Something went wrong. Please try again.";
        send(JSON.stringify({ error: "failed", message }));
      } finally {
        clearInterval(beat);
        if (open) { open = false; try { controller.close(); } catch { /* already closed */ } }
      }
    },
    // The visitor moved on. The search carries on so its results are saved for next time.
    cancel() { open = false; },
  });
  return new Response(body, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" } });
}

// ---------- Routes ----------
async function route(req: Request, context: Context): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = req.method;

  if (method === "GET" && path === "/api/plans") {
    return json({ trialDays: TRIAL_DAYS, freeRecipes: FREE_RECIPE_LIMIT, plans: { monthly: PLANS.monthly.label, yearly: PLANS.yearly.label } });
  }

  // Worldwide recipe ideas for what's in your kitchen. Open to everyone; only the method is behind the paywall.
  if (method === "POST" && path === "/api/world-recipes") {
    if (!req.headers.get("content-type")?.includes("application/json")) throw new HttpError(415, "bad_request", "Expected JSON.");
    const input = parseSearch(((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>);
    if (!input.ingredients.length) throw bad("Add at least one ingredient.");
    const cached = await cachedSearch(input);
    if (cached) return json({ recipes: cached.map(publicRecipe) });
    if (!allowSearch(context.ip)) throw new HttpError(429, "rate_limited", "You've searched a lot in the last hour. Please try again a little later.");
    return streamSearch(input);
  }

  // Everything below needs a signed-in user. POSTs must be JSON, which browsers won't send cross-site without CORS.
  if (method === "POST" && !req.headers.get("content-type")?.includes("application/json")) {
    throw new HttpError(415, "bad_request", "Expected JSON.");
  }
  const user = await requireUser(req);

  if (method === "GET" && path === "/api/account") {
    return json(publicSummary(await accountSummary(user)));
  }

  if (method === "GET" && path === "/api/profile") {
    await requireEntitled(user);
    const [p] = await db.select().from(profiles).where(eq(profiles.userId, user.id));
    return json({ profile: profileOut(p) });
  }

  if (method === "POST" && path === "/api/profile") {
    await requireEntitled(user);
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") throw bad("Expected profile details.");
    const values = parseProfile(body);
    const [p] = await db
      .insert(profiles)
      .values({ userId: user.id, ...values })
      .onConflictDoUpdate({ target: profiles.userId, set: { ...values, updatedAt: new Date() } })
      .returning();
    return json({ profile: profileOut(p) });
  }

  if (method === "GET" && path === "/api/log") {
    await requireEntitled(user);
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    if (!isDay(from) || !isDay(to) || from > to) throw bad("Choose a valid date range.");
    if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > 62) throw bad("Choose up to 62 days at a time.");
    const rows = await db
      .select()
      .from(foodLog)
      .where(and(eq(foodLog.userId, user.id), gte(foodLog.eatenOn, from), lte(foodLog.eatenOn, to)))
      .orderBy(asc(foodLog.eatenOn), asc(foodLog.createdAt))
      .limit(1000);
    return json({ entries: rows.map(({ userId, ...r }) => r) });
  }

  if (method === "POST" && path === "/api/log") {
    await requireEntitled(user);
    const b = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    if (!isDay(b.eatenOn)) throw bad("Choose a valid date.");
    const name = typeof b.name === "string" ? b.name.trim().slice(0, 80) : "";
    if (!name) throw bad("Give the food a name.");
    const recipe = typeof b.recipe === "string" && RECIPE_CONTENT[b.recipe] ? b.recipe : null;
    const [row] = await db
      .insert(foodLog)
      .values({
        userId: user.id,
        eatenOn: b.eatenOn,
        name,
        recipe,
        servings: num(b.servings ?? 1, 0.25, 10, "Servings")!,
        kcal: num(b.kcal, 0, 5000, "Calories", true)!,
        protein: num(b.protein ?? 0, 0, 500, "Protein")!,
        carbs: num(b.carbs ?? 0, 0, 1000, "Carbs")!,
        fat: num(b.fat ?? 0, 0, 400, "Fat")!,
      })
      .returning();
    const { userId, ...entry } = row;
    return json({ entry }, 201);
  }

  if (method === "POST" && path === "/api/log/delete") {
    await requireEntitled(user);
    const b = ((await req.json().catch(() => null)) ?? {}) as { id?: unknown };
    const id = Number(b.id);
    if (!Number.isInteger(id) || id <= 0) throw bad("Invalid entry.");
    const deleted = await db.delete(foodLog).where(and(eq(foodLog.id, id), eq(foodLog.userId, user.id))).returning({ id: foodLog.id });
    if (!deleted.length) throw new HttpError(404, "not_found", "That entry no longer exists.");
    return json({ ok: true });
  }

  if (method === "POST" && path === "/api/checkout") {
    const plan = await readPlan(req);
    const summary = await accountSummary(user);
    if (summary.state !== "none") throw new HttpError(409, "already_subscribed", "You already have a subscription.");
    const [customer, prices] = await Promise.all([getOrCreateCustomer(user), getPriceIds()]);
    const origin = url.origin;
    const trial = summary.trialAvailable;
    const url_ = await createCheckoutUrl({ customer, priceId: prices[plan], plan, trial, origin, userId: user.id });
    return json({ url: url_ });
  }

  if (method === "POST" && path === "/api/recipes/open") {
    const body = (await req.json().catch(() => ({}))) as { name?: string };
    const name = typeof body.name === "string" ? body.name : "";
    const content = RECIPE_CONTENT[name];
    if (!content) throw new HttpError(404, "not_found", "Recipe not found.");
    return json({ ...content, ...(await unlockRecipe(user, name)) });
  }

  if (method === "POST" && path === "/api/world-recipes/open") {
    const body = (await req.json().catch(() => ({}))) as { id?: string; equipment?: unknown };
    const recipe = typeof body.id === "string" ? await getWorldRecipe(body.id) : null;
    if (!recipe) throw new HttpError(404, "not_found", "This recipe has expired. Search again to see it.");
    const equipment = (Array.isArray(body.equipment) ? body.equipment : [])
      .filter((e): e is string => typeof e === "string" && (EQUIPMENT_KEYS as readonly string[]).includes(e));
    const usage = await unlockRecipe(user, `world:${recipe.id}`);
    return slowJson(getWorldMethod(recipe, equipment).then((m) => ({ ...m, ...usage })));
  }

  // Continue after the free recipes: end the trial now and bill the chosen plan straight away.
  if (method === "POST" && path === "/api/subscription/start") {
    const plan = await readPlan(req);
    const summary = await accountSummary(user);
    const sub = summary._sub;
    if (!sub || summary.state !== "trialing") throw new HttpError(409, "not_trialing", "Your plan has already started.");
    try {
      await startPlanNow(sub, plan);
    } catch (err) {
      const message = err instanceof Stripe.errors.StripeError ? err.message.replace(/^\[req_\w+\]\s*/, "") : "Payment failed.";
      throw new HttpError(402, "payment_failed", `Your card couldn't be charged: ${message}`);
    }
    return json(publicSummary(await accountSummary(user)));
  }

  // Cancel during the free month: ends immediately, nothing is charged.
  if (method === "POST" && path === "/api/subscription/cancel-trial") {
    const summary = await accountSummary(user);
    if (!summary._sub || summary.state !== "trialing") throw new HttpError(409, "not_trialing", "Only a free trial can be cancelled here. Use Manage billing instead.");
    await stripe().subscriptions.cancel(summary._sub.id);
    return json(publicSummary(await accountSummary(user)));
  }

  if (method === "POST" && path === "/api/billing-portal") {
    const customer = await getOrCreateCustomer(user);
    return json({ url: await billingPortalUrl(customer, `${url.origin}/`) });
  }

  throw new HttpError(404, "not_found", "Not found.");
}

export default async (req: Request, context: Context) => {
  try {
    return await route(req, context);
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.code, message: err.message, ...err.extra }, err.status);
    if (err instanceof WorldSearchError) return json({ error: "search_failed", message: err.message }, 503);
    if (err instanceof PaymentsUnavailableError) return json({ error: "payments_unavailable", message: err.message }, 503);
    console.error(err);
    return json({ error: "server_error", message: "Something went wrong. Please try again." }, 500);
  }
};

export const config: Config = { path: "/api/*" };
