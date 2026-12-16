# DAGARI BUILDING MATERIALS

This is a static HTML, CSS, and JavaScript application that uses Supabase for authentication and shared business data. The entry page is `index.html`; Vercel serves the project from the repository root without a build command.

## Deploy on Vercel

Import this repository and use the **Other** framework preset, repository root as the root directory, and no build command.

The staff-management API in `api/staff.js` requires these Vercel environment variables:

- `SUPABASE_URL`: the Supabase project URL.
- `SUPABASE_ANON_KEY`: the project's public anon key (also used by the browser app).
- `SUPABASE_SERVICE_ROLE_KEY`: the Supabase service-role/secret key. Store this only as a Vercel server environment variable; never put it in browser code or commit it.
- `SUPABASE_REDIRECT_URL` (optional): the hosted app URL to use for staff invitation links. If set, allow that URL in Supabase Authentication's redirect URL settings.

Set the URL and anon key to the same Supabase project configured in `supabase-config.js`. Redeploy after adding or changing environment variables.

## Staff invitations

Staff accounts are invited from **Settings → Staff accounts** by an administrator. Configure Supabase email delivery/SMTP and the project's allowed redirect URLs so invitation messages can be sent and accepted. Revoking access removes the account's row from `dagari_members`; it does not delete the user's Supabase Auth account. Existing browser sessions are signed out when their next cloud access check detects that the role has been revoked.
