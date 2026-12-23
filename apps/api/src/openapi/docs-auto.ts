// GENERATED ONCE from the route sources (summaries from each route's doc comment, request schemas
// from parseBody/parseQuery). Hand-written entries in docs.ts take precedence. This file is now
// source: edit it, or add richer entries to docs.ts, as endpoints are documented further.
import type { OperationDoc } from './docs';
import * as r_admin from '../routes/admin.routes';
import * as r_assessments from '../routes/assessments.routes';
import * as r_calendar from '../routes/calendar.routes';
import * as r_certificates from '../routes/certificates.routes';
import * as r_courses from '../routes/courses.routes';
import * as r_announcements from '../routes/announcements.routes';
import * as r_files from '../routes/files.routes';
import * as r_terms from '../routes/terms.routes';
import * as r_review from '../routes/course-review.routes';
import * as r_scorm from '../routes/scorm.routes';
import * as r_versions from '../routes/course-versions.routes';
import * as r_deadlines from '../routes/deadlines.routes';
import * as r_enrollments from '../routes/enrollments.routes';
import * as r_forum from '../routes/forum.routes';
import * as r_gradebook from '../routes/gradebook.routes';
import * as r_grading from '../routes/grading.routes';
import * as r_intelligence from '../routes/intelligence.routes';
import * as r_live from '../routes/live.routes';
import * as r_lti from '../routes/lti.routes';
import * as r_mfa from '../routes/mfa.routes';
import * as r_notifications from '../routes/notifications.routes';
import * as r_org from '../routes/org.routes';
import * as r_platform from '../routes/platform.routes';
import * as r_questionbank from '../routes/questionbank.routes';
import * as r_users from '../routes/users.routes';
import * as r_privacy from '../routes/privacy.routes';

