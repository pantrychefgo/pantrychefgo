import express from "express";
import jwt from "jsonwebtoken";
import { OAuth2Client } from "google-auth-library";
import { and, asc, eq, gte, lte, sql } from "drizzle-orm";
import { db } from "./db/index.ts";
import { accounts, foodLog, profiles, recipeViews } from "./db/schema.ts";
import {
  PLANS, PaymentsUnavailableError, PlanId, billingPortalUrl,
  createCheckout, getOrCreateCustomer, startPlanNow, stripe,
  subscriptionSummary, type Customer,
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
  res.type("application/javascript").send(`
    const listeners = {};
    let currentUser = null;
    try { currentUser = JSON.parse(localStorage.getItem("pcg_user") || "null"); } catch {}
    const emit = (ev, data) => (listeners[ev] || []).forEach(fn => fn(data));

    function loadGsi() {
      return new Promise((resolve) => {
        if (window.google?.accounts?.id) return resolve();
        const s = document.createElement("script");
        s.src = "https://google.com";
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

const FREE_RECIPE_LIMIT = 2;

async function ensureAccount(user: AuthUser) {
  await db.insert(accounts).values({ userId: user.id, email: user.email })
    .onConflictDoUpdate({ target: accounts.userId, set: { email: user.email } });
  const [row] = await db.select().from(accounts).where(eq(accounts.userId, user.id));
  return row;
}

async function resolveCustomer(user: AuthUser): Promise<{ row: typeof accounts.$inferSelect; customer: Customer | null }> {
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

async function accountSummary(user: AuthUser) {
  const { customer } = await resolveCustomer(user);
  const sub = await subscriptionSummary(customer);
  const views = await db.select({ recipe: recipeViews.recipe }).from(recipeViews).where(eq(recipeViews.userId, user.id));
  const viewed = views.map((v) => v.recipe);
  return {
    email: user.email,
    state: sub.state,
    isActive: sub.isActive,
    plan: sub.plan,
    trialEnd: sub.trialEnd,
    currentPeriodEnd: sub.currentPeriodEnd,
    cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
    recipesViewed: viewed,
    freeRecipesUsed: viewed.length,
    freeRecipesLimit: FREE_RECIPE_LIMIT,
    freeRecipesRemaining: sub.isActive ? null : Math.max(0, FREE_RECIPE_LIMIT - viewed.length),
    _sub: sub._sub,
  };
}

function publicSummary(s: Awaited<ReturnType<typeof accountSummary>>) {
  const { _sub, ...pub } = s;
  return pub;
}

app.get("/api/plans", (_req, res) => {
  res.json({
    plans: Object.values(PLANS).map((p) => ({
      id: p.id, name: p.name, amountPence: p.amountPence, currency: p.currency, interval: p.interval, trialDays: p.trialDays,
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

