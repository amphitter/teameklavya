# EventHub — Feature Status

Base commit `8792ef0`. Status is about the code, not the marketing copy.

**How to read "Evidence"**: `code` = inspected in source; `test` = covered by a
selftest that runs without a database; `e2e` = covered by a database-backed
suite that **could not be run in this environment**; `—` = none.

## Legend

| Status | Meaning |
| --- | --- |
| FULL | Implemented end to end in code |
| PARTIAL | Works for the main path; named gaps remain |
| UNRELIABLE | Implemented, but failure handling or scale behaviour is weak |
| INSECURE | Implemented, but fails the security requirements |
| MISSING | Not present |

## 1. Accounts and access

| Feature | Status | Evidence | Gap |
| --- | --- | --- | --- |
| Email signup, login, JWT | INSECURE | code | 7-day token in `localStorage`, no refresh rotation (SEC-01) |
| Google sign-in | PARTIAL | code | no `state` parameter; audience/nonce not checked (SEC-09) |
| Email verification | FULL | code | token stored in clear text (SEC-12) |
| Password reset with OTP | PARTIAL | code | no attempt limit, clear-text OTP, sessions not revoked (SEC-04) |
| Session revocation | PARTIAL | code | global `tokenVersion` only; no per-device sessions |
| MFA | MISSING | — | required for admins and organizers |
| Onboarding (username, age, bio, institution, interests, privacy) | FULL | code, e2e | — |
| Private accounts, follow requests, blocking | FULL | code, e2e | — |
| Roles: participant, organizer, event manager, super admin | FULL | code | — |

## 2. Events

| Feature | Status | Evidence | Gap |
| --- | --- | --- | --- |
| Discovery: explore, filters, trending, for-you | FULL | code, e2e | — |
| Event page (poster, schedule, speakers, partners, map, participants) | FULL | code | no structured data for search engines |
| Create / edit (5-step wizard), archive | FULL | code, e2e | — |
| Approval workflow with history | FULL | code, e2e | — |
| ICS export, interest, RSVP with e-mail verification | FULL | code | — |
| Capacity (`maxAttendees`) | PARTIAL | code | no waitlist, no automatic promotion |
| Registration deadline | MISSING | — | — |
| Registration cancellation / modification | MISSING | — | — |
| Group / team registration | MISSING | — | — |
| Event templates, cloning, recurring events | MISSING | — | — |
| Lifecycle (draft → approval → published → registration open/closed → live → completed → archived) | PARTIAL | code | registration open/closed, cancellation and postponement are not modelled |
| Ticket categories, early-bird, coupons, transfer, refunds | MISSING | — | `event.price` is a single number |
| QR tickets, e-mail delivery, bulk generation, approval | FULL | code, e2e | — |
| QR check-in, duplicate scan rejected, scan stats | FULL | code, e2e | no ticket revalidation after cancellation |
| Certificates | PARTIAL | code | model and service exist; no PDF, route, verification page or revocation |
| Event analytics | PARTIAL | code | page visits, conversion, no-show rate and feedback missing |

## 3. Live experience

| Feature | Status | Evidence | Gap |
| --- | --- | --- | --- |
| Quizzes, polls, Q&A, leaderboard, chat, announcements | FULL | code, e2e | — |
| Join by code, eligibility, projector view | FULL | code | projector connects without a token (unverified server behaviour) |
| Reconnection, backoff, connection health | PARTIAL | code | client reconnect exists; no sequence ids, idempotency or health indicator |
| Multi-instance scaling | UNRELIABLE | code | no Redis adapter; in-process state |
| Team competitions, activity scheduling | MISSING | — | — |
| Live attendance | PARTIAL | code | participant sessions and check-in exist; no live attendance view |

## 4. Social

