import express from "express";
import jwt from "jsonwebtoken";
import { OAuth2Client } from "google-auth-library";
import type Stripe from "stripe";
import { and, asc, eq, gte, lte } from "drizzle-orm";
import { db } from "./db/index.ts";
import { accounts, foodLog, profiles, recipeViews } from "./db/schema.ts";
import {
  FREE_RECIPE_LIMIT, PLANS, PaymentsUnavailableError, PlanId, TRIAL_DAYS,
  billingPortalUrl, createCheckoutUrl, getPriceIds, planFromPrice,
  startPlanNow, stripe,
} from "./netlify/server/billing.ts";
import { RECIPE_CONTENT } from "./netlify/server/recipes.ts";
import {
  EQUIPMENT_KEYS, WorldSearchError, cachedSearch, getWorldMethod,
  getWorldRecipe, parseSearch, publicRecipe, runSearch,
} from "./netlify/server/world.ts";

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static("public"));

const JWT_SECRET = process.env.JWT_SECRET || process.env.STRIPE_SECRET_KEY || "change-me-in-env";
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

type AuthUser = { id: string; email: string };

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
app.get("/auth-client.js", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.type("application/javascript").send(`
    const listeners = {};
    let currentUser = null;
    try { currentUser = JSON.parse(localStorage.getItem("pcg_user") || "null"); } catch {}
    const emit = (ev, data) => (listeners[ev] || []).forEach(fn => fn(data));

    if (currentUser) {
      currentUser.jwt = () => Promise.resolve(currentUser.token?.access_token);
    }

    function loadGsi() {
      return new Promise((resolve) => {
        if (window.google?.accounts?.id) return resolve();
        const s = document.createElement("script");
        s.src = ["https:", "", "accounts." + "google.com", "gsi", "client"].join("/");
        s.onload = resolve;
        document.head.appendChild(s);
      });
    }

    async function handleCredential(resp) {
      const r = await fetch("/api/auth/google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credential: resp.credential }),
      });
      const data = await r.json();
      if (r.ok && data.token) {
        currentUser = {
          id: data.user.id,
          email: data.user.email,
          token: { access_token: data.token },
          jwt: () => Promise.resolve(data.token),
        };
        localStorage.setItem("pcg_user", JSON.stringify(currentUser));
        emit("login", currentUser);
        location.reload();
      } else {
        alert(data.message || "Google sign-in failed.");
      }

    export function handleAuthCallback() { return Promise.resolve(currentUser); }
    export function getUser() { return Promise.resolve(currentUser); }
    export function currentUserSync() { return currentUser; }
    export function on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); }
    export function off(ev, fn) { listeners[ev] = (listeners[ev] || []).filter(f => f !== fn); }

    export async function oauthLogin(provider) {
      if (provider !== "google") throw new Error("Only Google sign-in is enabled.");
      await loadGsi();
      window.google.accounts.id.initialize({
        client_id: ${JSON.stringify(GOOGLE_CLIENT_ID)},
        callback: handleCredential,
      });
      const btn = document.getElementById("googleBtn");
      if (btn && !btn.dataset.rendered) {
        btn.dataset.rendered = "1";
        const wrap = document.createElement("div");
        wrap.style.cssText = "display:flex;justify-content:center;margin-top:8px;";
        btn.insertAdjacentElement("afterend", wrap);
        window.google.accounts.id.renderButton(wrap, {
          theme: "outline", size: "large", width: 260, text: "continue_with"
        });
      }
      window.google.accounts.id.prompt();
    }

    export function logout() {
      currentUser = null;
      localStorage.removeItem("pcg_user");
      emit("logout");
      return Promise.resolve();
    }

    export function login() {
      throw Object.assign(new Error("Please use Continue with Google above."), { status: 400 });
    }

    export const signup = login;
export function onAuthChange(fn) {
  on("login", (u) => fn("login", u));
  on("logout", () => fn("logout", null));
}
    const identity = {
      handleAuthCallback, getUser, currentUser: currentUserSync,
      on, off, onAuthChange, oauthLogin, logout, login, signup,
      init() { setTimeout(() => emit("init", currentUser), 10); },
      open() { return oauthLogin("google"); },
      close() {},
    };
    window.netlifyIdentity = identity;
    export default identity;
  `);
});

