CREATE TABLE "food_log" (
	"id" serial PRIMARY KEY,
	"user_id" text NOT NULL,
	"eaten_on" date NOT NULL,
	"name" text NOT NULL,
	"recipe" text,
	"servings" real DEFAULT 1 NOT NULL,
	"kcal" integer NOT NULL,
	"protein" real NOT NULL,
	"carbs" real NOT NULL,
	"fat" real NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "profiles" (
	"user_id" text PRIMARY KEY,
	"sex" text,
	"age" integer,
	"height_cm" real,
	"weight_kg" real,
	"activity" text,
	"goal" text,
	"units" text,
	"kcal_target" integer,
	"protein_target" integer,
	"carbs_target" integer,
	"fat_target" integer,
	"diet" text DEFAULT 'any' NOT NULL,
	"allergies" jsonb DEFAULT '[]' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "food_log_user_day_idx" ON "food_log" ("user_id","eaten_on");--> statement-breakpoint
ALTER TABLE "food_log" ADD CONSTRAINT "food_log_user_id_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "accounts"("user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "profiles" ADD CONSTRAINT "profiles_user_id_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "accounts"("user_id") ON DELETE CASCADE;