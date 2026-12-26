"use client";
import { useEffect, useState } from "react";

export default function Projects({ org, canCreate }) {
  const url = "/api/orgs/" + encodeURIComponent(org) + "/projects";
  const [items, setItems] = useState(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetch(url, { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then(setItems)
      .catch(() => {
        if (!controller.signal.aborted) setError("Could not load projects. Refresh to retry.");
      });
    return () => controller.abort();
  }, [url]);

  async function create(event) {
    event.preventDefault();
    const form = event.currentTarget;
    setSaving(true);
    setError("");
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: form.elements.title.value }),
      });
      if (!response.ok) throw new Error();
      const project = await response.json();
      setItems([project, ...items].slice(0, 50));
      form.reset();
    } catch {
      setError("Could not create project. Check the name and your workspace access.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <h1>Recent projects</h1>
      {canCreate && items && (
        <form onSubmit={create}>
          <input
            name="title"
            aria-label="Project name"
            placeholder="Project name"
            required
            maxLength={100}
          />
          <button disabled={saving}>Create project</button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      {!items && !error && <p>Loading projects…</p>}
      {items?.length === 0 && <p>No projects in this workspace yet.</p>}
      {items?.map((item) => (
        <article key={item.id}>{item.title}</article>
      ))}
    </>
  );
}