app.post("/api/auth/google", async (req, res, next) => {
  try {
    const credential = req.body?.credential;
    if (!credential) throw new HttpError(400, "missing_credential", "Google token missing.");
    const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
    const payload = ticket.getPayload();
    if (!payload?.sub || !payload.email) throw new HttpError(401, "invalid_google_token", "Invalid Google login.");
    const user: AuthUser = { id: `google_${payload.sub}`, email: payload.email.toLowerCase() };
    const token = jwt.sign(user, JWT_SECRET, { expiresIn: "30d" });
    res.json({ token, user });
  } catch (err) { next(err); }
});

function requireUser(req: express.Request): AuthUser {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token) throw new HttpError(401, "unauthenticated", "Please sign in first.");
  try {
    const decoded = jwt.verify(token, JWT_SECRET) as AuthUser;
    if (!decoded?.id || !decoded?.email) throw new Error();
    return decoded;
  } catch {
    throw new HttpError(401, "unauthenticated", "Your session expired. Please sign in again.");
  }
}

async function ensureAccount(user: AuthUser) {
  await db.insert(accounts).values({ userId: user.id, email: user.email })
    .onConflictDoUpdate({ target: accounts.userId, set: { email: user.email } });
  const [row] = await db.select().from(accounts).where(eq(accounts.userId, user.id));
  return row;
}

async function resolveCustomer(user: AuthUser): Promise<{ row: typeof accounts.$inferSelect; customer: Stripe.Customer | null }> {
  const row = await ensureAccount(user);
  if (row.stripeCustomerId) {
    try {
      const existing = await stripe().customers.retrieve(row.stripeCustomerId);
      if (!existing.deleted) return { row, customer: existing };
    } catch {}
  }
  const found = await stripe().customers.list({ email: user.email, limit: 1 });
  const customer = found.data[0] ?? null;
  if (customer && customer.id !== row.stripeCustomerId) {
    await db.update(accounts).set({ stripeCustomerId: customer.id }).where(eq(accounts.userId, user.id));
  }
  return { row, customer };
}

async function getOrCreateCustomer(user: AuthUser): Promise<Stripe.Customer> {
  const { customer } = await resolveCustomer(user);
  if (customer) return customer;
  const created = await stripe().customers.create({ email: user.email, metadata: { user_id: user.id } });
  await db.update(accounts).set({ stripeCustomerId: created.id }).where(eq(accounts.userId, user.id));
  return created;
}
async function accountSummary(user: AuthUser) {
  const { customer } = await resolveCustomer(user);
  let activeSub: Stripe.Subscription | null = null;
  let hadSub = false;
  if (customer) {
    const subs = await stripe().subscriptions.list({ customer: customer.id, status: "all", limit: 10 });
    hadSub = subs.data.length > 0;
    activeSub = subs.data.find((s) => s.status === "active" || s.status === "trialing") ?? null;
  }
  const views = await db.select({ recipe: recipeViews.recipe }).from(recipeViews).where(eq(recipeViews.userId, user.id));
  const viewed = views.map((v) => v.recipe);
  const price = activeSub?.items.data[0]?.price;
  const isActive = Boolean(activeSub);
  return {
    email: user.email,
    state: activeSub ? activeSub.status : hadSub ? "expired" : "free",
    isActive,
    plan: planFromPrice(price),
    trialEnd: activeSub?.trial_end ? new Date(activeSub.trial_end * 1000).toISOString() : null,
    currentPeriodEnd: activeSub?.current_period_end ? new Date(activeSub.current_period_end * 1000).toISOString() : null,
    cancelAtPeriodEnd: Boolean(activeSub?.cancel_at_period_end),
    hadSubscription: hadSub,
    recipesViewed: viewed,
    freeRecipesUsed: viewed.length,
    freeRecipesLimit: FREE_RECIPE_LIMIT,
    freeRecipesRemaining: isActive ? null : Math.max(0, FREE_RECIPE_LIMIT - viewed.length),
    _sub: activeSub,
  };
}

function publicSummary(s: Awaited<ReturnType<typeof accountSummary>>) {
  const { _sub, ...pub } = s;
  return pub;
}

app.get("/api/plans", (_req, res) => {
  res.json({
    plans: Object.entries(PLANS).map(([id, p]) => ({
      id, name: p.label, amountPence: p.amount, currency: "gbp", interval: p.interval, trialDays: TRIAL_DAYS,
    })),
    freeRecipesLimit: FREE_RECIPE_LIMIT,
  });
});

