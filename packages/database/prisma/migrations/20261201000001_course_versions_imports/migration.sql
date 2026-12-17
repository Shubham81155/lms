-- Course versioning (immutable snapshots) and outline imports (CSV / IMS Common Cartridge dry-run + confirm).

CREATE TABLE "CourseVersion" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "versionNumber" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "label" TEXT,
    "createdById" TEXT,
    "snapshotJson" JSONB NOT NULL,
    "moduleCount" INTEGER NOT NULL,
    "lessonCount" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CourseVersion_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CourseVersion_courseId_versionNumber_key" ON "CourseVersion"("courseId", "versionNumber");
CREATE INDEX "CourseVersion_tenantId_courseId_idx" ON "CourseVersion"("tenantId", "courseId");
ALTER TABLE "CourseVersion" ADD CONSTRAINT "CourseVersion_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CourseVersion" ADD CONSTRAINT "CourseVersion_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "Course"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "CourseImport" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "createdById" TEXT,
    "format" TEXT NOT NULL,
    "filename" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PREVIEW',
    "planJson" JSONB NOT NULL,
    "reportJson" JSONB NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "appliedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CourseImport_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CourseImport_tenantId_courseId_idx" ON "CourseImport"("tenantId", "courseId");
CREATE INDEX "CourseImport_expiresAt_idx" ON "CourseImport"("expiresAt");
ALTER TABLE "CourseImport" ADD CONSTRAINT "CourseImport_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CourseImport" ADD CONSTRAINT "CourseImport_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "Course"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CourseVersion" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CourseVersion" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "CourseVersion" USING ("tenantId" = app_current_tenant()) WITH CHECK ("tenantId" = app_current_tenant());
ALTER TABLE "CourseImport" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CourseImport" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "CourseImport" USING ("tenantId" = app_current_tenant()) WITH CHECK ("tenantId" = app_current_tenant());