/** Keyed `METHOD /express/style/path`. */
export const AUTO_DOCS: Record<string, Pick<OperationDoc, 'summary' | 'query' | 'body'>> = {
  'GET /api/v1/extensions': {
    summary: 'Course staff: the deadline extensions granted on one assignment or quiz.',
    query: r_deadlines.extensionListQuery as never,
  },
  'PUT /api/v1/extensions': {
    summary:
      'Course staff: give one enrolled learner a later due date on an assignment or quiz (later than the course-wide date, in the future; 409 EXTENSION_NO_DUE_DATE when it has none). The learner is notified; audited.',
    body: r_deadlines.extensionSchema,
  },
  'DELETE /api/v1/extensions/:id': { summary: 'Course staff: withdraw an extension; the course-wide due date applies again.' },
  'GET /api/v1/quizzes/:id/submissions/:subId/review': {
    summary:
      "One finished attempt, question by question, as the quiz's review policy allows (staff see everything; correct answers are shown to learners only under ANSWERS, once they have no attempts left or the quiz has closed).",
  },
  'GET /api/v1/admin/audit-logs/actions': {
    summary: "The action names recorded in this organisation's audit trail, with counts, for filtering.",
  },
  'GET /api/v1/admin/audit-logs/export.csv': {
    summary: 'The audit trail as CSV with the same filters as GET /admin/audit-logs (at most 50,000 rows). The export is itself audited.',
    query: r_admin.auditQuery as never,
  },
  'GET /api/v1/admin/audit-logs': { summary: 'administrators and auditors', query: r_admin.auditQuery as never },
  'GET /api/v1/admin/campuses': { summary: 'the hierarchy, with how many courses each department runs.' },
  'POST /api/v1/admin/campuses': { summary: 'POST /api/v1/admin/campuses', body: r_org.campusSchema },
  'DELETE /api/v1/admin/campuses/:id': {
    summary: 'DELETE: refused while the campus still has departments, so nothing is removed by surprise.',
  },
  'PATCH /api/v1/admin/campuses/:id': { summary: 'PATCH /api/v1/admin/campuses/:id', body: r_org.campusSchema },
  'POST /api/v1/admin/campuses/:id/departments': { summary: 'POST /api/v1/admin/campuses/:id/departments', body: r_org.departmentSchema },
  'GET /api/v1/admin/compliance': {
    summary:
      'What this deployment can actually verify about itself right now. It reports measured facts (database isolation, audit-trail protection, administrator MFA, ...), not certifications: SOC 2, FERPA and COPPA compliance are organisational and are only...',
  },
  'DELETE /api/v1/admin/departments/:id': {
    summary: 'DELETE: refused while courses are assigned, because they would silently lose their department.',
  },
  'PATCH /api/v1/admin/departments/:id': { summary: 'PATCH /api/v1/admin/departments/:id', body: r_org.departmentSchema },
  'GET /api/v1/admin/export': { summary: 'GET /api/v1/admin/export' },
  'GET /api/v1/admin/features': {
    summary: "What this organisation's plan includes. Only the platform operator can change it (PATCH /operator/tenants/:id).",
  },
  'DELETE /api/v1/admin/saml': { summary: 'DELETE /api/v1/admin/saml' },
  'GET /api/v1/admin/saml': { summary: 'GET /api/v1/admin/saml' },
  'PUT /api/v1/admin/saml': {
    summary:
      "configures the tenant's SAML identity provider. The IdP's signing certificate (or public key) is validated and pinned; a private key is refused. Only public material is stored.",
    body: r_platform.samlSchema,
  },
  'GET /api/v1/admin/scim-tokens': { summary: 'GET /api/v1/admin/scim-tokens' },
  'POST /api/v1/admin/scim-tokens': { summary: 'the bearer token is shown once; only its hash is stored.', body: r_platform.tokenSchema },
  'DELETE /api/v1/admin/scim-tokens/:id': { summary: 'DELETE /api/v1/admin/scim-tokens/:id' },
  'DELETE /api/v1/admin/sso': { summary: 'DELETE /api/v1/admin/sso' },
  'GET /api/v1/admin/sso': { summary: 'GET /api/v1/admin/sso' },
  'PUT /api/v1/admin/sso': {
    summary:
      "configures the tenant's OpenID Connect provider. Enabling it first reads the provider's discovery document, so a typo is reported here rather than at the first sign-in. The secret is stored encrypted and is never returned.",
    body: r_platform.ssoSchema,
  },
  'GET /api/v1/admin/stats': { summary: 'GET /api/v1/admin/stats' },
  'GET /api/v1/admin/tenant': { summary: 'GET /api/v1/admin/tenant' },
  'PATCH /api/v1/admin/tenant': { summary: 'PATCH /api/v1/admin/tenant', body: r_admin.updateTenantSchema },
  'GET /api/v1/admin/usage': { summary: 'seats, activity and volume for billing and capacity planning.' },
  'GET /api/v1/admin/webhooks': { summary: 'GET /api/v1/admin/webhooks' },
  'POST /api/v1/admin/webhooks': { summary: 'the signing secret is returned once, here only.', body: r_platform.endpointSchema },
  'DELETE /api/v1/admin/webhooks/:id': { summary: 'DELETE /api/v1/admin/webhooks/:id' },
  'PATCH /api/v1/admin/webhooks/:id': { summary: 'PATCH /api/v1/admin/webhooks/:id', body: r_platform.endpointSchema },
  'GET /api/v1/admin/webhooks/:id/deliveries': { summary: 'GET /api/v1/admin/webhooks/:id/deliveries' },
  'POST /api/v1/admin/webhooks/:id/test': { summary: 'sends a signed `webhook.test` event and reports the result.' },
  'GET /api/v1/analytics/at-risk': { summary: 'staff only; learners at MEDIUM or HIGH risk.', query: r_intelligence.atRiskQuery as never },
  'POST /api/v1/analytics/at-risk/nudge': { summary: 'course staff send an enrolled learner a nudge.', body: r_intelligence.nudgeSchema },
  'GET /api/v1/analytics/cohort': {
    summary:
      'Faculty analytics computed from live data: enrolment / completion metrics, assessment item analysis and early-warning learners. Instructors see only the courses they are assigned to; admins see the whole tenant.',
  },
  'GET /api/v1/analytics/pending-grading': {
    summary:
      "Assignment submissions still waiting for a grade, oldest first, in the caller's courses (or the whole tenant for administrators), with the plagiarism score when a provider has reported one.",
  },
  'GET /api/v1/analytics/proctoring': {
    summary:
      "Recent integrity events across the caller's courses (instructors, TAs) or the whole tenant (administrators), plus how many proctored attempts are open right now.",
  },
  'GET /api/v1/analytics/xapi/stream': {
    summary:
      "Admins and auditors browse the tenant's statements; instructors and assistants see their learners' statements about the courses they teach; everyone else sees only their own.",
    query: r_intelligence.streamQuery as never,
  },
  'POST /api/v1/appeals/:id/resolve': {
    summary:
      'A course editor (instructor or administrator, not a TA) decides. UPHELD must carry the corrected grade; DENIED must not. The new grade is validated before the appeal is closed, and closing is a conditional update so two reviewers cannot both resolve it.',
    body: r_grading.resolveSchema,
  },
  'DELETE /api/v1/assignments/:id': { summary: 'refused once learners have submitted', body: r_assessments.assignmentSubmissionSchema },
  'PATCH /api/v1/assignments/:id': { summary: 'PATCH /api/v1/assignments/:id', body: r_assessments.updateAssignmentSchema },
  'PUT /api/v1/assignments/:id/rubric': {
    summary:
      "{criteria} Sets the rubric (the assignment's max points become the sum of the criteria) or removes it with `criteria: null`. Refused once any submission has been graded, because that would change the meaning of grades already given.",
    body: r_grading.rubricSchema,
  },
  'GET /api/v1/assignments/:id/submissions': {
    summary: 'staff/auditors: all; learners: their own',
    query: r_assessments.submissionListQuery as never,
  },
  'POST /api/v1/assignments/:id/submissions': { summary: 'POST /api/v1/assignments/:id/submissions' },
  'POST /api/v1/assignments/:id/submissions/:subId/appeal': { summary: 'the owner asks for a review.', body: r_grading.appealSchema },
  'PATCH /api/v1/assignments/:id/submissions/:subId/grade': {
    summary: "Staff of the submission's own course only (not any instructor in the tenant).",
    body: r_assessments.gradeSubmissionSchema,
  },
  'POST /api/v1/assignments/:id/submit': { summary: 'POST /api/v1/assignments/:id/submit' },
  'POST /api/v1/auth/forgot-password': { summary: 'Always answers identically so the endpoint cannot be used to discover accounts.' },
  'POST /api/v1/auth/login': { summary: 'Verifies credentials, enforces lockout, and sets the session as an httpOnly cookie.' },
  'POST /api/v1/auth/logout': { summary: 'Always clears the session cookie, even if the token has already expired.' },
  'GET /api/v1/auth/me': { summary: 'Current user profile. Also rejects sessions whose account has since been locked or suspended.' },
  'POST /api/v1/auth/mfa/disable': { summary: '{password, code}: needs both factors.', body: r_mfa.disableSchema },
  'POST /api/v1/auth/mfa/enable': {
    summary: '{code}: confirms the authenticator and returns recovery codes once.',
    body: r_mfa.codeSchema,
  },
  'POST /api/v1/auth/mfa/setup': { summary: 'begins enrolment; returns the secret and otpauth:// URL once.' },
  'GET /api/v1/auth/mfa/status': {
    summary:
      'Whether the caller has two-step sign-in on, how many recovery codes remain, and whether the account has a password (single-sign-on accounts get their second factor from the identity provider).',
  },
  'POST /api/v1/auth/resend-verification': { summary: 'Sends a fresh verification link to the signed-in user.' },
  'POST /api/v1/auth/reset-password': { summary: 'Consumes a reset token, sets the new password and clears any lockout.' },
  'POST /api/v1/auth/saml/acs': { summary: 'the assertion consumer service.' },
  'GET /api/v1/auth/saml/metadata/:slug': { summary: 'what the administrator gives the IdP (public information).' },
  'GET /api/v1/auth/saml/start': { summary: 'redirects the browser to the identity provider with an AuthnRequest.' },
  'GET /api/v1/auth/sso/callback': { summary: 'GET /api/v1/auth/sso/callback' },
  'GET /api/v1/auth/sso/start': { summary: 'redirects to the identity provider.' },
  'GET /api/v1/auth/sso/status': { summary: 'lets the login page decide whether to show the SSO button.' },
  'POST /api/v1/auth/verify-email': { summary: 'Consumes an email verification token.' },
  'GET /api/v1/calendar/events': { summary: 'GET /api/v1/calendar/events' },
  'POST /api/v1/calendar/events': {
    summary: 'course editors for their course; admins for any / tenant-wide.',
    body: r_calendar.createSchema,
  },
  'DELETE /api/v1/calendar/events/:id': { summary: 'DELETE /api/v1/calendar/events/:id' },
  'PATCH /api/v1/calendar/events/:id': { summary: 'PATCH /api/v1/calendar/events/:id', body: r_calendar.updateSchema },
  'GET /api/v1/calendar/export.ics': {
    summary:
      'iCalendar feed of the same events (Google/Outlook/Apple), from 30 days ago unless `from` is given. With more than 500 the soonest are kept and X-Export-Truncated: true is sent.',
  },
  'GET /api/v1/certificates/verify/:number': {
    summary:
      'Public. Confirms that a certificate exists and who it was issued to, revealing nothing else. The tenant comes from the link (?tenant=) or the usual tenant hints.',
    query: r_certificates.verifyQuery as never,
  },
  'GET /api/v1/courses': {
    summary:
      'Learners see published courses; instructors see published courses plus their own drafts; admins and auditors see everything in the tenant.',
    query: r_courses.listQuery as never,
  },
  'POST /api/v1/courses': { summary: 'create a course (INSTRUCTOR, TENANT_ADMIN, SUPER_ADMIN)', body: r_courses.createCourseSchema },
  'GET /api/v1/courses/:courseId/appeals': { summary: 'staff see every appeal in the course; learners their own.' },
  'GET /api/v1/courses/:courseId/assignments': { summary: 'GET /api/v1/courses/:courseId/assignments' },
  'POST /api/v1/courses/:courseId/assignments': {
    summary: 'POST /api/v1/courses/:courseId/assignments',
    body: r_assessments.createAssignmentSchema,
  },
  'GET /api/v1/courses/:courseId/flags': { summary: 'moderation queue for course staff.' },
  'GET /api/v1/courses/:courseId/gradebook': { summary: 'staff see everyone; learners see their own once approved.' },
  'POST /api/v1/courses/:courseId/gradebook/approve': {
    summary:
      'An administrator other than the submitter releases the grades: writes Enrollment.finalGrade and notifies each learner. Two-person rule: you cannot approve what you submitted.',
  },
  'POST /api/v1/courses/:courseId/gradebook/calculate': {
    summary:
      'computes DRAFT grades for every active learner. APPROVED grades are never overwritten; an administrator must reopen them first. SUBMITTED grades go back to DRAFT because inputs changed.',
  },
  'PUT /api/v1/courses/:courseId/gradebook/categories': {
    summary: 'replaces the set; weights must total 100.',
    body: r_gradebook.categoriesSchema,
  },
  'GET /api/v1/courses/:courseId/gradebook/config': { summary: 'GET /api/v1/courses/:courseId/gradebook/config' },
  'PUT /api/v1/courses/:courseId/gradebook/curve': {
    summary: 'PUT /api/v1/courses/:courseId/gradebook/curve',
    body: r_gradebook.curveSchema,
  },
  'PUT /api/v1/courses/:courseId/gradebook/items': {
    summary: 'assigns quizzes and assignments to categories.',
    body: r_gradebook.itemsSchema,
  },
  'POST /api/v1/courses/:courseId/gradebook/reject': {
    summary: '{note}: SUBMITTED -> DRAFT, telling the submitter why.',
    body: r_gradebook.rejectSchema,
  },
  'POST /api/v1/courses/:courseId/gradebook/reopen': { summary: 'APPROVED -> DRAFT, so grades can be corrected.' },
  'POST /api/v1/courses/:courseId/gradebook/submit': {
    summary: 'DRAFT -> SUBMITTED, for an administrator to approve.',
    body: r_gradebook.submitSchema,
  },
  'GET /api/v1/courses/:courseId/live-sessions': { summary: 'GET /api/v1/courses/:courseId/live-sessions' },
  'POST /api/v1/courses/:courseId/live-sessions': {
    summary: 'schedules a class and tells the enrolled learners.',
    body: r_live.createSchema,
  },
  'GET /api/v1/courses/:courseId/quizzes': { summary: 'GET /api/v1/courses/:courseId/quizzes' },
  'POST /api/v1/courses/:courseId/quizzes': { summary: 'POST /api/v1/courses/:courseId/quizzes', body: r_assessments.createQuizSchema },
  'GET /api/v1/courses/:courseId/threads': { summary: 'GET /api/v1/courses/:courseId/threads', query: r_forum.listQuery as never },
  'POST /api/v1/courses/:courseId/threads': { summary: 'POST /api/v1/courses/:courseId/threads', body: r_forum.threadSchema },
  'DELETE /api/v1/courses/:id': { summary: 'archive (soft delete), admins only' },
  'PUT /api/v1/courses/:id/instructors': {
    summary:
      'Set who teaches a course (administrators only). Teachers must be active or invited instructors or teaching assistants of the organisation; exactly one main teacher, who must be an instructor. People added are notified.',
    body: r_courses.courseInstructorsSchema,
  },
  'GET /api/v1/courses/departments': { summary: 'Departments to file a course under (staff).' },
  'GET /api/v1/courses/:id': {
    summary:
      'Metadata for anyone who can see the course; modules and lessons only for enrolled learners, assigned staff, admins and auditors.',
  },
  'PUT /api/v1/courses/:id': { summary: 'update (assigned instructor or admin)', body: r_courses.updateCourseSchema },
  'DELETE /api/v1/courses/:id/lessons/:lessonId': { summary: 'DELETE /api/v1/courses/:id/lessons/:lessonId' },
  'PATCH /api/v1/courses/:id/lessons/:lessonId': {
    summary: 'PATCH /api/v1/courses/:id/lessons/:lessonId',
    body: r_courses.updateLessonSchema,
  },
  'GET /api/v1/courses/:id/modules': { summary: 'GET /api/v1/courses/:id/modules' },
  'GET /api/v1/courses/:id/progress': {
    summary: "The caller's own lesson progress in the course: finished lessons and the resulting percentage.",
  },
  'POST /api/v1/courses/:id/lessons/:lessonId/complete': {
    summary:
      "Mark a lesson finished (idempotent) and recompute the enrollment's progress. Never reaches 100%: completion stays with the instructor.",
  },
  'POST /api/v1/courses/:id/modules': { summary: 'POST /api/v1/courses/:id/modules', body: r_courses.createModuleSchema },
  'PUT /api/v1/courses/:id/modules-order': {
    summary: 'reorder; the list must contain every module exactly once',
    body: r_courses.orderSchema,
  },
  'DELETE /api/v1/courses/:id/modules/:moduleId': { summary: 'also removes its lessons' },
  'PATCH /api/v1/courses/:id/modules/:moduleId': {
    summary: 'PATCH /api/v1/courses/:id/modules/:moduleId',
    body: r_courses.updateModuleSchema,
  },
  'POST /api/v1/courses/:id/modules/:moduleId/lessons': {
    summary: 'POST /api/v1/courses/:id/modules/:moduleId/lessons',
    body: r_courses.createLessonSchema,
  },
  'GET /api/v1/enrollments': { summary: 'GET /api/v1/enrollments' },
  'POST /api/v1/enrollments': {
    summary:
      "yourself: students only, in a published course that allows self-enrolment - someone else: administrators or the course's instructor",
    body: r_enrollments.enrollSchema,
  },
  'DELETE /api/v1/enrollments/:id': {
    summary:
      "Withdraw from a course. A learner may leave their own in-progress course; administrators and the course's instructor may remove a learner. The record is kept (status DROPPED) with its progress, and enrolling the person again picks up where they left off; a finished or failed enrollment cannot be withdrawn.",
  },
  'PATCH /api/v1/enrollments/:id/progress': {
    summary:
      "the learner: may report their own progress, never backwards and never to 100% - the course's instructor / admins (not assistants): may set progress and the final grade; reaching 100% completes (or fails, against the course's passing grade) the enrollment and issues the certificate. With a gradebook the grade is the approved course grade (409 GRADE_NEEDS_APPROVAL without one)",
    body: r_enrollments.updateProgressSchema,
  },
  'GET /api/v1/enrollments/my': { summary: 'GET /api/v1/enrollments/my' },
  'GET /api/v1/enrollments/stats': {
    summary: 'Aggregates for the caller; admins and auditors may pass ?userId=.',
    query: r_enrollments.statsQuery as never,
  },
  'GET /api/v1/courses/:courseId/announcements': {
    summary: "A course's announcements, pinned first then newest, for anyone who can open the course.",
    query: r_announcements.announcementListQuery as never,
  },
  'GET /scorm-content/:token/__launch': {
    summary:
      'SCORM player page (on SCORM_CONTENT_ORIGIN, no session: the signed token in the path is for one learner and one package). Provides the SCORM 1.2/2004 run-time API and frames the package; only APP_URL may embed it.',
  },
  'GET /scorm-content/:token/__state': {
    summary:
      "The learner's saved SCORM data for the package, with the read-only values (learner id and name, mode, entry). Token-guarded, no session.",
  },
  'POST /scorm-content/:token/__commit': {
    summary:
      "Saves the learner's SCORM data (read-only values are ignored). The first completion finishes the lessons that play this package. Token-guarded, no session.",
  },
  'GET /scorm-content/:token/*': { summary: 'A file of the package (paths as in the zip). Token-guarded, no session.' },
  'POST /api/v1/courses/:id/scorm-packages': {
    summary:
      'Unpack an uploaded SCORM 1.2/2004 zip (POST /files, purpose SCORM_PACKAGE) into a package lessons can play (course editors). Paths, file count and unpacked size are checked; imsmanifest.xml gives the version and start page. Audited.',
    body: r_scorm.createPackageSchema,
  },
  'GET /api/v1/courses/:id/scorm-packages': { summary: "The course's SCORM packages (course staff)." },
  'GET /api/v1/scorm-packages/:id/launch': {
    summary:
      'A four-hour link to play the package as the caller, on SCORM_CONTENT_ORIGIN; embed it in an iframe. Anyone who can read the course.',
  },
  'GET /api/v1/scorm-packages/:id/attempts': {
    summary: "Every learner's status and score in a SCORM package, then the enrolled learners who have not opened it (course staff).",
  },
  'GET /api/v1/courses/:id/versions': {
    summary:
      "The course's saved versions, newest first, without their content (course staff). Versions are written on publish, on request and before a restore or import.",
  },
  'POST /api/v1/courses/:id/versions': {
    summary:
      "Save the course's settings, modules and lessons as they are now as a version (course editors). At most 200 saved versions per course. Audited.",
    body: r_versions.saveVersionSchema,
  },
  'GET /api/v1/courses/:id/versions/:versionId': {
    summary: 'One version with its outline: module and lesson titles, quizzes and assignments (course staff). Lesson text is not included.',
  },
  'GET /api/v1/courses/:id/versions/:versionId/diff': {
    summary:
      'What changed from this version to another version, or to the course as it is now (against=current, the default): settings, modules and lessons added, removed or changed, and quiz and assignment counts (course staff).',
    query: r_versions.diffQuery as never,
  },
  'POST /api/v1/courses/:id/versions/:versionId/restore': {
    summary:
      "Make the course's settings, modules and lessons match a version (course editors). Lessons are updated in place and lessons learners have finished are kept, so progress and submissions are not lost; quizzes and assignments are untouched. A published course goes back to draft. A backup version is written first. Audited.",
  },
  'POST /api/v1/courses/:id/imports': {
    summary:
      'Dry run of a course outline import (course editors): reads a CSV (text or an uploaded file) or an IMS Common Cartridge (.imscc, uploaded with purpose COURSE_IMPORT) and answers with what would be added and what was refused, item by item. Nothing is created until it is confirmed. Audited.',
    body: r_versions.createImportSchema,
  },
  'GET /api/v1/courses/:id/imports/:importId': {
    summary: 'An import preview, or an applied import, with its per-item report (course staff).',
  },
  'POST /api/v1/courses/:id/imports/:importId/confirm': {
    summary:
      "Add what an import preview showed after the course's existing modules (course editors). Works once, within an hour of the preview; a backup version is written first. Audited.",
  },
  'GET /api/v1/admin/course-approval': {
    summary: "Whether publishing a course needs an administrator's approval in this organisation (administrators).",
  },
  'PUT /api/v1/admin/course-approval': {
    summary: 'Turn publishing review on or off (administrators). Off, instructors publish themselves. Audited.',
    body: r_review.approvalSettingSchema,
  },
  'GET /api/v1/course-reviews': { summary: 'Courses waiting for publishing review, oldest first (administrators).' },
  'POST /api/v1/courses/:id/review/submit': {
    summary:
      "Submit a draft course for publishing review (the course's editors, while review is on). Administrators are notified. Audited.",
    body: r_review.submitReviewSchema,
  },
  'POST /api/v1/courses/:id/review/approve': {
    summary: 'Approve a course waiting for review: it is published and its instructors are told (administrators). Audited.',
  },
  'POST /api/v1/courses/:id/review/request-changes': {
    summary: 'Send a course waiting for review back to its instructors with reasons (administrators). Audited.',
    body: r_review.requestChangesSchema,
  },
  'GET /api/v1/terms': { summary: "The organisation's academic terms, newest first, with how many courses each has." },
  'POST /api/v1/terms': {
    summary: 'Create a term (administrators). Names are unique within the organisation. Audited.',
    body: r_terms.termSchema,
  },
  'PATCH /api/v1/terms/:id': { summary: 'Rename a term or move its dates (administrators). Audited.', body: r_terms.termUpdateSchema },
  'DELETE /api/v1/terms/:id': { summary: 'Delete a term no course belongs to (administrators). Audited.' },
  'POST /api/v1/courses/:id/copy': {
    summary:
      "Copy this course's material into a new DRAFT course (settings, modules and lessons, quizzes and questions, assignments and rubrics, grade categories, the course's question bank; uploaded lesson files are duplicated). No people or their work. Dates move by shiftDays, by default the gap between the two terms' starts. Course editors only. Audited.",
    body: r_courses.copyCourseSchema,
  },
  'POST /api/v1/files': {
    summary:
      'Upload a file: the request body is the file itself (not multipart) with its Content-Type, at most UPLOAD_MAX_MB. Submission files: enrolled learners; lesson media: course editors. Link it as data.url. With a virus scanner set (CLAMAV_URL) the file is scanned first: 422 when malware is found (audited), 503 while the scanner cannot answer. Audited.',
    query: r_files.uploadQuery,
  },
  'GET /api/v1/files/:id/info': {
    summary: 'The name, type and size of an uploaded file. Same access rules as downloading it.',
  },
  'GET /api/v1/files/:id': {
    summary:
      'Download an uploaded file: streamed (local storage) or a 302 to a five-minute link (S3). Submission files: the uploader and course staff; lesson media: anyone who can read the course. 410 for a file a later virus scan found malware in.',
  },
  'GET /api/v1/announcements/recent': {
    summary: 'The latest announcements across the courses the caller is actively enrolled in.',
    query: r_announcements.recentQuery as never,
  },
  'POST /api/v1/courses/:courseId/announcements': {
    summary:
      'Course staff post an announcement; unless notify is false, every active learner gets a notification (and an e-mail, by their settings). Audited.',
    body: r_announcements.announcementSchema,
  },
  'PATCH /api/v1/announcements/:id': {
    summary: 'Course staff correct or pin an announcement (no new notification).',
    body: r_announcements.announcementUpdateSchema,
  },
  'DELETE /api/v1/announcements/:id': { summary: 'Course staff delete an announcement. Audited.' },
  'GET /api/v1/enrollments/grades': {
    summary:
      "The caller's own results per course: the approved course grade, every assignment with its grade and feedback, and every quiz with the best attempt.",
  },
  'GET /api/v1/enrollments/todo': {
    summary:
      "The caller's own upcoming work from the courses they are actively enrolled in (published courses only): assignments not yet submitted or still ungraded, and quizzes with attempts left (or an attempt in progress). Dated assignments come first, soonest due...",
  },
  'POST /api/v1/flags': { summary: 'any participant reports a thread or reply to the course staff.', body: r_forum.flagSchema },
  'POST /api/v1/flags/:id/resolve': { summary: 'POST /api/v1/flags/:id/resolve' },
  'GET /api/v1/analytics/mastery': {
    summary: "The caller's own Bloom's-taxonomy profile, from their graded answers to tagged quiz questions.",
  },
  'POST /api/v1/integrations/livekit': {
    summary:
      'Webhooks from the LiveKit media server. The Authorization header is a JWT signed with our API secret that commits to the exact body (see verifyWebhook), so only the media server can call this. Participant identities are our user ids (set when the join...',
  },
  'POST /api/v1/integrations/plagiarism/:tenantSlug': {
    summary:
      'Headers: x-lms-timestamp (unix seconds), x-lms-signature: sha256=HMAC_SHA256(secret, ts + "." + body). Records the score and report link on the assignment submission and alerts the course staff when the similarity is high. Answers 404 for anything it...',
  },
  'POST /api/v1/integrations/copyleaks/:tenantSlug/:submissionId/:status': {
    summary:
      'Status webhooks from Copyleaks (completed, error, creditsChecked, indexed), authenticated by the x-lms-token header (an HMAC of the tenant, submission and scan id) set when the scan was sent. A result for a superseded scan is acknowledged and dropped.',
  },
  'PATCH /api/v1/live-sessions/:id': { summary: 'reschedule or retitle a class that has not started.', body: r_live.updateSchema },
  'GET /api/v1/live-sessions/:id/attendance': { summary: 'course staff see who attended and for how long.' },
  'POST /api/v1/live-sessions/:id/cancel': { summary: 'POST /api/v1/live-sessions/:id/cancel' },
  'POST /api/v1/live-sessions/:id/end': { summary: 'POST /api/v1/live-sessions/:id/end' },
  'POST /api/v1/live-sessions/:id/join': {
    summary:
      'Returns the media server URL and a token for this person. Course staff may publish; learners may only watch and chat unless the instructor allowed student video. Only while the class is live.',
  },
  'POST /api/v1/live-sessions/:id/start': { summary: 'opens the room to learners and tells them it is live.' },
  'GET /api/v1/live-sessions/mine': { summary: "what is live now or coming up in the caller's courses." },
  'POST /api/v1/lti/launch': { summary: '{id_token}', body: r_lti.launchSchema },
  'GET /api/v1/notifications': { summary: "the caller's own notifications, newest first.", query: r_notifications.listQuery as never },
  'DELETE /api/v1/notifications/:id': { summary: 'DELETE /api/v1/notifications/:id' },
  'POST /api/v1/notifications/:id/read': { summary: 'POST /api/v1/notifications/:id/read' },
  'GET /api/v1/notifications/preferences': { summary: 'GET /api/v1/notifications/preferences' },
  'PUT /api/v1/notifications/preferences': {
    summary: 'channels, muted categories, quiet hours, time zone.',
    body: r_notifications.prefsSchema,
  },
  'POST /api/v1/notifications/read-all': { summary: 'POST /api/v1/notifications/read-all' },
  'POST /api/v1/posts/:id/endorse': { summary: 'course staff mark a reply as a verified answer (toggle).' },
  'PATCH /api/v1/posts/:id/moderate': { summary: 'hide or restore a reply (course staff).', body: r_forum.moderatePostSchema },
  'POST /api/v1/proctoring/events': {
    summary:
      "The test taker's browser reports integrity events for their own, still-open attempt. When the running total crosses the threshold the course staff are notified once.",
    body: r_intelligence.proctorEventSchema,
  },
  'GET /api/v1/question-bank': { summary: 'GET /api/v1/question-bank', query: r_questionbank.listQuery as never },
  'POST /api/v1/question-bank': { summary: 'POST /api/v1/question-bank', body: r_questionbank.createSchema },
  'DELETE /api/v1/question-bank/:id': { summary: 'DELETE /api/v1/question-bank/:id' },
  'GET /api/v1/question-bank/:id': { summary: 'GET /api/v1/question-bank/:id' },
  'PATCH /api/v1/question-bank/:id': { summary: 'owner or administrator.', body: r_questionbank.updateSchema },
  'DELETE /api/v1/quizzes/:id': { summary: 'refused once learners have submitted, so grades are never lost' },
  'GET /api/v1/quizzes/:id': { summary: 'answer keys are only included for staff and auditors' },
  'PATCH /api/v1/quizzes/:id': { summary: 'PATCH /api/v1/quizzes/:id', body: r_assessments.updateQuizSchema },
  'POST /api/v1/quizzes/:id/questions': { summary: 'POST /api/v1/quizzes/:id/questions', body: r_assessments.createQuestionSchema },
  'DELETE /api/v1/quizzes/:id/questions/:questionId': { summary: 'DELETE /api/v1/quizzes/:id/questions/:questionId' },
  'PATCH /api/v1/quizzes/:id/questions/:questionId': {
    summary: 'PATCH /api/v1/quizzes/:id/questions/:questionId',
    body: r_assessments.updateQuestionSchema,
  },
  'POST /api/v1/quizzes/:id/start': {
    summary:
      'Opens an attempt and starts the clock. Required for timed quizzes. Calling it again while an attempt is open resumes that attempt.',
    body: r_assessments.submitSchema,
  },
  'GET /api/v1/quizzes/:id/submissions': {
    summary: 'Staff and auditors see every submission; learners see only their own.',
    query: r_assessments.submissionListQuery as never,
  },
  'POST /api/v1/quizzes/:id/submissions': { summary: 'POST /api/v1/quizzes/:id/submissions' },
  'PATCH /api/v1/quizzes/:id/submissions/:subId/grade': {
    summary: 'Staff award points for essay / code questions; the verdict is computed once none are pending.',
    body: r_assessments.manualGradeSchema,
  },
  'POST /api/v1/quizzes/:id/submit': { summary: 'POST /api/v1/quizzes/:id/submit' },
  'GET /api/v1/quizzes/:quizId/proctoring': { summary: 'per-attempt integrity summary for course staff.' },
  'POST /api/v1/quizzes/:quizId/questions/from-bank': {
    summary: '{itemIds}: copies items into the quiz.',
    body: r_questionbank.fromBankSchema,
  },
  'GET /api/v1/scim/v2/ServiceProviderConfig': { summary: 'GET /api/v1/scim/v2/ServiceProviderConfig' },
  'GET /api/v1/scim/v2/Users': { summary: 'Supports the filter IdPs actually use: `userName eq "x"` (and externalId eq).' },
  'POST /api/v1/scim/v2/Users': { summary: 'POST /api/v1/scim/v2/Users' },
  'DELETE /api/v1/scim/v2/Users/:id': { summary: 'the account is suspended and keeps its history (grades, certificates, audit).' },
  'GET /api/v1/scim/v2/Users/:id': { summary: 'GET /api/v1/scim/v2/Users/:id' },
  'PATCH /api/v1/scim/v2/Users/:id': { summary: 'PATCH /api/v1/scim/v2/Users/:id' },
  'PUT /api/v1/scim/v2/Users/:id': { summary: 'PUT /api/v1/scim/v2/Users/:id' },
  'GET /api/v1/threads/:id': {
    summary: 'the thread with its (visible) replies, one page at a time (`nextCursor`).',
    query: r_forum.postsPageQuery as never,
  },
  'PATCH /api/v1/threads/:id/moderate': { summary: 'pin, lock or hide a thread (course staff).', body: r_forum.moderateThreadSchema },
  'POST /api/v1/threads/:id/posts': { summary: 'POST /api/v1/threads/:id/posts', body: r_forum.postSchema },
  'GET /api/v1/privacy/me/directory': {
    summary: 'Whether you have opted out of FERPA directory information (your name shown to classmates).',
  },
  'PUT /api/v1/privacy/me/directory': {
    summary: 'Hide your name from classmates on leaderboards and forums; course staff still see it.',
    body: r_privacy.directorySchema,
  },
  'POST /api/v1/privacy/me/erase': {
    summary:
      'Erase your own account (right to be forgotten). Requires your password when you have one, and your e-mail address as confirmation.',
    body: r_privacy.selfEraseSchema,
  },
  'GET /api/v1/privacy/me/export': { summary: 'Download everything held about you as JSON (GDPR Art. 15/20).' },
  'POST /api/v1/privacy/users/:id/erase': { summary: "Administrators erase a person's data on request." },
  'GET /api/v1/privacy/users/:id/export': { summary: "Administrators export a person's data to answer an access request." },
  'GET /api/v1/users': { summary: 'users of the tenant (admins only)', query: r_users.listQuery as never },
  'POST /api/v1/users/import': {
    summary:
      'Invite many people from CSV (email, first_name, last_name, optional role and course_code). Every row is validated first; with dryRun (the default) nothing changes. Existing people are not changed but are enrolled in the given course. The seat quota is checked for the whole file.',
    body: r_users.importSchema,
  },
  'POST /api/v1/users': {
    summary:
      'Invite a person (administrators only). Creates an INVITED account and emails a link to choose a password; using the link activates it. Counts against the seat quota.',
    body: r_users.inviteSchema,
  },
  'POST /api/v1/users/:id/invite': { summary: 'Send a fresh invitation link to someone who has not accepted yet.' },
  'GET /api/v1/users/:id': { summary: 'own profile, or any profile for admins' },
  'POST /api/v1/users/:id/avatar': {
    summary:
      'Upload a profile picture for yourself or (administrators) anyone in the organisation: the request body is the image itself (PNG, JPEG, WebP or GIF, at most 5 MB) with its Content-Type. Scanned for viruses when a scanner is set up. `me` stands for the caller. Audited.',
  },
  'DELETE /api/v1/users/:id/avatar': {
    summary: 'Remove a profile picture (yours, or anyone in the organisation for administrators). Audited.',
  },
  'POST /api/v1/users/:id/password': {
    summary:
      "Change a password. Your own needs the current one and signs out your other sessions; an administrator may set a learner or staff password, and only a SUPER_ADMIN an administrator's, which signs that person out everywhere. 409 for your own account when it has no password yet. `me` stands for the caller. Audited.",
    body: r_users.setPasswordSchema,
  },
  'PATCH /api/v1/users/:id': {
    summary:
      "Anyone may edit their own name and avatar. Roles and status are administrator-only, and: - only a SUPER_ADMIN may grant the SUPER_ADMIN role or change a SUPER_ADMIN's account - nobody may change their own role or status (no self-promotion, no locking...",
    body: r_users.updateUserSchema,
  },
  'GET /api/v1/users/:id/enrollments': {
    summary: 'Yourself; admins and auditors for anyone; instructors only the enrollments in courses they teach.',
  },
  'POST /api/v1/votes': { summary: "toggles the caller's upvote on a thread or reply.", body: r_forum.voteSchema },
  'POST /api/v1/xapi/statements': {
    summary:
      'Accepts one statement or an array. Learners may only record statements about themselves (actor.mbox must be their own address); staff and admins may record on behalf of others. Re-sending an id with identical content is accepted idempotently; different...',
  },
};
