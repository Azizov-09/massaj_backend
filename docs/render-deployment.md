# Render backend deployment

`render.yaml` provisions a paid Node web service and a new PostgreSQL database
in Frankfurt. Review Render's recurring charges before applying the Blueprint.
It does not migrate existing local/VPS records into the new database.

1. Create a Blueprint from `Azizov-09/massaj_backend`, branch `final-backend`.
   The backend repository itself is the root; leave Root Directory empty.
2. Fill the prompted JWT and `SUPER_ADMIN_*` values from the private local `.env`.
   `FRONTEND_URL` is set to `https://massaj-crm-uz.vercel.app`.
   Never commit `.env` or upload the private backup to GitHub.
3. `DATABASE_URL` is supplied automatically from `massaj-db`. Do not replace it
   with the old localhost URL or import a blank `DATABASE_URL` over this binding.
   For a manual Web Service, copy the database's Internal Database URL instead.
4. Build: `npm ci --include=dev && npm run build`. Pre-deploy:
   `npm run prisma:deploy`. Start: `npm run start:prod`.
   Migrations run on the new database before the new server starts.
5. Confirm `/api/v1/health/ready` returns HTTP 200, check the initial Super Admin
   creation log, and verify login. The generated password bootstraps a new admin;
   it does not reset an existing account's password.

The private `.env` has new independent JWT secrets, a random admin password,
`PORT=10000`, secure host-only cookies and proxy support.
`FRONTEND_URL` is configured as `https://massaj-crm-uz.vercel.app`.
`DATABASE_URL` intentionally remains empty until the actual database URL is known;
the application will reject this incomplete configuration.
The previous environment is preserved under the ignored `.local-backups/` directory.
`SUPER_ADMIN_EMAIL` was omitted because the bootstrap code does not use it.
Redundant default values and development reset flags are omitted from the
production `.env`. The application still applies its request body, rate limit
and database timeout defaults; database reset remains disabled without explicit
opt-in. `AUTO_SEED` is unused: runtime never seeds demo data.

Redis, background outbox processing, realtime sockets, SMS, Swagger and demo
seeding are disabled in this initial profile. REST API polling remains available.
The direct cross-site frontend profile uses `COOKIE_SAMESITE=none` and HTTPS;
verify refresh cookies in the actual browser. A same-origin API proxy can use
`COOKIE_SAMESITE=lax` instead.

Frontend integration is separate: its current Vercel config intentionally returns
503 for `/api`. After verifying the live backend HTTPS endpoint, replace that
gate with the verified backend proxy, or configure the frontend API base URL for
direct HTTPS calls. Keep existing data and backups on their original host until
any separately planned migration is complete.