app.get("/api/account", async (req, res, next) => {
  try { res.json(publicSummary(await accountSummary(requireUser(req)))); } catch (err) { next(err); }
});

app.get("/api/profile", async (req, res, next) => {
  try {
    const user = requireUser(req);
    const [p] = await db.select().from(profiles).where(eq(profiles.userId, user.id));
    res.json({
      profile: p ? {
        sex: p.sex, age: p.age, heightCm: p.heightCm, weightKg: p.weightKg,
        activity: p.activity, goal: p.goal, units: p.units,
        targets: p.kcalTarget ? { kcal: p.kcalTarget, protein: p.proteinTarget, carbs: p.carbsTarget, fat: p.fatTarget } : null,
        diet: p.diet, allergies: p.allergies, updatedAt: p.updatedAt,
      } : null,
    });
  } catch (err) { next(err); }
});

app.put("/api/profile", async (req, res, next) => {
  try {
    const user = requireUser(req);
    const b = req.body ?? {};
    const values: Record<string, unknown> = { userId: user.id, updatedAt: new Date() };
    for (const k of ["sex", "age", "heightCm", "weightKg", "activity", "goal", "units", "diet", "allergies"]) {
      if (k in b) values[k] = b[k];
    }
    if (b.targets && typeof b.targets === "object") {
      values.kcalTarget = b.targets.kcal ?? null;
      values.proteinTarget = b.targets.protein ?? null;
      values.carbsTarget = b.targets.carbs ?? null;
      values.fatTarget = b.targets.fat ?? null;
    } else if (b.targets === null) {
      Object.assign(values, { kcalTarget: null, proteinTarget: null, carbsTarget: null, fatTarget: null });
    }
    const [saved] = await db.insert(profiles).values(values as typeof profiles.$inferInsert)
      .onConflictDoUpdate({ target: profiles.userId, set: values }).returning();
    res.json({ profile: saved });
  } catch (err) { next(err); }
});

app.get("/api/food-log", async (req, res, next) => {
  try {
    const user = requireUser(req);
    const from = typeof req.query.from === "string" ? req.query.from : "2000-01-01";
    const to = typeof req.query.to === "string" ? req.query.to : "2099-12-31";
    const entries = await db.select().from(foodLog)
      .where(and(eq(foodLog.userId, user.id), gte(foodLog.day, from), lte(foodLog.day, to)))
      .orderBy(asc(foodLog.createdAt));
    res.json({ entries });
  } catch (err) { next(err); }
});

app.post("/api/food-log", async (req, res, next) => {
  try {
    const user = requireUser(req);
    const b = req.body ?? {};
    const [entry] = await db.insert(foodLog).values({
      userId: user.id,
      day: String(b.day || new Date().toISOString().slice(0, 10)),
      meal: String(b.meal || "Snack"),
      name: String(b.name || "Food"),
      kcal: Math.round(Number(b.kcal) || 0),
      protein: Number(b.protein) || 0,
      carbs: Number(b.carbs) || 0,
      fat: Number(b.fat) || 0,
    }).returning();
    res.json({ entry });
  } catch (err) { next(err); }
});

app.delete("/api/food-log/:id", async (req, res, next) => {
  try {
    const user = requireUser(req);
    const id = Number(req.params.id);
    if (Number.isFinite(id)) {
      await db.delete(foodLog).where(and(eq(foodLog.id, id), eq(foodLog.userId, user.id)));
    }
    res.json({ ok: true });
  } catch (err) { next(err); }
});

app.post("/api/checkout", async (req, res, next) => {
  try {
    const user = requireUser(req);
    const plan = req.body?.plan as PlanId;
    if (!(plan in PLANS)) throw new HttpError(400, "invalid_plan", "Unknown plan.");
    const summary = await accountSummary(user);
    if (summary.isActive) throw new HttpError(409, "already_subscribed", "You already have an active subscription.");
    const customer = await getOrCreateCustomer(user);
    const prices = await getPriceIds();
    const origin = `${req.protocol}://${req.get("host")}`;
    const url = await createCheckoutUrl({
      customer: customer.id,
      priceId: prices[plan],
      plan,
      userId: user.id,
      trial: !summary.hadSubscription,
      origin,
    });
    res.json({ url });
  } catch (err) { next(err); }
});

