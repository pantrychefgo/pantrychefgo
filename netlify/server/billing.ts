// Stripe billing for PantryChefGo: a free month (up to 10 recipes), then £1.79 a month or £15 a year.
import Stripe from "stripe";

export const FREE_RECIPE_LIMIT = 10;
export const TRIAL_DAYS = 30;
export const PLANS = {
  monthly: { lookupKey: "pantrychef_monthly_gbp", amount: 179, interval: "month" as const, label: "£1.79 a month" },
  yearly: { lookupKey: "pantrychef_yearly_gbp", amount: 1500, interval: "year" as const, label: "£15 a year" },
};
export type PlanId = keyof typeof PLANS;
const planIdFor = (lookupKey: string | null) =>
  (Object.keys(PLANS) as PlanId[]).find((id) => PLANS[id].lookupKey === lookupKey) ?? "monthly";
const PRODUCT_ID = "pantrychef_premium";

export class PaymentsUnavailableError extends Error {}

let client: Stripe | null = null;
export const stripe = () => {
  if (!client) {
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) throw new PaymentsUnavailableError("Payments aren't set up yet.");
    client = new Stripe(key);
  }
  return client;
};

// Prices are created in Stripe on first use and found again by lookup key, so no dashboard setup is needed.
// The product carries a tax category (SaaS, personal use), which Stripe Managed Payments needs to work out VAT.
const TAX_CODE = "txcd_10103000";
let priceCache: Record<PlanId, string> | null = null;
async function ensureProduct(s: Stripe) {
  try {
    const product = await s.products.retrieve(PRODUCT_ID);
    if (!product.tax_code) await s.products.update(PRODUCT_ID, { tax_code: TAX_CODE });
    return product;
  } catch (err) {
    if (!(err instanceof Stripe.errors.StripeInvalidRequestError) || err.code !== "resource_missing") throw err;
    return s.products.create({
      id: PRODUCT_ID,
      name: "PantryChefGo Premium",
      description: "Recipes from what you have, smart UK grocery lists, loyalty cards and ordering.",
      tax_code: TAX_CODE,
    });
  }
}
export async function getPriceIds(): Promise<Record<PlanId, string>> {
  if (priceCache) return priceCache;
  const s = stripe();
  const product = await ensureProduct(s);
  const keys = Object.values(PLANS).map((p) => p.lookupKey);
  const found = await s.prices.list({ lookup_keys: keys, active: true, limit: 10 });
  // Only VAT-inclusive prices count, so customers pay exactly £1.79 or £15 with VAT already in it.
  // Older prices without that setting are replaced; existing subscriptions on them carry on unchanged.
  const current = found.data.filter((p) => p.tax_behavior === "inclusive" && p.unit_amount === PLANS[planIdFor(p.lookup_key)]?.amount);
  const byKey = new Map(current.map((p) => [p.lookup_key, p.id]));
  for (const id of Object.keys(PLANS) as PlanId[]) {
    const plan = PLANS[id];
    if (byKey.has(plan.lookupKey)) continue;
    const old = found.data.filter((p) => p.lookup_key === plan.lookupKey);
    const price = await s.prices.create({
      product: product.id,
      currency: "gbp",
      unit_amount: plan.amount,
      recurring: { interval: plan.interval },
      tax_behavior: "inclusive", // UK prices are shown including VAT
      lookup_key: plan.lookupKey,
      transfer_lookup_key: true,
      nickname: `PantryChefGo ${id}`,
    });
    byKey.set(plan.lookupKey, price.id);
    for (const p of old) await s.prices.update(p.id, { active: false });
  }
  priceCache = { monthly: byKey.get(PLANS.monthly.lookupKey)!, yearly: byKey.get(PLANS.yearly.lookupKey)! };
  return priceCache;
}

export const planFromPrice = (price?: Stripe.Price | null): PlanId | null => {
  if (!price) return null;
  if (price.lookup_key === PLANS.yearly.lookupKey || price.recurring?.interval === "year") return "yearly";
  if (price.lookup_key === PLANS.monthly.lookupKey || price.recurring?.interval === "month") return "monthly";
  return null;
};

// Card details are always collected up front: by card, Apple Pay or Google Pay, which Checkout shows
// automatically on devices that support them (from the account's payment method settings). With a trial, nothing is charged for 30 days.
// No custom_text or payment_method_configuration here: the Stripe account uses Managed Payments, which rejects both.
export async function createCheckoutUrl(opts: { customer: string; priceId: string; plan: PlanId; trial: boolean; origin: string; userId: string }) {
  const { customer, priceId, plan, trial, origin, userId } = opts;
  const session = await stripe().checkout.sessions.create({
    mode: "subscription",
    customer,
    client_reference_id: userId,
    line_items: [{ price: priceId, quantity: 1 }],
    payment_method_collection: "always",
    locale: "en-GB",
    subscription_data: {
      metadata: { netlify_user_id: userId },
      ...(trial
        ? { trial_period_days: TRIAL_DAYS, trial_settings: { end_behavior: { missing_payment_method: "cancel" as const } } }
        : {}),
    },
    success_url: `${origin}/?checkout=success`,
    cancel_url: `${origin}/?checkout=cancelled`,
  });
  return session.url!;
}

// After the free recipes: end the trial now, switch to the chosen plan and charge the saved card straight away.
export async function startPlanNow(sub: Stripe.Subscription, plan: PlanId) {
  const prices = await getPriceIds();
  const item = sub.items.data[0];
  return stripe().subscriptions.update(sub.id, {
    items: [{ id: item.id, price: prices[plan] }],
    trial_end: "now",
    proration_behavior: "none",
    payment_behavior: "error_if_incomplete",
    cancel_at_period_end: false,
  });
}

export async function billingPortalUrl(customer: string, returnUrl: string) {
  const s = stripe();
  const params: Stripe.BillingPortal.SessionCreateParams = { customer, return_url: returnUrl };
  try {
    return (await s.billingPortal.sessions.create(params)).url;
  } catch (err) {
    // No default portal settings saved in Stripe yet: use or create a configuration and retry.
    if (!(err instanceof Stripe.errors.StripeInvalidRequestError)) throw err;
    const existing = await s.billingPortal.configurations.list({ active: true, limit: 1 });
    const config =
      existing.data[0] ??
      (await s.billingPortal.configurations.create({
        business_profile: { headline: "Manage your PantryChefGo subscription" },
        features: {
          customer_update: { enabled: true, allowed_updates: ["email", "address"] },
          invoice_history: { enabled: true },
          payment_method_update: { enabled: true },
          subscription_cancel: { enabled: true, mode: "at_period_end" },
        },
      }));
    return (await s.billingPortal.sessions.create({ ...params, configuration: config.id })).url;
  }
}
