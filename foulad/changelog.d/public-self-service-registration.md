Public self-service registration (owner decision 2026-12-05).

- Registration is public by default (`registration_mode: public`). A one-time deploy script sets the stored setting and records it in the policy history. Registration invitations still work when Platform Admin chooses `invitation_only`.
- New businesses get the free Start package (`free_plan_code: start`). They also get every available module Start includes (products and reservations) as well as the chosen activities. Marketplace operation is enabled only when it is chosen as an activity.
- Configured sign-in methods are supported. While real phone numbers cannot be verified (production SMS off), a proven sign-in email (Apple, Google or email) replaces the phone requirement: eligibility reason `email_verification_required`. Once phone verification is production-ready, `phone_requirement` applies as configured. The same rule applies to `phone_required` in `/me/access` and `/me/phone`, and to merchant access when the requirement is `enforced`.
- Unchanged:
  - one free business per account;
  - rate limits;
  - business verification before transacting (commercial lock);
  - tenant isolation;
  - the QA plan for test identities.
  Apple and web use the same Core onboarding endpoints.
