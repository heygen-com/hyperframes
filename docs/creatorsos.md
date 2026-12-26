# CreatorsOS team projects

The standalone Bun app in apps/web runs alongside the local HyperFrames CLI. It stores project names and organization IDs only. The local Studio API stays private.

1. Use Node 22.19+ and Bun. Enable Organizations in Clerk and allow members to create organizations or invite them to an existing one.
2. From apps/web copy .env.example to .env.local and fill in the Clerk keys and PostgreSQL connection URL. Use a dedicated database. Apply schema.sql once as its migration owner. Grant a separate non-owner application login USAGE on schema public and SELECT, INSERT on creator_projects. Use this login in DATABASE_URL. Never grant it superuser or BYPASSRLS.
3. Run bun install --frozen-lockfile, bun run test and bun run dev. Visit http://localhost:3000.
4. Sign in, create a team and a project, switch to a second team and verify that the list is empty. Switch back to verify persistence.

GET and POST /api/orgs/{org}/projects require a matching active organization in the Clerk session. Admins and members can submit JSON with a title of 1–100 characters. The optional org:viewer role can read only. The list shows the newest 50 projects. Roles reflect the current signed session until refreshed. Add live revocation checks before production use.
