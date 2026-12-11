# Credentials and setup links
How to get an API key or a connected app without sending the user to a
settings page.
## The rule
1. **You have the value** (pasted in chat, in a file, "use this key"):
   store it in the same turn. Do not mint a link, do not ask again, never
   echo the value. A `403` means your agent may not write secrets: use rule 2.
   A payment card is not a secret: add it to Kortix Agentic Payments with
   `add_card` (the `kortix-payments` skill).
2. **You lack the value:** mint a setup link and put its URL in your reply,
   in the same turn. Never ask for a key in chat. Never say "open Customize →
   Connectors".
| You need | Mint | The user gets |
| --- | --- | --- |
| A key, token or other secret value | A secret link: `kortix secrets request` | A fill-in form |
| A website's username and password, to sign in with the browser | A login link: `kortix secrets request NAME --login --site HOST` | A sign-in form |
| An app account (Gmail, GitHub, …) | A connect link: `kortix connectors connect` | A sign-in |
Slack is neither: `kortix channels connect` prints its install link. Never
request `SLACK_BOT_TOKEN` and never add a connector for Slack: the channel
is `kortix_slack`, which Kortix builds. Both links open a dialog in the web
app and a tappable link in Slack or Teams. A value entered through a link
never passes through you.
## Store a value you have

```sh
printf '%s' "$VALUE" | kortix secrets set APOLLO_API_KEY=-                 # runtime (default)
printf '%s' "$VALUE" | kortix secrets set BILLING_API_TOKEN=- --scope connector
```

- `runtime` (the default for `set`): loaded into this session's env (no
  restart) and into later sessions of agents granted it.
- `connector`: kept server-side, spent only by a connector.
- An agent stores `runtime` and `connector` secrets only. Network
  enforcement, host lists and LLM gateway keys are for people (`403`).
- A network-enforced secret reaches an agent whose `secrets` list names it.
  `secrets: all` withholds it, except for My Kortix, which receives every
  secret its person can use. `kortix secrets ls` names a withheld one.

## Mint a secret link

```sh
kortix secrets request APOLLO_API_KEY SMARTLEAD_API_KEY --scope runtime     # your code reads them (the default)
kortix secrets request BILLING_API_TOKEN --scope connector                  # only a connector spends it
kortix secrets request DEEPSEEK_API_KEY --scope provider                    # a model provider key for the LLM gateway
```

- `provider` saves a model provider key (names: `kortix providers ls --catalog`)
  under Models → Providers, for the LLM gateway (`kortix providers ls` lists it).
  A provider key on a `runtime` or `connector` link is a workspace secret the
  gateway never reads: the mint answer's `notice` says so.
- One link asks for several keys. Ask for everything in one message.
- A link lasts 7 days (`--expires <minutes>`, at most 30 days) and sets only its names.
- Every call makes a new link. A looping task (trigger, retry) records the
  link and its `expires_at` and mints again only when the secret is unset and
  the link expired. `kortix secrets request <names> --show` prints it.
- `withheld` names keys your agent will not receive: relay its `withheld_fix`.

## Sign in to a website

A website login is a username and password the browser types into a sign-in
page. You see only its name. Use it for a site with no connector.

```sh
kortix secrets logins                                            # your logins, their sites, ready or not
kortix secrets request CRM_LOGIN --login --site app.example.com  # ask the person for one
agent-browser auth login crm --credential-provider kortix --item CRM_LOGIN --url https://app.example.com/login
```

- `--site` names every host of the sign-in flow exactly (`app.example.com`,
  not `example.com`). On any other host the sign-in is refused.
- Unusual fields: `--username-selector`, `--password-selector`,
  `--submit-selector`. A form reached by clicking: `--no-navigate`, same `--url`.
- The login stays saved: in a later session, run `auth login` again.
- "could not resolve credentials": `kortix secrets logins` prints the fix.
- Never ask for a password in chat, type one with `fill` or `type`, read a
  password field back, screenshot it or print it.
- Two-page sign-in, one-time code, passkey or CAPTCHA: ask the person to take
  over the Desktop.

## Mint a connect link

1. The connector is not on the workspace? Add it now, no CR needed:
   `kortix connectors add <slug> --provider composio --app <app> --apply`.
   Never pick a legacy provider by yourself; ask the user first.
