---
name: hyperframes-docs
description: Find answers in the HyperFrames documentation (HTML rendered to video). Use to look up how a HyperFrames feature, CLI command or composition attribute works. To make or edit videos, install the full HyperFrames skills instead; this one-file skill only points to the docs.
license: Apache-2.0
---

# HyperFrames documentation

HyperFrames renders HTML, CSS and JavaScript to video. This skill points an agent to its documentation. It is not the
HyperFrames skill set itself.

## To make or edit videos, install the full skills

The HyperFrames skills carry the render contract, scripts and references a video needs, in a folder per skill. Install
the core set for all your projects (in your home folder):

```bash
npx hyperframes skills update
```

or into this project only, with the skills CLI:

```bash
npx skills add heygen-com/hyperframes
```

## To look something up

- Search the docs through their MCP server: `https://hyperframes.heygen.com/mcp` (server card at
  `https://hyperframes.heygen.com/.well-known/mcp/server-card.json`).
- Read the page index: `https://hyperframes.heygen.com/llms.txt`. Every page is also served as Markdown.
- Skills, what each one does and how to install them: `https://hyperframes.heygen.com/guides/skills`.
- For the installed CLI's exact flags, run `npx hyperframes <command> --help`. Its output is authoritative.
