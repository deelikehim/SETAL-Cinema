# SETAL Cinema

## Cloudflare Workers deployment

Connect the main branch to a Worker named `setal-cinema`. Use the repository root, leave the build command blank, and set the deploy command to `npx wrangler deploy`. Wrangler runs the build in wrangler.jsonc. Use Node.js 22 or newer. The tracked source is current. The legacy ZIP and manual unpack workflow are for the original import only and can overwrite the current version.

## Production configuration

Add runtime values in Workers & Pages → setal-cinema → Settings → Variables and Secrets. Use Secret for credentials. Never store keys in Git, client files, or build logs. Dashboard variables persist via keep_vars. Deploy after changing settings.

| Name | Type | Use |
| --- | --- | --- |
| CINEBASE_API_KEY | Secret | Primary movie streaming, downloads and subtitles |
| CINEBASE_API_KEY_2 | Secret | Optional second CineBase key |
| CINEBASE_API_KEY_3 | Secret | Optional third CineBase key |
| HIGHLIGHTLY_API_KEY | Secret | Extra sports data and highlights |
| SETAL_MANAGER_ACCOUNT_ID | Secret | Admin access for one account on this deployment |
| GOOGLE_CLIENT_ID | Text | Optional Google sign-in |
| GOOGLE_CLIENT_SECRET | Secret | Pair with Google client ID |
| RESEND_API_KEY | Secret | Optional recovery links by email |
| SIGNIN_EMAIL_FROM | Text | Verified Resend sender address |
| TEAM_DOMAIN | Text | Optional legacy Access team origin including https:// |
| POLICY_AUD | Text | Optional legacy Access application audience |

Register the Google redirect URI as `https://YOUR-HOST/api/auth/google/callback`. Built-in email/password signup, login, and signup bot protection do not require Cloudflare Access, Google, Resend or a CAPTCHA key.

## Bindings

Wrangler binds the static directory dist/client as ASSETS and a D1 database named setal-cinema as DB. These are bindings, not text values. Verify DB points to the intended production database before deploying. To pin an existing database add its database_id in d1_databases in wrangler.jsonc. Tables initialize on demand. Deploying code does not copy accounts or secrets from another host.

For manager access, sign up on the deployed Worker, then run the following in its D1 console using your own email. Verify the matching login method before setting SETAL_MANAGER_ACCOUNT_ID to the returned id.

```sql
SELECT id, method FROM sc_login_accounts WHERE lower(email) = lower('your-email@example.com');
```
