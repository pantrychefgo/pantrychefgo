import express from "express";
import jwt from "jsonwebtoken";
import { OAuth2Client } from "google-auth-library";
import Stripe from "stripe";
import { and, asc, count, eq, gte, lte } from "drizzle-orm";
import { db } from "./db/index.ts";
import { accounts, recipeViews, profiles, foodLog } from "./db/schema.ts";
import {
  FREE_RECIPE_LIMIT, PLANS, TRIAL_DAYS, type PlanId, stripe, getPriceIds,
  planFromPrice, createCheckoutUrl, startPlanNow, billingPortalUrl, PaymentsUnavailableError,
} from "./netlify/server/billing.ts";
import { RECIPE_CONTENT } from "./netlify/server/recipes.ts";
import {
  EQUIPMENT_KEYS, WorldSearchError, cachedSearch, getWorldMethod,
  getWorldRecipe, parseSearch, publicRecipe, runSearch,
} from "./netlify/server/world.ts";

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static("public"));

const JWT_SECRET = process.env.JWT_SECRET || process.env.STRIPE_SECRET_KEY || "pantrychefgo-secret-key";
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
// ---------- Drop-in Google Sign-In Client (Replaces Netlify Identity) ----------
app.get("/auth-client.js", (_req, res) => {
  res.type("application/javascript").send(`
    const listeners = {};
    let currentUser = null;
    try { currentUser = JSON.parse(localStorage.getItem("pcg_user") || "null"); } catch {}
    const emit = (ev, data) => (listeners[ev] || []).forEach(fn => fn(data));

    function loadGsi() {
      return new Promise((resolve) => {
        if (window.google?.accounts?.id) return resolve();
        const s = document.createElement("script");
        s.src = "https://accounts.google.com/gsi/client";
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
      }
    }

    const identity = {
      init() {
        if (currentUser) {
          currentUser.jwt = () => Promise.resolve(currentUser.token?.access_token);
          setTimeout(() => emit("init", currentUser), 10);
        } else {
          setTimeout(() => emit("init", null), 10);
        }
      },
      handleAuthCallback() {},
      on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
      off(ev, fn) { listeners[ev] = (listeners[ev] || []).filter(f => f !== fn); },
      currentUser() { return currentUser; },
      async open() {
        await loadGsi();
        window.google.accounts.id.initialize({
          client_id: ${JSON.stringify(GOOGLE_CLIENT_ID)},
          callback: handleCredential,
        });
        const boxes = Array.from(document.querySelectorAll("*")).filter(
          el => el.children.length === 0 && el.textContent?.trim() === "Loading..."
        );
        const target = boxes[boxes.length - 1]?.parentElement;
        if (target) {
          target.innerHTML = '<div id="pcg-google-btn" style="display:flex;justify-content:center;padding:16px 0;"></div>';
          window.google.accounts.id.renderButton(document.getElementById("pcg-google-btn"), {
            theme: "outline", size: "large", width: 260, text: "continue_with"
          });
        } else {
          window.google.accounts.id.prompt();
        }
      },
      close() {},
      logout() {
        currentUser = null;
        localStorage.removeItem("pcg_user");
        emit("logout");
      },
    };
    window.netlifyIdentity = identity;
    export default identity;
  `);
});

app.post("/api/auth/google", async (req, res, next) => {
  try {
    const credential = req.body?.credential;
    if (!credential) throw new HttpError(400, "missing_token", "Missing Google token.");
    const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
    const payload = ticket.getPayload();
    if (!payload?.sub || !payload.email) throw new HttpError(401, "invalid_token", "Invalid Google login.");
    const user: AuthUser = { id: `google_${payload.sub}`, email: payload.email };
    const token = jwt.sign(user, JWT_SECRET, { expiresIn: "30d" });
    res.json({ token, user });
  } catch (err) { next(err); }
});

function requireUser(req: express.Request): AuthUser {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : null;
  if (!token) throw new HttpError(401, "signed_out", "Please log in.");
  try {
    return jwt.verify(token, JWT_SECRET) as AuthUser;
  } catch {
    throw new HttpError(401, "signed_out", "Your session has expired. Please log in again.");
  }
}

// ---------- Account + Stripe Helpers ----------
async function getAccount(user: AuthUser) {
  const [existing] = await db.select().from(accounts).where(eq(accounts.userId, user.id));
  if (existing) return existing;
  const [created] = await db.insert(accounts).values({ userId: user.id, email: user.email }).onConflictDoNothing().returning();
  return created ?? (await db.select().from(accounts).where(eq(accounts.userId, user.id)))[0];
}