| Feature | Status | Evidence | Gap |
| --- | --- | --- | --- |
| Feed (for you / following), trending, impressions, dismiss | FULL | code, e2e | ranking signals are not configurable or transparent |
| Posts (text, photo, event, community), likes, saves, archive | FULL | code, e2e | no sharing, no collections, no edit history |
| Hashtags (topics) and @mentions | FULL | code | no hashtag following, no mute topics |
| Comments, replies, comment likes, deletion | FULL | code, e2e | — |
| Stories (24 h), categories, archive | FULL | code | — |
| Event memories | FULL | code, e2e | — |
| Profiles, stats, achievements | FULL | code | no media gallery |
| Follow people, organizations, communities; suggestions | FULL | code, e2e | — |
| Reporting posts and comments | FULL | code, e2e | — |
| Verified organizations | FULL | code | — |
| Event-specific communities, community announcements | MISSING | — | — |
| Saved post collections, post sharing | MISSING | — | — |

## 5. Organizations and communities

| Feature | Status | Evidence | Gap |
| --- | --- | --- | --- |
| Directory, categories, follow, suggested, verification | FULL | code, e2e | — |
| Members, roles, invitations, managers | FULL | code, e2e | — |
| Institution–club affiliation with history | FULL | code, e2e | — |
| Registration requests and admin review | FULL | code, e2e | — |
| Communities: join, invite, requests, claims, suspension, transfer, audit | FULL | code, e2e | — |
| Community discovery | PARTIAL | code | directory exists; no personalised discovery |

## 6. Messaging, notifications, search

| Feature | Status | Evidence | Gap |
| --- | --- | --- | --- |
| Direct and team chat, unread, read receipts, mute/hide/archive, reactions | FULL | code, e2e | — |
| Typing, presence, delivery events | FULL | code | single instance only |
| Notifications, preferences, read/clear | FULL | code, e2e | no push notifications |
| Search across events, people, organizations, communities, posts | FULL | code | no suggestions, history, typo tolerance or filters beyond type |

## 7. Organizer studio and administration

| Feature | Status | Evidence | Gap |
| --- | --- | --- | --- |
| Dashboard, event management, registrations, analytics, activities, quiz, live console, communications, scanner | FULL | code | no participant management view, certificates or event settings page |
| Admin: users (+CSV), events, organizations, requests, claims, communications | FULL | code | — |
| Moderation and trust & safety (reports, cases, enforcement, IP, audit) | FULL | code, e2e | no admin-facing audit log page |
| Platform health / infrastructure page | PARTIAL | code | no job status, queue depth or alert thresholds |
| Security alerts, background job status | MISSING | — | — |

## 8. Platform capabilities

| Feature | Status | Evidence | Gap |
| --- | --- | --- | --- |
| Image uploads (magic bytes, size limits, crop, optimisation) | FULL | code | EXIF stripping not applied; local fallback is public static |
| Transactional email (Resend → SMTP) | PARTIAL | code | no bounce/complaint handling, suppression, unsubscribe or test send |
| Background jobs | UNRELIABLE | code | in-process timers; no retries, dead-letter queue or monitoring |
| Caching (memory / Upstash) with invalidation | FULL | code | — |
| Realtime (Socket.IO) | FULL | code | no Redis adapter |
| Payments | MISSING | — | — |
| AI assistant | MISSING | — | — |
| Observability | PARTIAL | code | health endpoint and metrics service; no error monitoring, structured logs, readiness/liveness |
| Analytics (organizer and platform) | PARTIAL | code | funnel events and admin stats; no DAU/MAU, retention, conversion funnels |
| PWA (manifest, service worker, offline shell) | PARTIAL | code | no push, no offline fallback page, no update flow |
| SEO | PARTIAL | code | robots and sitemap exist; no per-page metadata, structured data or 410s |
| Accessibility | PARTIAL | code | Radix primitives and labels in 80 files; not audited in a browser |
| CI/CD | MISSING | — | no workflows |
| Automated tests | PARTIAL | test, e2e | 56 backend files (most need a database); 4 frontend runners |
