# Ownership tests — 3 December 2026

The 22 September sweep (`idor-audit-2026-09-22.md`) was a code review, backed by a source scan (`test/idor.test.js`). This adds behavioural tests: `test/ownership.test.js` boots the real server, signs in as several members and tries to reach each other's data. It runs in CI on every pull request.

## Setup

Two matched pairs (A+B, C+D) and one unmatched member (E). Every private table is seeded with text unique to its owner: entries, partner replies, Tonight's Question answers, waiting-room entries, shelf items, Silent Room lines, nudges and payment orders. A control check confirms A can read B's unsealed entry, so the leak checks would catch a leak rather than pass on an empty response.

## What is checked

| Area | Check |
|---|---|
| Reads | 20 member GET endpoints, called as each of the five members, return no other member's private text (partner content is allowed only for the partner) and no ciphertext. The server runs with `ENTRIES_ENCRYPTION_KEY` set, as production does. |
| Partner shelf | `/api/shelf/user/:id` returns 404 for strangers, unmatched members and unknown ids. |
| Row ids | C cannot delete A's Silent Room line, dismiss A's nudge, verify A's payment order (even with a valid provider signature) or answer a wall match request addressed to A. |
| Smuggled ids | Entries, replies, reactions, reports, profile, push preferences, shelf, block and switch ignore `user_id` / `match_id` in the body and act on the caller's own match. |
| Email links | One member's valid unsubscribe token cannot switch off another member's reminders. |
| No session | 60 member endpoints return 401 with no session or a forged cookie, and leak nothing. |
| Admin | 26 admin endpoints refuse a member session. |
| Deletion | Deleting one account leaves every other member and their entries intact. |

Each check was also run against a deliberately broken copy of the code (nudge dismissal without the owner predicate, partner shelf without the partner check) to confirm it fails.

## Shared by design

- **Tonight's Question whispers** show other members' answers to the same night's prompt. The test confirms each whisper carries only `text`, `mood` and `created_at`, with no id, name, email or college. Note that answers written before a member was matched still appear as whispers.
- **Rooms** cards and comments are an anonymous public wall. The test confirms no author id, name or college is returned.
- **`/api/presence`** is a public "someone wrote recently" signal with no user data.

## Corrections to the September sweep

`POST /admin/delete-user` and `POST /admin/reveal` no longer exist. The current admin write routes are listed in `ADMIN_ENDPOINTS` in the test.

## Adding an endpoint

When a new route reads or writes member data, add it to `READ_ENDPOINTS`, `AUTH_REQUIRED` or `ADMIN_ENDPOINTS`, and add a write check if it accepts a row id.
