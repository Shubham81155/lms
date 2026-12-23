-- Columns behind a round of fixes, and a rule the database now keeps itself: a row may only point at a course of
-- its own organisation.

-- Sign-in identity and directory identity are separate things.
ALTER TABLE "User" ADD COLUMN "idpIssuer" TEXT, ADD COLUMN "scimExternalId" TEXT;
CREATE UNIQUE INDEX "User_tenantId_scimExternalId_key" ON "User"("tenantId", "scimExternalId");
UPDATE "User" SET "scimExternalId" = "idpSubjectId" WHERE "idpProvider" = 'SCIM' AND "idpSubjectId" IS NOT NULL;
UPDATE "User" u SET "idpIssuer" = c."issuer"
  FROM "SsoConnection" c
  WHERE c."tenantId" = u."tenantId" AND u."idpProvider" = 'OIDC' AND u."idpSubjectId" IS NOT NULL;
-- A SAML subject is stored as saml:<entity id>|<name id>.
UPDATE "User" SET "idpIssuer" = substring("idpSubjectId" FROM '^saml:([^|]*)\|')
  WHERE "idpProvider" = 'SAML' AND "idpSubjectId" LIKE 'saml:%|%';

-- Certificates of results that no longer stand.
ALTER TABLE "Certificate" ADD COLUMN "revokedAt" TIMESTAMP(3);
UPDATE "Certificate" c SET "revokedAt" = CURRENT_TIMESTAMP
  FROM "Enrollment" e
  WHERE e."id" = c."enrollmentId" AND e."status" IN ('FAILED', 'IN_PROGRESS', 'ENROLLED');

ALTER TABLE "Subscription" ADD COLUMN "lastEventAt" TIMESTAMP(3);

ALTER TABLE "ScormPackage" ADD COLUMN "withdrawnAt" TIMESTAMP(3);
UPDATE "ScormPackage" p SET "withdrawnAt" = COALESCE(f."scannedAt", CURRENT_TIMESTAMP)
  FROM "StoredFile" f
  WHERE f."id" = p."sourceFileId" AND f."scanStatus" = 'INFECTED';

ALTER TABLE "Notification" ADD COLUMN "emailClaimedAt" TIMESTAMP(3);

-- A foreign key alone accepts another organisation's course. Runs with the caller's rights: under row-level
-- security another organisation's course is not visible, so it is refused either way.
CREATE FUNCTION app_check_course_tenant() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."courseId" IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM "Course" c WHERE c."id" = NEW."courseId" AND c."tenantId" = NEW."tenantId") THEN
    RAISE EXCEPTION 'course % does not belong to the organisation of this % row', NEW."courseId", TG_TABLE_NAME
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END
$$;

-- Every table with a tenantId and a foreign key from courseId to Course.
DO $$
DECLARE t text;
BEGIN
  FOR t IN
    SELECT c.relname
    FROM pg_constraint k
    JOIN pg_class c ON c.oid = k.conrelid
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.conkey[1] AND a.attname = 'courseId'
    WHERE k.contype = 'f' AND k.confrelid = '"Course"'::regclass AND array_length(k.conkey, 1) = 1
      AND EXISTS (SELECT 1 FROM pg_attribute x WHERE x.attrelid = c.oid AND x.attname = 'tenantId' AND NOT x.attisdropped)
  LOOP
    EXECUTE format(
      'CREATE TRIGGER course_same_tenant BEFORE INSERT OR UPDATE OF "courseId", "tenantId" ON %I FOR EACH ROW EXECUTE FUNCTION app_check_course_tenant()',
      t
    );
  END LOOP;
END
$$;
