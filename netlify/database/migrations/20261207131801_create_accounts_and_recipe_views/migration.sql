CREATE TABLE "accounts" (
	"user_id" text PRIMARY KEY,
	"email" text NOT NULL,
	"stripe_customer_id" text UNIQUE,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "recipe_views" (
	"user_id" text,
	"recipe" text,
	"viewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recipe_views_pkey" PRIMARY KEY("user_id","recipe")
);
--> statement-breakpoint
CREATE INDEX "recipe_views_user_idx" ON "recipe_views" ("user_id");--> statement-breakpoint
ALTER TABLE "recipe_views" ADD CONSTRAINT "recipe_views_user_id_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "accounts"("user_id") ON DELETE CASCADE;