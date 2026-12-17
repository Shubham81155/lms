import type { Router } from 'express';
import authRoutes from './routes/auth.routes';
import coursesRoutes from './routes/courses.routes';
import enrollmentsRoutes from './routes/enrollments.routes';
import usersRoutes from './routes/users.routes';
import privacyRoutes from './routes/privacy.routes';
import dpdpRoutes from './routes/dpdp.routes';
import assessmentsRoutes from './routes/assessments.routes';
import adminRoutes from './routes/admin.routes';
import analyticsRoutes from './routes/analytics.routes';
import certificatesRoutes from './routes/certificates.routes';
import notificationsRoutes from './routes/notifications.routes';
import digestRoutes from './routes/digest.routes';
import forumRoutes from './routes/forum.routes';
import calendarRoutes from './routes/calendar.routes';
import intelligenceRoutes from './routes/intelligence.routes';
import mfaRoutes from './routes/mfa.routes';
import passkeyRoutes from './routes/passkeys.routes';
import platformRoutes from './routes/platform.routes';
import scimRoutes from './routes/scim.routes';
import ltiRoutes from './routes/lti.routes';
import gradebookRoutes from './routes/gradebook.routes';
import questionBankRoutes from './routes/questionbank.routes';
import integrationsRoutes from './routes/integrations.routes';
import ssoRoutes from './routes/sso.routes';
import samlRoutes from './routes/saml.routes';
import gradingRoutes from './routes/grading.routes';
import orgRoutes from './routes/org.routes';
import liveRoutes from './routes/live.routes';
import aiRoutes from './routes/ai.routes';
import operatorRoutes from './routes/operator.routes';
import supportRoutes, { operatorSupportRouter } from './routes/support.routes';
import organizationsRoutes from './routes/organizations.routes';
import findOrganizationRoutes from './routes/find-organization.routes';
import trialRoutes from './routes/trial.routes';
import deadlinesRoutes from './routes/deadlines.routes';
import announcementsRoutes from './routes/announcements.routes';
import filesRoutes from './routes/files.routes';
import termsRoutes from './routes/terms.routes';
import courseReviewRoutes from './routes/course-review.routes';
import scormRoutes from './routes/scorm.routes';
import courseVersionsRoutes from './routes/course-versions.routes';
import scormContentRoutes from './routes/scorm-content.routes';
import billingRoutes, { billingWebhookRouter } from './routes/billing.routes';
import operatorBillingRoutes from './routes/operator-billing.routes';
import offboardingRoutes, { operatorOffboardingRoutes } from './routes/offboarding.routes';

/** Where each router is mounted, in mounting order (order matters: see the notes in server.ts). */
export interface Mount {
  prefix: string;
  router: Router;
}

/** Mounted before the JSON body parser: signed provider callbacks need the raw request bytes. */
export const rawBodyMounts: Mount[] = [
  { prefix: '/api/v1/integrations', router: integrationsRoutes },
  { prefix: '/api/v1/billing/webhook', router: billingWebhookRouter },
];

export const apiMounts: Mount[] = [
  { prefix: '/api/v1/auth/mfa', router: mfaRoutes },
  { prefix: '/api/v1/auth/passkeys', router: passkeyRoutes },
  { prefix: '/api/v1/auth/sso', router: ssoRoutes },
  { prefix: '/api/v1/auth/saml', router: samlRoutes },
  { prefix: '/api/v1/auth', router: authRoutes },
  { prefix: '/api/v1/courses', router: coursesRoutes },
  { prefix: '/api/v1/enrollments', router: enrollmentsRoutes },
  { prefix: '/api/v1/users', router: usersRoutes },
  { prefix: '/api/v1/privacy', router: privacyRoutes },
  { prefix: '/api/v1/privacy', router: dpdpRoutes },
  { prefix: '/api/v1', router: assessmentsRoutes },
  { prefix: '/api/v1/admin', router: adminRoutes },
  { prefix: '/api/v1/analytics', router: analyticsRoutes },
  { prefix: '/api/v1/ai', router: aiRoutes },
  // Before operatorRoutes, so its own guards (router.use) do not run a second time for these paths.
  { prefix: '/api/v1/operator', router: operatorSupportRouter },
  { prefix: '/api/v1/operator', router: operatorOffboardingRoutes },
  { prefix: '/api/v1/operator', router: operatorBillingRoutes },
  { prefix: '/api/v1/operator', router: operatorRoutes },
  { prefix: '/api/v1/support', router: supportRoutes },
  { prefix: '/api/v1/trial', router: trialRoutes },
  { prefix: '/api/v1/billing', router: billingRoutes },
  { prefix: '/api/v1/organizations', router: organizationsRoutes },
  { prefix: '/api/v1/organizations', router: findOrganizationRoutes },
  { prefix: '/api/v1/certificates', router: certificatesRoutes },
  { prefix: '/api/v1/admin', router: platformRoutes },
  { prefix: '/api/v1/admin', router: orgRoutes },
  { prefix: '/api/v1/admin', router: offboardingRoutes },
  // Public (signed link in a digest e-mail): before the signed-in notification routes, which would answer 401.
  { prefix: '/api/v1/notifications/unsubscribe', router: digestRoutes },
  { prefix: '/api/v1/notifications', router: notificationsRoutes },
  { prefix: '/api/v1/calendar', router: calendarRoutes },
  { prefix: '/api/v1/files', router: filesRoutes },
  { prefix: '/api/v1/terms', router: termsRoutes },
  { prefix: '/api/v1/scim/v2', router: scimRoutes },
  { prefix: '/api/v1/lti', router: ltiRoutes },
  { prefix: '/api/v1', router: forumRoutes },
  { prefix: '/api/v1', router: gradebookRoutes },
  { prefix: '/api/v1', router: gradingRoutes },
  { prefix: '/api/v1', router: liveRoutes },
  { prefix: '/api/v1', router: questionBankRoutes },
  { prefix: '/api/v1', router: intelligenceRoutes },
  { prefix: '/api/v1', router: deadlinesRoutes },
  { prefix: '/api/v1', router: announcementsRoutes },
  { prefix: '/api/v1', router: courseReviewRoutes },
  { prefix: '/api/v1', router: scormRoutes },
  { prefix: '/api/v1', router: courseVersionsRoutes },
  // Not an API route: SCORM package pages, meant for SCORM_CONTENT_ORIGIN only (see server.ts).
  { prefix: '/scorm-content', router: scormContentRoutes },
];
