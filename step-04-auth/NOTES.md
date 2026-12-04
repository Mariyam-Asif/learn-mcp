MCP endpoint: https://learn-mcp-step-04.mariyamasif.workers.dev/mcp

## Step 04 plan

### What I'm building

Stockroom needs company admins to invite members while every user's notes stay private to that user and company.

### How I'll know it's done

- Normal sign-up creates a personal company and makes the user its admin; an eligible new invitee joins the inviting company as a member.
- One user has one company. Existing members keep their company and role if they try to accept another invitation.
- Admins can list company members. Members get `Forbidden (403)` when they call the admin tool directly.
- Each user can create, read, update, and delete their own notes; another user cannot read, update, or delete them.
- `npm run typecheck` passes. Automated tests must pass when the Workers test runtime starts; the latest test run stopped before collection.
- Keep test output, screenshots in `screenshots/`, and a redacted company-membership check as proof.
- Grade target: 9.5 out of 10, but any failed check means not done.

### What the AI may do

- Without asking: read files, edit files in this step's folder, run the checks.
- Ask me first: install anything, change a database, publish anything, or do anything that costs money.
- Never: commit or push, show or copy passwords and keys, touch another step's folder.
- Stop and tell me if: a check fails twice in a row, or a change touches sign-in, money, or another company's data.

### The plan

1. Keep Better Auth 1.7.29, D1, OAuth, and the protected `/mcp` endpoint.
2. Create personal companies for ordinary sign-ups. For sign-ups with a matching, pending, unexpired `member` invitation from a current admin, skip the personal company so acceptance joins the invited company.
3. Use Better Auth's invitation endpoints. Require a signed-in session, admin permission to invite, matching recipient email, pending status, unexpired invitation, current admin inviter, and no existing company membership.
4. Enforce one membership per user with the unique D1 index on `member.userId`. Before applying, the remote duplicate check returned no rows; the migration was then applied and the Worker deployed.
5. Keep `org_id` tied to the user's one D1 membership. Recheck membership and role on every MCP request; scope note keys by company and user.

### Problems and fixes

- The signup hook originally accepted any pending invitation for its skip decision. It now also requires the invitation role to be `member`, along with matching email, valid status and expiry, existing company, and current admin inviter.
- Added focused tests for canceled, expired, wrong-email, wrong-role, demoted-inviter, valid-invite, and existing-member cases. Also kept direct member-invite denial and note-isolation coverage.
- `npm run typecheck`: PASS, exit code 0; Wrangler printed a non-fatal log-file permission notice.
- `npm test`: BLOCKED before test collection with `Module not found: cloudflare:test-internal`. No test assertions ran.
- Models recorded: Codex (GPT-6) for this implementation pass; Claude Sonnet 5.5 is visible in the Claude member-list screenshot. The ChatGPT model is not recorded.

### Done by hand or skipped

- Done by hand: the remote D1 duplicate query returned no rows, the unique-index migration was applied, and the Worker was deployed.
- Manually verified: an invitation was created and accepted; the company list showed the inviter as `admin` and invitee as `member`; the member could not read another user's note. Evidence is in `screenshots/invite-member.png`, `screenshots/join-a-company.png`, and the client folders under `screenshots/`.
- Automated test assertions remain unverified because the test worker failed before collection. Do not mark those checks passed until the suite runs.
- Email verification was skipped as requested. Better Auth compares the account email with the invitation, but this does not prove mailbox ownership. Keep invitation links private and use accounts you control for the demo.
- An account that already belongs to a company cannot join another in this one-company design. Use a new invited account for the membership test; the existing membership and role are preserved.
