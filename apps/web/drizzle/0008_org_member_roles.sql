ALTER TABLE "org_members" ALTER COLUMN "role" SET DEFAULT 'write';--> statement-breakpoint
UPDATE "org_members"
SET "role" = CASE
	WHEN "role" IN ('owner', 'admin') THEN 'admin'
	WHEN "role" IN ('member', 'write') THEN 'write'
	ELSE 'read'
END;--> statement-breakpoint
ALTER TABLE "org_members" ADD CONSTRAINT "org_members_role_check"
	CHECK ("role" IN ('read', 'write', 'admin'));
