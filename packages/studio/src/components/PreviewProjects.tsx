import { useState } from "react";
import { useMountEffect } from "../hooks/useMountEffect";
import { buildProjectHash } from "../utils/projectRouting";
import { studioApiFetch } from "../utils/studioApiFetch";

export function PreviewProjects() {
  const [projects, setProjects] = useState<string[] | null>(null);
  const [failed, setFailed] = useState(false);
  useMountEffect(() => {
    const controller = new AbortController();
    void studioApiFetch("/api/projects", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Cannot list projects");
        const data = await response.json();
        setProjects(data.projects.map((project: { id: string }) => project.id));
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  });

  return (
    <main className="mx-auto h-screen max-w-2xl overflow-y-auto px-6 py-12">
      <h1 className="mb-6 text-2xl font-semibold">Open a project</h1>
      {failed ? (
        <p role="alert">Could not load projects. Reload to try again.</p>
      ) : !projects ? (
        <p>Loading projects…</p>
      ) : projects.length === 0 ? (
        <p>No projects found. Add a folder containing index.html and reload.</p>
      ) : (
        <ul className="space-y-2">
          {projects.map((id) => (
            <li key={id}>
              <a
                className="block break-words rounded-lg border border-current/20 px-4 py-3 hover:bg-current/10"
                href={buildProjectHash(id)}
              >
                {id}
              </a>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
