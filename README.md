# Company task dashboard

HiveSchool's task dashboard: allocate tasks with a deadline (date and time), an owner, an optional co-owner and a department; team tasks for several people; repeating tasks; a week planner for time slots; calendars; and a monthly scorecard per person.

## Layout

- `web/`: the website. Sign-in, data and live updates come from Supabase. Hosted from this folder.
  - `web/config.js`: the Supabase project address and its public anon key.
  - `web/vendor/`: the Supabase browser library, served with the site.
- `supabase/migrations/`: database tables and row level security. Each person can read only tasks they allocated, own or co-own (plus the other copies of their team tasks); admins can read everything.
- `supabase/functions/team/`: server actions that need the service role: create a login, reset a password, remove or restore a person, save a mobile number, and send Slack messages.
- `artifact/`: the earlier claude.ai version, which uses claude.ai sign-in and connectors instead of Supabase.

## Logins

Everyone signs in with their hiveschool.co email. Admins create logins on the Team page; each new login gets a random one-time password, shown once to the admin, and the person must choose their own password and add a mobile number at first sign-in. People can change their password from the sidebar. A forgotten password can be reset with a text-message code (needs an SMS provider in Supabase Auth, Phone) or by an admin from the Team page.

## Settings outside the code

- Supabase, Authentication: turn off "Allow new users to sign up" (admins create logins), and set the Site URL to the site's address.
- Supabase, Authentication, Phone: add an SMS provider (for example Twilio) for the forgot-password codes.
- Supabase, Edge Functions, Secrets: `SLACK_BOT_TOKEN` (a Slack app bot token with `chat:write`) and `APP_URL` (the site's address).
- Google Calendar: create an OAuth client ID (Web application) in Google Cloud with the site's address as an authorised JavaScript origin, and paste it on the Team page.