async function getOrCreateCustomer(user: AuthUser) {
  const account = await getAccount(user);
  if (account.stripeCustomerId) return account.stripeCustomerId;
  const customer = await stripe().customers.create({ email: user.email, metadata: { user_id: user.id } });
  const [updated] = await db.update(accounts).set({ stripeCustomerId: customer.id }).where(eq(accounts.userId, user.id)).returning();
  return updated.stripeCustomerId!;
}

const LIVE = new Set(["trialing", "active", "past_due", "unpaid", "incomplete"]);
async function getSubscriptionInfo(customerId: string | null) {
  if (!customerId) return { sub: null as Stripe.Subscription | null, hadSubscription: false };
  const list = await stripe().subscriptions.list({ customer: customerId, status: "all", limit: 20 });
  return { sub: list.data.find((s) => LIVE.has(s.status)) ?? null, hadSubscription: list.data.length > 0 };
}

const stateOf = (sub: Stripe.Subscription | null) =>
  !sub ? "none" : sub.status === "trialing" ? "trialing" : sub.status === "active" ? "active" : "payment_issue";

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
    user: { email: user.email }, state, plan: planFromPrice(item?.price),
    trialEndsAt: sub?.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null,
    renewsAt: item?.current_period_end ? new Date(item.current_period_end * 1000).toISOString() : null,
    cancelAtPeriodEnd: Boolean(sub?.cancel_at_period_end || sub?.cancel_at),
    trialAvailable: !hadSubscription, recipesUsed: used, recipeLimit: FREE_RECIPE_LIMIT, viewedRecipes: viewed,
    _sub: sub, _customerId: account.stripeCustomerId,
  };
}
const publicSummary = ({ _sub, _customerId, ...rest }: Awaited<ReturnType<typeof accountSummary>>) => rest;

// ---------- API Routes ----------
app.get("/api/plans", (_req, res) => {
  res.json({ trialDays: TRIAL_DAYS, freeRecipes: FREE_RECIPE_LIMIT, plans: { monthly: PLANS.monthly.label, yearly: PLANS.yearly.label } });
});

app.post("/api/world-recipes", async (req, res, next) => {
  try {
    const input = parseSearch((req.body ?? {}) as Record<string, unknown>);
    if (!input.ingredients.length) throw new HttpError(400, "invalid", "Add at least one ingredient.");
    const cached = await cachedSearch(input);
    if (cached) return res.json({ recipes: cached.map(publicRecipe) });
    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    const recipes = await runSearch(input, (r) => res.write(JSON.stringify({ recipe: publicRecipe(r) }) + "\n"));
    res.write(JSON.stringify({ done: true, recipes: recipes.map(publicRecipe) }) + "\n");
    res.end();
  } catch (err) { next(err); }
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
    if (plan !== "monthly" && plan !== "yearly") throw new HttpError(400, "bad_plan", "Choose monthly or yearly.");
    const summary = await accountSummary(user);
    if (summary.state !== "none") throw new HttpError(409, "already_subscribed", "You already have a subscription.");
    const [customer, prices] = await Promise.all([getOrCreateCustomer(user), getPriceIds()]);
    const origin = `${req.protocol}://${req.get("host")}`;
    const url = await createCheckoutUrl({ customer, priceId: prices[plan], plan, trial: summary.trialAvailable, origin, userId: user.id });
    res.json({ url });
  } catch (err) { next(err); }
});

app.post("/api/recipes/open", async (req, res, next) => {
  try {
    const user = requireUser(req);
    const content = RECIPE_CONTENT[req.body?.name || ""];
    if (!content) throw new HttpError(404, "not_found", "Recipe not found.");
    const summary = await accountSummary(user);
    if (summary.state === "none") throw new HttpError(402, "subscription_required", "Start your free month to see recipes.");
    res.json(content);  } catch (err) { next(err); }
});

app.post("/api/world-recipes/open", async (req, res, next) => {
  try {
    const user = requireUser(req);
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
    res.json({ url: await billingPortalUrl(customer, `${origin}/`) });
  } catch (err) { next(err); }
});

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
  if (err instanceof WorldSearchError) return res.status(503).json({ error: "search_failed", message: err.message });
  if (err instanceof PaymentsUnavailableError) return res.status(503).json({ error: "payments_unavailable", message: err.message });
  console.error(err);
  res.status(500).json({ error: "server_error", message: "Something went wrong. Please try again." });
});

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, () => console.log(`PantryChefGo running on port ${PORT}`));