app.post("/api/recipe-access", async (req, res, next) => {
  try {
    const user = requireUser(req);
    const recipe = (req.body?.recipe || "").trim();
    const content = RECIPE_CONTENT[recipe];
    if (!content) throw new HttpError(404, "unknown_recipe", "Recipe not found.");
    const summary = await accountSummary(user);
    if (summary.isActive || summary.recipesViewed.includes(recipe)) {
      return res.json({ allowed: true, recipe, ...content, account: publicSummary(summary) });
    }
    if (summary.freeRecipesUsed >= FREE_RECIPE_LIMIT) {
      throw new HttpError(402, "paywall", `Your ${FREE_RECIPE_LIMIT} free recipe methods have been used. Subscribe to unlock every recipe.`, {
        account: publicSummary(summary),
      });
    }
    await db.insert(recipeViews).values({ userId: user.id, recipe }).onConflictDoNothing();
    res.json({ allowed: true, recipe, ...content, account: publicSummary(await accountSummary(user)) });
  } catch (err) { next(err); }
});
app.get("/api/world-recipes", async (req, res, next) => {
  try {
    const input = parseSearch(req.query as Record<string, unknown>);
    if (input.items.length === 0) {
      return res.json({ recipes: [], cached: true, query: input.query, ingredients: [] });
    }
    const hit = await cachedSearch(input);
    const recipes = hit ? hit.recipes : await runSearch(input, () => {});
    res.json({
      recipes: recipes.map(publicRecipe),
      cached: Boolean(hit),
      query: input.query,
      ingredients: input.items,
    });
  } catch (err) { next(err); }
});
app.get("/api/world-recipes/search", async (req, res, next) => {
  try {
    const input = parseSearch(req.query as Record<string, unknown>);
    if (input.items.length === 0) {
      return res.json({ dishes: [], cached: true, query: input.query, ingredients: [] });
    }
    const hit = await cachedSearch(input);
    const recipes = hit ? hit.recipes : await runSearch(input, () => {});
    res.json({
      recipes: recipes.map(publicRecipe),
      cached: Boolean(hit),
      query: input.query,
      ingredients: input.items,
    });
  } catch (err) { next(err); }
});

app.post("/api/world-recipes/open", async (req, res, next) => {
  try {
    requireUser(req);
    const recipe = await getWorldRecipe(req.body?.id || "");
    if (!recipe) throw new HttpError(404, "not_found", "This recipe has expired. Search again to see it.");
    const equipment = (Array.isArray(req.body?.equipment) ? req.body.equipment : [])
      .filter((e: unknown): e is string => typeof e === "string" && (EQUIPMENT_KEYS as readonly string[]).includes(e));
    res.json(await getWorldMethod(recipe, equipment));
  } catch (err) { next(err); }
});

app.post("/api/subscription/start", async (req, res, next) => {
  try {
    const user = requireUser(req);
    const plan = req.body?.plan as PlanId;
    const summary = await accountSummary(user);
    if (!summary._sub || summary.state !== "trialing") throw new HttpError(409, "not_trialing", "Your plan has already started.");
    await startPlanNow(summary._sub, plan);
    res.json(publicSummary(await accountSummary(user)));
  } catch (err) { next(err); }
});

app.post("/api/subscription/cancel-trial", async (req, res, next) => {
  try {
    const user = requireUser(req);
    const summary = await accountSummary(user);
    if (!summary._sub || summary.state !== "trialing") throw new HttpError(409, "not_trialing", "Only a free trial can be cancelled here.");
    await stripe().subscriptions.cancel(summary._sub.id);
    res.json(publicSummary(await accountSummary(user)));
  } catch (err) { next(err); }
});

app.post("/api/billing-portal", async (req, res, next) => {
  try {
    const user = requireUser(req);
    const customer = await getOrCreateCustomer(user);
    const origin = `${req.protocol}://${req.get("host")}`;
    res.json({ url: await billingPortalUrl(customer.id, origin) });
  } catch (err) { next(err); }
});

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error("SERVER ERR:", err);
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
  if (err instanceof WorldSearchError) return res.status(503).json({ error: "search_failed", message: err.message });
  if (err instanceof PaymentsUnavailableError) return res.status(503).json({ error: "payments_unavailable", message: err.message });
  console.error(err);
  res.status(500).json({ error: "server_error", message: "Something went wrong. Please try again." });
});

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, () => console.log(`PantryChefGo running on port ${PORT}`));
