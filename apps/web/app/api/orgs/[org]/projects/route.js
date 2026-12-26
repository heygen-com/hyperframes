import { auth } from "@clerk/nextjs/server";
import postgres from "postgres";
import { access, titleOf } from "../../../../access.mjs";

let db;

async function projects(request, { params }) {
  const { org } = await params;
  const write = request.method === "POST";
  const status = access(await auth(), org, write);
  if (status !== 200) return new Response(null, { status });
  if (write && request.headers.get("content-type") !== "application/json")
    return new Response(null, { status: 415 });
  const title = write && titleOf(await request.json().catch(() => null));
  if (write && !title) return new Response(null, { status: 422 });
  if (!process.env.DATABASE_URL) return new Response(null, { status: 503 });

  db ??= postgres(process.env.DATABASE_URL, { max: 4 });
  const rows = await db.begin(async (sql) => {
    await sql`select set_config('app.org_id', ${org}, true)`;
    if (write)
      return sql`insert into creator_projects (org_id,title)
      values (${org},${title}) returning id,title`;
    return sql`select id,title from creator_projects where org_id=${org}
      order by created_at desc, id desc limit 50`;
  });
  return Response.json(write ? rows[0] : rows, {
    status: write ? 201 : 200,
    headers: { "Cache-Control": "private, no-store" },
  });
}
export { projects as GET, projects as POST };
