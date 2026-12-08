import { sql } from "drizzle-orm";
import { pgTable, text, timestamp, primaryKey, index, integer, real, serial, date, jsonb } from "drizzle-orm/pg-core";

// One row per PantryChefGo account (Netlify Identity user), linked to a Stripe customer.
export const accounts = pgTable("accounts", {
  userId: text("user_id").primaryKey(),
  email: text("email").notNull(),
  stripeCustomerId: text("stripe_customer_id").unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// Each distinct recipe a person has opened. Used to enforce the 10-recipe limit during the free month.
export const recipeViews = pgTable(
  "recipe_views",
  {
    userId: text("user_id").notNull().references(() => accounts.userId, { onDelete: "cascade" }),
    recipe: text("recipe").notNull(),
    viewedAt: timestamp("viewed_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.recipe] }), index("recipe_views_user_idx").on(t.userId)],
);

// Body stats, daily targets and dietary needs, so they follow the person across devices.
export const profiles = pgTable("profiles", {
  userId: text("user_id").primaryKey().references(() => accounts.userId, { onDelete: "cascade" }),
  sex: text("sex"),
  age: integer("age"),
  heightCm: real("height_cm"),
  weightKg: real("weight_kg"),
  activity: text("activity"),
  goal: text("goal"),
  units: text("units"),
  kcalTarget: integer("kcal_target"),
  proteinTarget: integer("protein_target"),
  carbsTarget: integer("carbs_target"),
  fatTarget: integer("fat_target"),
  diet: text("diet").notNull().default("any"),
  allergies: jsonb("allergies").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// What someone ate on a given day, with the calories and macros at the time they logged it.
export const foodLog = pgTable(
  "food_log",
  {
    id: serial("id").primaryKey(),
    userId: text("user_id").notNull().references(() => accounts.userId, { onDelete: "cascade" }),
    eatenOn: date("eaten_on").notNull(),
    name: text("name").notNull(),
    recipe: text("recipe"),
    servings: real("servings").notNull().default(1),
    kcal: integer("kcal").notNull(),
    protein: real("protein").notNull(),
    carbs: real("carbs").notNull(),
    fat: real("fat").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("food_log_user_day_idx").on(t.userId, t.eatenOn)],
);
