export function access({ userId, orgId, orgRole }, org, write) {
  if (!userId) return 401;
  if (!orgId || orgId !== org) return 403;
  if (orgRole === "org:admin" || orgRole === "org:member") return 200;
  return !write && orgRole === "org:viewer" ? 200 : 403;
}

export function titleOf(body) {
  const title = typeof body?.title === "string" && body.title.trim();
  return title && title.length <= 100 ? title : null;
}
