/**
 * The two HTML pages an MCP client's sign-in flow passes through.
 *
 * The MCP plugin redirects a browser here with the signed OAuth request in the
 * query string, so each page posts that query to Better Auth's own endpoints
 * and then follows the `url` Better Auth returns. The pages are plain HTML and
 * a little inline JavaScript: no frontend framework and no build step.
 */

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        character
      ] ?? character,
  );
}

const PAGE_STYLE = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
    background: #f5f6f8; color: #16181d; padding: 24px;
  }
  main { width: 100%; max-width: 420px; background: #fff; border-radius: 12px;
    padding: 28px; box-shadow: 0 1px 3px rgb(0 0 0 / 0.12); }
  h1 { font-size: 1.35rem; margin: 0 0 8px; }
  p { margin: 0 0 16px; color: #4b5260; }
  label { display: block; font-weight: 600; font-size: 0.9rem; margin-bottom: 4px; }
  input { width: 100%; padding: 10px 12px; margin-bottom: 14px; border: 1px solid #c9ced8;
    border-radius: 8px; font: inherit; background: transparent; color: inherit; }
  button { width: 100%; padding: 11px 14px; border: 0; border-radius: 8px; font: inherit;
    font-weight: 600; cursor: pointer; background: #2f5bea; color: #fff; margin-top: 4px; }
  button.secondary { background: transparent; color: inherit; border: 1px solid #c9ced8; }
  button:disabled { opacity: 0.6; cursor: progress; }
  .error { display: none; background: #fdecec; color: #8f1d1d; border-radius: 8px;
    padding: 10px 12px; margin-bottom: 16px; font-size: 0.9rem; }
  .notice { display: none; background: #e7f4e9; color: #1d5b2f; border-radius: 8px;
    padding: 10px 12px; margin-bottom: 16px; font-size: 0.9rem; }
  .muted { font-size: 0.85rem; color: #6b7280; }
  .scopes { margin: 0 0 20px; padding-left: 20px; }
  .scopes li { margin-bottom: 6px; }
  dialog { border: 0; padding: 24px; border-radius: 12px; max-width: 380px; }
  @media (prefers-color-scheme: dark) {
    body { background: #14161a; color: #e8eaee; }
    main { background: #1e2228; box-shadow: none; border: 1px solid #333a45; }
    p, .muted { color: #a7aebb; }
    input { border-color: #3c4452; }
    button.secondary { border-color: #3c4452; }
    .error { background: #43191d; color: #ffc9c9; }
    dialog { background: #1e2228; color: inherit; }
  }
`;

function page(title: string, body: string, script: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<main>
${body}
</main>
<script>${script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: https:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
    },
  });
}

/**
 * POST JSON to a Better Auth endpoint and go where it says next.
 * Better Auth answers application/json requests with `{ redirect, url }`
 * instead of an HTTP redirect, so the session cookie is set and the browser
 * still moves on in one step.
 */
const SUBMIT_HELPER = `
async function submit(form, endpoint) {
  const errorBox = document.querySelector(".error");
  const buttons = form.querySelectorAll("button");
  errorBox.style.display = "none";
  buttons.forEach((button) => { button.disabled = true; });
  try {
    const body = Object.fromEntries(new FormData(form));
    const oauthQuery = location.search.startsWith("?") ? location.search.slice(1) : "";
    if (oauthQuery) body.oauth_query = oauthQuery;
    const response = await fetch("/api/auth/" + endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.message || "That did not work. Check your details and try again.");
    }
    if (data.url) {
      location.href = data.url;
      return;
    }
    // Signed in but no OAuth request to continue (the page was opened directly).
    form.reset();
    errorBox.className = "notice";
    errorBox.style.display = "block";
    errorBox.textContent = "You are signed in. You can close this tab.";
  } catch (error) {
    errorBox.className = "error";
    errorBox.textContent = error.message;
    errorBox.style.display = "block";
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
}
`;

export function signInPage(): Response {
  const body = `
<h1>Sign in to Stockroom sales assistant</h1>
<p>Your AI client is asking to connect to the Stockroom sales assistant.</p>
<div class="error" role="alert"></div>
<form id="sign-in" novalidate>
  <label for="signin-email">Email</label>
  <input id="signin-email" name="email" type="email" autocomplete="email" required>
  <label for="signin-password">Password</label>
  <input id="signin-password" name="password" type="password" autocomplete="current-password" required>
  <button type="submit">Sign in</button>
</form>
<p class="muted" style="margin-top:18px">New here? Creating an account also creates your own company, and you become its admin.</p>
<form id="sign-up" novalidate>
  <label for="signup-name">Your name</label>
  <input id="signup-name" name="name" type="text" autocomplete="name" required>
  <label for="signup-email">Email</label>
  <input id="signup-email" name="email" type="email" autocomplete="email" required>
  <label for="signup-password">Password (at least 8 characters)</label>
  <input id="signup-password" name="password" type="password" autocomplete="new-password" minlength="8" required>
  <button type="submit" class="secondary">Create account</button>
</form>`;

  const script = `${SUBMIT_HELPER}
document.querySelector("#sign-in").addEventListener("submit", (event) => {
  event.preventDefault();
  submit(event.currentTarget, "sign-in/email");
});
document.querySelector("#sign-up").addEventListener("submit", (event) => {
  event.preventDefault();
  submit(event.currentTarget, "sign-up/email");
});`;

  return page("Sign in to Stockroom sales assistant", body, script);
}

/** A small browser form over Better Auth's permission-checked invite endpoint. */
export function companyPage(): Response {
  const body = `
<h1>Invite a company member</h1>
<p>Sign in with a company admin account. Invitations grant the <strong>member</strong> role.</p>
<div class="error" role="alert"></div>
<div class="notice" role="status"></div>
<p id="signed-out" class="muted" style="display:none">You need to sign in first. <a href="/sign-in">Open sign-in</a>, then return here.</p>
<form id="invite" novalidate>
  <label for="organization">Company</label>
  <select id="organization" name="organizationId" required style="width:100%;padding:10px;margin-bottom:14px;font:inherit"></select>
  <label for="invite-email">Invitee email</label>
  <input id="invite-email" name="email" type="email" autocomplete="email" required>
  <button type="submit">Create invitation</button>
</form>
<p id="invitation-result" class="muted" style="display:none">Share this link privately with the invited person:</p>
<p id="invitation-link" style="overflow-wrap:anywhere"></p>`;
  const script = `
const errorBox = document.querySelector(".error");
const noticeBox = document.querySelector(".notice");
const form = document.querySelector("#invite");

async function loadCompanies() {
  try {
    const response = await fetch("/api/auth/organization/list", { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error("Sign in first, then return to this page.");
    const companies = await response.json();
    if (!Array.isArray(companies) || companies.length === 0) throw new Error("No company is connected to this account yet.");
    const select = document.querySelector("#organization");
    select.replaceChildren(...companies.map((company) => {
      const option = document.createElement("option");
      option.value = company.id;
      option.textContent = company.name;
      return option;
    }));
  } catch (error) {
    form.style.display = "none";
    document.querySelector("#signed-out").style.display = "block";
    errorBox.textContent = error.message;
    errorBox.style.display = "block";
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  errorBox.style.display = "none";
  noticeBox.style.display = "none";
  document.querySelector("#invitation-link").replaceChildren();
  const button = form.querySelector("button");
  button.disabled = true;
  try {
    const response = await fetch("/api/auth/organization/invite-member", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ ...Object.fromEntries(new FormData(form)), role: "member" }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || "The invitation could not be created.");
    const link = document.createElement("a");
    link.href = "/accept-invitation?id=" + encodeURIComponent(data.id);
    link.textContent = link.href;
    document.querySelector("#invitation-link").append(link);
    document.querySelector("#invitation-result").style.display = "block";
    noticeBox.textContent = "Invitation created for " + data.email + ". It expires " + new Date(data.expiresAt).toLocaleString() + ".";
    noticeBox.style.display = "block";
    form.reset();
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.style.display = "block";
  } finally {
    button.disabled = false;
  }
});

loadCompanies();`;
  return page("Invite a company member", body, script);
}

/** Minimal sign-in/sign-up and acceptance screen for a Better Auth invitation. */
export function acceptInvitationPage(invitationId: string): Response {
  const body = `
<h1>Join a company</h1>
<p>Sign in with the invited email address, or create an account using that address. The invitation is accepted only when the account email matches it.</p>
<div class="error" role="alert"></div>
<div class="notice" role="status"></div>
<form id="accept" novalidate>
  <input name="invitationId" type="hidden" value="${escapeHtml(invitationId)}">
  <button type="submit">Accept invitation with my signed-in account</button>
</form>
<h2 style="font-size:1rem;margin-top:24px">Sign in</h2>
<form id="sign-in" novalidate>
  <label for="signin-email">Invited email</label>
  <input id="signin-email" name="email" type="email" autocomplete="email" required>
  <label for="signin-password">Password</label>
  <input id="signin-password" name="password" type="password" autocomplete="current-password" required>
  <button type="submit">Sign in and accept</button>
</form>
<h2 style="font-size:1rem;margin-top:24px">New account</h2>
<form id="sign-up" novalidate>
  <label for="signup-name">Your name</label>
  <input id="signup-name" name="name" type="text" autocomplete="name" required>
  <label for="signup-email">Invited email</label>
  <input id="signup-email" name="email" type="email" autocomplete="email" required>
  <label for="signup-password">Password (at least 8 characters)</label>
  <input id="signup-password" name="password" type="password" autocomplete="new-password" minlength="8" required>
  <button type="submit" class="secondary">Create account and accept</button>
</form>`;
  const script = `
const errorBox = document.querySelector(".error");
const noticeBox = document.querySelector(".notice");
let busy = false;

async function acceptInvitation() {
  const invitationId = document.querySelector('#accept input[name="invitationId"]').value;
  const response = await fetch("/api/auth/organization/accept-invitation", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ invitationId }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || "The invitation could not be accepted.");
  document.querySelectorAll("form").forEach((form) => { form.style.display = "none"; });
  noticeBox.textContent = "You joined the company as a member. You can now connect your AI client to Stockroom sales assistant.";
  noticeBox.style.display = "block";
}

document.querySelector("#accept").addEventListener("submit", async (event) => {
  event.preventDefault();
  errorBox.style.display = "none";
  if (busy) return;
  busy = true;
  try { await acceptInvitation(); }
  catch (error) { errorBox.textContent = error.message; errorBox.style.display = "block"; }
  finally { busy = false; }
});

async function signInOrUp(form, endpoint) {
  errorBox.style.display = "none";
  if (busy) return;
  busy = true;
  const button = form.querySelector("button");
  button.disabled = true;
  try {
    const response = await fetch("/api/auth/" + endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(Object.fromEntries(new FormData(form))),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || "Sign-in failed. Check the invited email and try again.");
    await acceptInvitation();
  } catch (error) { errorBox.textContent = error.message; errorBox.style.display = "block"; }
  finally { button.disabled = false; busy = false; }
}

document.querySelector("#sign-in").addEventListener("submit", (event) => {
  event.preventDefault();
  signInOrUp(event.currentTarget, "sign-in/email");
});
document.querySelector("#sign-up").addEventListener("submit", (event) => {
  event.preventDefault();
  signInOrUp(event.currentTarget, "sign-up/email");
});`;
  return page("Accept company invitation", body, script);
}

const SCOPE_LABELS: Record<string, string> = {
  openid: "Confirm who you are",
  profile: "Read your name and profile picture",
  email: "Read your email address",
  offline_access: "Stay connected while you are not using the app",
};

export function consentPage(): Response {
  const body = `
<h1>Allow access?</h1>
<p><strong id="client-name">An application</strong> wants to connect to Stockroom sales assistant as you.</p>
<ul class="scopes" id="scopes"></ul>
<div class="error" role="alert"></div>
<button id="allow" type="button">Allow</button>
<button id="deny" type="button" class="secondary">Cancel</button>
<p class="muted" style="margin-top:18px">You can revoke access later by removing the connection in your AI client.</p>`;

  const script = `
const oauthQuery = location.search.startsWith("?") ? location.search.slice(1) : "";
const params = new URLSearchParams(oauthQuery);
const errorBox = document.querySelector(".error");

const scopes = (params.get("scope") || "openid profile email offline_access").split(" ").filter(Boolean);
const labels = ${JSON.stringify(SCOPE_LABELS)};
document.querySelector("#scopes").replaceChildren(
  ...scopes.map((scope) => {
    const item = document.createElement("li");
    item.textContent = labels[scope] || scope;
    return item;
  }),
);

// Show the client's registered name when it publishes one (CIMD clients do).
const clientId = params.get("client_id");
if (clientId) {
  fetch("/api/auth/oauth2/public-client?client_id=" + encodeURIComponent(clientId), {
    headers: { accept: "application/json" },
  })
    .then((response) => (response.ok ? response.json() : null))
    .then((client) => {
      if (client && (client.client_name || client.name)) {
        document.querySelector("#client-name").textContent = client.client_name || client.name;
      } else if (clientId.startsWith("https://")) {
        document.querySelector("#client-name").textContent = new URL(clientId).hostname;
      }
    })
    .catch(() => {});
}

async function decide(accept) {
  document.querySelectorAll("button").forEach((button) => { button.disabled = true; });
  errorBox.style.display = "none";
  try {
    const response = await fetch("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ accept, oauth_query: oauthQuery }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.url) {
      throw new Error(data.message || "The connection could not be completed. Return to your AI client and try again.");
    }
    location.href = data.url;
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.style.display = "block";
    document.querySelectorAll("button").forEach((button) => { button.disabled = false; });
  }
}

document.querySelector("#allow").addEventListener("click", () => decide(true));
document.querySelector("#deny").addEventListener("click", () => decide(false));`;

  return page("Allow access to Stockroom sales assistant", body, script);
}