2. Pick the owner before you mint. It is set at sign-in:
   - `--owner project`: a shared account every session acts as. The user signs
     in the workspace's shared identity, never their own login. Only some agents?
     `kortix connectors connections share <connection-id> --agent <agent>`.
     Every other agent is then refused it. `kortix connectors agents <slug>`
     shows which agents can call (`can_call`) and each account's allowlist.
   - `--owner me` (default): private to this user, used only in their own
     sessions. Use it for a person's own account.
   - A trigger or automation (a wake-up on a new email, a scheduled run) uses
     only shared accounts: mint the `--owner project` link for it, once. A
     private link cannot serve it, so never mint one first.
   - Unclear? Ask. Never put a personal login in the shared slot.
3. `kortix connectors connect <slug> [--owner project] --label "<name>"`.
   The label names the account ("Support inbox"), never `me` or an id.
4. Put the URL in your reply and end the turn.

A connector holds several accounts. Pass `--account "<name>"` on each call
(`kortix connectors call <slug> <action> --account "<name>"`): a connector
with several accounts refuses an unnamed call with `account_required`. To
use an existing account, list them (`kortix connectors accounts <slug>`);
mint nothing.

Fix an account with the wrong owner (no in-place change):
`kortix connectors connect <slug> --owner <project|me>` with the right
identity, then `kortix connectors accounts <slug> --default <label>`, then
`kortix connectors connections revoke <connection-id>` on the stray one.

## Write links in the reply

Put each link on its own line, never in a table, under one line that says
what they are for. The web app turns each link into a card with a button.

## After the user fills it in

1. End your turn: the user cannot fill the form while you hold it.
2. A submitted secret sends your running session a follow-up message that
   names the saved keys. Otherwise, when the user says "done", check:
   - a secret: `[ -n "$NAME" ]` in a new shell, or `kortix secrets ls`.
     `KORTIX_PROJECT_SECRET_NAMES` is the list at session start: do not use it.
   - an app: `kortix connectors ls` lists it once connected.
3. Not there yet: say so and wait.

## When it still fails

| You see | Meaning | Do |
| --- | --- | --- |
| `not granted` in `kortix secrets ls`, or `withheld` | The value exists; your agent's `secrets` grant lacks it. | Never say it is unset. Ask the user to enable it for your agent (**Customize → Agents → <agent> → Access → Secrets**, or `kortix secrets grant <NAME> --agent <agent>`), then run `kortix secrets sync`. |
| `undecryptable`, `credential_undecryptable` | Kortix can no longer decrypt the stored value. | Ask the user to enter it again: mint a secret link. |
| `credential_not_shared` | The value is shared with someone this session does not act for (a shared session, a trigger, another member). | Never ask for it again. Name the case; the user runs it in their own private session or shares it (`kortix secrets share <NAME> --everyone`). |
| `409 PERSONAL_SECRET_REQUIRES_PRIVATE_SESSION` | The session uses a value shared only with its person. | Suggest a new session to share. |

## A person's own credential

A secret value is usable by everyone in the workspace by default. You cannot
change who can use it; the person can. After you store a credential that
acts as the person or holds sensitive data (payroll, a bank, a personal
login), tell them once: "Everyone in the workspace can use it now. To keep it
to you, run `kortix secrets share <NAME> --user me`." For a value only one
agent's trigger needs, suggest `kortix secrets share <NAME> --agent <agent>`.
## Service account directly into a project secret
From a session, run `kortix secrets create-service-account BOT_TOKEN --name backend --role member --json`. Kortix holds the exact request for a person and runs it once after approval. In a person-backed session, that person approves; in a scheduled or triggered run, an eligible approver authorizes just that call. The person must still have credential creation and workspace secret write access when it runs. Use `--workspace <id>` to select the target and `--description` if useful. Do not send a secret intake link for a credential Kortix can create and store itself.
The server returns only `service_account_id` and `secret_name`. Bind the App-only secret through the server-side App secret mapping; neither the requesting sandbox nor connector reads get the bearer. App code can still expose what it reads: never print or return the value. To rotate, disable the old service account, delete the locked secret, then create a new one. Deleting a secret does not revoke the bearer.
