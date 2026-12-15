# Accounts, sign-ups and email

Who gets in, what admins and users see, sign-up rules, the Users page, email and language.

## Roles and sign-up mode

The first account created on an instance is the **admin**; everyone else is a **user**. Admins see
the system settings (models, storage, resource meters) and the **Users** page; users see their own
projects and settings only. `SIGNUP_MODE` decides who gets in:

| `SIGNUP_MODE` | Behaviour |
| --- | --- |
| `open` (default) | Anyone can sign up and use the app at once. Right for a single-user box and for a public instance that already confirms email. |
| `approval` | New accounts wait on a "Waiting for approval" page until an admin approves them (Users page, or `reelsaw approve <email>`). Admins get an email when `EMAIL_DRIVER` is set. Right for a private box, not a public product. |
| `closed` | No sign-ups. (The older `ALLOW_SIGNUP=false` is still read as `closed`; use `SIGNUP_MODE`.) |

## Sign-up rules

**Sign-up rules** (Settings → System → Sign-up rules, `reelsaw signup-rules`, `list_signup_rules` /
`manage_signup_rules`) are a firewall in front of the mode: keep sign-ups `open` and send only the
ones that look wrong to approval. A rule matches an address or CIDR range (`203.0.113.0/24`), an email
pattern (`spam*@gmail.com`, also checked against the real mailbox, so dots and `+tags` do not dodge it),
an email domain and its subdomains, or an abuse flag worked out at sign-up (`shared_ip`: the third account
from one address in 7 days; `signup_burst`; `disposable_email`). Each rule **holds** a match for
approval, **blocks** it, or **allows** it at once even when the mode is `approval`. Block beats allow
beats hold; no match follows `SIGNUP_MODE`, and `closed` still refuses everyone. A held account sees
the same "Waiting for approval" page as in `approval` mode and is never told why; admins see the rule
on its row in Users, and get the usual approval email. Each rule counts what it caught; on a hold rule
that count (or the "held" badge on an account) opens Users filtered to the accounts it held
(`list_users` / `reelsaw users` with `heldBy` / `--held "ip 203.0.113.0/24"`), ready to approve together.
Rules apply to new sign-ups only; to send an account that already exists back to approval, use
**Require approval** on the Users page (or `manage_users` / `reelsaw users-bulk` with `hold`), which
works on a selection such as every flagged account. **Add sign-up rule…** in an account's ⋯ menu makes
a rule from what it signed up with (its address, that address's /24, its email or its domain) and can
send that account back to approval in the same step. An `allow` rule on an email or domain trusts an
address nobody has confirmed yet, so pair it with `REQUIRE_EMAIL_VERIFICATION`.

## Project defaults

Every user has **Settings → Project defaults** (vocabulary, instructions, language, clip length,
pauses, caption style…) applied to each new project they or their agents start; the new-project
form starts from them and can save its current values back. Admins also see the **System** section
(models, storage, resource meters) and `/api/health` includes machine numbers only for them (or
with `HEALTH_DETAILS=true`).

## The Users page

The Users page lists accounts a page at a time, pending first, with whether each email address is
verified. One bar above the list searches names and emails (a whole address finds just that account), filters by
status, verification and flag (any flag, or one reason such as shared ip; a flag chip lists everyone flagged for
that reason), groups and sorts; the filters in force show as chips beside the count of every match, and all of it
runs in the database and stays in the link. Projects (search titles, filter by status, sort by date added, title,
length or last change) and Templates (search names, sort) have the same bar, as do `list_projects` and
`list_layer_templates` over MCP. "Group by flag"
splits the same list into sections, one per reason and then the unflagged (folded), each with its own count,
paging and "Select all" over just that section; an account flagged twice is in both. Inside shared ip and
signup burst the accounts are split again by sign-up address, busiest first, so you see which accounts came from
which address and can select or suspend one address's accounts at once. "Group by address" does the same for the
whole list: one section per address that more than one account signed up from, then the rest (folded); "Only this
address" narrows the page to one. Check rows (or "Select all" to take every match, not only the loaded page) to approve,
require approval again, suspend, reinstate or delete them together; each account goes through the same checks as one at a
time (never yourself, never the last admin) and anything refused is listed with the reason. The same
list and actions are `list_users` / `manage_users` over MCP and `reelsaw users` / `reelsaw users-bulk`
on the box.

## Suspending, passwords and promoting

Suspending an account (Users page) ends its sessions and refuses its API keys at the next request;
removing one deletes its projects, clips and files. Locked out of the password? Sign-in has Forgot
password when email is on. Without email, an operator sets a new one from the shell (`docker
compose exec app reelsaw set-password you@example.com`); `--must-change` makes them pick their own
at the next sign-in, without asking for the temporary password (the session is the proof they knew
it). To promote an account from the shell: `docker compose exec app reelsaw make-admin
you@example.com`.

## Email

Email (`EMAIL_DRIVER=smtp|resend`, `EMAIL_FROM`, `SMTP_URL` or `RESEND_API_KEY`) turns on approval
notices, password reset, the ready note and, with `REQUIRE_EMAIL_VERIFICATION=true`, verification
before the first sign-in. Confirmation and reset links work for 24 hours and only once; an expired
link lands on a page that sends a new one. Sign-in has **Forgot password?** when email is on;
choosing a new password signs out other devices. Without email everything else works; approvals
are handled on the Users page.

### The ready note and optional mail

The ready note is one email when projects finish and you have not come back to see them. The first
project to finish schedules it (`EVENT_PROJECT_DONE_READY_EMAIL_DELAY_MINUTES`, default 20, Settings → System →
Operations); another project that finishes while it is waiting joins the same note instead of
sending its own. Opening the app, or an API or MCP call, counts as being here, so clips you stayed to
watch are left out of the note. The first project, and later the 10th, 25th, 50th and 100th,
get a line of their own. Nothing is sent when email is off. Each note has a one-click unsubscribe
(the `List-Unsubscribe` header mail apps show, and a link in the footer); people can also turn it
off under Settings → Account, with `set_email_preferences` over MCP, or an operator with
`reelsaw email-prefs <email> --ready off`. Optional mail is split into topics, each with its own switch: `ready` and `product_updates`, the occasional email about new features. Reelsaw does not send product updates itself; an operator sending one (a Resend broadcast, say) mails the verified accounts that have the topic on, with the provider's unsubscribe link, and records unsubscribes with `reelsaw email-prefs <email> --product_updates off`.

## Language and region

Every string a person reads (the app, errors, notices, emails, MCP results, CLI lines and
reelsaw.com) comes from a message catalogue, and numbers, sizes, amounts and dates are formatted for the reader's
locale. Each account picks its language and time zone under Settings → Account → Language and region,
`set_locale_preferences` over MCP or `reelsaw locale-prefs <email>`; mail is written in the recipient's language
with dates in their time zone. English and Russian ship today; a translation is a pull request to the catalogues
([docs/I18N.md](I18N.md)).
